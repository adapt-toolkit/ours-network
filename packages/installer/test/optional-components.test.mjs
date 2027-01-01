import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSetupArgs, collectSetupOptions } from '../lib/setup-options.mjs';
import { realEffects } from '../lib/effects.mjs';
import { gatewayDiscovery, gatewayNginx, validateGatewayDiscovery } from '../lib/gateway.mjs';
import { recoveryCompose } from '../lib/docker-recovery.mjs';
import { runConfigure, parseConfigureArgs } from '../lib/configure.mjs';
import { retainOptionalComponents, selectedOptionalComponents } from '../lib/optional-components.mjs';
import { runSetup } from '../lib/setup.mjs';
const root='/home/u/ours';
const record=()=>({schema:2,root,mode:'docker',project:'ours-workspace',projectNaming:1,instanceId:'11111111-1111-1111-1111-111111111111',workDir:root+'/runtime',sourcesPath:root+'/sources.json',configPath:root+'/storage/state/daemon/config.json',services:['daemon','telegram','cowork','messenger','gateway'],gateway:{version:1},port:3050,coworkPort:3052,messengerPort:8420});
const args=['server','--mode=docker','--state-dir='+root];
test('setup accepts only explicit valid server optional components',()=>{
 assert.deepEqual(parseSetupArgs([...args,'--optional-components=none']).optionalComponents,[]);
 assert.deepEqual(parseSetupArgs([...args,'--optional-components=telegram']).optionalComponents,['telegram']);
 for(const value of ['telegram,telegram','none,telegram','cowork','notifications'])assert.throws(()=>parseSetupArgs([...args,'--optional-components='+value]));
 assert.throws(()=>parseSetupArgs(['client','--config=/x','--integrations=none','--optional-components=none']));
 assert.throws(()=>parseSetupArgs([...args,'--plugin-only','--optional-components=telegram']));
});
test('fresh workspace enables Telegram by default; explicit none opts out; native selection is retained in services',()=>{
 const effects=realEffects({env:{},home:'/home/u'});
 for(const mode of ['docker','packages']){
  assert.equal(effects.newInstallation('/unlikely-new-ours-test-directory',mode).services.includes('telegram'),true);
  assert.equal(effects.newInstallation('/unlikely-new-ours-test-directory',mode,{optionalComponents:['telegram']}).services.includes('telegram'),true);
  assert.equal(effects.newInstallation('/unlikely-new-ours-test-directory',mode,{optionalComponents:[]}).services.includes('telegram'),false);
 }
 assert.deepEqual(retainOptionalComponents({},record()),['telegram']);
 assert.throws(()=>retainOptionalComponents({optionalComponents:[]},record()),/configure/);
 // A deliberate earlier opt-out survives update/repair: the new default never re-enables it.
 const optedOut={...record(),services:record().services.filter(s=>s!=='telegram')};
 assert.deepEqual(retainOptionalComponents({},optedOut),[]);
 assert.throws(()=>retainOptionalComponents({optionalComponents:['telegram']},optedOut),/configure/);
});
test('disabled Telegram is absent from gateway discovery/routes and Compose default activation',()=>{
 const next={...record(),services:record().services.filter(s=>s!=='telegram')};
 const discovery=gatewayDiscovery(next);assert.equal(discovery.services.telegram,undefined);
 assert.doesNotThrow(()=>validateGatewayDiscovery('http://127.0.0.1:3050',discovery,'/credential'));
 assert.doesNotMatch(gatewayNginx(next),/tg-connector|http:\/\/telegram/);
 assert.deepEqual(recoveryCompose(next).services.telegram,{profiles:['optional-telegram']});
 assert.equal(gatewayDiscovery(record()).services.telegram,'/tg-connector');
});
function fixture({enabled=true,running=true}={}){
 const initial=record();if(!enabled)initial.services=initial.services.filter(s=>s!=='telegram');
 const files=new Map([[root+'/installation.json',structuredClone(initial)]]),events=[];
 const effects={home:'/home/u',env:{},interactive:false,out:t=>events.push(['out',t]),readJson:p=>structuredClone(files.get(p)??null),
 writeJson:(p,s)=>{events.push(['write',p]);files.set(p,JSON.parse(s));},removeFile:p=>{events.push(['removeFile',p]);files.delete(p);},
 withInstallationLock:async(_r,f)=>f(),serverPreflight:async()=>events.push(['preflight']),
 serverLifecycle:async(r,op,services)=>{events.push([op,services]);return op==='status'?(running?[...initial.services]:[]):undefined;},
 serverRemoveServices:async(r,services)=>events.push(['removeServices',services]),prepareInstallation:async r=>events.push(['prepare',r.services]),
 prepareServerVolumes:async()=>events.push(['prepareVolumes']),serverAccess:async()=>events.push(['access']),verifyGateway:async()=>events.push(['verify']),
 };
 return {effects,files,events};
}
test('configure removes only Telegram service, preserves data, versions and all other running services',async()=>{
 const f=fixture();assert.equal(await runConfigure(['--state-dir',root,'--disable','telegram'],f.effects),0);
 const next=f.files.get(root+'/installation.json');assert.deepEqual(selectedOptionalComponents(next),[]);
 assert.deepEqual({...next,services:record().services},record());
 assert.deepEqual(f.events.filter(e=>e[0]==='removeServices'),[['removeServices',['telegram']]]);
 assert.deepEqual(f.events.filter(e=>e[0]==='start'),[['start',['gateway']]]);
 assert.deepEqual(f.events.filter(e=>e[0]==='write'),[['write',root+'/installation.json']]);
});
test('enable reuses credentials and starts Telegram when daemon is running; stopped installs stay stopped',async()=>{
 for(const running of [true,false]){
  const f=fixture({enabled:false,running});await runConfigure(['--state-dir',root,'--enable=telegram'],f.effects);
  assert.deepEqual(selectedOptionalComponents(f.files.get(root+'/installation.json')),['telegram']);
  assert(!f.events.some(e=>e[0]==='access'));
  assert.deepEqual(f.events.filter(e=>e[0]==='start'),running?[['start',['telegram']],['start',['gateway']]]:[]);
 }
});
test('configure refuses failed server preflight without changing selection or services',async()=>{
 const f=fixture({enabled:false});
 f.effects.serverPreflight=async()=>{throw Error('test capability unavailable');};
 await assert.rejects(runConfigure(['--state-dir',root,'--enable=telegram'],f.effects),/test capability unavailable/);
 assert.deepEqual(selectedOptionalComponents(f.files.get(root+'/installation.json')),[]);
 assert.deepEqual(f.events.filter(e=>['start','removeServices','prepare','write'].includes(e[0])),[]);
});
test('configure reports a service failure without introducing a recovery journal',async()=>{
 const f=fixture({enabled:false});
 f.effects.serverLifecycle=async(_r,op)=>{if(op==='status')return ['daemon','cowork','messenger','gateway'];throw new Error('test startup failure');};
 await assert.rejects(runConfigure(['--state-dir',root,'--enable=telegram'],f.effects),/startup failure/);
 assert.equal(f.files.has(root+'/component-transition.json'),false);
 assert.deepEqual(selectedOptionalComponents(f.files.get(root+'/installation.json')),[]);
});
test('invalid choices, previews and idempotent repeats do not mutate',async()=>{
 const f=fixture();await runConfigure(['--state-dir',root,'--disable=telegram','--dry-run'],f.effects);
 await runConfigure(['--state-dir',root,'--enable=telegram'],f.effects);
 assert(!f.events.some(e=>['write','prepare','removeServices'].includes(e[0])));
 assert.throws(()=>parseConfigureArgs(['--enable=telegram','--disable=telegram'],'/home/u'));

});
test('public configure command routes without setup identity/options requirements',async()=>{
 const f=fixture();assert.equal(await runSetup(['configure','--state-dir',root,'--disable=telegram','--dry-run'],f.effects),0);
});

