import { isDeepStrictEqual as equal } from 'node:util';
import { join } from 'node:path';
import { validateInstallation } from './plan.mjs';
import { sameEngineStore, orchestratorName, validateEngineBinding } from './container-engine.mjs';
import { readDurableSelection, replaceDurableSelection } from './config.mjs';

const phases = ['prepared', 'source-fenced', 'target-verified', 'committed', 'activated'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const selectionFields = ['schema', 'root', 'mode', 'configPath', 'workDir', 'sourcesPath', 'instanceId', 'project', 'projectNaming',
  'services', 'product', 'gateway', 'port', 'coworkPort', 'messengerPort', 'principalName', 'messengerIdentity', 'messengerAgentId', 'uid', 'gid', 'sourcePolicyHash',
  'legacyMigrationSource', 'migrationImageFingerprint', 'containerEngine', 'containerOrchestrator', 'containerBinding', 'engineBinding', 'protectedGenerations'];
const runtimeFields = ['migrationImageFingerprint', 'engineBinding', 'project', 'projectNaming', 'containerEngine', 'containerOrchestrator', 'containerBinding'];

function requireFact(valid, label) {
  if (!valid) throw new Error('Invalid migration ' + label);
}
function fields(value, allowed, label) {
  requireFact(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key)), label);
}
function without(object, keys) {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
}
function generation(g, instanceId) {
  fields(g, ['instanceId', 'binding', 'project', 'volumes', 'network'], 'generation');
  validateEngineBinding(g.binding);
  const p = g.project;
  requireFact(g.instanceId === instanceId && /^ours-[a-z0-9]+(?:-[0-9]+)?$/.test(p)
    && g.network === p + '_ours' && equal(g.volumes, { storage: p + '_server-storage', locks: p + '_owner-locks' }), 'owned generation');
}
const sameGeneration = (a, b) => sameEngineStore(a.binding,b.binding) && a.project === b.project;

export function validateProtectedGenerations(record) {
  if (record.protectedGenerations === undefined) return;
  const catalog = record.protectedGenerations;
  requireFact(record.mode === 'docker' && Array.isArray(catalog), 'protected catalog');
  for (const [i, g] of catalog.entries()) {
    generation(g, record.instanceId);
    requireFact(!sameGeneration(g, { project: record.project, binding: record.engineBinding }), 'protected active generation');
    requireFact(!catalog.slice(0, i).some(other => sameGeneration(g, other)), 'duplicate protected generation');
  }
}

export function targetAuthoritative(journal) {
  return ['committed', 'activated'].includes(journal.phase);
}

/** Validate the journal against the canonical selection, including both inert snapshots. */
export function validateMigrationRecord(record) {
  const j = record.migration;
  fields(j, ['version', 'id', 'phase', 'source', 'target', 'desired', 'actual', 'sourceBinding', 'targetBinding',
    'releaseFingerprint', 'staging', 'protectedGenerations', 'recovery'], 'journal');
  requireFact(j.version === 1 && uuid.test(j.id) && phases.includes(j.phase) && digest.test(j.releaseFingerprint), 'journal header');
  requireFact(j.recovery === undefined || (j.recovery === 'source' && !targetAuthoritative(j)), 'recovery direction');
  for (const snapshot of [j.source, j.target]) {
    fields(snapshot, selectionFields, 'snapshot fields');
    requireFact(snapshot.mode === 'docker', 'snapshot mode');
    validateInstallation(snapshot, record.root);
  }
  requireFact(equal(without(j.source, runtimeFields), without(j.target, runtimeFields)), 'retained identity');
  requireFact(equal(without(record, ['migration']), targetAuthoritative(j) ? j.target : j.source), 'canonical authority');
  validateEngineBinding(j.sourceBinding, j.source);
  validateEngineBinding(j.targetBinding, j.target);
  requireFact(!j.source.engineBinding || equal(j.source.engineBinding, j.sourceBinding), 'retained source binding');
  requireFact((j.target.migrationImageFingerprint===undefined && j.staging?.custody===undefined)
    || j.target.migrationImageFingerprint===j.releaseFingerprint,'retained image fingerprint');
  requireFact(equal(j.target.engineBinding, j.targetBinding), 'retained target binding');
  const reuse = j.sourceBinding.engine === j.targetBinding.engine;
  if (reuse) requireFact(equal(j.sourceBinding, j.targetBinding) && equal(j.source.containerBinding, j.target.containerBinding)
    && orchestratorName(j.source) !== orchestratorName(j.target) && j.source.project === j.target.project, 'same-store transition');
  for (const services of [j.desired, j.actual]) {
    requireFact(Array.isArray(services) && new Set(services).size === services.length && services.every(s => j.source.services.includes(s)), 'service intent');
  }
  fields(j.staging, ['path', 'source', 'target', 'custody', 'sourceContainers'], 'staging');
  requireFact(j.staging.custody === undefined && j.staging.sourceContainers === undefined || typeof j.staging.custody === 'string' && digest.test(j.staging.custody) && typeof j.staging.sourceContainers === 'string' && digest.test(j.staging.sourceContainers), 'source custody witness');
  requireFact(j.staging.path === join(record.root, '.migration-' + j.id), 'staging path');
  for (const side of ['source', 'target']) {
    const g = j.staging[side];
    generation(g, record.instanceId);
    requireFact(g.project === j[side].project && equal(g.binding, j[side + 'Binding']), 'generation binding');
  }
  const previous = j.source.protectedGenerations ?? [];
  requireFact(!previous.some(g => sameGeneration(g, j.staging.source) || sameGeneration(g, j.staging.target)), 'protected generation collision');
  requireFact(equal(j.protectedGenerations, reuse ? previous : [...previous, j.staging.source]), 'retained generation catalog');
  return record;
}

export function advanceMigration(record, nextPhase, patch = {}) {
  validateMigrationRecord(record);
  const j = record.migration;
  const recover = nextPhase === j.phase && equal(patch, { recovery: 'source' }) && !targetAuthoritative(j);
  if (!recover) {
    requireFact(!j.recovery && phases.includes(nextPhase) && phases.indexOf(nextPhase) === phases.indexOf(j.phase) + 1, 'phase transition');
    requireFact(Object.keys(patch).length === 0, 'immutable journal fields');
  }
  const migration = { ...j, ...patch, phase: nextPhase };
  return validateMigrationRecord({ ...(targetAuthoritative(migration) ? j.target : j.source), migration });
}

export function writeMigrationSelection(root, record, effects = {}) {
  validateInstallation(record, root);
  replaceDurableSelection(root, record, effects.migrationIO);
}

export class UncertainMigrationAuthority extends Error {}

export function readMigrationSelection(root, effects) {
  try {
    return validateInstallation(readDurableSelection(root, effects.migrationIO), root);
  } catch (cause) {
    throw new UncertainMigrationAuthority('Cannot establish durable migration authority. Check the private selection and retry configure.', { cause });
  }
}

/** A rename can take effect even if the caller sees an error. Accept only the exact old or new selection. */
export function persistMigration(before, after, effects) {
  if (!equal(readMigrationSelection(before.root, effects), before)) {
    throw new UncertainMigrationAuthority('Installation selection changed during migration. Resolve authority before activation.');
  }
  try {
    writeMigrationSelection(before.root, after, effects);
  } catch (error) {
    const durable = readMigrationSelection(before.root, effects);
    if (equal(durable, after)) return after;
    if (equal(durable, before)) throw error;
    throw new UncertainMigrationAuthority('Unexpected durable selection. Resolve migration authority before activation.', { cause: error });
  }
  return after;
}
