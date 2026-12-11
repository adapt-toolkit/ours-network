import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, readSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { request } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { sameEngineStore, engineName, inspectEngineBinding, orchestratorName, runContainer } from './container-engine.mjs';
import { ownsProjectResource, projectLabels } from './project-names.mjs';
import { amd64ImageManifest, configFromImageProof, installedImage, retainedMigrationImages, migrationPublishedGeneration, migrationReleaseFingerprint, policyHash, verifiedImageDescriptor } from './image-acquisition.mjs';
import { validateMigrationRecord, targetAuthoritative, readMigrationSelection } from './migration-record.mjs';
import { renderQuadletDeployment } from './quadlet-deployment.mjs';
import { qualifyPodman } from './podman-preflight.mjs';
import { effectiveServerPorts } from './server-ports.mjs';
import { recoveryCompose } from './docker-recovery.mjs';
import { serverRole } from './product.mjs';
import { qualifyQuadletGenerator, retireMigrationGeneratorProbe, readQuadletIntent, requireAbsentQuadletUnits, syncQuadletConfiguration, verifyMigrationQuadletIntent, removeQuadletServices, setMigrationQuadletIntent } from './quadlet-lifecycle.mjs';

function parsePrivateJson(text) {
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid private migration inspection JSON'); }
}

function privatePath(path, directory) {
  const stat = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) || stat.uid !== process.getuid()
    || realpathSync(path) !== path) throw new Error('Unsafe private migration path');
}

