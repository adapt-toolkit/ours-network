#!/usr/bin/env node
// Select one published component release in the channel manifest:
//
//   node scripts/select-release-package.mjs @ours.network/fleet 1.2.0-nightly.45
//   node scripts/select-release-package.mjs --channel nightly @ours.network/sdk 7.0.0-nightly.1
//
// The integrity is read from the registry for that exact published version and
// checked against the archive the registry serves; nothing is computed from a
// local build and nothing is written when either lookup fails. The embedded
// source policy is regenerated from the manifest, and installer prose naming the
// previous version is updated. Run `node scripts/verify-release.mjs --installed`
// afterwards: it downloads the whole set and checks the actual dependency graph
// and the capabilities this installer invokes.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fleetPluginNames } from '../packages/installer/assets/scripts/maintenance/release-graph.mjs';
import { validateRelease } from './release-manifest.mjs';
import { assertArchiveCapabilities } from './release-capabilities.mjs';

const usage = 'Usage: select-release-package.mjs [--channel stable|nightly] <package> <exact-version>';
const args = process.argv.slice(2);
// The prerelease branch keeps the committed stable installer version (nightly versions are computed at
// publication), so a nightly selection there names its channel explicitly.
const explicit = args[0] === '--channel' ? args.splice(0, 2)[1] : undefined;
if (explicit !== undefined && !['stable', 'nightly'].includes(explicit)) throw new Error(usage);
const [name, version] = args;
if (!name || !version || args.length !== 2) throw new Error(usage);
const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('packages/installer/package.json', root)));
const implied = pkg.version.includes('-nightly.') ? 'nightly' : 'stable';
const channel = explicit ?? implied;
const manifestUrl = new URL(`releases/${channel}.json`, root);
const raw = JSON.parse(readFileSync(manifestUrl));
// A manifest of another channel than the checked-out installer keeps the installer version it records.
const installerVersion = channel === implied ? pkg.version : raw.installerVersion;
const manifest = validateRelease(raw, installerVersion);
if (!Object.hasOwn(manifest.packages, name)) throw new Error(`${name} is not a component of the ${channel} release`);

const dir = mkdtempSync(join(tmpdir(), 'ours-release-select-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OURS_') && !key.toLowerCase().startsWith('npm_config_')));
Object.assign(env, { HOME: dir, NPM_CONFIG_USERCONFIG: join(dir, '.npmrc'), NPM_CONFIG_CACHE: join(dir, 'cache') });
const npm = args => execFileSync('npm', [...args, '--registry=https://registry.npmjs.org'], { cwd: dir, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
function verifyPackage(name) {
  const published = JSON.parse(npm(['view', `${name}@${version}`, 'dist.integrity', '--json']) || 'null');
  if (typeof published !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(published))
    throw new Error(`${name}@${version} is not published with a SHA-512 integrity; publish it first`);
  const [packed] = JSON.parse(npm(['pack', `${name}@${version}`, '--ignore-scripts', '--json']));
  if (packed.name !== name || packed.version !== version) throw new Error(`Registry package identity mismatch: ${name}`);
  const actual = `sha512-${createHash('sha512').update(readFileSync(join(dir, packed.filename))).digest('base64')}`;
  if (actual !== published) throw new Error(`Registry archive for ${name}@${version} does not match its published integrity`);
  // A newly selected release must carry everything this installer offers: selecting is how a step gets delivered.
  assertArchiveCapabilities(name, version, join(dir, packed.filename), { strict: true });

  return { version, integrity: published };
}

try {
  const previous = manifest.packages[name].version;
  const next = structuredClone(manifest);
  const names = name === '@ours.network/fleet' ? [name, ...fleetPluginNames(manifest)] : [name];
  for (const component of names) next.packages[component] = verifyPackage(component);
  if (next.hostCli && Object.hasOwn(next.hostCli, name)) next.hostCli[name] = next.packages[name];
  validateRelease(next, installerVersion);
  writeFileSync(manifestUrl, `${JSON.stringify(next, null, 2)}\n`);
  // The embedded policy follows the checked-out installer's channel; the publication build regenerates it.
  if (channel === implied) {
    const policy = { release: next, packages: Object.fromEntries(Object.entries(next.packages).map(([key, value]) => [key, { type: 'npm', version: value.version }])) };
    writeFileSync(new URL('packages/installer/assets/sources.json', root), `${JSON.stringify(policy, null, 2)}\n`);
  }
  const readmeUrl = new URL('packages/installer/README.md', root);
  const label = name.split('/')[1];
  const readme = readFileSync(readmeUrl, 'utf8');
  const title = label[0].toUpperCase() + label.slice(1);
  const updated = readme.replaceAll(`${title} \`${previous}\``, `${title} \`${version}\``);
  if (updated !== readme) writeFileSync(readmeUrl, updated);
  console.log(`Selected ${name}@${version} (${next.packages[name].integrity}) in releases/${channel}.json and the embedded source policy; was ${previous}.`);
  console.log('Next: node scripts/verify-release.mjs --installed && npm run test:release && npm test');
} finally { rmSync(dir, { recursive: true, force: true }); }
