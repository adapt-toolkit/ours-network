import { collectOptionalComponents, validateOptionalComponents } from './optional-components.mjs';
import { hostname } from 'node:os';
import { serverBase } from './gateway.mjs';
import { join, resolve } from 'node:path';
import { PRODUCTS, PLUGIN_ONLY, PLUGIN_ONLY_INTEGRATIONS } from './product.mjs';
import { MIGRATE_FROM_UNSUPPORTED, refuseOldLayout } from './plan.mjs';
import { InstallUsageError } from './target.mjs';
import { heading, info, warn } from './ui.mjs';

const scopes = ['all', 'server', 'client'];
const integrations = ['codex', 'claude-code', 'fleet'];
const valueFlags = new Map(Object.entries({
  '--optional-components': 'optionalComponents', '--container-engine': 'containerEngine', '--container-orchestrator': 'containerOrchestrator', '--server-url': 'serverUrl', '--scope': 'scope', '--action': 'operation', '--mode': 'mode', '--state-dir': 'stateDir',
  '--username': 'localUsername', '--name': 'name', '--surname': 'surname', '--hostname': 'hostname',
  '--identity-name': 'identityName', '--integrations': 'integrations', '--fleet-settings': 'fleetSettingsPath', '--fleet-task-workflow': 'fleetTaskWorkflowAgents',
  '--config': 'config', '--sources': 'sources', '--port': 'port', '--cowork-port': 'coworkPort', '--messenger-port': 'messengerPort',
}));
const boolFlags = new Map([['--compatible', 'compatible'], ['--dry-run', 'dryRun'], ['--migrate', 'migrate'], ['--disable-fleet-agents-setup', 'disableFleetAgentsSetup']]);
const allowed = new Set([...valueFlags.values(), ...boolFlags.values(), 'interactive', 'explicitPorts', 'product']);
const defaults = { port: 3050, coworkPort: 3052, messengerPort: 8420 };
const paths = ['stateDir', 'config', 'sources', 'fleetSettingsPath'];
const nonempty = value => typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);

export function recommendedMode({ platform, arch, release = '' } = {}) {
  if (platform === 'linux' && /microsoft|wsl/i.test(release)) return { mode: 'docker', reason: 'Docker is recommended on Windows and WSL.' };
  if (platform === 'linux' && arch === 'x64') return { mode: 'docker', reason: 'Docker provides the integrated gateway for full-stack setup; native mode is server-only.' };
  if (platform === 'darwin') return { mode: 'docker', reason: 'Docker is recommended on macOS.' };
  if (platform === 'win32') return { mode: 'docker', reason: 'Docker is recommended on Windows; run the installer inside WSL with Docker Desktop.' };
  return { mode: 'docker', reason: 'Docker is recommended for this platform.' };
}

