import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

const SCRIPT = '/node_modules/@ours.network/fleet/dist/cli.js';
const NODE = /^node(js)?[0-9.]*$/;
const OPERATIONS = {
  'task:_provision': 'task-provision',
  'task:_settle': 'task-settle',
  'task:_settle_delete': 'task-delete',
  'task:_layout': 'task-layout',
  'room:_delete': 'room-delete',
};
const NAME = '(?:task-(?:provision|settle|delete|layout)|room-delete)-[a-zA-Z0-9_.-]+';
const UNIT = new RegExp(`^ours-fleet-(${NAME})-[a-f0-9]{8}\\.service$`);
const JOB = new RegExp(`^network\\.ours\\.fleet\\.(${NAME})\\.[a-f0-9]{8}$`);
const PROFILE_ENV = /^(HOME|OURS_FLEET_HOME|OURS_CONFIG)=/;
const TIMEOUT = 15_000;

function isFleetScript(path, canonical) {
  return typeof path === 'string' && isAbsolute(path)
    && (path.endsWith(SCRIPT) || (basename(path) === 'ours-fleet' && canonical(path).endsWith(SCRIPT)));
}

function invocation(argv, canonical) {
  if (!Array.isArray(argv)) return null;
  const [node, script, command, subcommand, id] = argv;
  const prefix = OPERATIONS[`${command}:${subcommand}`];
  if (!prefix || !id || !node || !NODE.test(basename(node)) || !isFleetScript(script, canonical)) return null;
  return {
    name: `${prefix}-${id}`.replace(/[^A-Za-z0-9_.-]/g, '-'),
    configuration: argv.at(-2) === '-c' ? argv.at(-1) : null,
  };
}

function overlaps(worker, scope, canonical) {
  const env = Object.fromEntries(worker.environment.filter(entry => PROFILE_ENV.test(entry))
    .map(entry => entry.split(/=(.*)/s).slice(0, 2)));
  const home = env.OURS_FLEET_HOME ?? env.HOME ?? scope.userHome;
  const configuration = worker.configuration ?? join(home, 'fleet.yaml');
  const profile = env.OURS_CONFIG ?? join(env.HOME ?? scope.userHome, '.ours-client/profile.json');
  const same = (left, right) => {
    if (!right) return false;
    if (!isAbsolute(left) && !worker.cwd) return true; // The selected scope cannot be ruled out.
    return canonical(resolve(worker.cwd ?? '/', left)) === canonical(right);
  };
  // The Fleet state root is shared by every manifest under that Fleet home.
  return same(home, scope.home) || same(configuration, scope.configuration) || same(profile, scope.profile);
}

export function canonicalFleetWorkerPath(path) {
  try { return realpathSync(path); } catch { return path; }
}

/** Match legacy detached processes with this UID's NUL-delimited argv. */
export function linuxFleetWorkerProcesses(uid, procRoot = '/proc') {
  if (!Number.isInteger(uid) || uid < 0) throw new Error('Cannot identify the Fleet process owner');
  const workers = [];
  for (const pid of readdirSync(procRoot).filter(name => /^[1-9][0-9]*$/.test(name))) {
    const processDir = join(procRoot, pid);
    try {
      if (lstatSync(processDir).uid !== uid) continue;
      const argv = readFileSync(join(processDir, 'cmdline'), 'utf8').split('\0');
      argv.pop();
      if (!invocation(argv, canonicalFleetWorkerPath)) continue;
      const environment = readFileSync(join(processDir, 'environ'), 'utf8').split('\0').filter(entry => PROFILE_ENV.test(entry));
      workers.push({ pid: Number(pid), argv, environment, cwd: readlinkSync(join(processDir, 'cwd')) });
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code))
        throw new Error(`Cannot determine whether a legacy Fleet writer is still running (PID ${pid})`);
    }
  }
  return workers;
}

function activeError(label) {
  throw new Error(`Legacy Fleet worker ${label} is still active. Wait for it to finish before retrying the Assistant update`);
}

