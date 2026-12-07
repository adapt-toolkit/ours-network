import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validatePodmanCandidateReceipt, verifyCandidateManifest } from './qualify-podman-candidates.mjs';

const commit = 'a'.repeat(40);
const hash = 'b'.repeat(64);
const config = 'sha256:' + 'c'.repeat(64);
const receipt = { sha256: hash, digest: 'sha256:' + 'd'.repeat(64), config, commit };

test('Podman candidate receipt is bound to the scanned archive and release', () => {
  assert.doesNotThrow(() => validatePodmanCandidateReceipt(receipt, commit, hash, config));
  assert.throws(() => validatePodmanCandidateReceipt(receipt, commit, 'e'.repeat(64), config), /archive/);
  assert.throws(() => validatePodmanCandidateReceipt(receipt, 'f'.repeat(40), hash, config), /revision/);
  assert.throws(() => validatePodmanCandidateReceipt(receipt, commit, hash, 'sha256:' + 'e'.repeat(64)), /config/);
  assert.throws(() => validatePodmanCandidateReceipt(receipt, commit, hash, undefined), /config/);
});


test('manifest bytes and selected platform config must equal the scanned receipt', () => {
  const child = JSON.stringify({config: {digest: config}});
  const childDigest = 'sha256:' + createHash('sha256').update(child).digest('hex');
  const raw = JSON.stringify({manifests: [{digest: childDigest, platform: {os: 'linux', architecture: 'amd64'}}]});
  const bound = {...receipt, digest: 'sha256:' + createHash('sha256').update(raw).digest('hex')};
  assert.doesNotThrow(() => verifyCandidateManifest(bound, raw, () => child, 'linux/amd64'));
  assert.throws(() => verifyCandidateManifest(receipt, raw, () => child, 'linux/amd64'), /digest/);
  assert.throws(() => verifyCandidateManifest(bound, raw, () => '{}', 'linux/amd64'), /digest/);
  assert.throws(() => verifyCandidateManifest({...bound, config: 'sha256:' + 'e'.repeat(64)}, raw, () => child, 'linux/amd64'), /config/);
});