export function validateSetupOptions(input, { interactive = input?.interactive === true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Setup options must be an object');
  if (input.migrateFrom !== undefined) throw new InstallUsageError(MIGRATE_FROM_UNSUPPORTED);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new Error(`Unknown setup option: ${key}`);
  const options = { ...input, scope: input.scope ?? 'all', operation: input.operation ?? 'install', interactive };
  if (!scopes.includes(options.scope)) throw new Error('Scope must be all, server, or client');
  if (!['install', 'update'].includes(options.operation)) throw new Error('Operation must be install or update');
  const server = options.scope !== 'client';
  const client = options.scope !== 'server';
  if (options.optionalComponents !== undefined) {
    options.optionalComponents = validateOptionalComponents(options.optionalComponents);
    if (!server || options.product === PLUGIN_ONLY) throw new Error('--optional-components requires a workspace server installation');
  }
  const suppliedHuman = ['localUsername', 'name', 'surname'].some(key => options[key] !== undefined);
  if (suppliedHuman) {
    for (const key of ['localUsername', 'name', 'surname']) if (!nonempty(options[key])) throw new Error(`Missing human profile option: ${key}`);
    if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(options.localUsername)) throw new Error('Local username must contain 1–30 lowercase letters, digits or hyphens');
    for (const key of ['name', 'surname']) {
      if (options[key].trim().length > 100) throw new Error(`${key} must contain at most 100 characters`);
      options[key] = options[key].trim();
    }
    // Name and Surname together name the person's own identity, which Messenger runs as.
    const person = `${options.name} ${options.surname}`;
    if ([...person].length > 64 || person !== person.normalize('NFC') || /[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(person))
      throw new Error('Name and Surname together must contain at most 64 NFC characters, including the space between them, without slashes or control characters');
    options.hostname = options.hostname?.trim() || defaultHostname();
    if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(options.hostname)) throw new Error('Hostname must contain 1–30 lowercase letters, digits or hyphens');
    const identity = `${options.localUsername}@${options.hostname}`;
    if (options.identityName !== undefined && options.identityName !== identity) throw new Error('--identity-name conflicts with username and hostname');
    options.identityName = identity;
  } else if (options.hostname !== undefined) throw new Error('--hostname requires username, name and surname');
  if (options.disableFleetAgentsSetup !== undefined && typeof options.disableFleetAgentsSetup !== 'boolean') throw new Error('disableFleetAgentsSetup must be a boolean');
  if (options.disableFleetAgentsSetup && options.fleetSettingsPath) throw new Error('--disable-fleet-agents-setup conflicts with --fleet-settings');
  if (options.fleetTaskWorkflowAgents !== undefined) {
    // Fleet owns what the workflow is; the installer only carries which agents the operator named.
    const agents = options.fleetTaskWorkflowAgents;
    if (!Array.isArray(agents) || !agents.length || agents.some(name => typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) || new Set(agents).size !== agents.length)
      throw new Error('--fleet-task-workflow requires unique Fleet agent names separated by commas');
    if (!options.integrations?.includes?.('fleet')) throw new Error('--fleet-task-workflow requires the fleet integration');
    if (options.disableFleetAgentsSetup) throw new Error('--fleet-task-workflow conflicts with --disable-fleet-agents-setup: no agents are configured by this run');
    options.fleetTaskWorkflowAgents = [...agents];
  }
  if (options.product !== undefined) {
    if (!PRODUCTS.includes(options.product)) throw new Error('Product must be workspace or plugin-only');
    if (options.product === PLUGIN_ONLY) {
      if (!server) throw new Error('--plugin-only installs the daemon on this computer; it cannot be combined with client scope');
      if (options.mode !== undefined && !['docker'].includes(options.mode)) throw new Error('--plugin-only runs the daemon in Docker or Podman; native packages are not supported for it');
      if (options.integrations?.some?.(name => !PLUGIN_ONLY_INTEGRATIONS.includes(name))) throw new Error('--plugin-only connects Claude Code and/or Codex; Fleet is part of the complete workspace');
      for (const [key, flag] of [['fleetSettingsPath', '--fleet-settings'], ['fleetTaskWorkflowAgents', '--fleet-task-workflow'], ['disableFleetAgentsSetup', '--disable-fleet-agents-setup'],
        ['name', '--name'], ['surname', '--surname'], ['serverUrl', '--server-url']]) {
        if (options[key] !== undefined && options[key] !== false) throw new Error(`${flag} belongs to the complete workspace and cannot be combined with --plugin-only`);
      }
      if (options.explicitPorts?.some?.(key => key !== 'port')) throw new Error('--plugin-only uses one port; --cowork-port and --messenger-port do not apply');
      options.mode ??= 'docker';
    }
  }
  const missing = [];
  if (server) for (const [key, flag] of [['mode', '--mode'], ['stateDir', '--state-dir'], ['identityName', '--identity-name']]) if (!nonempty(options[key])) missing.push(flag);
  if (client && options.integrations === undefined) missing.push('--integrations (use none to skip)');
  if (!server && !nonempty(options.config)) missing.push('--config');
  if (server && options.operation === 'update' && options.compatible !== true) missing.push('--compatible');
  if (Array.isArray(options.integrations) && options.integrations.includes('fleet') && !interactive && !options.disableFleetAgentsSetup && !nonempty(options.fleetSettingsPath)) missing.push('--fleet-settings');
  if (missing.length) throw new Error(`Missing required setup options: ${missing.join(', ')}`);
  if (options.mode === 'native') options.mode = 'packages';
  if (server && !['packages', 'docker'].includes(options.mode)) throw new Error('Mode must be packages (or native) or docker');
  if (options.containerEngine !== undefined && (!server || options.mode !== 'docker' || !['docker', 'podman'].includes(options.containerEngine))) throw new Error('--container-engine docker|podman requires server container mode');
  if (options.containerOrchestrator !== undefined && (!server || options.mode !== 'docker' || options.containerEngine !== 'podman' || !['compose', 'quadlet'].includes(options.containerOrchestrator))) throw new Error('--container-orchestrator compose|quadlet requires Podman server container mode');
  if (options.serverUrl !== undefined) {
    if (!server || options.mode !== 'docker' || options.operation !== 'install') throw new Error('--server-url requires Docker server installation');
    options.serverUrl = serverBase(options.serverUrl);
  }
  if (server && options.config !== undefined) throw new Error('--config is only valid for client scope');
  if (!server) for (const key of ['mode', 'stateDir', 'identityName', 'localUsername', 'name', 'surname', 'hostname', ...Object.keys(defaults), 'compatible', 'migrate']) {
    if (options[key] !== undefined) throw new Error(`${key} is only valid for server or all scope`);
  }
  if (!client && (options.integrations !== undefined || options.fleetSettingsPath !== undefined)) throw new Error('--integrations and --fleet-settings require all or client scope');
  if (options.integrations !== undefined) {
    if (!Array.isArray(options.integrations) || options.integrations.some(name => !integrations.includes(name)) || new Set(options.integrations).size !== options.integrations.length) throw new Error('Integrations must be unique codex, claude-code, fleet, or none');
    options.integrations = [...options.integrations];
  }
  if (options.fleetSettingsPath !== undefined && !options.integrations?.includes('fleet')) throw new Error('--fleet-settings requires the fleet integration');
  for (const key of paths) if (options[key] !== undefined && !nonempty(options[key])) throw new Error(`Invalid path for ${key}`);
  for (const key of ['compatible', 'migrate']) if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new Error(`${key} must be a boolean`);
  if (server) {
    if (options.identityName !== undefined) {
      if (!nonempty(options.identityName)) throw new Error('Invalid Human identity name');
      options.identityName = options.identityName.trim();
    }
    for (const [key, fallback] of Object.entries(defaults)) {
      options[key] ??= fallback;
      if (!Number.isInteger(options[key]) || options[key] < 1 || options[key] > 65535) throw new Error(`${key} must be an integer port between 1 and 65535`);
    }
    if (new Set(Object.keys(defaults).map(key => options[key])).size !== 3) throw new Error('Server ports must be distinct');
  }
  options.explicitPorts ??= [];
  if (!Array.isArray(options.explicitPorts) || options.explicitPorts.some(key => !Object.hasOwn(defaults, key)) || new Set(options.explicitPorts).size !== options.explicitPorts.length || (!server && options.explicitPorts.length)) throw new Error('Invalid explicitPorts selection');
  options.explicitPorts = [...options.explicitPorts];
  return options;
}

