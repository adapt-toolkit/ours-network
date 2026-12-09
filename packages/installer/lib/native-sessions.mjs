import { dirname, join, isAbsolute } from 'node:path';
import { installerFailure } from './diagnostics.mjs';
import { info, ok } from './ui.mjs';
import { shellQuote } from './extras.mjs';
import { prepareNativeMcp } from './native-mcp.mjs';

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
    + `ExecStart=${unitQuote(process.execPath).replaceAll('$', () => '$$')} ${unitQuote(fleetEntry).replaceAll('$', () => '$$')} participation serve-codex\nRestart=on-failure\nRestartSec=5\n[Install]\nWantedBy=default.target\n`;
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

// Called after a complete client installation. Resolve the Human from the same
// installed profile; users never need to find or enter an internal CID.
export async function setupNativeSessions(command, effects, { fleetBin, cliBin, configPath, integrations }) {
  const selected = integrations.filter(name => name === 'claude-code' || name === 'codex');
  if (!selected.length) return { state: 'skipped' };
  let identities;
  try {
    const result = await effects.run(cliBin, ['identity', 'list', '--json'], { env: { OURS_CONFIG: configPath } });
    if (result.code !== undefined && result.code !== 0) throw new Error('identity lookup failed');
    identities = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Cannot read the Human identity for terminal sessions from ${configPath}: ${installerFailure(error)}. Check the saved workspace connection and complete workspace setup, then run the installer again.`);
  }
  if (!Array.isArray(identities)) throw new Error('The saved workspace returned an invalid identity list. Check the workspace connection, then run the installer again.');
  const roots = identities.filter(row => row?.kind === 'root');
  if (roots.length !== 1 || typeof roots[0].cid !== 'string' || !/^[0-9a-f]{64}$/i.test(roots[0].cid))
    throw new Error(`Terminal sessions require one Human identity in the saved workspace; found ${roots.length}. Complete Human identity setup for this workspace, then run the installer again.`);
  const humanCid = roots[0].cid;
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
    // Starting the selected App Server is an installation action, not a
    // response to a failed health check. Execute once; surface any failure.
    try { await effects.run('codex', ['app-server', 'daemon', 'start'], { timeout: 30_000 }); }
    catch (error) { throw new Error(`Could not start the Codex App Server: ${installerFailure(error)}. Check codex app-server daemon start, then run the installer again.`); }
    unitPath = join(effects.home, '.config/systemd/user', NATIVE_CODEX_SERVICE);
    const previous = effects.readText(unitPath);
    if (previous !== null && (!previous.startsWith(marker + '\n') || !previous.includes(`# Profile: ${configPath}\n`)))
      throw new Error(`${unitPath} belongs to another configuration; it was retained. Configure its discovery service manually.`);
    const serviceEnv = Object.fromEntries(['PATH', 'CODEX_HOME', 'OURS_MCP_CONFIG'].filter(key => effects.env[key]).map(key => [key, effects.env[key]]));
    unit = nativeCodexUnit({ fleetEntry, profile: configPath, env: serviceEnv });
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
  // Fleet validates the selected root through the existing daemon. It owns the
  // participation grant; the installer does not create an identity.
  await cli(['participation', 'enable', '--human-cid', humanCid, '--authorize-registration-and-wake', ...(codex ? ['--codex'] : [])]);
  try {
  if (claude) {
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
  if (claude) effects.out(ok('Native Claude plugin, participation hooks and ours-fleet MCP registered. Existing ours MCP and identity hooks were retained. Reload existing Claude sessions.'));
  if (codex) {
    effects.writeJson(unitPath, unit);
    await effects.run('systemctl', ['--user', 'daemon-reload']);
    await effects.run('systemctl', ['--user', 'enable', NATIVE_CODEX_SERVICE]);
    await effects.run('systemctl', ['--user', 'restart', NATIVE_CODEX_SERVICE]);
    effects.out(ok(`Codex ours-fleet MCP registered alongside ours. Discovery service enabled and restarts after a failure; inspect it with journalctl --user -u ${NATIVE_CODEX_SERVICE}. Reload existing Codex sessions.`));
  }
  } catch (error) {
    throw new Error(`Terminal sharing remains authorized, but setup did not complete: ${installerFailure(error)}. Re-run the same setup command to finish, or revoke sharing with OURS_CONFIG=${shellQuote(configPath)} ${shellQuote(fleetBin)} participation disable. No automatic recovery was attempted.`);
  }
  effects.out(info('Inspect terminal sessions with ours-fleet participation ls --json. Revoke sharing with ours-fleet participation disable.'));
  return { state: 'configured' };
}
