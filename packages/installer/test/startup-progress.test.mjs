import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startupMonitor, DAEMON_STARTUP_MAX_MS, DAEMON_STARTUP_STALL_MS, DAEMON_STARTUP_ENGINE_SECONDS, DAEMON_STARTUP_COMMAND_MS } from '../assets/scripts/runtime/recover.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'ours-startup-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'startup-progress.json'), launchedAt=Date.now()-100;
  const monitor=startupMonitor({pid:42,launchedAt,started:0,legacyGraceMs:90,stallMs:120,maxMs:600,path});
  const base={version:1,pid:42,bootId:'current',startedAt:launchedAt,updatedAt:launchedAt};
  const write=(phase,extra={})=>writeFileSync(path,JSON.stringify({...base,phase,...extra}),{mode:0o600});
  return {monitor,write,launchedAt,path};
}
test('startup ignores absent, wrong PID and old boot progress',t=>{
  const {monitor,write,launchedAt}=fixture(t);
  assert.equal(monitor(89),null);
  write('failed',{pid:43}); assert.equal(monitor(90),'no current startup progress');
  write('failed',{startedAt:launchedAt-1}); assert.equal(monitor(91),'no current startup progress');
});
test('readable 0644/0664 startup progress is honoured, not ignored for its mode (Owner M1)',t=>{
  for (const mode of [0o644,0o664]) {
    const {monitor,write,path}=fixture(t);
    write('failed'); chmodSync(path,mode);
    assert.equal(monitor(90),'reported failure');
  }
});
test('advancing identity count extends startup but heartbeats and regressions do not',t=>{
  const {monitor,write,launchedAt}=fixture(t);
  write('identities',{completed:0,total:20}); assert.equal(monitor(10),null);
  write('identities',{completed:1,total:20}); assert.equal(monitor(110),null);
  write('identities',{completed:1,total:20,updatedAt:launchedAt+1}); assert.equal(monitor(200),null);
  write('identities',{completed:0,total:20,updatedAt:launchedAt+2}); assert.equal(monitor(230),'startup progress stalled');
});
test('phase advancement works, legacy reconciliation heartbeat is bounded by absolute deadline',t=>{
  const {monitor,write,launchedAt}=fixture(t);
  write('identities',{completed:20,total:20}); assert.equal(monitor(10),null);
  write('reconciliation'); assert.equal(monitor(100),null);
  for (let n=1;n<=5;n++){
    write('reconciliation',{updatedAt:launchedAt+n});
    const now=100+n*100;
    assert.equal(monitor(now),now>=600?'absolute startup timeout':null);
  }
});
test('failed boot is terminal; ready marker alone is never health proof',t=>{
  const f=fixture(t); f.write('ready'); assert.equal(f.monitor(1),null);
  assert.equal(f.monitor(121),'startup progress stalled');
  const g=fixture(t);g.write('failed');assert.equal(g.monitor(1),'reported failure');
});
test('daemon startup budgets match native maximum and bounded inactivity',()=>{
  assert.equal(DAEMON_STARTUP_MAX_MS,1200000);assert.equal(DAEMON_STARTUP_STALL_MS,120000);
  assert.equal(DAEMON_STARTUP_ENGINE_SECONDS,1320);
  assert.equal(DAEMON_STARTUP_COMMAND_MS,1380000);
  const compose=readFileSync(new URL('../assets/docker-compose.yaml',import.meta.url),'utf8');
  assert.deepEqual([...compose.matchAll(/start_period: (\d+)s/g)].map(m=>Number(m[1])),[DAEMON_STARTUP_MAX_MS/1000,30,30,30]);
});
