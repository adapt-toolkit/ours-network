/** Published server images: descriptor validation, generation selection and digest-bound pulls. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteConfig } from './config.mjs';
import { runContainer } from './container-engine.mjs';

export const IMAGE_REPOSITORIES = Object.freeze({ runtime: 'ghcr.io/adapt-toolkit/ours-runtime', maintenance: 'ghcr.io/adapt-toolkit/ours-maintenance' });
// Retained Docker Hub generations remain valid for repair and rollback.
const LEGACY_REPOSITORIES = { runtime: 'docker.io/adaptframework/ours-runtime', maintenance: 'docker.io/adaptframework/ours-maintenance' };
export const IMAGE_TARGETS = Object.freeze(Object.keys(IMAGE_REPOSITORIES));
export const IMAGE_ROLES = Object.freeze(['server', 'daemon']);
export const IMAGE_PLATFORM = 'linux/amd64';
/** Generated at release packing; development checkouts have none and build locally. */
export const PACKAGED_IMAGES = fileURLToPath(new URL('../assets/images.json', import.meta.url));
export const IMAGES_FILE = 'images.json';
/** npm packages ship only the `files` whitelist: a published installer has no test/ directory. */
export const PUBLISHED_INSTALLER = !existsSync(fileURLToPath(new URL('../test/', import.meta.url)));
const DIGEST = /^sha256:[0-9a-f]{64}$/, HASH = /^[0-9a-f]{64}$/;

export const policyHash = bytes => createHash('sha256').update(bytes).digest('hex');
/** The exact bytes the installer retains as sources.json for a resolved selection. */
export const policyBytes = policy => Buffer.from(`${JSON.stringify(policy, null, 2)}\n`);

