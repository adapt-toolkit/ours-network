import { basename, dirname, join, resolve } from 'node:path';
import { installerFailure } from './diagnostics.mjs';
import { shellQuote } from './extras.mjs';
import { info, ok, warn } from './ui.mjs';
import { assertLegacyFleetWritersIdle } from './fleet-legacy-workers.mjs';

export const ASSISTANT_MIGRATION_CAPABILITY = 'assistant-migration-v1';

// Keep runtime resumption in the existing web/watchdogs/supervisor order.
const SERVICES = [
  { key: 'web', unit: 'ours-fleet-web.service', label: 'network.ours.fleet.web', entry: 'web' },
  { key: 'watchdogs', unit: 'ours-fleet-watchdogs.service', label: 'network.ours.fleet.watchdogs', entry: '_run-watchdogs' },
  { key: 'supervisor', unit: 'ours-fleet.service', label: 'network.ours.fleet', entry: '_run-fleet' },
];
const SYSTEMD_FENCE = '# ours-install Assistant update\n[Unit]\nConditionPathExists=!/\n';
const FLEET_SCRIPT = '/node_modules/@ours.network/fleet/dist/cli.js';
const TIMEOUT = 120_000;

const fencePath = path => join(`${path}.d`, '90-ours-install-assistant.conf');
const properties = stdout => Object.fromEntries(stdout.trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
const fleetHome = effects => resolve(effects.env?.OURS_FLEET_HOME ?? effects.home);
const transitionPath = effects => join(fleetHome(effects), '.ours-fleet', 'installer-update', 'assistant.json');
export const hasFleetAssistantUpdate = effects => effects.exists?.(transitionPath(effects)) ?? false;

function serviceManager(effects, home) {
  const command = (cmd, args, allowCodes = []) => effects.run(cmd, args, { timeout: TIMEOUT, allowCodes });
  if (effects.platform.platform === 'linux') {
    const systemctl = (args, allowCodes) => command('systemctl', ['--user', ...args], allowCodes);
    async function unitProperty(unit, type, property) {
      const id = unit.replace(/[^a-zA-Z0-9]/g, char => '_' + char.charCodeAt(0).toString(16));
      const result = await command('busctl', ['--user', '--json=short', 'get-property', 'org.freedesktop.systemd1',
        '/org/freedesktop/systemd1/unit/' + id, 'org.freedesktop.systemd1.' + type, property]);
      return JSON.parse(result.stdout);
    }

    async function systemdState(service, script) {
      const { unit, path } = service;
      const fields = ['LoadState', 'FragmentPath', 'ActiveState', 'MainPID', 'ControlPID', 'ControlGroup', 'NeedDaemonReload', 'KillMode'];
      const result = await systemctl(['show', unit, ...fields.flatMap(field => ['-p', field])], [4]);
      const state = properties(result.stdout);
      if (!script && state.LoadState === 'not-found' && state.MainPID === '0' && state.ControlPID === '0') return { running: false };
      if (!script || state.LoadState !== 'loaded' || state.FragmentPath !== path || state.NeedDaemonReload !== 'no'
          || state.KillMode !== 'control-group' || !/^\d+$/.test(state.MainPID) || !/^\d+$/.test(state.ControlPID))
        throw new Error(`Cannot verify the Fleet unit ${unit} and its process group`);
      // Check the effective command, since an external override can disagree
      // with the generated file reported by Fleet's service check.
      const execStart = await unitProperty(unit, 'Service', 'ExecStart');
      const [executable, argv] = execStart.data?.[0] ?? [];
      if (execStart.type !== 'a(sasbttttuii)' || execStart.data?.length !== 1 || typeof executable !== 'string'
          || !/^node(js)?[0-9.]*$/.test(basename(executable)) || argv?.[1] !== script || argv?.[2] !== service.entry)
        throw new Error(`The effective Fleet launch command differs for ${unit}`);
      if (!['active', 'activating', 'deactivating', 'reloading', 'inactive', 'failed'].includes(state.ActiveState))
        throw new Error(`Cannot establish the Fleet unit state for ${unit}`);
      const cgroup = state.ControlGroup;
      if (cgroup && !/^\/(?:[^/]+\/)*[^/]+$/.test(cgroup)) throw new Error(`Invalid control group for ${unit}`);
      const eventsPath = cgroup && `/sys/fs/cgroup${cgroup}/cgroup.events`;
      const events = eventsPath && effects.readText(eventsPath);
      if (eventsPath && effects.exists(eventsPath) && !/^populated [01]$/m.test(events ?? ''))
        throw new Error(`Cannot verify the Fleet process group for ${unit}`);
      const running = !['inactive', 'failed'].includes(state.ActiveState) || state.MainPID !== '0'
        || state.ControlPID !== '0' || /^populated 1$/m.test(events ?? '');
      return { running };
    }

    return {
      paths: SERVICES.map(service => ({ ...service, path: join(home, '.config/systemd/user', service.unit) })),
      inspect: systemdState,
      async prepare(services) {
        const cgroup = services.some(service => service.running) ? effects.readText('/proc/self/cgroup') : '';
        for (const service of services) {
          if (service.running && (cgroup === null || cgroup.split('\n').some(line => line.split(':').slice(2).join(':').split('/').includes(service.unit))))
            throw new Error(`Stop ${service.unit} from a terminal outside the unit, then retry`);
          const path = fencePath(service.path);
          if (effects.exists(path) && effects.readText(path) !== SYSTEMD_FENCE)
            throw new Error(`A different service override already occupies ${path}`);
        }
        for (const service of services) {
          const path = fencePath(service.path);
          if (!effects.exists(path)) effects.restore(path, { exists: true, text: SYSTEMD_FENCE, mode: 0o600 });
          effects.syncFleetUpdatePath(path, home);
        }
        if (services.length) await systemctl(['daemon-reload']);
        for (const service of services) {
          const conditions = await unitProperty(service.unit, 'Unit', 'Conditions');
          if (conditions.type !== 'a(sbbsi)' || !Array.isArray(conditions.data)
              || !conditions.data.some(([kind, trigger, negate, path]) => kind === 'ConditionPathExists'
              && trigger === false && negate === true && path === '/'))
            throw new Error(`The Fleet start gate did not load for ${service.unit}`);
        }
        for (const service of services.filter(service => service.running)) await systemctl(['stop', service.unit]);
      },
      async clear(services) {
        for (const service of services) {
          const path = fencePath(service.path);
          if (!effects.exists(path)) continue;
          if (effects.readText(path) !== SYSTEMD_FENCE) throw new Error(`Service override changed during update: ${path}`);
          effects.removeFile(path);
          effects.syncFleetUpdatePath(path, home);
        }
        if (services.length) await systemctl(['daemon-reload']);
      },
      reload: async services => { if (services.length) await systemctl(['daemon-reload']); },
      start: service => systemctl(['start', service.unit]),
    };
  }
  if (effects.platform.platform === 'darwin') {
    if (!Number.isSafeInteger(effects.uid) || effects.uid < 0) throw new Error('Cannot identify the Fleet launchd domain');
    const domain = `gui/${effects.uid}`;
    const launchctl = (args, allowCodes) => command('launchctl', args, allowCodes);
    const destination = service => `${domain}/${service.label}`;
    const disabled = async () => {
      const result = await launchctl(['print-disabled', domain]);
      if (!/^\s*disabled services\s*=\s*\{/m.test(result.stdout)) throw new Error('Cannot read launchd enablement');
      return new Map([...result.stdout.matchAll(/^\s*"([^"]+)"\s*=>\s*(enabled|disabled|true|false)\s*$/gm)]
        .map(([, label, state]) => [label, state === 'disabled' || state === 'true']));
    };
    async function launchdState(service, installed) {
      const result = await launchctl(['print', destination(service)], [113]);
      const running = result.code === 0;
      if (running && (!installed || !result.stdout.split('\n').some(line => line.trim() === `path = ${service.path}`)))
        throw new Error(`Cannot verify the Fleet launchd job ${service.label}`);
      return { running, disabled: installed && (await disabled()).get(service.label) === true };
    }
    return {
      paths: SERVICES.map(service => ({ ...service, path: join(home, 'Library/LaunchAgents', `${service.label}.plist`) })),
      inspect: launchdState,
      async prepare(services) {
        for (const service of services) await launchctl(['disable', destination(service)]);
        const now = await disabled();
        for (const service of services) {
          if (!now.get(service.label)) throw new Error(`The Fleet start gate did not load for ${service.label}`);
          if (service.running) await launchctl(['bootout', destination(service)]);
        }
      },
      async clear(services, prior) {
        for (const service of services) {
          if (!prior.disabled.includes(service.key)) await launchctl(['enable', destination(service)]);
        }
      },
      reload: async () => {},
      start: service => launchctl(['bootstrap', domain, service.path]),
    };
  }
  throw new Error('Cannot establish a persistent Fleet service stop on this platform');
}

async function selectedServices(effects, fleet, env, manager, { current = false, expectedBin } = {}) {
  const result = await effects.run(fleet, ['service', 'check', '--json'], { env, allowCodes: [1], timeout: TIMEOUT });
  const { binPath, services } = JSON.parse(result.stdout);
  if (typeof binPath !== 'string' || !binPath.endsWith(FLEET_SCRIPT)
      || !Array.isArray(services) || services.length !== manager.paths.length)
    throw new Error('Unrecognised Fleet service registration report');
  if (expectedBin && binPath !== expectedBin)
    throw new Error(`The unfinished Assistant update requires Fleet from ${expectedBin}`);
  const release = binPath.slice(0, -FLEET_SCRIPT.length);
  const installed = [];
  for (const service of manager.paths) {
    const reports = services.filter(entry => entry.service === service.key && entry.path === service.path);
    const report = reports[0];
    if (reports.length !== 1 || !['absent', 'current', 'stale'].includes(report.state)
        || (report.state !== 'absent' && !report.from)
        || (current && report.state !== 'absent' && (report.state !== 'current' || report.from !== release)))
      throw new Error(`Cannot verify the generated Fleet service at ${service.path}`);
    const state = await manager.inspect(service, report.state !== 'absent' ? report.from + FLEET_SCRIPT : null);
    if (report.state !== 'absent') installed.push({ ...service, ...state, release, runningRelease: report.running });
  }
  return { binPath, services: installed };
}

function readTransition(effects, path, configPath, profilePath) {
  if (!effects.exists(path)) return null;
  const entry = effects.readJson(path);
  const known = rows => Array.isArray(rows) && new Set(rows).size === rows.length && rows.every(key => SERVICES.some(service => service.key === key));
  if (entry?.version !== 1 || entry.configuration !== configPath || entry.profile !== profilePath
      || typeof entry.fleetBin !== 'string' || !entry.fleetBin.endsWith(FLEET_SCRIPT)
      || !['prepared', 'writing', 'resume'].includes(entry.phase) || !known(entry.services) || !known(entry.running)
      || !known(entry.disabled) || ![...entry.running, ...entry.disabled].every(key => entry.services.includes(key)))
    throw new Error(`An unfinished Fleet update at ${path} belongs to another configuration or needs inspection`);
  return entry;
}

function verifyRetainedServices(services, entry) {
  // Init can add a new stopped definition. Established registrations must
  // still be present.
  if (!entry.services.every(key => services.some(service => service.key === key)))
    throw new Error('A retained Fleet definition changed during the Assistant update');
}

/** Leave service-start gates and Fleet's own migration journal in place on error. */
export async function updateFleetAssistant({ effects, fleet, env, configPath, profilePath, capabilities, configure, refresh }) {
  const home = fleetHome(effects);
  const statePath = transitionPath(effects);
  if (!capabilities.includes(ASSISTANT_MIGRATION_CAPABILITY) && !effects.exists(statePath)) return { state: 'ordinary' };
  const shown = `${shellQuote(fleet)} migrate-assistant --configuration ${shellQuote(configPath)}`;
  try {
    return await effects.withInstallationLock(dirname(statePath), async () => {
      let prior = readTransition(effects, statePath, configPath, profilePath);
      if (!capabilities.includes(ASSISTANT_MIGRATION_CAPABILITY)) throw new Error('This recovery requires the selected Fleet with Assistant migration support');
      const migrate = async write => {
        const result = await effects.run(fleet, ['migrate-assistant', '--configuration', configPath, ...(write ? ['--write'] : []), '--json'], { env });
        const report = JSON.parse(result.stdout);
        if (report?.version !== 1 || report.write !== write || !['absent', 'current', write ? 'migrated' : 'planned'].includes(report.state))
          throw new Error('Unrecognised Assistant migration report');
        return report;
      };
      const save = entry => {
        effects.writeJson(statePath, JSON.stringify(entry) + '\n');
        effects.syncFleetUpdatePath(statePath, home);
        prior = entry;
      };
      const preview = prior?.phase === 'resume' ? null : await migrate(false);
      if (!prior && preview.state !== 'planned') return { state: 'ordinary' };
      if (!capabilities.includes('service.refresh-v1')) throw new Error('The selected Fleet cannot verify refreshed service definitions');
      const manager = serviceManager(effects, home);
      if (prior?.phase !== 'resume') {
        effects.out(info('Finish any standalone Fleet administration commands and keep them closed during this update.'));
        if (prior) await manager.reload(manager.paths.filter(service => prior.services.includes(service.key)));
        let { binPath, services } = await selectedServices(effects, fleet, env, manager, { expectedBin: prior?.fleetBin });
        if (!prior && services.some(service => service.running && service.disabled))
          throw new Error('A loaded Fleet job is disabled in launchd. Reconcile its load and startup settings before retrying');
        if (!prior) save({ version: 1, configuration: configPath, profile: profilePath, fleetBin: binPath, phase: 'prepared',
          services: services.map(service => service.key), running: services.filter(service => service.running).map(service => service.key),
          disabled: services.filter(service => service.disabled).map(service => service.key) });
        verifyRetainedServices(services, prior);
        await manager.prepare(services);
        ({ services } = await selectedServices(effects, fleet, env, manager, { expectedBin: prior.fleetBin }));
        verifyRetainedServices(services, prior);
        if (services.some(service => service.running)) throw new Error('Fleet services are still running after the stop');
        const stoppedPlan = await migrate(false);
        if (stoppedPlan.state === 'planned') {
          await assertLegacyFleetWritersIdle(effects, { home, configuration: configPath, profile: env.OURS_CONFIG });
          save({ ...prior, phase: 'writing' });
          const applied = await migrate(true);
          if (!['migrated', 'current'].includes(applied.state)) throw new Error('Assistant migration did not complete');
          if (typeof applied.backupPath === 'string') effects.out(info(`Assistant migration backup kept at ${shellQuote(applied.backupPath)}.`));
        } else if (stoppedPlan.state !== 'current' || prior.phase !== 'writing') {
          throw new Error('The previous Assistant migration plan changed while Fleet was stopping');
        }
        await configure();
        await refresh();
        ({ services } = await selectedServices(effects, fleet, env, manager, { current: true, expectedBin: prior.fleetBin }));
        verifyRetainedServices(services, prior);
        if (services.some(service => service.running)) throw new Error('Fleet services are running before update completion');
        for (const service of services) effects.syncFleetUpdatePath(service.path, home);
        save({ ...prior, phase: 'resume' });
      }

      // The rename and role defaults are complete and the new registrations
      // were made durable. A retry in this phase may release the gates again.
      await manager.reload(manager.paths.filter(service => prior.services.includes(service.key)));
      const { services: current } = await selectedServices(effects, fleet, env, manager, { current: true, expectedBin: prior.fleetBin });
      verifyRetainedServices(current, prior);
      const retained = current.filter(service => prior.services.includes(service.key));
      await manager.clear(retained, prior);
      for (const service of retained) {
        if (prior.running.includes(service.key) && !service.running) await manager.start(service);
      }
      const { services: after } = await selectedServices(effects, fleet, env, manager, { current: true, expectedBin: prior.fleetBin });
      verifyRetainedServices(after, prior);
      if (effects.platform.platform === 'darwin' && after.some(service => prior.services.includes(service.key)
          && service.disabled !== prior.disabled.includes(service.key)))
        throw new Error('Fleet launchd startup settings were not restored');
      if (after.some(service => prior.running.includes(service.key) && (!service.running
          || (effects.platform.platform === 'linux' && service.runningRelease !== 'current'))))
        throw new Error('A previously running Fleet service did not resume on the selected release');
      effects.removeFile(statePath);
      effects.syncFleetUpdatePath(statePath, home);
      effects.out(ok('Assistant migration completed.'));
      if (prior.running.length) effects.out(ok(`Resumed Fleet services that were running before the update (${prior.running.join(', ')}).`));
      return { state: 'migrated' };
    });
  } catch (error) {
    effects.out(warn(`Fleet Assistant update needs attention (${installerFailure(error)}). Keep any stopped Fleet services stopped and retain migration backups. Re-run the same installer update after resolving this error. Review the migration with ${shown} --json. Installer recovery record ${statePath}.`));
    return { state: 'failed' };
  }
}
