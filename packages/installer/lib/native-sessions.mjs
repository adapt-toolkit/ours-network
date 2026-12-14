import { dirname, join, isAbsolute } from 'node:path';
import { installerFailure } from './diagnostics.mjs';
import { info, ok } from './ui.mjs';
import { shellQuote } from './extras.mjs';
import { prepareNativeMcp } from './native-mcp.mjs';

export const NATIVE_CODEX_SERVICE = 'ours-fleet-native-codex.service';
export const NATIVE_CODEX_STARTUP_SERVICE = 'ours-fleet-native-codex-start.service';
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

export function nativeCodexUnit({ fleetEntry, profile, env = {}, kind = 'discovery' }) {
  const selected = { ...env, OURS_CONFIG: profile };
  if ([fleetEntry, ...Object.values(selected)].some(value => /[\r\n\0]/.test(String(value)))) throw new Error('Invalid newline in native discovery service configuration.');
  if (kind !== 'startup' && kind !== 'discovery') throw new Error('Invalid native Codex service kind.');
  const startup = kind === 'startup';
  const dependencies = startup ? `Before=${NATIVE_CODEX_SERVICE}\n` : `Wants=${NATIVE_CODEX_STARTUP_SERVICE}\nAfter=${NATIVE_CODEX_STARTUP_SERVICE}\n`;
  const service = startup ? 'Type=oneshot\nRemainAfterExit=yes\nTimeoutStartSec=35\n' : 'Type=simple\n';
  return `${marker}\n# Profile: ${profile}\n[Unit]\nDescription=Ours Fleet Codex ${kind}\n${dependencies}[Service]\n${service}`
    + Object.entries(selected).map(([key, value]) => `Environment=${unitQuote(`${key}=${value}`)}\n`).join('')
    + `ExecStart=${unitQuote(process.execPath).replaceAll('$', () => '$$')} ${unitQuote(fleetEntry).replaceAll('$', () => '$$')} participation ${startup ? 'start-codex' : 'serve-codex'}\n`
    + (startup ? '' : 'Restart=on-failure\nRestartSec=5\n') + '[Install]\nWantedBy=default.target\n';
}

// Claude Code records a local marketplace by its directory and refuses to add the same name from
// another one. Every release installs Fleet in a new directory, so an earlier registration of Fleet's
// marketplace (or its pre-2.4.4 name) is replaced, but only one this installer made: a Fleet contrib
// directory under ~/.ours-client-install. Any other registration of that name is left alone.
export const LEGACY_NATIVE_MARKETPLACES = ['ours-fleet-experiment'];
export async function staleNativeMarketplaces(effects, contrib) {
  let name;
  try { name = JSON.parse(effects.readText(join(contrib, '.claude-plugin', 'marketplace.json')) ?? 'null')?.name; } catch {}
  if (typeof name !== 'string' || !name) throw new Error(`The installed Fleet has no readable Claude marketplace at ${contrib}. Re-run the installer to repair the Fleet installation.`);
  let listed;
  try { listed = JSON.parse((await effects.run('claude', ['plugin', 'marketplace', 'list', '--json'], { timeout: 30_000 })).stdout); }
  catch (error) { throw new Error(`Could not list Claude Code plugin marketplaces: ${installerFailure(error)}. Check that claude runs, then run the installer again.`); }
  if (!Array.isArray(listed)) throw new Error('Claude Code returned an invalid marketplace list. Check that claude runs, then run the installer again.');
  const installs = join(effects.home, '.ours-client-install') + '/';
  const stale = [];
  for (const row of listed) {
    if (row?.name !== name && !LEGACY_NATIVE_MARKETPLACES.includes(row?.name)) continue;
    const path = row.source === 'directory' && typeof row.path === 'string' ? row.path : null;
    if (path === contrib && row.name === name) continue;
    if (!path?.startsWith(installs) || !path.endsWith('/node_modules/@ours.network/fleet/contrib'))
      throw new Error(`Claude Code already has a marketplace named "${row.name}" from ${path ?? row.source ?? 'another source'}, which this installer did not create; it was retained. Remove it with claude plugin marketplace remove ${row.name}, then run the installer again.`);
    stale.push(row.name);
  }
  return { name, stale };
}

