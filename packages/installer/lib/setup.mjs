import { requireResetComplete } from './daemon-reset-recovery.mjs';
import { outsideRoot } from './installation-discovery.mjs';
import { retainOptionalComponents, DEFAULT_OPTIONAL_COMPONENTS } from './optional-components.mjs';
import { runConfigure } from './configure.mjs';
import { validateGatewayClientProfile } from './target.mjs';
import { gatewayAddress } from './gateway.mjs';
import { dirname, join } from 'node:path';
import { parseSetupArgs, collectSetupOptions, validateSetupOptions } from './setup-options.mjs';
import { parseNetworkArgs, validateHostProfile, InstallUsageError } from './target.mjs';
import { clientPackageNames, validateInstallation, refuseOldLayout, installationPaths, unitNameForStateDir, launchdLabelForStateDir } from './plan.mjs';
import { runServerCommand, runClientCommand } from './orchestrate.mjs';
import { banner, box, c, heading, info, ok, warn } from './ui.mjs';
import { activity } from './reporter.mjs';
import { appHandoff } from './app-handoff.mjs';
import { principalNameNote, validPrincipalName } from './principal-name.mjs';
import { isCancel } from './prompt.mjs';
import { USAGE } from './usage.mjs';
import { validateFleetSettings } from './fleet-settings.mjs';
import { installerFailure } from './diagnostics.mjs';
import { productOf, isPluginOnly, serverRole, PRODUCT_LABELS, PLUGIN_ONLY_INTEGRATIONS } from './product.mjs';
import { collectWelcome, customHarnessGuidance, findInstallations, KEEPS_YOUR_SETUP } from './welcome.mjs';
import { runRemoval } from './removal.mjs';

const maintenance = new Set(['status', 'start', 'stop', 'restart', 'uninstall', 'rebuild', 'gateway-enable', 'access-issue', 'access-replace', 'backup', 'restore', 'reset', 'recover']);

export function completeReleasePolicy(retained, supplied) {
  if (retained?.release) {
    return { release: retained.release, packages: Object.fromEntries(Object.entries(retained.release.packages).map(([name, entry]) => [name, { type: 'npm', version: entry.version }])) };
  }
  if (supplied) return supplied;
  throw new InstallUsageError('This development installation needs its full --sources policy to configure clients; server-only selections cannot supply client packages');
}

function readObject(effects, path, label) {
  const value = effects.readJson(path);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InstallUsageError(`${label} must be a readable JSON object: ${path}`);
  return value;
}

