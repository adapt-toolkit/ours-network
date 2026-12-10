import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realEffects } from '../lib/effects.mjs';
import { inspectEngineBinding, runContainer, namespaceDigest } from '../lib/container-engine.mjs';

const info={host:{arch:'amd64',os:'linux',security:{rootless:true},idMappings:Object.fromEntries(['uidmap','gidmap'].map(k=>[k,[{container_id:0,host_id:process.getuid(),size:1}]]))},store:{graphRoot:'/store',runRoot:'/run/store',graphDriverName:'overlay'}};
function fixture() {
 const e=realEffects({env:{},home:'/test'}),calls=[];
 e.platform={platform:'linux',arch:'x64'};e.localSocket=p=>p;
 // Same path/inode, changed mount-time device after reboot.
 e.localStoreIdentity=()=>['30','530580819'];
 e.run=async(cmd,args)=>{calls.push([cmd,args]);return {code:0,stdout:cmd==='/bin/docker-compose'?'2.35.1':args.includes('info')?JSON.stringify(info):''}};
 const b={version:1,uid:process.getuid(),graphRoot:'/store',runRoot:'/run/store',driver:'overlay',namespaceDigest:namespaceDigest(info),socket:`/run/user/${process.getuid()}/podman/podman.sock`,provider:'/bin/docker-compose'};
 const storeId=createHash('sha256').update(JSON.stringify(['podman',process.getuid(),b.graphRoot,b.runRoot,b.driver,b.namespaceDigest,['31','530580819']])).digest('hex');
 const r={mode:'docker',containerEngine:'podman',containerBinding:b,engineBinding:{engine:'podman',endpoint:b.socket,storeId}};
 return {e,r,calls};
}
test('legacy Podman binding survives reboot in binding admission and bound maintenance',async()=>{
 const {e,r,calls}=fixture();
 assert.deepEqual(await inspectEngineBinding(e,r),r.engineBinding);
 await e.serverPreflight(r,'status',{existing:false});
 await runContainer(e,r,['ps']);
 assert.deepEqual(calls.at(-1)[1],['--remote','--url','unix://'+r.engineBinding.endpoint,'ps']);
 assert.equal(r.engineBinding.storeId.length,64);
});
test('legacy Podman binding still rejects a changed selected backend',async()=>{
 const {e,r}=fixture();r.containerBinding.graphRoot='/another-store';
 await assert.rejects(inspectEngineBinding(e,r),/backend differs/);
});

test('standalone copied startup guard admits the legacy generation after device change',async t=>{
 const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,lstatSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {spawnSync}=await import('node:child_process');
 const root=mkdtempSync(join(tmpdir(),'podman-reboot-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const {r}=fixture();const graph=join(root,'store');mkdirSync(graph);
 r.root=root;r.instanceId='22222222-2222-4222-8222-222222222222';r.project='ours-workspace';r.containerOrchestrator='quadlet';r.containerBinding.graphRoot=graph;
 const st=lstatSync(graph,{bigint:true});
 r.engineBinding.storeId=createHash('sha256').update(JSON.stringify(['podman',process.getuid(),graph,r.containerBinding.runRoot,r.containerBinding.driver,r.containerBinding.namespaceDigest,[String(st.dev+1n),String(st.ino)]])).digest('hex');
 const labels={'network.ours.installation-root':root,'network.ours.instance-id':r.instanceId,'com.docker.compose.project':r.project};
 const nativeInfo=structuredClone(info);nativeInfo.store.graphRoot=graph;
 const podman=join(root,'podman');
 writeFileSync(podman,'#!'+process.execPath+'\n'+`const a=process.argv.slice(2);if(a.includes('info'))console.log(${JSON.stringify(JSON.stringify(nativeInfo))});else if(a.includes('exists'))process.exit(1);else console.log(${JSON.stringify(JSON.stringify([{Labels:labels}]))});`,{mode:0o700});
 const guard=join(root,'guard.mjs');writeFileSync(guard,readFileSync(new URL('../assets/scripts/quadlet/guard.mjs',import.meta.url)));
 const file=join(root,'daemon.json');writeFileSync(file,JSON.stringify({record:r,service:'daemon',containerName:r.project+'-daemon-1',network:r.project+'_ours',volumes:[r.project+'_server-storage'],stopTimeout:30,podman}),{mode:0o600});
 writeFileSync(join(root,'installation.json'),JSON.stringify(r));writeFileSync(join(root,'intent.json'),JSON.stringify({desired:['daemon'],suspended:[]}));
 const env={...process.env};for(const k of ['CONTAINER_HOST','CONTAINER_CONNECTION','CONTAINERS_STORAGE_CONF','CONTAINERS_CONF','PODMAN_USERNS','STORAGE_DRIVER','STORAGE_OPTS','DOCKER_HOST','DOCKER_CONTEXT'])delete env[k];
 const result=spawnSync(process.execPath,[guard,'start',file],{env,encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);assert.equal(readFileSync(file+'.started','utf8'),'started\n');
});

test('existing legacy installation passes actual update preflight after reboot',async t=>{
 const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'podman-update-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const {e,r}=fixture();Object.assign(r,{root,project:'ours-workspace',instanceId:'22222222-2222-4222-8222-222222222222',sourcesPath:join(root,'sources.json')});
 for(const name of ['installation.json','sources.json'])writeFileSync(join(root,name),'{}',{mode:0o600});
 const run=e.run;
 e.run=async(cmd,args,opts)=>{
  if(cmd==='systemctl')return {code:0,stdout:'--filter should-start-on-boot=true'};
  if(cmd==='loginctl')return {code:0,stdout:'yes'};
  if(args.includes('ps')&&args.includes('compose'))return {code:0,stdout:JSON.stringify([{Service:'probe',State:'running'}])};
  return run(cmd,args,opts);
 };
 await e.serverPreflight(r,'update',{existing:true});
});
