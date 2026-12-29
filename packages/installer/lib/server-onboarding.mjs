import { gatewayAddress } from './gateway.mjs';
/** Messenger identity selection and local client handoff through the existing owner interfaces. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { installationPaths } from './plan.mjs';
import { validateHostProfile } from './target.mjs';
import { isPluginOnly, PLUGIN_ONLY_INTEGRATIONS } from './product.mjs';
/** Read by Fleet beside the profile credential; bound to one server installation. */
export const NOTIFICATIONS_PRODUCER_FILE = 'notifications-producer.json';

export const DEFAULT_PRINCIPAL = 'default';
export const MESSENGER_ACTOR_TYPE = 'application';
/** The identity Messenger runs as on a new installation that was given no name and surname. */
export const DEFAULT_MESSENGER_IDENTITY = 'messenger';

export function validateIdentityName(name) {
  if (typeof name !== 'string' || [...name].length < 1 || [...name].length > 64 || name !== name.normalize('NFC')
      || /[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)
      || ['.', '..', 'contact-book', 'root.json', 'bindings.json'].includes(name)) {
    throw new Error('Invalid identity name; use 1–64 NFC characters without reserved names or path/control characters');
  }
}
function privatePath(path, directory = false) {
  const stat = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || realpathSync(path) !== path) {
    throw new Error('Onboarding requires an owned private ' + (directory ? 'directory' : 'regular credential file'));
  }
  return stat;
}
/** True only when this server answers the saved credential with 401/403; unreachable is not proof. */
export async function retainedCredentialRefused(profile, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  let token;
  try { token = readFileSync(profile.credentialPath, 'utf8').trim(); } catch { return false; }
  if (!token) return false;
  try {
    const response = await fetchImpl(`${profile.endpoint}/version`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { 'x-ours-api-token': token } });
    return response.status === 401 || response.status === 403;
  } catch { return false; }
}

function validateRecord(record) {
  if (!record || !['packages', 'docker'].includes(record.mode) || typeof record.root !== 'string'
      || !isAbsolute(record.root) || resolve(record.root) !== record.root
      || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) throw new Error('Invalid local server selection');
  validateHostProfile({ endpoint: `http://127.0.0.1:${record.port}`, expectedInstanceId: record.instanceId, credentialPath: join(record.root, 'client', 'credential') });
}