/** Read-only validation of the complete plan, before any locks, installs or service changes. */
export async function prepareSetupPlan(options, effects) {
  options = validateSetupOptions(options, { interactive: options.interactive });
  if (effects.platform?.platform === 'win32') throw new InstallUsageError('Run ours-install inside WSL with Docker Desktop integration on Windows. Direct Windows Node installations are not supported.');
  const plan = { ...options };
  if (options.scope === 'all' && options.mode === 'packages' && options.integrations?.length)
    throw new InstallUsageError('Gateway-only clients require a gateway. Use Docker full-stack setup, or install the native server separately and provision an HTTP gateway before client setup; nothing was changed.');
  if (options.scope !== 'server') {
    for (const name of ['OURS_API_TOKEN', 'OURS_PORT', 'OURS_STATE_DIR', 'OURS_DAEMON_ID']) {
      if (effects.env?.[name]?.trim()) throw new InstallUsageError(`${name} conflicts with the selected client profile. Clear this override before full-stack/client setup; nothing was changed.`);
    }
  }
  if (options.fleetSettingsPath) validateFleetSettings(readObject(effects, options.fleetSettingsPath, 'Fleet settings'));
  const policy = options.sources ? readObject(effects, options.sources, 'Source policy') : effects.packagedSourcePolicy();
  plan.sourcePolicy = policy;
  if (options.scope !== 'client') {
    const value = effects.readJson(join(options.stateDir, 'installation.json'));
    if (value) {
      plan.existing = validateInstallation(refuseOldLayout(value, options.stateDir, effects.readJson), options.stateDir);
      requireResetComplete(plan.existing);
      if (plan.existing.migration) throw new InstallUsageError('Finish the pending backend migration before setup');
      // The kind of installation is retained exactly; it is never widened or narrowed implicitly.
      if (options.product !== undefined && options.product !== productOf(plan.existing))
        throw new InstallUsageError(`This folder contains ${PRODUCT_LABELS[productOf(plan.existing)].toLowerCase()}. It is kept as it is; nothing was changed. Use a separate empty folder for the other kind of installation, or remove this one first.`);
      plan.product = productOf(plan.existing);
      plan.optionalComponents = retainOptionalComponents(options, plan.existing);
      if (options.containerEngine && options.containerEngine !== (plan.existing.containerEngine ?? 'docker')) throw new InstallUsageError('Container engine conflicts with retained installation');
      if (options.containerOrchestrator && options.containerOrchestrator !== (plan.existing.containerOrchestrator ?? 'compose')) throw new InstallUsageError('Container orchestrator conflicts with retained installation; explicit migration is required');
      if (plan.existing.containerEngine) plan.containerEngine ??= plan.existing.containerEngine;
      if (plan.existing.containerOrchestrator) plan.containerOrchestrator ??= plan.existing.containerOrchestrator;
      if (options.mode !== plan.existing.mode) throw new InstallUsageError('The selected mode conflicts with the retained installation; choose its existing mode or a separate empty directory');
      for (const key of ['port', 'coworkPort', 'messengerPort']) {
        if (options.explicitPorts?.includes(key) && options[key] !== plan.existing[key]) throw new InstallUsageError(`${key} conflicts with the retained installation`);
        plan[key] = plan.existing[key];
      }
      if (options.operation === 'install') {
        const retained = readObject(effects, plan.existing.sourcesPath, 'Retained source policy');
        plan.sourcePolicy = options.scope === 'server' ? retained : completeReleasePolicy(retained, options.sources ? policy : null);
      }
    } else if (options.operation === 'update') {
      throw new InstallUsageError('Update requires an existing installation.json; choose install for a new installation');
    }
    plan.product ??= options.product ?? 'workspace';
    // A fresh workspace enables Telegram unless --optional-components chose otherwise; no question.
    if (!plan.existing && !isPluginOnly(plan.product)) plan.optionalComponents ??= [...DEFAULT_OPTIONAL_COMPONENTS];
    if (isPluginOnly(plan.product) && plan.integrations?.some(name => !PLUGIN_ONLY_INTEGRATIONS.includes(name)))
      throw new InstallUsageError('Collaboration tools connect Claude Code and/or Codex; Fleet is part of the complete workspace. Nothing was changed.');
    // Reject a local client already attached to another server before changing the server.
    const saved = options.scope === 'all' ? effects.readManagedClientProfile() : null;
    const savedEndpoint = plan.existing?.gateway ? gatewayAddress(plan.existing).base + '/daemon'
      : isPluginOnly(plan.product) ? `http://127.0.0.1:${plan.port}/daemon` : `http://127.0.0.1:${plan.port}`;
    if (saved && (!plan.existing || saved.expectedInstanceId !== plan.existing.instanceId || saved.endpoint !== savedEndpoint)) {
      throw new InstallUsageError('This user already has clients attached to a different server; their saved connection was not changed');
    }
  } else {
    const profile = validateGatewayClientProfile(readObject(effects, options.config, 'Client profile'));
    if (!profile) throw new InstallUsageError('Client profile must contain endpoint, expectedInstanceId and credentialPath');
    if (!effects.readText(profile.credentialPath)?.trim()) throw new InstallUsageError('Client credential file is missing or empty');
    plan.profile = profile;
    const saved = effects.readManagedClientProfile();
    if (saved && saved.expectedInstanceId !== profile.expectedInstanceId) throw new InstallUsageError('Managed clients already select another server; existing connection was not changed');
    if (saved && options.operation === 'install' && !options.sources) plan.sourcePolicy = readObject(effects, saved.installer.sourcesPath, 'Retained client source policy');
  }
  // Dry-run never spawns a resolver or acquires an installation lock.
  if (!options.dryRun) {
    if (options.scope === 'all' && options.operation === 'update') {
      const running = await effects.serverLifecycle(plan.existing, 'status', ['daemon']);
      if (!running.includes('daemon')) throw new InstallUsageError('Full-stack update requires the selected daemon to be running for client verification. Start it first, or use server update to preserve its stopped state.');
    }
    if (options.scope !== 'client') await effects.resolveSourcePolicy(plan.sourcePolicy, serverRole(plan.product));
    if (options.scope !== 'server') await effects.resolveSourcePolicy(plan.sourcePolicy, 'client', clientPackageNames(options.integrations));
  }
  return plan;
}

