import { requireResetComplete } from './daemon-reset-recovery.mjs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { advanceMigration, persistMigration, readMigrationSelection, targetAuthoritative, UncertainMigrationAuthority, validateMigrationRecord } from './migration-record.mjs';
import { engineName, orchestratorName } from './container-engine.mjs';
import { gatewayAddress } from './gateway.mjs';
import { isPluginOnly } from './product.mjs';

const backendOf = record => ({ engine: engineName(record), orchestrator: orchestratorName(record) });
const sameBackend = (a, b) => a.engine === b.engine && a.orchestrator === b.orchestrator;
const label = backend => backend.engine === 'docker' ? 'Docker Compose' : backend.orchestrator === 'quadlet' ? 'Podman Quadlet' : 'Podman Compose';
const list = services => services.join(', ') || 'none';

export function migrationBackend(record, options) {
  if (record.mode !== 'docker') throw new Error('Backend migration is not supported for native-package installations');
  const engine = options.containerEngine;
  const orchestrator = options.containerOrchestrator ?? (engine === 'podman' && engineName(record) === 'podman' ? orchestratorName(record) : 'compose');
  if (!['docker', 'podman'].includes(engine) || !['compose', 'quadlet'].includes(orchestrator)
    || (engine === 'docker' && options.containerOrchestrator !== undefined)) {
    throw new Error('Select Docker or Podman; an explicit container orchestrator is supported only with Podman');
  }
  return { engine, orchestrator };
}

/** Pure/read-only preview. A pending journal is a recovery request, not a new migration. */
export async function previewMigration(record, options, effects) {
  const targetBackend = migrationBackend(record, options);
  const pending = record.migration;
  if (pending && !sameBackend(targetBackend, backendOf(pending.target))) {
    const target = backendOf(pending.target);
    throw new Error(`Finish the pending migration first: rerun configure --container-engine ${target.engine}${target.engine === 'podman' ? ' --container-orchestrator ' + target.orchestrator : ''}`);
  }
  const sourceBackend = backendOf(pending?.source ?? record);
  if (!pending && sameBackend(sourceBackend, targetBackend)) return null;

  requireResetComplete(record);

  // Once a journal is present, source may be fenced and canonical selection may
  // already be the target. Never inspect it as if it were a fresh transaction.
  let facts;
  if (pending) {
    facts = { sourceBinding: pending.sourceBinding, targetBinding: pending.targetBinding, releaseFingerprint: pending.releaseFingerprint,
      intent: { desired: pending.desired, actual: pending.actual, unknown: [] }, estimate: {}, conflicts: [] };
  } else {
    if (!effects.inspectMigration) throw new Error('Backend migration inspection is unavailable in this installer');
    facts = await effects.inspectMigration(record, targetBackend);
  }
  const { intent, sourceBinding, targetBinding, releaseFingerprint, estimate, conflicts } = facts;
  for (const services of [intent?.desired, intent?.actual, intent?.unknown]) {
    if (!Array.isArray(services) || new Set(services).size !== services.length || services.some(s => !record.services.includes(s))) throw new Error('Invalid migration service intent');
  }
  if (intent.unknown.some(s => intent.desired.includes(s))) throw new Error('Invalid migration service intent');
  if (!Array.isArray(conflicts) || conflicts.some(c => typeof c !== 'string')) throw new Error('Invalid migration conflict inspection');
  return { source: record, targetBackend, storage: sourceBackend.engine === targetBackend.engine ? 'reuse' : 'transfer',
    intent, sourceBinding, targetBinding, releaseFingerprint, estimate, conflicts, ...(facts.inventory === undefined ? {} : { inventory: facts.inventory }) };
}

export async function resolveMigrationIntent(intent, effects) {
  if (!intent.unknown.length) return [...intent.desired];
  if (!effects.interactive) throw new Error('Unknown service intent; rerun this configure command interactively to select desired-running services');
  const selected = await effects.multiselect('Select which services with unknown intent should run after migration (unchecked services stay stopped).',
    intent.unknown.map(service => ({ value: service, label: service })), []);
  if (!Array.isArray(selected) || selected.some(s => !intent.unknown.includes(s)) || new Set(selected).size !== selected.length) throw new Error('Invalid migration intent selection');
  return [...intent.desired, ...selected];
}