const object = value => value && typeof value === 'object' && !Array.isArray(value);
function exactKeys(value, keys, what) {
  if (!object(value) || Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error(`Invalid image descriptor: ${what}`);
}
function validateTarget(target, value) {
  exactKeys(value, ['repository', 'index', 'manifest', 'config'], target);
  if (![IMAGE_REPOSITORIES[target], LEGACY_REPOSITORIES[target]].includes(value.repository) || ![value.index, value.manifest, value.config].every(digest => DIGEST.test(digest))) {
    throw new Error(`Invalid image descriptor: ${target}`);
  }
}
function validateBinding(value, what) {
  if (!['stable', 'nightly'].includes(value.channel) || typeof value.installerVersion !== 'string' || !value.installerVersion
    || !/^[0-9a-f]{40}$/.test(value.commit) || value.platform !== IMAGE_PLATFORM) throw new Error(`Invalid image descriptor: ${what}`);
}

/** The packaged descriptor: both roles, fixed repositories, bound to the packaged release. */
export function validateImagesManifest(value, release) {
  exactKeys(value, ['schema', 'channel', 'installerVersion', 'commit', 'platform', 'variants'], 'manifest');
  if (value.schema !== 1) throw new Error('Invalid image descriptor: manifest');
  validateBinding(value, 'manifest');
  if (release && (value.channel !== release.channel || value.installerVersion !== release.installerVersion)) {
    throw new Error('Image descriptor does not belong to the packaged release');
  }
  exactKeys(value.variants, IMAGE_ROLES, 'variants');
  for (const role of IMAGE_ROLES) {
    const variant = value.variants[role];
    exactKeys(variant, ['policySha256', ...IMAGE_TARGETS], role);
    if (!HASH.test(variant.policySha256)) throw new Error(`Invalid image descriptor: ${role}`);
    for (const target of IMAGE_TARGETS) validateTarget(target, variant[target]);
  }
  return value;
}

export function readPackagedImages(release, path = PACKAGED_IMAGES) {
  if (!existsSync(path)) return null;
  return validateImagesManifest(JSON.parse(readFileSync(path, 'utf8')), release);
}

/** One retained generation: what a role's selection was installed from. */
export function generationEntry(manifest, role) {
  const { channel, installerVersion, commit, platform } = manifest;
  return { role, channel, installerVersion, commit, platform, ...Object.fromEntries(IMAGE_TARGETS.map(target => [target, manifest.variants[role][target]])) };
}
function validateEntry(entry) {
  exactKeys(entry, ['role', 'channel', 'installerVersion', 'commit', 'platform', ...IMAGE_TARGETS], 'generation');
  if (!IMAGE_ROLES.includes(entry.role)) throw new Error('Invalid image descriptor: generation');
  validateBinding(entry, 'generation');
  for (const target of IMAGE_TARGETS) validateTarget(target, entry[target]);
}

/** An update candidate is staged in <root>/.build-*; its generations belong to the installation. */
export const imagesRoot = root => basename(root).startsWith('.build-') ? dirname(root) : root;

export function readGenerations(root) {
  const path = join(imagesRoot(root), IMAGES_FILE);
  if (!existsSync(path)) return {};
  const store = JSON.parse(readFileSync(path, 'utf8'));
  exactKeys(store, ['schema', 'generations'], 'retained generations');
  if (store.schema !== 1 || !object(store.generations)) throw new Error('Invalid image descriptor: retained generations');
  for (const [hash, entry] of Object.entries(store.generations)) {
    if (!HASH.test(hash)) throw new Error('Invalid image descriptor: retained generations');
    validateEntry(entry);
  }
  return store.generations;
}
function writeGenerations(root, generations) {
  atomicWriteConfig(join(imagesRoot(root), IMAGES_FILE), JSON.stringify({ schema: 1, generations }, null, 2) + '\n');
}
/** Added before its sources.json is retained, so every retained selection keeps its generation. */
export function rememberGeneration(root, hash, entry) {
  validateEntry(entry);
  const generations = readGenerations(root);
  if (generations[hash] && !isDeepStrictEqual(generations[hash], entry)) throw new Error('A different image generation is already retained for this selection');
  if (!generations[hash]) writeGenerations(root, { ...generations, [hash]: entry });
}
/** After sources.json is replaced: keep the active and previous selections only. */
export function pruneGenerations(root, keep) {
  const generations = readGenerations(root);
  const kept = Object.fromEntries(Object.entries(generations).filter(([hash]) => keep.includes(hash)));
  if (Object.keys(kept).length !== Object.keys(generations).length) writeGenerations(root, kept);
}

/**
 * Decide where a selection's images come from, keyed only by the retained policy hash:
 * its own retained generation, else the packaged release, else an explicit local build.
 * A released selection whose published descriptor is missing or mismatched is an error.
 */
export function selectServerImages({ root, sourcesPath, role, packaged, releasedHash, published = PUBLISHED_INSTALLER, buildLocally = false }) {
  if (!IMAGE_ROLES.includes(role)) throw new Error(`Unsupported image role: ${role}`);
  if (buildLocally) return { kind: 'build', reason: 'local build requested with OURS_BUILD_LOCALLY=1' };
  const hash = policyHash(readFileSync(sourcesPath));
  const retained = readGenerations(root)[hash];
  if (retained) {
    if (retained.role !== role) throw new Error('Retained image generation belongs to a different installation role');
    return { kind: 'pull', hash, entry: retained };
  }
  if (packaged?.variants[role].policySha256 === hash) return { kind: 'pull', hash, entry: generationEntry(packaged, role), remember: true };
  if ((packaged || published) && releasedHash === hash) throw new Error(packaged ? 'The published image descriptor does not match this release selection; reinstall the installer package'
    : 'This installer package lacks its published image descriptor; reinstall the installer package');
  throw new Error('No verified prebuilt images match this selection. Select a published release or explicitly request a source build with OURS_BUILD_LOCALLY=1.');
}

const pairScript = `
const fs = require('node:fs'), crypto = require('node:crypto');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const records = Object.fromEntries(['package.json', 'package-lock.json', 'dependency-tree.json', 'build-context.json', 'sources.json'].map(name => [name, hash('/opt/ours/' + name)]));
const vendor = '/opt/ours/docker/vendor';
for (const name of fs.readdirSync(vendor).sort()) records['vendor/' + name] = hash(vendor + '/' + name);
console.log(JSON.stringify(records));
`;
/** Runtime and maintenance must carry one npm tree, one policy and one vendor set. */
export async function verifyImagePair(effects, record, refs) {
  const reports = [];
  for (const ref of refs) {
    const result = await runContainer(effects, record, ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges:true', '--user', `${record.uid ?? 1000}:${record.gid ?? 1000}`, '--entrypoint', 'node', ref, '-e', pairScript], { timeout: 60000 });
    reports.push(JSON.parse(result.stdout));
  }
  if (!isDeepStrictEqual(reports[0], reports[1])) throw new Error('Published runtime and maintenance images do not share one build');
}

/** Display aliases are local conveniences; acquisition and verification always use digests. */
export function readableImageTag(entry, target) {
  validateEntry(entry);
  if (!IMAGE_TARGETS.includes(target) || !/^\d+\.\d+\.\d+(?:-nightly\.\d+)?$/.test(entry.installerVersion))
    throw new Error('Invalid image display version or target');
  return `ours-${target}:${entry.installerVersion}-${entry.role}`;
}

/** The private runtime and canonical journal independently commit the exact ordered image roles. */
export function migrationReleaseFingerprint(record, policy, images) {
  const roles = ['runtime', 'maintenance', ...(images.gateway ? ['gateway'] : [])];
  const evidence = roles.map(role => [role, images[role].id, images[role].pin]);
  return policyHash(JSON.stringify([record.sourcePolicyHash ?? null, policy, ...evidence]));
}

export function migrationPublishedGeneration(record, policy) {
  return existsSync(join(record.workDir, '.local-image-build')) ? undefined : readGenerations(record.root)[policy];
}

// The engine's execution ID can identify an OCI index or a platform manifest.
// Retain the exact descriptor bytes so ordinary startup can authenticate that
// selector against the canonical config ID, even without contacting a registry.
export function verifiedImageDescriptor(bytes, digest) {
  if (typeof bytes !== 'string' || bytes.length > 1024 * 1024 || 'sha256:'+policyHash(bytes) !== digest)
    throw new Error('Image descriptor digest differs');
  try { return JSON.parse(bytes); }
  catch { throw new Error('Malformed image descriptor'); }
}

export function amd64ImageManifest(index) {
  const matches = index?.schemaVersion === 2 && Array.isArray(index.manifests) ?
    index.manifests.filter(m => m.platform?.os === 'linux' && m.platform.architecture === 'amd64') : [];
  if (matches.length !== 1 || typeof matches[0].digest !== 'string' || !DIGEST.test(matches[0].digest))
    throw new Error('Ambiguous linux/amd64 image manifest');
  return matches[0].digest;
}

export function configFromImageProof(executionId, proof) {
  exactKeys(proof,['index','manifest'],'migration image proof');
  const manifestId = proof.index === null ? executionId : amd64ImageManifest(verifiedImageDescriptor(proof.index,executionId));
  const manifest = verifiedImageDescriptor(proof.manifest,manifestId);
  if (manifest?.schemaVersion !== 2 || !Array.isArray(manifest.layers) || typeof manifest.config?.digest !== 'string' || !DIGEST.test(manifest.config.digest))
    throw new Error('Invalid platform image manifest');
  return {config:manifest.config.digest, manifest:manifestId};
}

function readPrivateMigrationJson(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) || realpathSync(path) !== path)
    throw new Error('Unsafe retained migration image file');
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('Unreadable retained migration image evidence'); }
}

