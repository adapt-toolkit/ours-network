import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'jsonc-parser';
import { prepareNativeMcp, nativeMcpPaths, nativeMcpRecordPath, readNativeMcpRecord, removeNativeMcp } from '../lib/native-mcp.mjs';
import { executeRemoval } from '../lib/removal.mjs';
import { planRemoval } from '../lib/removal-plan.mjs';

function fixture() {
  const files = new Map(), writes = [];
  const effects = { home: '/home/user', env: { CLAUDE_CONFIG_DIR: '/private/claude space', CODEX_HOME: '/private/codex space' },
    out: () => {},
    readText: p => files.get(p) ?? null,
    writeJson: (p, text) => { files.set(p, text); writes.push(p); },
    writeText: (p, text) => { files.set(p, text); writes.push(p); },
  };
  const paths = nativeMcpPaths(effects.home, effects.env);
  files.set(paths.claude, '// credentials and other servers stay\n{"token":"keep","mcpServers":{"ours":{"command":"ours-mcp"},"custom":{"url":"https://example.test"}}}\n');
  files.set(paths.codex, 'model = "keep"\n[mcp_servers.ours]\ncommand = "ours-mcp"\n[mcp_servers.custom]\nurl = "https://example.test"\n');
  const install = (fleetEntry = '/generation one/fleet/dist/cli.js', selected = ['claude', 'codex']) => prepareNativeMcp(effects, { selected, fleetEntry, configPath: '/private/profile space.json' })();
  return { files, writes, effects, paths, install };
}
test('registers both clients with absolute selected runtime/profile; preserves ordinary ours, custom settings and credentials', () => {
  const f = fixture(); f.install();
  const claude = parse(f.files.get(f.paths.claude));
  assert.equal(claude.token, 'keep'); assert.match(f.files.get(f.paths.claude), /^\/\/ credentials/);
  assert.deepEqual(claude.mcpServers.ours, { command: 'ours-mcp' });
  assert.deepEqual(claude.mcpServers.custom, { url: 'https://example.test' });
  assert.deepEqual(claude.mcpServers['ours-fleet'], { type: 'stdio', command: process.execPath, args: ['/generation one/fleet/dist/cli.js', 'participation', 'mcp'], env: { OURS_CONFIG: '/private/profile space.json' } });
  const codex = f.files.get(f.paths.codex);
  assert.match(codex, /^model = "keep"\n\[mcp_servers.ours\]/);
  assert.match(codex, /\[mcp_servers.custom\]/); assert.match(codex, /\[mcp_servers.ours-fleet.env\]\nOURS_CONFIG = "\/private\/profile space.json"/);
});
test('rerun is idempotent and generation update replaces only owned entries; removal retains preexisting files', async () => {
  const f = fixture(), before = new Map(f.files); f.install();
  const first = new Map(f.files); f.install();
  assert.equal(f.files.get(f.paths.claude), first.get(f.paths.claude)); assert.equal(f.files.get(f.paths.codex), first.get(f.paths.codex));
  f.install('/generation two/fleet/dist/cli.js');
  for (const p of Object.values(f.paths)) { assert.ok(f.files.get(p).includes('generation two')); assert.ok(!f.files.get(p).includes('generation one')); }
  const record = readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home)));
  const steps = record.registrations.map((registration, i) => ({ id: `mcp${i}`, type: 'native-mcp', registration }));
  const result = await executeRemoval({ steps }, f.effects);
  assert.ok([...result.values()].every(r => r.state === 'done'));
  assert.deepEqual(parse(f.files.get(f.paths.claude)), parse(before.get(f.paths.claude)));
  assert.equal(f.files.get(f.paths.codex), before.get(f.paths.codex));
});
test('unknown/manual, inline and modified registrations fail before any setup write', () => {
  for (const harness of ['claude', 'codex']) {
    const f = fixture();
    f.files.set(f.paths[harness], harness === 'claude' ? '{"mcpServers":{"ours-fleet":{"command":"custom"}}}' : '[mcp_servers."ours-fleet"]\ncommand = "custom"\n');
    assert.throws(f.install, /not an unchanged installer-owned entry/); assert.deepEqual(f.writes, []);
  }
  const inline = fixture(); inline.files.set(inline.paths.codex, 'mcp_servers = { ours-fleet = { command = "custom" } }');
  assert.throws(inline.install, /retained/); assert.deepEqual(inline.writes, []);
  const modified = fixture(); modified.install(); modified.writes.length = 0;
  modified.files.set(modified.paths.codex, modified.files.get(modified.paths.codex).replace('participation', 'different'));
  assert.throws(modified.install, /retained/); assert.deepEqual(modified.writes, []);
});
test('a different workspace cannot replace the registration and unselected clients are untouched', () => {
  const f = fixture(), codex = f.files.get(f.paths.codex); f.install(undefined, ['claude']);
  assert.equal(f.files.get(f.paths.codex), codex);
  assert.throws(() => prepareNativeMcp(f.effects, { selected: ['claude'], fleetEntry: '/new/fleet', configPath: '/other/profile' }), /retained/);
  assert.deepEqual(nativeMcpPaths('/home/u'), { claude: '/home/u/.claude.json', codex: '/home/u/.codex/config.toml' });
});
test('interruption between recording intent and writing the config is recoverable on upgrade', () => {
  for (const harness of ['claude', 'codex']) {
    const f = fixture(); f.install(undefined, [harness]); const write = f.effects.writeText;
    f.effects.writeText = () => { throw Error('interrupted'); };
    assert.throws(() => f.install('/new/fleet', [harness]), /interrupted/);
    f.effects.writeText = write; f.install('/new/fleet', [harness]);
    assert.ok(f.files.get(f.paths[harness]).includes('/new/fleet'));
  }
});
test('removal refuses a configuration modified after discovery', async () => {
  const f = fixture(); f.install(); const record = readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home)));
  for (const registration of record.registrations) {
    f.files.set(registration.path, f.files.get(registration.path).replace('participation', 'custom'));
    assert.throws(() => removeNativeMcp(f.files.get(registration.path), registration), /retained/);
    const result = await executeRemoval({ steps: [{ id: 'mcp', type: 'native-mcp', registration }] }, f.effects);
    assert.equal(result.get('mcp').state, 'failed');
  }
});
test('removal planner orders registration cleanup before owned record and downloaded programs', () => {
  const f = fixture(); f.install(); const record = readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home)));
  const plan = planRemoval({ installations: [], otherInstallations: [], generations: [], nativeMcp: record.registrations, nativeMcpRecord: nativeMcpRecordPath(f.effects.home), kept: [] }, { home: f.effects.home });
  const owner = plan.steps.find(s => s.id === 'native-mcp-record');
  assert.deepEqual(owner.after, ['native-mcp:0', 'native-mcp:1']);
});
test('configuration changes during plugin setup survive application; new conflicts prevent both config writes', () => {
  const f = fixture();
  const apply = prepareNativeMcp(f.effects, { selected: ['claude', 'codex'], fleetEntry: '/fleet/cli.js', configPath: '/private/profile space.json' });
  f.files.set(f.paths.claude, '{"theme":"updated","mcpServers":{"ours":{"command":"ours-mcp"},"newTool":{"command":"keep"}}}');
  f.files.set(f.paths.codex, f.files.get(f.paths.codex) + '[projects."/work/ours-fleet"]\ntrust_level = "trusted"\n');
  apply();
  assert.equal(parse(f.files.get(f.paths.claude)).theme, 'updated');
  assert.deepEqual(parse(f.files.get(f.paths.claude)).mcpServers.newTool, { command: 'keep' });
  assert.match(f.files.get(f.paths.codex), /projects\."\/work\/ours-fleet"/);
  const other = fixture();
  const fail = prepareNativeMcp(other.effects, { selected: ['claude', 'codex'], fleetEntry: '/fleet/cli.js', configPath: '/private/profile space.json' });
  other.files.set(other.paths.codex, '[mcp_servers]\n"ours-fleet" = { command = "custom" }\n');
  assert.throws(fail, /retained/); assert.deepEqual(other.writes, []);
});
test('dotted/quoted Fleet MCP assignments conflict, unrelated project names and string values do not', () => {
  for (const text of ['"mcp_servers"."ours-fleet".command = "custom"', '[mcp_servers]\n\'ours-fleet\' = {command="custom"}']) {
    const f = fixture(); f.files.set(f.paths.codex, text); assert.throws(f.install, /retained/);
  }
  const f = fixture(); f.files.set(f.paths.codex, 'title = "ours-fleet"\n[projects."/work/ours-fleet"]\ntrust_level = "trusted"\n');
  f.install(); assert.match(f.files.get(f.paths.codex), /title = "ours-fleet"/);
});
test('removal retains programs for modified registrations and registrations used by another installation', () => {
  const f = fixture(); f.install(); const record = readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home)));
  const generation = { id: 'a'.repeat(16), path: '/home/user/.ours-client-install/' + 'a'.repeat(16) };
  const retained = planRemoval({ installations: [], otherInstallations: [], generations: [generation], nativeMcpBlocked: true }, { home: f.effects.home });
  assert.ok(!retained.steps.some(s => s.id.startsWith('generation:')));
  const shared = planRemoval({ installations: [], otherInstallations: [{ instanceId: 'other' }], generations: [], nativeMcp: record.registrations, nativeMcpRecord: nativeMcpRecordPath(f.effects.home) }, { home: f.effects.home });
  assert.ok(!shared.steps.some(s => s.type === 'native-mcp' || s.id === 'native-mcp-record'));
});
test('a generated block quoted as TOML example text is preserved during removal and upgrade', () => {
  for (const quotes of ['"""', "'''"]) {
    const f = fixture(); f.install(undefined, ['codex']);
    const record = readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home)));
    const registration = record.registrations[0], value = registration.values[0];
    const example = `notes = ${quotes}\n${value}${quotes}\n`;
    assert.equal(removeNativeMcp(example, registration), example);
    // Both an example and a real owned block may exist. Only the real block is removed.
    assert.equal(removeNativeMcp(example + value, registration), example);
    f.files.set(f.paths.codex, example); f.install('/new/fleet', ['codex']);
    assert.ok(f.files.get(f.paths.codex).startsWith(example));
    assert.ok(f.files.get(f.paths.codex).slice(example.length).includes('/new/fleet'));
  }
});
test('a field appended to the owned TOML environment after the marker is retained as a modification', () => {
  const f = fixture(); f.install(undefined, ['codex']);
  f.files.set(f.paths.codex, f.files.get(f.paths.codex) + 'CUSTOM = "keep"\n');
  f.writes.length = 0;
  assert.throws(f.install, /retained/);
  assert.deepEqual(f.writes, []);
});