/**
 * Read-only preflight of a complete noninteractive setup command and optional Fleet
 * settings: the same validation and dry-run planning as runSetup, without prompts,
 * locks, installs or service changes.
 */
export async function preflightSetup(argv, effects, { fleetSettingsPath } = {}) {
  if (fleetSettingsPath) validateFleetSettings(readObject(effects, fleetSettingsPath, 'Fleet settings'));
  if (argv) await prepareSetupPlan(validateSetupOptions({ ...parseSetupArgs(argv, { home: effects.home, validate: false }), dryRun: true }, { interactive: false }), effects);
}

export async function executeSetupPlan(plan, effects, { server = runServerCommand, client = runClientCommand } = {}) {
  if (!plan.interactive) effects.out(banner());
  effects.out(heading(`${plan.operation === 'update' ? 'Update' : 'Install'} ours.network`));
  effects.out(info(`Scope: ${plan.scope}; ${plan.scope === 'client' ? `profile: ${plan.config}` : `mode: ${plan.mode === 'packages' ? 'native' : 'docker'}; directory: ${plan.stateDir}`}`));
  if (plan.scope !== 'client' && plan.containerEngine === 'podman') effects.out(info(`Podman orchestrator: ${plan.containerOrchestrator ?? 'compose'}`));
  if (plan.scope !== 'client' && !isPluginOnly(plan.product)) effects.out(info(`Optional components: ${(plan.optionalComponents ?? []).join(', ') || 'none'}`));
  if (plan.principalName) effects.out(info(`Workspace name of a new installation: ${plan.principalName}`));
  if (plan.scope !== 'server') effects.out(info(`Client integrations: ${plan.integrations.join(', ') || 'none'}`));
  if (plan.dryRun) {
    effects.out(info('Preview only. No packages, identities, credentials or services will be changed.'));
    if (plan.scope !== 'client') effects.out(info('Server: prerequisites → runtime preparation/update → retained identity/state restoration → readiness.'));
    if (plan.scope !== 'server') effects.out(info('Clients: private connection → exact packages → selected integrations → Fleet settings when selected.'));
    return 0;
  }
  let clientConfig = plan.config;
  let clientPolicy = plan.sourcePolicy;
  const notes = [];
  if (plan.scope !== 'client') {
    effects.out(heading(plan.operation === 'update' ? 'Server update and identity restoration' : 'Server installation'));
    const result = await server({ ...plan, product: plan.product === 'workspace' ? undefined : plan.product, role: 'server', operation: plan.operation, sourcePolicy: plan.sourcePolicy }, effects);
    if (result !== 0) return result;
    // Identity verification and handoff may write credentials. Reread authority
    // under the same installation lock used by the server operation and migration.
    await effects.withInstallationLock(plan.stateDir, async () => {
      const record = validateInstallation(effects.readJson(join(plan.stateDir, 'installation.json')), plan.stateDir);
      requireResetComplete(record);
      if (record.migration) throw new InstallUsageError('Finish the pending backend migration before setup');
      if (plan.name && plan.surname && plan.operation === 'install') {
        await effects.serverEnsureHumanProfile(record, { name: plan.name, surname: plan.surname });
      }
      if (plan.operation === 'update') {
        const running = await effects.serverLifecycle(record, 'status', ['daemon']);
        if (running.includes('daemon')) await activity(effects, 'Retained identities', () => effects.serverListIdentities(record),
          { detail: 'existing names and keys are retained', done: 'Retained identities verified.' });
        else effects.out(info('Daemon remains stopped; stored identities are retained and will restore on the next start.'));
      }
      if (plan.principalName && (plan.operation === 'install' || (await effects.serverLifecycle(record, 'status', ['daemon'])).includes('daemon'))) {
        const actual = await effects.serverPrincipalName(record);
        const note = principalNameNote(actual, plan.principalName);
        if (note) {
          notes.push(note);
          // The installation record keeps the name in use, not the unused choice.
          if (validPrincipalName(actual)) record.principalName = actual; else delete record.principalName;
          effects.writeJson(join(plan.stateDir, 'installation.json'), JSON.stringify(record, null, 2) + '\n');
        }
      }
      if (plan.scope === 'all') {
        clientPolicy = completeReleasePolicy(readObject(effects, record.sourcesPath, 'Server source policy'), plan.sourcePolicy);
        effects.out(heading('Connect local clients'));
        const handoff = await effects.prepareLocalClient(record, plan.integrations, plan.fleetSettingsPath);
        clientConfig = handoff.configPath;
      }
    });
  }
  if (plan.scope !== 'server') {
    const result = await client({ role: 'client', operation: 'install', config: clientConfig,
      integrations: plan.integrations, fleetSettingsPath: plan.fleetSettingsPath, sourcePolicy: clientPolicy,
      disableFleetAgentsSetup: plan.disableFleetAgentsSetup, fleetTaskWorkflowAgents: plan.fleetTaskWorkflowAgents,
      preset: true, nonInteractive: !plan.interactive, notes }, effects);
    if (result !== 0) return result;
  }
  effects.out(heading('Your installation summary'));
  effects.out(notes.length ? warn(`Requested ${plan.operation} completed, except the following. Existing identities were retained.`)
    : ok(`Requested ${plan.operation} completed. Existing identities were retained.`));
  for (const note of notes) effects.out(warn(note));
  if (plan.scope !== 'client') effects.out(info(`Ours: ${plan.stateDir}, running ${plan.mode === 'packages' ? 'natively' : plan.containerEngine === 'podman' ? 'in Podman' : 'in Docker'}`));
  if (plan.scope !== 'server') effects.out(info(`Connected: ${plan.integrations.map(name => ({ codex: 'Codex', 'claude-code': 'Claude Code', fleet: 'Fleet' })[name]).join(', ') || 'none'}`));
  if (plan.retainFleetConfiguration && plan.integrations?.includes('fleet')) effects.out(info('Fleet was updated using your existing configuration. The Fleet update messages above show the service status.'));
  const appGuided = !plan.retainFleetConfiguration && plan.disableFleetAgentsSetup && plan.integrations?.includes('fleet');
  if (appGuided) effects.out(info('Fleet CLI is installed; agents and models are configured in the App.'));
  if (plan.operation === 'install' && plan.integrations?.includes('fleet') && !plan.disableFleetAgentsSetup) effects.out(info('Fleet is configured but stopped. Review its settings, then run ours-fleet doctor, ours-fleet config and ours-fleet up.'));
  if (isPluginOnly(plan.product) && plan.scope === 'all') {
    effects.out(info('Collaboration tools are ready. Restart Claude Code and start a new Codex session so they load the Ours tools; then ask your agent to create its Ours identity.'));
    effects.out(info(KEEPS_YOUR_SETUP));
  }
  if (plan.customHarness) {
    const release = plan.sourcePolicy?.release?.packages?.['@ours.network/claude-code'];
    if (release?.version) for (const line of customHarnessGuidance({ version: release.version, profilePath: join(effects.home, '.ours-client', 'profile.json'),
      marketplace: preparedClaudeMarketplace(effects) })) effects.out(info(line));
    else effects.out(warn('This installer release does not pin an Ours plugin version, so no instructions for another agent app can be given safely.'));
  }
  if (plan.operation === 'install' || plan.operation === 'update') effects.out(info('To remove Ours completely later, run: ours-install remove'));
  // The last thing on screen after an App-guided run: where to continue. Never after a failure.
  if (appGuided || plan.returnToApp) effects.out(appHandoff({ operation: plan.operation, url: plan.returnToApp }));
  return 0;
}

