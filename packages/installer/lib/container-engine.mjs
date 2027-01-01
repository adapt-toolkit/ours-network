import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

export const engineName = record => record.containerEngine === undefined ? 'docker' : record.containerEngine;
export const orchestratorName = record => record.containerOrchestrator ?? 'compose';
// Podman store IDs are legacy metadata; the selected local endpoint scopes resources.
export const sameEngineStore = (a,b) => a.engine === b.engine &&
  (a.engine === 'podman' ? a.endpoint === b.endpoint : a.storeId === b.storeId);
const path = value => typeof value === 'string' && isAbsolute(value) && resolve(value) === value && !/[\x00-\x1f]/.test(value);
export function validateEngineBinding(binding, record) {
  if (!binding || !['docker', 'podman'].includes(binding.engine) || !path(binding.endpoint)
    || typeof binding.storeId !== 'string' || !/^[0-9a-f]{64}$/.test(binding.storeId) || Object.keys(binding).some(key => !['engine', 'endpoint', 'storeId'].includes(key))
    || (record && (record.mode !== 'docker' || binding.engine !== engineName(record)
      || (binding.engine === 'podman' && binding.endpoint !== record.containerBinding?.socket)))) {
    throw new Error('Invalid retained engine binding');
  }
}
function retainedEngineBinding(record) {
  if (record.engineBinding === undefined && record.protectedGenerations === undefined) return undefined;
  validateEngineBinding(record.engineBinding, record);
  return record.engineBinding;
}

function engineJson(text) {
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid engine inspection JSON'); }
}

const endpointOptions = endpoint => ({ DOCKER_HOST: 'unix://' + endpoint, DOCKER_CONTEXT: undefined,
  DOCKER_TLS_VERIFY: undefined, DOCKER_CERT_PATH: undefined, CONTAINER_HOST: undefined, CONTAINER_CONNECTION: undefined });

async function observeStore(effects, engine, endpoint) {
  const local = effects.localSocket(endpoint);
  if (!path(local) || local !== endpoint) throw new Error('Retained local engine socket changed');
  const url = 'unix://' + endpoint;
  const args = engine === 'docker' ? ['--host', url, 'info', '--format', '{{json .}}'] : ['--remote', '--url', url, 'info', '--format', 'json'];
  const info = engineJson((await effects.run(engine, args, {env:endpointOptions(endpoint), sensitive:true})).stdout);
  let identity;
  if (engine === 'docker') {
    if (typeof info.ID !== 'string' || !info.ID || !path(info.DockerRootDir) || !info.Driver || info.OSType !== 'linux'
      || !['x86_64','amd64'].includes(info.Architecture)) throw new Error('Cannot identify the local Linux amd64 Docker store');
    identity = [engine, info.ID, info.DockerRootDir, info.Driver];
  } else {
    const store = info.store;
    if (info.host?.security?.rootless !== true || !path(store?.graphRoot) || !path(store.runRoot) || !store.graphDriverName
      || !['amd64','x86_64'].includes(info.host.arch) || info.host.os !== 'linux') throw new Error('Cannot identify the rootless Linux amd64 Podman store');
    // Podman has no durable store generation ID. Keep the serialized field only
    // for compatibility with migration journals; local filesystem metadata is
    // not identity across mounts or reboots.
    return {engine, endpoint, storeId: '0'.repeat(64)};
  }
  return {engine, endpoint, storeId:createHash('sha256').update(JSON.stringify(identity)).digest('hex')};
}

