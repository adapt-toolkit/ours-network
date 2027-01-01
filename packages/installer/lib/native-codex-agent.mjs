import { join } from 'node:path';
import { consumerServiceState } from './plan.mjs';

// macOS runs Codex discovery as one user LaunchAgent. Discovery itself starts a missing authorized daemon,
// so there is no separate startup job as on Linux. The label stays outside network.ours.fleet.*, which Fleet
// uses for its own and its earlier per-agent jobs.
export const NATIVE_CODEX_AGENT = 'network.ours.native-codex';
const marker = '<!-- Ours Fleet native terminal discovery -->';
export const nativeCodexAgentPath = home => join(home, 'Library/LaunchAgents', `${NATIVE_CODEX_AGENT}.plist`);
export const nativeCodexAgentLog = home => join(home, 'Library/Logs', 'ours-fleet-native-codex.log');
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export function nativeCodexAgentPlist({ fleetEntry, profile, home, env = {} }) {
  const selected = { ...env, OURS_CONFIG: profile, OURS_FLEET_LAUNCH_AGENT: '1' };
  if ([fleetEntry, home, ...Object.values(selected)].some(value => /[\x00-\x1f]/.test(String(value)))) throw new Error('Invalid control character in native discovery service configuration.');
  const log = xml(nativeCodexAgentLog(home));
  return `<?xml version="1.0" encoding="UTF-8"?>\n${marker}\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n`
    + `<key>Label</key><string>${NATIVE_CODEX_AGENT}</string>\n`
    + `<key>ProgramArguments</key><array>${[process.execPath, fleetEntry, 'participation', 'serve-codex'].map(value => `<string>${xml(value)}</string>`).join('')}</array>\n`
    + `<key>EnvironmentVariables</key><dict>${Object.entries(selected).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join('')}</dict>\n`
    + `<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n<key>ThrottleInterval</key><integer>30</integer>\n`
    + `<key>StandardOutPath</key><string>${log}</string>\n<key>StandardErrorPath</key><string>${log}</string>\n</dict></plist>\n`;
}

/** Only our marked definition for this exact workspace profile is ours to replace or delete. */
export const ownsNativeCodexAgent = (text, profile) => typeof text === 'string' && text.includes(`\n${marker}\n`)
  && consumerServiceState(text, 'native-codex', 'darwin') === profile;

const domain = effects => `gui/${effects.uid}`;
const target = effects => `${domain(effects)}/${NATIVE_CODEX_AGENT}`;

/**
 * 'absent', 'owned' or 'foreign' for the job launchd has loaded under our label, or 'unavailable' when this user has
 * no GUI login domain (for example over SSH with nobody logged in). The file on disk does not prove what is loaded,
 * so ownership is read from the loaded job: both its definition path and its workspace profile must be ours.
 */
export async function loadedNativeCodexAgent(effects, profile) {
  let found;
  try { found = await effects.run('launchctl', ['print', target(effects)], { allowCodes: [113], timeout: 30_000 }); }
  catch (error) { return { state: 'unavailable', error }; }
  if (found.code === 113) return { state: 'absent' };
  const lines = found.stdout.split('\n').map(line => line.trim());
  return { state: lines.includes(`path = ${nativeCodexAgentPath(effects.home)}`) && lines.includes(`OURS_CONFIG => ${profile}`) ? 'owned' : 'foreign' };
}

const foreign = () => new Error(`launchd already runs another job named ${NATIVE_CODEX_AGENT}; it was retained. Inspect it with launchctl print gui/$(id -u)/${NATIVE_CODEX_AGENT}.`);

/** Refuse, before any change, a definition or a loaded job that is not ours. */
export async function checkNativeCodexAgent(effects, profile) {
  const path = nativeCodexAgentPath(effects.home), previous = effects.readText(path);
  if (previous !== null && !ownsNativeCodexAgent(previous, profile))
    throw new Error(`${path} belongs to another configuration; it was retained. Configure its discovery service manually.`);
  if ((await loadedNativeCodexAgent(effects, profile)).state === 'foreign') throw foreign();
}

/** Unload our job and wait until launchd has let go of it; a job that is not ours is never unloaded. */
export async function stopNativeCodexAgent(effects, profile) {
  const loaded = await loadedNativeCodexAgent(effects, profile);
  if (loaded.state === 'foreign') throw foreign();
  if (loaded.state !== 'owned') return loaded;
  await effects.run('launchctl', ['bootout', target(effects)], { allowCodes: [3, 36, 113], timeout: 30_000 });
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await loadedNativeCodexAgent(effects, profile)).state === 'absent') return loaded;
    await effects.sleep(500);
  }
  throw new Error(`launchd did not stop ${NATIVE_CODEX_AGENT}`);
}

/** Load the definition on disk. A running job keeps its old definition, so an update always replaces it. */
export async function startNativeCodexAgent(effects, profile) {
  const before = await stopNativeCodexAgent(effects, profile);
  if (before.state === 'unavailable') throw before.error;
  // As systemctl enable on Linux: an earlier launchctl disable would otherwise outlive this setup.
  await effects.run('launchctl', ['enable', target(effects)], { timeout: 30_000 });
  await effects.run('launchctl', ['bootstrap', domain(effects), nativeCodexAgentPath(effects.home)], { timeout: 30_000 });
}

/** For removal: null when neither the file nor a loaded job exists. Both must be ours before either is touched. */
export async function discoverNativeCodexAgent(effects, profile) {
  if (effects.platform?.platform !== 'darwin') return null;
  const path = nativeCodexAgentPath(effects.home), file = effects.stat(path);
  const { state } = await loadedNativeCodexAgent(effects, profile);
  if (!file && state !== 'owned' && state !== 'foreign') return null;
  return { path, profile, bound: state !== 'foreign' && (!file || (file.type === 'file' && ownsNativeCodexAgent(effects.readText(path), profile))) };
}
