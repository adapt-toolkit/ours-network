import { DAEMON_STARTUP_COMMAND_MS } from '../assets/scripts/runtime/recover.mjs';
import { resetResume } from './daemon-reset-recovery.mjs';
import { closeSync, constants, fsyncSync, openSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { atomicWriteConfig, snapshotConfig, restoreConfig } from './config.mjs';
import { runContainer } from './container-engine.mjs';
import { ownsProjectResource } from './project-names.mjs';
import { renderQuadletDeployment, quadletUnitName, quadletWord } from './quadlet-deployment.mjs';

const guardSource = readFileSync(new URL('../assets/scripts/quadlet/guard.mjs',import.meta.url),'utf8');
const fail = message => { throw new Error('Ours Quadlet: '+message); };
const marker = record => '# Ours Quadlet '+record.instanceId+' '+JSON.stringify(record.root)+'\n';
const unit = (record, service) => quadletUnitName(record,service)+'.service';
const servicePaths = (record, service, home) => {
  const name=quadletUnitName(record,service), root=join(record.root,'quadlet');
  return {source:join(home,'.config/containers/systemd',name+'.container'),
    drop:join(home,'.config/systemd/user',name+'.service.d','90-ours.conf'),
    plan:join(root,service+'.json'), guard:join(root,'guard.mjs')};
};
const sys = (effects,args,options={}) => effects.run('systemctl',['--user',...args],options);
function privateFile(path) {
  let st;try{st=lstatSync(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  // Type/link/owner/realpath only; permission bits are not validated (Owner M1).
  if(!st.isFile() || st.nlink!==1 || realpathSync(path)!==path || st.uid!==process.getuid()) fail('unsafe file '+path);
  return readFileSync(path,'utf8');
}
function safeDirectory(path) {
  if(!existsSync(path)) {
    const parent=dirname(path);
    if(!existsSync(parent)) safeDirectory(parent);
    if(realpathSync(parent)!==parent) fail('unsafe unit parent directory '+parent);
    mkdirSync(path,{mode:0o700});
  }
  const st=lstatSync(path);
  if(!st.isDirectory() || st.uid!==process.getuid() || realpathSync(path)!==path) fail('unsafe unit directory '+path);
}
function stateFile(record) { return join(record.root,'quadlet','intent.json'); }
export function readQuadletIntent(record) {
  const raw=privateFile(stateFile(record));
  if(raw===null) return {desired:[],suspended:[],resumeRunning:[]};
  const value=JSON.parse(raw);
  value.resumeRunning ??= [];
  for(const key of ['desired','suspended','resumeRunning']) if(!Array.isArray(value[key]) || new Set(value[key]).size!==value[key].length || value[key].some(s=>!['daemon','gateway','cowork','messenger','telegram'].includes(s))) fail('invalid retained boot intent');
  return value;
}
export function nextQuadletIntent(value, operation, selected, {temporary=false,resume,running=[],preparingResume=false}={}) {
  const desired=new Set(value.desired), suspended=new Set(value.suspended), resumeRunning=new Set(value.resumeRunning??[]);
  if(operation==='stop') for(const service of selected) {
    if(temporary) {
      if(!suspended.has(service)&&running.includes(service)) resumeRunning.add(service);
      suspended.add(service);
    } else { desired.delete(service); suspended.delete(service); resumeRunning.delete(service); }
  }
  if(operation==='start') {
    if(resume) for(const service of resume) { suspended.delete(service); if(!preparingResume) resumeRunning.delete(service); }
    else for(const service of selected) { desired.add(service); suspended.delete(service); resumeRunning.delete(service); }
  }
  return {desired:[...desired].sort(),suspended:[...suspended].sort(),resumeRunning:[...resumeRunning].sort()};
}
export function quadletResumeSelection(record, selected) {
  const intent=readQuadletIntent(record);
  return selected.filter(s=>intent.desired.includes(s)||intent.resumeRunning.includes(s));
}
const shouldBoot=(intent,service)=>intent.desired.includes(service)&&!intent.suspended.includes(service);
const withoutInstall=text=>text.replace(/\n\[Install\]\nWantedBy=default\.target\n$/,'');
const withIntent=(text,intent,service)=>withoutInstall(text)+(shouldBoot(intent,service)?'\n[Install]\nWantedBy=default.target\n':'');
async function loadedUnit(effects,record,service,source) {
  const result=await sys(effects,['show',unit(record,service),'-p','LoadState','-p','SourcePath','-p','FragmentPath','-p','ActiveState','-p','DropInPaths'],{allowCodes:[4]});
  const props=Object.fromEntries(result.stdout.trim().split('\n').map(row=>[row.slice(0,row.indexOf('=')),row.slice(row.indexOf('=')+1)]));
  if(props.LoadState!=='not-found' && (props.LoadState!=='loaded' || props.SourcePath!==source ||
    !props.FragmentPath?.startsWith(`/run/user/${process.getuid()}/systemd/generator/`))) fail('foreign or invalid unit '+unit(record,service));
  const expected=servicePaths(record,service,(effects.home ?? userInfo().homedir)).drop;
  if(props.DropInPaths && props.DropInPaths!==expected) fail('unexpected effective service drop-in '+unit(record,service));
  return props;
}
async function ownedFiles(effects,record,service,home) {
  const paths=servicePaths(record,service,home);
  const old=privateFile(paths.source), drop=privateFile(paths.drop);
  for(const [path,value] of [[paths.source,old],[paths.drop,drop]]) if(value!==null&&!value.startsWith(marker(record))) fail('foreign unit file '+path);
  if(existsSync(dirname(paths.drop))&&readdirSync(dirname(paths.drop)).some(name=>name!=='90-ours.conf')) fail('foreign service drop-in '+unit(record,service));
  const loaded=await loadedUnit(effects,record,service,paths.source);
  if(loaded.LoadState==='loaded' && ['active','activating','deactivating','reloading'].includes(loaded.ActiveState) && (drop===null||loaded.DropInPaths!==paths.drop)) fail('active service lacks effective owned stop guard: '+service);
  return {paths,old,drop};
}
async function checkResources(effects,record,definition) {
  for(const [kind,name] of [['network',definition.network],...definition.volumes.map(v=>['volume',v])]) {
    const [value]=JSON.parse((await runContainer(effects,record,[kind,'inspect',name])).stdout);
    if(!value || !ownsProjectResource(value,record) || value.Labels?.['com.docker.compose.project']!==record.project) fail('foreign '+kind+' '+name);
  }
}
export async function ownedQuadletContainer(effects,record,service) {
  const name=record.project+'-'+service+'-1';
  const result=await runContainer(effects,record,['container','inspect',name],{allowCodes:[1]});
  if(result.code===1) return null;
  const [value]=JSON.parse(result.stdout);
  if(!value || !ownsProjectResource(value,record) || value.Config?.Labels?.['com.docker.compose.service']!==service || value.Config?.Labels?.['com.docker.compose.project']!==record.project || value.Name?.replace(/^\//,'')!==name) fail('foreign container '+name);
  return value;
}
function generatorProbe(effects, migration) {
  const id = migration?.id ?? randomUUID();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) fail('invalid generator probe identity');
  const name = 'ours-quadlet-probe-'+id, directory = join(effects.home ?? userInfo().homedir,'.config/containers/systemd');
  const owner = migration ? '# Ours migration '+id+' '+JSON.stringify(migration.source.root)+'\n' : '';
  return {name,source:join(directory,name+'.container'),contents:owner+'[Container]\nImage=localhost/ours-quadlet-probe:never\nPull=never\nPodmanArgs=--rm=false --replace=false\n'};
}

function syncQuadletPath(path) {
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

async function removeGeneratorProbe(effects, probe, retiring = false) {
  const directory = dirname(probe.source);
  let anchor = directory;
  for (;;) {
    try {
      if (lstatSync(anchor).isDirectory() && realpathSync(anchor)===anchor) break;
    } catch (error) {
      if (!['ENOENT','ENOTDIR'].includes(error.code)) throw error;
    }
    const parent = dirname(anchor);
    if (parent===anchor) fail('cannot locate generator probe directory');
    anchor = parent;
  }
  if (anchor !== directory) {
    // This directory entry disappeared or is occupied by a foreign object.
    // Persist that fact without following or removing the replacement.
    syncQuadletPath(anchor);
    await sys(effects,['daemon-reload']);
    return;
  }
  const entry = lstatSync(probe.source,{throwIfNoEntry:false});
  if (retiring && entry && (!entry.isFile() || entry.uid!==process.getuid() || entry.nlink!==1 ||
      realpathSync(probe.source)!==probe.source)) return;
  const current = privateFile(probe.source);
  if (current !== null && current !== probe.contents) {
    if (retiring) return;
    fail('generator probe changed before removal');
  }
  if (current !== null) rmSync(probe.source);
  // Retry also syncs an already absent entry before the migration journal retires.
  syncQuadletPath(directory);
  await sys(effects,['daemon-reload']);
}

export async function retireMigrationGeneratorProbe(effects, migration) {
  return removeGeneratorProbe(effects,generatorProbe(effects,migration),true);
}

// Prove the actual user generator resolves our native Podman executable before
// initialization. This unit is never started and has no boot registration.
export async function qualifyQuadletGenerator(effects, migration) {
  const probe = generatorProbe(effects,migration), {source,name,contents} = probe;
  safeDirectory(dirname(source));
  const podman=(await effects.run('sh',['-c','command -v podman'])).stdout.trim();
  if(!podman.startsWith('/')) fail('Podman executable is not absolute');
  const existing = privateFile(source);
  if (existing === null) {
    const {publishNoReplace} = await import('../assets/scripts/maintenance/state-native.mjs');
    atomicWriteConfig(source,contents,{rename:publishNoReplace});
  } else if (!migration || existing !== contents) fail('unexpected probe collision');
  try {
    syncQuadletPath(source);
    syncQuadletPath(dirname(source));
    await sys(effects,['daemon-reload']);
    const actual=await sys(effects,['show',name+'.service','-p','LoadState','-p','SourcePath','-p','ExecStart']);
    const executable = /^ExecStart=\{\s*path=([^;]+?)\s*;/m.exec(actual.stdout)?.[1];
    if(!actual.stdout.includes('LoadState=loaded')||!actual.stdout.includes('SourcePath='+source+'\n')||
      executable!==podman||!actual.stdout.includes('--rm=false')||!actual.stdout.includes('--replace=false')) fail('rootless Quadlet generator does not match selected Podman');
  } finally {
    await removeGeneratorProbe(effects,probe);
  }
}
export async function installQuadletDeployment(effects,record,config) {
  const home=(effects.home ?? userInfo().homedir), ids={};
  for(const service of record.services) {
    const ref=config.services?.[service]?.image;
    if(!ref) fail('missing image for '+service);
    const [image]=JSON.parse((await runContainer(effects,record,['image','inspect',ref])).stdout);
    ids[ref]=image.Id;
  }
  const definitions=renderQuadletDeployment(record,config,ids);
  const podman=(await effects.run('sh',['-c','command -v podman'])).stdout.trim();
  if(!podman.startsWith('/')) fail('Podman executable is not absolute');
  const intent=readQuadletIntent(record), selected=[];
  for(const [service,definition] of Object.entries(definitions)) {
    await checkResources(effects,record,definition);
    await ownedQuadletContainer(effects,record,service);
    selected.push({service,definition,...await ownedFiles(effects,record,service,home)});
  }
  const snapshots=new Map(), changed=[];
  const write=(path,text) => {
    safeDirectory(dirname(path));
    privateFile(path);
    if(!snapshots.has(path)) snapshots.set(path,snapshotConfig(path));
    if(!existsSync(path)||readFileSync(path,'utf8')!==text) atomicWriteConfig(path,text);
  };
  try {
    for(const {service,definition,paths,old} of selected) {
      const guarded={record:{root:record.root,project:record.project,instanceId:record.instanceId,containerBinding:record.containerBinding,engineBinding:record.engineBinding},service,
        containerName:definition.containerName,network:definition.network,volumes:definition.volumes,stopTimeout:definition.stopTimeout,podman};
      const source=marker(record)+definition.container;
      if(old!==null&&withoutInstall(old)!==source) changed.push(service);
      write(paths.guard,guardSource);
      write(paths.plan,JSON.stringify(guarded)+'\n');
      write(paths.drop,marker(record)+'[Service]\nExecStartPre='+[process.execPath,paths.guard,'start',paths.plan].map(quadletWord).join(' ')+
        '\nExecStop=\nExecStop='+[process.execPath,paths.guard,'stop',paths.plan].map(quadletWord).join(' ')+'\nExecStopPost=\n');
      write(paths.source,withIntent(source,intent,service));
    }
    await sys(effects,['daemon-reload']);
    for(const {service,paths} of selected) {
      const props=await loadedUnit(effects,record,service,paths.source);
      if(props.LoadState!=='loaded') fail('Quadlet generator did not load '+unit(record,service));
      const generated=await sys(effects,['show','--all',unit(record,service),'-p','ExecStart','-p','ExecStartPre','-p','ExecStop','-p','ExecStopPost']);
      const field=name=>{
        const lines=generated.stdout.split('\n');
        const index=lines.findIndex(row=>row.startsWith(name+'='));
        if(index<0)return '';
        const end=lines.findIndex((row,i)=>i>index&&/^Exec(?:StartPre|Start|Stop|StopPost)=/.test(row));
        return lines.slice(index,end<0?undefined:end).join('\n').slice(name.length+1).trim();
      };
      const guarded=name=>field(name).includes(paths.guard)&&field(name).includes(paths.plan)&&(field(name).match(/\{ path=/g)??[]).length===1;
      const checks={podman:field('ExecStart').includes(podman),retain:field('ExecStart').includes('--rm=false'),replace:field('ExecStart').includes('--replace=false'),startGuard:guarded('ExecStartPre'),stopGuard:guarded('ExecStop'),stopPost:field('ExecStopPost')==='' };
      if(Object.values(checks).some(v=>!v)) fail('generated unit lacks required ownership/exit guards: '+Object.entries(checks).filter(([,ok])=>!ok).map(([key])=>key).join(','));
    }
  } catch(error) {
    for(const [path,snapshot] of [...snapshots].reverse()) restoreConfig(path,snapshot);
    await sys(effects,['daemon-reload']);
    throw error;
  }
  return changed;
}
async function setIntent(effects,record,intent,services=record.services) {
  const home=(effects.home ?? userInfo().homedir);
  const rows=[];
  for(const service of services) {
    const {paths,old}=await ownedFiles(effects,record,service,home);
    if(old!==null) rows.push([paths.source,old,withIntent(old,intent,service)]);
  }
  const file=stateFile(record);safeDirectory(dirname(file));
  const before=snapshotConfig(file);
  try {
    // Persist suspension before changing any generated boot link. The guard
    // also reads this file, so a boot or manual start during a partial write fails closed.
    atomicWriteConfig(file,JSON.stringify(intent)+'\n');
    for(const [path,old,next] of rows) if(old!==next) atomicWriteConfig(path,next);
    await sys(effects,['daemon-reload']);
  } catch(error) {
    for(const [path,old] of rows) atomicWriteConfig(path,old);
    restoreConfig(file,before);
    await sys(effects,['daemon-reload']);
    throw error;
  }
}
// systemd reload proves the current manager view. Sync files and directory entries
// as well so a reboot cannot resurrect a removed unit or lose the operator intent.
export function syncQuadletConfiguration(record,effects) {
  const home = (effects.home ?? userInfo().homedir), paths = new Set([stateFile(record)]);
  for (const service of record.services) {
    const files = servicePaths(record,service,home);
    for (const file of [...Object.values(files),files.plan+'.started']) paths.add(file);
  }
  for (const file of paths) {
    for (let path = file; path !== dirname(path); path = dirname(path)) {
      if (existsSync(path)) {
        syncQuadletPath(path);
      }
      if (path === home || path === record.root) break;
    }
  }
}

export async function requireAbsentQuadletUnits(effects,record) {
  for (const service of record.services) {
    const {paths,old,drop} = await ownedFiles(effects,record,service,(effects.home ?? userInfo().homedir));
    if (old !== null || drop !== null || (await loadedUnit(effects,record,service,paths.source)).LoadState !== 'not-found')
      fail('persistent boot definition remains for '+service);
  }
}

export async function verifyMigrationQuadletIntent(effects,record,desired) {
  const intent = readQuadletIntent(record);
  for (const service of record.services) {
    const {paths,old} = await ownedFiles(effects,record,service,effects.home ?? userInfo().homedir);
    const loaded = await loadedUnit(effects,record,service,paths.source);
    if (shouldBoot(intent,service) !== desired.includes(service) || old === null ||
        loaded.LoadState !== 'loaded' || old.includes('\n[Install]\nWantedBy=default.target\n') !== desired.includes(service))
      fail('boot definition differs from selected intent: '+service);
  }
}

export async function setMigrationQuadletIntent(effects,record,desired) {
  await setIntent(effects,record,{desired:[...desired],suspended:[],resumeRunning:[]});
}

export async function quadletLifecycle(effects,record,operation,selected=record.services,options={}) {
  const home=(effects.home ?? userInfo().homedir);
  if(operation==='status') {
    const running=[];
    for(const service of selected) {
      const {paths,old}=await ownedFiles(effects,record,service,home);
      const value=await ownedQuadletContainer(effects,record,service);
      if(value?.State?.Running===true) {
        if(old===null) fail('running container has no owned unit');
        running.push(service);
      }
    }
    return running;
  }
  if(operation==='stop'&&options.temporary) options={...options,running:await quadletLifecycle(effects,record,'status',selected)};
  if(operation==='start'&&options.resume) {
    ({selected,options}=resetResume(record,selected,options));
    selected=quadletResumeSelection(record,selected);
  }
  const intent=nextQuadletIntent(readQuadletIntent(record),operation,selected,{...options,preparingResume:operation==='start'&&!!options.resume});
  if(operation==='stop') {
    await setIntent(effects,record,intent);
    for(const service of [...selected.filter(s=>s!=='daemon').reverse(),...selected.filter(s=>s==='daemon')]) {
      const {paths,old}=await ownedFiles(effects,record,service,home);
      if(old!==null) await sys(effects,['stop',unit(record,service)]);
      if((await ownedQuadletContainer(effects,record,service))?.State?.Running===true) fail('writer did not stop: '+service);
    }
    return;
  }
  if(operation!=='start') fail('unknown lifecycle operation');
  await setIntent(effects,record,intent);
  for(const service of [...selected.filter(s=>s==='daemon'),...selected.filter(s=>s!=='daemon')]) {
    const {paths,old}=await ownedFiles(effects,record,service,home);
    if(old===null) fail('unit not generated: '+service);
    const command=options.changed?.includes(service)||service==='gateway'?'restart':'start';
    await sys(effects,[command,unit(record,service)],{timeout:service === 'daemon' ? DAEMON_STARTUP_COMMAND_MS : 300000});
    const value=await ownedQuadletContainer(effects,record,service);
    if(value?.State?.Running!==true || value.State?.Health?.Status!=='healthy') fail('service not healthy: '+service);
  }
  if(options.resume) await setIntent(effects,record,nextQuadletIntent(readQuadletIntent(record),'start',selected,options));
}
export async function requireQuadletCleanExit(effects,record,selected) {
  for(const service of selected) {
    const value=await ownedQuadletContainer(effects,record,service);
    if(!value) {
      const {plan}=servicePaths(record,service,(effects.home ?? userInfo().homedir));
      const proof=privateFile(plan+'.started');
      if(proof!==null&&proof!=='verified-removal\n') fail('missing termination evidence for '+service);
      continue;
    }
    const s=value.State;
    const statelessGateway=service==='gateway' && s?.Status==='exited' && value.HostConfig?.ReadonlyRootfs===true &&
      Array.isArray(value.Mounts) && value.Mounts.every(m=>m.Type==='tmpfs');
    if(!statelessGateway&&(s?.Status!=='exited'||s.ExitCode!==0||s.OOMKilled!==false||s.Dead!==false)) fail('selected writer did not stop cleanly: '+service);
  }
}
export async function removeQuadletServices(effects,record,selected,{removeUnits=false}={}) {
  await requireQuadletCleanExit(effects,record,selected);
  const home=(effects.home ?? userInfo().homedir);
  for(const service of selected) {
    const {paths,old,drop}=await ownedFiles(effects,record,service,home);
    const value=await ownedQuadletContainer(effects,record,service);
    if(value) {
      atomicWriteConfig(paths.plan+'.started','verified-removal\n');
      await runContainer(effects,record,['rm',value.Id]);
      rmSync(paths.plan+'.started',{force:true});
    }
    if(removeUnits) {
      if(privateFile(paths.plan+'.started')!==null) rmSync(paths.plan+'.started');
      if(old!==null) rmSync(paths.source);
      if(drop!==null) rmSync(paths.drop);
      if(privateFile(paths.plan)!==null) rmSync(paths.plan);
      if(existsSync(dirname(paths.drop))&&readdirSync(dirname(paths.drop)).length===0) rmdirSync(dirname(paths.drop));
    }
  }
  if(removeUnits) {
    await sys(effects,['daemon-reload']);
    for(const service of selected) {
      const {source}=servicePaths(record,service,home);
      if((await loadedUnit(effects,record,service,source)).LoadState!=='not-found') fail('removed unit still loaded: '+service);
    }
  }
}
