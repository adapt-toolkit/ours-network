#!/usr/bin/env node
/** Scan local candidates and promote the same OCI archives, preserving attestations. */
import {createHash} from 'node:crypto';
import {createReadStream,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {candidateManifest} from './oci-candidate.mjs';
import {skopeoDaemonArgs} from './docker-daemon.mjs';
import {securityEnvironment} from './security-revision.mjs';
import {readPlan} from './release-images.mjs';
import {IMAGE_ROLES,IMAGE_TARGETS,IMAGE_REPOSITORIES} from '../packages/installer/lib/image-acquisition.mjs';
const [command,planPath,ociPath,evidencePath,metadataPath]=process.argv.slice(2);
if(!['scan','publish','restore','load','inspect'].includes(command)||!planPath||!ociPath||!evidencePath)throw Error('Usage: image-security-release.mjs scan|publish|restore|load|inspect plan oci-dir evidence-dir [metadata-out]');
const plan=readPlan(planPath), oci=resolve(ociPath), evidence=resolve(evidencePath);
const securityEnv=['scan','publish'].includes(command)
 ? securityEnvironment(plan.commit,execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim())
 : process.env;
if(['scan','publish'].includes(command)){
 const eventRevision=/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA??'')?process.env.GITHUB_SHA:'<unset or invalid>';
 console.log(`Security plan and checkout revision verified: ${plan.commit}; inherited event revision: ${eventRevision}`);
}
const run=(bin,args)=>execFileSync(bin,args,{stdio:'inherit',env:securityEnv});
const output=(bin,args)=>execFileSync(bin,args,{encoding:'utf8'});
const hash=async path=>{const h=createHash('sha256');for await(const chunk of createReadStream(path))h.update(chunk);return h.digest('hex');};
const ids=IMAGE_ROLES.flatMap(role=>IMAGE_TARGETS.map(target=>({role,target,name:`${target}-${role}`,image:`ours-ci-${role}:${target}`})));
async function inspectArchive(row){
 const path=join(oci,row.name+'.tar'),before=await hash(path);
 // The OCI exporter and Docker exporter must describe the same tested config.
 const raw=output('skopeo',['--override-os','linux','--override-arch','amd64','inspect','--config',`oci-archive:${path}`]);
 // skopeo --config may append formatting; inspect --raw the platform manifest instead.
 const inspected=JSON.parse(output('docker',['image','inspect',row.image]))[0];
 const candidate={id:inspected.Id,diff_ids:inspected.RootFS.Layers};
 const imageConfig=JSON.parse(raw);
 if(JSON.stringify(imageConfig.rootfs.diff_ids)!==JSON.stringify(candidate.diff_ids)||imageConfig.config.Labels['org.opencontainers.image.revision']!==plan.commit||imageConfig.config.Labels['network.ours.role']!==row.role||imageConfig.config.Labels['org.opencontainers.image.version']!==plan.installerVersion)throw Error('OCI candidate differs from scanned runtime');
 const manifestBytes=execFileSync('skopeo',['inspect','--raw',`oci-archive:${path}`]);
 const digest='sha256:'+createHash('sha256').update(manifestBytes).digest('hex');
 const manifest=JSON.parse(manifestBytes);
 // Archives with attestations are indexes. Resolve the real platform child.
 const selected=candidateManifest(manifest,plan.platform);
 let configDigest=selected.config;
 if(selected.child){
  const blob=output('tar',['-xOf',path,'blobs/sha256/'+selected.child.slice(7)]);
  configDigest=JSON.parse(blob).config.digest;
 }
 if(configDigest!==candidate.id||await hash(path)!==before)throw Error('OCI config/archive identity changed during scan');
 return {sha256:before,digest,config:candidate.id,commit:plan.commit};
}
async function verifyArchive(row){
 const receipt=JSON.parse(readFileSync(join(evidence,row.name,'oci.json')));
 const actual=await inspectArchive(row);
 if(Object.keys(actual).some(key=>actual[key]!==receipt[key]))throw Error('Unscanned or changed OCI archive');
 return receipt;
}
mkdirSync(evidence,{recursive:true});
if(command==='inspect'){
 const result={};
 for(const row of ids)result[row.name]=await inspectArchive(row);
 console.log(JSON.stringify(result,null,2));
}else if(command==='load'){
 for(const row of ids)run('skopeo',['copy',...skopeoDaemonArgs('dest'),'--override-os','linux','--override-arch','amd64',`oci-archive:${join(oci,row.name+'.tar')}`,`docker-daemon:${row.image}`]);
}else if(command==='restore'){
 const indexes=JSON.parse(readFileSync(metadataPath));
 mkdirSync(oci,{recursive:true});
 for(const row of ids){
  const digest=indexes[row.role]?.[row.target];
  if(!/^sha256:[a-f0-9]{64}$/.test(digest??''))throw Error('Invalid reused digest');
  const archive=`oci-archive:${join(oci,row.name+'.tar')}`;
  run('skopeo',['copy','--all','--preserve-digests',`docker://${IMAGE_REPOSITORIES[row.target]}@${digest}`,archive]);
  run('skopeo',['copy',...skopeoDaemonArgs('dest'),'--override-os','linux','--override-arch','amd64',archive,`docker-daemon:${row.image}`]);
 }
}else if(command==='scan'){
 let failed=false;
 for(const row of ids){
  try{
   const receipt=await inspectArchive(row);
   console.log(`Verified OCI archive/config/platform binding: ${row.name}`);
   run('python3',['tools/image_security/gate.py','scan','--producer',row.name,'--image',row.image,'--platform',plan.platform,'--out',join(evidence,row.name)]);
   writeFileSync(join(evidence,row.name,'oci.json'),JSON.stringify(receipt)+'\n');
  }catch(error){failed=true;console.error(`${row.name}: ${error.message}`);}
 }
 if(failed)process.exitCode=1;
}else{
 if(!metadataPath)throw Error('Metadata output required');
 // Verify every candidate before the first publication. No network mutation in scan mode.
 for(const row of ids){
  await verifyArchive(row);
  run('python3',['tools/image_security/gate.py','verify','--revision',plan.commit,'--image',row.image,'--platform',plan.platform,'--out',join(evidence,row.name)]);
 }
 const metadata={};
 for(const row of ids){
  const receipt=await verifyArchive(row);
  const ref=`${IMAGE_REPOSITORIES[row.target]}:candidate-${plan.commit}-${plan.installerVersion}-${row.role}`;
  run('python3',['tools/image_security/gate.py','verify','--revision',plan.commit,'--image',row.image,'--platform',plan.platform,'--out',join(evidence,row.name)]);
  const digestfile=join(evidence,row.name,'published-digest');
  run('skopeo',['copy','--all','--preserve-digests','--digestfile',digestfile,`oci-archive:${join(oci,row.name+'.tar')}`,`docker://${ref}`]);
  const digest=readFileSync(digestfile,'utf8').trim();
  if(digest!==receipt.digest)throw Error('Published index differs from scanned archive');
  metadata[row.name]={'containerimage.digest':digest};
 }
 writeFileSync(metadataPath,JSON.stringify(metadata,null,2)+'\n');
}
