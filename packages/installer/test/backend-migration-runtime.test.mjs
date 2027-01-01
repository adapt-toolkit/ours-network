import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realEffects } from '../lib/effects.mjs';
import * as engine from '../lib/container-engine.mjs';

const dockerInfo = {ID:'engine-1234', DockerRootDir:'/var/lib/docker', Driver:'overlay2', OSType:'linux', Architecture:'x86_64', ServerVersion:'27.1.1'};
const createEffects = (root) => {
  const effects = realEffects({env:{},home:root,out:()=>{}});
  effects.platform = { platform:'linux', arch:'x64' };
  effects.localSocket = path => path;
  return effects;
};
test('ordinary migrated commands verify the retained daemon and address its local socket', async () => {
  const effects = createEffects('/test');
  const log = [];
  let info = dockerInfo;
  effects.run = async (command,args,options) => {
    log.push([command,args,options]);
    if(args.includes('version')) return {stdout:JSON.stringify({ApiVersion:'1.46',Components:[{Name:'Engine'}]})};
    if(args.includes('context')) return {stdout:JSON.stringify([{Endpoints:{docker:{Host:'unix:///run/docker.sock'}}}])};
    return {code:0,stdout:args.includes('info')?JSON.stringify(info):''};
  };
  assert.equal(typeof engine.inspectEngineBinding, 'function');
  const record={mode:'docker'};
  record.engineBinding=await engine.inspectEngineBinding(effects,record);
  assert.equal(record.engineBinding.endpoint,'/run/docker.sock');
  await engine.runContainer(effects,record,['ps']);
  assert.deepEqual(log.at(-1)[1],['--host','unix:///run/docker.sock','ps']);
  info={...info, ID:'new-store'};
  await assert.rejects(engine.runContainer(effects,record,['start','daemon']), /store|binding/i);
  assert.equal(log.some(([,args])=>args.includes('start')),false);
});
test('migration rejects network Docker contexts and ambiguous ambient redirects', async () => {
  const effects=createEffects('/test');
  effects.run=async()=>({stdout:JSON.stringify([{Endpoints:{docker:{Host:'tcp://remote:2376'}}}])});
  assert.equal(typeof engine.inspectEngineBinding,'function');
  await assert.rejects(engine.inspectEngineBinding(effects,{mode:'docker'}), /local|socket/i);
  effects.env.DOCKER_HOST='tcp://remote:2376';
  await assert.rejects(engine.inspectEngineBinding(effects,{mode:'docker'}), /local|socket|conflict/i);
});
const rootRecord = root => ({schema:2,configPath:join(root,'storage/state/daemon/config.json'),mode:'docker',root,workDir:join(root,'runtime'),sourcesPath:join(root,'sources.json'),project:'ours-workspace',instanceId:'22222222-2222-4222-8222-222222222222',projectNaming:1,services:['daemon','cowork'],port:3050,coworkPort:3052,uid:1000,gid:1000});
const objectLabels = r => ({'network.ours.installation-root':r.root,'network.ours.instance-id':r.instanceId,'com.docker.compose.project':r.project});
function serviceObject(r,name,running) {
  return {Id:(name==='daemon'?'a':'b').repeat(64),Name:'/'+r.project+'-'+name+'-1',Config:{Labels:{...objectLabels(r),'com.docker.compose.service':name,'com.docker.compose.oneoff':'False'}},
    State:{Running:running}, Mounts:[],NetworkSettings:{Ports:{}}};
}
test('legacy stopped services stay unknown until a durable managed decision; temporary maintenance preserves desired state',async () => {
  const root=mkdtempSync(join(tmpdir(),'intent-')), r=rootRecord(root), e=createEffects(root);
  const items=[serviceObject(r,'daemon',true),serviceObject(r,'cowork',false)];
  e.run=async (_cmd,args)=>({code:0,stdout:args[0]==='ps'?items.map(c=>c.Id).join('\n'):JSON.stringify(items)});
  assert.equal(typeof e.readMigrationIntent,'function');
  assert.deepEqual(await e.readMigrationIntent(r),{desired:['daemon'],actual:['daemon'],unknown:['cowork']});
  e.recordComposeIntent(r,'start',['cowork'],{});
  e.recordComposeIntent(r,'stop',['daemon'],{});
  items[0].State.Running=false;
  e.recordComposeIntent(r,'stop',['cowork'],{temporary:true});
  assert.deepEqual(await e.readMigrationIntent(r),{desired:['cowork'],actual:[],unknown:[]});
  e.recordComposeIntent(r,'start',['daemon'],{resume:['daemon']});
  assert.deepEqual((await e.readMigrationIntent(r)).desired,['cowork']);
});
const id = c => 'sha256:'+c.repeat(64);
const journalId = '33333333-3333-4333-8333-333333333333';
function lab() {
  const root=mkdtempSync(join(tmpdir(),'migration-')), record=rootRecord(root), e=createEffects(root);
  writeFileSync(record.sourcesPath,'{}',{mode:0o600});
  writeFileSync(join(root,'owned-images.json'),JSON.stringify({schema:1,images:{'ours-workspace:runtime':id('c'),'ours-workspace:maintenance':id('d')}}),{mode:0o600});
  const names=['server-storage','owner-locks'];
  const labels=objectLabels(record);
  const volumes=names.map((key,i)=>({Name:record.project+'_'+key,Driver:'local',Mountpoint:'/vol/'+key,CreatedAt:'2026-01-01T10:00:00Z',Labels:{...labels,'com.docker.compose.volume':key}}));
  const network={Name:record.project+'_ours',Id:'e'.repeat(64),Labels:{...labels,'com.docker.compose.network':'ours'}};
  const daemon=serviceObject(record,'daemon',true);
  daemon.NetworkSettings.Ports={'3050/tcp':[{HostIp:'127.0.0.1',HostPort:'3050'}]};
  daemon.Image=id('c');daemon.Mounts=[{Type:'volume',Name:record.project+'_server-storage'}];
  daemon.NetworkSettings.Networks={[record.project+'_ours']:{NetworkID:network.Id}};
  const stores={docker:{container:[daemon],volume:volumes,network:[network]},podman:{container:[],volume:[],network:[]}};
  const images={docker:{},podman:{}};
  for (const [role,key] of [['runtime','c'],['maintenance','d']]) {
    const value={Id:id(key),Os:'linux',Architecture:'amd64',Size:256,Config:{Labels:{'network.ours.build-context':'1'}}};
    images.docker[id(key)]=images.docker['ours-workspace:'+role]=value;
  }
  const socket='/run/user/'+process.getuid()+'/podman/podman.sock';
  const info={version:{Version:'5.5.0'},host:{arch:'amd64',os:'linux',idMappings:Object.fromEntries(['uidmap','gidmap'].map(k=>[k,[{container_id:0,host_id:process.getuid(),size:1}]])),security:{rootless:true},remoteSocket:{path:socket}},store:{graphRoot:'/store',runRoot:'/run/store',graphDriverName:'overlay'}};
  e.env.PODMAN_COMPOSE_PROVIDER='/bin/docker-compose';
  e.localStoreIdentity=()=>['1','2'];
  e.realpath=path=>path;
  const read=e.readText;
  e.readText=path=>path==='/proc/self/mountinfo' ? '29 1 8:1 / / rw - ext4 /dev/sda1 rw\n' : read(path);
  e.portState=async port=>port===3050?'open':'refused';
  e.measureMigrationSpace=async()=>({requiredBytes:4096,freeBytes:100000,exportLimitBytes:49967,downtimeSeconds:null});
  e.migrationComposeConfig=async()=>({services:{gateway:{image:'nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236'}}});
  const calls=[];
  e.run=async (command,argv,opts={})=>{
    const args=[...argv];
    calls.push([command,args]);
    const output=v=>({code:0,stdout:typeof v==='string'?v:JSON.stringify(v)});
    if(command==='systemctl' && args.includes('LoadState')) return output('LoadState=not-found\nActiveState=inactive');
    if(command==='systemctl') return output(args.includes('is-enabled')?'enabled':args.includes('--property=ExecStart')?'--filter should-start-on-boot=true': 'not-found');
    if(command==='loginctl') return output('yes');
    if(command==='/bin/docker-compose') return output('2.35.1');
    const store=stores[command];
    if(!store) throw Error('unexpected command '+command);
    if(args[0]==='context') return output([{Endpoints:{docker:{Host:'unix:///run/docker.sock'}}}]);
    if(args[0]==='--host') args.splice(0,2);
    if(args[0]==='--remote') args.splice(0,3);
    if(args[0]==='--remote=false') args.shift();
    if(args[0]==='info') return output(command==='docker'?dockerInfo:info);
    if(args[0]==='compose' && args[1]==='version') return output('2.35.1');
    if(args[0]==='version') return output(command==='docker'?{ApiVersion:'1.46',Components:[{Name:'Engine'}]}:'5.5.0');
    if(args[0]==='ps') return output(store.container.map(v=>v.Id).sort().join('\n'));
    const [kind,op,...rest]=args;
    if(op==='create' && ['volume','network'].includes(kind)) {
      const row={Name:rest.at(-1),Labels:{}};
      rest.forEach((v,i)=>{if(v==='--label'){const a=rest[i+1].split('=');row.Labels[a[0]]=a[1];}});
      if(kind==='network') row.Id=(store.network.length+1).toString(16).padStart(64,'0');
      else Object.assign(row,{Driver:'local',CreatedAt:'2026-03-01T10:00:00Z',Mountpoint:'/vol/'+row.Name});
      store[kind].push(row);return output(row.Id??row.Name);
    }
    if(op==='ls') return output(store[kind].map(v=>v.Id??v.Name).sort().join('\n'));
    if(op==='inspect' && kind!=='image') return output(rest.map(key=>store[kind].find(v=>v.Id===key||v.Name===key)));
    if(kind==='image' && op==='exists') return {code:images[command][rest.at(-1)]?0:1,stdout:''};
    if(kind==='image' && op==='inspect') {
      const row=images[command][rest.at(-1)];
      if(!row && opts.allowCodes?.includes(1)) return {code:1,stdout:''};
      if(!row) throw Error('missing image');
      return output([row]);
    }
    throw Error('unexpected '+JSON.stringify([command,args]));
  };
  return {e,record,stores,images,calls,info};
}
const podCompose = {engine:'podman',orchestrator:'compose'};
async function inspect(l,targetBackend=podCompose) {
  assert.equal(typeof l.e.inspectMigration,'function');
  return {source:l.record,targetBackend,...await l.e.inspectMigration(l.record,targetBackend)};
}
test('inspection stays read-only and pure planning avoids occupied and protected target names',async()=>{
  const l=lab();
  l.stores.podman.volume.push({Name:'ours-workspace_owner-locks',Labels:{}});
  const plan=await inspect(l);
  assert.deepEqual(plan.conflicts,[]);
  assert.equal(plan.sourceBinding.endpoint,'/run/docker.sock');
  assert.equal(plan.targetBinding.endpoint,l.info.host.remoteSocket.path);
  assert.equal(plan.intent.desired[0],'daemon');
  const generation=l.e.planMigrationGeneration(plan,journalId);
  assert.equal(generation.target.project,'ours-workspace-2');
  assert.equal(generation.target.root,l.record.root);
  assert.equal(generation.target.port,l.record.port);
  assert.deepEqual(generation.protectedGenerations,[generation.staging.source]);
  assert.match(generation.staging.custody,/^[0-9a-f]{64}$/);
  assert.deepEqual(l.e.planMigrationGeneration(plan,journalId),generation);
  assert.equal(l.calls.some(([,argv])=>argv.some(arg=>['create','run','up','pull','load','start','stop','rm','daemon-reload'].includes(arg))),false);
  const protectedClaim={...generation.staging.target,binding:{...generation.staging.target.binding,storeId:'7'.repeat(64)}};
  l.record.protectedGenerations=[protectedClaim]; l.record.engineBinding=plan.sourceBinding;
  assert.equal(l.e.planMigrationGeneration(await inspect(l),journalId).target.project,'ours-workspace-3');
});
test('foreign writer or changed owned source generation fails revalidation; source ports have a narrow ownership exception',async()=>{
  const l=lab(), initial=await inspect(l);
  l.stores.docker.volume[0].CreatedAt='2026-02-01T10:00:00Z';
  assert.notDeepEqual((await inspect(l)).inventory,initial.inventory);
  l.e.portState=async()=> 'open';
  assert.match((await inspect(l)).conflicts.join(' '),/3052/);
  const foreign=serviceObject(l.record,'cowork',true);
  foreign.Config.Labels={};
  foreign.Mounts=[{Type:'volume',Name:l.record.project+'_server-storage'}];
  l.stores.docker.container.push(foreign);
  await assert.rejects(inspect(l),/foreign|writer|custody/i);
});
test('missing immutable image proof, insufficient space, or an unsupported provider prevents preparation',async()=>{
  const l=lab();
  l.e.measureMigrationSpace=async()=>({freeBytes:1,requiredBytes:4096});
  assert.match((await inspect(l)).conflicts.join(' '),/space/i);
  l.images.docker['ours-workspace:maintenance']={...l.images.docker['ours-workspace:maintenance'],Id:id('f')};
  await assert.rejects(inspect(l),/image|provenance/i);
  const other=lab(), run=other.e.run;
  other.e.run=(command,...rest)=>command==='/bin/docker-compose'?{stdout:'2.20.4'}:run(command,...rest);
  await assert.rejects(inspect(other),/2.35|version/i);
});
async function journal(l,backend=podCompose) {
  const plan=await inspect(l,backend);
  const j={version:1,id:journalId,phase:'prepared',source:l.record,desired:plan.intent.desired,actual:plan.intent.actual,
    sourceBinding:plan.sourceBinding,targetBinding:plan.targetBinding,releaseFingerprint:plan.releaseFingerprint,...l.e.planMigrationGeneration(plan,journalId)};
  writeFileSync(join(l.record.root,'installation.json'),JSON.stringify({...l.record,migration:j}),{mode:0o600});
  return j;
}
test('reservation requires the persisted exact claim and reuses only this journal’s labeled resources',async()=>{
  const l=lab(), j=await journal(l);
  assert.equal(typeof l.e.reserveMigrationGeneration,'function');
  await assert.rejects(l.e.reserveMigrationGeneration({...j,id:'44444444-4444-4444-8444-444444444444'}),/journal|persist/i);
  await l.e.reserveMigrationGeneration(j);
  assert.equal(l.stores.podman.network[0].Labels['network.ours.migration'],j.id);
  assert.equal(l.stores.podman.volume.length,2);
  await l.e.reserveMigrationGeneration(j);
  assert.equal(l.stores.podman.volume.length,2);
  delete l.stores.podman.volume[0].Labels['network.ours.migration'];
  await assert.rejects(l.e.reserveMigrationGeneration(j),/foreign|custody|collision/i);
  const other=lab(), j2=await journal(other);
  other.stores.docker.volume[0].CreatedAt='2026-06-01T00:00:00Z';
  await assert.rejects(other.e.reserveMigrationGeneration(j2),/custody|changed/i);
  assert.equal(other.stores.podman.network.length,0);
});
test('private preparation stages exact image IDs without installing services, and aborts on a wrong loaded config',async()=>{
  const l=lab();
  const gateway=l.images.docker['nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236']={
    Id:id('9'),Architecture:'amd64',Os:'linux',Size:256,RepoDigests:['docker.io/library/nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236']};
  l.images.docker[gateway.Id]=gateway;
  l.record.gateway={version:1};l.record.services.push('gateway');l.stores.docker.container[0].NetworkSettings.Ports={};l.e.portState=async()=> 'refused';
  mkdirSync(l.record.workDir,{mode:0o700});
  writeFileSync(join(l.record.workDir,'docker-compose.yaml'),'services: {}\n');
  const j=await journal(l);
  assert.equal(typeof l.e.prepareMigration,'function');
  let wrong=true;
  const copies=[];
  l.e.transferMigrationImage=async (source,target,value,path)=>{
    copies.push([source.engineBinding.endpoint,target.engineBinding.endpoint,value.id,path]);
    l.images.podman[value.id]={...l.images.docker[value.id],Id:wrong?id('8'):value.id};
  };
  const sourceConfig=l.e.migrationComposeConfig;
  l.e.migrationComposeConfig=async r=>r.workDir===l.record.workDir?sourceConfig(r):({services:Object.fromEntries([...r.services,'prepare','access','state-operation'].map(s=>[s,{image:s==='gateway'?id('9'):s==='state-operation'?id('d'):id('c')}])),
    networks:{ours:{name:r.project+'_ours'}},volumes:Object.fromEntries(['owner-locks','server-storage'].map(k=>[k,{name:r.project+'_'+k}]))});
  l.e.qualifyMigrationTarget=async()=>{};
  await assert.rejects(l.e.prepareMigration(j),/image|config/i);
  delete l.images.podman[id('c')];wrong=false;
  await l.e.prepareMigration(j);
  const staged={...j.target,workDir:join(j.staging.path,'runtime')};
  const pins=JSON.parse(readFileSync(join(staged.workDir,'migration-images.json')));
  assert.equal(pins.runtime,id('c'));assert.equal(pins.maintenance,id('d'));assert.equal(pins.gateway,id('9'));
  const {installedImage}=await import('../lib/image-acquisition.mjs');
  assert.equal(installedImage(staged,'maintenance'),id('d'));
  assert.ok(copies.every(([from,to,,path])=>from!==to && path===j.staging.path));
  assert.equal(existsSync(join(l.record.workDir,'migration-images.json')),false);
  assert.equal(existsSync(join(j.staging.path,'installation.json')),false);
  assert.equal(l.calls.some(([,args])=>args.includes('up')||args.includes('enable')||args.includes('start')),false);
});
test('preparation stages a readable 0775/0664 retained runtime without refusing its mode (Owner M1)',async()=>{
  for (const [dirMode,fileMode] of [[0o755,0o644],[0o775,0o664]]) {
    const l=lab();
    mkdirSync(l.record.workDir);chmodSync(l.record.workDir,dirMode);
    writeFileSync(join(l.record.workDir,'docker-compose.yaml'),'services: {}\n');chmodSync(join(l.record.workDir,'docker-compose.yaml'),fileMode);
    const j=await journal(l);
    l.e.transferMigrationImage=async (_source,_target,value)=>{l.images.podman[value.id]={...l.images.docker[value.id]};};
    const sourceConfig=l.e.migrationComposeConfig;
    l.e.migrationComposeConfig=async r=>r.workDir===l.record.workDir?sourceConfig(r):({services:Object.fromEntries([...r.services,'prepare','access','state-operation'].map(s=>[s,{image:s==='state-operation'?id('d'):id('c')}])),
      networks:{ours:{name:r.project+'_ours'}},volumes:Object.fromEntries(['owner-locks','server-storage'].map(k=>[k,{name:r.project+'_'+k}]))});
    l.e.qualifyMigrationTarget=async()=>{};
    await l.e.prepareMigration(j);
    const staged=join(j.staging.path,'runtime');
    assert.equal(readFileSync(join(staged,'docker-compose.yaml'),'utf8'),'services: {}\n');
    assert.equal(statSync(l.record.workDir).mode&0o777,dirMode);
  }
});
test('same-store transition retains exact network and volume creation witnesses and creates no generation',async()=>{
  const l=lab(),plan=await inspect(l);
  l.record.containerEngine='podman';l.record.containerOrchestrator='compose';
  l.record.containerBinding=plan.inventory.containerBinding;
  l.stores.podman=l.stores.docker;l.images.podman=l.images.docker;
  const j=await journal(l,{engine:'podman',orchestrator:'quadlet'});
  assert.deepEqual(j.staging.source,j.staging.target);
  assert.deepEqual(j.protectedGenerations,[]);
  assert.equal(typeof l.e.reserveMigrationGeneration,'function');
  await l.e.reserveMigrationGeneration(j);
  assert.equal(l.calls.some(([,a])=>a.includes('create')),false);
  mkdirSync(l.record.workDir,{mode:0o700});
  l.e.verifyStagedMigrationConfig = async () => {};
  l.e.qualifyMigrationTarget = async () => {};
  await l.e.prepareMigration(j);
  l.stores.podman.container = [];
  j.phase = 'source-fenced';
  writeFileSync(join(l.record.root,'installation.json'), JSON.stringify({...l.record,migration:j}));
  const run = l.e.run, operations = [];
  l.e.run = async (engine,args,options) => {
    if (!args.includes('run')) return run(engine,args,options);
    operations.push(args.find(arg => arg.startsWith('network.ours.migration-helper=')).split('=')[1]);
    return {code:0,stdout:''};
  };
  assert.equal(await l.e.transferMigrationState(j,async () => true),true);
  assert.deepEqual(operations,['prepare-source','validate']);
});
test('confirmed capability probe refuses a foreign disposable resource and issues no cleanup against it',async()=>{
  const l=lab(),j=await journal(l);
  assert.equal(typeof l.e.qualifyMigrationTarget,'function');
  const project='ours-probe-'+j.id;
  l.stores.podman.network.push({Id:'1'.repeat(64),Name:project+'_default',Labels:{'com.docker.compose.project':project}});
  await assert.rejects(l.e.qualifyMigrationTarget(j),/foreign|collision|custody/i);
  assert.equal(l.calls.some(([,args])=>args.includes('down')||args.includes('rm')||args.includes('up')),false);
});
test('binary transport strips mutable image names while preserving exact config and layer bytes',async()=>{
  const {createHash}=await import('node:crypto');
  const {execFileSync}=await import('node:child_process');
  const config=Buffer.from('{"architecture":"amd64","os":"linux"}'), layer=Buffer.from([0,255,1,128]);
  const hash=createHash('sha256').update(config).digest('hex'), image={id:'sha256:'+hash,size:256,pin:null};
  const l=lab();
  const local=l.images.docker['ours-workspace:runtime'];
  local.Id=image.id;l.images.docker[image.id]=local;l.stores.docker.container[0].Image=image.id;
  writeFileSync(join(l.record.root,'owned-images.json'),JSON.stringify({schema:1,images:{'ours-workspace:runtime':image.id,'ours-workspace:maintenance':id('d')}}));
  const j=await journal(l);
  await l.e.reserveMigrationGeneration(j);
  const source={...j.source,engineBinding:j.sourceBinding},target=j.target;
  mkdirSync(j.staging.path,{mode:0o700});
  writeFileSync(join(j.staging.path,'owner.json'),JSON.stringify({version:1,id:j.id,instanceId:j.source.instanceId,source:j.sourceBinding,target:j.targetBinding}),{mode:0o600});
  const binary=createEffects(l.record.root).run, base=l.e.run;
  let loaded=0;
  l.e.run=async(cmd,args,opts)=>{
    if(args.includes('save')) {
      const dir=mkdtempSync(join(l.record.root,'tar-'));
      writeFileSync(join(dir,hash+'.json'),config);writeFileSync(join(dir,hash+'.tar'),layer);
      writeFileSync(join(dir,'manifest.json'),JSON.stringify([{Config:hash+'.json',Layers:[hash+'.tar'],RepoTags:['foreign:latest']}]));
      execFileSync('tar',['-cf',args[args.indexOf('--output')+1],'-C',dir,'manifest.json',hash+'.json',hash+'.tar']);return {code:0,stdout:''};
    }
    if(cmd==='tar')return binary(cmd,args,opts);
    if(args.includes('load')) {
      const file=args[args.indexOf('--input')+1], manifest=JSON.parse(execFileSync('tar',['-xOf',file,'manifest.json']));
      assert.deepEqual(manifest[0].RepoTags,[]);
      assert.deepEqual(execFileSync('tar',['-xOf',file,manifest[0].Config]),config);
      assert.deepEqual(execFileSync('tar',['-xOf',file,manifest[0].Layers[0]]),layer);
      loaded++;return {code:0,stdout:''};
    }
    return base(cmd,args,opts);
  };
  await l.e.transferMigrationImage(source,target,image,j.staging.path);
  assert.equal(loaded,1);
});
test('Docker context selection remains independent of the retained Podman socket',async()=>{
  const l=lab();
  l.e.env.DOCKER_CONTEXT='disposable-docker';
  const p=await inspect(l);
  assert.notEqual(p.sourceBinding.endpoint,p.targetBinding.endpoint);
});
test('migration rejects a Podman-compatible Docker API and foreign bind mounts of source volume bytes',async()=>{
  const l=lab(),run=l.e.run;
  l.e.run=(command,argv,options)=>command==='docker' && argv.includes('version') && !argv.includes('compose')?
    {stdout:JSON.stringify({Version:'5.5.0',ApiVersion:'1.45',Components:[{Name:'Podman Engine'}]})}:run(command,argv,options);
  await assert.rejects(inspect(l),/docker engine|compatible|identity/i);
  const x=lab(),foreign=serviceObject(x.record,'cowork',true);
  foreign.Config.Labels={};foreign.Mounts=[{Type:'bind',Source:'/vol/server-storage/subdir'}];
  x.stores.docker.container.push(foreign);
  await assert.rejects(inspect(x),/foreign|writer/i);
});
test('staged Compose validation rejects a mutable image substituted for an immutable service',async()=>{
  const l=lab(), j=await journal(l);
  l.e.migrationComposeConfig=async()=>({services:{daemon:{image:'ours:latest'}},networks:{},volumes:{}});
  assert.equal(typeof l.e.verifyStagedMigrationConfig,'function');
  await assert.rejects(l.e.verifyStagedMigrationConfig(j,{runtime:id('c'),maintenance:id('d')}),/image|service|staged/i);
});
test('source custody refuses an owned service actually writing a different generation',async()=>{
  const l=lab();
  l.stores.docker.container[0].Mounts=[{Type:'volume',Name:'foreign_storage'}];
  await assert.rejects(inspect(l),/mount|generation|writer/i);
});
test('failed capability probe cleans only labeled disposable objects by their witnessed identities',async()=>{
  const l=lab(),j=await journal(l);
  await l.e.reserveMigrationGeneration(j);
  const old=l.stores.podman.network[0].Id='f'.repeat(64),base=l.e.run;
  l.e.run=async(cmd,argv,opts)=>{
    const args=argv.slice(argv[0]==='--remote'?3:0);
    if(cmd==='podman' && args[0]==='compose') {
      if(args.includes('version'))return base(cmd,argv,opts);
      if(args.includes('up'))throw Error('synthetic unavailable capability');
      return {code:0,stdout:'{}'};
    }
    if(cmd==='podman' && args[1]==='rm') {
      const row=l.stores.podman[args[0]], n=row.findIndex(v=>(v.Id??v.Name)===args.at(-1));
      assert.ok(n>=0);row.splice(n,1);return {code:0,stdout:''};
    }
    return base(cmd,argv,opts);
  };
  await assert.rejects(l.e.qualifyMigrationTarget(j),/capability probe failed/i);
  assert.deepEqual(l.stores.podman.network.map(v=>v.Id),[old]);assert.equal(l.stores.podman.volume.length,2);
});
test('Quadlet migration preflight verifies the actual user-manager executable before fencing the source', async () => {
  const l = lab(), j = await journal(l,{engine:'podman',orchestrator:'quadlet'}), run = l.e.run;
  const name = 'ours-quadlet-probe-'+j.id, source = join(l.record.root,'.config/containers/systemd',name+'.container');
  let observed = false;
  l.e.run = async (command,args,options) => {
    if (command === 'sh') return {code:0,stdout:'/qualified/bin/podman\n'};
    if (command === 'systemctl' && args.includes(name+'.service')) {
      assert.equal(existsSync(source),true);
      observed = true;
      return {code:0,stdout:'LoadState=loaded\nSourcePath='+source+'\nExecStart={ path=/other/bin/podman ; argv[]=/other/bin/podman --label chosen=/qualified/bin/podman --rm=false --replace=false ; }\n'};
    }
    return run(command,args,options);
  };
  await assert.rejects(l.e.qualifyMigrationTarget(j),/generator does not match selected Podman/);
  assert.equal(observed,true);
  assert.equal(existsSync(source),false);
  assert.equal(l.stores.docker.container[0].State.Running,true);
  assert.equal(JSON.parse(readFileSync(join(l.record.root,'installation.json'))).migration.phase,'prepared');
  writeFileSync(source,'# unrelated definition\n',{mode:0o600});
  await assert.rejects(l.e.qualifyMigrationTarget(j),/probe collision/);
  assert.equal(readFileSync(source,'utf8'),'# unrelated definition\n');
  const {unlinkSync,symlinkSync,lstatSync,rmdirSync} = await import('node:fs');
  const {retireMigrationGeneratorProbe} = await import('../lib/quadlet-lifecycle.mjs');
  unlinkSync(source);
  symlinkSync(l.record.sourcesPath,source);
  await retireMigrationGeneratorProbe(l.e,j);
  assert.ok(lstatSync(source).isSymbolicLink());
  unlinkSync(source);
  await retireMigrationGeneratorProbe(l.e,j);
  const directory = join(l.record.root,'.config/containers/systemd');
  rmdirSync(directory);
  await retireMigrationGeneratorProbe(l.e,j);
  writeFileSync(directory,'foreign entry',{mode:0o600});
  await retireMigrationGeneratorProbe(l.e,j);
  assert.equal(readFileSync(directory,'utf8'),'foreign entry');
});
test('preparation refuses drift in recorded actual service state and a loss of free space before fencing',async()=>{
  const l=lab(),j=await journal(l);
  l.stores.docker.container[0].State.Running=false;
  await assert.rejects(l.e.prepareMigration(j),/intent|running|actual/i);
  assert.equal(l.stores.podman.volume.length,0);
  l.stores.docker.container[0].State.Running=true;
  let measured=0;l.e.measureMigrationSpace=async()=>({requiredBytes:4096,freeBytes:++measured===1?8192:1});
  mkdirSync(l.record.workDir,{mode:0o700});
  l.e.transferMigrationImage=async(_s,_t,value)=>{l.images.podman[value.id]=l.images.docker[value.id];};
  l.e.verifyStagedMigrationConfig=async()=>{};l.e.qualifyMigrationTarget=async()=>{};
  await assert.rejects(l.e.prepareMigration(j),/space|capacity/i);
});
test('preview returns no container environment or credentials even when engine inspect data is malformed',async()=>{
  const l=lab(),secret='sv42';
  l.stores.docker.container[0].Config.Env=['AUTH='+secret];
  assert.equal(JSON.stringify(await inspect(l)).includes(secret),false);
  const base=l.e.run;
  l.e.run=(cmd,args,o)=>args.includes('container') && args.includes('inspect')?{code:0,stdout:'['+secret+']'}:base(cmd,args,o);
  await assert.rejects(inspect(l),e=>!e.message.includes(secret) && /inspect|json|inventory/i.test(e.message));
});
test('gateway image provenance comes from retained Compose configuration across installer releases',async()=>{
  const l=lab(),pin='nginx:1.26-alpine@sha256:'+'5'.repeat(64);
  l.record.gateway={version:1};l.record.services.push('gateway');
  l.stores.docker.container[0].NetworkSettings.Ports={};l.e.portState=async()=> 'refused';
  l.e.migrationComposeConfig=async()=>({services:{gateway:{image:pin}}});
  l.images.docker[pin]={Id:id('9'),Size:100,Architecture:'amd64',Os:'linux',RepoDigests:['docker.io/library/nginx@sha256:'+'5'.repeat(64)]};
  const p=await inspect(l);
  assert.equal(p.inventory.images.gateway.pin,pin);
});
async function dockerImageLab() {
  const {policyHash, rememberGeneration} = await import('../lib/image-acquisition.mjs');
  const l = lab(), blobs = new Map(), refs = {};
  const content = value => {
    const raw = JSON.stringify(value), digest = 'sha256:' + policyHash(raw);
    blobs.set(digest,raw);
    return digest;
  };
  const platform = {os:'linux',architecture:'amd64'};
  const mediaType = 'application/vnd.oci.image.index.v1+json';
  for (const role of ['runtime','maintenance']) {
    const config = content({...platform,config:{Labels:{role}}});
    const manifest = content({schemaVersion:2,config:{digest:config},layers:[]});
    const index = content({schemaVersion:2,manifests:[{digest:manifest,platform}]});
    const repository = 'ghcr.io/adapt-toolkit/ours-' + role;
    refs[role] = {config,manifest,index,repository};
    l.images.docker[index] = l.images.docker['ours-'+role+':2.4.1-server'] = {
      Id:index, Descriptor:{mediaType,digest:index}, RepoDigests:[repository+'@'+index],
      Os:'linux', Architecture:'amd64', Size:1234
    };
  }
  rememberGeneration(l.record.root,policyHash('{}'),{role:'server',channel:'stable',installerVersion:'2.4.1',
    commit:'1'.repeat(40),platform:'linux/amd64',...refs});
  const daemon = l.stores.docker.container[0];
  daemon.Image = refs.runtime.index;
  daemon.ImageManifestDescriptor = {digest:refs.runtime.manifest,platform};
  const run = l.e.run;
  l.e.run = async (command,args,options) => {
    if (command === 'ctr') return {code:0,stdout:blobs.get(args.at(-1))};
    const result = await run(command,args,options);
    if (command === 'docker' && args.includes('info')) {
      const info = JSON.parse(result.stdout);
      info.Containerd = {Address:'/run/containerd.sock',Namespaces:{Containers:'moby'}};
      result.stdout = JSON.stringify(info);
    }
    return result;
  };
  return {l,blobs,refs,content};
}

