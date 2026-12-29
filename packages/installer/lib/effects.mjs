import { DAEMON_STARTUP_ENGINE_SECONDS, DAEMON_STARTUP_COMMAND_MS } from '../assets/scripts/runtime/recover.mjs';
import { recoverPrincipal, verifyRecoveryBindings, verifiedBindingsStillMatch, readResetRecovery, requireResetComplete, resetEligibility, resetResume, saveResetRecovery } from './daemon-reset-recovery.mjs';
import { fenceMigrationSource, verifyMigrationTarget, activateMigrationTarget, recoverMigrationSource, retireMigrationStaging, transferMigrationState, migrationStoragePaths, verifyMigrationMountIsolation, verifyStagedMigrationConfig, qualifyMigrationTarget, prepareMigration, prepareMigrationImages, reserveMigrationGeneration, transferMigrationImage, inspectMigration, planMigrationGeneration, measureMigrationSpace, readMigrationIntent, recordComposeIntent, serviceIntent, preserveObservedComposeIntent } from './migration-runtime.mjs';
import { readQuadletIntent, syncQuadletConfiguration, quadletResumeSelection, qualifyQuadletGenerator, installQuadletDeployment, quadletLifecycle, requireQuadletCleanExit, removeQuadletServices, ownedQuadletContainer } from './quadlet-lifecycle.mjs';
import { validateOptionalComponents, telegramEnabled, DEFAULT_OPTIONAL_COMPONENTS } from './optional-components.mjs';
import { selectProjectName } from './project-names.mjs';
import { effectiveServerPorts, selectServerPorts } from './server-ports.mjs';
import { qualifyPodman } from './podman-preflight.mjs';
import { engineName, orchestratorName, bindPodman, inspectEngineBinding, runContainer, runBoundContainer, nativeBuildCommands } from './container-engine.mjs';
// ours-install v3 — the real side effects.
//
// Every mutation the installer can perform lives here and nowhere else, behind
// the same contract lib/orchestrate.mjs is tested against. Keeping them in one
// small file is the point: it is the only place to audit for "does this touch
// the machine", and it is what makes the fake used in the tests a faithful
// stand-in rather than an approximation.
//
// NOTE: nothing here runs systemctl. systemd is reached ONLY through
// `ours daemon install-service`, which owns the marker check, the baked
// state-directory guard and the enable/reload. The installer never touches a
// unit file or the service manager directly.

import { publishClientCli } from './client-cli.mjs';
import { ensureCodexProgram } from './codex-program.mjs';
import { commandFailure } from './diagnostics.mjs';
import { createReporter, activity } from './reporter.mjs';
import { liveTerminal } from './ui.mjs';
import { ASSISTANT_MIGRATION_CAPABILITY } from './fleet-assistant-update.mjs';
import { canonicalFleetWorkerPath, linuxFleetWorkerProcesses } from './fleet-legacy-workers.mjs';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo, platform as osPlatform, release as osRelease, arch as osArch } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { connect as netConnect } from 'node:net';
import { clientPackageNames, clientSourceNames, maintenanceServices, installationPaths, validateInstallation, consumerServiceState, unitNameForStateDir, launchdLabelForStateDir, messengerServicePlan, selectSourcePackages, resolveSourcePolicy, SERVER_SERVICES } from './plan.mjs';
import { validateHostProfile, validateGatewayClientProfile } from './target.mjs';
import { GATEWAY_IMAGE, serverBase, validateGatewayDiscovery, gatewayCompose, gatewayNginx, gatewayAddress, gatewayReadinessScript, describeGatewayReadiness } from './gateway.mjs';
import { newPrincipalName } from './principal-name.mjs';
import { createServerOnboarding, validateIdentityName, retainedCredentialRefused } from './server-onboarding.mjs';
import { atomicWriteConfig, snapshotConfig, restoreConfig } from './config.mjs';
import { select as selectOnTty, multiselect as multiselectOnTty, askLine as askLineOnTty } from './prompt.mjs';
import { classifyHarnessProbe } from './logic.mjs';
import { qualifyDockerRuntime, refreshDockerPolicyCopy } from './docker-runtime-repair.mjs';
import { refreshDockerRecovery, recoveryCompose, reconcileDockerRecovery } from './docker-recovery.mjs';
import { reportBootReadiness } from './boot-readiness.mjs';
import { classifyStateDir } from './detect.mjs';
import { isPluginOnly, serverRole, pluginOnlyCompose, PLUGIN_ONLY_COMPOSE } from './product.mjs';
import { OWNERS_FILE, OWNED_IMAGES_FILE, addOwner, ownedImagesRecord, changedImages } from './ownership.mjs';
import { IMAGE_TARGETS } from './removal-plan.mjs';
import { copyDockerAssets, writeMaintenancePackage } from './docker-context.mjs';
import { readPackagedImages, selectServerImages, pullServerImages, installedImage, retainedMigrationImages, migrationGatewayOverlay, retireProjectImageTags, rememberGeneration, pruneGenerations, policyBytes, policyHash } from './image-acquisition.mjs';
import { BASE_RECORDS, CONTEXT, readBuildRecords, equalBuildRecords, initializeBuildMarker } from '../assets/scripts/maintenance/build-context.mjs';
import { selectedDependencyOverrides, hostCliPolicy, releaseBinding, verifyReleaseGraph, verifyRuntimeRelease } from '../assets/scripts/maintenance/release-graph.mjs';

// Node stops a command after 1 MiB of output. Engine, npm and build output can be larger on a busy computer.
const COMMAND_OUTPUT_LIMIT = 64 * 1024 * 1024;

/** GET http://127.0.0.1:<port>/state-dir — the unauthenticated identity probe. */
/** Whether anything accepts TCP connections on a loopback port: 'refused', 'open', or 'unknown' (timeout or other error). */
function portState(port, { timeoutMs = 1500 } = {}) {
  return new Promise(done => {
    const socket = netConnect({ host: '127.0.0.1', port });
    const finish = state => { socket.destroy(); done(state); };
    socket.setTimeout(timeoutMs, () => finish('unknown'));
    socket.once('connect', () => finish('open'));
    socket.once('error', error => finish(error?.code === 'ECONNREFUSED' ? 'refused' : 'unknown'));
  });
}

async function probePort(port, { timeoutMs = 1500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/state-dir`, { signal: controller.signal });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const body = await res.json();
    if (typeof body?.stateDir !== 'string') return { ok: false, reason: 'no stateDir in reply' };
    return {
      ok: true,
      stateDir: body.stateDir,
      version: typeof body.version === 'string' ? body.version : null,
      compat: Number.isInteger(body.compat) ? body.compat : null,
    };
  } catch (error) {
    return { ok: false, reason: error?.name === 'AbortError' ? 'timed out' : String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is this port bound? Probed in a throwaway child so a bind attempt cannot leave
 * a listener behind in this process — the same technique the existing installer
 * uses (install.mjs portTakenSync).
 */
function portTakenSync(port) {
  const src = `const net=require('net');const s=net.createServer();s.once('error',e=>{process.exit(e.code==='EADDRINUSE'?3:0)});s.listen(${port},'127.0.0.1',()=>{s.close(()=>process.exit(0))});`;
  return spawnSync(process.execPath, ['-e', src], { stdio: 'ignore' }).status === 3;
}

function readJsonFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readTextFile(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function assertPrivateRegularFile(path, label) {
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error(`Cannot read ${label} ${JSON.stringify(path)}.`); }
  if (!stat.isFile()) throw new Error(`Invalid external host profile: ${label} ${JSON.stringify(path)} must be a regular file.`);
}

function readHostProfileFile(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { throw new Error(`Cannot read host profile ${JSON.stringify(path)}.`); }
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`Invalid external host profile: config ${JSON.stringify(path)} is not valid JSON.`); }
  const profile = validateHostProfile(value);
  if (profile === null) return null;
  assertPrivateRegularFile(path, 'config');
  return profile;
}

async function verifyHostProfile(configPath, { timeoutMs = 5000 } = {}) {
  const profile = typeof configPath === 'string' ? readHostProfileFile(configPath) : validateHostProfile(configPath);
  if (profile === null) throw new Error(`Config ${JSON.stringify(configPath)} is not a host profile.`);
  const request = async (path, token = null) => {
    const response = await fetch(`${profile.endpoint}${path}`, {
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: token === null ? {} : { 'x-ours-api-token': token },
    });
    if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}`);
    try { return await response.json(); } catch { throw new Error(`${path} returned invalid JSON`); }
  };
  const selection = await request('/selection');
  const selectionKeys = selection && typeof selection === 'object' && !Array.isArray(selection) ? Object.keys(selection) : [];
  if (selectionKeys.length !== 3
    || selectionKeys.some((key) => !['schema', 'instanceId', 'capabilities'].includes(key))
    || selection.schema !== 1
    || selection.instanceId !== profile.expectedInstanceId
    || !Array.isArray(selection.capabilities)
    || selection.capabilities.some((capability) => typeof capability !== 'string')
    || !selection.capabilities.includes('external-sessions-v1')) {
    throw new Error('Daemon selection metadata is absent, incompatible or mismatched.');
  }
  // Clients of this release use named identities in principals (SDK 7); an older
  // daemon would accept the connection and then fail on the identity API.
  if (!selection.capabilities.includes('principal-identities-v1')) {
    throw new Error('The selected daemon predates principal identities; update the server before connecting this client.');
  }
  assertPrivateRegularFile(profile.credentialPath, 'credential');
  const token = readFileSync(profile.credentialPath, 'utf8').trim();
  if (!token) throw new Error('Invalid external host profile: credential file is empty.');
  const version = await request('/version', token);
  return { profile, version };
}

