#!/usr/bin/env node

import { readFileSync } from 'node:fs';

import { realEffects } from './lib/effects.mjs';
import { runUninstall } from './lib/orchestrate-uninstall.mjs';
import { closeSync, makeWriter, openTty } from './lib/ui.mjs';

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const ttyFd = openTty();
let effects;

try {
  const code = await runUninstall(process.argv.slice(2), (effects = realEffects({
    write: makeWriter(ttyFd),
    ttyFd,
    env: process.env,
    version,
  })));
  process.exitCode = code;
} catch (error) {
  effects?.closeReporter?.();
  process.stderr.write(`ours-uninstall: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  effects?.closeReporter?.();
  if (ttyFd != null) {
    try { closeSync(ttyFd); } catch { /* already closed */ }
  }
}