test('Docker containerd execution IDs resolve to the published linux/amd64 config before migration', async () => {
  const {installedImage,policyHash} = await import('../lib/image-acquisition.mjs');
  const {l,blobs,refs} = await dockerImageLab();
  const plan = await inspect(l);
  assert.equal(plan.inventory.images.runtime.id,refs.runtime.config);
  assert.equal(plan.inventory.images.runtime.executionId,refs.runtime.index);
  const runtimeManifest = blobs.get(refs.runtime.manifest);
  blobs.set(refs.runtime.manifest,'{}');
  await assert.rejects(inspect(l),/descriptor digest/);
  blobs.set(refs.runtime.manifest,runtimeManifest);
  const record = {...l.record,engineBinding:plan.sourceBinding,migrationImageFingerprint:plan.releaseFingerprint};
  mkdirSync(record.workDir,{mode:0o700});
  const retained = {version:2,project:record.project,instanceId:record.instanceId,storeId:plan.sourceBinding.storeId,
    policy:policyHash('{}'),releaseFingerprint:plan.releaseFingerprint,gateway:null,gatewayReference:null,proofs:{}};
  for (const [role,ref] of Object.entries(refs)) {
    retained[role] = ref.index;
    retained.proofs[role] = {index:blobs.get(ref.index),manifest:blobs.get(ref.manifest)};
  }
  const path = join(record.workDir,'migration-images.json');
  writeFileSync(path,JSON.stringify(retained),{mode:0o600});
  assert.equal(installedImage(record,'runtime'),refs.runtime.index);
  retained.proofs.runtime.manifest = blobs.get(refs.maintenance.manifest);
  writeFileSync(path,JSON.stringify(retained));
  assert.throws(()=>installedImage(record,'runtime'),/descriptor digest/);
});