function installedVersionOf(pkg, npmBin = 'npm') {
  try {
    const out = execFileSync(npmBin, ['ls', '-g', '--depth', '0', '--json', pkg], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(out)?.dependencies?.[pkg]?.version ?? null;
  } catch {
    // Unreadable is NOT "new enough": the cowork gate fails closed on null.
    return null;
  }
}

function packageDependenciesOf(pkgSpec, npmBin = 'npm') {
  const probe = capture(npmBin, ['view', pkgSpec, 'dependencies', '--json'], { timeout: 15_000 });
  if (!probe.ok) return null;
  try {
    const parsed = JSON.parse(probe.stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolvePackageVersion(pkg, channel, npmBin = 'npm') {
  const tag = channel === 'nightly' ? 'nightly' : 'latest';
  const probe = capture(npmBin, ['view', `${pkg}@${tag}`, 'version', '--json'], { timeout: 15_000 });
  if (!probe.ok) return '';
  try {
    const parsed = JSON.parse(probe.stdout);
    return typeof parsed === 'string' ? parsed : '';
  } catch {
    return /^\S+$/.test(probe.stdout.trim()) ? probe.stdout.trim() : '';
  }
}

function codexMarketplace() {
  const probe = capture('codex', ['plugin', 'marketplace', 'list', '--json'], { timeout: 6_000 });
  if (!probe.ok) return null;
  try {
    return JSON.parse(probe.stdout)?.marketplaces?.find((m) => m?.name === 'ours-codex-marketplace') ?? null;
  } catch { return null; }
}

function hasClaudePlugin() {
  const probe = capture('claude', ['plugin', 'list', '--json'], { timeout: 6_000 });
  if (!probe.ok) return false;
  try { return JSON.parse(probe.stdout)?.some((p) => p?.id === 'ours@ours.network') ?? false; }
  catch { return false; }
}

/**
 * A read-only command probe that NEVER throws and NEVER inherits stdio.
 *
 * Separate from `run` on purpose. `run` is for mutations and throws on a
 * non-zero exit, because a failed mutation is news. Detection is the opposite:
 * a non-zero exit IS the answer, and a hung wrapper must be killed rather than
 * waited on. Mixing the two would mean either detection crashes a run or a
 * failed install passes silently.
 */
function capture(cmd, args, { timeout, env = process.env } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], env });
  const timedOut = !!(r.error && (r.error.code === 'ETIMEDOUT' || r.signal === 'SIGTERM'));
  return {
    ok: !r.error && r.status === 0,
    code: r.status ?? -1,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    timedOut,
  };
}

// The two harnesses that are DRIVEN CLIs. The `name` is the one lib/extras.mjs
// plans against; the `command` is what actually lives on PATH.
export const DRIVEN_HARNESSES = [
  { name: 'claude-code', command: 'claude', label: 'Claude Code' },
  { name: 'codex', command: 'codex', label: 'Codex' },
];

/**
 * Alias-safety, unchanged from v2: three read-only observations, then the pure
 * classifier decides. The harness is NEVER called in a way that can hang —
 * `--version` is spawned directly (no shell, so a real PATH binary) under a hard
 * timeout, and the shell `type` lookup is timeout-guarded too.
 */
function detectDrivenHarness({ name, command, label }, env) {
  const onPath = capture('bash', ['-c', `command -v ${command}`], { env }).ok;
  const probe = capture(command, ['--version'], { timeout: 6000, env });
  const versionOk = probe.ok && /\d+\.\d+/.test(probe.stdout);
  const shell = env.SHELL || '/bin/bash';
  const typeProbe = capture(shell, ['-ic', `type -t ${command} 2>/dev/null`], { timeout: 4000, env });
  const verdict = classifyHarnessProbe({
    onPath, versionOk, timedOut: probe.timedOut, shellType: (typeProbe.stdout || '').trim(),
  });
  return { name, command, label, ...verdict };
}

/**
 * Hermes is detected DIFFERENTLY, and it is not an inconsistency. Its ours
 * plugin never calls a `hermes` binary — `ours-hermes-install` writes
 * ~/.hermes/config.yaml and the skills — so "can we drive it?" is the wrong
 * question. Per the plugin's own prerequisites, presence IS the config
 * directory. The CLI probe still runs, purely to enrich detection.
 */
function detectHermesHarness(env, home) {
  const dir = env.HERMES_DIR || join(home, '.hermes');
  const dirPresent = existsSync(dir);
  const cli = detectDrivenHarness({ name: 'hermes', command: 'hermes', label: 'Hermes' }, env);
  return {
    name: 'hermes',
    command: 'hermes',
    label: 'Hermes',
    status: dirPresent || cli.status === 'ok' ? 'ok' : 'absent',
    detail: dirPresent ? `config dir ${dir} present` : cli.detail,
  };
}

/**
 * Best-effort clipboard copy (pbcopy / wl-copy / xclip / clip.exe). The hard
 * timeout is load-bearing: xclip holds the selection and would otherwise keep
 * the installer alive after its own summary.
 */
function copyToClipboard(text) {
  const tools = [['pbcopy', []], ['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['clip.exe', []]];
  for (const [bin, args] of tools) {
    try {
      const r = spawnSync(bin, args, { input: text, timeout: 2000 });
      if (!r.error && (r.status === 0 || r.status == null)) return true;
    } catch { /* try the next one */ }
  }
  return false;
}

/**
 * Every DAEMON state directory on this machine.
 *
 * ONE DEFINITION OF WHAT A DAEMON IS, and this function is why that matters.
 *
 * It used to count any `~/.ours*` directory containing a config.json. Two of those
 * are not daemons on a perfectly normal machine: `~/.ours-telegram/config.json` is
 * the Telegram connector's and `~/.ours-cowork/config.json` is cowork's. So the
 * uninstaller reported "@ours.network/cli kept — still used by the daemon at
 * ~/.ours-telegram", and two things followed silently:
 *
 *   · planGlobalPackages kept cli, mcp and the plugin packages FOREVER on any
 *     machine with the connector installed, naming a connector's config directory
 *     as a daemon;
 *   · worse, planPluginRemoval's `lastDaemon` went false, so the whole harness
 *     plugin phase was skipped — with a reason that was not true. A plain
 *     interactive `ours-uninstall` on a machine with the connector removed no
 *     plugins at all.
 *
 * The selection screen had already closed exactly this: config.json is the one
 * piece of evidence that is AMBIGUOUS, so it cannot be the test. That predicate
 * lives in lib/detect.mjs and this now calls it rather than keeping a second,
 * naive copy that drifted. A daemon is identified by an artefact only a daemon
 * writes, or by a config whose SHAPE is a daemon's.
 *
 * Still deliberately conservative about WHERE it looks: only `~/.ours` and its
 * `~/.ours*` siblings. A state directory somewhere else is not found, and an
 * unreadable home means "there might be others", not "there are none" — because
 * the caller uses this to decide whether a GLOBAL package is still needed, and
 * being wrong the optimistic way uninstalls the CLI out from under a running
 * daemon.
 */
function knownStateDirsIn(home) {
  const found = [];
  const io = { exists: existsSync, readJson: readJsonFile };
  const consider = (dir) => { if (classifyStateDir(dir, io).isDaemon) found.push(dir); };
  consider(join(home, '.ours'));
  try {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('.ours') || entry.name === '.ours') continue;
      consider(join(home, entry.name));
    }
  } catch { /* an unreadable home is not evidence that there are no others */ }
  return found;
}

/**
 * Build the real effects. `write` and `ttyFd` come from the caller's UI layer so
 * the orchestrator never reaches for a terminal itself.
 */
export function realEffects({ write, ttyFd, env = process.env, home = homedir(), out, version = null, reporter } = {}) {
  const npmBin = env.OURS_NPM?.trim() || 'npm';
  // One live line on a colour terminal; outcome lines only when redirected or NO_COLOR.
  reporter ??= out ? createReporter({ write: (text) => { for (const line of text.replace(/\n$/, '').split('\n')) out(line); } }) : createReporter({ live: liveTerminal(env) });
  const terminal = (fn) => reporter.suspend(fn);
  let installationLockFd = null;
  const effects = {
    async withInstallationLock(root, operation) {
      const { tryLock } = await import('../assets/scripts/maintenance/state-native.mjs');
      if (installationLockFd !== null) throw new Error('Another installer operation is already active');
      ensurePrivateDirectory(root);
      const path = join(root, '.operation.lock');
      const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new Error('Unsafe installation lock');
        if (!tryLock(fd)) throw new Error('Another installer operation is already active');
        const current = lstatSync(path);
        if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Installation lock changed during acquisition');
        installationLockFd = fd;
        return await operation();
      } finally {
        installationLockFd = null;
        // Keep the inode. Closing the last inherited descriptor releases flock.
        closeSync(fd);
      }
    },
    /**
     * Removal holds the installation lock of every root it removes for the
     * whole run, so no installer operation can start inside a root being deleted.
     */
    async holdInstallationLocks(roots) {
      const { tryLock } = await import('../assets/scripts/maintenance/state-native.mjs');
      const held = [];
      try {
        for (const root of roots) {
          if (!existsSync(root)) continue;
          privateDirectory(root);
          const path = join(root, '.operation.lock');
          const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
          held.push(fd);
          const stat = fstatSync(fd);
          if (!stat.isFile()) throw new Error(`Unsafe installation lock in ${root}`);
          if (!tryLock(fd)) throw new Error(`Another installer operation is active in ${root}; try again when it has finished`);
        }
      } catch (error) {
        for (const fd of held) closeSync(fd);
        throw error;
      }
      return () => { for (const fd of held) { try { closeSync(fd); } catch { /* released */ } } };
    },
    /** lstat as a plain record; null when absent. Never follows a link. */
    stat: (path) => {
      try {
        const st = lstatSync(path, { bigint: true });
        return { type: st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', uid: Number(st.uid), mode: Number(st.mode & 0o7777n), nlink: Number(st.nlink), size: Number(st.size), id: `${st.dev}:${st.ino}` };
      } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
    },
    realpath: (path) => { try { return realpathSync(path); } catch { return null; } },
    list: (path) => { try { return readdirSync(path); } catch { return null; } },
    uid: process.getuid?.() ?? -1,
    fleetWorkerProcesses: () => linuxFleetWorkerProcesses(process.getuid?.()),
    canonicalFleetWorkerPath,
    home,
    env,
    version,
    interactive: ttyFd != null,
    // Preflight reads the machine rather than asking the orchestrator to.
    platform: { platform: osPlatform(), release: osRelease(), arch: osArch() },
    nodeVersion: process.versions.node,
    exists: (path) => existsSync(path),
    knownStateDirs: () => knownStateDirsIn(home),
    // The only irreversible effect in this package, and the reason it takes no
    // pattern and no parent: the caller passes ONE resolved directory that the
    // pure planner already gated four ways, and this deletes exactly that.
    removeDir: (path) => { rmSync(resolve(path), { recursive: true, force: true }); },
    removeFile: (path) => { rmSync(resolve(path), { force: true }); },
    removeEmptyDir: (path) => { rmdirSync(resolve(path)); },
    renamePath: (from, to) => { renameSync(resolve(from), resolve(to)); },
    // Keep an update record or start gate, including new parent directories,
    // across a reboot. After a removal this synchronizes the parent directory.
    syncFleetUpdatePath: (path, homeDir) => {
      if (!path.startsWith(homeDir + '/') || !homeDir.startsWith('/')) throw new Error('Invalid Fleet update path');
      for (let current = path; ; current = dirname(current)) {
        if (existsSync(current)) {
          const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW);
          try { fsyncSync(fd); } finally { closeSync(fd); }
        }
        if (current === homeDir) break;
      }
    },
    sleep: (ms) => new Promise(done => setTimeout(done, ms)),
    copyDir: (source, destination) => {
      mkdirSync(dirname(resolve(destination)), { recursive: true, mode: 0o700 });
      cpSync(resolve(source), resolve(destination), {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
    },
    // Rewrites a config file we do NOT own, so it keeps the file's own mode
    // rather than imposing 0600: tightening the permissions of somebody else's
    // ~/.codex/config.toml is a side effect nobody asked this to have.
    //
    // DO NOT "IMPROVE" THIS TO 0600. It looks like a security improvement, which
    // is exactly why someone will try — but this file is the operator's, not
    // ours, and the only thing we were invited to do to it is remove our own
    // block. Changing its mode on the way past is an uninvited change to a file
    // we happened to be holding, and a tool that does that once is a tool you
    // cannot let near your configs.
    writeText: (path, text) => {
      const mode = (() => { try { return statSync(path).mode & 0o777; } catch { return 0o644; } })();
      const temp = `${path}.tmp-${process.pid}`;
      writeFileSync(temp, text, { encoding: 'utf8', mode });
      renameSync(temp, path);
    },
    username: () => { try { return userInfo().username || 'me'; } catch { return 'me'; } },
    detectHarnesses: () => [
      ...DRIVEN_HARNESSES.map((h) => detectDrivenHarness(h, env)),
      detectHermesHarness(env, home),
    ],
    clipboard: (text) => copyToClipboard(text),
    brokerUrl: env.OURS_BROKER_URL ?? 'wss://broker1.ours.network',
    now: () => Date.now(),
    probe: (port) => probePort(port),
    portState: (port) => portState(port),
    isTaken: (port) => portTakenSync(port),
    readJson: readJsonFile,
    readProfile: readHostProfileFile,
    verifyHostProfile: (path) => verifyHostProfile(path),
    readText: readTextFile,
    writeJson: (path, text) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      atomicWriteConfig(path, text);
    },
    // The two halves of a config rollback (lib/journal.mjs). Deliberately the
    // SAME pair the nightly installer uses, from lib/config.mjs, rather than a
    // second implementation: `snapshot` records bytes and mode, and `restore`
    // either writes those bytes back at their original mode or DELETES a file
    // that did not exist before this run. Both are ordinary reads and writes of a
    // file this installer was already writing — no new class of side effect
    // enters the package here.
    snapshot: (path) => snapshotConfig(path),
    restore: (path, snapshot) => restoreConfig(path, snapshot),
    // `extraEnv` is the daemon pair (see daemonEnv). It is applied to THIS
    // invocation only and never to the installer's own process: a state
    // directory selected by one run must not leak into anything the operator
    // starts afterwards.
    run: async (cmd, args, { env: extraEnv = null, stream = false, cwd, sensitive = false, allowCodes = [], timeout, input, stdinFd, stdoutFd } = {}) => {
      // Always built from this layer's OWN env rather than left to spawnSync's
      // implicit inheritance, so what a child receives is a property of the
      // effects object a caller constructed and not of whatever ambient shell
      // the installer happened to start in.
      const childEnv = { ...env, ...(extraEnv ?? {}) };
      delete childEnv.OURS_INSTALLER_LOCK_FD;
      if (installationLockFd !== null) childEnv.OURS_INSTALLER_LOCK_FD = '3';
      const executable = cmd === 'npm' ? npmBin : cmd;
      // A streamed child writes to this terminal itself: take the live line down first.
      const r = (stream ? reporter.suspendSync : (fn) => fn())(() => spawnSync(executable, args, {
        cwd,
        timeout,
        encoding: 'utf8',
        maxBuffer: COMMAND_OUTPUT_LIMIT,
        input,
        stdio: [...(stream ? [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'] : [stdinFd ?? (input === undefined ? 'ignore' : 'pipe'), stdoutFd ?? 'pipe', 'pipe']), ...(installationLockFd === null ? [] : [installationLockFd])],
        env: childEnv,
      }));
      if (r.error) {
        const error = commandFailure(executable, args, r, { sensitive, cwd, env: childEnv });
        error.code = r.error.code;
        throw error;
      }
      if (r.status !== 0 && !allowCodes.includes(r.status)) {
        throw commandFailure(executable, args, r, { sensitive, cwd, env: childEnv });
      }
      return { ok: true, code: r.status, stdout: r.stdout ?? '' };
    },
    // Commands with their own prompts, including Fleet's no-settings wizard,
    // must keep the user's terminal; piping their stdio would hang them waiting
    // on input nobody can type. Prepared Fleet settings use `run` above instead.
    // It is otherwise the same contract as `run` — including the environment,
    // so an interactive command reaches the same daemon a piped one would.
    runInteractive: async (cmd, args, { env: extraEnv = null } = {}) => {
      const childEnv = { ...env, ...(extraEnv ?? {}) };
      delete childEnv.OURS_INSTALLER_LOCK_FD;
      if (installationLockFd !== null) childEnv.OURS_INSTALLER_LOCK_FD = '3';
      const r = reporter.suspendSync(() => spawnSync(cmd, args, { stdio: ['inherit', 'inherit', 'inherit', ...(installationLockFd === null ? [] : [installationLockFd])], env: childEnv }));
      if (r.error || r.status !== 0) throw commandFailure(cmd, args, r, { env: childEnv });
      return { ok: true, code: r.status };
    },
    installedVersion: (pkg) => installedVersionOf(pkg, npmBin),
    packageDependencies: (spec) => packageDependenciesOf(spec, npmBin),
    resolvePackageVersion: (pkg, channel) => resolvePackageVersion(pkg, channel, npmBin),
    codexMarketplace,
    hasClaudePlugin,
    out: out ?? reporter.out,
    activity: reporter.activity,
    closeReporter: reporter.close,
    // A question takes the terminal's focus: no live line competes with it.
    // Never called when assumeYes: the orchestrator takes the default itself.
    select: async (question, choices, def) => terminal(() => selectOnTty(write, ttyFd, question, choices, def)),
    multiselect: async (question, choices, defaults = []) => terminal(() => multiselectOnTty(write, ttyFd, question, choices, defaults)),
    ask: async (question, def = false) => terminal(() => selectOnTty(write, ttyFd, question, [{ value: true, label: 'Yes' }, { value: false, label: 'No' }], def)),
    askLine: async (prompt, def = '') => (ttyFd == null ? def : terminal(() => askLineOnTty(write, ttyFd, `  ${prompt}  `, def))),
  };
  return Object.assign(effects, networkEffects(effects));
}

export const __testables = { probePort, portState, portTakenSync, readJsonFile, readTextFile, readHostProfileFile, verifyHostProfile, installedVersionOf, packageDependenciesOf, resolvePackageVersion, codexMarketplace, hasClaudePlugin, knownStateDirsIn };

// -----------------------------------------------------------------------------
// THE PAIR
// -----------------------------------------------------------------------------

/**
 * The environment that names ONE daemon, for a single child invocation.
 *
 * A state directory and its endpoint always travel
 * together; "endpoint selected, state directory defaulted" must be unreachable.
 * Every consumer downstream — ours-mcp's proxy, ours-fleet's per-role resolver,
 * ours-hermes-install — reads these three names and falls back to `~/.ours` for
 * whichever one is missing. So a HALF pair does not fail: it silently attaches
 * to the default daemon while the operator was told a different one was chosen.
 *
 * That is why this is a function and not three assignments at the call sites.
 * There is exactly one place a daemon environment can be built, it takes both
 * halves as arguments, and it refuses rather than emit a partial one.
 *
 * The three names, not two, are deliberate: OURS_CONFIG alone would leave the
 * port to whatever config.json happens to say, which is exactly the stale-file
 * divergence lib/target.mjs's second lookup exists to survive.
 */
export const DAEMON_ENV_KEYS = ['OURS_CONFIG', 'OURS_STATE_DIR', 'OURS_PORT'];

export function daemonEnv(stateDir, port) {
  const dir = typeof stateDir === 'string' ? stateDir.trim() : '';
  if (!dir) throw new Error('daemonEnv requires a state directory: refusing to build half of the daemon pair');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('daemonEnv requires a port between 1 and 65535: refusing to build half of the daemon pair');
  }
  const resolved = resolve(dir);
  return {
    OURS_CONFIG: join(resolved, 'config.json'),
    OURS_STATE_DIR: resolved,
    OURS_PORT: String(port),
  };
}

/** Is this environment a whole pair (or nothing at all)? Never one half. */
export function isWholeDaemonEnv(env) {
  if (env == null) return true;
  const present = DAEMON_ENV_KEYS.filter((k) => typeof env[k] === 'string' && env[k] !== '');
  if (present.length === 0) return true;
  if (present.length !== DAEMON_ENV_KEYS.length) return false;
  return env.OURS_CONFIG === join(resolve(env.OURS_STATE_DIR), 'config.json');
}

/** The state directory a default run targets, for callers that need it early. */
export const defaultStateDir = (home = homedir()) => join(home, '.ours');

export const INSTALLER_ASSETS = fileURLToPath(new URL('../assets/', import.meta.url));
const PACKAGED_SOURCE_POLICY = join(INSTALLER_ASSETS, 'sources.json');

function privateDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new Error(`Unsafe private installation directory: ${path}`);
}

function ensurePrivateDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  privateDirectory(path);
}

function writePrivateNew(path, body) {
  writeFileSync(path, body, { mode: 0o600, flag: 'wx' });
  assertPrivateRegularFile(path, 'installation file');
}

/**
 * Inline node script run in the selected storage runner: `node -e SCRIPT STATE_ROOT SERVICE...`.
 * It reads only the owner metadata needed to corroborate a room or route. A service whose
 * metadata the runner cannot read is reported as 'unreadable'; permission bits are never compared.
 */
export const RETAINED_CONSUMER_INVENTORY = `
      const fs=require('node:fs'),path=require('node:path');
      const [root,...services]=process.argv.slice(1);
      function inventory(service) {
        const cowork=service==='cowork';
        const dir=path.join(root,service,...(cowork?['rooms']:[]));
        if(!fs.existsSync(dir) || fs.realpathSync(dir)!==dir) return null;
        if(service==='messenger') {
          for(const filename of ['push.json','notification-outbox.json']) {
            const file=path.join(dir,filename),stat=fs.lstatSync(file,{throwIfNoEntry:false});
            if(!stat) continue;
            if(!stat.isFile()) return null;
            const data=JSON.parse(fs.readFileSync(file,'utf8'));
            if(filename==='push.json') {
              // Legacy PushStore assigns unscoped subscriptions to the active CID.
              if(Array.isArray(data?.subscriptions)) {
                if(data.subscriptions.length) return 'subscriptions';
              } else if(![2,3].includes(data?.version) || !data.identities || typeof data.identities!=='object' || Array.isArray(data.identities)) return 'malformed';
            } else {
              if(!Array.isArray(data?.entries)) return 'malformed';
              if(data.entries.length) return 'outbox';
            }
          }
          return 'compatible';
        }
        const rows=[];
        for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
          if(entry.isSymbolicLink() || cowork && !entry.isDirectory()) return null;
          if(!entry.isDirectory()) continue;
          const file=path.join(dir,entry.name,cowork?'room.json':'connection.json');
          const stat=fs.lstatSync(file,{throwIfNoEntry:false});
          if(!cowork && !stat) continue;
          if(!stat?.isFile()) return null;
          const data=JSON.parse(fs.readFileSync(file,'utf8'));
          if(cowork ? data?.room_id!==entry.name || !data.identity_agent_id || !data.identity_cid
                    : data?.name!==entry.name || data.v!==1 || !data.identityId) return 'malformed';
          rows.push(cowork?{name:entry.name,agentId:data.identity_agent_id,cid:data.identity_cid}:{name:entry.name,agentId:data.identityId});
        }
        return rows;
      }
      const entries=services.map(service=>{
        try { return [service,inventory(service)]; }
        catch(error) {
          if(error instanceof SyntaxError) return [service,'malformed'];
          if(['EACCES','EPERM','ENOENT','ENOTDIR','ELOOP'].includes(error.code)) return [service,'unreadable'];
          throw error;
        }
      });
      process.stdout.write(JSON.stringify(Object.fromEntries(entries)));`;

/** Runtime IO remains in the installer effects seam. No host runtime on clients. */
export function networkEffects(effects) {
  const { env, home } = effects;
  const buildRuntime = record => {
    if (!record.buildTransition) return record;
    if (existsSync(record.workDir)) {
      const {candidate,phase}=record.buildTransition;
      const previous=join(candidate.root,'previous-runtime');
      if(record.migrationImageFingerprint && phase==='state-updated' && existsSync(previous) && !existsSync(candidate.workDir)) {
        // Publication moved both directories before the durable phase update. Verify
        // the pinned former runtime, then use the already-published fresh candidate.
        retainedMigrationImages({...record,workDir:previous,sourcesPath:join(previous,'sources.json')});
        return {...record,migrationImageFingerprint:undefined};
      }
      return record;
    }
    const workDir = join(record.buildTransition.candidate.root, 'previous-runtime');
    privateDirectory(workDir);
    return { ...record, workDir };
  };
  const baseEnv = (record) => {
    const ports=effectiveServerPorts(record);
    return {
      OURS_DAEMON_ID: record.instanceId,
      OURS_IMAGE: installedImage(record, 'runtime'),
      OURS_MAINTENANCE_IMAGE: installedImage(record, 'maintenance'),
      OURS_UID: String(record.uid ?? 1000), OURS_GID: String(record.gid ?? 1000),
      OURS_HOST_PORT: String(ports.port),
      OURS_COWORK_PORT: String(ports.coworkPort),
      OURS_MESSENGER_PORT: String(ports.messengerPort),
      OURS_MESSENGER_IDENTITY: record.messengerIdentity ?? '',
      OURS_PRINCIPAL_NAME: newPrincipalName(record),
    };
  };
  const composeArgs = (record, args) => {
    const gatewayOverlay = migrationGatewayOverlay(record);
    return [
      'compose', '--project-directory', record.workDir, '--file', join(record.workDir, 'docker-compose.yaml'),
      ...(record.gateway ? ['--file', join(record.workDir, 'docker-compose.gateway.yaml')] : []),
      ...(engineName(record) === 'podman' ? ['--file', join(record.workDir, 'compose.podman.json')] : []),
      ...(existsSync(join(record.workDir, 'compose.recovery.json')) ? ['--file', join(record.workDir, 'compose.recovery.json')] : []),
      ...(isPluginOnly(record) ? ['--file', join(record.workDir, PLUGIN_ONLY_COMPOSE)] : []),
      ...(gatewayOverlay ? ['--file', gatewayOverlay] : []),
      '--project-name', record.project, ...args,
    ];
  };
  const container = (record, args, options = {}) => runContainer(effects, record, args, options);
  const compose = async (record, args, options = {}) => {
    const selected = { ...options, env: { ...baseEnv(record), ...options.env } };
    if (orchestratorName(record) === 'quadlet' && args[0] === 'exec') {
      if (args[1] !== '-T' || !record.services.includes(args[2])) throw new Error('Unsupported Quadlet exec selection');
      const value = await ownedQuadletContainer(effects, record, args[2]);
      if (!value?.State?.Running) throw new Error('Selected Quadlet service is not running');
      return container(record, ['exec', value.Id, ...args.slice(3)], options);
    }
    if (orchestratorName(record) === 'quadlet' && ['up','down','ps','stop','kill','rm'].includes(args[0])) throw new Error('Persistent services are managed by Quadlet');

    if (engineName(record) === 'podman' && args[0] === 'build') {
      const result = await container(record, composeArgs(record, ['--profile', '*', 'config', '--format', 'json']), { env: selected.env });
      for (const command of nativeBuildCommands(JSON.parse(result.stdout), args.slice(1), { ...env, ...selected.env })) await container(record, command, selected);
      return { code: 0, stdout: '' };
    }
    if (engineName(record) === 'podman' && ['run', 'up'].includes(args[0])) {
      const resolved = JSON.parse((await container(record, composeArgs(record, ['--profile', '*', 'config', '--format', 'json']), { env: selected.env })).stdout);
      for (const [key, volume] of Object.entries(resolved.volumes ?? {})) {
        if (volume.external) throw new Error('Unexpected external installation volume');
        const name = volume.name ?? `${record.project}_${key}`;
        const found = await container(record, ['volume', 'inspect', '--format', '{{json .}}', name], { allowCodes: [1] });
        if (found.code === 1) continue;
        const value = JSON.parse(found.stdout);
        if (value.Name !== name || value.Labels?.['com.docker.compose.project'] !== record.project || value.Labels?.['com.docker.compose.volume'] !== key) throw new Error(`Refusing foreign volume: ${name}`);
      }
    }
    // Compose run can implicitly build an absent administration image. Build
    // its resolved target natively first, just like explicit build operations.
    if (engineName(record) === 'podman' && args[0] === 'run') {
      const resolved = JSON.parse((await container(record, composeArgs(record, ['--profile', '*', 'config', '--format', 'json']), { env: selected.env })).stdout);
      const takesValue = new Set(['--name', '--entrypoint', '--env', '-e', '--user', '-u', '--workdir', '-w', '--volume', '-v', '--publish', '-p', '--label', '-l', '--pull']);
      let name;
      for (let i = 1; i < args.length; i++) {
        if (takesValue.has(args[i])) { i++; continue; }
        if (args[i].startsWith('-')) continue;
        name = args[i]; break;
      }
      const service = resolved.services?.[name];
      if (!service) throw new Error(`Unresolved Podman administration service: ${name}`);
      if (service.build) {
        const image = await container(record, ['image', 'inspect', service.image], { allowCodes: [1] });
        if (image.code === 1) for (const command of nativeBuildCommands(resolved, [name], { ...env, ...selected.env })) await container(record, command, selected);
      }
    }
    return container(record, composeArgs(record, args), selected);
  };
  const dockerStartupError = async (record, service, cause) => {
    const args = ['logs', '--no-color', '--tail', '50', '--timestamps', service];
    const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
    const engine = engineName(record);
    const prefix = engine === 'podman' ? ['--remote', '--url', `unix://${record.containerBinding.socket}`] : [];
    const command = `OURS_DAEMON_ID=${quote(record.instanceId)} ${engine} ${[...prefix, ...composeArgs(record, args)].map(quote).join(' ')}`;
    let detail;
    try {
      const logs = await compose(record, args);
      // Limit terminal diagnostics; container output must not inject terminal controls.
      detail = (logs.stdout ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(-6000);
      detail = detail ? `Recent ${service} logs:\n${detail}` : 'The container produced no readable logs.';
    } catch {
      detail = 'Container logs could not be read.';
    }
    return new Error(`${engine === 'podman' ? 'Podman' : 'Docker'} service "${service}" failed to start or become healthy.\n${detail}\nStartup error: ${cause.message}\nInspect logs: ${command}`, { cause });
  };
  const bin = (record, name) => join(record.workDir, 'node_modules', '.bin', name);
  const localEnv = (record, service = 'daemon') => {
    const paths = installationPaths(record);
    const state = paths[service];
    const credentialPath = paths.credentials[service];
    const common = { OURS_DAEMON_ID: record.instanceId, OURS_DAEMON_URL: `http://127.0.0.1:${record.port}`, OURS_DAEMON_CREDENTIAL_PATH: credentialPath };
    if (service === 'daemon') return { OURS_CONFIG: record.configPath, OURS_STATE_DIR: state, OURS_PORT: String(record.port), OURS_DAEMON_ID: record.instanceId, OURS_PRINCIPAL_NAME: newPrincipalName(record) };
    if (service === 'telegram') return { OURS_TG_CONFIG: join(state, 'config.json'), OURS_TG_STATE_DIR: state, OURS_TG_CONTROL_PORT: '3051', OURS_TG_DAEMON_URL: common.OURS_DAEMON_URL, OURS_TG_DAEMON_ID: record.instanceId, OURS_TG_DAEMON_CREDENTIAL_PATH: credentialPath };
    if (service === 'cowork') return { ...common, OURS_COWORK_CONFIG: join(state, 'config.json'), OURS_COWORK_STATE_DIR: state, OURS_COWORK_REST_PORT: String(record.coworkPort) };
    return { ...common, OURS_MESSENGER_STATE_DIR: state, ...(record.messengerIdentity ? { OURS_MESSENGER_IDENTITY: record.messengerIdentity } : {}), OURS_MESSENGER_PORT: String(record.messengerPort), OURS_MESSENGER_HOST: '127.0.0.1', OURS_MESSENGER_PUBLIC_ORIGIN: `http://127.0.0.1:${record.messengerPort}` };
  };
  const ownerCommand = (record, service, op, {dryRun=false,...options} = {}) => {
    const daemonBinary = existsSync(bin(record, 'ours-daemon')) ? 'ours-daemon' : 'ours';
    const name = { daemon: daemonBinary, telegram: 'ours-tg-connector', cowork: 'ours-cowork' }[service];
    const args = service === 'daemon' ? [...(daemonBinary === 'ours' ? ['daemon'] : []), op, ...(['install-service', 'uninstall-service'].includes(op) ? [dryRun ? '--dry-run' : '--yes'] : []), '--config', record.configPath, '--state-dir', installationPaths(record).daemon, '--json'] : [op];
    return effects.run(bin(record, name), args, { ...options, env: localEnv(record, service) });
  };
  const statelessGateway = (record, detail) => {
    const labels = detail?.Config?.Labels ?? {};
    return labels['com.docker.compose.project'] === record.project && labels['com.docker.compose.service'] === 'gateway'
      && detail.HostConfig?.ReadonlyRootfs === true && Array.isArray(detail.Mounts) && detail.Mounts.every(mount => mount.Type === 'tmpfs');
  };
  const requireCleanContainerExit = async (record, selected) => {
    if (orchestratorName(record) === 'quadlet') return requireQuadletCleanExit(effects,record,selected);
    const containers = await compose(record, ['ps', '-aq', ...selected]);
    for (const id of containers.stdout.split(/\s+/).filter(Boolean)) {
      const result = await container(record, ['inspect', '--format', '{{json .State}}', id]);
      const state = JSON.parse(result.stdout);
      if (state.Status !== 'exited' || state.ExitCode !== 0 || state.OOMKilled !== false || state.Dead !== false) {
        // A forced gateway stop cannot damage stored state: accept it only when
        // the container itself proves it has a read-only root and tmpfs mounts.
        if (state.Status === 'exited' && statelessGateway(record, JSON.parse((await container(record, ['inspect', '--format', '{{json .}}', id])).stdout))) continue;
        throw new Error('Selected source container did not stop cleanly; state operation refused');
      }
    }
  };
  async function fenceMaintenance(record,args,selected) {
    if (record.mode === 'docker') {
      await requireCleanContainerExit(record, selected);
      // Parent replacement invalidates every retained subpath mount.
      if (['restore', 'reset'].includes(args.operation)) {
        if (orchestratorName(record) === 'quadlet') await removeQuadletServices(effects,record,selected);
        else await compose(record, ['rm', '-f', ...selected]);
      }
    }
  }
  async function runMaintenanceOwner(record,args) {
    const command = [args.operation, args.domain, ...(args.operation === 'reset' ? ['--confirm'] : [args.label]), ...(args.compatible ? ['--compatible'] : [])];
    if (record.mode === 'docker') {
      return compose(record, ['run', '--rm', '--no-deps', '-T', 'state-operation', ...command], {
        env: { OURS_STATE_DOMAIN: args.domain, OURS_LIVE_ROOT: ['server', 'daemon'].includes(args.domain) ? '/storage/state' : `/storage/state/${args.domain}` },
      });
    } else {
      const paths = installationPaths(record);
      return effects.run(process.execPath, [join(INSTALLER_ASSETS, 'scripts/maintenance/state-operation.mjs'), ...command], {
        env: { ...localEnv(record), OURS_STATE_DOMAIN: args.domain,
          OURS_STATE_ROOT: join(record.root, 'storage'), OURS_LIVE_ROOT: ['server', 'daemon'].includes(args.domain) ? paths.state : paths[args.domain],
          OURS_BUILD_ROOT: record.workDir, OURS_CLI_PATH: bin(record, existsSync(bin(record, 'ours-daemon')) ? 'ours-daemon' : 'ours'),
          OURS_DAEMON_CONFIG: record.configPath, OURS_COWORK_CLI_PATH: bin(record, 'ours-cowork'),
          OURS_COWORK_CONFIG: join(paths.cowork, 'config.json'), OURS_COWORK_STATE_DIR: paths.cowork },
      });
    }
  }
  // The one-off shares the selected daemon mounts and entrypoint's writer lock.
  // --rm disables restart and timeout stops it even if the installer disappears.
  async function withResetDaemon(record, running, action) {
    if (running.includes('daemon')) return action(effects);
    // Reap the foreground writer before reporting an SDK result. A failed
    // clean exit must reach the maintenance caller even after a successful read.
    const runWithWriter = `
      writer=$!
      finish() {
        trap - EXIT HUP INT TERM
        kill -TERM "$writer" && wait "$writer" || { echo "Temporary daemon did not complete clean shutdown" >&2; exit 1; }
      }
      trap finish EXIT
      trap 'exit 1' HUP INT TERM
      until ready; do kill -0 "$writer" || exit 1; sleep 1; done
      "$@"
    `;
    let owner;
    if (record.mode === 'packages') {
      if (effects.platform.platform !== 'linux')
        throw new Error('Start the selected native daemon before reset; bounded temporary activation requires a transient systemd user unit.');
      const binary = existsSync(bin(record,'ours-daemon')) ? 'ours-daemon' : 'ours';
      const wrapper = `
        binary=$1; shift
        if [ "\${binary##*/}" = ours ]; then
          ready() { "$binary" daemon status --config "$OURS_CONFIG" --state-dir "$OURS_STATE_DIR" --json >/dev/null 2>&1; }
          "$binary" daemon serve --config "$OURS_CONFIG" --state-dir "$OURS_STATE_DIR" >&2 &
        else
          ready() { "$binary" status --config "$OURS_CONFIG" --state-dir "$OURS_STATE_DIR" --json >/dev/null 2>&1; }
          "$binary" serve --config "$OURS_CONFIG" --state-dir "$OURS_STATE_DIR" >&2 &
        fi
      `+runWithWriter;
      owner=createServerOnboarding({...effects,run:(cmd,args)=>effects.run('systemd-run',[
        '--user','--collect','--pipe','--wait','--quiet','--property=RuntimeMaxSec=180',
        ...Object.entries(localEnv(record)).flatMap(([k,v])=>['--setenv',k+'='+v]),
        '/bin/sh','-c',wrapper,'recovery',bin(record,binary),cmd,...args],{sensitive:true,timeout:220000})},{localEnv,bin,compose});
    } else {
      await requireCleanContainerExit(record,['daemon']);
      const wrapper = `
        ready() { node /opt/ours/docker/healthcheck.mjs >/dev/null 2>&1; }
        OURS_RECOVERY_CHILD=1 /bin/sh /opt/ours/docker/entrypoint.sh >&2 &
      `+runWithWriter;
      owner = createServerOnboarding(effects,{localEnv,bin,compose:(_record,args)=>{
        if (args[0]!=='exec' || args[1]!=='-T' || args[2]!=='daemon') throw new Error('Expected daemon owner command');
        return compose(record,['run','--rm','--no-deps','-T','--entrypoint','timeout','daemon',
          '--kill-after=20s','180s','/bin/sh','-c',wrapper,'recovery',...args.slice(3)],{sensitive:true,timeout:220000});
      }});
    }
    return action(owner);
  }

  async function resetBindings(record, actual, rows) {
    const bindings = {};
    if (record.services.includes('messenger')) {
      // The configured name found the agent once; its ID finds it after a rename.
      const row = rows.find(row=>(record.messengerAgentId ? row.id===record.messengerAgentId : row.name===record.messengerIdentity) && row.temporary===false);
      bindings.messenger = row ? {name:record.messengerIdentity,cid:row.principalCid,agentId:row.id} : null;
    }
    if (record.services.includes('cowork')) {
      bindings.cowork = null;
      if (actual.includes('cowork')) {
        const args = ['--json','room','list'];
        const result = record.mode === 'docker'
          ? await compose(record,['exec','-T','cowork','/opt/ours/node_modules/.bin/ours-cowork',...args],{sensitive:true})
          : await effects.run(bin(record,'ours-cowork'),args,{env:localEnv(record,'cowork'),sensitive:true});
        const list = JSON.parse(result.stdout);
        if (!list.ok || !Array.isArray(list.result)) throw new Error('Could not inspect configured Cowork rooms');
        if (list.result.every(row=>row?.room_id && row.identity_cid))
          bindings.cowork = list.result.map(row=>({name:row.room_id,cid:row.identity_cid}));
      }
    }
    if (record.services.includes('telegram')) {
      // A partially restored connector can report an empty live list. Compare
      // its persisted route names with actual bound route CIDs inside the owner.
      bindings.telegram = null;
      if (actual.includes('telegram')) {
        const script = `
          const fs=require('node:fs'),path=require('node:path'),dir=process.env.OURS_TG_STATE_DIR;
          (async()=>{
            const names=fs.readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory() && fs.existsSync(path.join(dir,d.name,'connection.json'))).map(d=>d.name).sort();
            const r=await fetch('http://127.0.0.1:3051/connections',{redirect:'error',signal:AbortSignal.timeout(5000)});
            if(!r.ok) throw Error('Could not inspect Telegram routes');
            const {connections}=await r.json();
            const routes=names.map(name=>({name,cid:connections.find(row=>row.name===name)?.cid}));
            process.stdout.write(JSON.stringify(routes.every(r=>r.cid) && routes.length===connections.length ? routes : null));
          })();`;
        const result = record.mode==='docker'
          ? await compose(record,['exec','-T','telegram','node','-e',script],{sensitive:true})
          : await effects.run(process.execPath,['-e',script],{env:localEnv(record,'telegram'),sensitive:true});
        bindings.telegram=JSON.parse(result.stdout);
      }
    }
    return bindings;
  }

  // The live owner inventory precedes shutdown. Only an inventory still empty
  // on the quiesced owner volume can let its service start without a root.
  async function confirmEmptyBindings(record,bindings) {
    const candidates = ['cowork','telegram'].filter(s=>bindings[s]?.length===0);
    if (!candidates.length) return bindings;
    const script = `
      const fs=require('node:fs'),path=require('node:path');
      const [root,...services]=process.argv.slice(1);
      const empty=services.filter(service=>{
        const dir=path.join(root,service,...(service==='cowork'?['rooms']:[]));
        if(!fs.existsSync(dir) || fs.realpathSync(dir)!==dir) return false;
        const entries=fs.readdirSync(dir,{withFileTypes:true});
        if(service==='cowork') return entries.length===0;
        return entries.every(d=>!d.isSymbolicLink() && (!d.isDirectory() ||
          !fs.lstatSync(path.join(dir,d.name,'connection.json'),{throwIfNoEntry:false})));
      });
      process.stdout.write(JSON.stringify(empty));`;
    const result = record.mode==='docker'
      ? await compose(record,['run','--rm','--no-deps','-T','--entrypoint','node','state-operation','-e',script,'/storage/state',...candidates])
      : await effects.run(process.execPath,['-e',script,installationPaths(record).state,...candidates]);
    const empty = JSON.parse(result.stdout);
    if (!Array.isArray(empty) || empty.some(s=>!candidates.includes(s))) throw new Error('Unproven empty consumer binding inventory');
    return {...bindings,...Object.fromEntries(candidates.filter(s=>!empty.includes(s)).map(s=>[s,null]))};
  }

  // Read only the owner metadata needed to corroborate a room or route.
  // Never emit Telegram connection credentials or treat its peer CID as ours.
  async function retainedConsumerBindings(record,checkMessenger,selected=record.services) {
    const services=['cowork','telegram'].filter(s=>selected.includes(s));
    if (checkMessenger && record.services.includes('messenger')) services.push('messenger');
    if (!services.length) return {};
    const script = RETAINED_CONSUMER_INVENTORY;
    const result=record.mode==='docker'
      ? await compose(record,['run','--rm','--no-deps','-T','--entrypoint','node','state-operation','-e',script,'/storage/state',...services],{sensitive:true})
      : await effects.run(process.execPath,['-e',script,installationPaths(record).state,...services],{sensitive:true});
    const inventories=JSON.parse(result.stdout);
    if (!inventories || Array.isArray(inventories) || typeof inventories!=='object' ||
        services.some(service=>!Object.hasOwn(inventories,service))) throw new Error('Incomplete retained-state inventory from the selected storage runner.');
    return inventories;
  }

  async function recoverDaemon(record,args,selected=maintenanceServices(record,'daemon')) {
    const condition=readResetRecovery(record);
    if (!condition || !['pending','exchanging'].includes(condition.phase))
      throw new Error('Recovery requires a pending daemon reset. For an interrupted reset, retry server reset daemon or restore the original backup with server restore daemon LABEL.');
    if (args.operation==='recover' && !args.confirm) throw new Error('Daemon recovery requires --confirm');
    if (args.messengerIdentity!==undefined) {
      validateIdentityName(args.messengerIdentity);
      if (!record.services.includes('messenger')) throw new Error('Messenger is not selected in this installation.');
    }
    const actual=await effects.serverLifecycle(record,'status',record.services);
    const desired=record.mode==='packages'
      ? selected.filter(s=>condition.nativeActivation[s]==='enabled') : serviceIntent(record,actual).desired;
    const consumers=selected.filter(s=>['messenger','cowork','telegram'].includes(s));
    // Complete an interrupted fence even if profile validation or owner access fails.
    const unfinished=condition.verified?.suspending;
    if (unfinished) record=await revokeVerifiedConsumers(record,consumers,actual);
    await effects.serverAccess(record, 'ensure-mcp-profile');
    await effects.withResetDaemon(record,actual,async owner=>{
      const principalCid=await owner.serverDefaultPrincipal(record);
      // Consumers verified against another default principal lose that verification.
      const stale=condition.verified?.principalCid && condition.verified.principalCid!==principalCid;
      if (stale) record=await revokeVerifiedConsumers(record,consumers,actual);
      record=recoverPrincipal(record,args,principalCid,effects.out);
      // Suspend live consumers before inspecting retained state or selecting
      // an identity Messenger might use.
      if (!unfinished && !stale) {
        record=saveResetRecovery(record,{...readResetRecovery(record),verified:{services:[],suspending:true}});
        const active=record.mode==='packages'?consumers:consumers.filter(s=>actual.includes(s));
        if (active.length) await fenceRecoveryWriters(record,active,actual);
      }
      if (Object.hasOwn(record.daemonResetRecovery,'nativeMessengerBefore')) {
        await nativeLifecycle(record,'rebind-messenger',['messenger'],{effects,localEnv,ownerCommand,bin,previousMessenger:record.daemonResetRecovery.nativeMessengerBefore});
        const {nativeMessengerBefore,...delivered}=record.daemonResetRecovery;
        record=saveResetRecovery(record,delivered);
      }
      const verified=await verifyRecoveryBindings(record,args,owner,principalCid,checkMessenger=>retainedConsumerBindings(record,checkMessenger));
      if (record.mode==='packages' && verified.condition.verified.services.includes('messenger')) {
        const before=record.messengerIdentity ?? null;
        if (verified.record.messengerIdentity!==record.messengerIdentity) {
          // Persist both exact generated configurations before changing the unit.
          // Eligibility remains suspended until the manager acknowledges delivery.
          record=saveResetRecovery(verified.record,{...verified.condition,nativeMessengerBefore:before,verified:{services:[]}});
        }
        await nativeLifecycle(verified.record,'rebind-messenger',['messenger'],{effects,localEnv,ownerCommand,bin,previousMessenger:before});
      }
      record=saveResetRecovery(verified.record,verified.condition);
    });
    const {allowed,blocked}=resetEligibility(record);
    const resume=selected.filter(s=>allowed.includes(s));
    await effects.serverLifecycle(record,'start',resume.filter(s=>desired.includes(s)),{resume});
    if (Object.keys(blocked).length) throw new Error('Daemon recovery pending. '+Object.entries(blocked).map(([s,why])=>s+' stopped: '+why).join(' '));
    saveResetRecovery(record,null);
  }

  async function revokeVerifiedConsumers(record,consumers,actual) {
    // Keep an unfinished fence durable until both live writers and boot
    // activation are suppressed. Explicit recovery can finish it after a crash.
    record=saveResetRecovery(record,{...readResetRecovery(record),verified:{services:[],suspending:true}});
    if (consumers.length) {
      await fenceRecoveryWriters(record,consumers,actual);
      if (record.mode==='docker') {
        if (orchestratorName(record)==='quadlet') syncQuadletConfiguration(record,effects);
        else {
          await compose(record,['rm','-f',...consumers]);
          atomicWriteConfig(join(record.workDir,'compose.recovery.json'),JSON.stringify(recoveryCompose(record)));
        }
      }
    }
    return saveResetRecovery(record,{...readResetRecovery(record),verified:{services:[]}});
  }

  async function checkResetLifecycle(record,{backup=false}={}) {
    const verified=readResetRecovery(record)?.verified;
    if (!verified?.suspending && !verified?.services.length) return record;
    const actual=await effects.serverLifecycle(record,'status',record.services);
    let observationError;
    if (!verified.suspending) {
      try {
        const observed=await effects.withResetDaemon(record,actual,async owner=>({principalCid:await owner.serverDefaultPrincipal(record),rows:await owner.serverListIdentities(record)}));
        if (await verifiedBindingsStillMatch(record,observed,services=>retainedConsumerBindings(record,false,services))) return record;
      } catch (error) { observationError=error; }
    }
    const consumers=record.services.filter(s=>['messenger','cowork','telegram'].includes(s));
    record=await revokeVerifiedConsumers(record,consumers,actual);
    if (backup) {
      effects.out('Recovery consumers remain stopped. Verify the daemon identity with server recover.'+(observationError?' '+observationError.message:''));
      return record;
    }
    if (observationError) throw new Error('Cannot verify the daemon identity. Run server recover after restoring owner access: '+observationError.message,{cause:observationError});
    requireResetComplete(record);
  }

  async function fenceRecoveryWriters(record,selected,actual) {
    if (record.mode==='packages') {
      // Only currently installed, enabled writers need retirement. Already
      // retired units stay absent and intentionally disabled units stay stopped.
      const native=(rec,op,services)=>nativeLifecycle(rec,op,services,{effects,localEnv,ownerCommand,bin,actual});
      const condition=readResetRecovery(record);
      const beforeExchange=['prepared','fenced'].includes(condition.phase);
      const activation=await native(record,beforeExchange?'reset-fence':'recovery-fence',selected);
      if (condition.phase==='prepared') record=saveResetRecovery(record,{...condition,phase:'fenced'});
      const retired=selected.filter(s=>record.daemonResetRecovery.nativeActivation[s]==='enabled' && activation[s]!=='absent');
      if (retired.length) await native(record,'retire',retired);
    } else {
      await effects.serverLifecycle(record,'stop',selected,{temporary:true});
      await requireCleanContainerExit(record,selected);
    }
  }

  async function resetDaemon(record,args,selected) {
    let condition = readResetRecovery(record);
    if (condition?.confirmedPrincipalCid || condition?.verified) requireResetComplete(record);
    let actual = await effects.serverLifecycle(record,'status',record.services);
    const native = (op,services=selected) => nativeLifecycle(record,op,services,{effects,localEnv,ownerCommand,bin,actual});
    // The daemon's default principal, and the identities bound to it, are what a reset replaces.
    const observe = () => effects.withResetDaemon(record,actual,async owner=>({principalCid:await owner.serverDefaultPrincipal(record),rows:await owner.serverListIdentities(record)}));
    if (['pending','exchanging'].includes(condition?.phase)) await effects.serverAccess(record, 'ensure-mcp-profile');
    if (condition?.phase === 'exchanging') {
      const seen = (await observe()).principalCid;
      throw new Error('Daemon reset outcome is uncertain (default principal '+seen+'). Inspect the pre-reset backup and explicitly restore or recover the installation before another reset.');
    }
    if (!condition) {
      const nativeActivation = record.mode === 'packages'
        ? await native('reset-intent') : undefined;
      const {principalCid,rows} = await observe();
      const bindings = await resetBindings(record,actual,rows);
      if (record.mode==='docker' && orchestratorName(record)!=='quadlet') preserveObservedComposeIntent(record,actual);
      condition = {version:1,phase:'prepared',originalPrincipalCid:principalCid,bindings,...(nativeActivation?{nativeActivation}:{})};
      record = saveResetRecovery(record,condition);
    } else if (['prepared','fenced'].includes(condition.phase)) {
      if (record.mode==='packages') await native('reset-intent');
      const {principalCid,rows} = await observe();
      if (principalCid!==condition.originalPrincipalCid) throw new Error('Daemon identity changed before reset. Restore the original daemon backup with ours-install server restore daemon LABEL --state-dir PATH.');
      if (condition.phase==='prepared') {
        const bindings = await resetBindings(record,actual,rows);
        // A stopped owner's former empty list only selects it for the
        // quiesced volume check immediately before exchange.
        for (const service of ['cowork','telegram']) {
          const prior = condition.bindings[service];
          if (bindings[service]===null && Array.isArray(prior) && (prior.length || !actual.includes(service))) bindings[service]=prior;
        }
        condition = {...condition,bindings};
        record = saveResetRecovery(record,condition);
      }
    }
    const desired = record.mode==='packages'
      ? selected.filter(s=>condition.nativeActivation[s]==='enabled')
      : serviceIntent(record,actual).desired;
    if (condition.phase === 'prepared') {
      if (record.mode==='packages') await native('reset-fence');
      else await effects.serverLifecycle(record,'stop',selected,{temporary:true});
      await fenceMaintenance(record,args,selected);
      if (orchestratorName(record)==='quadlet') syncQuadletConfiguration(record,effects);
      if (record.mode==='packages') {
        // Units remain disabled, with their exit evidence, until its result is durable.
        condition = {...condition,phase:'fenced'};
        record = saveResetRecovery(record,condition);
      }
    }
    if (['prepared','fenced'].includes(condition.phase)) {
      if (record.mode==='packages') {
        actual = await effects.serverLifecycle(record,'status',selected);
        const registrations = await native('reset-intent');
        const retire = selected.filter(s=>condition.nativeActivation[s]==='enabled' && registrations[s]!=='absent');
        if (retire.length) await native('retire',retire);
        const after = await native('reset-intent');
        if (retire.some(s=>after[s]!=='absent')) throw new Error('Native writer registration remains after retirement; reset refused.');
      }
      condition = {...condition,phase:'exchanging',bindings:await confirmEmptyBindings(record,condition.bindings)};
      record = saveResetRecovery(record,condition);
      const result = await runMaintenanceOwner(record,args);
      const backupLabel = /^Validated pre-reset backup: (pre-reset-[a-zA-Z0-9._-]+)$/m.exec(result.stdout)?.[1];
      condition = {...condition,phase:'pending',...(backupLabel?{backupLabel}:{})};
      record = saveResetRecovery(record,condition);
      await effects.serverAccess(record, 'ensure-mcp-profile');
    }
    const {allowed,blocked} = resetEligibility(record);
    const resume = selected.filter(s=>allowed.includes(s));
    const start = resume.filter(s=>desired.includes(s));
    await effects.serverLifecycle(record,'start',start,{resume});
    actual = await effects.serverLifecycle(record,'status',record.services);
    const {principalCid} = await observe();
    if (principalCid===condition.originalPrincipalCid) throw new Error('Daemon reset retained the original default principal. Inspect the daemon with explicit recovery before resuming identity-bound services.');
    if (!Object.keys(blocked).length) saveResetRecovery(record,null);
    const backup = condition.backupLabel ?? 'the pre-reset-* archive in the selected storage backups directory';
    effects.out('Daemon reset completed. Pre-reset backup: '+backup+'.'+
      (Object.keys(blocked).length
        ? ' Restore the original backup with ours-install server restore daemon LABEL --state-dir PATH or explicitly confirm the new default principal with ours-install server recover --state-dir PATH --confirm --principal-cid CID. '+Object.entries(blocked).map(([s,why])=>s+' stopped: '+why).join(' ')
        : ' No identity-bound service requires recovery.'));
  }
  return {
    serverRecover: recoverDaemon,
    checkResetLifecycle,
    withResetDaemon,
    observeResetBindings: resetBindings,
    migrationComposeConfig: async record => JSON.parse((await compose(record,['--profile','*','config','--format','json'],{sensitive:true})).stdout),
    verifyMigrationMountIsolation: journal => verifyMigrationMountIsolation(journal,effects),
    verifyStagedMigrationConfig: (journal,pins) => verifyStagedMigrationConfig(journal,pins,effects),
    qualifyMigrationTarget: journal => qualifyMigrationTarget(journal,effects),
    prepareMigration: journal => prepareMigration(journal,effects),
    prepareMigrationImages: (source,target) => prepareMigrationImages(source,target,effects),
    reserveMigrationGeneration: journal => reserveMigrationGeneration(journal,effects),
    fenceMigrationSource: journal => fenceMigrationSource(journal,effects),
    verifyMigrationTarget: journal => verifyMigrationTarget(journal,effects),
    activateMigrationTarget: journal => activateMigrationTarget(journal,effects),
    recoverMigrationSource: journal => recoverMigrationSource(journal,effects),
    retireMigrationStaging: journal => retireMigrationStaging(journal,effects),
    verifyMigrationDaemon: record => compose(record,['exec','-T','daemon','node','/opt/ours/docker/healthcheck.mjs'],{sensitive:true}),
    transferMigrationState: (journal, proveSourceFence) => transferMigrationState(journal, proveSourceFence, effects),
    transferMigrationImage: (source,target,image,stage) => transferMigrationImage(source,target,image,stage,effects),
    inspectMigration: (record, backend) => inspectMigration(record,backend,effects),
    planMigrationGeneration,
    migrationFilesystemSpace(path) {
      const {bavail,bsize}=statfsSync(path);
      return {device:statSync(path,{bigint:true}).dev, freeBytes:bavail*bsize};
    },
    migrationStoragePaths: target => migrationStoragePaths(target,effects),
    measureMigrationSpace: (source,target,images,options) => measureMigrationSpace(source,target,images,effects,options),
    readMigrationIntent: record => readMigrationIntent(record, effects),
    recordComposeIntent: (record, operation, selected, options) => recordComposeIntent(record, operation, selected, options, effects),
    localSocket(path) {
      const endpoint = realpathSync(path);
      if (!lstatSync(endpoint).isSocket()) throw new Error('Engine endpoint is not a local socket');
      return endpoint;
    },
    runBoundContainer: (binding, command, argv, options) => runBoundContainer(effects, binding, command, argv, options),
    credentialRefused: profile => retainedCredentialRefused(profile),
    ...createServerOnboarding(effects, { compose, localEnv, bin }),
    sourcePolicyHash(path) {
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    },
    packagedSourcePolicy() {
      const policy = JSON.parse(readFileSync(PACKAGED_SOURCE_POLICY, 'utf8'));
      const release = releaseBinding(policy);
      if (release) {
        const embedded = JSON.parse(readFileSync(join(INSTALLER_ASSETS, 'release.json'), 'utf8'));
        if (JSON.stringify(release) !== JSON.stringify(embedded)) throw new Error('Packaged source policy differs from immutable release');
      } else if (Object.values(policy.packages ?? {}).some(p => p.type === 'npm')) {
        throw new Error('Packaged npm source policy is missing its release binding');
      }
      return policy;
    },
    async resolveSourcePolicy(policy, role, clients = []) {
      return resolveSourcePolicy(policy, role, clients, async (name, range) => {
        const result = await effects.run('npm', ['view', `${name}@${range}`, 'version', '--json']);
        let versions;
        try { versions = JSON.parse(result.stdout); }
        catch { throw new Error(`npm returned malformed version metadata for ${name}@${range}`); }
        const version = Array.isArray(versions) ? versions.at(-1) : versions;
        if (typeof version !== 'string') throw new Error(`npm did not resolve ${name}@${range}`);
        return version;
      });
    },
    newInstallation(root, mode, { containerEngine, containerOrchestrator, product, principalName, optionalComponents = DEFAULT_OPTIONAL_COMPONENTS } = {}) {
      if (existsSync(root)) {
        privateDirectory(root);
        if (readdirSync(root).some(name => name !== '.operation.lock')) throw new Error('Installation root is not empty and has no selection record');
      }
      const instanceId = env.OURS_DAEMON_ID || randomUUID();
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(instanceId)) throw new Error('OURS_DAEMON_ID must be a lowercase UUID');
      const project = mode === 'docker' ? (isPluginOnly(product ?? 'workspace') ? 'ours-tools' : 'ours-workspace') : `ours-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;
      if (isPluginOnly(product ?? 'workspace') && mode !== 'docker') throw new Error('Collaboration tools for existing agent apps run in Docker or Podman');
      const services = isPluginOnly(product ?? 'workspace') ? ['daemon'] : [...SERVER_SERVICES.filter(name => name !== 'telegram' || validateOptionalComponents(optionalComponents).includes(name)), ...(mode === 'docker' ? ['gateway'] : [])];
      const gateway = mode === 'docker' && !isPluginOnly(product ?? 'workspace');
      return { schema: 2, root, mode, ...(isPluginOnly(product ?? 'workspace') ? { product } : {}), ...(containerEngine ? { containerEngine } : {}), ...(containerOrchestrator ? { containerOrchestrator } : {}), instanceId, ...(principalName ? { principalName } : {}), project, ...(mode === 'docker' ? { projectNaming: 1 } : {}), workDir: join(root, 'runtime'), configPath: installationPaths({ schema: 2, root }).config, sourcesPath: join(root, 'sources.json'), services, ...(gateway ? { gateway: { version: 1 } } : {}), port: 3050, coworkPort: 3052, messengerPort: 8420, messengerIdentity: env.OURS_MESSENGER_IDENTITY || null, uid: 1000, gid: 1000 };
    },
    async serverPreflight(record, operation, { existing, sourcePath = record.sourcesPath, sourceManifest, explicitPorts } = {}) {
      if (!existing && operation === 'install' && Number.isInteger(record.port)) selectServerPorts(record, portTakenSync, explicitPorts, effects.out);
      if (existing) {
        privateDirectory(record.root);
        assertPrivateRegularFile(join(record.root, 'installation.json'), 'selection');
        assertPrivateRegularFile(record.sourcesPath, 'sources');
        if (env.OURS_DAEMON_ID && env.OURS_DAEMON_ID !== record.instanceId) throw new Error('Conflicting instance ID');
      }
      if (record.mode === 'docker') {
        if (engineName(record) === 'podman') {
          if (record.engineBinding) await inspectEngineBinding(effects, record);
          else await bindPodman(effects, record);
          if (['install', 'start', 'restart', 'update', 'rebuild', 'gateway-enable', 'configure'].includes(operation)) {
            const userHome = userInfo().homedir;
            for (const [key, expected] of Object.entries({ HOME: userHome, XDG_CONFIG_HOME: join(userHome, '.config'), XDG_DATA_HOME: join(userHome, '.local/share'), XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` })) {
              if (env[key] && env[key] !== expected) throw new Error(`${key} selects a custom Podman environment that the standard boot service does not retain`);
            }
            if (record.containerBinding.socket !== `/run/user/${process.getuid()}/podman/podman.sock`) throw new Error('The standard user boot service requires the default local Podman socket');
            await effects.run('systemctl', ['--user', 'is-enabled', 'podman.socket']);
            if (orchestratorName(record) === 'compose') {
            await effects.run('systemctl', ['--user', 'is-enabled', 'podman-restart.service']);
            const restart = await effects.run('systemctl', ['--user', 'show', 'podman-restart.service', '--property=ExecStart', '--value']);
            if (!/--filter[ =]+should-start-on-boot=true(?:[ ;}]|$)/.test(restart.stdout)) throw new Error('Installed podman-restart.service cannot recover unless-stopped workloads; use a Podman release with should-start-on-boot support');
            } else await qualifyQuadletGenerator(effects);
            const linger = await effects.run('loginctl', ['show-user', String(process.getuid()), '--property=Linger', '--value']);
            if (linger.stdout.trim() !== 'yes') throw new Error('Rootless server requires user linger for logout/reboot recovery; ask your administrator to enable it');
            await qualifyPodman(effects, record);
          }
        } else {
          const nativeRoot = existing ? '/path/to/new-empty-directory' : record.root;
          const quotedRoot = `'${String(nativeRoot).replaceAll("'", "'\\''")}'`;
          const recovery = [
            'Please install Docker Desktop on macOS/Windows, or Docker Engine with the Compose plugin on Linux, and start Docker before retrying.',
            'Docker is recommended for macOS and Windows.',
            `Alternatively, use native installation: ours-install server install --mode packages --state-dir ${quotedRoot}`,
            'Native mode requires systemd user services on Linux/WSL or a launchd GUI session on macOS.',
            ...(existing ? ['Keep this existing Docker installation in Docker mode; use a separate empty directory for a new native installation.'] : []),
          ].join('\n');
          try {
            await container(record, ['info', '--format', '{{.ServerVersion}}']);
          } catch (cause) {
            const problem = cause.code === 'ENOENT'
              ? 'Docker command was not found in PATH.'
              : `Docker Engine is not reachable. Start Docker and check that your user can access it.\nDetails: ${cause.message}`;
            throw new Error(`${problem}\n${recovery}`, { cause });
          }
          let version;
          try {
            version = await container(record, ['compose', 'version', '--short']);
          } catch (cause) {
            throw new Error(`Docker Compose 2.35 or newer is required, but the Compose plugin could not run. Update Docker Desktop or install the Docker Compose plugin.\n${recovery}`, { cause });
          }
          const match = /^v?(\d+)\.(\d+)/.exec(version.stdout.trim());
          if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 35)) {
            throw new Error(`Docker Compose 2.35 or newer is required. Update Docker Desktop or the Docker Compose plugin.\n${recovery}`);
          }
        }
        if (operation !== 'status') {
          // Compose clients can disappear while their Engine-owned command continues.
          const active = await container(record, ['ps', '--filter', `label=com.docker.compose.project=${record.project}`, '--filter', 'label=com.docker.compose.oneoff=True', '--format', '{{.ID}}']);
          if (active.stdout.trim()) throw new Error('Another server installation operation is still running in Docker');
        }
      } else {
        if (!['linux', 'darwin'].includes(effects.platform.platform)) throw new Error('Package mode requires systemd-user or launchd');
        await effects.run(effects.platform.platform === 'linux' ? 'systemctl' : 'launchctl', effects.platform.platform === 'linux' ? ['--user', 'show-environment'] : ['print', `gui/${process.getuid()}`]);
        if (operation === 'install') {
          for (const command of ['node', 'npm']) await effects.run(command, ['--version']);
          const packages = selectSourcePackages(sourceManifest ?? effects.readJson(existing ? record.sourcesPath : sourcePath), serverRole(record));
          if (Object.values(packages).some(selection => selection.source)) {
            // Native dependencies in source builds still use their own toolchains.
            for (const command of ['python3', 'git', 'make', 'cc']) await effects.run(command, ['--version']);
          }
        }
      }
    },
    async initializeSelection(record, manifest) {
      if (typeof manifest === 'string') manifest = JSON.parse(readFileSync(manifest, 'utf8'));
      selectSourcePackages(manifest, serverRole(record));
      if (record.mode === 'docker' && record.projectNaming === 1) record.project = await selectProjectName(effects, record);
      const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
      ensurePrivateDirectory(record.root);
      for (const path of [join(record.root, 'storage'), installationPaths(record).state, installationPaths(record).daemon]) ensurePrivateDirectory(path);
      writePrivateNew(record.sourcesPath, bytes);
      writePrivateNew(record.configPath, JSON.stringify({ stateDir: record.mode === 'docker' ? '/var/lib/ours' : installationPaths(record).daemon, port: record.port, apiVisibility: 'owner' }, null, 2) + '\n');
    },
    async qualifyDockerRuntime(record) { return qualifyDockerRuntime(record, effects); },
    /** Name this project's runtime and maintenance images: published digests, else an explicit local build. */
    async acquireServerImages(record, { rebuild = false } = {}) {
      const present = async target => (await container(record, ['image', 'inspect', installedImage(record, target)], { allowCodes: [1] })).code === 0;
      if (!rebuild && await present('runtime') && await present('maintenance')) return;
      const role = serverRole(record), policy = effects.packagedSourcePolicy();
      const packaged = readPackagedImages(releaseBinding(policy));
      const plan = selectServerImages({ root: record.root, sourcesPath: record.sourcesPath, role, packaged, buildLocally: env.OURS_BUILD_LOCALLY === '1',
        releasedHash: releaseBinding(policy) ? policyHash(policyBytes(await resolveSourcePolicy(policy, role))) : undefined });
      if (plan.kind === 'pull') {
        await pullServerImages(effects, record, plan.entry);
        // Retained before its sources.json is switched in, so repair finds the same generation.
        if (plan.remember) rememberGeneration(record.root, plan.hash, plan.entry);
        rmSync(join(record.workDir, '.local-image-build'), {force:true});
        return;
      }
      atomicWriteConfig(join(record.workDir, '.local-image-build'), 'local\n');
      effects.out?.(`Building the server images locally: ${plan.reason}.`);
      const build = { stream: true, env: { BUILDKIT_PROGRESS: 'plain' } };
      if (rebuild || !await present('runtime')) await compose(record, ['build', 'daemon'], build);
      if (!await present('maintenance')) await compose(record, ['build', 'state-operation'], build);
    },
    async prepareGateway(record) {
      atomicWriteConfig(join(record.workDir, 'docker-compose.gateway.yaml'), gatewayCompose(record));
      atomicWriteConfig(join(record.workDir, 'nginx.conf'), gatewayNginx(record));
    },
    async removeGatewayContainer(record) {
      if (orchestratorName(record) === 'quadlet') return removeQuadletServices(effects,record,['gateway'],{removeUnits:true});
      await compose(record, ['rm', '-f', 'gateway']);
    },
    async verifyGateway(record) {
      const { prefix } = gatewayAddress(record);
      const script = gatewayReadinessScript({ base: 'http://gateway:8080' + prefix, instanceId: record.instanceId });
      const result = await compose(record, ['exec', '-T', 'daemon', 'node', '-e', script], { sensitive: true, allowCodes: [1] });
      if (result.code === 1) {
        const described = describeGatewayReadiness(result.stdout);
        const detail = described ? ` (${described})` : '';
        throw new Error(`Gateway readiness failed${detail}. Keep installation state intact; check the managed gateway startup and network connection, then retry setup.`);
      }
    },
    async qualifyGatewayRuntime(record) {
      for (const [name, args, capability] of [
        ['cowork', ['--json', 'capabilities'], 'cowork.http-management-v1'],
        ['messenger-server', ['capabilities'], 'messenger.gateway-prefix-v1'],
        ['tg-connector', ['capabilities'], 'telegram.gateway-listener-v1'],
      ]) {
        if (name === 'tg-connector' && !telegramEnabled(record)) continue;
        const probe = await container(record, ['run', '--rm', '--network', 'none', '--read-only', '--entrypoint', 'node', installedImage(record, 'runtime'), `/opt/ours/node_modules/@ours.network/${name}/dist/cli.js`, ...args]);
        let value; try { value = JSON.parse(probe.stdout); } catch {}
        const capabilities = value?.result?.capabilities ?? value?.capabilities;
        if (!Array.isArray(capabilities) || !capabilities.includes(capability))
          throw new Error(`Selected ${name} artifact lacks ${capability}; select a compatible release before enabling the gateway`);
      }
    },
    async prepareInstallation(record, { runtimeOnly = false } = {}) {
      if (!runtimeOnly) await reportBootReadiness(effects, record);
      if (!existsSync(record.workDir)) copyDockerAssets(record.workDir);
      const retained = readFileSync(record.sourcesPath);
      const materialized = join(record.workDir, 'sources.json');
      if (!existsSync(materialized)) writePrivateNew(materialized, retained);
      else if (!readFileSync(materialized).equals(retained)) throw new Error('Materialized sources differ from retained selection');
      if (record.mode === 'docker') {
        // Image IDs before this run builds anything: only what it creates or changes becomes proof.
        const imagesBefore = runtimeOnly ? null : await effects.imageIds(record);
        if (isPluginOnly(record)) atomicWriteConfig(join(record.workDir, PLUGIN_ONLY_COMPOSE), pluginOnlyCompose());
        if (engineName(record) === 'podman') atomicWriteConfig(join(record.workDir, 'compose.podman.json'), JSON.stringify({ services: Object.fromEntries(record.services.map(name => [name, { restart: 'unless-stopped' }])) }));
        const rebuildPrivateScripts = refreshDockerPolicyCopy(record);
        const rebuildRecovery = refreshDockerRecovery(record);
        atomicWriteConfig(join(record.workDir, 'compose.recovery.json'), JSON.stringify(recoveryCompose(record)));
        if (record.gateway) {
          atomicWriteConfig(join(record.workDir, 'docker-compose.gateway.yaml'), gatewayCompose(record));
          atomicWriteConfig(join(record.workDir, 'nginx.conf'), gatewayNginx(record));
        }
        writeMaintenancePackage(record.workDir);
        await effects.acquireServerImages(record, { rebuild: rebuildPrivateScripts || rebuildRecovery });
        await effects.qualifyDockerRuntime(record);
        if (rebuildPrivateScripts) rmSync(join(record.workDir, '.script-permissions-rebuild'));
        if (rebuildRecovery) rmSync(join(record.workDir, '.recovery-rebuild'));
        if (record.gateway) {
          await effects.qualifyGatewayRuntime(record);
        }
        if (runtimeOnly) return;
        await effects.prepareServerVolumes(record);
        // Volume preparation may build the maintenance image; record after it.
        const imagesAfter = await effects.imageIds(record);
        await effects.recordOwnedImages(record, changedImages(imagesBefore, imagesAfter));
      } else {
        if (!existsSync(join(record.workDir, '.packages-ready'))) {
          const sourceRoot = join(record.root, `build-${randomUUID()}`);
          ensurePrivateDirectory(sourceRoot);
          try {
            await effects.run(process.execPath, [join(record.workDir, 'scripts/build/build.mjs')], { stream: true, cwd: record.workDir, env: { OURS_BUILD_ROOT: record.workDir, OURS_SOURCE_ROOT: sourceRoot } });
            await effects.run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { stream: true, cwd: record.workDir });
            await effects.run(process.execPath, [join(record.workDir, 'scripts/build/record-build.mjs')], { cwd: record.workDir, env: { OURS_BUILD_ROOT: record.workDir } });
            writePrivateNew(join(record.workDir, '.packages-ready'), 'ready\n');
          } finally { rmSync(sourceRoot, { recursive: true, force: true }); }
        }
        await effects.recordRuntimeBuild(record);
        if (runtimeOnly) return;
        const paths = installationPaths(record);
        ensurePrivateDirectory(join(paths.state, 'credentials'));
        for (const dir of [paths.daemon, paths.telegram, paths.cowork, paths.messenger, paths.mcp,
          ...Object.values(paths.credentials).map(path => dirname(path))]) ensurePrivateDirectory(dir);
        const profilePath = join(installationPaths(record).mcp, 'profile.json');
        if (!existsSync(profilePath)) writePrivateNew(profilePath, JSON.stringify({ endpoint: `http://127.0.0.1:${record.port}`, expectedInstanceId: record.instanceId, credentialPath: join(installationPaths(record).daemon, 'daemon-token') }));
        const config = JSON.parse(readFileSync(record.configPath, 'utf8'));
        effects.writeJson(record.configPath, JSON.stringify(config, null, 2) + '\n');
        const cowork = join(installationPaths(record).cowork, 'config.json');
        if (!existsSync(cowork)) writePrivateNew(cowork, JSON.stringify({ version: 1, stateDir: installationPaths(record).cowork, rest: { enabled: true, host: '127.0.0.1', port: record.coworkPort } }));
      }
    },
    async prepareServerVolumes(record) {
      if (record.mode !== 'docker') return;
      await compose(record, ['run', '--rm', '--no-deps', '-T', 'prepare', 'prepare']);
    },
    async prepareServerBuild(record, args) {
      validateInstallation(record, record.root);
      if (!['update', 'rebuild'].includes(args.operation)) {
        throw new Error('Select an installation for update or rebuild');
      }
      const sources = args.operation === 'update'
        ? (args.resolvedSources
          ? Buffer.from(`${JSON.stringify(args.resolvedSources, null, 2)}\n`)
          : readFileSync(args.sources))
        : readFileSync(record.sourcesPath);
      selectSourcePackages(JSON.parse(sources), serverRole(record));
      privateDirectory(record.root);
      const root = mkdtempSync(join(record.root, '.build-'));
      const candidate = { ...record, root, workDir: join(root, 'runtime'), sourcesPath: join(root, 'sources.json'),
        configPath: installationPaths({ schema: 2, root }).config,
        project: `ours-build${randomUUID().replaceAll('-', '')}`, projectNaming: undefined,
        sourcePolicyHash: args.sources ? effects.sourcePolicyHash(args.sources) : undefined };
      delete candidate.migrationImageFingerprint;
      try {
        writePrivateNew(candidate.sourcesPath, sources);
        await effects.prepareInstallation(candidate, { runtimeOnly: true });
        if (candidate.mode === 'docker') {
          // The candidate's project name is new for this build: every image under it was
          // built now. Record them with the installation so removal can prove them.
          await effects.recordOwnedImages(record, await effects.imageIds(candidate));
          await effects.copyDockerBuildRecords(candidate, candidate.workDir);
        }
        // npm emits readable build records; maintenance consumes private copies.
        for (const file of [...BASE_RECORDS, ...(existsSync(join(candidate.workDir, CONTEXT)) ? [CONTEXT] : [])]) {
          const path = join(candidate.workDir, file), stat = lstatSync(path);
          if (!stat.isFile()) {
            throw new Error('Unsafe candidate build record');
          }
          JSON.parse(readFileSync(path, 'utf8'));
          chmodSync(path, 0o600);
        }
        readBuildRecords(candidate.workDir, { privateFiles: true });
        return candidate;
      } catch (error) {
        rmSync(root, { recursive: true, force: true });
        throw error;
      }
    },
    async copyDockerBuildRecords(record, directory) {
      // Inspect immutable image metadata; never reinterpret a failed context copy as legacy.
      const label = (await container(record, ['image', 'inspect', '--format', '{{ index .Config.Labels "network.ours.build-context" }}', installedImage(record, 'runtime')])).stdout.trim();
      if (!['', '<no value>', '1'].includes(label)) throw new Error('Unsupported image build-context schema');
      const names = [...BASE_RECORDS, ...(label === '1' ? [CONTEXT] : [])];
      const stage = mkdtempSync(join(directory, '.records-'));
      const name = `${record.project}-records`;
      let created = false;
      // An interrupted earlier run can leave its stopped helper behind; clear only that.
      const stale = await container(record, ['container', 'inspect', name], { allowCodes: [1] });
      const [value] = stale.code === 0 ? (() => { try { return JSON.parse(stale.stdout); } catch { return []; } })() : [];
      if (value) {
        const helper = value?.State?.Running === false && JSON.stringify(value?.Config?.Entrypoint) === JSON.stringify(['/bin/true'])
          && [installedImage(record, 'runtime'), `${record.project}:runtime`].includes(value?.Config?.Image);
        if (!helper) throw new Error(`A container named ${name} exists and is not this installer's stopped build-record helper; remove or rename it, then run the installer again`);
        await container(record, ['rm', name]);
      }
      try {
        await container(record, ['create', '--name', name, '--entrypoint', '/bin/true', installedImage(record, 'runtime')]);
        created = true;
        for (const file of names) {
          await container(record, ['cp', `${name}:/opt/ours/${file}`, join(stage, file)]);
          const st = lstatSync(join(stage, file));
          if (!st.isFile()) throw new Error('Unsafe copied build record');
          chmodSync(join(stage, file), 0o600);
        }
        readBuildRecords(stage, { privateFiles: true });
        // Destination is unpublished candidate storage; any copy error aborts activation.
        for (const file of names) renameSync(join(stage, file), join(directory, file));
        if (label !== '1' && existsSync(join(directory, CONTEXT))) throw new Error('Legacy image conflicts with retained build context');
      } finally {
        try { if (created) await container(record, ['rm', name]); }
        finally { rmSync(stage, { recursive: true, force: true }); }
      }
    },
    async checkServerBuild(record, candidate, compatible, operation = 'update') {
      const sameSources = readFileSync(record.sourcesPath).equals(readFileSync(candidate.sourcesPath));
      if (operation === 'rebuild' && !sameSources) throw new Error('Rebuild must retain the selected sources');
      if (!sameSources && operation !== 'rebuild' && !compatible) throw new Error('Changed sources require reviewed storage compatibility (--compatible)');
      let current = record.workDir;
      if (record.mode === 'docker') {
        current = join(candidate.root, 'previous-build');
        ensurePrivateDirectory(current);
        await effects.copyDockerBuildRecords(record, current);
      }
      const currentRecords = readBuildRecords(current), candidateRecords = readBuildRecords(candidate.workDir);
      if (compatible && operation !== 'rebuild') {
        const { refuseOldDaemonState } = await import('./state-validation.mjs');
        return refuseOldDaemonState(record, candidate, effects);
      }
      if (!equalBuildRecords(currentRecords, candidateRecords)) {
        throw new Error('Different build or missing verified context requires reviewed storage compatibility; use server update with --compatible');
      }
    },
    async serverBuildTransition(record, args) {
      const { serverBuildTransition } = await import('./build-transition.mjs');
      return serverBuildTransition(record, args, effects);
    },
    async retireServerBuildRuntime(record) {
      const selected = buildRuntime(record);
      if (record.mode === 'docker') {
        await effects.serverLifecycle(selected, 'stop', selected.services, {temporary:true});
        await requireCleanContainerExit(selected, record.services);
        if (orchestratorName(record) === 'quadlet') await removeQuadletServices(effects,selected,record.services);
        else await compose(selected, ['rm', '-f', ...record.services]);
      } else await nativeLifecycle(selected, 'retire', record.services, { effects, localEnv, ownerCommand, bin });
    },
    async updateServerBuildState(record, candidate, compatible, operation = 'update') {
      const command = [operation, 'server', ...(compatible ? ['--compatible'] : [])];
      if (record.mode === 'docker') {
        await compose({ ...record, workDir: candidate.workDir, migrationImageFingerprint:undefined }, ['run', '--rm', '--no-deps', '-T', 'state-operation', ...command], {
          env: { OURS_MAINTENANCE_IMAGE: installedImage(candidate, 'maintenance'), OURS_STATE_DOMAIN: 'server', OURS_LIVE_ROOT: '/storage/state' },
        });
      } else {
        const paths = installationPaths(record);
        await effects.run(process.execPath, [join(INSTALLER_ASSETS, 'scripts/maintenance/state-operation.mjs'), ...command], {
          env: { ...localEnv(record), OURS_STATE_DOMAIN: 'server', OURS_STATE_ROOT: join(record.root, 'storage'),
            OURS_LIVE_ROOT: paths.state, OURS_BUILD_ROOT: candidate.workDir,
            OURS_COWORK_CLI_PATH: bin(record, 'ours-cowork'), OURS_COWORK_CONFIG: join(paths.cowork, 'config.json'),
            OURS_COWORK_STATE_DIR: paths.cowork },
        });
      }
    },
    async recoverServerBuildNotifications(record, candidate, phase) {
      const transition = record.buildTransition;
      if (record.mode !== 'docker' || transition?.operation !== 'update' || !transition.compatible
        || !['prepared', 'state-updated', 'runtime-activated'].includes(phase)
        || transition.phase !== phase
        || transition.candidate.root !== candidate.root) throw new Error('Notifications recovery requires the retained compatible Docker update');
      const previous = join(candidate.root, 'previous-build');
      privateDirectory(previous);
      let active = phase === 'runtime-activated' ? record.workDir : candidate.workDir;
      // Publication can move both directories before its journal save. Resume
      // from the protected active copy only when the previous runtime was kept.
      if (phase === 'state-updated' && !existsSync(candidate.workDir)) {
        privateDirectory(join(candidate.root, 'previous-runtime'));
        active = record.workDir;
      }
      privateDirectory(active);
      const encode = directory => Object.fromEntries(Object.entries(readBuildRecords(directory, { privateFiles: true })).map(([name, bytes]) => [name, bytes.toString('base64')]));
      const input = JSON.stringify({ phase, previous: encode(previous), target: encode(active) });
      // Execute shipped maintenance against the retained image and its selected
      // volume/user contract. No image retag, build replacement or host bind mount.
      const source = readFileSync(join(INSTALLER_ASSETS, 'scripts/maintenance/state-operation.mjs'), 'utf8')
        .replaceAll("from './", "from 'file:///opt/ours/docker/");
      const module = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
      const helper = readFileSync(join(INSTALLER_ASSETS, 'scripts/maintenance/recover-notifications.mjs'), 'utf8')
        .replace("'./state-operation.mjs'", JSON.stringify(module));
      const result = await compose({ ...record, workDir: active, migrationImageFingerprint:undefined }, ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'state-operation', '--input-type=module', '-e', helper], {
        input, env: { OURS_MAINTENANCE_IMAGE: installedImage(candidate, 'maintenance'), OURS_STATE_DOMAIN: 'server', OURS_LIVE_ROOT: '/storage/state' },
      });
      const recovered = JSON.parse(result.stdout);
      if (!recovered || Object.keys(recovered).join(',') !== 'stateUpdated' || typeof recovered.stateUpdated !== 'boolean') throw new Error('Invalid Notifications recovery result');
      return recovered.stateUpdated;
    },
    async publishServerBuild(record, candidate) {
      const candidateImages = Object.fromEntries(['runtime', 'maintenance'].map(target => [target, installedImage(candidate, target)]));
      const previous = join(candidate.root, 'previous-runtime');
      const built = {};
      if (record.mode === 'docker') {
        const old=record.migrationImageFingerprint && existsSync(previous)
          ? {...record,workDir:previous,sourcesPath:join(previous,'sources.json')} : record;
        const proven = effects.ownedImages(record);
        const before = await effects.imageIds(old);
        for (const target of ['runtime', 'maintenance']) {
          const retained = `${candidate.project}:previous-${target}`;
          const found = await container(record, ['image', 'inspect', retained], { allowCodes: [1] });
          if (found.code !== 0) {
            const current = await container(record, ['image', 'inspect', installedImage(old, target)], { allowCodes: [1] });
            if (current.code === 0) await container(record, ['tag', installedImage(old, target), retained]);
          }
          // A retained copy is proven only when the image it copies already was.
          const tag = `${record.project}:${target}`;
          if (before[tag] && proven[tag] === before[tag]) built[retained] = before[tag];
        }
        // The candidate project name is a random per-build name kept in the private
        // record; its images were built by this update.
        Object.assign(built, Object.fromEntries(Object.entries(await effects.imageIds(candidate, ['runtime', 'maintenance']))
          .map(([tag, id]) => [`${record.project}:${tag.slice(candidate.project.length + 1)}`, id])));
      }
      if (!existsSync(previous)) {
        privateDirectory(record.workDir);
        privateDirectory(candidate.workDir);
        renameSync(record.workDir, previous);
      }
      privateDirectory(previous);
      if (existsSync(candidate.workDir)) {
        if (existsSync(record.workDir)) throw new Error('Both candidate and active runtimes exist after retaining the previous build');
        privateDirectory(candidate.workDir);
        renameSync(candidate.workDir, record.workDir);
      } else privateDirectory(record.workDir);
      if (record.mode === 'docker') {
        for (const target of ['runtime', 'maintenance']) {
          // Keep the legacy publication checkpoint retryable; retire this alias
          // only after the new version is running and readiness has passed.
          await container(candidate, ['tag', candidateImages[target], `${record.project}:${target}`]);
        }
      }
      // A retry can already see the new sources at the canonical path. The retired
      // pinned runtime still needs its own published descriptors to verify its IDs.
      const previousPolicy = record.migrationImageFingerprint
        ? retainedMigrationImages({ ...record, workDir: previous, sourcesPath: join(previous, 'sources.json') }).policy
        : policyHash(readFileSync(record.sourcesPath));
      atomicWriteConfig(record.sourcesPath, readFileSync(candidate.sourcesPath));
      // The new generation was retained before this switch; keep it and the one it replaces.
      if (record.mode === 'docker') pruneGenerations(record.root, [policyHash(readFileSync(record.sourcesPath)), previousPolicy]);
      if (record.mode === 'docker') await effects.recordOwnedImages(record, built);
    },
    /** Current image IDs of this project's tags (only those that exist). */
    async imageIds(record, targets = IMAGE_TARGETS) {
      const images = {};
      for (const target of targets) {
        const tag = `${record.project}:${target}`;
        const found = await container(record, ['image', 'inspect', '--format', '{{.Id}}', installedImage(record, target)], { allowCodes: [1] });
        if (found.code !== 0) continue;
        const id = found.stdout.trim();
        if (/^sha256:[0-9a-f]{64}$/.test(id)) images[tag] = id;
        else if (engineName(record)==='podman' && /^[0-9a-f]{64}$/.test(id)) images[tag] = 'sha256:'+id;
      }
      return images;
    },
    ownedImages(record) {
      const path = join(record.root, OWNED_IMAGES_FILE);
      try { const value = JSON.parse(readFileSync(path, 'utf8')); return value?.schema === 1 && value.images && typeof value.images === 'object' ? value.images : {}; } catch { return {}; }
    },
    /** Add the IDs of images this run built; never adopts a tag it did not produce. */
    async recordOwnedImages(record, built) {
      const path = join(record.root, OWNED_IMAGES_FILE);
      const next = ownedImagesRecord(existsSync(path) ? readFileSync(path, 'utf8') : null, built);
      if (next) atomicWriteConfig(path, next);
    },
    async validateServerBuildState(record) {
      const { validateDockerState, validatePackageState } = await import('./state-validation.mjs');
      if (record.mode === 'docker') return validateDockerState(record, effects);
      validatePackageState(record);
    },
    async discardServerBuild(candidate) {
      if (candidate.mode === 'docker') {
        for (const target of ['runtime', 'maintenance', 'previous-runtime', 'previous-maintenance', ...(candidate.gateway ? ['gateway', 'previous-gateway'] : [])]) {
          const image = `${candidate.project}:${target}`;
          const found = await container(candidate, ['image', 'inspect', image], { allowCodes: [1] });
          if (found.code === 0) await container(candidate, ['image', 'rm', image]);
        }
      }
      privateDirectory(candidate.root);
      rmSync(candidate.root, { recursive: true });
    },
    async serverAccess(record, operation, { output, migrate = false } = {}) {
      if (record.mode === 'docker') {
        // Retained images contain the old helper that discarded CLI errors.
        // Execute the shipped installer helper against the SAME selected image
        // and Compose volume/user/environment contract, without retag/rebuild.
        const diagnosticsUrl = `data:text/javascript;base64,${readFileSync(join(INSTALLER_ASSETS, 'scripts/runtime/diagnostics.mjs')).toString('base64')}`;
        const notificationConfigUrl = `data:text/javascript;base64,${readFileSync(join(INSTALLER_ASSETS, 'scripts/runtime/notification-config.mjs')).toString('base64')}`;
        const helper = `process.argv.splice(1, 0, '/opt/ours/docker/client-setup.mjs');\n` + readFileSync(join(INSTALLER_ASSETS, 'scripts/runtime/client-setup.mjs'), 'utf8')
          .replace("'../maintenance/build-context.mjs'", "'/opt/ours/maintenance/build-context.mjs'")
          .replace("'./diagnostics.mjs'", JSON.stringify(diagnosticsUrl))
          .replace("'./notification-config.mjs'", JSON.stringify(notificationConfigUrl));
        const accessArgs = (...args) => ['--entrypoint', 'node', 'access', '--input-type=module', '-e', helper, '--', ...args];
        if (!output) return compose(record, ['run', '--rm', '--no-deps', '-T', ...accessArgs(operation)], { sensitive: true, env: { OURS_ACCESS_MIGRATE: migrate ? '1' : '0' } });
        privateDirectory(dirname(output));
        if (existsSync(output)) throw new Error('Credential output already exists');
        const name = `${record.project}-issue-${randomUUID()}`;
        const issuedPath = `/var/lib/ours/.issued-${randomUUID()}`;
        const staging = join(dirname(output), `.ours-issued-${randomUUID()}`);
        ensurePrivateDirectory(staging);
        try {
          await compose(record, ['run', '--name', name, '--no-deps', '-T', ...accessArgs('access-issue', issuedPath)], { sensitive: true });
          const file = join(staging, 'credential');
          await container(record, ['cp', `${name}:${issuedPath}`, file], { sensitive: true });
          assertPrivateRegularFile(file, 'issued credential');
          // Exclusive publication never overwrites an unrelated credential.
          writePrivateNew(output, readFileSync(file));
        } finally {
          await compose(record, ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'rm', 'access', '-f', issuedPath], { sensitive: true });
          await container(record, ['rm', '-f', name], { sensitive: true });
          rmSync(staging, { recursive: true, force: true });
        }
        return;
      }
      const options = { env: localEnv(record), sensitive: true };
      if (operation === 'ensure-mcp-profile') {
        const paths = installationPaths(record);
        return effects.run(process.execPath, [join(INSTALLER_ASSETS, 'scripts/runtime/client-setup.mjs'), operation,
          paths.mcp, paths.daemon, String(record.port)], options);
      }
      if (operation !== 'access-issue') return effects.run(bin(record, existsSync(bin(record, 'ours-daemon')) ? 'ours-daemon' : 'ours'), ['config', operation, '--config', record.configPath, ...(operation === 'access-replace' ? ['--confirm'] : migrate ? ['--migrate'] : []), '--json'], options);
      const outputs = output ? [output] : [join(installationPaths(record).daemon, 'daemon-token'), ...['telegram', 'cowork', 'messenger'].map(s => installationPaths(record).credentials[s])];
      for (const path of outputs) await effects.run(bin(record, existsSync(bin(record, 'ours-daemon')) ? 'ours-daemon' : 'ours'), ['config', operation, '--config', record.configPath, '--output', path, ...(output ? [] : ['--replace']), '--json'], options);
    },
    async recordRuntimeBuild(record) {
      if (record.mode === 'docker') return; // Image preparation records its build.
      verifyRuntimeRelease(record.workDir);
      const tree = join(record.workDir, 'dependency-tree.json');
      if (!existsSync(tree)) {
        const result = await effects.run('npm', ['ls', '--omit=dev', '--all', '--json'], { cwd: record.workDir });
        JSON.parse(result.stdout);
        writePrivateNew(tree, result.stdout);
      }
    },
    async recordInstallationBuild(record) {
      if (record.mode === 'docker') return;
      await effects.recordRuntimeBuild(record);
      const paths = installationPaths(record);
      const records = readBuildRecords(record.workDir);
      for (const service of SERVER_SERVICES) {
        const marker = join(paths[service], '.ours-provenance');
        initializeBuildMarker(marker, records);
      }
    },
    async serverMaintenance(record, args) {
      if (!['server', 'daemon', 'telegram', 'cowork', 'messenger'].includes(args.domain) || !['backup', 'restore', 'reset'].includes(args.operation) || (args.domain === 'server' && args.operation === 'reset')) {
        throw new Error('Addressed shared-state maintenance is not yet available');
      }
      const selected = maintenanceServices(record, args.domain);
      if (!selected.length) throw new Error('Selected component is not part of this installation');
      if (args.operation === 'reset' && args.domain === 'daemon') {
        return resetDaemon(record, args, selected);
      }
      if (args.operation==='restore' && ['daemon','server'].includes(args.domain) && readResetRecovery(record)) {
        const condition=readResetRecovery(record);
        const beforeExchange=['prepared','fenced'].includes(condition.phase);
        if (beforeExchange && args.domain!=='daemon') throw new Error('Use server restore daemon LABEL to reconcile the interrupted daemon reset.');
        const actual=await effects.serverLifecycle(record,'status',record.services);
        if (beforeExchange) {
          if (record.mode==='packages') await nativeLifecycle(record,'reset-intent',selected,{effects,localEnv,ownerCommand,bin,actual});
          await effects.withResetDaemon(record,actual,owner=>owner.serverDefaultPrincipal(record));
        }
        await fenceRecoveryWriters(record,selected,actual);
        // A full restore replaces the Messenger store. Its last live binding
        // cannot establish who owns unscoped data in an arbitrary archive.
        record=saveResetRecovery(record,{...condition,phase:'exchanging',verified:{services:[]},
          ...(args.domain==='server' && record.services.includes('messenger')?{messengerRebind:null}:{})});
        await fenceMaintenance(record,args,selected);
        if (orchestratorName(record)==='quadlet') syncQuadletConfiguration(record,effects);
        await runMaintenanceOwner(record,args);
        return recoverDaemon(record,args,selected);
      }
      if (args.operation==='backup' && record.daemonResetRecovery?.verified)
        record=await checkResetLifecycle(record,{backup:true});
      const running = await effects.serverMaintenanceRunning(record, selected);
      await effects.serverLifecycle(record, 'stop', selected, {temporary:true});
      await fenceMaintenance(record,args,selected);
      await runMaintenanceOwner(record,args);
      await effects.serverLifecycle(record, 'start', running, {resume:selected});
    },
    async confirmDockerWritersStopped(record) {
      await requireCleanContainerExit(record, record.services);
    },
    async serverUninstall(record) {
      if (record.buildTransition) throw new Error('Complete retained installation transitions before uninstall');
      if (record.mode === 'docker') {
        await effects.serverLifecycle(record, 'stop');
        await requireCleanContainerExit(record, record.services);
        if (orchestratorName(record) === 'quadlet') await removeQuadletServices(effects,record,record.services,{removeUnits:true});
        else await compose(record, ['rm', '-f', ...record.services]);
      } else await nativeLifecycle(record, 'retire', record.services, { effects, localEnv, ownerCommand, bin });
      effects.out('Managed services removed; installation selection, stored identities, credentials and volumes retained.');
    },
    /**
     * Stop a managed installation's services before its complete removal.
     * Docker writers stop through Compose; containers are removed by project
     * label afterwards. Native services are retired through their owners, which
     * also removes their boot registrations.
     */
    async serverStopForRemoval(record) {
      if (record.mode === 'docker') {
        if (orchestratorName(record) === 'quadlet') {
          await effects.serverLifecycle(record,'stop');
          await removeQuadletServices(effects,record,record.services,{removeUnits:true});
        } else if (existsSync(record.workDir)) await effects.serverLifecycle(record, 'stop');
        return;
      }
      await nativeLifecycle(record, 'retire', record.services, { effects, localEnv, ownerCommand, bin });
    },
    async serverRemoveServices(record, selected) {
      if (record.mode === 'docker') {
        await effects.serverLifecycle(record, 'stop', selected);
        await requireCleanContainerExit(record, selected);
        if (orchestratorName(record) === 'quadlet') await removeQuadletServices(effects,record,selected,{removeUnits:true});
        else await compose(record, ['rm', '-f', ...selected]);
      } else await nativeLifecycle(record, 'retire', selected, { effects, localEnv, ownerCommand, bin });
    },
    async serverMaintenanceRunning(record, selected=record.services) {
      const running=await effects.serverLifecycle(record,'status',selected);
      if(orchestratorName(record)!=='quadlet') return running;
      return [...new Set([...running,...readQuadletIntent(record).resumeRunning.filter(s=>selected.includes(s))])];
    },
    serverBuildResumeSelection(record,selected) {
      return orchestratorName(record)==='quadlet'?quadletResumeSelection(record,selected):selected;
    },
    async serverLifecycle(record, operation, selected = record.services, options = {}) {
      record = buildRuntime(record);
      if (operation === 'start') ({selected,options} = resetResume(record,selected,options));
      if (orchestratorName(record) === 'quadlet') {
        if (operation !== 'start') return quadletLifecycle(effects,record,operation,selected,options);
        if(record.gateway && !retainedMigrationImages(record)?.gateway && (await container(record,['image','inspect',GATEWAY_IMAGE],{allowCodes:[1]})).code===1) await container(record,['pull','--platform','linux/amd64',GATEWAY_IMAGE],{stream:true,timeout:1800000});
        const config=JSON.parse((await compose(record,['--profile','*','config','--format','json'])).stdout);
        const changed=await installQuadletDeployment(effects,record,config);
        if(options.resume) selected=quadletResumeSelection(record,selected);
        await quadletLifecycle(effects,record,operation,selected,{...options,changed});
        if(record.gateway && ['daemon','cowork','gateway'].every(service=>selected.includes(service))) await effects.verifyGateway(record);
        await retireProjectImageTags(effects,record);
        return;
      }
      if (record.mode === 'docker') {
        if (existsSync(record.sourcesPath) && (operation === 'start' || operation === 'stop')) recordComposeIntent(record,operation,selected,options,effects);
        if (operation === 'status') {
          const result = await compose(record, ['ps', '--format', 'json', ...selected]);
          const raw = result.stdout.trim();
          const rows = !raw ? [] : raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').map(line => JSON.parse(line));
          return rows.filter(row => row.State === 'running').map(row => row.Service).filter(s => selected.includes(s));
        }
        if (operation === 'stop') {
          const consumers = selected.filter(s => s !== 'daemon').reverse();
          // Gateways created before stop_signal was set still stop with nginx's
          // SIGQUIT, which waits for open streams beyond the grace period and
          // ends in SIGKILL. SIGTERM is nginx's fast shutdown; it exits cleanly.
          if (consumers.includes('gateway')) await compose(record, ['kill', '-s', 'SIGTERM', 'gateway']);
          if (consumers.length) await compose(record, ['stop', ...consumers]);
          if (selected.includes('daemon')) await compose(record, ['stop', 'daemon']);
          if ((await effects.serverLifecycle(record, 'status', selected)).length) throw new Error('Writers did not stop');
          return;
        }
        if (!options.migration && existsSync(record.workDir)) atomicWriteConfig(join(record.workDir, 'compose.recovery.json'), JSON.stringify(recoveryCompose(record)));
        await reconcileDockerRecovery(record, effects);
        // One line per service while it starts; inside a stage only a failure stays on screen.
        const start = service => activity(effects, `Starting ${service}`, async () => {
          // Gateway has no persistent state. Recreate its network endpoint on each
          // managed start, including retries after an interrupted/failed bind.
          try { await compose(record, ['up', '-d', '--no-build', '--no-deps', ...(service === 'gateway' ? ['--force-recreate'] : []), '--wait', ...(service === 'daemon' ? ['--wait-timeout', String(DAEMON_STARTUP_ENGINE_SECONDS)] : []), service], service === 'daemon' ? {timeout:DAEMON_STARTUP_COMMAND_MS} : undefined); }
          catch (cause) { throw await dockerStartupError(record, service, cause); }
        }, { detail: 'waiting for readiness', done: `${service} ready`, failed: `${service} did not become ready`, quiet: true });
        if (selected.includes('daemon')) await start('daemon');
        const failures = [];
        for (const service of selected.filter(s => s !== 'daemon')) {
          try { await start(service); }
          catch (error) { failures.push({ service, error }); }
        }
        if (!failures.length && record.gateway && ['daemon', 'cowork', 'gateway'].every(service => selected.includes(service))) await effects.verifyGateway(record);
        if (!failures.length) await retireProjectImageTags(effects, record);
        if (failures.length) throw new Error(`Application readiness failed: ${failures.map(f => f.service).join(', ')}. Check the selected application prerequisites.\n${failures.map(f => f.error.message).join('\n\n')}`);
        return;
      }
      const nativeOptions = {effects,localEnv,ownerCommand,bin};
      const condition = readResetRecovery(record);
      if (condition && operation==='stop' && options.temporary) {
        // A disabled or absent registration is itself retained stop intent.
        // Confirm it is still owned and inactive before leaving it in place.
        const stopped=selected.filter(s=>condition.nativeActivation[s]!=='enabled');
        if (stopped.length) {
          const actual=await effects.serverLifecycle(record,'status',stopped);
          await nativeLifecycle(record,'recovery-intent',stopped,{...nativeOptions,actual});
          selected=selected.filter(s=>!stopped.includes(s));
        }
      }
      if (condition && operation==='stop' && !options.temporary) {
        const actual=await effects.serverLifecycle(record,'status',selected);
        const fence=['prepared','fenced'].includes(condition.phase)?'reset-fence':'recovery-fence';
        const activation=await nativeLifecycle(record,fence,selected,{...nativeOptions,actual});
        const retained={...condition.nativeActivation};
        for (const service of selected) retained[service]=activation[service]==='absent'?'absent':'disabled';
        saveResetRecovery(record,{...condition,nativeActivation:retained});
        return;
      }
      if (condition && operation==='start' && !options.resume) {
        const actual=await effects.serverLifecycle(record,'status',selected);
        const activation=await nativeLifecycle(record,'recovery-intent',selected,{...nativeOptions,actual});
        const retained={...condition.nativeActivation};
        for (const service of selected) retained[service]='enabled';
        record=saveResetRecovery(record,{...condition,nativeActivation:retained});
        nativeOptions.enableDisabled=selected.filter(s=>activation[s]==='disabled');
      }
      return nativeLifecycle(record, operation, selected, nativeOptions);
    },
    readManagedClientProfile() {
      const path = join(home, '.ours-client', 'profile.json');
      try { lstatSync(path); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      privateDirectory(dirname(path));
      if (!readHostProfileFile(path)) throw new Error('Managed client profile must contain a complete network profile');
      return JSON.parse(readFileSync(path, 'utf8'));
    },
    async discoverClientProfile(endpoint, credentialPath) {
      const base = serverBase(endpoint);
      const request = path => fetch(`${base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      const discovery = await request('/.well-known/ours');
      if (discovery.ok) return validateGatewayDiscovery(base, await discovery.json(), resolve(credentialPath));
      throw new Error(`Gateway discovery answered HTTP ${discovery.status}; enable the gateway. Direct daemon fallback is not supported.`);
    },
    importClientProfile({ profile, sourcesPath, sources: resolvedSources, integrations, fleetSettingsPath, disableFleetAgentsSetup = false, refresh = false, notificationsProducerPath }) {
      profile = validateGatewayClientProfile(profile);
      const root = join(home, '.ours-client');
      const configPath = join(root, 'profile.json');
      const credentialPath = join(root, 'credential');
      const current = effects.readManagedClientProfile();
      if (current && current.expectedInstanceId !== profile.expectedInstanceId)
        throw new Error('Managed client already selects another server; existing default was not changed');
      assertPrivateRegularFile(profile.credentialPath, 'credential');
      const credential = readFileSync(profile.credentialPath, 'utf8');
      if (!credential.trim()) throw new Error('Client credential is empty');
      // Read every supplied input before any publication. Existing setup settings win on retry.
      const sources = current && !refresh ? null : resolvedSources
        ? Buffer.from(`${JSON.stringify(resolvedSources, null, 2)}\n`)
        : readFileSync(sourcesPath);
      const fleetSettings = (!current || refresh) && fleetSettingsPath ? readFileSync(fleetSettingsPath) : null;
      if (fleetSettings) JSON.parse(fleetSettings.toString());
      let producer = null;
      if (notificationsProducerPath) {
        assertPrivateRegularFile(notificationsProducerPath, 'notification producer credential');
        producer = readFileSync(notificationsProducerPath, 'utf8');
        let bound; try { bound = JSON.parse(producer); } catch { bound = null; }
        if (bound?.schema !== 1 || bound.serverUrl !== profile.serverUrl || bound.expectedInstanceId !== profile.expectedInstanceId || !/^[A-Za-z0-9_-]{32,256}$/.test(bound.token ?? ''))
          throw new Error('Notification producer credential does not match the selected server');
      }
      ensurePrivateDirectory(root);
      // Written before the profile it belongs to is published or changed.
      let notificationsProducerChanged = false;
      if (producer !== null) {
        const producerPath = join(root, 'notifications-producer.json');
        if (!existsSync(producerPath) || readFileSync(producerPath, 'utf8') !== producer) { atomicWriteConfig(producerPath, producer); notificationsProducerChanged = true; }
      }
      if (current && !refresh) {
        assertPrivateRegularFile(credentialPath, 'managed credential');
        if (readFileSync(credentialPath, 'utf8') !== credential) atomicWriteConfig(credentialPath, credential);
        const saved = { ...current, ...profile, credentialPath };
        if (current.endpoint !== saved.endpoint || current.serverUrl !== saved.serverUrl)
          atomicWriteConfig(configPath, JSON.stringify(saved, null, 2) + '\n');
        return { configPath, profile: validateGatewayClientProfile(saved), settings: current.installer, notificationsProducerChanged };
      }
      const settings = { sourcesPath: join(root, 'sources.json'), integrations, ...(disableFleetAgentsSetup ? { disableFleetAgentsSetup: true } : {}) };
      if (fleetSettings) settings.fleetSettingsPath = join(root, 'fleet-settings.json');
      // Publish the profile last: clients cannot select incomplete imported inputs.
      atomicWriteConfig(settings.sourcesPath, sources);
      if (fleetSettings) atomicWriteConfig(settings.fleetSettingsPath, fleetSettings);
      atomicWriteConfig(credentialPath, credential);
      const saved = { ...profile, credentialPath, installer: settings };
      atomicWriteConfig(configPath, JSON.stringify(saved, null, 2) + '\n');
      return { configPath, profile: validateHostProfile(saved), settings, notificationsProducerChanged };
    },
    async qualifyInstalledGatewayClient(profile) {
      if (!profile.installer?.integrations?.includes('fleet')) return;
      let info;
      try { info = JSON.parse((await effects.run('ours-fleet', ['version', '--json'])).stdout); } catch {}
      if (!Array.isArray(info?.capabilities) || !info.capabilities.includes('cowork.http-management-v1'))
        throw new Error('Installed Fleet does not support gateway HTTP management; upgrade Fleet before gateway-enable');
    },
    async qualifyGatewayClient({ profile, sourcesPath, sources, integrations, refresh = false }) {
      if (!profile.serverUrl || !integrations.includes('fleet')) return;
      // Acquire into the retained package cache without publishing a profile,
      // credential, native command, or integration. Normal acquisition rechecks it.
      const staging = mkdtempSync(join(home, '.ours-gateway-client-'));
      try {
        const stagedSources = join(staging, 'sources.json');
        writeFileSync(stagedSources, sources ? JSON.stringify(sources, null, 2) + '\n' : readFileSync(sourcesPath), { mode: 0o600 });
        await effects.acquireClientPackages(join(home, '.ours-client/profile.json'), stagedSources, integrations,
          { refresh, gatewayServerUrl: profile.serverUrl, qualifyOnly: true });
      } finally { rmSync(staging, { recursive: true, force: true }); }
    },
    async acquireClientPackages(configPath, sourcesPath, integrations, { refresh = false, hostCliOnly = false, gatewayServerUrl, qualifyOnly = false } = {}) {
      const manifest = JSON.parse(readFileSync(sourcesPath, 'utf8'));
      // Every client installation includes the native CLI and its SDK dependency.
      const selected = clientPackageNames(integrations);
      const packages = selectSourcePackages(manifest, 'client', selected);
      const selectionKey = JSON.stringify([hostCliOnly ? 'host-cli-private-v1' : 'host-cli-v1', configPath, selected, ...(hostCliOnly ? [manifest] : []), ...(refresh ? [manifest, integrations] : [])]);
      const root = join(home, '.ours-client-install', createHash('sha256').update(selectionKey).digest('hex').slice(0, 16));
      const hasGit = Object.values(packages).some(selection => selection.source);
      await effects.run('npm', ['--version']);
      if (hasGit) {
        for (const command of ['python3', 'git', 'make', 'cc']) await effects.run(command, ['--version']);
      }
      // This directory retains active executables, not disposable download cache.
      ensurePrivateDirectory(join(home, '.ours-client-install'));
      ensurePrivateDirectory(root);
      // Record which installation this acquisition serves, for complete removal.
      let owner = null;
      try { owner = readHostProfileFile(configPath)?.expectedInstanceId ?? null; } catch { /* not yet imported */ }
      const ownersPath = join(root, OWNERS_FILE);
      try {
        const ownerRecord = owner ? addOwner(existsSync(ownersPath) ? readFileSync(ownersPath, 'utf8') : null, owner) : null;
        if (ownerRecord) atomicWriteConfig(ownersPath, ownerRecord);
      } catch (error) { effects.out?.(`! ${error.message}; complete removal will leave ${root} in place and say so.`); }
      const retained = join(root, 'sources.json');
      const bytes = readFileSync(sourcesPath);
      if (!existsSync(retained)) writePrivateNew(retained, bytes);
      else if (!readFileSync(retained).equals(bytes)) throw new Error('Client installation has another exact source selection; select a distinct client profile');
      const selectionPath = join(root, 'integrations.json');
      const selectionBytes = JSON.stringify(integrations);
      if (existsSync(selectionPath) && readFileSync(selectionPath, 'utf8') !== selectionBytes) throw new Error('Client installation has another integration selection; retain its settings or select a distinct profile');
      if (!existsSync(selectionPath)) writePrivateNew(selectionPath, selectionBytes);
      const installPackages = () => effects.run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { stream: true, cwd: root });
      if (!existsSync(join(root, '.packages-ready'))) {
        if (hasGit) {
          const sourceRoot = join(root, `build-${randomUUID()}`);
          ensurePrivateDirectory(sourceRoot);
          try {
            await effects.run(process.execPath, [join(INSTALLER_ASSETS, 'scripts/build/build.mjs')], { stream: true, cwd: root, env: { OURS_BUILD_ROOT: root, OURS_SOURCE_ROOT: sourceRoot, OURS_BUILD_PACKAGES: selected.join(',') } });
          } finally { rmSync(sourceRoot, { recursive: true, force: true }); }
        } else {
          writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ours-native-clients', private: true, overrides: selectedDependencyOverrides(packages, manifest.release?.channel), dependencies: Object.fromEntries(Object.entries(packages).map(([name, selection]) => [name, selection.version])) }), { mode: 0o600 });
        }
        await installPackages();
        verifyReleaseGraph(root, manifest, { requiredPackages: Object.keys(packages) });
        writePrivateNew(join(root, '.packages-ready'), 'ready\n');
      }
      verifyReleaseGraph(root, manifest, { requiredPackages: Object.keys(packages) });
      const release = releaseBinding(manifest);
      const requiresAssistantMigration = selected.includes('fleet') && release?.channel === 'nightly'
        && release.installerVersion === effects.version;
      const requiresGatewayManagement = selected.includes('fleet') && (gatewayServerUrl || readHostProfileFile(configPath)?.serverUrl);
      if (requiresAssistantMigration || requiresGatewayManagement) {
        let info;
        try { info = JSON.parse(readFileSync(join(root, 'node_modules/@ours.network/fleet/dist/build-info.json'), 'utf8')); } catch {}
        const capabilities = Array.isArray(info?.capabilities) ? info.capabilities : [];
        if (requiresGatewayManagement && !capabilities.includes('cowork.http-management-v1'))
          throw new Error('Selected Fleet artifact does not support gateway HTTP management; select a compatible client release');
        if (requiresAssistantMigration && !capabilities.includes(ASSISTANT_MIGRATION_CAPABILITY))
          throw new Error('Selected Fleet artifact does not support the Assistant migration');
      }
      if (qualifyOnly) return;
      // Also on a repeated run: an earlier one may have accepted Codex without its program.
      const codexProgram = selected.includes('fleet') ? await ensureCodexProgram(effects, root, { reinstall: installPackages }) : 'absent';
      verifyReleaseGraph(root, manifest, { requiredPackages: Object.keys(packages) });
      const cliPolicy = hostCliOnly ? null : hostCliPolicy(manifest);
      // Local acquisition alone does not publish native commands. Use the user's
      // configured npm prefix and retained dependency closure, including on retry.
      for (const name of selected.filter(name => name === 'fleet' || name === 'codex')) {
        await effects.run('npm', ['install', '--global', '--install-links=false', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(root, 'node_modules', '@ours.network', name)]);
      }
      let cliBin = join(root, 'node_modules/.bin/ours');
      if (cliPolicy) {
        const cliSources = join(root, 'host-cli-sources.json');
        const cliBytes = JSON.stringify(cliPolicy, null, 2) + '\n';
        if (!existsSync(cliSources)) writePrivateNew(cliSources, cliBytes);
        else if (readFileSync(cliSources, 'utf8') !== cliBytes) throw new Error('Retained host CLI source selection differs');
        const acquired = await effects.acquireClientPackages(configPath, cliSources, [], { refresh, hostCliOnly: true });
        cliBin = acquired.cliBin;
      } else {
        // Publish last so optional integration installation cannot downgrade ours.
        await publishClientCli(effects, join(root, 'node_modules', '@ours.network/cli'), { policy: manifest, isolated: hostCliOnly });
      }
      const localPackages = Object.fromEntries(integrations.filter(n => n !== 'fleet').map(name => [name, join(root, 'node_modules', '@ours.network', name)]));
      return { localPackages, packages: {}, cliBin, fleetBin: selected.includes('fleet') ? join(root, 'node_modules/.bin/ours-fleet') : null,
        requiresAssistantMigration, codexProgram };
    },
    /** Capability tokens the given Fleet executable reports for itself; [] when it reports none. */
    async fleetCapabilities(fleetBin, env = null) {
      try {
        const capabilities = JSON.parse((await effects.run(fleetBin, ['version', '--json'], { env })).stdout).capabilities;
        return Array.isArray(capabilities) ? capabilities.filter(item => typeof item === 'string') : [];
      } catch { return []; }
    },
    async prepareClientMarketplace(name, packagePath) {
      const acquisitionRoot = dirname(dirname(dirname(packagePath)));
      const sourcePath = join(acquisitionRoot, 'sources.json');
      const policy = existsSync(sourcePath) ? JSON.parse(readFileSync(sourcePath, 'utf8')) : {}; // Retained pre-release client acquisitions.
      const release = releaseBinding(policy);
      const integrationsPath = join(acquisitionRoot, 'integrations.json');
      const integrations = existsSync(integrationsPath) ? JSON.parse(readFileSync(integrationsPath, 'utf8')) : null;
      const requiredPackages = integrations ? clientSourceNames(policy, clientPackageNames(integrations)) : Object.keys(policy.packages ?? {});
      verifyReleaseGraph(acquisitionRoot, policy, { requiredPackages });
      const root = join(acquisitionRoot, 'marketplaces', name);
      const plugin = join(root, 'plugins', 'ours');
      if (!existsSync(plugin)) {
        mkdirSync(dirname(plugin), { recursive: true, mode: 0o700 });
        cpSync(packagePath, plugin, { recursive: true });
        const manifestPath = join(plugin, 'package.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        for (const dependency of release ? [] : ['sdk', 'cli', 'mcp']) {
          const name = `@ours.network/${dependency}`;
          if (manifest.dependencies?.[name]) manifest.dependencies[name] = `file:${join(dirname(packagePath), dependency)}`;
        }
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      }
      if (release && JSON.stringify(JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))) !== JSON.stringify(JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8')))) {
        throw new Error('Marketplace package differs from verified release acquisition');
      }
      // Native caches copy plugin contents; local SDK/CLI dependencies must not
      // remain links to acquisition paths. Repeating setup also repairs an interrupted install.
      await effects.run('npm', ['install', '--install-links', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: plugin });
      verifyReleaseGraph(plugin, policy);
      const value = name === 'codex'
        ? { name: 'ours-codex-marketplace', plugins: [{ name: 'ours', source: { source: 'local', path: './plugins/ours' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }] }
        : { name: 'ours.network', owner: { name: 'Adapt Toolkit' }, plugins: [{ name: 'ours', source: './plugins/ours' }] };
      const manifestPath = name === 'codex' ? join(root, '.agents/plugins/marketplace.json') : join(root, '.claude-plugin/marketplace.json');
      effects.writeJson(manifestPath, JSON.stringify(value, null, 2) + '\n');
      return root;
    },

  };
}

async function nativeLifecycle(record, operation, selected, { effects, localEnv, ownerCommand, bin, actual, previousMessenger, enableDisabled=[] }) {
  const linux = effects.platform.platform === 'linux';
  const daemonState = installationPaths(record).daemon;
  const daemonService = linux ? unitNameForStateDir(daemonState) : launchdLabelForStateDir(daemonState);
  if (!daemonService.ok) throw new Error('Cannot derive selected daemon service');
  const messenger = messengerServicePlan(record, effects.platform.platform, effects.home, bin(record, 'ours-messenger-server'), localEnv(record, 'messenger'), process.getuid());
  const plans = {
    daemon: {
      name: linux ? daemonService.unit : daemonService.label,
      path: linux
        ? join(effects.home, '.config/systemd/user', daemonService.unit)
        : join(effects.home, 'Library/LaunchAgents', `${daemonService.label}.plist`),
    },
    telegram: { name: linux ? 'ours-telegram.service' : 'solutions.adaptframework.ours-telegram', state: installationPaths(record).telegram },
    cowork: { name: linux ? 'ours-cowork.service' : 'network.ours.cowork', state: installationPaths(record).cowork },
    messenger,
  };
  for (const [service, plan] of Object.entries(plans)) {
    plan.path ??= linux ? join(effects.home, '.config/systemd/user', plan.name) : join(effects.home, 'Library/LaunchAgents', `${plan.name}.plist`);
    if (service === 'daemon') continue;
    if (existsSync(plan.path)) {
      const text = readFileSync(plan.path, 'utf8');
      if (service === 'messenger' ? !text.includes(messenger.marker) : consumerServiceState(text, service, effects.platform.platform) !== plan.state) throw new Error(`Refusing unrelated existing ${service} service: ${plan.path}`);
    }
  }
  if (operation==='rebind-messenger') {
    // An intentionally disabled manager file still carries the old identity.
    // Replace only our exact old generated definition and keep it disabled.
    if (!existsSync(messenger.path)) return;
    const former={...record,messengerIdentity:previousMessenger};
    const before=messengerServicePlan(former,effects.platform.platform,effects.home,bin(former,'ours-messenger-server'),localEnv(former,'messenger'),process.getuid());
    const text=readFileSync(messenger.path,'utf8');
    if (previousMessenger===record.messengerIdentity && text===messenger.text) return;
    if (text!==messenger.text) {
      if (text!==before.text) throw new Error('Cannot rebind modified native Messenger definition. Restore the owned service configuration before retrying.');
      atomicWriteConfig(messenger.path,messenger.text);
    }
    if (linux) await effects.run('systemctl',['--user','daemon-reload']);
    return;
  }
  if (['reset-intent','reset-fence','recovery-fence','recovery-intent'].includes(operation)) {
    const activation = {}, inspected = {};
    const saved = readResetRecovery(record);
    const cleanExit = fields => fields.ActiveState==='inactive' && /^[1-9][0-9]*$/.test(fields.ExecMainPID) &&
      fields.ExecMainCode==='1' && fields.ExecMainStatus==='0' && fields.Result==='success';
    const managerState = async name => {
      const fields = ['LoadState','UnitFileState','FragmentPath','DropInPaths','ActiveState','MainPID','ExecMainPID','ExecMainCode','ExecMainStatus','Result'];
      const result = await effects.run('systemctl',['--user','show',name,...fields.flatMap(p=>['-p',p])],{allowCodes:[4]});
      return Object.fromEntries(result.stdout.trim().split('\n').map(l=>l.split(/=(.*)/s).slice(0,2)));
    };
    for (const service of selected) {
      const {name,path} = plans[service];
      const exists = existsSync(path), running = actual.includes(service);
      const refuse = () => { throw new Error('Cannot prove the native '+service+' manager registration and stop intent. Reconcile its service registration before daemon reset.'); };
      if (exists && (realpathSync(path)!==path || !lstatSync(path).isFile() || lstatSync(path).uid!==process.getuid())) refuse();
      if (linux) {
        const fields = inspected[service] = await managerState(name);
        if (exists && (fields.LoadState!=='loaded' || fields.FragmentPath!==path || fields.DropInPaths || !['enabled','disabled'].includes(fields.UnitFileState))) refuse();
        if (!exists && fields.LoadState!=='not-found') refuse();
        if ((exists && fields.ActiveState!==(running?'active':'inactive')) || (!exists && running)) refuse();
        activation[service]=exists?fields.UnitFileState:'absent';
      } else {
        const found=await effects.run('launchctl',['print',`gui/${process.getuid()}/${name}`],{allowCodes:[113]});
        if (exists ? found.code!==0 || !found.stdout.split('\n').some(l=>l.trim()==='path = '+path) : found.code!==113) refuse();
        if (running) throw new Error('Cannot prove a clean writer exit after launchd bootout. Preserve a server backup; daemon reset requires a manager with verifiable termination evidence.');
        activation[service]=exists?'enabled':'absent';
      }
      if (service==='daemon' && exists) {
        const result = await ownerCommand(record,'daemon','uninstall-service',{dryRun:true});
        const proof = JSON.parse(result.stdout);
        if (!proof.dryRun || proof.action!=='uninstall' || proof.conflict || !proof.changed ||
            proof.serviceFile!==path || proof.stateDir!==daemonState || proof.unitName!==name) refuse();
      }
      const prior = saved?.nativeActivation[service];
      if (!prior) {
        if ((activation[service]==='enabled')!==running) refuse();
      } else if (prior==='enabled' && ['recovery-fence','recovery-intent'].includes(operation)) {
        // Reset already retired blocked units. A remaining disabled unit may
        // be an interrupted subsequent fence; require the clean writer exit.
        if (exists && !running && (!linux || !cleanExit(inspected[service]))) refuse();
      } else if (prior==='enabled') {
        // Prepared writers may have been disabled or stopped in the previous
        // attempt. Only the durable clean fence permits an absent registration.
        if (saved.phase==='fenced' ? running || activation[service]==='enabled' : !exists) refuse();
        if (saved.phase==='prepared' && !running && (!linux || !cleanExit(inspected[service])))
          throw new Error('Unproven clean termination for native '+service+' after interrupted shutdown. Inspect the manager exit result before retrying.');
      } else if (activation[service]!==prior || running) refuse();
    }
    if (['reset-fence','recovery-fence'].includes(operation)) {
      for (const service of [...selected].reverse().filter(s=>saved.nativeActivation[s]==='enabled' && activation[s]!=='absent')) {
        const {name,path}=plans[service], before=inspected[service];
        const pid=before.ActiveState==='active'?before.MainPID:before.ExecMainPID;
        if (!/^[1-9][0-9]*$/.test(pid)) throw new Error('Cannot verify native writer PID for clean shutdown: '+service);
        if (before.UnitFileState==='enabled') await effects.run('systemctl',['--user','disable',name]);
        if (before.ActiveState==='active') await effects.run('systemctl',['--user','stop',name]);
        const after=await managerState(name);
        if (after.LoadState!=='loaded' || after.FragmentPath!==path || after.DropInPaths || after.UnitFileState!=='disabled' ||
            after.ExecMainPID!==pid || !cleanExit(after))
          throw new Error('Unproven clean termination for native '+service+'. Inspect its service result and preserve its backup before retrying daemon reset.');
      }
      if ((await nativeLifecycle(record,'status',selected,{effects,localEnv,ownerCommand,bin})).length)
        throw new Error('Native writer still active; daemon reset refused.');
    }
    return activation;
  }
  const manager = async (service, op) => {
    const plan = plans[service];
    if (!existsSync(plan.path)) return;
    if (linux) return effects.run('systemctl', ['--user', op, plan.name]);
    if (op === 'stop') {
      const found = await effects.run('launchctl', ['print', `gui/${process.getuid()}/${plan.name}`], { allowCodes: [113] });
      if (found.code === 0) await effects.run('launchctl', ['bootout', `gui/${process.getuid()}`, plan.path]);
    } else {
      const found = await effects.run('launchctl', ['print', `gui/${process.getuid()}/${plan.name}`], { allowCodes: [113] });
      if (found.code !== 0) await effects.run('launchctl', ['bootstrap', `gui/${process.getuid()}`, plan.path]);
      await effects.run('launchctl', ['kickstart', `gui/${process.getuid()}/${plan.name}`]);
    }
  };
  const health = async service => {
    if (service === 'daemon') {
      const profilePath = join(installationPaths(record).mcp, 'profile.json');
      await effects.verifyHostProfile(profilePath);
      return;
    }
    if (service === 'cowork') { await ownerCommand(record, service, 'status'); return; }
    const endpoint = { telegram: 'http://127.0.0.1:3051/health', messenger: `http://127.0.0.1:${record.messengerPort}/api/healthz` }[service];
    const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`${service} health check failed`);
  };
  if (operation === 'status') {
    const running = [];
    for (const service of selected) {
      if (service === 'messenger') {
        if (!existsSync(messenger.path)) continue;
        const result = linux ? await effects.run('systemctl', ['--user', 'is-active', messenger.name], { allowCodes: [3, 4] }) : await effects.run('launchctl', ['print', `${messenger.domain}/${messenger.name}`], { allowCodes: [113] });
        if (result.code === 0 && (linux || /pid = \d+/.test(result.stdout))) running.push(service);
      } else {
        const result = await ownerCommand(record, service, 'status', { allowCodes: service === 'daemon' ? [3] : service === 'cowork' ? [6] : [1] });
        if (result.code === 0) running.push(service);
      }
    }
    return running;
  }
  if (operation === 'stop' || operation === 'retire') {
    for (const service of [...selected].reverse()) {
      if (operation === 'retire' && linux && service !== 'daemon' && existsSync(plans[service].path)) {
        await effects.run('systemctl', ['--user', 'disable', plans[service].name]);
      }
      if (service !== 'daemon') await manager(service, 'stop');
      else await ownerCommand(record, service, 'uninstall-service');
      if (service !== 'messenger') await ownerCommand(record, service, 'stop');
      if (service === 'daemon') {
        const stateDir = installationPaths(record).daemon;
        const derived = linux ? unitNameForStateDir(stateDir) : launchdLabelForStateDir(stateDir);
        if (!derived.ok) throw new Error('Cannot verify selected daemon service shutdown');
        const observed = linux
          ? await effects.run('systemctl', ['--user', 'is-active', derived.unit], { allowCodes: [3, 4] })
          : await effects.run('launchctl', ['print', `gui/${process.getuid()}/${derived.label}`], { allowCodes: [113] });
        if (observed.code === 0) throw new Error('Selected daemon service is still loaded or active; authority operation refused');
      }
    }
    if ((await nativeLifecycle(record, 'status', selected, { effects, localEnv, ownerCommand, bin })).length) throw new Error('Selected writers did not stop');
    if (operation === 'retire') {
      // Daemon registration removal belongs to its existing uninstall-service command.
      // Consumer definitions were checked against this installation before any stop.
      for (const service of selected.filter(service => service !== 'daemon')) {
        rmSync(plans[service].path, { force: true });
      }
      if (linux) await effects.run('systemctl', ['--user', 'daemon-reload']);
    }
    return;
  }
  const failures = [];
  for (const service of selected) {
    try {
      if (linux && enableDisabled.includes(service)) await effects.run('systemctl',['--user','enable',plans[service].name]);
      if (service === 'messenger') {
        if (!existsSync(messenger.path)) {
          mkdirSync(dirname(messenger.path), { recursive: true });
          writePrivateNew(messenger.path, messenger.text);
          if (linux) {
            await effects.run('systemctl', ['--user', 'daemon-reload']);
            await effects.run('systemctl', ['--user', 'enable', messenger.name]);
          }
        }
        await manager(service, 'start');
      } else if (service === 'daemon') {
        // The daemon's own service definition carries no principal name. Its first start, which creates
        // the principal, therefore runs outside the service, with the chosen name in its environment.
        if (record.principalName && !existsSync(join(daemonState, 'principals.json'))) {
          await ownerCommand(record, service, 'start');
          await ownerCommand(record, service, 'stop');
        }
        await ownerCommand(record, service, 'install-service');
        await manager(service, 'start');
      } else if (!existsSync(plans[service].path)) {
        await ownerCommand(record, service, 'install-service');
      } else await manager(service, 'start');
      let ready = false;
      // Restoring existing identities can take longer than 30 seconds.
      const readinessDeadline = Date.now() + 120_000;
      while (Date.now() < readinessDeadline) {
        try { await health(service); ready = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
      }
      if (!ready) throw new Error('Application is not ready');
    } catch {
      if (service === 'daemon') throw new Error('Daemon API is not ready; consumers were not started');
      failures.push(service);
    }
  }
  if (failures.length) throw new Error(`Application readiness failed: ${failures.join(', ')}. Check the selected application prerequisites.`);
}