async function systemdWriters(run, scope, canonical) {
  const bus = args => run('busctl', ['--user', '--json=short', ...args]);
  const listed = JSON.parse((await bus(['call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1',
    'org.freedesktop.systemd1.Manager', 'ListUnitsByPatterns', 'asas', '0', '1', 'ours-fleet-*.service'])).stdout);
  const rows = listed.data?.[0];
  if (listed.type !== 'a(ssssssouso)' || !Array.isArray(rows)) throw new Error('Cannot inspect legacy Fleet units');
  for (const [unit, , , active, , , path, job] of rows) {
    const expected = UNIT.exec(unit)?.[1];
    if (!expected || (['inactive', 'failed'].includes(active) && job === 0)) continue;
    const property = async (type, name) => JSON.parse((await bus(['get-property', 'org.freedesktop.systemd1', path,
      'org.freedesktop.systemd1.' + type, name])).stdout);
    const transient = await property('Unit', 'Transient');
    if (transient.type !== 'b') throw new Error(`Cannot inspect legacy Fleet unit ${unit}`);
    if (!transient.data) continue;
    const command = await property('Service', 'ExecStart');
    const argv = command.data?.[0]?.[1];
    if (command.type !== 'a(sasbttttuii)' || !Array.isArray(argv)) throw new Error(`Cannot verify legacy Fleet command for ${unit}`);
    const worker = invocation(argv, canonical);
    if (worker?.name !== expected) continue;
    const environment = await property('Service', 'Environment');
    if (environment.type !== 'as' || !Array.isArray(environment.data)) throw new Error(`Cannot verify legacy Fleet profile for ${unit}`);
    if (overlaps({ ...worker, environment: environment.data }, scope, canonical)) activeError(unit);
  }
}

async function launchdWriters(run, scope, canonical, uid) {
  const domain = `gui/${uid}`;
  const list = (await run('launchctl', ['print', domain])).stdout;
  const services = /^\s*services = \{\n([\s\S]*?)^\s*\}/m.exec(list)?.[1];
  if (services === undefined) throw new Error('Cannot inspect legacy Fleet launchd jobs');
  const knownPids = new Set();
  for (const row of services.split('\n')) {
    const label = row.trim().split(/\s+/).at(-1);
    const expected = JOB.exec(label)?.[1];
    if (!expected) continue;
    const result = await run('launchctl', ['print', `${domain}/${label}`], [113]);
    if (result.code === 113) continue; // The transient exited after the list.
    const status = /^\s*state = (.*)$/m.exec(result.stdout)?.[1].trim();
    if (status === 'not running' && /^\s*last exit (?:code|status|reason) = /mi.test(result.stdout)) continue;
    const args = /^\s*arguments = \{\n([\s\S]*?)^\s*\}/m.exec(result.stdout)?.[1]
      ?.trim().split('\n').map(line => line.trim());
    if (!args || !status) throw new Error(`Cannot verify legacy Fleet launchd job ${label}`);
    if (args[0] !== '/usr/bin/env') continue;
    const start = args.findIndex((arg, index) => index > 0 && !/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(arg));
    const worker = invocation(args.slice(start), canonical);
    if (worker?.name !== expected) continue;
    if (overlaps({ ...worker, environment: args.slice(1, start) }, scope, canonical)) activeError(label);
    const pid = /^\s*pid = (\d+)$/m.exec(result.stdout)?.[1];
    if (pid) knownPids.add(pid);
  }
  return knownPids;
}

/** Installed service gates stay held while checking old writers and entering the new CLI's own write leases. */
export async function assertLegacyFleetWritersIdle(effects, { home, configuration, profile }) {
  const scope = { home, configuration, profile, userHome: effects.home };
  const canonical = effects.canonicalFleetWorkerPath ?? (path => path);
  const run = (command, args, allowCodes = []) => effects.run(command, args, { timeout: TIMEOUT, allowCodes, sensitive: true });
  if (effects.platform.platform === 'linux') {
    await systemdWriters(run, scope, canonical);
    for (const process of effects.fleetWorkerProcesses()) {
      const worker = invocation(process.argv, canonical);
      if (worker && overlaps({ ...process, ...worker }, scope, canonical)) activeError(`PID ${process.pid}`);
    }
    return;
  }
  const knownPids = await launchdWriters(run, scope, canonical, effects.uid);
  // Darwin ps flattens argv and lacks a reliable per-process Fleet environment.
  // A recognizable standalone worker therefore needs to finish before migration.
  const processes = (await run('ps', ['-U', String(effects.uid), '-ww', '-o', 'pid=,command='])).stdout;
  for (const line of processes.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s+(task|room)\s+(_\w+)\s+(\S+)/.exec(line);
    if (match && !knownPids.has(match[1]) && invocation(match.slice(2), canonical))
      activeError(`PID ${match[1]} (standalone Fleet profile could not be verified)`);
  }
}
