import { dirname, join, isAbsolute } from 'node:path';
import { installerFailure } from './diagnostics.mjs';
import { info, ok } from './ui.mjs';
import { shellQuote } from './extras.mjs';

export const NATIVE_CODEX_SERVICE = 'ours-fleet-native-codex.service';
const marker = '# Ours Fleet native terminal discovery';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const unitQuote = value => '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"';

// Replace only Fleet's generated participation hooks. Ours identity hooks and
// unrelated user hooks retain their order and content.
export function mergeNativeHooks(settings, addition) {
  if (!object(settings) || !object(addition?.hooks) || (settings.hooks !== undefined && !object(settings.hooks)))
    throw new Error('Claude settings or Fleet hook output is invalid; existing settings were retained.');
  const hooks = { ...settings.hooks };
  for (const [event, entries] of Object.entries(addition.hooks)) {
    if (!Array.isArray(entries) || (hooks[event] !== undefined && !Array.isArray(hooks[event])))
      throw new Error(`Claude ${event} hooks are invalid; existing settings were retained.`);
    const retained = (hooks[event] ?? []).flatMap(entry => {
      if (!Array.isArray(entry?.hooks)) return [entry];
      const keep = entry.hooks.filter(hook => !(hook.type === 'command' && Array.isArray(hook.args)
        && hook.args.length === 3 && hook.args[1] === 'participation' && hook.args[2] === 'hook'));
      return keep.length ? [{ ...entry, hooks: keep }] : [];
    });
    hooks[event] = [...retained, ...entries];
  }
  return { ...settings, hooks };
}

export function nativeCodexUnit({ fleetEntry, profile, env = {} }) {
  const selected = { ...env, OURS_CONFIG: profile };
  if ([fleetEntry, ...Object.values(selected)].some(value => /[\r\n\0]/.test(String(value)))) throw new Error('Invalid newline in native discovery service configuration.');
  return `${marker}\n# Profile: ${profile}\n[Unit]\nDescription=Ours Fleet terminal session discovery\n[Service]\nType=simple\n`
    + Object.entries(selected).map(([key, value]) => `Environment=${unitQuote(`${key}=${value}`)}\n`).join('')
    + `ExecStart=${unitQuote(process.execPath).replaceAll('$', () => '$$')} ${unitQuote(fleetEntry).replaceAll('$', () => '$$')} participation serve-codex\nRestart=no\n[Install]\nWantedBy=default.target\n`;
}

