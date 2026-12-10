import { DAEMON_STARTUP_ENGINE_SECONDS } from '../assets/scripts/runtime/recover.mjs';
import { projectLabels } from './project-names.mjs';

const fail = message => { throw new Error('Quadlet deployment refused: ' + message); };
const check = (condition, message) => { if (!condition) fail(message); };
const keys = (object, allowed, what) => {
  check(object && typeof object === 'object' && !Array.isArray(object), 'invalid ' + what);
  for (const key of Object.keys(object)) check(allowed.includes(key), 'unsupported ' + what + ' field: ' + key);
};
const safePath = value => typeof value === 'string' && /^\/[A-Za-z0-9_./-]+$/.test(value) && !value.split('/').includes('..');
const safeName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]*$/.test(value);
// Compose config uses Go duration strings (for example 1200s becomes 20m0s).
function durationSeconds(value) {
  if (typeof value !== 'string' || !/^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h))+$/.test(value)) return null;
  const scale = {ns:1e-9,us:1e-6,'µs':1e-6,'μs':1e-6,ms:1e-3,s:1,m:60,h:3600};
  const seconds = [...value.matchAll(/([\d.]+)(ns|us|µs|μs|ms|s|m|h)/g)]
    .reduce((sum,part)=>sum+Number(part[1])*scale[part[2]],0);
  return seconds > 0 && Number.isSafeInteger(Math.ceil(seconds)) ? seconds : null;
}
const duration = value => durationSeconds(value) !== null;
// Quadlet uses systemd word parsing, then re-encodes ExecStart. Both layers
// must preserve literal shell scripts, dollar signs, percent specifiers and newlines.
export function quadletWord(value) {
  check(typeof value === 'string' && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value), 'unsafe unit argument');
  return JSON.stringify(value.replaceAll('%', '%%').replaceAll('$', '$$$$'));
}
const serviceKeys = ['image','platform','build','restart','user','init','read_only','cap_drop','security_opt','networks','tmpfs',
  'stop_grace_period','stop_signal','environment','volumes','command','entrypoint','healthcheck','depends_on','ports','labels'];
// Compose config serializes literal dollars as $$ so its output can be reused
// as Compose input. Decode that serialization layer before encoding for systemd.
const composeValue = value => value.replaceAll('$$', '$');
const stringArray = value => Array.isArray(value) && value.every(v => typeof v === 'string');
const containerName = (record, service) => `${record.project}-${service}-1`;
export const quadletUnitName = (record, service) => `${record.project}-${service}`;

