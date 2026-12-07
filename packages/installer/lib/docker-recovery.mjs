import { resetEligibility } from './daemon-reset-recovery.mjs';
import { telegramEnabled } from './optional-components.mjs';
import { ownsProjectResource, projectLabels } from './project-names.mjs';
import { readFileSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteConfig } from './config.mjs';
import { engineName, runContainer } from './container-engine.mjs';
import { isPluginOnly } from './product.mjs';

const assets = new URL('../assets/', import.meta.url);
const files = ['scripts/runtime/recover.mjs', 'scripts/runtime/dependency-ready.mjs', 'scripts/runtime/healthcheck.mjs',
  ...['entrypoint.sh', 'start-telegram.sh', 'start-cowork.sh', 'start-messenger.sh'].map(f => `scripts/runtime/${f}`)];
const owned = (path, directory = false) => {
  const s = lstatSync(path);
  if (!(directory ? s.isDirectory() : s.isFile())
    || realpathSync(path) !== path) throw new Error('Unsafe retained recovery delivery');
};
/** Refresh installer-owned runtime scripts without changing source selection or state. */
export function refreshDockerRecovery(record) {
  for (const dir of [record.root, record.workDir, join(record.workDir, 'scripts'), join(record.workDir, 'scripts/runtime')]) owned(dir, true);
  const marker = join(record.workDir, '.recovery-rebuild');
  let changed = false;
  const replace = (name, bytes) => {
    const path = join(record.workDir, name);
    if (existsSync(path)) { owned(path); if (readFileSync(path).equals(bytes)) return; }
    // Persist before edits, so interruption cannot reuse an image lacking recovery.
    atomicWriteConfig(marker, 'required\n'); changed = true;
    atomicWriteConfig(path, bytes.toString());
  };
  // Plugin-only daemons also serve the client prefix from the image.
  const selected = isPluginOnly(record) ? [...files, 'scripts/runtime/daemon-client-prefix.mjs'] : files;
  for (const name of selected) replace(name, readFileSync(new URL(name, assets)));
  const dockerfile = join(record.workDir, 'Dockerfile'); owned(dockerfile);
  const text = readFileSync(dockerfile, 'utf8');
  const line = 'COPY --chmod=644 scripts/runtime/recover.mjs scripts/runtime/dependency-ready.mjs /opt/ours/docker/';
  if (!text.includes('scripts/runtime/recover.mjs')) replace('Dockerfile', Buffer.from(text.replace('FROM node:24 AS maintenance', `${line}\nFROM node:24 AS maintenance`)));
  const prefixLine = 'COPY --chmod=644 scripts/runtime/daemon-client-prefix.mjs /opt/ours/docker/daemon-client-prefix.mjs';
  if (isPluginOnly(record) && !readFileSync(dockerfile, 'utf8').includes(prefixLine)) replace('Dockerfile', Buffer.from(readFileSync(dockerfile, 'utf8').replace('FROM node:24 AS maintenance', `${prefixLine}\nFROM node:24 AS maintenance`)));
  return changed || existsSync(marker);
}

/** An overlay also applies to retained Compose files, with one-shot jobs untouched. */
export function recoveryCompose(record) {
  const labels = record.projectNaming === 1 ? projectLabels(record) : undefined;
  const {blocked} = resetEligibility(record);
  return { services: { ...Object.fromEntries(record.services.map(name => [name, { restart: blocked[name] && record.containerOrchestrator !== 'quadlet' ? 'no' : 'unless-stopped', ...(labels ? { labels } : {}) }])), ...(!isPluginOnly(record) && !telegramEnabled(record) ? { telegram: { profiles: ['optional-telegram'] } } : {}) },
    ...(labels ? { volumes: { 'server-storage': { labels }, 'owner-locks': { labels } }, networks: { ours: { labels } } } : {}) };
}

/** Change only exact project-owned long-running containers; never start/recreate. */
export async function reconcileDockerRecovery(record, effects) {
  if (engineName(record) !== 'docker') return;
  const query = await runContainer(effects, record, ['ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${record.project}`]);
  const ids = query.stdout.split(/\s+/).filter(Boolean);
  if (!ids.length) return;
  const inspected = JSON.parse((await runContainer(effects, record, ['inspect', ...ids])).stdout);
  const updates = {'no':[], 'unless-stopped':[]};
  const {blocked} = resetEligibility(record);
  for (const c of inspected) {
    const labels = c.Config?.Labels;
    if (labels?.['com.docker.compose.project'] !== record.project) throw new Error('Recovery container project ownership differs');
    if (!record.services.includes(labels['com.docker.compose.service']) || labels['com.docker.compose.oneoff']?.toLowerCase() !== 'false') continue;
    if (record.engineBinding && record.projectNaming === 1 && (!ownsProjectResource(c,record) || c.Name?.replace(/^\//,'') !== record.project+'-'+labels['com.docker.compose.service']+'-1'))
      throw new Error('Recovery container ownership differs');
    if (!ids.includes(c.Id)) throw new Error('Recovery container identity differs');
    const policy = blocked[labels['com.docker.compose.service']] ? 'no' : 'unless-stopped';
    if (c.HostConfig?.RestartPolicy?.Name !== policy) updates[policy].push(c.Id);
  }
  for (const [policy,selected] of Object.entries(updates))
    if (selected.length) await runContainer(effects, record, ['update', '--restart', policy, ...selected]);
}