test('the fresh wizard never asks about Telegram: enabled by default, an explicit choice is kept, an existing selection is retained',async()=>{
 for(const [preset,expected] of [[undefined,['telegram']],[['telegram'],['telegram']],[[],[]]]){
  const questions=[];
  const effects={home:'/home/u',interactive:true,readJson:()=>null,out:()=>{},select:async(q,_c,d)=>{questions.push(q);return d;},ask:async q=>{questions.push(q);return true;},
    multiselect:async q=>{questions.push(q);throw new Error('no multiselect expected');}};
  const options=await collectSetupOptions(effects,{scope:'server',mode:'docker',stateDir:root,name:'Ada',surname:'Lovelace',...(preset?{optionalComponents:preset}:{})});
  assert.deepEqual(options.optionalComponents,expected);
  assert(!questions.some(q=>/optional|Telegram/i.test(q)),questions.join(' | '));
 }
 const optedOut={...record(),services:record().services.filter(s=>s!=='telegram')};
 const effects={home:'/home/u',interactive:true,readJson:p=>p===root+'/installation.json'?optedOut:null,out:()=>{},select:async(_q,_c,d)=>d,ask:async()=>true,multiselect:async()=>{throw new Error('no multiselect expected');}};
 const options=await collectSetupOptions(effects,{scope:'server',mode:'docker',stateDir:root,name:'Ada',surname:'Lovelace',operation:'update',compatible:true});
 assert.deepEqual(options.optionalComponents,[]);
});
test('configure discovers an installation outside standard home folders from Compose ownership',async()=>{
 const f=fixture();f.effects.run=async(engine)=>{if(engine==='podman')throw Object.assign(new Error('missing'),{code:'ENOENT'});return {stdout:'ours-workspace\t'+root+'/runtime\n'};};
 assert.equal(await runConfigure(['--disable=telegram','--dry-run'],f.effects),0);
 assert(!f.events.some(e=>e[0]==='write'));
});