/** Observe the selected local endpoint. Never let a bound invocation rediscover a default context. */
export async function inspectEngineBinding(effects, record) {
  const engine = engineName(record);
  let endpoint = record.engineBinding?.endpoint;
  if (engine === 'podman') {
    const socket=record.containerBinding?.socket ?? effects.env?.OURS_PODMAN_SOCKET ?? '/run/user/'+process.getuid()+'/podman/podman.sock';
    if (effects.localSocket(socket)!==socket) throw new Error('Podman requires an existing canonical local socket');
    const dockerOverrides={DOCKER_CONTEXT:undefined,DOCKER_HOST:undefined};
    try { await bindPodman({...effects,env:{...effects.env,...dockerOverrides},run:(cmd,args,opts={})=>
      effects.run(cmd,args,{...opts,env:{...opts.env,...dockerOverrides}})}, record); } catch(error) { if(error instanceof SyntaxError) throw new Error('Invalid Podman inspection JSON'); throw error; }
    endpoint = record.containerBinding.socket;
  } else if (!endpoint) {
    const env = effects.env ?? {};
    if (env.DOCKER_HOST && env.DOCKER_CONTEXT) throw new Error('Conflicting Docker host and context');
    const host = env.DOCKER_HOST || engineJson((await effects.run('docker', ['context','inspect', ...(env.DOCKER_CONTEXT ? [env.DOCKER_CONTEXT] : [])], {sensitive:true})).stdout)[0]?.Endpoints?.docker?.Host;
    if (typeof host !== 'string' || !host.startsWith('unix://') || !path(host.slice(7))) throw new Error('Migration requires a local Docker socket');
    endpoint = effects.localSocket(host.slice(7));
  }
  if(engine==='docker') {
    const url='unix://'+endpoint;
    const version=engineJson((await effects.run('docker',['--host',url,'version','--format','{{json .Server}}'],
      {env:endpointOptions(endpoint),sensitive:true})).stdout);
    const api=/^(\d+)\.(\d+)$/.exec(version?.ApiVersion??'');
    if (!version.Components?.some(c=>c.Name==='Engine') || !api || +api[1]<1 || (+api[1]===1 && +api[2]<45))
      throw new Error('Migration requires Docker Engine with volume subpath API support');
  }
  const observed = await observeStore(effects,engine,endpoint);
  if (record.engineBinding && (record.engineBinding.endpoint !== endpoint ||
    (engine === 'docker' && record.engineBinding.storeId !== observed.storeId)))
    throw new Error('Retained engine store binding changed');
  return engine === 'podman' && record.engineBinding ? {...record.engineBinding} : observed;
}

export async function runBoundContainer(effects, binding, command, argv, options = {}) {
  validateEngineBinding(binding);
  if (command !== binding.engine) throw new Error('Command differs from retained engine');
  if (command === 'docker') {
    const {storeId} = await observeStore(effects, command, binding.endpoint);
    if (storeId !== binding.storeId) throw new Error('Retained engine store binding changed');
  }
  const url = 'unix://' + binding.endpoint;
  const prefix = command === 'docker' ? ['--host', url] : ['--remote','--url',url];
  return effects.run(command, [...prefix, ...argv], {...options,env:{...options.env,...endpointOptions(binding.endpoint)}});
}

