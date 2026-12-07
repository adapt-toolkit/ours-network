// This small standalone file is copied into the private installation root.
// It runs in the systemd user service, including boot and automatic restarts.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, readFileSync, writeFileSync, constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const refuse = message => { throw new Error('Ours Quadlet: '+message); };
const owns = (record, value, service) => {
  const l=value?.Config?.Labels ?? value?.Labels ?? value?.labels ?? {};
  return l['network.ours.installation-root']===record.root && l['network.ours.instance-id']===record.instanceId &&
    l['com.docker.compose.project']===record.project && (!service || l['com.docker.compose.service']===service);
};
export function assertStartIntent(intent,service) {
  if(!Array.isArray(intent?.desired)||!Array.isArray(intent?.suspended)) refuse('invalid retained operator intent');
  if(!intent.desired.includes(service)) refuse('service is disabled by durable installer stop; use ours-install server start');
  if(intent.suspended.includes(service)) refuse('service is suspended for maintenance');
}
export function guardAction(plan, action, run) {
  const {record, service, containerName, network, volumes, stopTimeout} = plan;
  if (!['start','stop'].includes(action) || !['daemon','gateway','cowork','telegram','messenger'].includes(service) ||
      !/^ours-[a-z0-9]+(?:-[0-9]+)?$/.test(record.project) || containerName!==record.project+'-'+service+'-1' ||
      network!==record.project+'_ours' || volumes.some(v=>![record.project+'_server-storage',record.project+'_owner-locks'].includes(v)) ||
      !Number.isInteger(stopTimeout) || stopTimeout<1 || stopTimeout>120) refuse('invalid service guard plan');
  const inspect = (type,name) => {
    const value=JSON.parse(run([type,'inspect',name]).stdout);
    if (!Array.isArray(value) || value.length!==1) refuse('missing or ambiguous '+type);
    return value[0];
  };
  if(action==='start') {
    for(const [kind,name] of [['network',network],...volumes.map(v=>['volume',v])]) {
      const value=inspect(kind,name);
      if (!owns(record,value)) refuse('foreign '+kind+' '+name);
    }
  }
  const exists=run(['container','exists',containerName],true);
  if(exists.code===1) return;
  if(exists.code!==0) refuse('could not determine container existence');
  const value=inspect('container',containerName);
  if(!owns(record,value,service) || typeof value.Id!=='string' || !/^[a-f0-9]{64}$/.test(value.Id)) refuse('foreign service container');
  if(action==='start') {
    if(value.State?.Running!==false || !['exited','created','configured'].includes(value.State?.Status)) refuse('running or unknown service container state');
    // No --force, no name-based replacement, no volume removal.
    run(['rm',value.Id]);
  } else if(value.State?.Running===true) run(['stop','--time',String(stopTimeout),value.Id]);
}
export function assertQuadletAuthority(plan, selection, restoring) {
  const j = selection.migration;
  const preparingSource = j?.phase === 'prepared' && !j.recovery;
  if (j && !preparingSource && !['committed','activated'].includes(j.phase) && !(j.recovery === 'source' && restoring?.id === j.id)) refuse('migration has suspended boot activation');
  const binding = selection.engineBinding ?? (j?.recovery === 'source' ? j.sourceBinding : undefined);
  if (binding && (binding.engine !== 'podman' || plan.record.engineBinding?.storeId !== binding.storeId ||
    plan.record.engineBinding?.endpoint !== binding.endpoint)) refuse('selected engine store no longer owns this unit');
  if (selection.root !== plan.record.root || selection.project !== plan.record.project ||
      selection.instanceId !== plan.record.instanceId || selection.containerOrchestrator !== 'quadlet' ||
      selection.containerBinding?.graphRoot !== plan.record.containerBinding.graphRoot ||
      selection.containerBinding?.namespaceDigest !== plan.record.containerBinding.namespaceDigest)
    refuse('selected backend no longer owns this unit');
}

function main([action,file]) {
  const st=lstatSync(file);
  if(!st.isFile() || st.uid!==process.getuid() || (st.mode&0o077)!==0) refuse('unsafe service guard file');
  const plan=JSON.parse(readFileSync(file,'utf8')), b=plan.record.containerBinding;
  if(!b || b.uid!==process.getuid() || !plan.podman?.startsWith('/')) refuse('incorrect rootless owner or executable');
  const prefix=['--remote=false','--root',b.graphRoot,'--runroot',b.runRoot,'--storage-driver',b.driver];
  const env={...process.env};
  for(const key of ['CONTAINER_HOST','CONTAINER_CONNECTION','CONTAINERS_STORAGE_CONF','CONTAINERS_CONF','PODMAN_USERNS','STORAGE_DRIVER','STORAGE_OPTS','DOCKER_HOST','DOCKER_CONTEXT'])
    if(env[key]) refuse('unexpected runtime environment override: '+key);
  const run=(args,allowMissing=false)=>{
    const r=spawnSync(plan.podman,[...prefix,...args],{encoding:'utf8',env,timeout:120000,maxBuffer:16*1024*1024});
    if(r.error || (r.status!==0 && !(allowMissing && r.status===1))) refuse('native '+args.slice(0,2).join(' ')+' failed');
    return {code:r.status,stdout:r.stdout};
  };
  const native=spawnSync(plan.podman,['--remote=false','info','--format','json'],{encoding:'utf8',env,timeout:120000});
  if(native.error||native.status!==0) refuse('default native Podman store unavailable');
  const info=JSON.parse(native.stdout);
  const maps=['uidmap','gidmap'].map(k=>info.host?.idMappings?.[k]?.map(r=>[r.container_id,r.host_id,r.size]).sort((a,b)=>a[0]-b[0]));
  if(info.host?.security?.rootless!==true || info.store?.graphRoot!==b.graphRoot || info.store?.runRoot!==b.runRoot || info.store?.graphDriverName!==b.driver ||
      createHash('sha256').update(JSON.stringify(maps)).digest('hex')!==b.namespaceDigest) refuse('rootless storage binding changed');
  if (plan.record.engineBinding) {
    const st=lstatSync(b.graphRoot,{bigint:true});
    const identity=['podman',process.getuid(),b.graphRoot,b.runRoot,b.driver,b.namespaceDigest,[String(st.dev),String(st.ino)]];
    if (!st.isDirectory() || st.uid !== BigInt(process.getuid()) || realpathSync(b.graphRoot) !== b.graphRoot ||
      createHash('sha256').update(JSON.stringify(identity)).digest('hex') !== plan.record.engineBinding.storeId)
      refuse('retained Podman generation changed');
  }
  if(action==='start') {
    let selection;
    try { selection=JSON.parse(readFileSync(join(plan.record.root,'installation.json'),'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!selection && plan.record.engineBinding) refuse('missing durable selection for bound unit');
    if (selection) {
      let restoring;
      if (selection.migration?.recovery === 'source') {
        const path=join(plan.record.root,'.migration-'+selection.migration.id,'source-restoring.json');
        try { restoring=JSON.parse(readFileSync(path,'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      assertQuadletAuthority(plan,selection,restoring);
    }
    const intent=JSON.parse(readFileSync(join(dirname(file),'intent.json'),'utf8'));
    assertStartIntent(intent,plan.service);
  }
  guardAction(plan,action,run);
  if(action==='start') writeFileSync(file+'.started','started\n',{mode:0o600,flag:constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC|constants.O_NOFOLLOW});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch(error) { console.error(error.message); process.exitCode=1; }
}
