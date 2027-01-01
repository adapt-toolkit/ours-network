import { installedImage } from './image-acquisition.mjs';
import * as fs from 'node:fs';
import { join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { installationPaths, SERVER_SERVICES } from './plan.mjs';
import { runContainer } from './container-engine.mjs';
import { isPluginOnly } from './product.mjs';
import { scanSource } from '../assets/scripts/maintenance/state-archive.mjs';
import { recordNames, readBuildRecords } from '../assets/scripts/maintenance/build-context.mjs';

const PROVENANCE_DIRECTORY = '.ours-provenance';

function privateFile(path) {
  const stat = fs.lstatSync(path);
  if (!stat.isFile()) {
    throw new Error(`Unsafe managed state file: ${path}`);
  }
  return fs.readFileSync(path);
}

function readConfig(path) {
  const value = JSON.parse(privateFile(path));
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Managed configuration must be an object');
  return value;
}

function pathExists(path) {
  try { fs.lstatSync(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** Offline validation of stopped native state against the selected build. */
export function validatePackageState(record, tree = installationPaths(record).state) {
  const paths = installationPaths(record);
  const physical = path => join(tree, relative(paths.state, path));
  scanSource(tree, { uid: process.getuid(), gid: process.getgid() });
  const records = readBuildRecords(record.workDir);
  const BUILD_RECORDS = recordNames(records);
  for (const component of SERVER_SERVICES) {
    const marker = join(physical(paths[component]), PROVENANCE_DIRECTORY);
    if (fs.readdirSync(marker).sort().join() !== [...BUILD_RECORDS].sort().join()) {
      throw new Error(`Incomplete ${component} provenance`);
    }
    for (const name of BUILD_RECORDS) {
      if (!privateFile(join(marker, name)).equals(records[name])) {
        throw new Error(`Stored ${component} differs from the selected build`);
      }
    }
    const configPath = join(physical(paths[component]), 'config.json');
    if (pathExists(configPath)) readConfig(configPath);
  }
  const daemon = readConfig(physical(paths.config));
  const profile = readConfig(join(physical(paths.mcp), 'profile.json'));
  if (daemon.stateDir !== paths.daemon || daemon.port !== record.port
    || profile.expectedInstanceId !== record.instanceId
    || profile.credentialPath !== join(paths.daemon, 'daemon-token')
    || profile.endpoint !== `http://127.0.0.1:${record.port}`
    // Current installations keep no MCP section in the daemon configuration; a retained one must still agree.
    || (daemon.networkMcp !== undefined && (daemon.networkMcp?.applicationConfigPath !== join(paths.mcp, 'config.json')
      || JSON.stringify(daemon.networkMcp?.profile) !== JSON.stringify(profile)))) {
    throw new Error('Daemon/MCP deployment configuration is inconsistent');
  }
  if (pathExists(join(physical(paths.mcp), 'config.json'))) readConfig(join(physical(paths.mcp), 'config.json'));
  if (readConfig(join(physical(paths.cowork), 'config.json')).stateDir !== paths.cowork) {
    throw new Error('Cowork configuration selects another state directory');
  }
  for (const credential of [profile.credentialPath, ...Object.values(paths.credentials)]) {
    if (!privateFile(physical(credential)).length) throw new Error('Managed credential is empty');
  }
}

// Asks the SELECTED SDK, which alone knows what its daemon can read. An SDK
// without this entry has no such rule of its own, so it refuses nothing here.
const STATE_LAYOUT_CHECK = `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const [anchor, stateDir] = process.argv.slice(1);
let entry, refused = false;
try { entry = createRequire(anchor).resolve('@ours.network/sdk/state-layout'); }
catch (error) { if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error; }
if (entry) {
  try { (await import(pathToFileURL(entry).href)).assertNoOldStateLayout(stateDir); }
  catch (error) { if (error?.code !== 'STATE_DIR_NOT_EMPTY_OLD_LAYOUT') throw error; refused = true; }
}
process.stdout.write(JSON.stringify({ refused }));
`;
export const OLD_STATE_REFUSED = 'The selected release cannot use this installation\'s data: it comes from a release in which agents had no permanent ID. '
  + 'Nothing was changed and the current version keeps running. There is no conversion: identities, contacts, rooms and saved Fleet addresses do not carry over. '
  + 'To move to the new release and keep the old data on disk: '
  + '1) install the new installer itself: "npm install -g @ours.network/install@3"; '
  + '2) run "ours-install server uninstall --state-dir /path/to/old-installation": it stops the old server and removes its services, but keeps its stored data; '
  + '3) if ~/.ours-client holds the connection to that old server, rename it to a free name: "mv ~/.ours-client ~/.ours-client-2x"; '
  + '4) run "ours-install --state-dir /path/to/new-installation" with a new folder and choose the same kind of installation as before.';

/** Before an update stops anything: refuse stored state that the candidate daemon cannot read. */
export async function refuseOldDaemonState(record, candidate, effects) {
  let result;
  if (record.mode === 'docker') {
    result = await withComposeDefinition(record, {
      services: {
        'state-check': {
          image: installedImage(candidate, 'runtime'), platform: 'linux/amd64',
          user: `${record.uid ?? 1000}:${record.gid ?? 1000}`,
          network_mode: 'none', read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'],
          entrypoint: ['node'], environment: { HOME: '/tmp' },
          volumes: [{ type: 'volume', source: 'storage', target: '/storage', read_only: true, volume: { nocopy: true } }],
        },
      },
      volumes: { storage: { external: true, name: `${record.project}_server-storage` } },
    }, path => runContainer(effects, record, ['compose', '--file', path, '--project-name', `${record.project}-check`,
      'run', '--rm', '--no-deps', '-T', 'state-check', '--input-type=module', '-e', STATE_LAYOUT_CHECK, '/opt/ours/package.json', '/storage/state/daemon']));
  } else {
    result = await effects.run(process.execPath, ['--input-type=module', '-e', STATE_LAYOUT_CHECK,
      join(candidate.workDir, 'package.json'), installationPaths(record).daemon]);
  }
  let refused;
  try { ({ refused } = JSON.parse(result.stdout)); } catch { /* reported below */ }
  if (typeof refused !== 'boolean') throw new Error('The stored daemon state could not be checked against the selected release');
  if (refused) throw new Error(OLD_STATE_REFUSED);
}

async function withComposeDefinition(record, definition, run) {
  const path = join(record.root, `.validation-compose-${randomUUID()}.json`);
  try {
    fs.writeFileSync(path, JSON.stringify(definition), { mode: 0o600, flag: 'wx' });
    return await run(path);
  } finally {
    fs.rmSync(path, { force: true });
  }
}

/** Offline validation of stopped Docker state in the selected maintenance image. */
export async function validateDockerState(record, effects) {
  const mount = (target, subpath, readOnly) => ({ type: 'volume', source: 'storage', target, read_only: readOnly, volume: { nocopy: true, ...(subpath ? { subpath } : {}) } });
  const definition = {
    services: {
      'state-operation': {
        image: installedImage(record, 'maintenance'), platform: 'linux/amd64',
        user: `${record.uid ?? 1000}:${record.gid ?? 1000}`,
        network_mode: 'none', read_only: true, cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'], tmpfs: ['/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777'],
        // Retained maintenance images from earlier installers ship the same validate entrypoint.
        entrypoint: ['node', '/opt/ours/docker/docker-layout-conversion.mjs'],
        environment: { HOME: '/tmp', OURS_DAEMON_ID: record.instanceId, OURS_SERVER_APPLICATIONS: isPluginOnly(record) ? 'daemon' : '' },
        // A collaboration-tools installation has no Cowork state to mount.
        volumes: [mount('/storage'), mount('/var/lib/ours', 'state/daemon', true),
          ...(isPluginOnly(record) ? [] : [mount('/var/lib/ours-cowork', 'state/cowork', false)])],
      },
    },
    volumes: { storage: { external: true, name: `${record.project}_server-storage` } },
  };
  await withComposeDefinition(record, definition, path => runContainer(effects, record, ['compose', '--file', path, '--project-name', record.project,
    'run', '--rm', '--no-deps', '-T', 'state-operation', 'validate']));
}