// Called after a complete client installation, with the same installed profile.
export async function setupNativeSessions(command, effects, { fleetBin, configPath, integrations }) {
  const selected = integrations.filter(name => name === 'claude-code' || name === 'codex');
  if (!selected.length) return { state: 'skipped' };
  const fleetEntry = effects.realpath(fleetBin);
  if (!fleetEntry || !isAbsolute(fleetEntry)) throw new Error('Cannot locate the installed Fleet executable for native session setup.');
  const env = { OURS_CONFIG: configPath };
  const cli = (args, options = {}) => effects.run(fleetBin, args, { env, ...options });
  const codex = selected.includes('codex');
  const claude = selected.includes('claude-code');
  const units = [];
  if (codex) {
    if (effects.platform.platform !== 'linux') throw new Error('Automatic Codex discovery service setup currently supports Linux. Run ours-fleet participation serve-codex manually on this platform.');
    await effects.run('systemctl', ['--user', 'show-environment']);
    const serviceEnv = Object.fromEntries(['PATH', 'CODEX_HOME', 'OURS_MCP_CONFIG'].filter(key => effects.env[key]).map(key => [key, effects.env[key]]));
    // Both services use the same profile/home. Startup runs once per login, not as daemon crash supervision.
    for (const [name, kind] of [[NATIVE_CODEX_STARTUP_SERVICE, 'startup'], [NATIVE_CODEX_SERVICE, 'discovery']]) {
      const path = join(effects.home, '.config/systemd/user', name);
      const previous = effects.readText(path);
      if (previous !== null && (!previous.startsWith(marker + '\n') || !previous.includes(`# Profile: ${configPath}\n`)))
        throw new Error(`${path} belongs to another configuration; it was retained. Configure its discovery service manually.`);
      units.push({ path, text: nativeCodexUnit({ fleetEntry, profile: configPath, env: serviceEnv, kind }) });
    }
  }
  let settingsPath, generatedHooks, contrib, marketplace;
  if (claude) {
    settingsPath = join(effects.env.CLAUDE_CONFIG_DIR || join(effects.home, '.claude'), 'settings.json');
    const existing = effects.readText(settingsPath);
    generatedHooks = JSON.parse((await cli(['participation', 'hooks', 'claude'])).stdout);
    mergeNativeHooks(existing === null ? {} : JSON.parse(existing), generatedHooks);
    contrib = join(dirname(dirname(fleetEntry)), 'contrib');
    marketplace = await staleNativeMarketplaces(effects, contrib);
  }
  // Preflight both registrations before granting participation or changing either config.
  const installMcp = prepareNativeMcp(effects, { selected: [...(claude ? ['claude'] : []), ...(codex ? ['codex'] : [])], fleetEntry, configPath });
  // Fleet owns the participation grant through the existing daemon; the installer does not create an identity.
  await cli(['participation', 'enable', '--authorize-registration-and-wake', ...(codex ? ['--codex'] : [])]);
  try {
  if (claude) {
    // The participation hooks first: installing the plugin loads it into Claude sessions that are already running, and
    // the plugin starts its Fleet watcher at once with the Node and entry these hooks name. Written after the install,
    // a running session could start its watcher before they exist.
    const current = effects.readText(settingsPath);
    effects.writeJson(settingsPath, JSON.stringify(mergeNativeHooks(current === null ? {} : JSON.parse(current), generatedHooks), null, 2) + '\n');
    // Removing a marketplace also uninstalls its plugin; the install below adds both back from this release.
    for (const name of marketplace.stale) await effects.run('claude', ['plugin', 'marketplace', 'remove', name, '--json']);
    await effects.run('claude', ['plugin', 'install', 'ours-fleet-native', '--marketplace', contrib, '--scope', 'user', '--json']);
    // Plugin installation updates enabledPlugins in this same file. Merge into
    // its current contents so that the newly installed plugin stays enabled.
    const installed = effects.readText(settingsPath);
    const settings = mergeNativeHooks(installed === null ? {} : JSON.parse(installed), generatedHooks);
    effects.writeJson(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  }
  installMcp();
  if (claude) effects.out(ok('Native Claude plugin, participation hooks and ours-fleet MCP registered. Existing ours MCP and identity hooks were retained. Open Claude sessions join Ours within a few seconds and new ones join when they start; a session already running an earlier Ours plugin keeps it until that session restarts.'));
  if (codex) {
    for (const unit of units) effects.writeJson(unit.path, unit.text);
    await effects.run('systemctl', ['--user', 'daemon-reload']);
    await effects.run('systemctl', ['--user', 'enable', NATIVE_CODEX_STARTUP_SERVICE, NATIVE_CODEX_SERVICE]);
    await effects.run('systemctl', ['--user', 'start', NATIVE_CODEX_STARTUP_SERVICE]);
    await effects.run('systemctl', ['--user', 'restart', NATIVE_CODEX_SERVICE]);
    effects.out(ok(`Codex ours-fleet MCP registered alongside ours. The default App Server starts at login; discovery can recover a missing authorized default server with bounded retries. Inspect it with journalctl --user -u ${NATIVE_CODEX_SERVICE}. Reload existing Codex sessions.`));
  }
  } catch (error) {
    throw new Error(`Terminal sharing remains authorized, but setup did not complete: ${installerFailure(error)}. Re-run the same setup command to finish, or revoke sharing with OURS_CONFIG=${shellQuote(configPath)} ${shellQuote(fleetBin)} participation disable.`);
  }
  effects.out(info('Inspect terminal sessions with ours-fleet participation ls --json. Revoke sharing with ours-fleet participation disable.'));
  return { state: 'configured' };
}