test('bound profile discovers its Docker workspace even when unrelated Podman is installed but stopped',async()=>{
 const f=fixture();f.effects.readManagedClientProfile=()=>({expectedInstanceId:record().instanceId});
 f.effects.run=async(engine)=>{if(engine==='podman')throw new Error('machine stopped');return {stdout:'ours-workspace\t'+root+'/runtime\n'};};
 assert.equal(await runConfigure(['--disable=telegram','--dry-run'],f.effects),0);
 f.effects.readManagedClientProfile=()=>({expectedInstanceId:'22222222-2222-2222-2222-222222222222'});
 await assert.rejects(runConfigure(['--disable=telegram','--dry-run'],f.effects),/Could not check/);
});

test('configure uses real generated overlays and lifecycle without changing retained credentials or unrelated services', async t => {
 const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
 const { tmpdir } = await import('node:os');
 const { join } = await import('node:path');
 const home = mkdtempSync(join(tmpdir(), 'ours-configure-real-'));
 t.after(() => rmSync(home, { recursive:true, force:true }));
 const effects = realEffects({home, env:{}, out:()=>{}});
 const root = join(home, 'installation');
 const record = effects.newInstallation(root, 'docker', {optionalComponents:['telegram']});
 mkdirSync(root, {mode:0o700});
 writeFileSync(record.sourcesPath, JSON.stringify({packages:{}}), {mode:0o600});
 writeFileSync(join(root,'installation.json'), JSON.stringify(record), {mode:0o600});
 const { installationPaths } = await import('../lib/plan.mjs');
 const { dirname } = await import('node:path');
 const credentials = Object.values(installationPaths(record).credentials);
 for (const credential of credentials) {
  mkdirSync(dirname(credential), {recursive:true,mode:0o700});
  writeFileSync(credential, 'retained-secret', {mode:0o600});
 }
 const calls=[]; let running=[...record.services];
 effects.run=async(engine,args)=>{
  assert.equal(engine,'docker');calls.push(args);
  if(args[0]==='compose') {
   const command=args.slice(args.indexOf('--project-name')+2);
   if(command[0]==='ps') return {code:0,stdout:command.includes('-aq')?'':JSON.stringify(running.filter(s=>command.includes(s)).map(Service=>({Service,State:'running'})))};
   if(command[0]==='stop') running=running.filter(s=>!command.slice(1).includes(s));
   if(command[0]==='up') running=[...new Set([...running,command.at(-1)])];
  }
  return {code:0,stdout:''};
 };
 // Engine acquisition/qualification and host preflight are separate contracts;
 // exercise production preparation, Compose command generation and lifecycle here.
 effects.serverPreflight=async()=>{};effects.acquireServerImages=async()=>{};
 effects.qualifyDockerRuntime=async()=>{};effects.qualifyGatewayRuntime=async()=>{};
 effects.imageIds=async()=>({});effects.recordOwnedImages=async()=>{};effects.verifyGateway=async()=>{};
 for(const enable of [false,true]) {
  calls.length=0;
  await runConfigure(['--state-dir',root, enable?'--enable=telegram':'--disable=telegram'],effects);
  const saved=JSON.parse(readFileSync(join(root,'installation.json')));
  assert.equal(saved.services.includes('telegram'),enable);
  assert.deepEqual({...saved,services:record.services},record);
  for (const credential of credentials) assert.equal(readFileSync(credential,'utf8'),'retained-secret');
  assert.deepEqual(JSON.parse(readFileSync(record.sourcesPath)),{packages:{}});
  const overlay=JSON.parse(readFileSync(join(record.workDir,'compose.recovery.json')));
  assert.deepEqual(overlay.services.telegram.profiles,enable?undefined:['optional-telegram']);
  assert.equal(readFileSync(join(record.workDir,'nginx.conf'),'utf8').includes('http://telegram'),enable);
  const compose=calls.filter(a=>a[0]==='compose').map(a=>a.slice(a.indexOf('--project-name')+2));
  assert.deepEqual(compose.filter(a=>a[0]==='up').map(a=>a.at(-1)),enable?['telegram','gateway']:['gateway']);
  assert.equal(compose.filter(a=>a[0]==='run'&&a.includes('prepare')).length,1);
  assert(!compose.some(a=>['stop','rm'].includes(a[0])&&a.some(v=>['daemon','cowork','messenger'].includes(v))));
 }
});

test('interactive configure defaults to the existing optional component flow', async () => {
 const f=fixture();
 f.effects.interactive=true;
 let choseAction=false;
 f.effects.select=async(_question, choices, defaultValue)=>{
  choseAction=true;
  assert.equal(defaultValue,'components');
  assert(choices.some(c=>c.value==='backend'));
  return defaultValue;
 };
 f.effects.multiselect=async(_question,choices,defaults)=>{
  assert.deepEqual(choices.map(c=>c.value),['telegram']);
  assert.deepEqual(defaults,['telegram']);
  return [];
 };
 assert.equal(await runConfigure(['--state-dir',root,'--dry-run'],f.effects),0);
 assert.equal(choseAction,true);
 assert(!f.events.some(e=>['write','prepare','removeServices'].includes(e[0])));
});