export function retainedMigrationImages(record) {
  const required=record.migrationImageFingerprint!==undefined;
  if (!record.engineBinding || !record.workDir) {
    if(required)throw new Error('Missing retained migration image binding');
    return null;
  }
  const value = readPrivateMigrationJson(join(record.workDir, 'migration-images.json'));
  if (value === undefined) {
    if (required) throw new Error('Missing retained migration image evidence');
    return null;
  }
  const config=id=>typeof id==='string' && DIGEST.test(id);
  const gatewayValid=value.gateway===null ? value.gatewayReference===null : config(value.gateway) &&
    typeof value.gatewayReference==='string' && /^(?:docker\.io\/)?(?:library\/)?nginx(?::[a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/.test(value.gatewayReference);
  const hasProofs = value.version === 2;
  const fields = ['gateway','gatewayReference','instanceId','maintenance','policy','project','releaseFingerprint','runtime','storeId','version'];
  if (hasProofs) fields.push('proofs');
  if (Object.keys(value).sort().join(',')!==fields.sort().join(',')
    || !required || record.migrationImageFingerprint!==value.releaseFingerprint
    || (!hasProofs && value.version!==1) || value.instanceId!==record.instanceId || value.storeId!==record.engineBinding.storeId
    || value.project!==record.project || !config(value.runtime) || !config(value.maintenance) || !gatewayValid
    || typeof value.releaseFingerprint!=='string' || !HASH.test(value.releaseFingerprint) || value.policy!==policyHash(readFileSync(record.sourcesPath)))
    throw new Error('Retained migration image binding differs');
  const published = migrationPublishedGeneration(record, value.policy);
  const images = {};
  const roles = [...IMAGE_TARGETS, ...(value.gateway ? ['gateway'] : [])];
  if (hasProofs && (!object(value.proofs) || !Object.keys(value.proofs).length ||
      !Object.keys(value.proofs).every(role => roles.includes(role)))) throw new Error('Invalid migration image proofs');
  const configId = role => Object.hasOwn(value.proofs ?? {},role) ?
    configFromImageProof(value[role],value.proofs[role]).config : value[role];
  for (const role of IMAGE_TARGETS) {
    const descriptor = published?.[role];
    images[role] = {id:configId(role), pin:descriptor ? descriptor.repository+'@'+descriptor.index : null};
  }
  if (value.gateway !== null) images.gateway = {id:configId('gateway'), pin:value.gatewayReference};
  if (migrationReleaseFingerprint(record, value.policy, images) !== record.migrationImageFingerprint)
    throw new Error('Retained image configuration IDs differ from the canonical release fingerprint');
  return value;
}

/** Compose consumes the generated gateway overlay separately from the runtime/maintenance environment. */
export function migrationGatewayOverlay(record) {
  const gateway = record.gateway && retainedMigrationImages(record)?.gateway;
  if (!gateway) return null;
  const path = join(record.workDir, 'compose.migration.json');
  if (!isDeepStrictEqual(readPrivateMigrationJson(path), {services:{gateway:{image:gateway}}}))
    throw new Error('Gateway image overlay differs from retained migration evidence');
  return path;
}

export function installedImage(record, target) {
  if (IMAGE_TARGETS.includes(target)) {
    const pins=retainedMigrationImages(record);
    if (pins) return pins[target];
  }
  if (!IMAGE_TARGETS.includes(target) || !record.root || !record.sourcesPath || !existsSync(record.sourcesPath))
    return `${record.project}:${target}`;
  // During interrupted activation the candidate runtime may already have moved.
  const runtime = record.workDir && !existsSync(record.workDir) && basename(record.root).startsWith('.build-')
    ? join(dirname(record.root), 'runtime') : record.workDir;
  if (runtime && existsSync(join(runtime, '.local-image-build'))) return `${record.project}:${target}`;
  const entry = readGenerations(record.root)[policyHash(readFileSync(record.sourcesPath))];
  return entry ? readableImageTag(entry, target) : `${record.project}:${target}`;
}

/** Retire only old aliases pointing to the verified replacement, without force. */
export async function retireProjectImageTags(effects, record) {
  for (const target of IMAGE_TARGETS) {
    const old = `${record.project}:${target}`, current = installedImage(record, target);
    // A raw config ID is a selector, not another tag. The project tag may be
    // the only reference keeping an idle maintenance image in the engine.
    if (old === current || DIGEST.test(current)) continue;
    const inspect = async ref => {
      const result = await runContainer(effects, record, ['image', 'inspect', ref], {allowCodes:[1]});
      return result.code === 0 ? JSON.parse(result.stdout)[0] : null;
    };
    const before = await inspect(old);
    if (!before) continue;
    const after = await inspect(current);
    if (!after || after.Id !== before.Id) continue;
    // Docker will refuse removing the last name of an in-use image; never force.
    await runContainer(effects, record, ['image', 'rm', old], {allowCodes:[1]});
  }
}

/** Pull each image by its published index digest and name it for this installation project. */
export async function pullServerImages(effects, record, entry, { project = record.project } = {}) {
  const displayTags = Object.fromEntries(IMAGE_TARGETS.map(target => [target, readableImageTag(entry, target)]));
  for (const target of IMAGE_TARGETS) {
    const published = entry[target], ref = `${published.repository}@${published.index}`;
    effects.out?.(`Downloading the published ${target} image (${published.repository.replace(/^docker\.io\//, '')})…`);
    try { await runContainer(effects, record, ['pull', '--platform', entry.platform, ref], { stream: true, timeout: 1800000 }); }
    catch (error) {
      throw new Error(`Could not download the published ${target} image ${ref}. Check the network connection; verify the selected registry is reachable and the image is public, then retry. To build from source instead, rerun with OURS_BUILD_LOCALLY=1.`, { cause: error });
    }
    const [value] = JSON.parse((await runContainer(effects, record, ['image', 'inspect', ref])).stdout);
    // Engines name a pulled image by its config, platform manifest or index digest.
    const repository = published.repository.replace(/^docker\.io\//, '');
    if (![published.config, published.manifest, published.index].includes(value?.Id)
      || !(value.RepoDigests ?? []).some(digest => digest.replace(/^docker\.io\//, '') === `${repository}@${published.index}`)
      || value.Config?.Labels?.['network.ours.build-context'] !== '1') throw new Error(`The downloaded ${target} image does not match its published digest`);
    await runContainer(effects, record, ['tag', ref, `${project}:${target}`]);
  }
  await verifyImagePair(effects, record, IMAGE_TARGETS.map(target => `${project}:${target}`));
  // Publish readable aliases only after both exact images pass the pair check.
  // These shared display aliases are not installation-owned cleanup targets.
  for (const target of IMAGE_TARGETS)
    await runContainer(effects, record, ['tag', `${entry[target].repository}@${entry[target].index}`, displayTags[target]]);
}