export function validateContainerEngine(record) {
  retainedEngineBinding(record);
  const engine = engineName(record);
  if (!['docker', 'podman'].includes(engine) || (record.mode !== 'docker' && (record.containerEngine !== undefined || record.containerBinding !== undefined))) throw new Error('Invalid container engine selection');
  if (record.containerOrchestrator !== undefined && (record.mode !== 'docker' || engine !== 'podman' || !['compose', 'quadlet'].includes(record.containerOrchestrator))) throw new Error('Invalid container orchestrator selection');
  const b = record.containerBinding;
  if (engine === 'docker') {
    if (b !== undefined) throw new Error('Unexpected Docker backend binding');
    return;
  }
  if (!b || b.version !== 1 || !Number.isInteger(b.uid) || b.uid <= 0 || !path(b.graphRoot) || !path(b.runRoot)
    || !/^[a-f0-9]{64}$/.test(b.namespaceDigest ?? '') || !path(b.socket) || !path(b.provider) || typeof b.driver !== 'string' || !/^[a-z0-9]+$/.test(b.driver)
    || Object.keys(b).some(k => !['version', 'uid', 'graphRoot', 'runRoot', 'socket', 'provider', 'driver', 'namespaceDigest'].includes(k))) throw new Error('Invalid rootless Podman backend binding');
}
function podmanEnvironment(record, env, uid) {
  validateContainerEngine(record);
  const b = record.containerBinding;
  if (uid !== b.uid) throw new Error('Podman installation belongs to another rootless owner');
  for (const key of ['CONTAINER_HOST', 'CONTAINER_CONNECTION', 'CONTAINERS_STORAGE_CONF', 'CONTAINERS_CONF', 'PODMAN_USERNS', 'STORAGE_DRIVER', 'STORAGE_OPTS']) {
    if (env[key]) throw new Error(`${key} conflicts with the retained local Podman backend`);
  }
  if ((env.OURS_PODMAN_SOCKET && env.OURS_PODMAN_SOCKET !== b.socket) || env.DOCKER_CONTEXT || (env.DOCKER_HOST && env.DOCKER_HOST !== `unix://${b.socket}`)
    || (env.PODMAN_COMPOSE_PROVIDER && env.PODMAN_COMPOSE_PROVIDER !== b.provider)) throw new Error('Environment conflicts with the retained Podman backend/provider');
  return { DOCKER_CONTEXT: undefined, DOCKER_HOST: `unix://${b.socket}`, PODMAN_COMPOSE_PROVIDER: b.provider, PODMAN_COMPOSE_WARNING_LOGS: 'false' };
}
/** The only container command boundary. Legacy records keep their Docker path. */
export async function runContainer(effects, record, args, options = {}) {
  const binding = retainedEngineBinding(record);
  let run;
  if (binding) {
    if (!effects.runBoundContainer) throw new Error('Bound engine execution is unavailable. Verify the retained engine binding before continuing.');
    // Address the retained local endpoint; Docker also verifies its daemon store ID.
    run = effects.runBoundContainer.bind(effects, binding);
  } else run = (command, argv, options) => effects.run(command, argv, options);
  if (engineName(record) === 'docker') return run('docker', args, options);
  const env = { ...(effects.env ?? {}), ...(options.env ?? {}) };
  if (binding) { delete env.DOCKER_CONTEXT; delete env.DOCKER_HOST; }
  const selected = podmanEnvironment(record, env, process.getuid?.());
  const b = record.containerBinding;
  if (args[0] === 'build' && !args.some(arg => arg === '--format' || arg.startsWith('--format='))) args = ['build', '--format', 'docker', ...args.slice(1)];
  // Docker reports a missing object as 1; Podman inspect uses 125. Probe exact
  // existence separately so transport/permission failures are never absence.
  if (['image', 'volume', 'container'].includes(args[0]) && args[1] === 'inspect' && options.allowCodes?.includes(1)) {
    const found = await runContainer(effects, record, [args[0], 'exists', args.at(-1)], { ...options, allowCodes: [1] });
    if (found.code === 1) return { code: 1, stdout: '', ok: false };
  }
  // Native commands and the Compose provider must address the SAME local store.
  const prefix = binding ? [] : args[0] === 'compose' ? ['--remote', '--url', `unix://${b.socket}`] : ['--remote=false', '--root', b.graphRoot, '--runroot', b.runRoot, '--storage-driver', b.driver];
  const result = await run('podman', [...prefix, ...args],
    { ...options, env: { ...options.env, ...selected } });
  if (args[0] === 'image' && args[1] === 'inspect' && !args.includes('--format') && result.code === 0) {
    const images = JSON.parse(result.stdout);
    for (const value of images) if (/^[a-f0-9]{64}$/.test(value.Id)) value.Id = `sha256:${value.Id}`;
    return { ...result, stdout: JSON.stringify(images) };
  }
  if (args[0] === 'network' && args[1] === 'inspect' && !args.includes('--format') && result.code === 0) {
    const networks = JSON.parse(result.stdout);
    for (const value of networks) {
      value.Name ??= value.name;
      value.Id ??= value.id;
      value.Labels ??= value.labels;
    }
    return { ...result, stdout: JSON.stringify(networks) };
  }
  return result;
}
/**
 * Inspect any number of objects, a small group at a time: a computer can hold hundreds of
 * them, and a full description is often 10 KB. Every requested object must be answered for,
 * so a partial answer is never taken for a complete one.
 */