function expandPaths(options, home) {
  const output = { ...options };
  for (const key of paths) if (nonempty(output[key])) {
    const value = output[key];
    if (value === '~' || value.startsWith('~/')) {
      if (!nonempty(home)) throw new Error('Home directory is required to expand ~/ paths');
      output[key] = resolve(home, value === '~' ? '' : value.slice(2));
    } else output[key] = resolve(value);
  }
  return output;
}

export function parseSetupArgs(argv, { home, validate = true } = {}) {
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string')) throw new Error('Arguments must be strings');
  const options = { interactive: false, explicitPorts: [] };
  const seen = new Set();
  const positional = [];
  const put = (key, value) => {
    if (seen.has(key)) throw new Error(`Duplicate or conflicting setup option: ${key}`);
    seen.add(key); options[key] = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) { positional.push(arg); continue; }
    const equal = arg.indexOf('=');
    const flag = equal < 0 ? arg : arg.slice(0, equal);
    if (flag === '--plugin-only') {
      if (equal >= 0) throw new Error(`${flag} takes no value`);
      put('product', PLUGIN_ONLY); continue;
    }
    if (boolFlags.has(flag)) {
      if (equal >= 0) throw new Error(`${flag} takes no value`);
      put(boolFlags.get(flag), true); continue;
    }
    if (flag === '--migrate-from') throw new InstallUsageError(MIGRATE_FROM_UNSUPPORTED);
    if (!valueFlags.has(flag)) throw new Error(`Unknown setup flag: ${flag}`);
    const value = equal < 0 ? argv[++i] : arg.slice(equal + 1);
    if (!nonempty(value) || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    const key = valueFlags.get(flag);
    if (key === 'integrations' || key === 'optionalComponents') put(key, value === 'none' ? [] : value.split(',').map(item => item.trim()));
    else if (key === 'fleetTaskWorkflowAgents') put(key, value.split(',').map(item => item.trim()));
    else if (Object.hasOwn(defaults, key)) {
      if (!/^[1-9]\d*$/.test(value)) throw new Error(`${flag} requires an integer port`);
      put(key, Number(value)); options.explicitPorts.push(key);
    } else put(key, value);
  }
  if (positional.length && scopes.includes(positional[0])) put('scope', positional.shift());
  if (positional.length && ['install', 'update'].includes(positional[0])) put('operation', positional.shift());
  if (positional.length) throw new Error(`Unexpected setup argument: ${positional.join(' ')}`);
  return validate ? validateSetupOptions(expandPaths(options, home), { interactive: false }) : expandPaths(options, home);
}

