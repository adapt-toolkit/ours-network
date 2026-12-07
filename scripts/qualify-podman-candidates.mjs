/** Verify the same scanned OCI candidates in a bound rootless Podman store. */
import { execFileSync } from 'node:child_process';
import { candidateManifest } from './oci-candidate.mjs';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPlan, checkLabels } from './release-images.mjs';
import { bindPodman, runContainer } from '../packages/installer/lib/container-engine.mjs';
import { realEffects } from '../packages/installer/lib/effects.mjs';
import { qualifyPodman } from '../packages/installer/lib/podman-preflight.mjs';
import { IMAGE_ROLES, IMAGE_TARGETS, verifyImagePair } from '../packages/installer/lib/image-acquisition.mjs';
import { qualifyDockerRuntime } from '../packages/installer/lib/docker-runtime-repair.mjs';

const sha = /^[a-f0-9]{64}$/;
const digest = /^sha256:[a-f0-9]{64}$/;

export function validatePodmanCandidateReceipt(receipt, commit, archiveHash, imageId) {
  if (!receipt || !/^[a-f0-9]{40}$/.test(commit) || receipt.commit !== commit) throw Error('Podman candidate revision differs from scan receipt');
  if (!sha.test(receipt.sha256) || receipt.sha256 !== archiveHash || !digest.test(receipt.digest)) throw Error('Podman candidate archive differs from scan receipt');
  if (!digest.test(receipt.config) || imageId !== receipt.config) throw Error('Podman candidate config differs from scan receipt');
}

export function verifyCandidateManifest(receipt, raw, readChild, platform) {
  const digestOf = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  if (digestOf(raw) !== receipt.digest) throw Error('Podman candidate manifest digest differs from scan receipt');
  const selected = candidateManifest(JSON.parse(raw), platform);
  let config = selected.config;
  if (selected.child) {
    const child = readChild(selected.child);
    if (digestOf(child) !== selected.child) throw Error('Podman candidate child digest differs from index');
    config = JSON.parse(child).config?.digest;
  }
  if (config !== receipt.config) throw Error('Podman candidate platform config differs from scan receipt');
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function main([planPath, ociDir, evidenceDir]) {
  if (!planPath || !ociDir || !evidenceDir) throw Error('Usage: qualify-podman-candidates.mjs plan oci-dir evidence-dir');
  const plan = readPlan(planPath), effects = realEffects();
  const binding = { mode: 'docker', containerEngine: 'podman' };
  await bindPodman(effects, binding);
  await qualifyPodman(effects, binding);
  const work = mkdtempSync(join(tmpdir(), 'ours-podman-candidates-'));
  try {
    for (const role of IMAGE_ROLES) {
      const root = join(work, role);
      mkdirSync(root, { mode: 0o700 });
      const record = { ...binding, project: `ours-ci-${role}`, root, sourcesPath: join(root, 'sources.json'), uid: 1000, gid: 1000 };
      writeFileSync(record.sourcesPath, plan.policies[role], { mode: 0o600 });
      const receipts = new Map();
      const inspect = async ref => JSON.parse((await runContainer(effects, record, ['image', 'inspect', ref])).stdout)[0];
      for (const target of IMAGE_TARGETS) {
        const name = `${target}-${role}`, archive = resolve(ociDir, name + '.tar');
        const receipt = JSON.parse(readFileSync(resolve(evidenceDir, name, 'oci.json'), 'utf8'));
        validatePodmanCandidateReceipt(receipt, plan.commit, await hashFile(archive), receipt?.config);
        verifyCandidateManifest(receipt,
          execFileSync('skopeo', ['inspect', '--raw', `oci-archive:${archive}`]),
          child => execFileSync('tar', ['-xOf', archive, 'blobs/sha256/' + child.slice(7)]), plan.platform);
        const converted = join(root, target + '.tar'), ref = `localhost/${record.project}:${target}`;
        // A single runnable platform is transported from the retained archive.
        // It is never rebuilt or pulled by a mutable tag. Verify the config ID
        // again after import and after the runtime qualification below.
        await effects.run('skopeo', ['copy', '--override-os', 'linux', '--override-arch', 'amd64', `oci-archive:${archive}`, `docker-archive:${converted}:${ref}`], { stream: true, timeout: 600000 });
        await runContainer(effects, record, ['load', '--input', converted], { stream: true, timeout: 600000 });
        const image = await inspect(ref);
        validatePodmanCandidateReceipt(receipt, plan.commit, await hashFile(archive), image?.Id);
        checkLabels(image?.Config?.Labels, plan, role, name);
        receipts.set(ref, receipt);
        rmSync(converted);
      }
      await verifyImagePair(effects, record, [...receipts.keys()]);
      await qualifyDockerRuntime(record, effects);
      for (const [ref, receipt] of receipts) {
        if ((await inspect(ref))?.Id !== receipt.config) throw Error('Qualified Podman runtime no longer equals the scanned candidate');
      }
      console.log(`Podman qualification passed for ${role}, exact scanned image configs retained.`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
