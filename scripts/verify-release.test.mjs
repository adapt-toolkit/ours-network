import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, cpSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PACKAGE_NAMES } from './release-manifest.mjs';
import { DEGRADING_CAPABILITIES, REQUIRED_CAPABILITIES } from './release-capabilities.mjs';
const FLEET='@ours.network/fleet', MESSENGER='@ours.network/messenger-server', ALL=[...REQUIRED_CAPABILITIES[FLEET],...DEGRADING_CAPABILITIES[FLEET]];
for (const mode of ['valid','wrong-bytes','nested-drift','registry-failure','missing-capability','missing-optional-profile','degraded','degraded-strict','human-root-fleet','pre-account-path-fleet','human-root-messenger','messenger-without-capabilities']) {
 test(`official artifact gate: ${mode}`,()=>{
  const dir=mkdtempSync(join(tmpdir(),'release-gate-fixture-'));
  try {
   for(const p of ['scripts','releases','packages/installer/assets','bin','home'])mkdirSync(join(dir,p),{recursive:true});
   for(const file of ['release-manifest.mjs','release-capabilities.mjs','verify-release.mjs','prepare-installer.mjs'])cpSync(new URL(file,import.meta.url),join(dir,'scripts',file));
   mkdirSync(join(dir,'packages/installer/assets/scripts/maintenance'),{recursive:true});
   cpSync(new URL('../packages/installer/assets/scripts/maintenance/release-graph.mjs',import.meta.url),join(dir,'packages/installer/assets/scripts/maintenance/release-graph.mjs'));
   // A real npm archive: the gate reads the component's own build-info.json out of the pinned bytes.
   mkdirSync(join(dir,'archive/package/dist'),{recursive:true});
   writeFileSync(join(dir,'archive/package/dist/build-info.json'),JSON.stringify({capabilities:mode==='missing-capability'?ALL.slice(1):mode==='missing-optional-profile'?ALL.filter(token=>token!=='workspace.enroll.optional-profile-v1'):mode.startsWith('degraded')?REQUIRED_CAPABILITIES[FLEET]:mode==='human-root-fleet'?ALL.filter(token=>token!=='principal-identities-v1'):mode==='pre-account-path-fleet'?ALL.filter(token=>token!=='account-base-path-v1'):ALL}));
   // Messenger declares through its own CLI; the gate runs it from the archive. A Human-root build lacks the principal token.
   const messenger={'human-root-messenger':['messenger.gateway-prefix-v1']}[mode]??['messenger.gateway-prefix-v1',...REQUIRED_CAPABILITIES[MESSENGER]];
   writeFileSync(join(dir,'archive/package/dist/cli.js'),mode==='messenger-without-capabilities'?'process.exit(1);\n':`if(process.argv[2]==='capabilities')console.log(JSON.stringify({capabilities:${JSON.stringify(messenger)}}));\n`);
   assert.equal(spawnSync('tar',['-czf',join(dir,'fixture-source.tgz'),'-C',join(dir,'archive'),'package']).status,0);
   const integrity=`sha512-${createHash('sha512').update(readFileSync(join(dir,'fixture-source.tgz'))).digest('base64')}`;
   const manifest={schema:1,channel:'stable',installerVersion:'9.9.9',packages:Object.fromEntries(PACKAGE_NAMES.map(n=>[n,{version:'9.9.9',integrity}]))};
   writeFileSync(join(dir,'releases/stable.json'),JSON.stringify(manifest));
   writeFileSync(join(dir,'packages/installer/package.json'),JSON.stringify({version:'9.9.9'}));
   writeFileSync(join(dir,'bin/npm'),`#!${process.execPath}
const fs=require('node:fs');
if(process.env.RELEASE_GATE_FIXTURE==='registry-failure')process.exit(42);
if(process.argv[2]==='pack'){
 const spec=process.argv[3];const pos=spec.lastIndexOf('@');const name=spec.slice(0,pos),version=spec.slice(pos+1);
 fs.writeFileSync('fixture.tgz',process.env.RELEASE_GATE_FIXTURE==='wrong-bytes'?'wrong bytes':fs.readFileSync(process.env.RELEASE_GATE_ARCHIVE));
 console.log(JSON.stringify([{name,version,filename:'fixture.tgz'}]));
}else if(process.argv[2]==='install'){
 const deps=JSON.parse(fs.readFileSync('package.json')).dependencies;
 const packages=Object.fromEntries(Object.entries(deps).map(([name,version])=>['node_modules/'+name,{version,integrity:${JSON.stringify(integrity)}}]));
 if(process.env.RELEASE_GATE_FIXTURE==='nested-drift')packages['node_modules/@ours.network/fleet/node_modules/@ours.network/sdk']={version:'2.0.1',integrity:${JSON.stringify(integrity)}};
 fs.writeFileSync('package-lock.json',JSON.stringify({packages}));
}else process.exit(91);
`,{mode:0o755});
   const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('OURS_')&&!k.toLowerCase().startsWith('npm_config_')));
   Object.assign(env,{PATH:`${join(dir,'bin')}:${env.PATH}`,HOME:join(dir,'home'),RELEASE_GATE_FIXTURE:mode,RELEASE_GATE_ARCHIVE:join(dir,'fixture-source.tgz')});
   const r=spawnSync(process.execPath,[join(dir,'scripts/verify-release.mjs'),...(mode==='degraded-strict'?['--require-all-capabilities']:[])],{env,encoding:'utf8',timeout:30_000});
   const passes=mode==='valid'||mode==='degraded';
   assert.equal(r.status===0,passes,r.stdout+r.stderr);
   if(mode==='missing-capability')assert.match(r.stderr,/Release graph refused: @ours\.network\/fleet@9\.9\.9 does not declare cowork\.http-management-v1/);
   // Fresh optional-profile workspace setup invokes this Fleet capability; an archive with everything else is still refused.
   if(mode==='missing-optional-profile')assert.match(r.stderr,/Release graph refused: @ours\.network\/fleet@9\.9\.9 does not declare workspace\.enroll\.optional-profile-v1,/);
   // A selection without a step the installer only offers is releasable, and says what it lacks.
   if(mode==='degraded')assert.match(r.stderr,/NOTICE: @ours\.network\/fleet@9\.9\.9 does not declare managed-cli\.setup-v1\. An installer released with this selection skips that step/);
   else assert.doesNotMatch(r.stderr,/NOTICE:/);
   // Archives still on the Human-root model never pass, whichever component carries it.
   if(mode==='human-root-fleet')assert.match(r.stderr,/Release graph refused: @ours\.network\/fleet@9\.9\.9 does not declare principal-identities-v1/);
   if(mode==='pre-account-path-fleet')assert.match(r.stderr,/Release graph refused: @ours\.network\/fleet@9\.9\.9 does not declare account-base-path-v1/);
   if(mode==='human-root-messenger'||mode==='messenger-without-capabilities')assert.match(r.stderr,/Release graph refused: @ours\.network\/messenger-server@9\.9\.9 does not declare principal-identities-v1/);
   if(mode==='degraded-strict')assert.match(r.stderr,/Release graph refused: @ours\.network\/fleet@9\.9\.9 does not declare managed-cli\.setup-v1/);
   assert.equal(existsSync(join(dir,'packages/installer/assets/release-lock.json')),passes);
   if(passes){
    const prepared=spawnSync(process.execPath,[join(dir,'scripts/prepare-installer.mjs')],{env,encoding:'utf8'});
    assert.equal(prepared.status,0,prepared.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir,'packages/installer/assets/release.json'))),manifest);
    const sources=JSON.parse(readFileSync(join(dir,'packages/installer/assets/sources.json')));
    assert.equal(Object.keys(sources.packages).length,10);
    assert.deepEqual(sources.release,manifest);
    assert.deepEqual(sources.packages['@ours.network/sdk'],{type:'npm',version:'9.9.9'});
   }
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
}
