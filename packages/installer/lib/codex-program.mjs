/**
 * The Codex program is an optional npm package per computer type. When its download fails, `npm install`
 * still succeeds and leaves Codex without a program, so check that the program really starts.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';

const START_LIMIT_MS = 60_000;
const ADAPTER = '@agentclientprotocol/codex-acp/package.json';
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

/** The Codex that Fleet installed in `root` starts, or null when this Fleet does not bring one. */
function fleetCodex(root) {
  try {
    const fleet = realpathSync(join(root, 'node_modules/@ours.network/fleet/package.json'));
    const manifestPath = createRequire(createRequire(fleet).resolve(ADAPTER)).resolve('@openai/codex/package.json');
    // Node also looks in the folders above; only this installation's own packages are ours to repair.
    if (!manifestPath.startsWith(realpathSync(root) + sep)) return null;
    return { manifestPath, entry: join(dirname(manifestPath), 'bin/codex.js'), programs: readJson(manifestPath).optionalDependencies ?? {} };
  } catch { return null; }
}

/** 'ready', 'broken' (missing or cannot start) or 'slow' (it started, but gave no answer in time). */
async function tryCodex(effects, root, codex) {
  // Codex creates files in its home even for --version; keep them out of the user's own Codex home.
  const codexHome = mkdtempSync(join(root, '.codex-check-'));
  try {
    const result = await effects.run(process.execPath, [codex.entry, '--version'], { env: { CODEX_HOME: codexHome }, timeout: START_LIMIT_MS });
    return /\d+\.\d+\.\d+/.test(result?.stdout ?? '') ? 'ready' : 'broken';
  } catch (error) { return error?.code === 'ETIMEDOUT' ? 'slow' : 'broken'; }
  finally { rmSync(codexHome, { recursive: true, force: true }); }
}

/**
 * Check the program and repeat its installation once when it is missing or cannot start.
 * Never fails the installation: everything except Codex agents works without it.
 */
export async function ensureCodexProgram(effects, root, { platform = process.platform, arch = process.arch, reinstall }) {
  const codex = fleetCodex(root);
  if (!codex || !Object.keys(codex.programs).length) return 'absent';
  const name = `@openai/codex-${platform}-${arch}`;
  if (!Object.hasOwn(codex.programs, name)) return 'unsupported';
  const first = await tryCodex(effects, root, codex);
  if (first !== 'broken') return first;
  effects.out?.('The Codex program for this computer is missing or cannot start. Installing it again…');
  // npm repairs a missing package, but takes a damaged one for complete while its folder exists.
  for (const modules of [join(dirname(codex.manifestPath), 'node_modules'), dirname(dirname(dirname(codex.manifestPath)))]) {
    const installed = join(modules, name);
    if (existsSync(installed)) rmSync(installed, { recursive: true, force: true });
  }
  try { await reinstall(); } catch { return 'broken'; }
  return tryCodex(effects, root, codex);
}

/** What the person has to know at the end of the installation; null when there is nothing to say. */
export function codexProgramNote(state) {
  if (state === 'broken') return 'Codex is not ready: its program for this computer is missing or cannot start, also after installing it again. Everything else works. Check the internet connection and run the same setup command again.';
  if (state === 'slow') return 'Codex is not confirmed: its program did not answer within a minute. Everything else works. Run `ours-fleet doctor --harness codex` later to check it.';
  if (state === 'unsupported') return 'Codex has no program for this type of computer, so agents here cannot use Codex. Everything else works.';
  return null;
}