export function defaultHostname() {
  return hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 30) || 'workspace';
}

const personText = /[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const personPart = value => nonempty(value) && value.trim().length <= 100 && !personText.test(value.trim());
const profileChecks = {
  localUsername: value => /^[a-z0-9][a-z0-9-]{0,29}$/.test(value),
  name: personPart, surname: personPart,
  hostname: value => value === '' || /^[a-z0-9][a-z0-9-]{0,29}$/.test(value.trim()),
};
// The same joined-name rule validateSetupOptions applies.
const personValid = (name, surname) => {
  const person = `${name.trim()} ${surname.trim()}`;
  return [...person].length <= 64 && person === person.normalize('NFC') && !personText.test(person);
};

// Valid supplied profile values are used silently; only missing or invalid ones are asked.
async function collectProfile(effects, options) {
  const fields = [
    ['localUsername', 'Local username: ', () => (effects.username?.() ?? 'me').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 30)],
    ['name', 'Name: ', () => ''], ['surname', 'Surname: ', () => ''], ['hostname', 'Host / machine name (optional): ', () => ''],
  ];
  const valid = key => typeof options[key] === 'string' && profileChecks[key](options[key]);
  const joined = () => !valid('name') || !valid('surname') || personValid(options.name, options.surname);
  fields.splice(0, fields.length, ...fields.filter(([key]) => !valid(key) || (!joined() && (key === 'name' || key === 'surname'))));
  if (!fields.length) return;
  const invalid = fields.filter(([key]) => options[key] !== undefined).map(([key]) => key);
  effects.out(invalid.length ? warn(`Not valid: ${invalid.map(key => ({ localUsername: 'Local username', name: 'Name', surname: 'Surname', hostname: 'Host name' })[key]).join(', ')}. Please enter again.`) : info('Your Ours identity: Name and Surname appear in Messenger.'));
  for (const [key, question, fallback] of fields) {
    for (let attempt = 1; ; attempt++) {
      const value = await effects.askLine(question, fallback());
      if (profileChecks[key](value) && (key !== 'surname' || personValid(options.name, value))) { options[key] = value; break; }
      if (attempt === 3) throw new Error(`Invalid ${key}; nothing was changed`);
      effects.out(warn(key === 'localUsername' || key === 'hostname' ? 'Use 1–30 lowercase letters, digits or hyphens.'
        : 'Use up to 64 characters for Name and Surname together, without slashes or control characters.'));
    }
  }
}