export function renderQuadletDeployment(record, config, imageIds) {
  check(safeName(record.project) && /^[a-f0-9-]{36}$/.test(record.instanceId) && Array.isArray(record.services), 'invalid installation names');
  const network = config.networks?.ours;
  keys(network, ['name','driver','ipam','labels'], 'network');
  check(network.name === record.project + '_ours' && network.driver === 'bridge' && !Object.keys(network.ipam ?? {}).length, 'unexpected network');
  const result = {};
  for (const name of record.services) {
    check(['daemon','cowork','messenger','telegram','gateway'].includes(name) && !result[name], 'invalid service');
    const s = config.services?.[name];
    keys(s, serviceKeys, name);
    const image = imageIds[s.image];
    check(/^sha256:[a-f0-9]{64}$/.test(image ?? ''), 'missing immutable image ID for ' + name);
    check(!s.platform || s.platform === 'linux/amd64', 'unsupported platform');
    check(s.restart === 'unless-stopped', 'unsupported restart policy');
    check(s.read_only === true && JSON.stringify(s.cap_drop) === '["ALL"]' && JSON.stringify(s.security_opt) === '["no-new-privileges:true"]', 'runtime confinement differs');
    check(JSON.stringify(s.networks) === '{"ours":null}', 'unexpected service network');
    check(/^\d+:\d+$/.test(s.user ?? ''), 'missing numeric user/group');
    check(s.init === undefined || typeof s.init === 'boolean', 'invalid init');
    check(duration(s.stop_grace_period), 'invalid stop grace period');
    check(s.stop_signal === undefined || s.stop_signal === 'SIGTERM', 'unsupported stop signal');
    const [uid,gid] = s.user.split(':');
    const unit = quadletUnitName(record, name);
    const cName = containerName(record, name);
    const lines = ['[Unit]','Description=Ours ' + name, '[Container]', 'Image=' + image, 'Pull=never',
      'ContainerName=' + cName, 'Network=' + network.name, 'NetworkAlias=' + name, 'ReadOnly=true',
      'User=' + uid, 'Group=' + gid, 'RunInit=' + String(s.init ?? false), 'DropCapability=ALL','NoNewPrivileges=true'];
    const labels = { ...(s.labels ?? {}), ...projectLabels(record),
      'com.docker.compose.project': record.project, 'com.docker.compose.project.working_dir': record.workDir,
      'com.docker.compose.service': name, 'com.docker.compose.container-number': '1',
      'com.docker.compose.oneoff': 'False', 'com.docker.compose.image': image };
    for (const [key,value] of Object.entries(labels)) lines.push('Label=' + quadletWord(key + '=' + value));
    for (const [key,value] of Object.entries(s.environment ?? {})) {
      check(/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) && typeof value === 'string', 'unresolved environment');
      lines.push('Environment=' + quadletWord(key + '=' + composeValue(value)));
    }
    for (const v of s.volumes ?? []) {
      keys(v,['type','source','target','read_only','volume'],'mount');
      keys(v.volume,['nocopy','subpath'],'named volume');
      const volume = config.volumes?.[v.source];
      check(v.type === 'volume' && safeName(v.source) && safePath(v.target) && volume?.name === record.project + '_' + v.source && volume.external !== true && v.volume.nocopy === true, 'unowned or unsupported volume');
      check(v.read_only === undefined || typeof v.read_only === 'boolean', 'invalid volume mode');
      const parts = ['type=volume','source='+volume.name,'target='+v.target];
      if (v.volume.subpath !== undefined) {
        check(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(v.volume.subpath), 'unsafe volume subpath');
        parts.push('subpath='+v.volume.subpath);
      }
      if (v.read_only) parts.push('ro');
      // The one-shot prepare already creates the named volume and its subpaths.
      // Native --mount has no nocopy switch; verified nonempty prepared volumes
      // do not copy up. The startup guard must refuse a missing/unowned volume.
      if (v.volume.subpath) lines.push('Mount='+parts.join(','));
      else lines.push('Volume='+volume.name+':'+v.target+':nocopy,nocreate'+(v.read_only?',ro':''));

    }
    for (const value of s.tmpfs ?? []) {
      check(typeof value === 'string' && /^\/tmp:rw,nosuid,nodev,noexec,size=\d+m,mode=1777$/.test(value), 'unsupported tmpfs');
      lines.push('Tmpfs='+value);
    }
    for (const p of s.ports ?? []) {
      keys(p,['mode','host_ip','target','published','protocol'],'port');
      const port = n => /^\d+$/.test(String(n)) && Number(n)>0 && Number(n)<=65535;
      check(p.host_ip === '127.0.0.1' && p.mode === 'ingress' && p.protocol === 'tcp' && port(p.published) && port(p.target), 'unexpected exposed port');
      lines.push(`PublishPort=127.0.0.1:${p.published}:${p.target}/tcp`);
    }
    const health = s.healthcheck;
    keys(health,['test','interval','timeout','retries','start_period'],'healthcheck');
    check(stringArray(health.test) && health.test[0] === 'CMD' && health.test.length>1 && duration(health.interval) && duration(health.timeout) &&
      Number.isSafeInteger(health.retries) && health.retries>0 && (!health.start_period || duration(health.start_period)), 'unsupported healthcheck');
    // Podman accepts a JSON command array, preserving Compose CMD's no-shell semantics.
    lines.push('HealthInterval='+health.interval,'HealthTimeout='+health.timeout,'HealthRetries='+health.retries,
      ...(health.start_period ? ['HealthStartPeriod='+health.start_period] : []), 'Notify=healthy');
    const args = ['--rm=false','--replace=false','--health-cmd',JSON.stringify(health.test.slice(1).map(composeValue))];
    if (s.entrypoint !== undefined && s.entrypoint !== null) {
      check(stringArray(s.entrypoint) && s.entrypoint.length, 'unsupported entrypoint');
      args.push('--entrypoint', JSON.stringify(s.entrypoint.map(composeValue)));
    }
    if (s.stop_signal) args.push('--stop-signal', s.stop_signal);
    const grace = Math.ceil(durationSeconds(s.stop_grace_period));
    args.push('--stop-timeout', String(grace));
    lines.push('PodmanArgs='+args.map(quadletWord).join(' '));
    if (s.command !== undefined && s.command !== null) {
      check(stringArray(s.command) && s.command.length, 'unsupported command');
      lines.push('Exec='+s.command.map(composeValue).map(quadletWord).join(' '));
    }
    // Ordering without implicitly starting a deliberately stopped dependency.
    for (const [dependency, condition] of Object.entries(s.depends_on ?? {})) {
      keys(condition,['condition','required'],'dependency');
      check(dependency === 'daemon' && record.services.includes(dependency) && condition.condition === 'service_healthy' && condition.required === true, 'unsupported service dependency');
      lines.splice(2, 0, 'After='+quadletUnitName(record, dependency)+'.service');
    }
    lines.push('', '[Service]', 'Restart=always', 'RestartSec=2s', 'TimeoutStartSec='+(name === 'daemon' ? DAEMON_STARTUP_ENGINE_SECONDS : 240)+'s', 'TimeoutStopSec='+String(grace+20)+'s', '');
    result[name] = { unit, containerName:cName, stopTimeout:grace, network:network.name, volumes:[...new Set((s.volumes ?? []).map(v=>config.volumes[v.source].name))], image, container:lines.join('\n') };
  }
  return result;
}
