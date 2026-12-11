/** Disposable, offline Compose qualification of already-built images; never publishes. */
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {bindPodman, runContainer} from '../packages/installer/lib/container-engine.mjs';

const selectedEngine=process.env.OURS_TEST_CONTAINER_ENGINE??'docker';
if(!['docker','podman'].includes(selectedEngine))throw Error('Unsupported regression container engine');
const project='ours-security-'+randomUUID().replaceAll('-','');
const env={...process.env,OURS_IMAGE:process.env.OURS_TEST_RUNTIME_IMAGE??'ours-ci-server:runtime',OURS_MAINTENANCE_IMAGE:process.env.OURS_TEST_MAINTENANCE_IMAGE??'ours-ci-server:maintenance',
 OURS_UID:'1000',OURS_GID:'1000',OURS_DAEMON_ID:randomUUID(),OURS_MESSENGER_IDENTITY:'security-regression',
 OURS_BROKER_URL:'ws://127.0.0.1:9',OURS_COWORK_PORT:'3052'};
const effects={env,platform:{platform:process.platform},run:async(command,args,options={})=>({
 code:0,stdout:execFileSync(command,args,{env:{...env,...options.env},encoding:'utf8',timeout:options.timeout??240000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']})
})};
const record={mode:'docker',containerEngine:selectedEngine};
if(selectedEngine==='podman')await bindPodman(effects,record);
const engine=async args=>(await runContainer(effects,record,args)).stdout;
const shipped=new URL('../packages/installer/assets/docker-compose.yaml',import.meta.url).pathname;
const config=JSON.parse(await engine(['compose','-f',shipped,'-p',project,'--profile','*','config','--format','json']));
delete config.name; delete config.secrets;
config.services.daemon.entrypoint=['node','/opt/ours/docker/daemon-client-prefix.mjs'];
config.services.daemon.environment.OURS_DAEMON_CLIENT_PREFIX_PORT='3054';
config.services['state-operation'].environment.OURS_STATE_DOMAIN='server';
for(const service of Object.values(config.services)){delete service.build; delete service.ports;delete service.restart;service.pull_policy='never';}
for(const [name,network] of Object.entries(config.networks)){delete network.name;network.internal=true;}
for(const volume of Object.values(config.volumes))delete volume.name;
const root=mkdtempSync(join(tmpdir(),'ours-security-regression-'));
const path=join(root,'compose.json');writeFileSync(path,JSON.stringify(config));
const compose=args=>engine(['compose','-f',path,'-p',project,...args]);
const services=['daemon','telegram','cowork','messenger'];
const cli=async args=>{
 await compose(['exec','-T','daemon','node','-e',`require('fs').mkdirSync('/tmp/regression-client',{mode:0o700,recursive:true});require('fs').writeFileSync('/tmp/regression-client/profile.json',JSON.stringify({serverUrl:'http://127.0.0.1:3054',endpoint:'http://127.0.0.1:3054/daemon',expectedInstanceId:process.env.OURS_DAEMON_ID,credentialPath:'/var/lib/ours/daemon-token'}),{mode:0o600});`]);
 return compose(['exec','-T','daemon','env','-u','OURS_CONFIG','-u','OURS_STATE_DIR','-u','OURS_PORT','-u','OURS_DAEMON_ID','node','/opt/ours/node_modules/@ours.network/cli/dist/cli.js',...args,'--config','/tmp/regression-client/profile.json','--json']);
};
try{
 console.log((await compose(['run','--rm','--no-deps','prepare'])).trim());
 console.log((await compose(['run','--rm','--no-deps','access'])).trim());
 console.log((await compose(['run','--rm','--no-deps','access','access-issue'])).trim());
 await compose(['up','--no-build','-d','--wait','--wait-timeout','180','daemon']);
 // Messenger is bound to this identity (OURS_MESSENGER_IDENTITY): an application identity of the default principal.
 const created=JSON.parse(await cli(['identity','create','--name','security-regression','--type','application']));
 assert.ok(created && typeof created==='object');
 console.log('Isolated daemon initialized; identity created in the default principal with the official CLI.');
 await compose(['up','--no-build','-d','--wait','--wait-timeout','180',...services]);
 const checks=String.raw`
 const assert=require('node:assert/strict'),fs=require('node:fs'),{createRequire}=require('node:module');
 (async()=>{
 const db=require('better-sqlite3')(':memory:');assert.equal(db.prepare('select 42 as value').get().value,42);db.close();
 await import('@adapt-toolkit/sdk-native');
 const requireNotification=createRequire('/opt/ours/node_modules/@ours.network/notifications/package.json');
 assert.equal(requireNotification('ws/package.json').version,'8.23.1');
 const {WebSocketServer,WebSocket}=requireNotification('ws');
 const server=new WebSocketServer({port:0,host:'127.0.0.1'});
 await new Promise(resolve=>server.once('listening',resolve));
 server.on('connection',socket=>socket.on('message',data=>socket.send(data)));
 const client=new WebSocket('ws://127.0.0.1:'+server.address().port);
 await new Promise((resolve,reject)=>{client.once('error',reject);client.once('open',()=>client.send('regression'));client.once('message',data=>{try{assert.equal(String(data),'regression');resolve();}catch(e){reject(e);}});});
 await new Promise(resolve=>{client.once('close',resolve);client.close();});await new Promise(resolve=>server.close(resolve));
 for(const p of ['/usr/local/bin/npm','/usr/local/bin/npx','/usr/local/bin/yarn'])assert.equal(fs.existsSync(p),false);
 assert.equal((await fetch('http://127.0.0.1:8420/api/healthz')).status,200);
 assert.equal((await fetch('http://127.0.0.1:49677/healthz')).status,200);
 const token=fs.readFileSync('/credentials/messenger/daemon-token','utf8').trim();
 assert.equal((await fetch('http://127.0.0.1:49677/api/v1/summary',{headers:{'x-ours-api-token':token}})).status,200);
 assert.equal((await fetch('http://127.0.0.1:49677/api/v1/send',{method:'POST'})).status,401);
 console.log('SQLite, ADAPT import, notifications ws echo, Messenger/notification health and unauthorized request refusal passed.');
 })().catch(e=>{console.error(e);process.exit(1)});`;
 console.log((await compose(['exec','-T','messenger','node','-e',checks])).trim());
 await compose(['restart',...services]);
 await compose(['up','--no-build','-d','--wait','--wait-timeout','180',...services]);
 await compose(['stop',...services]);
 await compose(['run','--rm','--no-deps','state-operation','backup','server','security-regression']);
 await compose(['run','--rm','--no-deps','state-operation','restore','server','security-regression']);
 await compose(['up','--no-build','-d','--wait','--wait-timeout','180',...services]);
 const retained=await cli(['identity','list']);
 assert.ok(retained.includes('security-regression'),'Identity must survive backup/restore');
 console.log('Real maintenance image backup/restore retained the identity and service health.');
 const raw=(await compose(['ps','--format','json'])).trim();
 const states=raw.startsWith('[')?JSON.parse(raw):raw.split('\n').map(line=>JSON.parse(line));
 for(const service of services)assert.equal(states.find(s=>s.Service===service)?.Health,'healthy');
 console.log(JSON.stringify({project,engine:selectedEngine,services:states.map(s=>({service:s.Service,state:s.State,health:s.Health})),
  restarted:true,backupRestore:true,network:'internal, no published ports',passed:true}));
}catch(error){
 try{console.error(await compose(['logs','--no-color','--tail','30',...services]));}catch{}
 throw error;
}finally{
 try{await compose(['down','--volumes','--remove-orphans']);}finally{rmSync(root,{recursive:true,force:true});}
}