async function integrationDefaults(effects, existing, fleetRequired) {
  const detected = typeof effects.detectHarnesses === 'function' ? await effects.detectHarnesses() : [];
  // A retained full setup keeps the apps it already connected.
  let saved = null;
  try { saved = existing ? effects.readManagedClientProfile?.() : null; } catch { saved = null; }
  const keep = saved && saved.expectedInstanceId === existing.instanceId ? saved.installer?.integrations : undefined;
  const choices = [{ value: 'codex', label: 'Codex' }, { value: 'claude-code', label: 'Claude Code' }, ...(fleetRequired ? [] : [{ value: 'fleet', label: 'Fleet — persistent agents' }])];
  const selected = keep ?? integrations.filter(name => name === 'fleet' || detected.some(item => item.name === name && item.status === 'ok'));
  return { choices, selected };
}

/** The recommended full local setup: a retained installation keeps its folder, runtime and apps; a fresh one uses the defaults. */
export async function choosePodmanOrchestrator(effects) {
  effects.out(info('Compose is the default; Quadlet uses the rootless systemd user manager to supervise Ours services.'));
  return effects.select('How should Podman manage the services?', [
    { value: 'compose', label: 'Compose (recommended)' },
    { value: 'quadlet', label: 'Quadlet (systemd user services)' },
  ], 'compose');
}
async function recommendedSetup(effects, options, fleetRequired) {
  const stateDir = expandPaths({ stateDir: options.stateDir ?? join(effects.home, '.ours-install') }, effects.home).stateDir;
  const existing = refuseOldLayout(effects.readJson(join(stateDir, 'installation.json')), stateDir, effects.readJson);
  if (existing?.mode === 'packages')
    throw new Error('This installation runs natively, which supports the server only. Choose the server-only setup to maintain it (ours-install server); local clients need an installation that runs in Docker or Podman. Nothing was changed.');
  const engine = existing ? (existing.containerEngine === 'podman' ? 'Podman' : 'Docker') : options.containerEngine === 'podman' ? 'Podman' : 'Docker';
  effects.out(heading(existing ? 'Update Ours on this computer' : 'Install Ours on this computer'));
  effects.out(info(existing ? `Recommended: update your existing Ours in ${stateDir} (${engine}), keeping its identities, data and apps.`
    : `Recommended: the server, Fleet and your detected agent apps, in ${stateDir}, running in ${engine}.`));
  const choice = await effects.select('How would you like to continue?', [
    { value: 'recommended', label: existing ? 'Update with recommended setup' : 'Install recommended setup' },
    { value: 'customize', label: 'Customize' },
  ], 'recommended');
  if (choice !== 'recommended') return null;
  options.stateDir = stateDir;
  options.operation ??= existing ? 'update' : 'install';
  options.mode ??= 'docker';
  if (existing) {
    options.mode = existing.mode;
    if (existing.containerEngine) options.containerEngine ??= existing.containerEngine;
    if (existing.containerOrchestrator) options.containerOrchestrator ??= existing.containerOrchestrator;
  }
  if (!existing && options.containerEngine === 'podman' && options.containerOrchestrator === undefined) options.containerOrchestrator = await choosePodmanOrchestrator(effects);
  const human = ['localUsername', 'name', 'surname'].some(key => options[key] !== undefined);
  // Supplied profile inputs never rename a retained root.
  if (existing?.messengerIdentity && !human) options.identityName ??= existing.messengerIdentity;
  else if (human || options.identityName === undefined) await collectProfile(effects, options);
  for (const [key, fallback] of Object.entries(defaults)) options[key] ??= existing?.[key] ?? fallback;
  if (options.integrations === undefined) {
    const { selected } = await integrationDefaults(effects, existing, fleetRequired);
    options.integrations = fleetRequired || !existing ? [...selected.filter(name => name !== 'fleet'), 'fleet'] : selected;
  }
  if (options.operation === 'update') {
    effects.out(info('The update keeps identities and messages and makes a recovery backup first.'));
    options.compatible ??= await effects.ask('Update now and keep a recovery backup?', true);
    if (!options.compatible) throw new Error('Update cancelled; nothing was changed');
  }
  await collectOptionalComponents(effects, options, existing);
  return validateSetupOptions(expandPaths(options, effects.home), { interactive: true });
}

