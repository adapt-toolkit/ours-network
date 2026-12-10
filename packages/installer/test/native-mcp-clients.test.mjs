// Opt-in real harness parsing in temporary homes; never reads installed user configuration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareNativeMcp } from '../lib/native-mcp.mjs';

for (const harness of ['claude', 'codex']) {
  const executable = process.env[`OURS_INSTALLER_TEST_${harness.toUpperCase()}`];
  test(`real ${harness} reads installer registration from an isolated custom home across upgrade`, { skip: !executable }, () => {
    assert.ok(isAbsolute(executable));
    const root = mkdtempSync(join(tmpdir(), 'installer-native-mcp-'));
    const env = { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: join(root, 'claude space'), CODEX_HOME: join(root, 'codex space'), XDG_CONFIG_HOME: join(root, 'xdg'), MISE_CONFIG_DIR: join(root, 'mise'), MISE_DATA_DIR: join(root, 'mise-data'), MISE_CONFIG_FILE: join(root, 'mise.toml') };
    const write = (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t, { mode: 0o600 }); };
    const effects = { home: root, env, readText: p => existsSync(p) ? readFileSync(p, 'utf8') : null, writeJson: write, writeText: write };
    try {
      for (const generation of ['one', 'two']) {
        const fleetEntry = join(root, `generation ${generation}`, 'fleet.js');
        prepareNativeMcp(effects, { selected: [harness], fleetEntry, configPath: join(root, 'profile space.json') })();
        const output = execFileSync(executable, ['mcp', 'get', 'ours-fleet', ...(harness === 'codex' ? ['--json'] : [])], { env, cwd: root, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
        if (harness === 'codex') {
          const server = JSON.parse(output).transport;
          assert.equal(server.command, process.execPath); assert.deepEqual(server.args, [fleetEntry, 'participation', 'mcp']);
          assert.equal(server.env.OURS_CONFIG, join(root, 'profile space.json'));
          if (generation === 'one') {
            // Actual Codex edits TOML above the trailing managed END comment.
            for (const name of ['old', 'new']) {
              const market = join(root, name, '.agents/plugins');
              mkdirSync(market, { recursive: true });
              writeFileSync(join(market, 'marketplace.json'), JSON.stringify({name:'ours-codex-marketplace',plugins:[]}));
            }
            for (const args of [['add',join(root,'old')],['remove','ours-codex-marketplace'],['add',join(root,'new')]])
              execFileSync(executable, ['plugin','marketplace',...args], {env,cwd:root,timeout:15_000,stdio:['ignore','pipe','pipe']});
            const changed = readFileSync(join(env.CODEX_HOME,'config.toml'),'utf8');
            assert.ok(changed.indexOf('[marketplaces.ours-codex-marketplace]') < changed.indexOf('# <<< ours.network native Fleet MCP'));
          } else {
            const changed = readFileSync(join(env.CODEX_HOME,'config.toml'),'utf8');
            assert.ok(changed.includes('[marketplaces.ours-codex-marketplace]'));
            assert.ok(changed.includes(join(root,'new')));
          }
        } else {
          assert.ok(output.includes(fleetEntry), output); assert.ok(output.includes('participation mcp'), output);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
