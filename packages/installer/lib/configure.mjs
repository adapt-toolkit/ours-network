import { outsideRoot } from './installation-discovery.mjs';
import { join, resolve } from 'node:path';
import { findInstallations } from './welcome.mjs';
import { validateInstallation, refuseOldLayout } from './plan.mjs';
import { isPluginOnly } from './product.mjs';
import { OPTIONAL_CHOICES, validateOptionalComponents, selectedOptionalComponents, withOptionalComponents } from './optional-components.mjs';

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const parseList = value => validateOptionalComponents(value === 'none' ? [] : value.split(',').map(s => s.trim()));
export function parseConfigureArgs(argv, home) {
  const options = {}, seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...rest] = argv[i].split('=');
    if (!['--state-dir', '--optional-components', '--enable', '--disable', '--dry-run'].includes(flag) || seen.has(flag)) throw new Error(`Unknown or duplicate configure option: ${flag}`);
    seen.add(flag);
    if (flag === '--dry-run') { if (rest.length) throw new Error('--dry-run takes no value'); options.dryRun = true; continue; }
    const value = rest.length ? rest.join('=') : argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    if (flag === '--state-dir') options.stateDir = resolve(value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value);
    else options[flag.slice(2)] = parseList(value);
  }
  if (['optional-components', 'enable', 'disable'].filter(key => options[key] !== undefined).length > 1) throw new Error('Choose one of --optional-components, --enable or --disable');
  return options;
}
/** Retained source versions and identities are never changed by component configuration. */
export async function runConfigure(argv, effects) {
  const options = parseConfigureArgs(argv, effects.home);
  if (!options.stateDir) {
    let installations = findInstallations(effects).filter(item => !item.invalid);
    if (!installations.length) {
      // A bound local profile identifies which installation the user is configuring,
      // even when an unrelated installed engine is currently unavailable.
      let expectedInstanceId;
      try { expectedInstanceId = effects.readManagedClientProfile?.()?.expectedInstanceId; } catch {}
      const outside = await outsideRoot(effects, { expectedInstanceId });
      if (outside.stateDir) installations = findInstallations(effects, [outside.stateDir]).filter(item => !item.invalid);
    }
    if (!installations.length) throw new Error('No managed installation found; pass --state-dir PATH');
    if (installations.length === 1) options.stateDir = installations[0].root;
    else if (effects.interactive) {
      effects.out('Choose the installation whose optional components should change.');
      options.stateDir = await effects.select('Which installation?', installations.map(item => ({ value: item.root, label: item.root })), installations[0].root);
    } else throw new Error('Several installations found; pass --state-dir PATH');
  }
  const root = options.stateDir, recordPath = join(root, 'installation.json');
  const read = () => validateInstallation(refuseOldLayout(effects.readJson(recordPath), root, effects.readJson), root);
  const record = read();
  if (isPluginOnly(record)) throw new Error('This tools-only installation has no optional workspace components');
  if (record.buildTransition || effects.readJson(join(root, 'gateway-transition.json'))) throw new Error('Finish the existing runtime/gateway update before configuring components');
  const current = selectedOptionalComponents(record);
  let selected = options['optional-components'];
  if (options.enable) selected = validateOptionalComponents([...new Set([...current, ...options.enable])]);
  if (options.disable) selected = current.filter(name => !options.disable.includes(name));
  if (selected === undefined) {
    if (!effects.interactive) throw new Error('Specify --optional-components telegram|none, --enable telegram or --disable telegram');
    effects.out('Choose optional components. Disabling removes the service but keeps its data and credentials. Versions and identities stay the same.');
    selected = validateOptionalComponents(await effects.multiselect('Which optional components should be enabled?', OPTIONAL_CHOICES, current));
  }
  const target = withOptionalComponents(record, selected);
  effects.out(`Optional components: ${selected.join(', ') || 'none'}. Data and credentials are retained.`);
  if (options.dryRun) { effects.out('Preview only; nothing changed.'); return 0; }
  if (equal(target.services, record.services)) { effects.out('Already configured; nothing changed.'); return 0; }
  // Recheck the selection under the same lock as installation/update/removal.
  return effects.withInstallationLock(root, async () => {
    const locked = read();
    if (!equal(locked, record)) throw new Error('Installation changed while choosing components; run configure again');
    await effects.serverPreflight(record, 'configure', { existing: true });
    const running = await effects.serverLifecycle(record, 'status');
    const next = target;
    const removed = record.services.filter(s => !next.services.includes(s));
    const added = next.services.filter(s => !record.services.includes(s));
    try {
      if (removed.length) await effects.serverRemoveServices(record, removed);
      await effects.prepareInstallation(next);
      // Workspace installation already provisions all consumer credentials. Reuse them;
      // access-issue would replace credentials of unrelated running services.
      if (running.includes('daemon') && added.length) await effects.serverLifecycle(next, 'start', added);
      if (next.gateway && running.includes('gateway')) {
        await effects.serverLifecycle(next, 'start', ['gateway']);
        if (['daemon', 'cowork'].every(s => running.includes(s))) await effects.verifyGateway(next);
      }
      effects.writeJson(recordPath, JSON.stringify(next, null, 2) + '\n');
      effects.out('Optional components configured. Versions, identities and stored data were kept.');
      return 0;
    } catch (error) {
      effects.out(`Configuration did not finish. Data and credentials are retained; the saved component selection was not changed. Runtime files or services may have changed; check server status before continuing.`);
      throw error;
    }
  });
}