/** The exact local Claude Code marketplace this run prepared, when Claude Code was selected. */
function preparedClaudeMarketplace(effects) {
  const root = join(effects.home, '.ours-client-install');
  for (const name of effects.list?.(root) ?? []) {
    const path = join(root, name, 'marketplaces', 'claude-code');
    if (effects.exists?.(join(path, 'plugins', 'ours', 'bin', 'proxy.mjs'))) return path;
  }
  return null;
}

/** Partial presets without --state-dir reuse the one installation already here, as the welcome screen does. */
async function retainedRoot(presets, effects) {
  if (!['all', 'server'].includes(presets.scope) || presets.stateDir !== undefined) return {};
  const found = findInstallations(effects);
  const usable = found.filter(item => !item.invalid);
  if (usable.length === 1) return { stateDir: usable[0].root };
  if (usable.length > 1) throw new InstallUsageError(`Several Ours installations are on this computer (${usable.map(item => item.root).join(', ')}). Choose one with --state-dir; nothing was changed.`);
  if (found.length) throw new InstallUsageError(`An Ours installation here could not be read (${found.map(item => item.root).join(', ')}). Run ours-install without options to review it; nothing was changed.`);
  return outsideRoot(effects);
}

/**
 * An installation in a folder outside ~/.ours*, found from what it runs: Compose labels name its
 * runtime folder (<root>/runtime), and every native installation uses the same daemon service name.
 */

