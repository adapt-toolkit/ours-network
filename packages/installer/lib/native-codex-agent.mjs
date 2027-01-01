import { dirname, join } from 'node:path';
import { consumerServiceState } from './plan.mjs';

// macOS runs Codex discovery as one user LaunchAgent. Discovery itself starts a missing authorized daemon,
// so there is no separate startup job as on Linux. The label stays outside network.ours.fleet.*, which Fleet
// uses for its own and its earlier per-agent jobs.
export const NATIVE_CODEX_AGENT = 'network.ours.native-codex';
const marker = '<!-- Ours Fleet native terminal discovery -->';
export const nativeCodexAgentPath = home => join(home, 'Library/LaunchAgents', `${NATIVE_CODEX_AGENT}.plist`);
// In the installer's private client folder, which removal deletes as a whole after this job is gone.
export const nativeCodexAgentLog = profile => join(dirname(profile), 'native-codex.log');
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export function nativeCodexAgentPlist({ fleetEntry, profile, env = {} }) {
  const selected = { ...env, OURS_CONFIG: profile, OURS_FLEET_LAUNCH_AGENT: '1' };
  if ([fleetEntry, ...Object.values(selected)].some(value => /[\x00-\x1f]/.test(String(value)))) throw new Error('Invalid control character in native discovery service configuration.');
  const log = xml(nativeCodexAgentLog(profile));
  return `<?xml version="1.0" encoding="UTF-8"?>\n${marker}\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n`
    + `<key>Label</key><string>${NATIVE_CODEX_AGENT}</string>\n`
    + `<key>ProgramArguments</key><array>${[process.execPath, fleetEntry, 'participation', 'serve-codex'].map(value => `<string>${xml(value)}</string>`).join('')}</array>\n`
    + `<key>EnvironmentVariables</key><dict>${Object.entries(selected).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join('')}</dict>\n`
    + `<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n<key>ThrottleInterval</key><integer>30</integer>\n`
    + `<key>StandardOutPath</key><string>${log}</string>\n<key>StandardErrorPath</key><string>${log}</string>\n</dict></plist>\n`;
}

const ownedText = (text, profile) => typeof text === 'string' && text.includes(`\n${marker}\n`)
  && consumerServiceState(text, 'native-codex', 'darwin') === profile;

/**
 * The definition on disk: 'absent', 'owned' (our marked file for this exact workspace profile) or 'foreign'. Anything
 * that exists but is not a readable regular file of this user, such as a symbolic link, is foreign and is not read.
 */
export function nativeCodexAgentFile(effects, profile) {
  const path = nativeCodexAgentPath(effects.home), file = effects.stat(path);
  if (!file) return 'absent';
  return file.type === 'file' && file.uid === effects.uid && ownedText(effects.readText(path), profile) ? 'owned' : 'foreign';
}

const domain = effects => `gui/${effects.uid}`;
const target = effects => `${domain(effects)}/${NATIVE_CODEX_AGENT}`;

/**
 * The job launchd has loaded under our label: 'absent', 'owned', 'foreign', 'no-login' (this user has no GUI login
 * domain, for example over SSH with nobody logged in, so nothing can be loaded there) or 'unknown' when launchctl did
 * not give a clear answer. The file on disk does not prove what is loaded, so ownership is read from the loaded job:
 * both its definition path and its workspace profile must be ours.
 */
export async function loadedNativeCodexAgent(effects, profile) {
  let found;
  // launchctl: 113 no such service, 112 no such domain, 125 domain not supported.
  try { found = await effects.run('launchctl', ['print', target(effects)], { allowCodes: [112, 113, 125], timeout: 30_000 }); }
  catch (error) { return { state: 'unknown', error }; }
  if (found.code === 113) return { state: 'absent' };
  if (found.code === 112 || found.code === 125) return { state: 'no-login' };
  const lines = (found.stdout ?? '').split('\n').map(line => line.trim());
  return { state: lines.includes(`path = ${nativeCodexAgentPath(effects.home)}`) && lines.includes(`OURS_CONFIG => ${profile}`) ? 'owned' : 'foreign' };
}

/** 'absent' or 'owned'; called directly before every write or deletion, also after waiting for launchd. */
function requireOwnFile(effects, profile) {
  const file = nativeCodexAgentFile(effects, profile);
  if (file === 'foreign') throw new Error(`${nativeCodexAgentPath(effects.home)} belongs to another configuration or cannot be read; it was retained. Move it away or configure its discovery service manually.`);
  return file;
}
const foreignJob = () => new Error(`launchd already runs another job named ${NATIVE_CODEX_AGENT}; it was retained. Inspect it with launchctl print gui/$(id -u)/${NATIVE_CODEX_AGENT}.`);

/** Refuse a definition or a loaded job that is not ours. Returns the state of the loaded job. */
export async function checkNativeCodexAgent(effects, profile) {
  requireOwnFile(effects, profile);
  const loaded = await loadedNativeCodexAgent(effects, profile);
  if (loaded.state === 'foreign') throw foreignJob();
  return loaded;
}

/**
 * Unload our job and wait until launchd has let go of it. Both the file and the job are checked again first. An unclear
 * answer from launchctl is an error: the job may still be running.
 */
export async function stopNativeCodexAgent(effects, profile) {
  const loaded = await checkNativeCodexAgent(effects, profile);
  if (loaded.state === 'unknown') throw new Error(`Cannot tell whether launchd runs ${NATIVE_CODEX_AGENT}; nothing was changed: ${loaded.error?.message ?? 'no answer'}`);
  if (loaded.state !== 'owned') return loaded.state;
  await effects.run('launchctl', ['bootout', target(effects)], { allowCodes: [3, 36, 113], timeout: 30_000 });
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await loadedNativeCodexAgent(effects, profile)).state === 'absent') return 'absent';
    await effects.sleep(500);
  }
  throw new Error(`launchd did not stop ${NATIVE_CODEX_AGENT}`);
}

/**
 * Write the definition and load it, replacing our running job: a loaded job keeps its old definition. Returns false,
 * with the definition in place for the next login, when this user has no GUI login now.
 */
export async function installNativeCodexAgent(effects, profile, plist) {
  const before = await stopNativeCodexAgent(effects, profile);
  requireOwnFile(effects, profile);
  effects.writeJson(nativeCodexAgentPath(effects.home), plist);
  if (before === 'no-login') return false;
  // As systemctl enable on Linux: an earlier launchctl disable would otherwise outlive this setup.
  await effects.run('launchctl', ['enable', target(effects)], { timeout: 30_000 });
  await effects.run('launchctl', ['bootstrap', domain(effects), nativeCodexAgentPath(effects.home)], { timeout: 30_000 });
  return true;
}

/** Unload our job and delete its definition; anything that is not ours, or is unclear, is an error and stays. */
export async function removeNativeCodexAgent(effects, profile) {
  await stopNativeCodexAgent(effects, profile);
  if (requireOwnFile(effects, profile) === 'owned') effects.removeFile(nativeCodexAgentPath(effects.home));
}

/**
 * For removal: null when neither the file nor a loaded job exists. An unclear answer still plans the step, so that
 * removal checks again and stops before the programs if it stays unclear.
 */
export async function discoverNativeCodexAgent(effects, profile) {
  if (effects.platform?.platform !== 'darwin') return null;
  const file = nativeCodexAgentFile(effects, profile), { state } = await loadedNativeCodexAgent(effects, profile);
  if (file === 'absent' && (state === 'absent' || state === 'no-login')) return null;
  return { path: nativeCodexAgentPath(effects.home), profile, bound: file !== 'foreign' && state !== 'foreign' };
}
