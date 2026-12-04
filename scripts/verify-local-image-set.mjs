#!/usr/bin/env node
/** Local, no-push comparison of identical package payloads on full/slim bases. */
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
const out=process.argv[2];if(!out)throw Error('Usage: verify-local-image-set.mjs report.json [--security-updates]');
const securityUpdates=process.argv.includes('--security-updates');
const run=args=>execFileSync('docker',args,{encoding:'utf8'});
const inspect=tag=>JSON.parse(run(['image','inspect',tag]))[0];
const probe=String.raw`
(async()=>{
const fs=require('fs'),crypto=require('crypto'),cp=require('child_process');
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const metadata=Object.fromEntries(['package.json','package-lock.json','dependency-tree.json','build-context.json','sources.json'].map(n=>[n,hash('/opt/ours/'+n)]));
const sqlite=require('better-sqlite3');const db=new sqlite(':memory:');
if(db.prepare('select 42 as value').get().value!==42)throw Error('Native SQLite failed');db.close();
const libs=await import('@adapt-toolkit/sdk-native');
const tools=Object.fromEntries(['flock','git','gcc','g++','make','python3','trivy'].map(n=>[n,cp.spawnSync('/bin/sh',['-c','command -v '+n]).status===0]));
const lock=JSON.parse(fs.readFileSync('/opt/ours/package-lock.json'));
const packages=Object.fromEntries(Object.entries(lock.packages).filter(([p])=>p).map(([p,v])=>[p,{version:v.version,integrity:v.integrity}]));
console.log(JSON.stringify({metadata,packages,sqlite:true,adaptNative:!!libs,tools,node:process.version,uid:process.getuid()}));
})().catch(e=>{console.error(e);process.exit(1)});
`;
const reports=[];
for(const role of ['server','daemon'])for(const target of ['runtime','maintenance']){
 const baseline=inspect(`${securityUpdates?'ours-main-baseline':'ours-size-baseline'}-${role}:${target}`),candidate=inspect(`ours-ci-${role}:${target}`);
 const check=image=>JSON.parse(run(['run','--rm','--platform','linux/amd64','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--user','12345:12345','--entrypoint','node',image.Id,'-e',probe]));
 const before=check(baseline),after=check(candidate);
 const packageChanges=[...new Set([...Object.keys(before.packages),...Object.keys(after.packages)])].filter(p=>JSON.stringify(before.packages[p])!==JSON.stringify(after.packages[p])).map(path=>({path,before:before.packages[path]??null,after:after.packages[path]??null}));
 if(securityUpdates){
  if(before.metadata['sources.json']!==after.metadata['sources.json'])throw Error('Official source selection differs');
  if(packageChanges.some(c=>!c.path.endsWith('node_modules/ws')||c.before?.version!=='8.22.0'||(c.after!==null&&c.after.version!=='8.23.1')))throw Error('Unexpected dependency change: '+JSON.stringify(packageChanges));
 }else if(JSON.stringify(before.metadata)!==JSON.stringify(after.metadata))throw Error(`${role}/${target}: package payload differs; size comparison is not like-for-like`);
 if(!after.tools.flock||['git','gcc','g++','make','python3','trivy'].some(n=>after.tools[n]))throw Error('Unexpected runtime toolset');
 if(candidate.Size>=baseline.Size)throw Error('Image did not shrink');
 reports.push({role,target,baseline:{id:baseline.Id,bytes:baseline.Size},candidate:{id:candidate.Id,bytes:candidate.Size},savedBytes:baseline.Size-candidate.Size,reductionPercent:100*(baseline.Size-candidate.Size)/baseline.Size,packageChanges,baselineChecks:before,checks:after});
}
writeFileSync(out,JSON.stringify({platform:'linux/amd64',comparison:securityUpdates?'fresh main versus security-remediated payload; only ws dependency changes permitted':'identical package payloads',sizeMetric:'docker inspect Size (unpacked bytes, not transfer size)',reports},null,2)+'\n');
console.log(reports.map(r=>`${r.role}/${r.target}: ${r.baseline.bytes} -> ${r.candidate.bytes} (-${r.reductionPercent.toFixed(1)}%)`).join('\n'));