export async function collectSetupOptions(effects, presets = {}) {
  if (effects.interactive !== true) throw new Error('Interactive setup requires a TTY; provide the complete CLI options instead');
  const options = { ...presets, interactive: true, explicitPorts: presets.explicitPorts ?? [] };
  const scopeChoices = [
    { value: 'all', label: 'Everything on this computer' },
    { value: 'server', label: 'Server only' },
    { value: 'client', label: 'Connect this computer to an existing server' },
  ];
  if (options.scope === undefined) {
    effects.out(info('Everything runs the server here and connects your apps; client-only uses a server you already have.'));
    options.scope = await effects.select('What would you like to set up?', scopeChoices, 'all');
  }
  if (!scopes.includes(options.scope)) throw new Error('Scope must be all, server, or client');
  // A full local setup started for the complete workspace (--disable-fleet-agents-setup) always includes Fleet.
  const fleetRequired = options.scope === 'all' && options.disableFleetAgentsSetup === true;
  // A preset full local setup (the App command) starts with one choice: the recommended setup or Customize.
  if (presets.scope === 'all') {
    const recommended = await recommendedSetup(effects, options, fleetRequired);
    if (recommended) return recommended;
  }
  let existing;
  if (options.scope !== 'client') {
    const recommendedRoot = join(effects.home, '.ours-install');
    if (!options.stateDir) {
      effects.out(info('Ours keeps its programs and data (identities, messages) in one folder.'));
      const location = await effects.select('Where should server programs and data be stored?', [
        { value: 'recommended', label: `${recommendedRoot} (recommended)` },
        { value: 'custom', label: 'Choose another folder' },
      ], 'recommended');
      options.stateDir = location === 'recommended' ? recommendedRoot : await effects.askLine('Folder for server programs and data: ', recommendedRoot);
    }
    options.stateDir = expandPaths({ stateDir: options.stateDir }, effects.home).stateDir;
    existing = refuseOldLayout(effects.readJson(join(options.stateDir, 'installation.json')), options.stateDir, effects.readJson);
  }
  if (options.operation === undefined) {
    if (existing || options.scope === 'client') {
      effects.out(info(existing ? `Ours is already installed in ${options.stateDir}. Update keeps your identities and data; repair reruns setup.`
        : 'Install connects your apps; update refreshes them and keeps the server connection.'));
      options.operation = await effects.select('What should happen?', [
        { value: 'install', label: existing ? 'Repair this installation' : 'Install and configure' },
        { value: 'update', label: existing ? 'Update (recommended)' : 'Update an existing installation' },
      ], existing ? 'update' : 'install');
    } else options.operation = 'install';
  }
  if (options.scope !== 'client') {
    // Native runs the server only: local clients need the container gateway. A retained
    // native installation keeps its mode, so a full setup of it cannot finish.
    if (options.scope === 'all' && existing?.mode === 'packages')
      throw new Error('This installation runs natively, which supports the server only. Choose the server-only setup to maintain it (ours-install server); local clients need an installation that runs in Docker or Podman. Nothing was changed.');
    // A retained installation keeps its runtime, so there is nothing to choose.
    const retained = existing ? (existing.mode === 'docker' && existing.containerEngine === 'podman' ? 'podman' : existing.mode) : undefined;
    let runtime = options.mode ?? retained;
    if (runtime === undefined) {
      const nativeOffered = options.scope === 'server';
      effects.out(info(nativeOffered ? 'Native runs directly on this computer; Docker and Podman run in containers and must be installed and running.'
        : 'Ours runs in containers; Docker or Podman must be installed and running.'));
      runtime = await effects.select('How should the server run?', [
        { value: 'docker', label: 'Docker (recommended)' }, { value: 'podman', label: 'Podman' },
        ...(nativeOffered ? [{ value: 'packages', label: 'Native packages' }] : []),
      ], recommendedMode({ ...effects.platform, arch: effects.platform?.arch ?? process.arch }).mode);
    }
    options.mode = runtime === 'podman' ? 'docker' : runtime;
    if (runtime === 'podman') options.containerEngine ??= 'podman';
    if (existing?.containerEngine) options.containerEngine ??= existing.containerEngine;
    if (existing?.containerOrchestrator) options.containerOrchestrator ??= existing.containerOrchestrator;
    if (!existing && options.containerEngine === 'podman' && options.containerOrchestrator === undefined) options.containerOrchestrator = await choosePodmanOrchestrator(effects);
    const human = ['localUsername', 'name', 'surname'].some(key => options[key] !== undefined);
    // Supplied profile inputs never rename a retained root.
    if (existing?.messengerIdentity && !human) options.identityName ??= existing.messengerIdentity;
    else if (human || options.identityName === undefined) await collectProfile(effects, options);
    for (const [key, fallback] of Object.entries(defaults)) options[key] ??= existing?.[key] ?? fallback;
    if (options.operation === 'update') {
      effects.out(info('The update keeps identities and messages and makes a recovery backup first; compatibility with older data is not guaranteed.'));
      options.compatible ??= await effects.ask('Proceed with this update and keep a recovery backup?', false);
    }
  } else {
    const savedProfile = join(effects.home, '.ours-client', 'profile.json');
    if (!options.config) {
      effects.out(info('A connection profile names the server and its private access credential.'));
      const connection = await effects.select('Which server connection should this computer use?', [
        { value: 'saved', label: 'Use the saved server connection' }, { value: 'file', label: 'Choose a connection profile file' },
      ], effects.readJson(savedProfile) ? 'saved' : 'file');
      options.config = connection === 'saved' ? savedProfile : await effects.askLine('Connection profile file: ', savedProfile);
    }
  }
  if (options.scope !== 'server' && options.integrations === undefined) {
    const { choices, selected } = await integrationDefaults(effects, existing, fleetRequired);
    effects.out(info(fleetRequired ? 'Fleet is included. Choose agent apps to connect.' : 'Choose apps to connect. Fleet agents stay stopped until you start them.'));
    const chosen = await effects.multiselect('Which integrations should be configured?', choices, selected.filter(name => choices.some(choice => choice.value === name)));
    options.integrations = fleetRequired ? [...chosen.filter(name => name !== 'fleet'), 'fleet'] : chosen;
    if (options.integrations.includes('fleet') && !options.disableFleetAgentsSetup && !options.fleetSettingsPath) {
      effects.out(info('Fleet needs model and agent settings; its roles will not start automatically.'));
      const fleetMode = await effects.select('How should Fleet be configured?', [
        { value: 'wizard', label: 'Configure interactively with Fleet' }, { value: 'file', label: 'Use a prepared settings file' },
      ], 'wizard');
      if (fleetMode === 'file') options.fleetSettingsPath = await effects.askLine('Fleet settings file: ', '');
    }
  }
  effects.out(info('Recommended settings use the standard ports and this installer’s release.'));
  const advanced = await effects.select('Installation settings', [
    { value: 'recommended', label: 'Use recommended settings' }, { value: 'custom', label: 'Customize' },
  ], 'recommended');
  if (advanced === 'custom') {
    if (options.scope !== 'client') {
      effects.out(info('Use three different available ports; an existing installation keeps its recorded ports.'));
      for (const key of Object.keys(defaults)) {
        const label = { port: 'Daemon', coworkPort: 'Cowork', messengerPort: 'Messenger' }[key];
        const value = await effects.askLine(`${label} port: `, String(options[key]));
        if (!/^[1-9]\d*$/.test(value)) throw new Error(`${label} port must be an integer`);
        options[key] = Number(value); options.explicitPorts.push(key);
      }
    }
    effects.out(info('A source override replaces the packaged release; leave it empty unless you are developing Ours.'));
    const sources = await effects.askLine('Source policy override file (optional): ', '');
    if (sources.trim()) options.sources = sources;
  }
  await collectOptionalComponents(effects, options, existing);
  const validated = validateSetupOptions(expandPaths(options, effects.home), { interactive: true });
  const scopeLabel = scopeChoices.find(choice => choice.value === validated.scope).label;
  effects.out(info(`Setup: ${scopeLabel}; ${validated.operation}${validated.mode ? ` using ${validated.mode === 'packages' ? 'native packages' : validated.containerEngine === 'podman' ? 'Podman' : 'Docker'} in ${validated.stateDir}` : ` from ${validated.config}`}; integrations: ${validated.integrations?.join(', ') || 'none'}. Nothing changes until you continue.`));
  if (!await effects.ask('Continue with this setup?', true)) throw new Error('Setup cancelled; nothing was changed');
  return validated;
}