function readPrivateJson(path) {
  try { privatePath(dirname(path), true); privatePath(path, false); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return parsePrivateJson(readFileSync(path, 'utf8'));
}

function writePrivateJson(path, value) {
  const parent = dirname(path);
  privatePath(parent, true);
  const temporary = join(parent, '.pending-' + randomUUID());
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
    renameSync(temporary, path);
    const dir = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    closeSync(fd);
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function composeIntent(record) {
  const path = join(record.root,'compose-intent.json');
  const value = readPrivateJson(path);
  if (value === null) return {version:1,instanceId:record.instanceId,services:{}};
  if (value.version !== 1 || value.instanceId !== record.instanceId || !value.services || Array.isArray(value.services)
    || typeof value.services !== 'object' || Object.entries(value.services).some(([s,v])=>!['daemon','cowork','messenger','telegram','gateway'].includes(s) || typeof v !== 'boolean'))
    throw new Error('Invalid managed Compose intent');
  return value;
}

export function recordComposeIntent(record, operation, selected, {temporary=false,resume,preserveComposeIntent=false} = {}, effects) {
  if (temporary || resume || preserveComposeIntent || !['start','stop'].includes(operation)) return;
  const value = composeIntent(record);
  for (const service of selected) {
    if (!record.services.includes(service)) throw new Error('Unknown managed Compose service');
    value.services[service] = operation === 'start';
  }
  writePrivateJson(join(record.root,'compose-intent.json'),value);
}

const labels = value => value.Config?.Labels ?? value.Labels ?? {};
const nameOf = value => (value.Name ?? '').replace(/^\//,'');
const checked = (ok, message) => { if (!ok) throw new Error(message); };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function objects(effects, record, kind) {
  const args = kind === 'container' ? ['ps','-aq','--no-trunc'] : [kind,'ls','-q', ...(kind === 'network' ? ['--no-trunc'] : [])];
  const options = {sensitive:true};
  const ids = (await runContainer(effects,record,args,options)).stdout.trim().split(/\s+/).filter(Boolean).sort();
  if (!ids.length) return [];
  const values = parsePrivateJson((await runContainer(effects,record,[kind,'inspect',...ids],options)).stdout);
  checked(Array.isArray(values) && values.length === ids.length && values.every((v,i)=>
    ((kind === 'volume' ? v.Name : v.Id ?? v.ID) === ids[i] || kind==='network' && engineName(record)==='podman' && v.Name===ids[i] && /^[a-f0-9]{64}$/.test(v.Id))), 'Engine inventory changed during inspection');
  return values;
}

function sourceServices(record, containers) {
  const selected = new Map();
  for (const value of containers) {
    const service = labels(value)['com.docker.compose.service'];
    if (labels(value)['com.docker.compose.project'] !== record.project) continue;
    checked(ownsProjectResource(value,record) && record.services.includes(service)
      && nameOf(value) === record.project+'-'+service+'-1' && !selected.has(service)
      && typeof value.State?.Running === 'boolean', 'Unproven source container ownership or state');
    selected.set(service,value);
  }
  return selected;
}

export function serviceIntent(record, actual) {
  if (orchestratorName(record) === 'quadlet') {
    privatePath(join(record.root,'quadlet','intent.json'),false);
    const retained = readQuadletIntent(record);
    return {desired:record.services.filter(s=>retained.desired.includes(s)),actual,unknown:[]};
  }
  const managed = composeIntent(record).services;
  return {desired:record.services.filter(s=>managed[s] ?? actual.includes(s)),actual,
    unknown:record.services.filter(s=>managed[s] === undefined && !actual.includes(s))};
}

function intentFrom(record, services) {
  return serviceIntent(record,record.services.filter(s=>services.get(s)?.State.Running));
}

// Keep the only available evidence for pre-intent installations before removing
// their containers. A stopped service of unknown intent remains unknown.
export function preserveObservedComposeIntent(record, actual) {
  const managed = composeIntent(record).services;
  const missing = actual.filter(s => managed[s] === undefined);
  if (missing.length) recordComposeIntent(record,'start',missing);
}

export async function readMigrationIntent(record,effects) {
  return intentFrom(record,sourceServices(record,await objects(effects,record,'container')));
}

const imageId = /^sha256:[0-9a-f]{64}$/;
const volumeKeys = ['server-storage','owner-locks'];

function claim(record,binding) {
  const {project,instanceId} = record;
  return {project,instanceId,binding,network:project+'_ours',volumes:{storage:project+'_server-storage',locks:project+'_owner-locks'}};
}

async function inventory(effects,record) {
  const result={};
  for (const kind of ['container','volume','network']) result[kind]=await objects(effects,record,kind);
  return result;
}

function projectObjects(all,project) {
  return Object.values(all).flat().filter(v=>{
    const name=nameOf(v);
    return labels(v)['com.docker.compose.project']===project || name===project || name.startsWith(project+'_')
      || new RegExp('^'+project+'-(?:daemon|cowork|messenger|telegram|gateway|prepare|state-operation)(?:-|$)').test(name);
  });
}

function sourceResources(record,all) {
  const witness=[];
  for (const [kind,key] of [['network','ours'],...volumeKeys.map(key=>['volume',key])]) {
    const name=record.project+'_'+key, v=all[kind].find(v=>nameOf(v)===name);
    checked(v && ownsProjectResource(v,record) && labels(v)['com.docker.compose.project']===record.project
      && labels(v)['com.docker.compose.'+kind]===key, 'Unproven source ownership of '+kind+' '+name);
    if (kind==='volume') {
      checked(v.Driver==='local' && !Object.keys(v.Options??{}).length && typeof v.CreatedAt==='string' && Number.isFinite(Date.parse(v.CreatedAt))
        && typeof v.Mountpoint==='string' && v.Mountpoint.startsWith('/'), 'Unproven source volume identity');
      witness.push([kind,name,v.CreatedAt,v.Mountpoint,labels(v)['network.ours.migration']??null]);
    } else {
      checked(/^[0-9a-f]{64}$/.test(v.Id), 'Unproven source network identity');
      witness.push([kind,name,v.Id]);
    }
  }
  const services=sourceServices(record,all.container), owned=new Set(services.values());
  for(const [name,c] of services) {
    const data=c.Mounts?.filter(m=>m.Type!=='tmpfs');
    checked(data && data.every(m=>m.Type==='volume' && volumeKeys.some(k=>m.Name===record.project+'_'+k))
      && (name==='gateway'?data.length===0:data.some(m=>m.Name===record.project+'_server-storage')), 'Service mounts differ from source generation');
    const networks=c.NetworkSettings?.Networks;
    checked(networks && Object.keys(networks).every(n=>n===record.project+'_ours') && (!c.State.Running ||
      networks[record.project+'_ours']?.NetworkID===all.network.find(n=>nameOf(n)===record.project+'_ours')?.Id),'Service network differs from source generation');
  }
  for (const v of projectObjects(all,record.project)) checked(ownsProjectResource(v,record),'Foreign resource in source generation');
  for (const c of all.container) {
    checked(Array.isArray(c.Mounts),'Unknown writer mount inventory');
    if (!owned.has(c) && (c.Mounts.some(m=>m.Type==='volume' && volumeKeys.some(key=>m.Name===record.project+'_'+key))
      || Object.hasOwn(c.NetworkSettings?.Networks??{},record.project+'_ours'))) throw new Error('Foreign writer or endpoint attached to source generation');
  }
  return {services,custody:hash(witness),containers:record.services.map(s=>[s,services.get(s)?.Id??null])};
}

// A named local volume can itself bind a host directory. Its engine mountpoint
// and its backing device can be different paths to the same protected bytes.
function volumeBackingPaths(volume) {
  checked(volume?.Driver === 'local' && (!volume.Scope || volume.Scope === 'local') && Object.hasOwn(volume,'Options'),
    'Unproven attached volume driver or backing options');
  const options = volume.Options ?? {};
  checked(typeof options === 'object' && !Array.isArray(options),'Unproven volume backing options');
  if (!Object.keys(options).length) return [volume.Mountpoint];
  const flags = typeof options.o === 'string' ? options.o.split(',') : [];
  checked(Object.keys(options).every(k=>['type','device','o'].includes(k)) && ['none','',undefined].includes(options.type) &&
    typeof options.device === 'string' && isAbsolute(options.device) &&
    flags.filter(f=>f === 'bind' || f === 'rbind').length === 1 &&
    flags.every(f=>['bind','rbind','ro','rw','nodev','nosuid','noexec','relatime','noatime','private','rprivate','slave','rslave','shared','rshared'].includes(f)),
    'Unproven local volume backing options');
  return [volume.Mountpoint,options.device];
}

function checkMountIsolation(source,target,from,to,effects,requireAll=false) {
  const selected=new Set();
  for(const [record,all] of [[source,from],[target,to]]) {
    for(const key of volumeKeys) {
      const v=all.volume.find(v=>v.Name===record.project+'_'+key);
      if(!v && !requireAll) continue;
      checked(v && typeof v.Mountpoint==='string' && isAbsolute(v.Mountpoint),'Unknown volume mountpoint');
      const options=v.Options??{};
      checked(v.Driver==='local' && typeof options==='object' && !Array.isArray(options) && !Object.keys(options).length,
        'Unproven selected volume backing');
      selected.add(v);
    }
  }
  const foreign=new Set();
  for (const all of new Set([from,to])) {
    const volumes=new Map(all.volume.map(v=>[v.Name,v]));
    for (const c of all.container) {
      checked(Array.isArray(c.Mounts),'Unknown writer mount inventory');
      for (const m of c.Mounts) {
        if (m.Type==='bind') foreign.add(m.Source);
        if (m.Type!=='volume') continue;
        const volume=volumes.get(m.Name);
        checked(volume && (!m.Driver || m.Driver===volume.Driver),'Unproven attached volume identity or driver');
        if (selected.has(volume)) continue; // Same-store attachment ownership is checked by sourceResources/reservedResources.
        for (const path of volumeBackingPaths(volume)) foreign.add(path);
        if (m.Source) foreign.add(m.Source);
      }
    }
  }
  const table=effects.readText('/proc/self/mountinfo');
  checked(table?.trim(),'Cannot prove host mount topology');
  const contains=(parent,child)=>parent===child || child.startsWith(parent==='/'?'/':parent+'/');
  const decode=field=>field.replace(/\\(040|011|012|134)/g,(_,octal)=>String.fromCharCode(parseInt(octal,8)));
  const mounts=table.trimEnd().split('\n').map(line=>{
    const [id,parent,device,root,point]=line.split(' ',5);
    checked(/^\d+:\d+$/.test(device) && root?.startsWith('/') && point?.startsWith('/'),'Invalid host mount topology');
    return {id,parent,device,root:decode(root),point:decode(point)};
  }).sort((a,b)=>b.point.length-a.point.length);
  const backing=path=>{
    const host=typeof path==='string' && isAbsolute(path) && effects.realpath(path);
    checked(host && isAbsolute(host) && resolve(host)===host,'Cannot prove canonical host bind/volume paths');
    const covering=mounts.filter(m=>contains(m.point,host));
    checked(covering.at(-1)?.point==='/' && covering.every((m,i)=>i===covering.length-1 ||
      (m.point!==covering[i+1].point && m.parent===covering[i+1].id)),'Unproven host mount identity');
    const mount=covering[0];
    // Bind aliases share the device and filesystem-relative root. A recursive
    // bind of a parent can also expose another filesystem mounted below it.
    return [{device:mount.device,root:join(mount.root,host.slice(mount.point.length))},
      ...mounts.filter(m=>m.point!==host && contains(host,m.point))];
  };
  const overlaps=(left,right)=>left.some(a=>right.some(b=>a.device===b.device &&
    (contains(a.root,b.root) || contains(b.root,a.root))));
  const roots=[];
  for(const volume of selected) {
    const paths=backing(volume.Mountpoint);
    checked(!roots.some(root=>overlaps(root,paths)),'Selected migration volume backings overlap');
    roots.push(paths);
  }
  for(const path of foreign) {
    const paths=backing(path);
    checked(!roots.some(root=>overlaps(root,paths)),'Foreign bind or volume backing overlaps migration volume');
  }
}

/** Reusable immediately before fencing/import. This attests host bind paths; callers also prove object ownership and writer state. */
export async function verifyMigrationMountIsolation(j,effects) {
  const record=readPrivateJson(join(j.source.root,'installation.json'));
  checked(record && equal(record.migration,j),'Migration journal changed before mount inspection');
  validateMigrationRecord(record);
  const {source,target}=selectedRecords(j);
  const from=await inventory(effects,source);
  const to=sameStore(j)?from:await inventory(effects,target);
  checkMountIsolation(source,target,from,to,effects,!j.recovery);
  return true;
}

function targetSelection(source,backend) {
  const target={...source,containerEngine:backend.engine};
  delete target.engineBinding;
  delete target.protectedGenerations;
  delete target.containerBinding;
  delete target.containerOrchestrator;
  if (backend.engine==='podman') {
    target.containerOrchestrator=backend.orchestrator;
    if(engineName(source)==='podman') {
      target.containerBinding=structuredClone(source.containerBinding);
      // Same local backend: retain the legacy compatibility token in journals/pins.
      if(source.engineBinding) target.engineBinding=structuredClone(source.engineBinding);
    }
  }
  return target;
}

function freshProject(source,all,binding) {
  const base=source.product==='plugin-only'?'ours-tools':'ours-workspace';
  for(let n=1;n<10000;n++) {
    const project=n===1?base:base+'-'+n;
    if(!projectObjects(all,project).length && !source.protectedGenerations?.some(g=>
      sameEngineStore(g.binding,binding) && g.project===project)) return project;
  }
  throw new Error('No available migration project');
}

async function migrationImageIdentity(record, effects, image) {
  if (engineName(record) !== 'docker' || image.Descriptor?.digest !== image.Id)
    return {config:image.Id, manifest:null, proof:null};
  const indexTypes = ['application/vnd.oci.image.index.v1+json','application/vnd.docker.distribution.manifest.list.v2+json'];
  const manifestTypes = ['application/vnd.oci.image.manifest.v1+json','application/vnd.docker.distribution.manifest.v2+json'];
  const type = image.Descriptor.mediaType;
  checked(indexTypes.includes(type) || manifestTypes.includes(type),'Unrecognized Docker image descriptor');
  const info = parsePrivateJson((await runContainer(effects,record,['info','--format','{{json .}}'],{sensitive:true})).stdout);
  const address = info.Containerd?.Address, namespace = info.Containerd?.Namespaces?.Containers;
  checked(typeof address === 'string' && isAbsolute(address) && typeof namespace === 'string' && /^[a-zA-Z0-9._-]+$/.test(namespace),
    'Cannot locate the selected Docker image content');
  const socket = effects.localSocket(address);
  const read = async digest => (await effects.run('ctr',['--address',socket,'--namespace',namespace,'content','get',digest],
    {sensitive:true,timeout:10000})).stdout;
  const index = indexTypes.includes(type) ? await read(image.Id) : null;
  const manifestId = index === null ? image.Id : amd64ImageManifest(verifiedImageDescriptor(index,image.Id));
  const proof = {index,manifest:await read(manifestId)};
  const identity = configFromImageProof(image.Id,proof);
  const config = verifiedImageDescriptor(await read(identity.config),identity.config);
  checked(config?.os === 'linux' && config.architecture === 'amd64','Image config platform differs');
  return {...identity,proof};
}

async function retainedImages(record,effects,services,expectedRelease) {
  privatePath(record.sourcesPath,false);
  const policy=policyHash(readFileSync(record.sourcesPath));
  // sourcePolicyHash fingerprints the operator's original input bytes. sources.json contains
  // the resolved, normalized selection that keyed the retained image generation.
  if(record.sourcePolicyHash) {
    const materialized=join(record.workDir,'sources.json');
    privatePath(materialized,false);
    checked(policyHash(readFileSync(materialized))===policy,'Materialized release policy differs from retained selection');
  }
  const published=migrationPublishedGeneration(record,policy);
  if(published) checked(published.role===serverRole(record),'Retained image role differs');
  const owned=readPrivateJson(join(record.root,'owned-images.json'));
  const pins=retainedMigrationImages(record);
  let gatewayRef=null;
  if(record.gateway) {
    const config=await effects.migrationComposeConfig(record);
    const ref=config.services?.gateway?.image;
    gatewayRef=pins?.gateway && ref===pins.gateway?pins.gatewayReference:ref;
    checked(typeof gatewayRef==='string' && /^(?:docker\.io\/)?(?:library\/)?nginx(?::[a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/.test(gatewayRef),
      'Unproven retained gateway image reference');
  }
  const images={};
  for(const role of ['runtime','maintenance',...(record.gateway?['gateway']:[])]) {
    const ref=role==='gateway'?(pins?.gateway??gatewayRef):installedImage(record,role);
    const [v]=parsePrivateJson((await runContainer(effects,record,['image','inspect',ref],{sensitive:true})).stdout);
    checked(typeof v?.Id==='string' && imageId.test(v.Id) && v.Os==='linux' && v.Architecture==='amd64' && Number.isSafeInteger(v.Size) && v.Size>0,
      'Unproven image configuration or platform: '+role);
    const identity = await migrationImageIdentity(record,effects,v);
    const pin=role==='gateway'?gatewayRef.split('@')[1]:published?.[role].index;
    const repository=role==='gateway'?'library/nginx':published?.[role].repository;
    if(pin) {
      const expected=repository.replace(/^docker\.io\//,'')+'@'+pin;
      const normalize=r=>r.replace(/^docker\.io\//,'').replace(/^nginx@/,'library/nginx@');
      const retainedPin = pins?.[role]===v.Id;
      checked(((v.RepoDigests??[]).some(ref=>normalize(ref)===expected) || retainedPin) &&
        (retainedPin || !identity.proof?.index || v.Id===pin) &&
        (role==='gateway' || (identity.config===published[role].config && (retainedPin || !identity.manifest || identity.manifest===published[role].manifest))),
        'Image differs from retained published provenance');
    } else {
      const receipt=owned?.schema===1?owned.images?.[ref]:undefined;
      const proven=receipt!==undefined?receipt===v.Id:role==='runtime' && [...services.values()].some(c=>c.Image===v.Id || 'sha256:'+c.Image===v.Id);
      checked(ref===v.Id || proven || expectedRelease,'Local image lacks retained provenance: '+role);
    }
    for(const [name,c] of services) if((name==='gateway'?'gateway':'runtime')===role) {
      checked(c.Image===v.Id || 'sha256:'+c.Image===v.Id,'Owned service differs from retained image: '+name);
      if (identity.manifest && c.ImageManifestDescriptor)
        checked(c.ImageManifestDescriptor.digest===identity.manifest,'Owned service uses a different image manifest: '+name);
    }
    images[role]={id:identity.config,size:v.Size,pin:pin?(role==='gateway'?gatewayRef:repository+'@'+pin):null,
      ...(identity.proof ? {executionId:v.Id} : {})};
  }
  const releaseFingerprint = migrationReleaseFingerprint(record,policy,images);
  checked(!expectedRelease || expectedRelease === releaseFingerprint,'Image differs from the journaled release');
  return {images,releaseFingerprint};
}

async function checkPlatform(record,effects, destination=false) {
  const version=(await runContainer(effects,record,['compose','version','--short'],{sensitive:true})).stdout.trim();
  const match=/^v?(\d+)\.(\d+)\./.exec(version);
  checked(match && (+match[1]>2 || +match[1]===2 && +match[2]>=35),'Compose 2.35+ is required');
  if (engineName(record)!=='podman') return;
  const b=record.containerBinding;
  checked(b.socket==='/run/user/'+b.uid+'/podman/podman.sock','Cannot prove persistent Podman socket');
  await effects.run('systemctl',['--user','is-enabled','podman.socket']);
  const linger=await effects.run('loginctl',['show-user',String(b.uid),'--property=Linger','--value']);
  checked(linger.stdout.trim()==='yes','Podman requires linger');
  if (orchestratorName(record)==='compose') {
    await effects.run('systemctl',['--user','is-enabled','podman-restart.service']);
    const restart=await effects.run('systemctl',['--user','show','podman-restart.service','--property=ExecStart','--value']);
    checked(/--filter[ =]+should-start-on-boot=true(?:[ ;}]|$)/.test(restart.stdout),'Incompatible Podman boot recovery capability');
  } else if(destination) {
    for(const s of record.services) {
      const name=record.project+'-'+s;
      const r=await effects.run('systemctl',['--user','show',name+'.service','--property=LoadState','--value'],{allowCodes:[4]});
      checked(r.stdout.trim()==='not-found' && !effects.stat(join(effects.home,'.config/containers/systemd',name+'.container'))
        && !effects.stat(join(effects.home,'.config/systemd/user',name+'.service.d')),'Destination unit name conflict: '+s);
    }
  }
}

async function portConflicts(source,sourceAll,targetAll,services,effects) {
  const effective=effectiveServerPorts(source);
  const ports=source.gateway?[['gateway',effective.port]]:[['daemon',effective.port],...['cowork','messenger'].filter(s=>source.services.includes(s)).map(s=>[s,effective[s+'Port']])];
  const conflicts=[];
  for(const [service,port] of ports) {
    const owner=services.get(service);
    const bound=c=>c.State?.Running===true && Object.entries(c.NetworkSettings?.Ports??{}).some(([p,all])=>p.endsWith('/tcp') && all?.some(b=>
      String(b.HostPort)===String(port) && ['127.0.0.1','0.0.0.0','','::'].includes(b.HostIp)));
    const foreign=[...sourceAll.container,...targetAll.container].some(c=>c!==owner && bound(c));
    const state=await effects.portState(port);
    if(foreign || (state!=='refused' && !(state==='open' && owner && bound(owner)))) conflicts.push('loopback port '+port);
  }
  return conflicts;
}

function engineDiskUsage(source) {
  // Podman's unversioned API now reports aggregate VolumeUsage; v1.41
  // exposes the individual volume sizes needed to bound this transfer.
  const path = engineName(source)==='podman' ? '/v1.41/system/df' : '/system/df';
  return new Promise((resolve,reject)=>{
    const req=request({socketPath:source.engineBinding.endpoint,path,method:'GET',timeout:30000},res=>{
      if(res.statusCode!==200){res.resume();reject(new Error('Engine disk usage unavailable'));return;}
      const chunks=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>32*1024*1024)req.destroy(new Error('Engine disk usage response too large'));else chunks.push(chunk);});
      res.on('error',reject);res.on('end',()=>{try{resolve(parsePrivateJson(Buffer.concat(chunks)));}catch(e){reject(e);}});
    });
    req.on('timeout',()=>req.destroy(new Error('Engine usage timed out'))); req.on('error',reject);req.end();
  });
}

// The first path is where this engine creates anonymous helper volumes.
export async function migrationStoragePaths(target,effects,{volumesOnly=false}={}) {
  const podman=engineName(target)==='podman';
  const info=parsePrivateJson((await runContainer(effects,target,['info','--format',podman?'json':'{{json .}}'],{sensitive:true})).stdout);
  const root=podman?info.store?.graphRoot:info.DockerRootDir;
  checked(typeof root==='string' && isAbsolute(root) && resolve(root)===root,'Cannot prove engine storage root');
  const volume=podman?info.store.volumePath:join(root,'volumes');
  checked(typeof volume==='string' && isAbsolute(volume) && resolve(volume)===volume,'Cannot prove engine volume store');
  if(podman) checked(root===target.containerBinding.graphRoot,'Podman graph root changed');
  if(volumesOnly)return [volume];
  const paths=[volume,root];
  if(podman)return paths;
  const snapshotter=info.DriverStatus?.some(row=>row[0]==='driver-type' && row[1]==='io.containerd.snapshotter.v1');
  if(!snapshotter) {
    checked(['overlay2','fuse-overlayfs','vfs'].includes(info.Driver),'Unproven Docker image filesystem');
    return [...paths,join(root,info.Driver),join(root,'image',info.Driver)];
  }
  // Docker's data-root does not relocate containerd image content or snapshots.
  // Read plugin exports from the containerd socket reported by this bound Engine.
  const address=info.Containerd?.Address;
  checked(typeof address==='string' && isAbsolute(address) && /^[a-z0-9_-]+$/.test(info.Driver),'Unproven containerd image store');
  const socket=effects.localSocket(address);
  for(const [type,id] of [['io.containerd.content.v1','content'],['io.containerd.snapshotter.v1',info.Driver]]) {
    const filter='type=='+type+',id=='+id;
    const {stdout}=await effects.run('ctr',['--address',socket,'plugins','ls','--detailed',filter],{sensitive:true,timeout:10000});
    const rows=stdout.trimEnd().split('\n');
    const fields=tag=>rows.filter(line=>line.startsWith(tag+':')).map(line=>line.slice(tag.length+1).trim());
    checked(equal(fields('Type'),[type]) && equal(fields('ID'),[id]) && !fields('Error').length,'Unproven containerd plugin identity');
    const start=rows.findIndex(line=>line.trim()==='Exports:');
    const exports=[];
    for(const row of rows.slice(start+1)) {
      if(!/^\s/.test(row)) break;
      const match=/^\s*root\s+(\/.*)$/.exec(row);
      if(match)exports.push(match[1].trim());
    }
    checked(start>=0 && exports.length===1 && effects.realpath(exports[0])===exports[0],'Unproven containerd plugin storage root');
    paths.push(exports[0]);
  }
  return paths;
}

export async function measureMigrationSpace(source,target,images,effects,{prepared=false,archiveBytes,imageArchiveBytes=0}={}) {
  try {
    const cross=engineName(source)!==engineName(target);
    let transfer=0;
    if(cross) {
      const usage=await engineDiskUsage(source);
      for(const key of volumeKeys) {
        const bytes=usage.Volumes?.find(v=>v.Name===source.project+'_'+key)?.UsageData?.Size;
        checked(Number.isSafeInteger(bytes) && bytes>=0,'Unproven source size');transfer+=bytes;
      }
    }
    const devices=new Map();
    const filesystem=path=>{
      const {device,freeBytes}=effects.migrationFilesystemSpace(path);
      checked(device!=null && Number.isSafeInteger(freeBytes) && freeBytes>=0,'Unproven available space');
      devices.set(device,Math.min(devices.get(device)??freeBytes,freeBytes));
      return device;
    };
    const [targetVolume,...imagePaths]=await migrationStoragePaths(target,effects);
    const stage=filesystem(source.root), destination=filesystem(targetVolume);
    const scratch=cross?filesystem((await migrationStoragePaths(source,effects,{volumesOnly:true}))[0]):destination;
    const imageStores=new Set(imagePaths.map(filesystem));
    const bytes=prepared || !cross?0:Object.values(images).reduce((n,v)=>n+v.size,0);
    const runtimeBytes=path=>{
      const st=lstatSync(path);if(st.isFile())return st.size;
      checked(st.isDirectory(),'Unproven staging size');
      return readdirSync(path).reduce((n,k)=>n+runtimeBytes(join(path,k)),4096);
    };
    const assets=prepared?0:runtimeBytes(source.workDir);
    // Before export, the host and source helper each need an archive. During
    // import the target holds the payload, extracted tree and verification tar.
    const measured=archiveBytes!==undefined;
    const data=measured?Math.max(transfer,archiveBytes):transfer;
    let limiting;
    for(const [device,freeBytes] of devices) {
      const staged=device===stage, imagesHere=imageStores.has(device);
      const exported=measured?0:transfer*(Number(staged)+Number(device===scratch));
      const imported=(staged && !measured?transfer:0)+(device===destination?3*data:0);
      const imageBudget=Math.max(staged || imagesHere?4*bytes:0,imagesHere?imageArchiveBytes:0);
      const requiredBytes=Math.max(exported,imported)+imageBudget+(staged?assets:0)+16*1024*1024;
      checked(Number.isSafeInteger(requiredBytes) && requiredBytes>=0,'Unproven migration size');
      if(!limiting || freeBytes-requiredBytes<limiting.freeBytes-limiting.requiredBytes) limiting={freeBytes,requiredBytes};
    }
    const exportLimitBytes=Math.min(devices.get(scratch), Math.floor((devices.get(stage)-65)/(stage===scratch?2:1)));
    return {...limiting,...(prepared && cross && !measured?{exportLimitBytes}:{}),downtimeSeconds:null};
  } catch {return {requiredBytes:null,freeBytes:null,downtimeSeconds:null};}
}

export async function inspectMigration(record,backend,effects) {
  checked(effects.platform.platform==='linux','Migration requires local Linux engines');
  const source=structuredClone(record), target=targetSelection(source,backend);
  if(engineName(source)==='podman') checked(source.containerBinding,'Missing retained source Podman binding');
  source.engineBinding=await inspectEngineBinding(effects,source);
  target.engineBinding=await inspectEngineBinding(effects,target);
  const reuse=engineName(source)===engineName(target);
  if(reuse) checked(source.engineBinding.storeId===target.engineBinding.storeId && source.engineBinding.endpoint===target.engineBinding.endpoint,'Same-engine migration changed store');
  const from=await inventory(effects,source), to=reuse?from:await inventory(effects,target);
  const facts=sourceResources(source,from);
  target.project=reuse?source.project:freshProject(source,to,target.engineBinding);
  checkMountIsolation(source,target,from,to,effects);
  await checkPlatform(source,effects);
  await checkPlatform(target,effects,true);
  const {images,releaseFingerprint}=await retainedImages(source,effects,facts.services);
  const estimate=await effects.measureMigrationSpace(source,target,images);
  const conflicts=await portConflicts(source,from,to,facts.services,effects);
  if(Number.isFinite(estimate.freeBytes) && Number.isFinite(estimate.requiredBytes) && estimate.freeBytes<estimate.requiredBytes) conflicts.push('insufficient migration space');
  return {sourceBinding:source.engineBinding,targetBinding:target.engineBinding,intent:intentFrom(source,facts.services),
    inventory:{project:target.project,containerBinding:target.containerBinding??null,sourceCustody:facts.custody,containers:facts.containers,images},
    releaseFingerprint,estimate,conflicts};
}

export function planMigrationGeneration(plan,journalId) {
  const {source,sourceBinding,targetBinding,inventory:i}=plan;
  const target=targetSelection(source,plan.targetBackend);
  target.project=i.project;target.engineBinding=targetBinding;target.migrationImageFingerprint=plan.releaseFingerprint;
  if(source.protectedGenerations) target.protectedGenerations=structuredClone(source.protectedGenerations);
  if(i.containerBinding) target.containerBinding=structuredClone(i.containerBinding);
  if(sourceBinding.engine!==targetBinding.engine)target.projectNaming=1;
  const from=claim(source,sourceBinding),to=claim(target,targetBinding);
  return {target,staging:{path:join(source.root,'.migration-'+journalId),source:from,target:to,custody:i.sourceCustody,sourceContainers:hash(i.containers)},
    protectedGenerations:[...(source.protectedGenerations??[]),...(sourceBinding.engine===targetBinding.engine?[]:[from])]};
}

function persisted(j) {
  const record=readPrivateJson(join(j.source.root,'installation.json'));
  checked(record && equal(record.migration,j),'Migration journal differs from persisted selection');
  validateMigrationRecord(record);
  checked(j.phase==='prepared' && !j.recovery && j.staging.custody,'Missing prepared migration custody proof');
}

const stageOwner = j => ({version:1,id:j.id,instanceId:j.source.instanceId,source:j.sourceBinding,target:j.targetBinding});

function openStage(j) {
  const path=j.staging.path;
  privatePath(path,true);
  checked(equal(readPrivateJson(join(path,'owner.json')),stageOwner(j)),'Foreign migration staging directory');
  return path;
}

async function ensureStage(j) {
  const path=j.staging.path, parent=dirname(path), owner=stageOwner(j);
  if (!entryExists(path)) {
    const {publishNoReplace}=await import('../assets/scripts/maintenance/state-native.mjs');
    const prefix=path+'.init-';
    let candidate;
    for (const name of readdirSync(parent)) {
      const pending=join(parent,name);
      if (!pending.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(pending.slice(prefix.length))) continue;
      try {
        privatePath(pending,true);
        if (equal(readdirSync(pending),['owner.json']) && equal(readPrivateJson(join(pending,'owner.json')),owner)) {
          candidate=pending; break;
        }
      } catch { /* An unproven sibling is outside this transaction's cleanup scope. */ }
    }
    if (!candidate) {
      candidate=mkdtempSync(prefix);
      writePrivateJson(join(candidate,'owner.json'),owner);
    }
    syncPath(join(candidate,'owner.json')); syncPath(candidate); syncPath(parent);
    try { publishNoReplace(candidate,path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  openStage(j);
  syncPath(parent);
  return path;
}

const selectedRecords = j => ({source:{...j.source,engineBinding:j.sourceBinding},target:{...j.target,engineBinding:j.targetBinding}});
const sameStore = j => j.sourceBinding.engine===j.targetBinding.engine;

async function verifySource(j,effects) {
  const {source,target}=selectedRecords(j);
  for(const record of [source,target]) checked(equal(await inspectEngineBinding(effects,record),record.engineBinding),'Retained backend changed');
  const all=await inventory(effects,source);
  const witness=sourceResources(source,all);
  checked(j.staging.custody===witness.custody && j.staging.sourceContainers===hash(witness.containers),'Source generation custody changed');
  return {source,target,all,...witness};
}

function reservedResources(j,all) {
  const r=j.target,p=r.project;
  const expected=new Map([['network','ours'],...volumeKeys.map(k=>['volume',k])].map(([kind,key])=>[p+'_'+key,{kind,key}]));
  const found=new Set();
  for (const [kind,list] of Object.entries(all)) {
    for(const v of list) {
      if(kind==='container') {
        checked(Array.isArray(v.Mounts) && !v.Mounts.some(m=>m.Type==='volume' && expected.has(m.Name))
          && !Object.hasOwn(v.NetworkSettings?.Networks??{},p+'_ours'),'Destination generation has an attached writer or endpoint');
      }
      if(!projectObjects({[kind]:[v]},p).length) continue;
      const name=nameOf(v),wanted=expected.get(name);
      checked(wanted?.kind===kind && !found.has(name) && ownsProjectResource(v,r) && labels(v)['com.docker.compose.project']===p
        && labels(v)['com.docker.compose.'+kind]===wanted.key && labels(v)['network.ours.migration']===j.id,
        'Foreign destination generation collision');
      if(kind==='volume') checked(v.Driver==='local' && !Object.keys(v.Options??{}).length,'Unexpected destination volume driver');
      found.add(name);
    }
  }
  return {expected,found};
}

export async function reserveMigrationGeneration(j,effects) {
  persisted(j);
  const {target}=await verifySource(j,effects);
  if(sameStore(j)) {await verifyMigrationMountIsolation(j,effects);return;}
  const read=async()=>{
    const from=await inventory(effects,{...j.source,engineBinding:j.sourceBinding});
    const to=await inventory(effects,target);
    checkMountIsolation(j.source,target,from,to,effects);
    return reservedResources(j,to);
  };
  const {expected}=await read();
  for(const [name,{kind,key}] of expected) {
    if((await read()).found.has(name)) continue;
    const ownership={...projectLabels(target),'com.docker.compose.project':target.project,
      ['com.docker.compose.'+kind]:key,'network.ours.migration':j.id};
    await runContainer(effects,target,[kind,'create',...Object.entries(ownership).flatMap(([k,v])=>['--label',k+'='+v]),name],{sensitive:true});
    checked((await read()).found.has(name),'Cannot verify reserved destination resource');
  }
}

// Engine save/load owns the file descriptors. Image tar bytes never pass through the UTF-8 CLI runner.
export async function transferMigrationImage(source,target,image,stage,effects) {
  const j=readPrivateJson(join(source.root,'installation.json'))?.migration;
  checked(j && equal(selectedRecords(j),{source,target}) && j.staging.path===stage && !sameStore(j),'Unproven image transport scope');
  persisted(j);await ensureStage(j);
  const witness=await verifySource(j,effects);
  const facts=await retainedImages(source,effects,witness.services);
  checked(facts.releaseFingerprint===j.releaseFingerprint && Object.values(facts.images).some(v=>equal(v,image)),'Unproven retained image for transport');
  const temporary=mkdtempSync(join(stage,'image-')),archive=join(temporary,'source.tar'),clean=join(temporary,'untagged.tar');
  try {
    await runContainer(effects,source,['image','save',...(image.executionId ? ['--platform','linux/amd64'] : []),
      '--output',archive,image.executionId ?? image.id],{timeout:1800000,sensitive:true});
    const st=lstatSync(archive);
    checked(st.isFile() && st.nlink===1 && st.uid===process.getuid() && realpathSync(archive)===archive && st.size>0,'Invalid retained image archive');
    const space=statfsSync(temporary);
    checked(space.bavail*space.bsize>2*st.size,'Insufficient staging space for measured image archive');
    const options={sensitive:true,timeout:1800000};
    const manifest=parsePrivateJson((await effects.run('tar',['-xOf',archive,'manifest.json'],options)).stdout);
    const digest=image.id.slice(7), config=digest+'.json';
    checked(Array.isArray(manifest) && manifest.length===1 && [config,'blobs/sha256/'+digest].includes(manifest[0].Config)
      && Array.isArray(manifest[0].Layers) && manifest[0].Layers.length<=128 && manifest[0].Layers.every(n=>
        /^(?:blobs\/sha256\/[a-f0-9]{64}|[a-f0-9]{64}(?:\/layer\.tar|\.tar))$/.test(n)), 'Unproven image archive layout');
    // Read individual members through stdout into exclusive files. Archive paths and tar metadata
    // are never extracted onto the host. A fresh manifest drops every implicit tag and OCI alias.
    const extract=async(member,name)=>{
      const fd=openSync(join(temporary,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      try {await effects.run('tar',['-xOf',archive,member],{...options,stdoutFd:fd});} finally {closeSync(fd);}
    };
    await extract(manifest[0].Config,config);
    checked(lstatSync(join(temporary,config)).size<=16*1024*1024 &&
      createHash('sha256').update(readFileSync(join(temporary,config))).digest('hex')===digest,'Retained image config bytes changed');
    const layers=[];
    for(const [i,member] of manifest[0].Layers.entries()) {
      const name='layer-'+i+'.tar';await extract(member,name);layers.push(name);
    }
    writePrivateJson(join(temporary,'manifest.json'),[{Config:config,Layers:layers,RepoTags:[]}]);
    await effects.run('tar',['-cf',clean,'-C',temporary,'manifest.json',config,...layers],options);
    const size=lstatSync(clean).size;
    const capacity=await effects.measureMigrationSpace(source,target,{transfer:image},{imageArchiveBytes:size});
    checked(Number.isSafeInteger(capacity.freeBytes) && Number.isSafeInteger(capacity.requiredBytes) && capacity.freeBytes>=capacity.requiredBytes,'Unproven destination space for image load');
    const {found,expected}=reservedResources(j,await inventory(effects,target));
    checked(found.size===expected.size,'Lost destination custody before image import');
    await verifyMigrationMountIsolation(j,effects);
    const loaded = await runContainer(effects,target,['image','load','--input',clean],{timeout:1800000,sensitive:true});
    return /^Loaded image(?: ID)?: (sha256:[0-9a-f]{64})$/m.exec(loaded.stdout)?.[1];
  } finally {rmSync(temporary,{recursive:true,force:true});}
}

export async function prepareMigrationImages(source,target,effects) {
  const j=readPrivateJson(join(source.root,'installation.json'))?.migration;
  checked(j && equal(selectedRecords(j),{source,target}),'Image preparation requires exact persisted endpoints');
  persisted(j);
  const checkedSource=await verifySource(j,effects),{images,releaseFingerprint}=await retainedImages(source,effects,checkedSource.services);
  checked(j.releaseFingerprint===releaseFingerprint,'Retained migration image fingerprint changed');
  const stage=await ensureStage(j),pins={runtime:null,maintenance:null,gateway:null,releaseFingerprint};
  for (const [role,image] of Object.entries(images)) {
    const inspect=async ref=>{
      if (!ref) return null;
      const result=await runContainer(effects,target,['image','inspect',ref],{allowCodes:[1],sensitive:true});
      if(result.code===1)return null;
      const [v]=parsePrivateJson(result.stdout);
      checked(typeof v?.Id==='string' && imageId.test(v.Id) && v.Os==='linux' && v.Architecture==='amd64','Destination image configuration or platform differs');
      const identity = await migrationImageIdentity(target,effects,v);
      checked(identity.config===image.id,'Destination image configuration or platform differs');
      if (ref===image.pin && identity.proof?.index)
        checked(v.Id===image.pin.split('@').at(-1),'Destination published index differs');
      return {id:v.Id,proof:identity.proof};
    };
    let destination = await inspect(image.id) ?? await inspect(image.pin);
    if(!destination) {
      await verifyMigrationMountIsolation(j,effects);
      checked(!sameStore(j),'Retained image disappeared from same store');
      if(image.pin) {
        try {await runContainer(effects,target,['pull','--platform','linux/amd64',image.pin],{sensitive:true,timeout:1800000});}
        catch { /* Offline pinned images can still be transferred from the retained store. */ }
        destination = await inspect(image.id) ?? await inspect(image.pin);
      }
      if(!destination) {
        const loaded = await effects.transferMigrationImage(source,target,image,stage);
        destination = await inspect(image.id) ?? await inspect(loaded);
      }
      checked(destination,'Destination lost immutable image after transfer');
    }
    pins[role]=destination.id;
    if (destination.proof) {
      pins.proofs ??= {};
      pins.proofs[role] = destination.proof;
    }
  }
  return pins;
}

// Permission bits are neither validated nor part of the custody digest (Owner M1).
// Proofs persisted by earlier installers hashed mode; they carry no `format` and are
// refused explicitly by runtimeProof (finish/roll back with that installer).
function treeDigest(directory, durable = false) {
  const rows=[];
  const walk=(path,relative)=>{
    const st=lstatSync(path);
    checked(!st.isSymbolicLink() && st.uid===process.getuid(),'Unsafe retained runtime entry');
    if(st.isDirectory()) {
      for(const child of readdirSync(path).sort()) walk(join(path,child),join(relative,child));
    } else {
      checked(st.isFile() && st.nlink===1,'Unsupported retained runtime entry');
      const content=createHash('sha256').update(readFileSync(path)).digest('hex');
      rows.push([relative,content]);
    }
    if (durable) syncPath(path);
  };
  walk(directory,'');
  return hash(rows);
}

function stageRuntime(j,pins,gatewayReference) {
  const path=openStage(j),runtime=join(path,'runtime'),source=j.source.workDir,target=j.target;
  privatePath(source,true);
  const digest=treeDigest(source);
  const temporary=mkdtempSync(join(path,'assets-'));
  try {
    cpSync(source,temporary,{recursive:true,force:false});
    checked(treeDigest(temporary)===digest,'Retained runtime changed while staging');
    const policy=policyHash(readFileSync(j.source.sourcesPath));
    const retained={version:pins.proofs ? 2 : 1,project:target.project,instanceId:target.instanceId,storeId:j.targetBinding.storeId,policy,gatewayReference,...pins};
    writePrivateJson(join(temporary,'migration-images.json'),retained);
    writePrivateJson(join(temporary,'compose.recovery.json'),recoveryCompose(target));
    if(engineName(target)==='podman') writePrivateJson(join(temporary,'compose.podman.json'),{services:Object.fromEntries(target.services.map(name=>[name,{restart:'unless-stopped'}]))});
    if(target.gateway) writePrivateJson(join(temporary,'compose.migration.json'),{services:{gateway:{image:pins.gateway}}});
    const expected=treeDigest(temporary,true);
    if(existsSync(runtime)) checked(treeDigest(runtime)===expected,'Staged runtime custody changed');
    else renameSync(temporary,runtime);
    writePrivateJson(join(path,'runtime-proof.json'),{format:RUNTIME_PROOF_FORMAT,source:digest,target:expected,releaseFingerprint:pins.releaseFingerprint});
  } finally {rmSync(temporary,{recursive:true,force:true});}
}

export async function prepareMigration(j,effects) {
  persisted(j);
  const {source,target,all,services}=await verifySource(j,effects);
  const intent=intentFrom(source,services);
  checked(equal(intent.actual,j.actual) && source.services.every(s=>intent.unknown.includes(s) || intent.desired.includes(s)===j.desired.includes(s)),
    'Source actual or desired service intent changed');
  const dest=sameStore(j)?all:await inventory(effects,target);
  if(!sameStore(j))reservedResources(j,dest);
  await checkPlatform(source,effects);
  await checkPlatform(target,effects,true);
  checked(!(await portConflicts(source,all,dest,services,effects)).length,'Destination port conflict during preparation');
  const {images,releaseFingerprint}=await retainedImages(source,effects,services);
  checked(j.releaseFingerprint===releaseFingerprint,'Retained release changed before preparation');
  const space=await effects.measureMigrationSpace(source,target,images);
  checked(Number.isSafeInteger(space.requiredBytes) && space.requiredBytes>=0 && Number.isSafeInteger(space.freeBytes)
    && space.freeBytes>=space.requiredBytes,'Insufficient or unproven migration space');
  await ensureStage(j);
  await reserveMigrationGeneration(j,effects);
  if (!sameStore(j)) {
    const witness = destinationCustody(j, await inventory(effects,target));
    const file = join(openStage(j), 'destination-custody.json');
    const previous = readPrivateJson(file);
    if (previous === null) writePrivateJson(file, witness);
    else checked(equal(previous,witness), 'Reserved destination custody changed during preparation');
  }
  const pins=await prepareMigrationImages(source,target,effects);
  stageRuntime(j,pins,images.gateway?.pin??null);
  await effects.verifyStagedMigrationConfig(j,pins);
  await effects.qualifyMigrationTarget(j);
  const remaining=await effects.measureMigrationSpace(source,target,images,{prepared:true});
  checked(Number.isSafeInteger(remaining.requiredBytes) && remaining.requiredBytes>=0 && Number.isSafeInteger(remaining.freeBytes)
    && remaining.freeBytes>=remaining.requiredBytes,'Unproven remaining data transfer capacity');
  const last=await verifySource(j,effects);
  const current=sameStore(j)?last.all:await inventory(effects,target);
  checkMountIsolation(source,target,last.all,current,effects,true);
  const finalIntent=intentFrom(source,last.services);
  checked(equal(finalIntent.actual,j.actual) && source.services.every(s=>finalIntent.unknown.includes(s) || finalIntent.desired.includes(s)===j.desired.includes(s)),
    'Source service intent changed during preparation');
  checked(!(await portConflicts(source,last.all,current,last.services,effects)).length,'Destination port changed during preparation');
  if(!sameStore(j)) {
    const {found,expected}=reservedResources(j,await inventory(effects,target));
    checked(found.size===expected.size && equal(readPrivateJson(join(j.staging.path,'destination-custody.json')),
      destinationCustody(j,current)),'Lost destination generation custody');
  }
}

/** Only this transaction's disposable capability objects can be resumed or removed. */
export async function qualifyMigrationTarget(j,effects) {
  persisted(j);
  const target=j.target, project='ours-probe-'+j.id, directory=await ensureStage(j);
  const {ownership,resources,read,clean} = capabilityObjects(j,effects);
  await clean();
  try {
    if (orchestratorName(target)==='quadlet') await qualifyQuadletGenerator(effects,j);
    if(j.source.sourcePolicyHash) {
      const retained=retainedMigrationImages({...target,workDir:join(directory,'runtime')});
      const policy=policyHash(readFileSync(j.source.sourcesPath));
      const script="process.stdout.write(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('/opt/ours/sources.json')).digest('hex'))";
      for(const role of ['runtime','maintenance']) {
        await read();
        const service='policy-'+role;
        const labels={...ownership,'com.docker.compose.project':project,'com.docker.compose.service':service};
        const {stdout}=await runContainer(effects,target,['run','--rm','--pull=never','--name',project+'-'+service,
          ...Object.entries(labels).flatMap(([k,v])=>['--label',k+'='+v]),'--network','none','--read-only','--cap-drop','ALL',
          '--security-opt','no-new-privileges:true','--user',String(target.uid??1000)+':'+String(target.gid??1000),
          '--entrypoint','node',retained[role],'-e',script],{sensitive:true,timeout:60000});
        checked(stdout.trim()===policy,'Embedded release policy differs in '+role+' image');
      }
    }
    for(const [kind,name] of resources) {
      checked(!(await read()).some(r=>r.name===name),'Capability probe name conflict');
      const labels={...ownership,'com.docker.compose.project':project};
      await runContainer(effects,target,[kind,'create',...Object.entries(labels).flatMap(([k,v])=>['--label',k+'='+v]),name],{sensitive:true});
    }
    await qualifyPodman(effects,target,{project,directory,labels:ownership,verify:async()=>{
      const rows=await read();
      checked(resources.every(([kind,name])=>rows.some(r=>r.kind===kind&&r.name===name)),'Capability probe resource disappeared');
    }});
  } finally {await clean();}
}

function capabilityObjects(j,effects) {
  const target=j.target, project='ours-probe-'+j.id;
  const ownership={...projectLabels(target),'network.ours.migration':j.id,'network.ours.migration-probe':'1'};
  const resources=[['volume',project+'_data'],['network',project+'_default']];
  const read=async()=>{
    const all=await inventory(effects,target), owned=[];
    for(const [kind,rows] of Object.entries(all)) for(const v of rows) {
      const l=labels(v),name=nameOf(v);
      const usesProbeData=kind==='container' && (v.Mounts?.some(m=>m.Name===project+'_data') || Object.hasOwn(v.NetworkSettings?.Networks??{},project+'_default'));
      if(l['com.docker.compose.project']!==project && !name.startsWith(project+'-') && !name.startsWith(project+'_') && !usesProbeData) continue;
      checked(Object.entries(ownership).every(([k,val])=>l[k]===val) && l['com.docker.compose.project']===project
        && (kind==='container'?(
          ['prepare','probe'].includes(l['com.docker.compose.service']) && name.startsWith(project+'-') ||
          ['policy-runtime','policy-maintenance'].includes(l['com.docker.compose.service']) && name===project+'-'+l['com.docker.compose.service']):
          resources.some(([k,n])=>k===kind && name===n)), 'Foreign migration capability probe collision');
      owned.push({kind,id:kind==='volume'?name:v.Id,name});
    }
    return owned;
  };
  const clean=async()=>{
    for(const kind of ['container','network','volume']) {
      const rows=await read();
      for(const row of rows.filter(r=>r.kind===kind)) {
        checked((await read()).some(r=>r.kind===kind && r.id===row.id),'Capability probe custody changed');
        await runContainer(effects,target,[kind,'rm',...(kind==='container'?['--force']:[]),row.id],{sensitive:true});
      }
    }
  };
  return {ownership,resources,read,clean};
}

export async function verifyStagedMigrationConfig(j,pins,effects) {
  persisted(j);
  const target={...j.target,workDir:join(j.staging.path,'runtime')};
  const config=await effects.migrationComposeConfig(target);
  const wanted=[...target.services,'state-operation','access','prepare'];
  for(const name of wanted) {
    const expected=name==='gateway'?pins.gateway:name==='state-operation'?pins.maintenance:pins.runtime;
    checked(config.services?.[name]?.image===expected,'Staged service image differs: '+name);
  }
  for(const key of volumeKeys) checked(config.volumes?.[key]?.name===target.project+'_'+key &&
    !config.volumes[key].external,'Staged volume differs from reserved generation');
  checked(config.networks?.ours?.name===target.project+'_ours' && !config.networks.ours.external,'Staged network differs from reserved generation');
  if(orchestratorName(target)==='quadlet') renderQuadletDeployment(j.target,config,Object.fromEntries(
    [pins.runtime,pins.gateway].filter(Boolean).map(id=>[id,id])));
}

function destinationCustody(j, all) {
  const {found, expected} = reservedResources(j, all);
  checked(found.size === expected.size, 'Missing reserved destination resource');
  return {id:j.id, custody:sourceResources(j.target, all).custody};
}

// The normal prepare service also initializes applications. Only its initial empty-volume
// ownership operation applies here; the helper cannot issue credentials or start a service.
const initializeEmptyRoots = `
  const fs = require('node:fs');
  const [uid,gid] = process.argv.slice(1,3).map(Number);
  const retry = process.argv[3] === 'retry';
  if (![uid,gid].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid storage owner');
  const pending = [];
  for (const path of ['/storage','/owner-locks']) {
    const fd = fs.openSync(path, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (st.uid === uid && st.gid === gid) {
      if (!retry && fs.readdirSync(path).length) throw Error('Destination root is not fresh');
      continue;
    }
    if (st.uid !== 0 || fs.readdirSync(path).length) throw Error('Destination root has existing data or ownership');
    pending.push(fd);
  }
  for (const fd of pending) { fs.fchmodSync(fd, 0o700); fs.fchownSync(fd, uid, gid); fs.fsyncSync(fd); }
`;

async function migrationHelper(record, j, image, operation, parameters, effects, io = {}) {
  const uid = record.uid ?? 1000, gid = record.gid ?? 1000;
  const args = ['run','--rm','--pull=never','--name','ours-migration-'+j.id+'-'+operation,
    '--network','none','--log-driver=none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true',
    ...Object.entries({...projectLabels(record),'network.ours.migration':j.id,'network.ours.migration-helper':operation})
      .flatMap(([k,v]) => ['--label', k+'='+v])];
  const volume = (key, destination, readOnly, subpath) => {
    const name = record.project+'_'+key, podman = engineName(record) === 'podman';
    if (podman && !subpath) {
      args.push('--volume',name+':'+destination+':nocreate,nocopy'+(readOnly ? ',ro' : ''));
      return;
    }
    const parts = ['type=volume','src='+name,'dst='+destination];
    if (!podman) parts.push('volume-nocopy');
    if (subpath) parts.push((podman ? 'subpath=' : 'volume-subpath=')+subpath);
    if (readOnly) parts.push('readonly');
    args.push('--mount',parts.join(','));
  };
  const target = ['init-target','import'].includes(operation);
  volume('server-storage', '/storage', !target);
  if (target) volume('owner-locks', '/owner-locks', operation === 'import');
  if (operation === 'init-target') {
    args.push('--user','0:0','--cap-add','CHOWN','--cap-add','DAC_OVERRIDE','--entrypoint','node',image,'-e',initializeEmptyRoots,String(uid),String(gid),parameters.retry ? 'retry' : 'fresh');
  } else {
    args.push('--user',uid+':'+gid);
    if (operation === 'prepare-source' && record.product !== 'plugin-only') {
      volume('server-storage','/var/lib/ours-cowork',false,'state/cowork');
    }
    // A private directory on this container's disposable disk-backed volume holds codec scratch.
    // The engine removes the anonymous volume together with this one-shot container.
    if (['prepare-source','export','import'].includes(operation)) args.push('--mount','type=volume,dst=/tmp');
    if (operation === 'import') args.push('-i');
    const helper = readFileSync(new URL('../assets/scripts/maintenance/migration-transfer.mjs',import.meta.url),'utf8')
      .replaceAll("from './", "from 'file:///opt/ours/docker/");
    const options = {...parameters, instanceId:record.instanceId, components:record.product === 'plugin-only' ? ['daemon'] : ['daemon','telegram','cowork','messenger']};
    args.push('--entrypoint','node',image,'--input-type=module','-e',
      helper+'\nawait runMigrationHelper('+JSON.stringify(operation)+','+JSON.stringify(options)+").catch(() => { process.stderr.write('Offline migration helper failed\\n'); process.exitCode = 1; })");
  }
  return runContainer(effects, record, args, {timeout:1800000,sensitive:true,...io});
}

async function maintenanceExecutionId(j, record, sourceSide, effects) {
  const staged = {...j.target,workDir:join(openStage(j),'runtime')};
  const pins = retainedMigrationImages(staged);
  checked(pins && pins.releaseFingerprint === j.releaseFingerprint,'Retained maintenance image proof is missing');
  const proof = pins.proofs?.maintenance;
  const config = proof ? configFromImageProof(pins.maintenance,proof).config : pins.maintenance;
  const ref = sourceSide ? installedImage(record,'maintenance') : pins.maintenance;
  const [image] = parsePrivateJson((await runContainer(effects,record,['image','inspect',ref],{sensitive:true})).stdout);
  checked(typeof image?.Id === 'string' && imageId.test(image.Id) && image.Os === 'linux' && image.Architecture === 'amd64' &&
    (sourceSide || image.Id === pins.maintenance),'Unexpected maintenance image selector');
  const identity = await migrationImageIdentity(record,effects,image);
  checked(identity.config === config,'Maintenance image differs from the journaled configuration');
  return image.Id;
}

/** Task 5 supplies a live, repeatable clean-exit and persistent-boot fence proof under the installer lock. */
export async function transferMigrationState(j, proveSourceFence, effects) {
  const {source,target} = selectedRecords(j);
  const guard = async (record = source) => {
    const canonical = readPrivateJson(join(source.root,'installation.json'));
    checked(canonical && equal(canonical.migration,j),'Migration selection changed during state transfer');
    validateMigrationRecord(canonical);
    checked(['source-fenced','target-verified'].includes(j.phase) && !j.recovery && j.staging.custody, 'Missing offline migration phase');
    checked(typeof proveSourceFence === 'function' && await proveSourceFence(structuredClone(j)) === true,'Source fence is unproven');
    const witness = sourceResources(source, await inventory(effects,source));
    checked(witness.custody === j.staging.custody && ![...witness.services.values()].some(c => c.State.Running),'Source custody or writer fence changed');
    openStage(j);
    if (!sameStore(j)) {
      const current = destinationCustody(j, await inventory(effects,target));
      checked(equal(current, readPrivateJson(join(j.staging.path,'destination-custody.json'))), 'Reserved destination custody changed');
    }
    checked(await effects.verifyMigrationMountIsolation(j) === true, 'Migration mount isolation is unproven');
    return maintenanceExecutionId(j,record,record===source,effects);
  };
  const image = await guard();
  const receiptPath = join(j.staging.path,'state-transfer.json');
  const receipt = readPrivateJson(receiptPath);
  checked(j.phase !== 'target-verified' || sameStore(j) || receipt !== null,'Missing offline target evidence');
  if (!receipt) await migrationHelper(source,j,image,'prepare-source',{},effects);
  if (sameStore(j)) {
    await migrationHelper(source,j,await guard(),'validate',{},effects);
    await guard();
    return true;
  }
  const space = async archiveBytes => {
    const value = await effects.measureMigrationSpace(source,target,{}, {prepared:true,archiveBytes});
    checked(Number.isSafeInteger(value.requiredBytes) && value.requiredBytes >= 0 && Number.isSafeInteger(value.freeBytes)
      && value.freeBytes >= value.requiredBytes, 'Unproven capacity for measured private archive');
    return value;
  };
  const directory = mkdtempSync(join(j.staging.path,'state-'));
  const archive = join(directory,'payload');
  const fd = openSync(archive, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const {exportLimitBytes:limitBytes} = await space();
    checked(Number.isSafeInteger(limitBytes) && limitBytes > 0, 'Insufficient space for private state archive');
    await migrationHelper(source,j,await guard(),'export',{limitBytes},effects,{stdoutFd:fd});
    const size = fstatSync(fd).size - 65;
    const header = Buffer.alloc(65);
    checked(size > 0 && size <= limitBytes && readSync(fd,header,0,65,0) === 65 && /^[0-9a-f]{64}\n$/.test(header.toString('latin1')),
      'Invalid state transfer archive');
    const digest = header.subarray(0,64).toString('ascii');
    const actual = createHash('sha256');
    for await (const chunk of createReadStream(archive,{start:65})) actual.update(chunk);
    checked(actual.digest('hex') === digest, 'Incomplete state transfer archive');
    const evidence = {id:j.id, source:j.staging.custody, destination:readPrivateJson(join(j.staging.path,'destination-custody.json')),
      release:j.releaseFingerprint, digest, size};
    if (receipt) checked(equal(receipt,evidence), 'Fenced source differs from retained transfer');
    await space(size);
    await migrationHelper(target,j,await guard(target),'init-target',{retry:!!receipt},effects);
    if (!receipt) writePrivateJson(receiptPath,evidence);
    const input = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      checked(readSync(input,header,0,65,null) === 65, 'Private transfer archive changed');
      await space(size);
      const result = await migrationHelper(target,j,await guard(target),'import',{expectedDigest:digest,limitBytes:size,retry:!!receipt},effects,{stdinFd:input});
      checked(result.stdout === digest+'\n', 'Destination did not verify the source digest');
    } finally { closeSync(input); }
    await guard();
    return true;
  } finally { closeSync(fd); rmSync(directory,{recursive:true,force:true}); }
}

function syncPath(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function selectedJournal(j,effects) {
  checked(equal(readMigrationSelection(j.source.root,effects).migration,j),'Canonical migration authority changed');
}

async function isolated(j,effects) {
  checked(await effects.verifyMigrationMountIsolation(j) === true,'Unproven migration mount isolation');
}

// Format 2: content-only custody digests. Earlier installers wrote mode-hashed digests
// without a format field; those cannot be verified without reading mode, so the
// migration must be finished or rolled back by the installer version that prepared it.
const RUNTIME_PROOF_FORMAT = 2;
function runtimeProof(j) {
  const proof = readPrivateJson(join(openStage(j),'runtime-proof.json'));
  checked(!proof || proof.format === RUNTIME_PROOF_FORMAT,
    'This migration was prepared by an earlier installer version; finish or roll it back with that installer version');
  checked(proof && /^[0-9a-f]{64}$/.test(proof.source) && /^[0-9a-f]{64}$/.test(proof.target) &&
    proof.releaseFingerprint === j.releaseFingerprint,'Missing retained runtime proof');
  return proof;
}

function cleanExitReceipt(j) {
  const receipt = readPrivateJson(join(openStage(j),'clean-exit.json'));
  if (receipt) checked(receipt.id === j.id && Array.isArray(receipt.containers) &&
    hash(receipt.containers) === j.staging.sourceContainers,'Invalid clean-exit custody evidence');
  return receipt;
}

async function boundResources(record,effects) {
  const all = await inventory(effects,record);
  return sourceResources(record,all);
}

async function sourceCustody(j,effects) {
  const result = await boundResources(selectedRecords(j).source,effects);
  checked(result.custody === j.staging.custody,'Source generation changed');
  return result;
}

async function targetCustody(j,effects) {
  const {target} = selectedRecords(j);
  const witness = await boundResources(target,effects);
  if (sameStore(j)) checked(witness.custody === j.staging.custody,'Shared generation changed');
  else checked(equal(readPrivateJson(join(openStage(j),'destination-custody.json')),
    {id:j.id,custody:witness.custody}),'Destination generation changed');
  return witness;
}

function verifyExited(service,container) {
  const s = container.State;
  checked(s?.Running === false && s.Status === 'exited' && (
    s.ExitCode === 0 && s.OOMKilled === false && s.Dead === false ||
    service === 'gateway' && container.HostConfig?.ReadonlyRootfs === true && container.Mounts.every(m=>m.Type==='tmpfs')),
    'Missing clean exit evidence for '+service);
}

// Containers are removed by their immutable IDs only after a durable clean-exit
// receipt. Absence of every former ID also removes its engine restart policy.
async function proveSourceFence(j,effects) {
  selectedJournal(j,effects);
  await isolated(j,effects);
  const receipt = cleanExitReceipt(j);
  checked(receipt,'Missing source clean-exit receipt');
  const {source} = selectedRecords(j);
  const current = await sourceCustody(j,effects);
  if (sameStore(j) && targetAuthoritative(j)) {
    const former = new Set(receipt.containers.map(([,id])=>id));
    checked([...current.services.values()].every(c=>!former.has(c.Id)),'Former source container reappeared');
  } else checked(current.services.size === 0,'Source process or engine boot registration remains');
  // A stale Quadlet can recreate a removed container under the Compose name.
  // Only the committed Quadlet target may own those units.
  const quadletTarget = targetAuthoritative(j) && orchestratorName(j.target) === 'quadlet';
  if (engineName(source) === 'podman' && !(quadletTarget && sameStore(j))) await requireAbsentQuadletUnits(effects,source);
  if (!sameStore(j) && engineName(j.target) === 'podman' && !quadletTarget) await requireAbsentQuadletUnits(effects,j.target);
  return true;
}

export async function fenceMigrationSource(j,effects) {
  selectedJournal(j,effects);
  checked(!targetAuthoritative(j) && !j.recovery,'Source fencing requires precommit authority');
  if (j.phase !== 'prepared') return proveSourceFence(j,effects);
  const {source,target} = selectedRecords(j);
  const proof = runtimeProof(j);
  checked(treeDigest(source.workDir) === proof.source &&
    treeDigest(join(j.staging.path,'runtime')) === proof.target,'Runtime changed before fencing');
  await isolated(j,effects);
  if (engineName(target) === 'podman' && (!sameStore(j) || orchestratorName(target) === 'quadlet'))
    await requireAbsentQuadletUnits(effects,target);
  if (!sameStore(j)) {
    const current = await targetCustody(j,effects);
    checked(!current.services.size,'Destination already has services');
  }
  let receipt = cleanExitReceipt(j);
  if (!receipt) {
    const initial = await verifySource(j,effects);
    checked((await retainedImages(source,effects,initial.services)).releaseFingerprint === j.releaseFingerprint,'Source image changed before fencing');
    await isolated(j,effects);
    const running = source.services.filter(s=>initial.services.get(s)?.State.Running);
    // Quadlet must also suspend initially stopped services' boot links.
    await effects.serverLifecycle(source,'stop',orchestratorName(source)==='quadlet'?source.services:running,{temporary:true});
    await effects.confirmDockerWritersStopped(source);
    const stopped = await verifySource(j,effects);
    for (const [service,c] of stopped.services) verifyExited(service,c);
    receipt = {id:j.id,containers:stopped.containers};
    writePrivateJson(join(j.staging.path,'clean-exit.json'),receipt);
  }
  const original = new Map(receipt.containers);
  for (const service of source.services) {
    await isolated(j,effects);
    const current = await sourceCustody(j,effects);
    for (const [name,c] of current.services) {
      checked(c.Id === original.get(name),'Source container changed after clean exit');
      verifyExited(name,c);
    }
    const container = current.services.get(service);
    if (orchestratorName(source) === 'quadlet')
      await removeQuadletServices(effects,source,[service],{removeUnits:true});
    else if (container) await runContainer(effects,source,['rm',container.Id],{sensitive:true});
  }
  if (orchestratorName(source) === 'quadlet') syncQuadletConfiguration(source,effects);
  return proveSourceFence(j,effects);
}

export async function verifyMigrationTarget(j,effects) {
  selectedJournal(j,effects);
  checked(['source-fenced','target-verified'].includes(j.phase) && !j.recovery,'Offline target verification requires a fenced source');
  const proof = runtimeProof(j);
  checked(treeDigest(j.source.workDir) === proof.source &&
    treeDigest(join(j.staging.path,'runtime')) === proof.target,'Retained migration runtime changed');
  return effects.transferMigrationState(j,current=>proveSourceFence(current,effects));
}

const entryExists = path => lstatSync(path,{throwIfNoEntry:false}) !== undefined;

function publishMigrationRuntime(j) {
  const stage = openStage(j), proof = runtimeProof(j);
  const staged = join(stage,'runtime'), former = join(stage,'source-runtime'), active = j.target.workDir;
  if (entryExists(staged)) {
    checked(treeDigest(staged,true) === proof.target,'Staged target runtime changed');
    retainedMigrationImages({...j.target,workDir:staged});
    if (!entryExists(former)) {
      checked(treeDigest(active) === proof.source,'Cannot identify source runtime for publication');
      renameSync(active,former);
      syncPath(j.source.root); syncPath(stage);
    }
    checked(!entryExists(active) && treeDigest(former) === proof.source,'Conflicting runtime publication');
    renameSync(staged,active);
  }
  syncPath(stage); syncPath(j.target.root);
  checked(treeDigest(former) === proof.source && treeDigest(active) === proof.target,'Published migration runtime differs');
  return retainedMigrationImages(j.target);
}

async function activateDesired(j,record,services,effects) {
  const recheck = async () => {
    if (j.recovery) {
      await proveRollbackTarget(j,effects);
      await sourceCustody(j,effects);
    } else {
      await proveSourceFence(j,effects);
      await targetCustody(j,effects);
    }
  };
  await recheck();
  const desired = j.desired, disabled = record.services.filter(s=>!desired.includes(s));
  if (orchestratorName(record) === 'quadlet') await setMigrationQuadletIntent(effects,record,desired);
  else {
    recordComposeIntent(record,'stop',disabled);
    recordComposeIntent(record,'start',desired);
  }
  const stop = disabled.filter(s=>services.get(s)?.State.Running);
  if (stop.length) await effects.serverLifecycle(record,'stop',stop,{migration:true});
  if (orchestratorName(record) !== 'quadlet') {
    // Removing an explicitly stopped container also removes an inherited
    // restart-always policy. Data stays in the two owned named volumes.
    const current = await boundResources(record,effects);
    for (const service of disabled) {
      const c = current.services.get(service);
      if (!c) continue;
      verifyExited(service,c);
      await isolated(j,effects);
      await runContainer(effects,record,['rm',c.Id],{sensitive:true});
    }
  }
  const ready = c => c?.State.Running && c.State.Health?.Status === 'healthy' &&
    (orchestratorName(record) === 'quadlet' || c.HostConfig?.RestartPolicy?.Name === 'unless-stopped');
  const healthy = s=>ready(services.get(s));
  const start = async list=>{
    await recheck();
    return effects.serverLifecycle(record,'start',list,{migration:true});
  };
  if (desired.includes('daemon')) {
    if (!healthy('daemon')) await start(['daemon']);
    await effects.verifyMigrationDaemon(record);
  }
  const consumers = desired.filter(s=>s !== 'daemon' && !healthy(s));
  const installUnits = orchestratorName(record) === 'quadlet' && (!desired.includes('daemon') || healthy('daemon'));
  if (consumers.length || installUnits) await start(consumers);
  if (record.gateway && ['daemon','cowork','gateway'].every(s=>desired.includes(s))) await effects.verifyGateway(record);
  if (orchestratorName(record) === 'quadlet') {
    await verifyMigrationQuadletIntent(effects,record,desired);
    syncQuadletConfiguration(record,effects);
  }
  const final = await boundResources(record,effects);
  for (const service of record.services) {
    const c = final.services.get(service);
    checked(desired.includes(service) ? ready(c) : !c?.State.Running,
      'Service did not reach its selected state: '+service);
  }
  return final;
}

export async function activateMigrationTarget(j,effects) {
  selectedJournal(j,effects);
  checked(j.phase === 'committed' && !j.recovery,'Target activation requires committed authority');
  await proveSourceFence(j,effects);
  const {target} = selectedRecords(j);
  const witness = await targetCustody(j,effects);
  if (entryExists(join(j.staging.path,'runtime'))) checked(witness.services.size === 0,'Target process appeared before runtime publication');
  const pins = publishMigrationRuntime(j);
  checked(pins?.releaseFingerprint === j.releaseFingerprint,'Lost published image evidence');
  const release = await retainedImages(target,effects,witness.services);
  checked(release.releaseFingerprint === j.releaseFingerprint,'Destination image changed');
  await activateDesired(j,target,witness.services,effects);
  await proveSourceFence(j,effects);
  await retainedImages(target,effects,(await targetCustody(j,effects)).services);
  return true;
}

// The transfer process may have outlived the CLI. Let it finish against its
// already fenced store. No new writer is admitted while its exit is unknown.
async function finishMigrationHelpers(j,effects) {
  const {source,target} = selectedRecords(j);
  for (const record of sameStore(j) ? [source] : [source,target]) {
    const prefix = 'ours-migration-'+j.id+'-';
    const find = async () => (await objects(effects,record,'container')).filter(c=>
      nameOf(c).startsWith(prefix) || labels(c)['network.ours.migration-helper'] && labels(c)['network.ours.migration']===j.id);
    for (const c of await find()) {
      const op = labels(c)['network.ours.migration-helper'];
      const operations = record === target ? ['init-target','import'] : ['prepare-source','export','validate'];
      const image = await maintenanceExecutionId(j,record,record===source,effects);
      checked(operations.includes(op) && ownsProjectResource(c,record) && nameOf(c) === prefix+op &&
        labels(c)['network.ours.migration'] === j.id && (c.Image === image || 'sha256:'+c.Image === image) &&
        /^[a-f0-9]{64}$/.test(c.Id),'Unproven interrupted migration helper');
      await isolated(j,effects);
      if (c.State.Running) await runContainer(effects,record,['wait',c.Id],{timeout:1800000,allowCodes:[1],sensitive:true});
      const remaining = (await find()).find(item=>item.Id===c.Id);
      if (remaining) {
        checked(remaining.State.Running === false && remaining.State.Status === 'exited','Migration helper is still active');
        await runContainer(effects,record,['rm','-v',c.Id],{sensitive:true});
      }
    }
    checked(!(await find()).length,'Migration helper still attached');
  }
}

async function proveRollbackTarget(j,effects) {
  selectedJournal(j,effects);
  checked(j.recovery === 'source' && !targetAuthoritative(j),'Rollback requires source authority');
  await isolated(j,effects);
  const {target} = selectedRecords(j);
  if (engineName(target) === 'podman' && (!sameStore(j) || orchestratorName(target) === 'quadlet'))
    await requireAbsentQuadletUnits(effects,target);
  if (!sameStore(j)) {
    const all = await inventory(effects,target);
    reservedResources(j,all);
    if (existsSync(j.staging.path) && !readPrivateJson(j.staging.path+'.retiring.json')) {
      const stage = openStage(j);
      const expected = readPrivateJson(join(stage,'destination-custody.json'));
      if (expected && !readPrivateJson(join(stage,'retiring-resources.json')))
        checked(equal(expected,destinationCustody(j,all)),'Reserved destination changed before rollback');
    }
  }
  else if (orchestratorName(j.source) === 'quadlet') {
    // Shared names and data cannot distinguish the two supervisors. A surviving
    // Quadlet process must have no independent engine restart registration.
    const {services} = await sourceCustody(j,effects);
    for (const c of services.values()) checked(['','no'].includes(c.HostConfig?.RestartPolicy?.Name),
      'Unproven Compose restart fence on the shared store');
  }
}

export async function recoverMigrationSource(j,effects) {
  selectedJournal(j,effects);
  checked(j.recovery === 'source' && !targetAuthoritative(j),'Rollback requires source authority');
  const {source} = selectedRecords(j);
  await finishMigrationHelpers(j,effects);
  await proveRollbackTarget(j,effects);
  const witness = await sourceCustody(j,effects);
  // A crash during recursive stage deletion leaves a durable directory identity.
  // Finish that deletion before reconstructing source recovery from its bound store.
  if (readPrivateJson(j.staging.path+'.retiring.json')) finishStageRetirement(j);
  const stage = await ensureStage(j);
  const proof = readPrivateJson(join(stage,'runtime-proof.json'));
  if (proof) checked(treeDigest(source.workDir) === runtimeProof(j).source,'Original runtime changed during source recovery');
  await retainedImages(source,effects,witness.services,j.releaseFingerprint);
  const receipt = cleanExitReceipt(j), restoring = join(stage,'source-restoring.json');
  const restoration = readPrivateJson(restoring);
  checked(!restoration || equal(restoration,{id:j.id}),'Foreign source recovery receipt');
  if (receipt && !restoration) {
    const original = new Map(receipt.containers);
    for (const [name,c] of witness.services) {
      checked(c.Id === original.get(name),'Unrecognized writer before source recovery');
      verifyExited(name,c);
    }
  } else if (!receipt && !restoration && hash(witness.containers) !== j.staging.sourceContainers) {
    // Cleanup can finish just before the journal clears. On that retry allow
    // an empty store or an already healthy, correctly selected source.
    checked(!proof && (!witness.services.size || source.services.every(s=>j.desired.includes(s) ?
      witness.services.get(s)?.State.Running && witness.services.get(s)?.State.Health?.Status === 'healthy' :
      !witness.services.get(s)?.State.Running)),'Source container changed before recovery');
  }
  await proveRollbackTarget(j,effects);
  writePrivateJson(restoring,{id:j.id});
  await activateDesired(j,source,witness.services,effects);
  return true;
}

async function retireReservation(j,effects) {
  const target = selectedRecords(j).target;
  const read = async () => {
    await isolated(j,effects);
    const all = await inventory(effects,target);
    const {found,expected} = reservedResources(j,all);
    const items = [];
    for (const name of found) {
      const {kind} = expected.get(name);
      const v = all[kind].find(entry=>nameOf(entry)===name);
      checked(kind === 'network' ? /^[a-f0-9]{64}$/.test(v.Id) :
        typeof v.Mountpoint === 'string' && isAbsolute(v.Mountpoint) && Number.isFinite(Date.parse(v.CreatedAt)),
        'Unproven reserved '+kind+' identity');
      items.push({kind,name,id:kind === 'network' ? v.Id : name,created:v.CreatedAt??null,mount:v.Mountpoint??null});
    }
    return {all,items};
  };
  const path = join(openStage(j),'retiring-resources.json');
  let saved = readPrivateJson(path);
  const first = await read();
  if (!saved) {
    const expected = readPrivateJson(join(j.staging.path,'destination-custody.json'));
    if (expected) checked(equal(expected,destinationCustody(j,first.all)),'Reserved destination changed before rollback cleanup');
    saved = first.items;
    writePrivateJson(path,saved);
  }
  for (const item of first.items) {
    const current = (await read()).items.find(v=>v.name === item.name);
    checked(equal(current,item) && saved.some(v=>equal(v,item)),'Reserved resource changed before retirement');
    await runContainer(effects,target,[item.kind,'rm',item.id],{sensitive:true});
  }
  checked(!(await read()).items.length,'Reserved target generation still present');
}

function finishStageRetirement(j) {
  const stage = j.staging.path, file = stage+'.retiring.json';
  const token = readPrivateJson(file);
  checked(token?.id === j.id && token.instanceId === j.source.instanceId,'Foreign staging retirement receipt');
  if (existsSync(stage)) {
    privatePath(stage,true);
    const st = lstatSync(stage,{bigint:true});
    checked(String(token.inode).split(':').at(-1) === String(st.ino),'Staging directory replaced during retirement');
    rmSync(stage,{recursive:true});
    syncPath(j.source.root);
  }
  unlinkSync(file);
  syncPath(j.source.root);
}

export async function retireMigrationStaging(j,effects) {
  selectedJournal(j,effects);
  checked(j.phase === 'activated' || j.recovery === 'source','Migration is not ready for retirement');
  if (readPrivateJson(j.staging.path+'.retiring.json')) return finishStageRetirement(j);
  if (!existsSync(j.staging.path)) return;
  const stage = openStage(j);
  if (j.recovery) {
    await proveRollbackTarget(j,effects);
    if (orchestratorName(j.target)==='quadlet') await retireMigrationGeneratorProbe(effects,j);
    await capabilityObjects(j,effects).clean();
    if (!sameStore(j)) await retireReservation(j,effects);
  } else {
    await proveSourceFence(j,effects);
    await targetCustody(j,effects);
    const proof = runtimeProof(j);
    checked(treeDigest(j.target.workDir) === proof.target && treeDigest(join(stage,'source-runtime')) === proof.source,
      'Runtime changed before retirement');
  }
  const st = lstatSync(stage,{bigint:true});
  writePrivateJson(stage+'.retiring.json',{id:j.id,instanceId:j.source.instanceId,inode:String(st.ino)});
  finishStageRetirement(j);
}