const fleetEnd = '# <<< ours.network native Fleet MCP';
const marketplace = '[marketplaces.ours-codex-marketplace]\nsource_type = "local"\nsource = "/new/generation/marketplaces/codex"\n';
for(const when of ['before preflight','during plugin setup']) {
 test(`Codex marketplace inside Fleet markers survives update ${when} and later removal`,()=>{
  const f=fixture();f.install(undefined,['codex']);
  const contaminate=()=>f.files.set(f.paths.codex,f.files.get(f.paths.codex).replace(fleetEnd,'\n'+marketplace+fleetEnd));
  if(when==='before preflight')contaminate();
  const apply=prepareNativeMcp(f.effects,{selected:['codex'],fleetEntry:'/new/fleet',configPath:'/private/profile space.json'});
  if(when==='during plugin setup')contaminate();
  apply();
  const updated=f.files.get(f.paths.codex);assert.ok(updated.includes(marketplace));assert.ok(updated.includes('/new/fleet'));assert.ok(!updated.includes('generation one'));
  f.install('/new/fleet',['codex']);assert.equal(f.files.get(f.paths.codex),updated);
  const r=readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home))).registrations[0];
  const removed=removeNativeMcp(updated,r);assert.ok(removed.includes(marketplace));assert.ok(!removed.includes('[mcp_servers.ours-fleet]'));assert.ok(!removed.includes(fleetEnd));
 });
}
test('removing an already contaminated legacy Fleet block preserves the marketplace exactly',()=>{
 const f=fixture();f.install(undefined,['codex']);
 const r=readNativeMcpRecord(f.files.get(nativeMcpRecordPath(f.effects.home))).registrations[0];
 const contaminated=f.files.get(f.paths.codex).replace(fleetEnd,marketplace+fleetEnd);
 const removed=removeNativeMcp(contaminated,r);
 assert.ok(removed.endsWith(marketplace));assert.ok(!removed.includes('native Fleet MCP'));
});
test('unrelated table additions cannot hide a changed or duplicate Fleet entry',()=>{
 for(const change of [s=>s.replace('participation','modified'),s=>s+'[mcp_servers.ours-fleet]\ncommand="other"\n']) {
  const f=fixture();f.install(undefined,['codex']);
  f.files.set(f.paths.codex,change(f.files.get(f.paths.codex).replace(fleetEnd,marketplace+fleetEnd)));f.writes.length=0;
  assert.throws(f.install,/retained/);assert.deepEqual(f.writes,[]);
 }
});