// Called only for a complete client installation. A general --yes never grants
// access to native conversations: unattended use needs the explicit CID option.
export async function setupNativeSessions(command, effects, { fleetBin, configPath, integrations }) {
  const selected = integrations.filter(name => name === 'claude-code' || name === 'codex');
  if (!selected.length) {
    if (command.nativeSessionsHumanCid) throw new Error('Terminal sharing was requested, but no Claude Code or Codex integration was selected.');
    return { state: 'skipped' };
  }
  let humanCid = command.nativeSessionsHumanCid;
  if (!humanCid && !command.nonInteractive && effects.interactive) {
    if (await effects.ask('Show terminal sessions in Ours, share their visible history and allow browser messages and peer-mail wake?', false))
      humanCid = (await effects.askLine('Human root CID to authorize: ', '')).trim();
  }
  if (!humanCid) {
    effects.out(info('Terminal session sharing settings were left unchanged. To configure sharing, add --native-sessions-human-cid <Human-root-CID> to your client setup command.'));
    return { state: 'skipped' };
  }
  if (!/^[0-9a-f]{64}$/i.test(humanCid)) throw new Error('Native session setup requires a 64-character hexadecimal Human root CID.');
  const fleetEntry = effects.realpath(fleetBin);
  if (!fleetEntry || !isAbsolute(fleetEntry)) throw new Error('Cannot locate the installed Fleet executable for native session setup.');
  const env = { OURS_CONFIG: configPath };
  const cli = (args, options = {}) => effects.run(fleetBin, args, { env, ...options });
  const codex = selected.includes('codex');
  const claude = selected.includes('claude-code');
  let unitPath, unit;
  if (codex) {
    if (effects.platform.platform !== 'linux') throw new Error('Automatic Codex discovery service setup currently supports Linux. Run ours-fleet participation serve-codex manually on this platform.');
    await effects.run('systemctl', ['--user', 'show-environment']);
    // This is intentional setup, not recovery. An absent daemon needs the
    // operator's explicit start; an arbitrary failed probe never starts one.
    try { await effects.run('codex', ['app-server', 'daemon', 'version'], { timeout: 10_000 }); }
    catch (error) { throw new Error(`Codex App Server is not ready: ${installerFailure(error)}. Start it with codex app-server daemon start, then repeat setup.`); }
    unitPath = join(effects.home, '.config/systemd/user', NATIVE_CODEX_SERVICE);
    const previous = effects.readText(unitPath);
    if (previous !== null && (!previous.startsWith(marker + '\n') || !previous.includes(`# Profile: ${configPath}\n`)))
      throw new Error(`${unitPath} belongs to another configuration; it was retained. Configure its discovery service manually.`);
    const serviceEnv = Object.fromEntries(['PATH', 'CODEX_HOME', 'OURS_MCP_CONFIG'].filter(key => effects.env[key]).map(key => [key, effects.env[key]]));
    unit = nativeCodexUnit({ fleetEntry, profile: configPath, env: serviceEnv });
  }
  let settingsPath, generatedHooks;
  if (claude) {
    settingsPath = join(effects.env.CLAUDE_CONFIG_DIR || join(effects.home, '.claude'), 'settings.json');
    const existing = effects.readText(settingsPath);
    generatedHooks = JSON.parse((await cli(['participation', 'hooks', 'claude'])).stdout);
    mergeNativeHooks(existing === null ? {} : JSON.parse(existing), generatedHooks);
  }
  // Fleet validates the selected root through the existing daemon. It owns the
  // grant and identity lifecycle; the installer does not create an identity.
  await cli(['participation', 'enable', '--human-cid', humanCid, '--authorize-registration-and-wake', ...(codex ? ['--codex'] : [])]);
  try {
  if (claude) {
    await effects.run('claude', ['plugin', 'install', 'ours-fleet-native', '--marketplace', join(dirname(dirname(fleetEntry)), 'contrib'), '--scope', 'user', '--json']);
    // Plugin installation updates enabledPlugins in this same file. Merge into
    // its current contents so that the newly installed plugin stays enabled.
    const installed = effects.readText(settingsPath);
    const settings = mergeNativeHooks(installed === null ? {} : JSON.parse(installed), generatedHooks);
    effects.writeJson(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    effects.out(ok('Native Claude plugin and participation hooks installed. Existing identity hooks were retained. Reload existing Claude sessions.'));
  }
  if (codex) {
    effects.writeJson(unitPath, unit);
    await effects.run('systemctl', ['--user', 'daemon-reload']);
    await effects.run('systemctl', ['--user', 'enable', NATIVE_CODEX_SERVICE]);
    await effects.run('systemctl', ['--user', 'restart', NATIVE_CODEX_SERVICE]);
    effects.out(ok(`Codex discovery service enabled. Errors stop it; inspect with journalctl --user -u ${NATIVE_CODEX_SERVICE}.`));
  }
  } catch (error) {
    throw new Error(`Terminal sharing remains authorized, but setup did not complete: ${installerFailure(error)}. Re-run the same setup command to finish, or revoke sharing with OURS_CONFIG=${shellQuote(configPath)} ${shellQuote(fleetBin)} participation disable. No automatic recovery was attempted.`);
  }
  effects.out(info('Inspect terminal sessions with ours-fleet participation ls --json. Revoke sharing with ours-fleet participation disable.'));
  return { state: 'configured' };
}