export async function inspectObjects(effects, record, kind, ids, { format, parse = engineJson, group = 50, ...options } = {}) {
  const values = [];
  for (let start = 0; start < ids.length; start += group) {
    const part = ids.slice(start, start + group);
    const { stdout } = await runContainer(effects, record, [kind, 'inspect', ...(format ? ['--format', format] : []), ...part], options);
    const found = format ? stdout.split('\n').filter(Boolean).map(line => parse(line)) : parse(stdout);
    if (!Array.isArray(found) || found.length !== part.length) throw new Error('Engine inventory changed during inspection');
    values.push(...found);
  }
  return values;
}
export function namespaceDigest(info) {
  const maps = info.host?.idMappings;
  const normalized = ['uidmap', 'gidmap'].map(key => {
    const rows = maps?.[key];
    if (!Array.isArray(rows) || !rows.length) throw new Error('Podman user namespace mappings are unavailable');
    return rows.map(row => {
      const values = [row.container_id, row.host_id, row.size];
      if (values.some(value => !Number.isInteger(value) || value < 0) || row.size < 1) throw new Error('Invalid Podman namespace mapping');
      return values;
    }).sort((a, b) => a[0] - b[0]);
  });
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
export async function bindPodman(effects, record) {
  if (effects.platform.platform !== 'linux' || process.getuid?.() === 0) throw new Error('Podman server installation requires a non-root Linux user');
  const env = effects.env ?? {};
  const provider = record.containerBinding?.provider ?? env.PODMAN_COMPOSE_PROVIDER;
  if (!path(provider)) throw new Error('Set PODMAN_COMPOSE_PROVIDER to an absolute standalone Docker Compose executable path');
  // Reject ambient redirection before even probing an unbound store.
  for (const key of ['CONTAINER_HOST', 'CONTAINER_CONNECTION', 'CONTAINERS_STORAGE_CONF', 'CONTAINERS_CONF', 'PODMAN_USERNS', 'STORAGE_DRIVER', 'STORAGE_OPTS', 'DOCKER_CONTEXT']) {
    if (env[key]) throw new Error(`${key} conflicts with local rootless Podman`);
  }
  const info = JSON.parse((await effects.run('podman', ['--remote=false', 'info', '--format', 'json'])).stdout);
  if (info.host?.security?.rootless !== true) throw new Error('Podman must report rootless=true');
  const socket = record.containerBinding?.socket ?? env.OURS_PODMAN_SOCKET ?? info.host.remoteSocket?.path;
  const observed = { version: 1, uid: process.getuid(), graphRoot: info.store?.graphRoot, runRoot: info.store?.runRoot, driver: info.store?.graphDriverName, socket, provider, namespaceDigest: namespaceDigest(info) };
  validateContainerEngine({ ...record, containerBinding: observed });
  if (record.containerBinding && Object.keys(observed).some(k => observed[k] !== record.containerBinding[k])) throw new Error('Podman backend differs from retained installation');
  podmanEnvironment({ ...record, containerBinding: observed }, env, process.getuid());
  const api = JSON.parse((await effects.run('podman', ['--remote', '--url', `unix://${socket}`, 'info', '--format', 'json'])).stdout);
  if (api.host?.security?.rootless !== true || api.store?.graphRoot !== observed.graphRoot || api.store?.runRoot !== observed.runRoot || api.store?.graphDriverName !== observed.driver || namespaceDigest(api) !== observed.namespaceDigest) throw new Error('Podman socket does not address the selected rootless storage; enable the user podman.socket');
  const version = (await effects.run(provider, ['version', '--short'])).stdout.trim();
  const match = /^v?(\d+)\.(\d+)\./.exec(version);
  if (!match || +match[1] < 2 || (+match[1] === 2 && +match[2] < 35)) throw new Error('Standalone Docker Compose 2.35+ is required');
  record.containerBinding = observed;
}

/** Resolve Compose rather than maintaining a second, drifting build definition. */
export function nativeBuildCommands(config, services, env = {}) {
  const commands = [], seen = new Set();
  for (const name of services) {
    const service = config.services?.[name], build = service?.build;
    if (!build || typeof build !== 'object' || !path(build.context) || !service.image) throw new Error(`Missing resolved build definition for ${name}`);
    const supported = ['context', 'dockerfile', 'target', 'args', 'secrets', 'cache_from', 'cache_to', 'platforms', 'labels', 'no_cache', 'pull'];
    if (Object.keys(build).some(k => !supported.includes(k))) throw new Error(`Unsupported Podman build option for ${name}`);
    const args = ['build', '--format', 'docker', '--layers', '--file', resolve(build.context, build.dockerfile ?? 'Dockerfile'), '--tag', service.image];
    if (build.target) args.push('--target', build.target);
    const platforms = build.platforms ?? (service.platform ? [service.platform] : []);
    if (platforms.length > 1) throw new Error('Multi-platform Podman builds are not supported');
    if (platforms.length) args.push('--platform', platforms[0]);
    for (const [key, value] of Object.entries(build.args ?? {})) {
      if (value === null) throw new Error(`Unresolved build argument: ${key}`);
      args.push('--build-arg', `${key}=${value}`);
    }
    for (const [key, value] of Object.entries(build.labels ?? {})) args.push('--label', `${key}=${value}`);
    for (const key of ['cache_from', 'cache_to']) for (const value of build[key] ?? []) args.push('--' + key.replace('_', '-'), value);
    if (build.no_cache) args.push('--no-cache');
    if (build.pull) args.push('--pull=always');
    for (const secret of build.secrets ?? []) {
      const source = typeof secret === 'string' ? secret : secret.source;
      const id = typeof secret === 'string' ? source : secret.target ?? source;
      const definition = config.secrets?.[source];
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid build secret ID');
      if (definition?.environment) {
        // Native local Podman supports type=env; values never enter argv/files.
        if (env[definition.environment]) args.push('--secret', `id=${id},type=env,env=${definition.environment}`);
      } else if (definition?.file && path(definition.file)) args.push('--secret', `id=${id},src=${definition.file}`);
      else throw new Error(`Unsupported build secret: ${source}`);
    }
    args.push(build.context);
    const key = JSON.stringify(args);
    if (!seen.has(key)) { seen.add(key); commands.push(args); }
  }
  return commands;
}