/** The sole executable entry: manual answers and CLI presets share one plan/executor. */
export async function runSetup(argv, effects) {
  try {
    if (argv.includes('--help') || argv.includes('-h')) { effects.out(USAGE); return 0; }
    if (argv.length === 1 && ['--version', '-V'].includes(argv[0])) { effects.out(effects.version ?? 'unknown'); return 0; }
    if (argv[0] === 'server' && maintenance.has(argv[1])) return await runServerCommand(parseNetworkArgs(argv), effects);
    if (argv[0] === 'configure') return await runConfigure(argv.slice(1), effects);
    if (argv[0] === 'remove' || argv[0] === 'uninstall') return await runRemoval(argv.slice(1), effects);
    if (!argv.length && effects.env?.OURS_ASSUME_YES) throw new InstallUsageError('OURS_ASSUME_YES cannot fill an interactive setup plan. Supply complete CLI presets for unattended installation.');
    let options;
    let extra = {};
    const welcome = !argv.length || (argv.length === 1 && argv[0] === 'update' && effects.interactive && !effects.env?.OURS_ASSUME_YES);
    if (welcome) {
      effects.out(banner());
      const choice = await collectWelcome(effects, { update: argv[0] === 'update' });
      if (choice.action === 'cancel') { effects.out(info('Nothing was changed.')); return 0; }
      if (choice.action === 'configure') return await runConfigure(['--state-dir', choice.stateDir], effects);
      if (choice.action === 'remove') return await runRemoval([], effects);
      if (choice.action === 'setup') { options = choice.options; extra = { customHarness: choice.customHarness, retainFleetConfiguration: choice.retainFleetConfiguration }; }
      else options = await collectSetupOptions(effects, { ...choice.presets });
    } else if (argv.length) {
      const presets = parseSetupArgs(argv, { home: effects.home, validate: false });
      try { options = validateSetupOptions(presets, { interactive: false }); }
      catch (error) {
        if (!effects.interactive || effects.env?.OURS_ASSUME_YES || !/^(Missing (required setup options|human profile option):|Local username must|Hostname must|(name|surname) must contain|Name and Surname together)/.test(error.message)) throw error;
        options = await collectSetupOptions(effects, { ...presets, ...await retainedRoot(presets, effects) });
      }
    }
    const plan = { ...await prepareSetupPlan(options, effects), ...extra };
    return await executeSetupPlan(plan, effects);
  } catch (error) {
    if (isCancel(error) || error?.cancelled) { effects.out(warn(error?.cancelled ? error.message : 'Installation cancelled.')); return 130; }
    effects.out(warn(`ours-install: ${installerFailure(error, effects.env)}`));
    return 2;
  }
}