function describeMigration(plan, effects) {
  const { source, targetBackend, intent, storage, releaseFingerprint, estimate, conflicts } = plan;
  const pending = source.migration;
  const base = gatewayAddress(source).base;
  const endpoint = source.gateway || isPluginOnly(source) ? base + '/daemon' : base;
  const number = value => Number.isFinite(value) && value >= 0 ? String(value) : 'unknown';
  effects.out(`Backend migration: ${label(backendOf(pending?.source ?? source))} -> ${label(targetBackend)}.`);
  if (pending) effects.out(`Pending migration phase: ${pending.phase}. Resume the existing journal; service state is recorded, not a current inspection.`);
  const stopped = source.services.filter(service => !intent.desired.includes(service) && !intent.unknown.includes(service));
  effects.out(`Actual running${pending ? ' (recorded)' : ''}: ${list(intent.actual)}. Known desired running: ${list(intent.desired)}. Known desired stopped: ${list(stopped)}. Unknown intent: ${list(intent.unknown)}.`);
  effects.out(`Retained daemon endpoint: ${endpoint}. Selected release fingerprint: ${typeof releaseFingerprint === 'string' ? releaseFingerprint : 'unknown'}.`);
  effects.out(storage === 'reuse' ? 'Storage: reuse exact owned volumes, network and images.' : 'Storage: transfer and verify authoritative data; retain protected former volumes.');
  effects.out(`Required bytes: ${number(estimate?.requiredBytes)}. Free bytes: ${number(estimate?.freeBytes)}. Estimated downtime (seconds): ${number(estimate?.downtimeSeconds)}. Recheck before disruption.`);
  effects.out('Rollback: before commit, restore source only with proven fencing; after commit, recover target or reverse-transfer its latest data.');
  effects.out('Destination port/name conflicts: ' + (pending ? 'recheck during recovery' : list(conflicts)) + '.');
}

export async function configureMigration(record, options, effects) {
  const plan = await previewMigration(record, options, effects);
  if (!plan) { effects.out('Already configured; nothing changed.'); return 0; }
  describeMigration(plan, effects);
  if (options.dryRun) { effects.out('Preview only; nothing changed.'); return 0; }
  if (plan.conflicts.length) throw new Error('Resolve destination conflicts before migrating');
  const desired = await resolveMigrationIntent(plan.intent, effects);
  if (plan.intent.unknown.length) effects.out(`Resolved desired running: ${list(desired)}.`);
  if (!options.confirm) {
    if (!effects.interactive) throw new Error('Use --confirm with the explicit destination backend to migrate, or run configure interactively');
    if (!await effects.ask('Confirm this backend migration?', false)) { effects.out('Cancelled; nothing changed.'); return 0; }
  }
  // Keep the facts the operator saw distinct from their chosen resolution.
  // The coordinator must compare those original facts during locked revalidation.
  const confirmed = { ...plan, observedIntent: structuredClone(plan.intent), intent: { ...plan.intent, desired, unknown: [] } };
  return effects.runMigration ? effects.runMigration(confirmed) : runMigration(confirmed,effects);
}

export async function chooseMigrationBackend(record, effects) {
  const choices = [
    { value: 'docker-compose', label: 'Docker Compose' },
    { value: 'podman-compose', label: 'Podman Compose' },
    { value: 'podman-quadlet', label: 'Podman Quadlet' },
  ];
  const current = backendOf(record.migration?.target ?? record);
  const selected = await effects.select('Which container backend?', choices, current.engine + '-' + current.orchestrator);
  if (!choices.some(choice => choice.value === selected)) throw new Error('Invalid container backend selection');
  const [containerEngine, orchestrator] = selected.split('-');
  return { containerEngine, ...(containerEngine === 'podman' ? { containerOrchestrator: orchestrator } : {}) };
}

const runtimeEffects = ['prepareMigration', 'fenceMigrationSource', 'verifyMigrationTarget', 'activateMigrationTarget', 'recoverMigrationSource', 'retireMigrationStaging'];

function requireEffects(effects, names) {
  if (names.some(name => typeof effects[name] !== 'function')) throw new Error('Backend migration execution is unavailable in this installer');
}

function requireProof(result, label) {
  if (result !== true) throw new Error('Could not prove ' + label + '. Keep the migration journal and retry configure.');
}

// recoverMigrationSource must positively fence target processes AND persistent activation
// before restoring any desired source service. A false/throw must never start a second writer.
async function rollbackMigration(record, effects) {
  let recovery = record;
  if (!record.migration.recovery) {
    recovery = persistMigration(record, advanceMigration(record, record.migration.phase, { recovery: 'source' }), effects);
  }
  requireProof(await effects.recoverMigrationSource(structuredClone(recovery.migration)), 'target fencing and source recovery');
  await effects.retireMigrationStaging(structuredClone(recovery.migration));
  persistMigration(recovery, recovery.migration.source, effects);
  return 0;
}

