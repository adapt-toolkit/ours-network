import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { linuxFleetWorkerProcesses } from '../lib/fleet-legacy-workers.mjs';

test('reads Fleet writer bindings from owned process argv without exporting unrelated environment', t => {
  const root = mkdtempSync(join(tmpdir(), 'ours-legacy-proc-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const uid = process.getuid();
  const cwd = join(root, 'working files');
  const script = join(root, 'node_modules/@ours.network/fleet/dist/cli.js');
  const symlink = join(root, 'ours-fleet');
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(cwd);
  writeFileSync(script, '');
  symlinkSync(script, symlink);
  const environment = [`HOME=${cwd}`, 'OURS_CONFIG=/private/profile.json', 'TOKEN=irrelevant'];
  const argv = ['/usr/bin/node', symlink, 'task', '_layout', 'task1', 'deploy', '--operation-id', 'op1', '-c', 'fleet.yaml'];
  const add = (pid, args) => {
    const processDir = join(root, pid);
    mkdirSync(processDir);
    writeFileSync(join(processDir, 'cmdline'), args.join('\0') + '\0');
    writeFileSync(join(processDir, 'environ'), environment.join('\0') + '\0');
    symlinkSync(cwd, join(processDir, 'cwd'));
  };
  add('123', argv);
  add('124', ['/usr/bin/node', '/other/program.js', ...argv.slice(2)]);
  add('125', ['/usr/bin/node', symlink, 'task', 'ls']);
  assert.deepEqual(linuxFleetWorkerProcesses(uid, root), [{ pid: 123, argv, environment: environment.slice(0, 2), cwd }]);
  assert.deepEqual(linuxFleetWorkerProcesses(uid + 1, root), []);
});