export function createServerOnboarding(effects, { compose, localEnv, bin }) {
  // CLI client commands only accept gateway profiles in current releases. Use
  // the installed SDK against the selected local daemon and its private file.
  const identityScript = `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
const selection = JSON.parse(process.argv[1]);
const require = createRequire(selection.anchor);
const { attachOursClient } = await import(pathToFileURL(require.resolve('@ours.network/sdk/client')).href);
const client = await attachOursClient({ endpoint: selection.endpoint,
  expectedInstanceId: selection.instanceId, credentialPath: selection.credentialPath,
  sessionMode: 'external', leaseToken: randomUUID(), env: {} });
// The lease this short-lived client takes is released exactly once. An operation is not reported as done
// while that release is incomplete, and what failed first is what is reported.
let output, released = false;
try {
  const result = selection.operation === 'list' ? await client.listIdentities()
    : selection.operation === 'principals' ? await client.listPrincipals()
    : selection.operation === 'create' ? await client.createIdentity({ name: selection.name, type: selection.type, bio: '' })
    : (() => { throw Object.assign(new Error('Unknown identity operation'), { code: 'UNKNOWN_OPERATION' }); })();
  released = true;
  const release = await client.releaseLease();
  output = release?.failed > 0 ? { onboardingError: 'LEASE_RELEASE_INCOMPLETE' } : result;
} catch (error) {
  output = { onboardingError: error.code || 'OWNER_OPERATION_FAILED' };
  if (!released) try { await client.releaseLease(); } catch {}
} finally {
  try { await client.close(); } catch {}
}
process.stdout.write(JSON.stringify(output));
`;
  async function identityCommand(record, operation, fields = {}) {
    validateRecord(record);
    const docker = record.mode === 'docker';
    const selection = {
      operation, ...fields,
      endpoint: `http://127.0.0.1:${docker ? 3050 : record.port}`,
      instanceId: record.instanceId,
      credentialPath: docker ? '/var/lib/ours/daemon-token' : join(installationPaths(record).daemon, 'daemon-token'),
      anchor: docker ? '/opt/ours/package.json' : join(record.workDir, 'package.json'),
    };
    const args = ['--input-type=module', '-e', identityScript, JSON.stringify(selection)];
    const result = docker
      ? await compose(record, ['exec', '-T', 'daemon', 'node', ...args])
      : await effects.run(process.execPath, args, { env: localEnv(record), sensitive: true });
    if (result.code !== undefined && result.code !== 0) throw new Error('Owner identity operation failed');
    let value;
    try { value = JSON.parse(result.stdout); }
    catch { throw new Error('Owner identity operation returned malformed JSON'); }
    if (value?.onboardingError) {
      const error = new Error('Owner identity operation failed');
      error.code = value.onboardingError;
      throw error;
    }
    return value;
  }
  const nonEmpty = value => typeof value === 'string' && value.length > 0;
  // One row per named identity; each names the principal it belongs to and that principal's CID.
  async function identities(record) {
    const rows = await identityCommand(record, 'list');
    if (!Array.isArray(rows) || rows.some(row => !row || !nonEmpty(row.id) || !nonEmpty(row.name) || !nonEmpty(row.type)
        || !nonEmpty(row.principal) || !nonEmpty(row.principalCid) || typeof row.temporary !== 'boolean'))
      throw new Error('Owner identity list is malformed');
    return rows;
  }
  async function defaultPrincipal(record) {
    const rows = await identityCommand(record, 'principals');
    if (!Array.isArray(rows) || rows.some(row => !row || !nonEmpty(row.handle) || !nonEmpty(row.name) || !nonEmpty(row.cid)))
      throw new Error('Owner principal list is malformed');
    const found = rows.filter(row => row.handle === DEFAULT_PRINCIPAL);
    if (found.length !== 1) throw new Error('Owner principal list has no single default principal');
    return found[0];
  }
  // Messenger acts only as a permanent identity of the default principal.
  const usable = row => row?.temporary === false && row.principal === DEFAULT_PRINCIPAL;
  const selected = (row, name) => ({ name, cid: row.principalCid, agentId: row.id });
  async function ensureMessenger(record, name) {
    validateRecord(record);
    validateIdentityName(name);
    const taken = () => new Error('Requested Messenger identity name is already used by a temporary identity or by another principal; no identity was changed');
    const prior = await identities(record);
    // The configured name finds the agent once. Its ID then finds it, so a renamed agent is kept.
    const existing = (name === record.messengerIdentity && prior.find(row => row.id === record.messengerAgentId && usable(row)))
      || prior.find(row => row.name === name);
    if (existing) {
      if (!usable(existing)) throw taken();
      effects.out?.('Retained your Messenger identity.');
      return { ...selected(existing, name), created: false };
    }
    effects.out?.(`Creating your Messenger identity; retaining ${prior.length} existing ${prior.length === 1 ? 'identity' : 'identities'}.`);
    let result;
    try {
      result = await identityCommand(record, 'create', { name, type: MESSENGER_ACTOR_TYPE });
    } catch (error) {
      // Only a name collision can mean a concurrent creator; any other failure is reported as it is.
      if (error.code !== 'NAME_TAKEN') throw error;
      const row = (await identities(record)).find(candidate => candidate.name === name);
      if (!row) throw error;
      if (!usable(row)) throw taken();
      return { ...selected(row, name), created: false };
    }
    const row = (await identities(record)).find(candidate => candidate.name === name);
    if (!usable(row) || result?.info?.id !== row.id || result.info.principalCid !== row.principalCid)
      throw new Error('Messenger identity creation completed without a usable identity in the default principal');
    effects.out?.('Your Messenger identity is ready.');
    return { ...selected(row, name), created: true };
  }
  return {
    async serverListIdentities(record) { return identities(record); },
    /** The CID of the daemon's default principal, which exists from the daemon's first start. */
    async serverDefaultPrincipal(record) { return (await defaultPrincipal(record)).cid; },
    /** Its permanent name, `username@host` of the computer it was created on. */
    async serverPrincipalName(record) { return (await defaultPrincipal(record)).name; },
    // Existing identities only. Owner API and lease failures reach the caller.
    async serverVerifyMessengerIdentity(record, agentId, principalCid) {
      const row = (await identities(record)).find(candidate => candidate.id === agentId);
      return usable(row) && row.principalCid === principalCid ? selected(row, row.name) : null;
    },
    /**
     * The identity Messenger runs as. An existing permanent identity of that name in the default
     * principal is retained as it is; otherwise it is created there with the actor type `application`.
     * Explicit reset recovery may select or create it while the recovery condition is pending.
     */
    async serverEnsureMessengerIdentity(record, name, { recover = false } = {}) {
      if (record.daemonResetRecovery && !recover) throw new Error('Pending daemon reset. Use server recover to select the Messenger identity.');
      return ensureMessenger(record, name);
    },
    async serverEnsureHumanProfile(record, human) {
      validateRecord(record);
      for (const key of ['name', 'surname']) if (typeof human[key] !== 'string' || !human[key].trim() || human[key].length > 100 || /[\x00-\x1f\x7f]/.test(human[key])) throw new Error('Invalid Messenger human profile');
      // Messenger owns the profile lifecycle. Never rename an identity or
      // overwrite a profile already present on a retained installation.
      const script = `
import { readFileSync } from 'node:fs';
const selection = JSON.parse(process.argv[1]);
const token = readFileSync(selection.credentialPath, 'utf8').trim();
const base = selection.base;
async function request(path, value) {
 const response = await fetch(base + '/api/' + path, { method: value === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'X-Ours-Api-Token': token, ...(value === undefined ? {} : { 'Content-Type': 'application/json', Origin: selection.origin, 'X-Ours-Messenger-CSRF': '1' }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
 if (!response.ok) { await response.body?.cancel(); throw new Error('Messenger human profile operation failed (HTTP ' + response.status + ')'); }
 return response.json();
}
const identity = await request('identity');
if (identity.humanProfile) process.stdout.write('Retained Messenger Name and Surname.');
else { await request('identity/profile', selection.human); process.stdout.write('Messenger Name and Surname initialized.'); }
`;
      const docker = record.mode === 'docker';
      const selection = { base: `http://127.0.0.1:${docker ? 8420 : record.messengerPort}`,
        // Behind the gateway Messenger accepts mutations only from the gateway origin.
        origin: record.gateway ? gatewayAddress(record).origin : `http://127.0.0.1:${record.messengerPort}`,
        credentialPath: docker ? '/credentials/messenger/daemon-token' : installationPaths(record).credentials.messenger,
        human: { name: human.name, surname: human.surname } };
      const args = ['--input-type=module', '-e', script, JSON.stringify(selection)];
      const result = docker ? await compose(record, ['exec', '-T', 'messenger', 'node', ...args])
        : await effects.run(process.execPath, args, { env: localEnv(record), sensitive: true });
      if (result.code !== undefined && result.code !== 0) throw new Error('Messenger human profile initialization failed');
      effects.out?.(result.stdout);
    },
    async prepareLocalClient(record, integrations, fleetSettingsPath) {
      validateRecord(record);
      if (!Array.isArray(integrations) || new Set(integrations).size !== integrations.length
          || integrations.some(name => !['codex', 'claude-code', 'fleet'].includes(name))) throw new Error('Client integrations must select codex, claude-code and/or fleet');
      if (isPluginOnly(record) && integrations.some(name => !PLUGIN_ONLY_INTEGRATIONS.includes(name))) throw new Error('Collaboration tools connect Claude Code and Codex; Fleet is part of the complete workspace');
      if (fleetSettingsPath !== undefined) {
        if (typeof fleetSettingsPath !== 'string' || !isAbsolute(fleetSettingsPath) || resolve(fleetSettingsPath) !== fleetSettingsPath) throw new Error('Fleet settings path must be absolute');
        const settings = JSON.parse(readFileSync(fleetSettingsPath, 'utf8'));
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Fleet settings must be a JSON object');
      }
      // Plugin-only clients reach the daemon's own client prefix on the published loopback port.
      const serverUrl = record.gateway ? gatewayAddress(record).base : isPluginOnly(record) ? `http://127.0.0.1:${record.port}` : undefined;
      const endpoint = serverUrl ? `${serverUrl}/daemon` : `http://127.0.0.1:${record.port}`;
      const current = effects.readManagedClientProfile();
      if (current && (current.endpoint !== endpoint || current.expectedInstanceId !== record.instanceId)) throw new Error('Managed client already selects another server; no credential was issued');
      privatePath(record.root, true);
      const root = join(record.root, 'client');
      if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
      privatePath(root, true);
      const stage = mkdtempSync(join(root, '.pending-'));
      const published = join(root, 'issued-' + randomUUID());
      const credential = join(stage, 'credential');
      try {
        // After `server access-replace` the retained credential is refused by this
        // same server; a repeat setup replaces it rather than keeping a dead one.
        const replace = current && effects.credentialRefused ? await effects.credentialRefused(current) : false;
        if (replace) effects.out?.('The saved client credential is no longer accepted by this server; issuing a replacement.');
        if (!current || replace) {
          effects.out?.('Issuing a separate local client credential with the retained server authority.');
          try { await effects.serverAccess(record, 'access-issue', { output: credential }); }
          catch (cause) { throw new Error('Client credential issuance failed; existing profiles were retained', { cause }); }
        }
        const retainedCredential = current && !replace ? current.credentialPath : credential;
        const stat = privatePath(retainedCredential);
        if (stat.size > 4096 || !readFileSync(retainedCredential, 'utf8').trim()) throw new Error('Issued client credential is empty or invalid');
        const profile = {
          ...validateHostProfile({ ...(serverUrl ? { serverUrl } : {}), endpoint, expectedInstanceId: record.instanceId, credentialPath: current && !replace ? current.credentialPath : join(published, 'credential') }),
          installer: { integrations: [...integrations], ...(fleetSettingsPath !== undefined ? { fleetSettingsPath } : {}) },
        };
        writeFileSync(join(stage, 'profile.json'), JSON.stringify(profile, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        // Fleet on this host produces agent notifications through the server gateway.
        // A runtime without the notification service prepares no producer credential.
        const issued = record.gateway ? await compose(record, ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'cat', 'messenger', '/var/lib/ours-notifications/fleet-producer'], { sensitive: true, allowCodes: [1] }) : null;
        if (issued && (issued.code ?? 0) === 0) {
          const token = String(issued.stdout ?? '');
          if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('Notification producer credential is invalid; repeat server install');
          writeFileSync(join(stage, NOTIFICATIONS_PRODUCER_FILE), JSON.stringify({ schema: 1, serverUrl, expectedInstanceId: record.instanceId, token }) + '\n', { flag: 'wx', mode: 0o600 });
        }
        // Publish the complete pair in one rename. Managed-default activation and
        // package/source selection remain the normal client installer's job.
        renameSync(stage, published);
        effects.out?.('Local client profile is ready for authenticated client setup.');
        return { configPath: join(published, 'profile.json'), profile };
      } finally { rmSync(stage, { recursive: true, force: true }); }
    },
  };
}
