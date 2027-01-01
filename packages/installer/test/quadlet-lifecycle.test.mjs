import test from 'node:test';
import assert from 'node:assert/strict';
import { guardAction, assertStartIntent } from '../assets/scripts/quadlet/guard.mjs';
const plan = { record:{root:'/opt/ours',instanceId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',project:'ours-workspace'}, service:'daemon', containerName:'ours-workspace-daemon-1', network:'ours-workspace_ours', volumes:['ours-workspace_server-storage'], stopTimeout:30 };
const labels = {'network.ours.installation-root':plan.record.root,'network.ours.instance-id':plan.record.instanceId,'com.docker.compose.project':plan.record.project};
const detail = {Id:'a'.repeat(64),Name:plan.containerName,Config:{Labels:{...labels,'com.docker.compose.service':'daemon'}},State:{Running:false,Status:'exited',ExitCode:0,OOMKilled:false,Dead:false}};
const fixture = (container = detail, foreign = false) => {
 const calls=[];
 return {calls, run:(args, allowMissing)=> {
  calls.push(args);
  if(args[1]==='exists') return {code:container ? 0 : 1,stdout:''};
  if(args[1]==='inspect') return {code:0,stdout:JSON.stringify([args[0]==='container'?container:{Labels:foreign?{}:labels}])};
  return {code:0,stdout:''};
 }};
};
test('pre-start guard checks actual ownership and removes only a stopped owned container by ID',()=>{
 const f=fixture();guardAction(plan,'start',f.run);
 assert.deepEqual(f.calls.at(-1),['rm',detail.Id]);
 const absent=fixture(null);guardAction(plan,'start',absent.run);
 assert.ok(!absent.calls.some(a=>a[0]==='rm'));
 const foreign=fixture({...detail,Config:{Labels:{}}});
 assert.throws(()=>guardAction(plan,'start',foreign.run),/foreign/);
 assert.ok(!foreign.calls.some(a=>a[0]==='rm'));
 const running=fixture({...detail,State:{Running:true,Status:'running'}});
 assert.throws(()=>guardAction(plan,'start',running.run),/running/);
 const resource=fixture(detail,true);
 assert.throws(()=>guardAction(plan,'start',resource.run),/foreign/);
 assert.ok(!resource.calls.some(a=>a[0]==='rm'));
});
test('stop only the owned container and retain its exit status',()=>{
 const f=fixture({...detail,State:{Running:true,Status:'running'}});
 guardAction(plan,'stop',f.run);
 assert.deepEqual(f.calls.at(-1),['stop','--time','30',detail.Id]);
 assert.ok(!f.calls.some(a=>a[0]==='rm'));
});

test('boot intent distinguishes explicit stop from maintenance suspension',async()=>{
 const {nextQuadletIntent}=await import('../lib/quadlet-lifecycle.mjs');
 const initial={desired:['daemon','gateway'],suspended:[],resumeRunning:[]};
 const suspended=nextQuadletIntent(initial,'stop',['daemon','gateway'],{temporary:true,running:['daemon']});
 assert.deepEqual(suspended,{desired:['daemon','gateway'],suspended:['daemon','gateway'],resumeRunning:['daemon']});
 assert.deepEqual(nextQuadletIntent(suspended,'start',['daemon'],{resume:['daemon','gateway'],preparingResume:true}),{...initial,resumeRunning:['daemon']});
 assert.deepEqual(nextQuadletIntent(suspended,'start',['daemon'],{resume:['daemon','gateway']}),initial);
 assert.deepEqual(nextQuadletIntent(suspended,'stop',['gateway']),{desired:['daemon'],suspended:['daemon'],resumeRunning:['daemon']});
 assert.deepEqual(nextQuadletIntent({desired:[],suspended:[]},'start',['daemon']),{desired:['daemon'],suspended:[],resumeRunning:[]});
});


test('resuming a pending reset leaves an ineligible Quadlet consumer suspended at boot',async()=>{
 const {realEffects}=await import('../lib/effects.mjs');
 const {mkdtempSync,realpathSync,mkdirSync,writeFileSync,rmSync,readFileSync}=await import('node:fs');
 const {join}=await import('node:path');
 const {tmpdir}=await import('node:os');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'ours-quadlet-reset-')));
 try {
   // No eligible service was running; maintenance must only release daemon's suspension.
   const record={root,services:['daemon','messenger'],mode:'docker',containerOrchestrator:'quadlet',
     daemonResetRecovery:{version:1,phase:'pending',originalPrincipalCid:'prior',bindings:{messenger:null}}};
   const file=join(root,'quadlet','intent.json');
   mkdirSync(join(root,'quadlet'),{mode:0o700});
   writeFileSync(file,JSON.stringify({desired:['messenger'],suspended:record.services,resumeRunning:['messenger']}),{mode:0o600});
   const {quadletLifecycle}=await import('../lib/quadlet-lifecycle.mjs');
   const e=realEffects({home:root,env:{}});
   e.run=async (_cmd,args)=>({code:0,stdout:args.includes('show')?'LoadState=not-found\n':''});
   await quadletLifecycle(e,record,'start',[],{resume:record.services});
   const intent=JSON.parse(readFileSync(file));
   assert.deepEqual(intent.suspended,['messenger']);
   assert.deepEqual(intent.resumeRunning,['messenger']);
   assert.throws(()=>assertStartIntent(intent,'messenger'),/suspended/);
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('stale generated boot activation cannot bypass retained explicit stop or maintenance suspension',()=>{
 assert.throws(()=>assertStartIntent({desired:[],suspended:[]},'daemon'),/durable installer stop/);
 assert.throws(()=>assertStartIntent({desired:['daemon'],suspended:['daemon']},'daemon'),/suspended/);
 assert.throws(()=>assertStartIntent({},'daemon'),/invalid/);
 assert.doesNotThrow(()=>assertStartIntent({desired:['daemon'],suspended:[]},'daemon'));
});

test('Quadlet intent state accepts readable 0644/0664 files in 0755/0775 directories (Owner M1)',async()=>{
 const {realEffects}=await import('../lib/effects.mjs');
 const {mkdtempSync,realpathSync,mkdirSync,writeFileSync,rmSync,readFileSync,chmodSync,statSync}=await import('node:fs');
 const {join}=await import('node:path');
 const {tmpdir}=await import('node:os');
 const {quadletLifecycle}=await import('../lib/quadlet-lifecycle.mjs');
 for (const [fileMode,dirMode] of [[0o644,0o755],[0o664,0o775]]) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ours-quadlet-mode-')));
  try {
   const record={root,services:['daemon'],mode:'docker',containerOrchestrator:'quadlet'};
   const dir=join(root,'quadlet'), file=join(dir,'intent.json');
   mkdirSync(dir);chmodSync(dir,dirMode);chmodSync(root,dirMode);
   writeFileSync(file,JSON.stringify({desired:['daemon'],suspended:['daemon'],resumeRunning:[]}));chmodSync(file,fileMode);
   const e=realEffects({home:root,env:{}});
   e.run=async (_cmd,args)=>({code:0,stdout:args.includes('show')?'LoadState=not-found\n':''});
   await quadletLifecycle(e,record,'start',[],{resume:record.services});
   assert.deepEqual(JSON.parse(readFileSync(file)).suspended,[]);
   assert.equal(statSync(dir).mode&0o777,dirMode);
  } finally {rmSync(root,{recursive:true,force:true});}
 }
});
