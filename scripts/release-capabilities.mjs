// Capabilities the installer relies on, per selected component. Semver cannot say
// whether an archive contains a feature; a component's own build-info.json can.
// The release gate reads it from the exact registry archive whose integrity the
// manifest pins, so an installer can never ship selecting a component release
// that predates behaviour the installer invokes.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const REQUIRED_CAPABILITIES = {
  '@ours.network/fleet': [
    'cowork.http-management-v1',          // gateway HTTP management (client acquisition gate)
    'workspace.enroll.preserve-profile-v1', // workspace setup
    'workspace.enroll.optional-profile-v1', // fresh workspace setup with an optional Human profile
    'managed-cli.codex-reasoning-effort-v1', // #235: reject affected Fleet archives even when setup-v1 exists
    'principal-identities-v1',            // default principal; an archive still on the Human-root model is refused
    'account-base-path-v1',               // v3 setup grants for the isolated /nightly account deployment; earlier Fleet refuses them
  ],
  '@ours.network/messenger-server': [
    'principal-identities-v1',            // Messenger identity on the default principal, no Human root
  ],
};

export function requiredArchiveCapabilities(name, version) {
  const required = REQUIRED_CAPABILITIES[name] ?? [];
  return name === '@ours.network/fleet' && version.includes('-nightly.')
    ? [...required, 'assistant-migration-v1']
    : required;
}

// Components that declare capabilities through their own CLI rather than dist/build-info.json.
// The gate runs that command from the extracted archive with only PATH in its environment.
export const CAPABILITY_COMMANDS = {
  '@ours.network/messenger-server': ['dist/cli.js', 'capabilities'],
};

// Behaviour the installer asks for only when the installed component declares it,
// and skips otherwise (lib/orchestrate.mjs checks the same token at run time). A
// selected release without it is releasable but ships without that behaviour, so
// the gate says so on every run. `--require-all-capabilities` turns the notice
// into a refusal: use it for the release that is meant to deliver the behaviour.
export const DEGRADING_CAPABILITIES = {
  '@ours.network/fleet': [
    'managed-cli.setup-v1',               // `ours-fleet managed-cli setup` after Fleet configuration
  ],
};

/** Capability tokens declared by a packed npm archive; [] when it declares none. */
export function archiveCapabilities(archive, name) {
  const command = CAPABILITY_COMMANDS[name];
  if (command) return commandCapabilities(archive, command);
  let text;
  try {
    text = execFileSync('tar', ['-xzOf', archive, 'package/dist/build-info.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 });
  } catch { return []; }
  try {
    const capabilities = JSON.parse(text).capabilities;
    return Array.isArray(capabilities) ? capabilities.filter(item => typeof item === 'string') : [];
  } catch { return []; }
}

function commandCapabilities(archive, [script, ...args]) {
  const dir = mkdtempSync(join(tmpdir(), 'ours-release-capabilities-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', dir], { stdio: 'ignore' });
    const stdout = execFileSync(process.execPath, [join(dir, 'package', script), ...args], { cwd: dir, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, maxBuffer: 1024 * 1024 });
    const value = JSON.parse(stdout);
    const capabilities = value?.result?.capabilities ?? value?.capabilities;
    return Array.isArray(capabilities) ? capabilities.filter(item => typeof item === 'string') : [];
  } catch { return []; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

export function assertArchiveCapabilities(name, version, archive, { strict = false, required = requiredArchiveCapabilities(name, version), degrading = DEGRADING_CAPABILITIES[name] ?? [], notice = console.warn } = {}) {
  if (!required.length && !degrading.length) return;
  const declared = archiveCapabilities(archive, name);
  const lacks = tokens => tokens.filter(token => !declared.includes(token));
  const missing = lacks(strict ? [...required, ...degrading] : required);
  const select = `select a published ${name} release that contains it (node scripts/select-release-package.mjs ${name} <version>)`;
  if (missing.length)
    throw new Error(`Release graph refused: ${name}@${version} does not declare ${missing.join(', ')}, which this installer invokes; ${select}`);
  const skipped = lacks(degrading);
  if (skipped.length)
    notice(`NOTICE: ${name}@${version} does not declare ${skipped.join(', ')}. An installer released with this selection skips that step; `
      + `to deliver it, ${select} and verify with --require-all-capabilities`);
}