test('initial published image refuses another OCI index with the same platform manifest', async () => {
  const {l,blobs,refs,content} = await dockerImageLab();
  const other = content({...JSON.parse(blobs.get(refs.runtime.index)),annotations:{revision:'other'}});
  const image = l.images.docker['ours-runtime:2.4.1-server'];
  image.Id = other;
  image.Descriptor.digest = other;
  l.stores.docker.container[0].Image = other;
  await assert.rejects(inspect(l),/published provenance/);
});

test('offline source helper uses the Docker execution ID when the Podman target uses the config ID', async () => {
  const {l,refs} = await dockerImageLab();
  for (const {config} of Object.values(refs)) l.images.podman[config] = {Id:config,Architecture:'amd64',Os:'linux',Size:1234};
  const j = await journal(l);
  mkdirSync(l.record.workDir,{mode:0o700});
  l.e.verifyStagedMigrationConfig = async () => {};
  l.e.qualifyMigrationTarget = async () => {};
  await l.e.prepareMigration(j);
  l.stores.docker.container = [];
  j.phase = 'source-fenced';
  writeFileSync(join(l.record.root,'installation.json'), JSON.stringify({...l.record,migration:j}));
  const run = l.e.run;
  let observed;
  l.e.run = async (engine,args,options) => {
    if (!args.includes('network.ours.migration-helper=prepare-source')) return run(engine,args,options);
    observed = [engine,args[args.indexOf('--entrypoint')+2]];
    throw new Error('Captured source helper');
  };
  await assert.rejects(l.e.transferMigrationState(j,async () => true),/Captured source helper/);
  assert.deepEqual(observed,['docker',refs.maintenance.index]);
});
test('retained image evidence rejects coercible config IDs and extra fields',async()=>{
  const {retainedMigrationImages,policyHash}=await import('../lib/image-acquisition.mjs');
  const l=lab(),j=await journal(l);
  mkdirSync(j.target.workDir,{mode:0o700});
  const pins={version:1,project:j.target.project,instanceId:j.target.instanceId,policy:policyHash(readFileSync(l.record.sourcesPath)),storeId:j.targetBinding.storeId,
    releaseFingerprint:j.releaseFingerprint,runtime:id('c'),maintenance:id('d'),gateway:null,gatewayReference:null};
  for(const invalid of [{...pins,runtime:[pins.runtime]},{...pins,untrusted:true}]) {
    writeFileSync(join(j.target.workDir,'migration-images.json'),JSON.stringify(invalid),{mode:0o600});
    assert.throws(()=>retainedMigrationImages(j.target),/image|binding/i);
  }
});
test('foreign bind mounts in either engine cannot overlap source or destination volume bytes',async()=>{
  for(const path of ['/vol','/vol/server-storage/subdir']) {
    const l=lab(),foreign=serviceObject(l.record,'cowork',true);
    foreign.Config.Labels={};foreign.Mounts=[{Type:'bind',Source:path}];
    l.stores.podman.container.push(foreign);
    await assert.rejects(inspect(l),/bind|writer|volume/i);
  }
  const l=lab(),j=await journal(l);
  await l.e.reserveMigrationGeneration(j);
  const c=serviceObject(l.record,'cowork',true);c.Config.Labels={};c.Mounts=[{Type:'bind',Source:l.stores.podman.volume[0].Mountpoint+'/state'}];
  l.stores.docker.container.push(c);
  assert.equal(typeof l.e.verifyMigrationMountIsolation,'function');
  await assert.rejects(l.e.verifyMigrationMountIsolation(j),/bind|writer|volume/i);
});
test('physical bind aliases cannot expose a selected volume to another engine or writer',async()=>{
  const l=lab(),j=await journal(l);
  await l.e.reserveMigrationGeneration(j);
  const selected=l.stores.docker.volume[0].Mountpoint, destination=l.stores.podman.volume[0];
  const original=destination.Mountpoint, read=l.e.readText;
  l.e.readText=path=>path==='/proc/self/mountinfo'
    ? read(path)+'38 29 8:1 '+selected+' /mounted\\040alias rw - ext4 /dev/sda1 rw\n' : read(path);
  destination.Mountpoint='/mounted alias/subdir';
  await assert.rejects(l.e.verifyMigrationMountIsolation(j),/overlap/i);
  destination.Mountpoint=original;
  const writer={Id:'f'.repeat(64),Mounts:[{Type:'bind',Source:'/mounted alias/state'}]};
  l.stores.podman.container.push(writer);
  await assert.rejects(l.e.verifyMigrationMountIsolation(j),/overlap/i);
  writer.Mounts[0].Source='/mounted alias-other';
  assert.equal(await l.e.verifyMigrationMountIsolation(j),true);
});
test('Podman network inventory accepts names while preserving inspected IDs',async()=>{
  const l=lab(),p=await inspect(l);
  Object.assign(l.record,{containerEngine:'podman',containerBinding:p.inventory.containerBinding});
  l.stores.podman=l.stores.docker;l.images.podman=l.images.docker;
  const run=l.e.run;
  l.e.run=(cmd,argv,opts)=>cmd==='podman' && argv.includes('network') && argv.includes('ls') && argv.includes('-q')
    ?{code:0,stdout:'ours-workspace_ours'}:run(cmd,argv,opts);
  assert.ok((await inspect(l,{engine:'podman',orchestrator:'quadlet'})).inventory.sourceCustody);
});
test('raw custom policy fingerprint stays distinct from normalized retained release bytes',async()=>{
  const {createHash}=await import('node:crypto'), l=lab();
  const raw='{"schema":1}', normalized='{\n  "schema": 1\n}\n';
  l.record.sourcePolicyHash=createHash('sha256').update(raw).digest('hex');
  writeFileSync(l.record.sourcesPath,normalized);
  mkdirSync(l.record.workDir,{mode:0o700});
  writeFileSync(join(l.record.workDir,'sources.json'),normalized,{mode:0o600});
  const p=await inspect(l);
  assert.equal(l.e.planMigrationGeneration(p,journalId).target.sourcePolicyHash,l.record.sourcePolicyHash);
  writeFileSync(l.record.sourcesPath,'{}');
  await assert.rejects(inspect(l),/policy|selection/i);
});
test('read-only migration port checks use omitted Compose defaults', async()=>{
  const l=lab();delete l.record.port;delete l.record.coworkPort;
  l.record.services.push('messenger');const seen=[];
  l.e.portState=async p=>{seen.push(p);return 'open';};
  const p=await inspect(l);
  assert.deepEqual(seen,[3050,3052,8420]);
  assert.match(p.conflicts.join(' '),/3052/);assert.match(p.conflicts.join(' '),/8420/);
});
test('bound Podman normal preflight uses the retained store despite an independent Docker context',async()=>{
  const l=lab(),p=await inspect(l),r={...l.record,containerEngine:'podman',containerBinding:p.inventory.containerBinding,engineBinding:p.targetBinding};
  l.e.env.DOCKER_CONTEXT='separate-docker';
  await l.e.serverPreflight(r,'status',{existing:false});
  assert.equal(l.calls.filter(([cmd,args])=>cmd==='podman' && args.includes('info')).length>0,true);
});
test('canonical migration target requires immutable image evidence, while a fresh update can select its own images',async()=>{
  const {installedImage}=await import('../lib/image-acquisition.mjs');
  const l=lab(),j=await journal(l);
  assert.throws(()=>installedImage(j.target,'runtime'),/missing|retained.*image/i);
  assert.equal(j.target.migrationImageFingerprint,j.releaseFingerprint);
  const candidate={...j.target,root:join(l.record.root,'.build-Abc123'),project:'ours-build'+'1'.repeat(32)};
  delete candidate.migrationImageFingerprint;
  Object.assign(candidate,{workDir:join(candidate.root,'runtime'),sourcesPath:join(candidate.root,'sources.json')});
  assert.equal(installedImage(candidate,'runtime'),candidate.project+':runtime');
});
test('Docker snapshotter capacity uses actual content and snapshot plugin roots and refuses unknown custody',async()=>{
  const l=lab(),p=await inspect(l),r={...l.record,engineBinding:p.sourceBinding};
  const base=l.e.run;
  const info={...dockerInfo,DockerRootDir:'/docker',Driver:'overlayfs',DriverStatus:[['driver-type','io.containerd.snapshotter.v1']],Containerd:{Address:'/run/containerd.sock'}};
  let healthy=true;
  l.e.run=async(cmd,args,opts)=>{
    if(cmd==='docker' && args.includes('info'))return {code:0,stdout:JSON.stringify(info)};
    if(cmd==='ctr'){
      assert.deepEqual(args.slice(0,2),['--address','/run/containerd.sock']);
      if(!healthy)throw Error('unreachable');
      const [type,id]=args.at(-1).split(',').map(p=>p.split('==')[1]);
      return {code:0,stdout:'Type: '+type+'\nID: '+id+'\nExports:\n  root  /actual/'+id+'\n'};
    }
    return base(cmd,args,opts);
  };
  const binding=await engine.inspectEngineBinding(l.e,{mode:'docker'});r.engineBinding=binding;
  assert.equal(typeof l.e.migrationStoragePaths,'function');
  const paths=await l.e.migrationStoragePaths(r);
  assert.ok(paths.includes('/actual/content'));assert.ok(paths.includes('/actual/overlayfs'));
  healthy=false;await assert.rejects(l.e.migrationStoragePaths(r),/unreachable|store|capacity/i);
});
test('cross-store capacity bounds separate helper volume filesystems using versioned Podman source usage', async t => {
  const {createServer} = await import('node:http');
  const {migrationStoragePaths,measureMigrationSpace} = await import('../lib/migration-runtime.mjs');
  const root = mkdtempSync(join(tmpdir(),'podman-df-')), workDir = join(root,'runtime'), endpoint = join(root,'df.sock');
  for (const dir of ['runtime','volumes','podman-volumes','overlay2','image/overlay2']) mkdirSync(join(root,dir),{recursive:true});
  const source = {root,workDir,project:'ours-tools',containerEngine:'podman',engineBinding:{endpoint}};
  let bytes = 956667;
  const server = createServer((req,res) => {
    const volumes = ['server-storage','owner-locks'].map((key,i) => ({Name:'ours-tools_'+key,UsageData:{Size:i ? 0 : bytes}}));
    res.end(JSON.stringify(req.url === '/v1.41/system/df' ? {Volumes:volumes} : {VolumeUsage:{}}));
  });
  await new Promise((resolve,reject) => server.once('error',reject).listen(endpoint,resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const l=lab(), plan=await inspect(l);
  source.mode='docker';
  source.containerBinding={...plan.inventory.containerBinding,socket:endpoint};
  source.engineBinding={...plan.targetBinding,endpoint};
  let sourceFree=0, targetFree=1e10;
  l.info.store.volumePath=join(root,'podman-volumes');
  const effects={run:async()=>({stdout:JSON.stringify({DockerRootDir:root,Driver:'overlay2'})}),
    runBoundContainer:async()=>({stdout:JSON.stringify(l.info)}),
    migrationFilesystemSpace:path=>path===l.info.store.volumePath ? {device:2,freeBytes:sourceFree} :
      path===join(root,'volumes') ? {device:3,freeBytes:targetFree} : {device:1,freeBytes:1e10}};
  assert.deepEqual(await migrationStoragePaths(source,effects),[l.info.store.volumePath,l.info.store.graphRoot]);
  const image={runtime:{size:100e6}}, target={mode:'docker'};
  const measure=()=>measureMigrationSpace(source,target,image,effects);
  let result=await measure();
  assert.ok(Number.isSafeInteger(result.requiredBytes) && result.freeBytes<result.requiredBytes,'full source scratch must block before fencing');
  sourceFree=bytes+16*1024*1024;
  result=await measure();
  assert.equal(result.requiredBytes,sourceFree);
  assert.equal(result.freeBytes,sourceFree,'separate source scratch only needs the source archive and headroom');
  targetFree=0;
  result=await measure();
  assert.equal(result.requiredBytes,3*bytes+16*1024*1024);
  assert.equal(result.freeBytes,0);
  effects.migrationFilesystemSpace=l.e.migrationFilesystemSpace;
  assert.equal((await measureMigrationSpace(source,target,{},effects,{prepared:true})).requiredBytes,4*bytes+16*1024*1024);
  bytes=-1;
  assert.equal((await measure()).requiredBytes,null);
});
test('bound Podman ordinary start preflight probes only the retained Podman socket with a separate Docker host',async()=>{
  const l=lab(),p=await inspect(l),r={...l.record,containerEngine:'podman',containerBinding:p.inventory.containerBinding,engineBinding:p.targetBinding};
  l.e.env.DOCKER_HOST='unix:///run/separate-docker.sock';
  const base=l.e.run,commands=[];
  l.e.run=async(cmd,args,opts)=>{
    commands.push([cmd,args]);
    if(cmd==='podman' && args.includes('compose') && !args.includes('version')) {
      assert.deepEqual(args.slice(0,3),['--remote','--url','unix://'+r.engineBinding.endpoint]);
      assert.equal(opts.env.DOCKER_HOST,'unix://'+r.engineBinding.endpoint);
      return {code:0,stdout:args.includes('ps')?'[{"Service":"probe","State":"running"}]':'{}'};
    }
    return base(cmd,args,opts);
  };
  await l.e.serverPreflight(r,'start',{existing:false});
  assert.ok(commands.some(([,a])=>a.includes('up')));
  assert.equal(commands.some(([c])=>c==='docker'),false);
});
test('publishing a fresh ordinary update from a pinned active migration clears only the published generation marker',async()=>{
  const {serverBuildTransition}=await import('../lib/build-transition.mjs');
  const l=lab(),j=await journal(l),r=j.target;
  const root=mkdtempSync(join(r.root,'.build-')), candidate={...r,root,configPath:join(root,'storage/state/daemon/config.json'),sourcesPath:join(root,'sources.json'),workDir:join(root,'runtime'),project:'ours-build'+'a'.repeat(32)};
  delete candidate.projectNaming;delete candidate.migrationImageFingerprint;
  const effects={...l.e, prepareServerBuild:async()=>candidate,checkServerBuild:async()=>{},serverLifecycle:async(_r,op)=>op==='status'?[]:undefined,
    retireServerBuildRuntime:async()=>{},updateServerBuildState:async()=>{},publishServerBuild:async source=>assert.equal(source.migrationImageFingerprint,j.releaseFingerprint),
    validateServerBuildState:async record=>assert.equal(record.migrationImageFingerprint,undefined),discardServerBuild:async()=>{}};
  const completed=await serverBuildTransition(r,{operation:'rebuild'},effects);
  assert.equal(completed.migrationImageFingerprint,undefined);assert.deepEqual(completed.engineBinding,j.targetBinding);
});
test('configure prints the effective endpoint when a retained record omits its default port',async()=>{
  const {configureMigration}=await import('../lib/backend-migration.mjs');
  const l=lab(),lines=[];l.e.out=x=>lines.push(x);delete l.record.port;
  await configureMigration(l.record,{containerEngine:'podman',dryRun:true},l.e);
  assert.match(lines.join('\n'),/127\.0\.0\.1:3050/);
});
test('confirmed custom-policy migration refuses images whose embedded sources differ from the normalized selection',async()=>{
  const l=lab();
  l.record.sourcePolicyHash='a'.repeat(64);
  mkdirSync(l.record.workDir,{mode:0o700});
  writeFileSync(join(l.record.workDir,'sources.json'),readFileSync(l.record.sourcesPath),{mode:0o600});
  const j=await journal(l),base=l.e.run;
  l.e.transferMigrationImage=async(_s,_t,value)=>{l.images.podman[value.id]=l.images.docker[value.id];};
  l.e.verifyStagedMigrationConfig=async()=>{};
  l.e.run=async(cmd,args,opts)=>{
    if(cmd==='podman' && args.includes('--entrypoint') && args.includes('node'))return {code:0,stdout:'0'.repeat(64)};
    if(cmd==='podman' && args.includes('compose') && !args.includes('version'))return {code:0,stdout:args.includes('ps')?'[{"Service":"probe","State":"running"}]':'{}'};
    const op=args.indexOf('rm');if(op!==-1) {
      const row=l.stores.podman[args[op-1]];const idx=row?.findIndex(v=>(v.Id??v.Name)===args.at(-1));if(idx>=0)row.splice(idx,1);
      return {code:0,stdout:''};
    }
    return base(cmd,args,opts);
  };
  await assert.rejects(l.e.prepareMigration(j),/embedded.*policy|policy.*image/i);
});
test('ordinary image selection refuses replacement config IDs under the unchanged canonical release commitment',async()=>{
  const {installedImage,policyHash}=await import('../lib/image-acquisition.mjs');
  const l=lab(),gateway='nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';
  l.record.gateway={version:1};l.record.services.push('gateway');
  l.stores.docker.container[0].NetworkSettings.Ports={};l.e.portState=async()=> 'refused';
  l.images.docker[gateway]={Id:id('9'),Size:100,Architecture:'amd64',Os:'linux',RepoDigests:['docker.io/library/nginx@'+gateway.split('@')[1]]};
  const j=await journal(l);
  mkdirSync(j.target.workDir,{mode:0o700});
  const file=join(j.target.workDir,'migration-images.json');
  const pins={version:1,project:j.target.project,instanceId:j.target.instanceId,policy:policyHash(readFileSync(l.record.sourcesPath)),storeId:j.targetBinding.storeId,
    releaseFingerprint:j.releaseFingerprint,runtime:id('c'),maintenance:id('d'),gateway:id('9'),gatewayReference:gateway};
  const write=value=>writeFileSync(file,JSON.stringify(value),{mode:0o600});
  write(pins);assert.equal(installedImage(j.target,'maintenance'),id('d'));
  for(const role of ['runtime','maintenance','gateway']) {
    write({...pins,[role]:id('f')});
    assert.throws(()=>installedImage(j.target,role==='gateway'?'runtime':role),/image|fingerprint/i,role);
  }
  write({...pins,gateway:null,gatewayReference:null});assert.throws(()=>installedImage(j.target,'runtime'),/image|fingerprint/i);
  write(pins);
  writeFileSync(join(j.target.workDir,'compose.migration.json'),JSON.stringify({services:{gateway:{image:id('f')}}}),{mode:0o600});
  const {networkEffects}=await import('../lib/effects.mjs');
  const bound=l.e.run;
  l.e.run=(command,argv,opts)=>argv.includes('config')?{code:0,stdout:'{}'}:bound(command,argv,opts);
  await assert.rejects(networkEffects(l.e).migrationComposeConfig(j.target),/gateway.*image|image.*overlay/i);
});

test('offline transfer refuses a lost fence or a replaced reserved volume before creating an import helper', async () => {
  const l = lab();
  mkdirSync(l.record.workDir, {mode:0o700});
  const j = await journal(l);
  Object.assign(l.images.podman, l.images.docker);
  l.e.verifyStagedMigrationConfig = async () => {};
  l.e.qualifyMigrationTarget = async () => {};
  await l.e.prepareMigration(j);
  l.stores.docker.container = [];
  j.phase = 'source-fenced';
  writeFileSync(join(l.record.root,'installation.json'), JSON.stringify({...l.record,migration:j}));
  await assert.rejects(() => l.e.transferMigrationState(j, async () => false), /fenc/i);
  l.stores.podman.volume[0].CreatedAt = '2026-07-01T10:00:00Z';
  await assert.rejects(() => l.e.transferMigrationState(j, async () => true), /custody/i);
  assert.equal(l.calls.some(([,args]) => args.includes('run')), false);
});

test('bound migration rechecks actual archive capacity and streams only to the exact inactive destination', async () => {
  const {createHash} = await import('node:crypto');
  const {readSync,writeSync} = await import('node:fs');
  const bytes = Buffer.from([255,0,9,128]), digest = createHash('sha256').update(bytes).digest('hex');
  const l = lab(); mkdirSync(l.record.workDir, {mode:0o700});
  const j = await journal(l);
  Object.assign(l.images.podman,l.images.docker);
  l.e.verifyStagedMigrationConfig = async () => {};
  l.e.qualifyMigrationTarget = async () => {};
  await l.e.prepareMigration(j);
  l.stores.docker.container = [];
  j.phase = 'source-fenced';
  writeFileSync(join(l.record.root,'installation.json'), JSON.stringify({...l.record,migration:j}));
  const run = l.e.run, operations = [];
  let short = true, exported = false, isolation = 0;
  const mounts = l.e.verifyMigrationMountIsolation;
  l.e.verifyMigrationMountIsolation = async journal => { isolation++; return mounts(journal); };
  l.e.measureMigrationSpace = async (_source,_target,_images,{archiveBytes}) => ({requiredBytes:archiveBytes ? 3*archiveBytes : 1,
    freeBytes:short && exported ? bytes.length : 100000,exportLimitBytes:49967});
  l.e.run = async (engine,args,options) => {
    if (!args.includes('run')) return run(engine,args,options);
    const operation = args.find(arg => arg.startsWith('network.ours.migration-helper=')).split('=')[1];
    operations.push([engine,operation]);
    assert.ok(args.includes('--log-driver=none') && args.includes('--read-only') && args.includes(id('d')));
    if (operation === 'export') {
      writeSync(options.stdoutFd,Buffer.concat([Buffer.from(digest+'\n'),bytes]));
      exported = true;
    }
    if (operation === 'import') {
      assert.ok(args.includes(j.target.project+'_server-storage:/storage:nocreate,nocopy'));
      const actual = Buffer.alloc(bytes.length); assert.equal(readSync(options.stdinFd,actual,0,actual.length,null),actual.length);
      assert.deepEqual(actual,bytes);
      return {code:0,stdout:digest+'\n'};
    }
    return {code:0,stdout:''};
  };
  let fences = 0;
  const fence = async () => { fences++; return true; };
  await assert.rejects(l.e.transferMigrationState(j,fence), /measured private archive/);
  assert.deepEqual(operations,[['docker','prepare-source'],['docker','export']]);
  short = false;
  assert.equal(await l.e.transferMigrationState(j,fence),true);
  assert.deepEqual(operations.slice(-4),[['docker','prepare-source'],['docker','export'],['podman','init-target'],['podman','import']]);
  assert.equal(fences,isolation);
});

test('configure effects cleanly fence the original container, publish only the committed runtime and retry target readiness', async () => {
  const l = lab();
  mkdirSync(l.record.workDir, {mode:0o700});
  Object.assign(l.images.podman,l.images.docker);
  l.e.verifyStagedMigrationConfig = async () => {};
  l.e.qualifyMigrationTarget = async () => {};
  const j = await journal(l);
  await l.e.prepareMigration(j);
  const old = l.stores.docker.container[0], log = [];
  const save = phase => {
    j.phase = phase;
    writeFileSync(join(l.record.root,'installation.json'), JSON.stringify({...(['committed','activated'].includes(phase) ? j.target : j.source),migration:j}));
  };
  const run = l.e.run;
  l.e.run = async (engine,args,options) => {
    if (args.includes('rm') && args.at(-1) === old.Id) {
      assert.equal(engine,'docker'); assert.equal(old.State.Running,false);
      log.push('remove source'); l.stores.docker.container = [];
      return {code:0,stdout:''};
    }
    return run(engine,args,options);
  };
  l.e.verifyMigrationDaemon = async () => { log.push('authenticated daemon'); };
  let failReadiness = true;
  l.e.serverLifecycle = async (r,op,services) => {
    log.push([r.engineBinding.engine,op,...services]);
    if (op === 'stop' && services.includes('daemon')) old.State = {Running:false,Status:'exited',ExitCode:0,Dead:false,OOMKilled:false};
    if (op === 'start' && services.includes('daemon')) {
      const daemon = structuredClone(old);
      daemon.HostConfig = {RestartPolicy:{Name:'unless-stopped'}};
      daemon.Id = 'f'.repeat(64); daemon.State = {Running:true,Health:{Status:'healthy'}};
      daemon.NetworkSettings.Networks[r.project+'_ours'].NetworkID = l.stores.podman.network[0].Id;
      l.stores.podman.container = [daemon];
      if (failReadiness) throw Error('readiness interrupted');
    }
  };
  l.e.confirmDockerWritersStopped = async () => {assert.equal(old.State.ExitCode,0);log.push('proved exit');};
  await assert.rejects(async () => l.e.activateMigrationTarget(j), /authority|committed/i);
  assert.equal(await l.e.fenceMigrationSource(j), true);
  assert.ok(log.indexOf('proved exit') < log.indexOf('remove source'));
  save('source-fenced');
  l.e.transferMigrationState = async (current, prove) => {assert.equal(await prove(current),true); return true;};
  assert.equal(await l.e.verifyMigrationTarget(j),true);
  assert.equal(existsSync(join(l.record.workDir,'migration-images.json')),false);
  save('committed');
  const staged = join(j.staging.path,'runtime');
  const pinFile = join(staged,'migration-images.json');
  const pins = readFileSync(pinFile);
  writeFileSync(pinFile,'{}');
  await assert.rejects(l.e.activateMigrationTarget(j),/staged target runtime changed/i);
  assert.equal(existsSync(join(l.record.workDir,'migration-images.json')),false);
  writeFileSync(pinFile,pins);
  // Owner M1: a runtime proof persisted by an earlier installer (mode-hashed digest,
  // no format field) is refused explicitly, identically before and after a
  // chmod-only change, i.e. the refusal does not depend on mode.
  {
    const {createHash} = await import('node:crypto');
    const {readdirSync,lstatSync} = await import('node:fs');
    const legacy = dir => { const rows=[]; const walk=(p,rel)=>{ const st=lstatSync(p);
      if (st.isDirectory()) { for (const c of readdirSync(p).sort()) walk(join(p,c),join(rel,c)); }
      else rows.push([rel,st.mode&0o777,createHash('sha256').update(readFileSync(p)).digest('hex')]); };
      walk(dir,''); return createHash('sha256').update(JSON.stringify(rows)).digest('hex'); };
    const proofFile = join(j.staging.path,'runtime-proof.json'), proof = readFileSync(proofFile);
    const {format, ...current} = JSON.parse(proof);
    assert.equal(format, 2);
    writeFileSync(proofFile, JSON.stringify({...current, target: legacy(staged)}));
    await assert.rejects(l.e.activateMigrationTarget(j),/prepared by an earlier installer version/i);
    chmodSync(pinFile,0o664);
    await assert.rejects(l.e.activateMigrationTarget(j),/prepared by an earlier installer version/i);
    chmodSync(pinFile,0o600); writeFileSync(proofFile, proof);
  }
  // Owner M1: a chmod-only change to the staged runtime is not custody change; the
  // activation below must get past the staged-runtime digest to the publication check.
  chmodSync(pinFile,0o664); chmodSync(staged,0o775);
  // Power was lost between moving the source runtime aside and installing the target.
  const {renameSync,symlinkSync,unlinkSync,readlinkSync} = await import('node:fs');
  renameSync(l.record.workDir,join(j.staging.path,'source-runtime'));
  symlinkSync('foreign-missing',l.record.workDir);
  await assert.rejects(l.e.activateMigrationTarget(j),/conflicting runtime publication/i);
  assert.equal(readlinkSync(l.record.workDir),'foreign-missing');
  unlinkSync(l.record.workDir);
  await assert.rejects(l.e.activateMigrationTarget(j),/readiness interrupted/);
  assert.ok(existsSync(join(l.record.workDir,'migration-images.json')));
  failReadiness = false;
  const attempts = log.filter(row=>Array.isArray(row)&&row[0]==='podman'&&row[1]==='start').length;
  assert.equal(await l.e.activateMigrationTarget(j),true);
  assert.equal(log.filter(row=>Array.isArray(row)&&row[0]==='podman'&&row[1]==='start').length,attempts);
  save('activated');
  // Resume a legacy receipt after remount: device changed, inode did not.
  const {lstatSync} = await import('node:fs');
  const st = lstatSync(j.staging.path,{bigint:true});
  const receipt = j.staging.path+'.retiring.json';
  writeFileSync(receipt,JSON.stringify({id:j.id,instanceId:j.source.instanceId,inode:(st.dev+1n)+':'+(st.ino+1n)}),{mode:0o600});
  await assert.rejects(l.e.retireMigrationStaging(j),/Staging directory replaced/);
  writeFileSync(receipt,JSON.stringify({id:j.id,instanceId:j.source.instanceId,inode:(st.dev+1n)+':'+st.ino}),{mode:0o600});
  await l.e.retireMigrationStaging(j);
  await l.e.retireMigrationStaging(j);
  assert.equal(existsSync(j.staging.path),false);
  assert.equal(l.stores.docker.volume.length,2);
  assert.equal(log.some(row=>Array.isArray(row)&&row[0]==='docker'&&row[1]==='start'),false);
});

test('configure switches a deliberately stopped Quadlet installation to Compose in place and removes its owned boot definitions', async () => {
  const {configureMigration} = await import('../lib/backend-migration.mjs');
  const l = lab(), {record,e} = l;
  const podman = (await inspect(l)).inventory.containerBinding;
  Object.assign(record,{containerEngine:'podman',containerOrchestrator:'quadlet',containerBinding:podman});
  record.engineBinding={engine:'podman',endpoint:podman.socket,storeId:'7'.repeat(64)};
  e.localStoreIdentity=()=>['30','530580819'];
  mkdirSync(record.workDir,{mode:0o700});
  const quadlet = join(record.root,'quadlet'), units = join(e.home,'.config/containers/systemd');
  mkdirSync(quadlet,{mode:0o700}); mkdirSync(units,{recursive:true,mode:0o700});
  writeFileSync(join(quadlet,'intent.json'),JSON.stringify({desired:[],suspended:[],resumeRunning:[]}),{mode:0o600});
  writeFileSync(join(record.root,'installation.json'),JSON.stringify(record),{mode:0o600});
  const marker = '# Ours Quadlet '+record.instanceId+' '+JSON.stringify(record.root)+'\n';
  for (const service of record.services) writeFileSync(join(units,record.project+'-'+service+'.container'),marker+'[Container]\n',{mode:0o600});
  writeFileSync(join(units,'foreign.container'),'foreign\n');
  l.stores.podman = l.stores.docker; l.stores.podman.container = []; l.images.podman = l.images.docker;
  e.portState = async ()=>'refused';
  e.verifyStagedMigrationConfig = async ()=>{};
  e.qualifyMigrationTarget = async ()=>{};
  const resources = structuredClone([l.stores.podman.network,l.stores.podman.volume]);
  const run = e.run, helpers = [];
  e.run = async (engine,args,options) => {
    if (engine === 'systemctl' && args.includes('LoadState')) {
      const file = join(units,args.find(a=>a.endsWith('.service')).replace(/\.service$/,'.container'));
      return {code:0,stdout:existsSync(file) ? 'LoadState=loaded\nSourcePath='+file+'\nFragmentPath=/run/user/'+process.getuid()+'/systemd/generator/owned.service\nActiveState=inactive' : 'LoadState=not-found\nActiveState=inactive'};
    }
    if (args.includes('container') && args.includes('exists')) return {code:1,stdout:''};
    if (args.includes('run')) {
      helpers.push(args.find(a=>a.startsWith('network.ours.migration-helper=')).split('=')[1]);
      return {code:0,stdout:''};
    }
    return run(engine,args,options);
  };
  assert.equal(await configureMigration(record,{containerEngine:'podman',containerOrchestrator:'compose',confirm:true},e),0);
  const completed = JSON.parse(readFileSync(join(record.root,'installation.json')));
  assert.equal(completed.containerOrchestrator,'compose');
  assert.equal(completed.migration,undefined);
  assert.deepEqual(completed.protectedGenerations,[]);
  assert.deepEqual([l.stores.podman.network,l.stores.podman.volume],resources);
  assert.deepEqual(helpers,['prepare-source','validate']);
  assert.deepEqual(JSON.parse(readFileSync(join(record.root,'compose-intent.json'))).services,{daemon:false,cowork:false});
  assert.equal(readFileSync(join(units,'foreign.container'),'utf8'),'foreign\n');
  for (const service of record.services) assert.equal(existsSync(join(units,record.project+'-'+service+'.container')),false);
  assert.equal(l.stores.podman.container.length,0);
});

test('precommit recovery proves target isolation before restoring source and deleting its exact inactive reservations',async()=>{
  const l=lab(), {e,record}=l;
  mkdirSync(record.workDir,{mode:0o700});
  writeFileSync(join(record.workDir,'docker-compose.yaml'),'original configuration\n',{mode:0o600});
  Object.assign(l.images.podman,l.images.docker);
  e.verifyStagedMigrationConfig=async()=>{};
  e.qualifyMigrationTarget=async()=>{};
  const j=await journal(l);
  await e.prepareMigration(j);
  j.recovery='source';
  writeFileSync(join(record.root,'installation.json'),JSON.stringify({...record,migration:j}));
  l.stores.docker.container[0].State.Health={Status:'healthy'};
  l.stores.docker.container[0].HostConfig={RestartPolicy:{Name:'unless-stopped'}};
  const foreign={Id:'f'.repeat(64),Name:'unrelated',Mounts:[{Type:'volume',Name:j.staging.target.volumes.storage}],State:{Running:true}};
  l.stores.podman.container.push(foreign);
  const starts=[];
  e.serverLifecycle=async (...args)=>starts.push(args);
  e.verifyMigrationDaemon=async()=>starts.push('authenticated');
  await assert.rejects(e.recoverMigrationSource(j),/attached writer|fenc/i);
  assert.deepEqual(starts,[]);
  foreign.Mounts=[];
  const reserved=l.stores.podman.volume[0], saved=reserved.CreatedAt;
  reserved.CreatedAt='2026-03-02T10:00:00Z';
  await assert.rejects(e.recoverMigrationSource(j),/changed before rollback/);
  assert.deepEqual(starts,[]);
  reserved.CreatedAt=saved;
  const run=e.run;
  e.run=async(engine,args,options)=>{
    if (engine==='podman' && args.includes('rm')) {
      const kind=args[args.indexOf('rm')-1], id=args.at(-1);
      l.stores.podman[kind]=l.stores.podman[kind].filter(v=>(v.Id??v.Name)!==id);
      return {code:0,stdout:''};
    }
    return run(engine,args,options);
  };
  // Owner M1: source recovery with a proof from an earlier installer (no format)
  // refuses explicitly, before any start, and names the remedy.
  {
    const proofFile=join(j.staging.path,'runtime-proof.json'), proof=readFileSync(proofFile);
    const {format,...legacy}=JSON.parse(proof);
    writeFileSync(proofFile,JSON.stringify(legacy));
    await assert.rejects(e.recoverMigrationSource(j),/prepared by an earlier installer version; finish or roll it back with that installer version/);
    assert.deepEqual(starts,[]);
    writeFileSync(proofFile,proof);
  }
  // Owner M1: the content-only custody digest still refuses a content change to the
  // retained source runtime before any start, and accepts a chmod-only change.
  {
    const config=join(record.workDir,'docker-compose.yaml');
    writeFileSync(config,'edited configuration\n');
    await assert.rejects(e.recoverMigrationSource(j),/Original runtime changed during source recovery/);
    assert.deepEqual(starts,[]);
    writeFileSync(config,'original configuration\n');
    chmodSync(config,0o664); chmodSync(record.workDir,0o775);
  }
  assert.equal(await e.recoverMigrationSource(j),true);
  assert.deepEqual(starts,['authenticated']);
  reserved.CreatedAt='2026-03-02T10:00:00Z';
  await assert.rejects(e.retireMigrationStaging(j),/changed before rollback/);
  reserved.CreatedAt=saved;
  await e.retireMigrationStaging(j);
  assert.deepEqual(l.stores.podman.container,[foreign]);
  assert.equal(l.stores.podman.volume.length,0); assert.equal(l.stores.podman.network.length,0);
  assert.equal(l.stores.docker.volume.length,2);
  assert.equal(readFileSync(join(record.workDir,'docker-compose.yaml'),'utf8'),'original configuration\n');
});

test('foreign named volumes are checked by their local backing path on both engines',async()=>{
  const l=lab(), j=await journal(l);
  await l.e.reserveMigrationGeneration(j);
  for (const [engine,other] of [['docker','podman'],['podman','docker']]) {
    const store=l.stores[engine], protectedPath=l.stores[other].volume[1].Mountpoint;
    const foreign={Id:'f'.repeat(64),Name:'unrelated',Mounts:[{Type:'volume',Name:'external-volume'}]};
    const volume={Name:'external-volume',Driver:'local',Options:{type:'none',o:'bind,rw',device:protectedPath+'/subdir'},Mountpoint:'/unrelated/_data'};
    store.container.push(foreign); store.volume.push(volume);
    await assert.rejects(l.e.verifyMigrationMountIsolation(j),/backing|volume|overlap/i);
    volume.Options.device='/unrelated/source';
    assert.equal(await l.e.verifyMigrationMountIsolation(j),true);
    volume.Options=null;
    volume.Mountpoint=protectedPath;
    await assert.rejects(l.e.verifyMigrationMountIsolation(j),/backing|volume|overlap/i);
    volume.Mountpoint='/unrelated/_data';
    assert.equal(await l.e.verifyMigrationMountIsolation(j),true);
    volume.Driver='unqualified-plugin';
    await assert.rejects(l.e.verifyMigrationMountIsolation(j),/driver|backing/i);
    volume.Driver='local'; volume.Options={type:'overlay',o:'opaque'};
    await assert.rejects(l.e.verifyMigrationMountIsolation(j),/backing|options/i);
    store.volume.pop();
    await assert.rejects(l.e.verifyMigrationMountIsolation(j),/volume identity/i);
    store.container.pop();
  }
});

test('ordinary pinned start keeps the only project tag for the retained maintenance image',async()=>{
  const l=lab(),j=await journal(l), target=j.target;
  const {policyHash,installedImage}=await import('../lib/image-acquisition.mjs');
  mkdirSync(target.workDir,{mode:0o700});
  writeFileSync(join(target.workDir,'migration-images.json'),JSON.stringify({
    version:1,project:target.project,instanceId:target.instanceId,policy:policyHash(readFileSync(target.sourcesPath)),
    storeId:j.targetBinding.storeId,releaseFingerprint:j.releaseFingerprint,runtime:id('c'),maintenance:id('d'),gateway:null,gatewayReference:null
  }),{mode:0o600});
  Object.assign(l.images.podman,l.images.docker);
  const run=l.e.run;
  l.e.run=async(engine,args,options)=>{
    if(args.includes('compose') && args.includes('config')) return {code:0,stdout:'{"services":{}}'};
    if(args.includes('compose') && args.includes('up')) return {code:0,stdout:''};
    if(args.includes('image') && args.includes('rm')) {
      const tag=args.at(-1),v=l.images.podman[tag];
      delete l.images.podman[tag]; delete l.images.podman[v.Id];
      return {code:0,stdout:''};
    }
    return run(engine,args,options);
  };
  await l.e.serverLifecycle(target,'start',['daemon']);
  assert.equal(l.images.podman[target.project+':maintenance']?.Id,id('d'));
  assert.ok(l.images.podman[installedImage(target,'maintenance')]);
});

test('interrupted staging initialization retries with complete ownership and preserves a foreign collision',async()=>{
  const l=lab(),j=await journal(l);
  mkdirSync(j.source.workDir,{mode:0o700});
  Object.assign(l.images.podman,l.images.docker);
  l.e.verifyStagedMigrationConfig=async()=>{}; l.e.qualifyMigrationTarget=async()=>{};
  const fs=await import('node:fs');
  const owner={version:1,id:j.id,instanceId:j.source.instanceId,source:j.sourceBinding,target:j.targetBinding};
  const interrupted=mkdtempSync(j.staging.path+'.init-');
  writeFileSync(join(interrupted,'owner.json'),JSON.stringify(owner),{mode:0o600});
  const inode=fs.lstatSync(interrupted).ino;
  const foreign=mkdtempSync(j.staging.path+'.init-');
  writeFileSync(join(foreign,'sentinel'),'unrelated');
  mkdirSync(j.staging.path,{mode:0o700});
  await assert.rejects(l.e.prepareMigration(j),/foreign migration staging directory/i);
  assert.ok(existsSync(interrupted));
  fs.rmdirSync(j.staging.path);
  await l.e.prepareMigration(j);
  assert.equal(fs.lstatSync(j.staging.path).ino,inode);
  assert.deepEqual(JSON.parse(readFileSync(join(j.staging.path,'owner.json'))),owner);
  assert.equal(readFileSync(join(foreign,'sentinel'),'utf8'),'unrelated');
});