async function continueMigration(record, effects) {
  if (record.migration.recovery) return rollbackMigration(record, effects);
  const step = next => { record = persistMigration(record, advanceMigration(record, next), effects); };
  const journal = () => structuredClone(record.migration);
  try {
    if (record.migration.phase === 'prepared') await effects.prepareMigration(journal());
    if (!targetAuthoritative(record.migration)) {
      // After an interruption re-prove the source fence before trusting any offline transfer.
      requireProof(await effects.fenceMigrationSource(journal()), 'source fencing');
      if (record.migration.phase === 'prepared') step('source-fenced');
      requireProof(await effects.verifyMigrationTarget(journal()), 'offline target verification');
      if (record.migration.phase === 'source-fenced') step('target-verified');
      step('committed');
    }
    if (record.migration.phase === 'committed') {
      // Activation itself rechecks custody and the continuing source fence on every retry.
      requireProof(await effects.activateMigrationTarget(journal()), 'target activation and readiness');
      step('activated');
    }
    await effects.retireMigrationStaging(journal());
    persistMigration(record, { ...record.migration.target, protectedGenerations: record.migration.protectedGenerations }, effects);
    return 0;
  } catch (error) {
    if (error instanceof UncertainMigrationAuthority) throw error;
    if (targetAuthoritative(record.migration)) {
      effects.out?.('The destination holds the authoritative data. Run server status for the recorded configure retry arguments.');
      throw error;
    }
    try { await rollbackMigration(record, effects); }
    catch (recoveryError) {
      effects.out?.('Source recovery is pending. Run server status for the phase and configure retry arguments.');
      throw recoveryError;
    }
    throw error;
  }
}

/** With the installation lock held, reestablish durable authority even after a previous ambiguous fsync. */
export async function resumeMigration(record, effects) {
  const current = readMigrationSelection(record.root, effects);
  if (!equal(current, record)) throw new Error('Installation changed before migration recovery');
  if (!current.migration) return 0;
  requireEffects(effects, runtimeEffects);
  return continueMigration(current, effects);
}

export async function runMigration(plan, effects) {
  requireEffects(effects, ['withInstallationLock', ...runtimeEffects]);
  const root = plan.source.root;
  return effects.withInstallationLock(root, async () => {
    const source = readMigrationSelection(root, effects);
    requireResetComplete(source);
    if (!equal(source, plan.source)) throw new Error('Installation changed while confirming migration. Review configure again.');
    const gatewayTransition = join(root, 'gateway-transition.json');
    if (source.buildTransition || effects.exists?.(gatewayTransition) || effects.readJson(gatewayTransition)) throw new Error('Finish the existing server transition before migrating');
    if (source.migration) {
      if (!sameBackend(plan.targetBackend, backendOf(source.migration.target)) || !equal(plan.intent.desired, source.migration.desired))
        throw new Error('Finish the pending backend migration using its recorded intent and target');
      return continueMigration(source, effects);
    }

    requireEffects(effects, ['inspectMigration', 'planMigrationGeneration']);
    const { engine, orchestrator } = plan.targetBackend;
    const locked = await previewMigration(source, { containerEngine: engine,
      ...(engine === 'podman' ? { containerOrchestrator: orchestrator } : {}) }, effects);
    if (!locked || !equal(locked.targetBackend, plan.targetBackend) || locked.conflicts.length || !equal(locked.intent, plan.observedIntent)
      || ['sourceBinding', 'targetBinding', 'releaseFingerprint', 'inventory', 'storage'].some(key => !equal(locked[key], plan[key]))) {
      throw new Error('Migration inspection changed under lock. Review configure again.');
    }
    const { freeBytes, requiredBytes } = locked.estimate ?? {};
    if (Number.isFinite(freeBytes) && Number.isFinite(requiredBytes) && freeBytes < requiredBytes) throw new Error('Insufficient migration staging space');
    if (source.engineBinding && !equal(source.engineBinding, locked.sourceBinding)) throw new Error('Inspection differs from retained engine binding');
    const { desired, unknown } = locked.intent, selected = plan.intent.desired;
    if (!equal(locked.intent.actual, plan.intent.actual) || plan.intent.unknown.length || !Array.isArray(selected)
      || !desired.every(s => selected.includes(s)) || !selected.every(s => desired.includes(s) || unknown.includes(s))) throw new Error('Invalid confirmed migration intent');
    const id = randomUUID();
    const generation = effects.planMigrationGeneration(structuredClone({ ...locked, intent: plan.intent }), id);
    const migration = { version: 1, id, phase: 'prepared', source, target: { ...generation.target, engineBinding: locked.targetBinding },
      actual: locked.intent.actual, desired: selected, sourceBinding: locked.sourceBinding, targetBinding: locked.targetBinding,
      releaseFingerprint: locked.releaseFingerprint, staging: generation.staging, protectedGenerations: generation.protectedGenerations };
    const prepared = validateMigrationRecord(structuredClone({ ...source, migration }));
    if (!sameBackend(backendOf(prepared.migration.target), plan.targetBackend)) throw new Error('Generation does not match confirmed migration target');
    persistMigration(source, prepared, effects);
    return continueMigration(prepared, effects);
  });
}
