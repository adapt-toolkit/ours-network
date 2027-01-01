import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRelease, PACKAGE_NAMES } from './release-manifest.mjs';
function manifest(channel='stable') {
 const version=channel==='stable'?'9.9.9':'9.9.9-nightly.1';
 return {schema:1,channel,installerVersion:version,packages:Object.fromEntries(PACKAGE_NAMES.map(name=>[name,{version,integrity:`sha512-${Buffer.alloc(64).toString('base64')}`}]))};
}
test('exact stable and nightly sets accepted',()=>{for(const channel of ['stable','nightly']){const m=manifest(channel);assert.equal(validateRelease(m,m.installerVersion),m);}});
test('pending/missing sets cannot ship',()=>{const m=manifest();m.packages={};assert.throws(()=>validateRelease(m,m.installerVersion));});
test('ranges, tags and mixed channels refused',()=>{for(const version of ['^9.9.9','latest','9.9.9-nightly.1']){const m=manifest();m.packages[PACKAGE_NAMES[0]].version=version;assert.throws(()=>validateRelease(m,m.installerVersion));}});
test('wrong installer version or digest refused',()=>{const m=manifest();assert.throws(()=>validateRelease(m,'9.9.8'));m.packages[PACKAGE_NAMES[0]].integrity='sha512-bad';assert.throws(()=>validateRelease(m,m.installerVersion));});
test('nightly rejects stable package and unknown packages',()=>{const m=manifest('nightly');m.packages[PACKAGE_NAMES[0]].version='9.9.9';assert.throws(()=>validateRelease(m,m.installerVersion));const n=manifest();n.packages['@ours.network/unknown']=n.packages[PACKAGE_NAMES[0]];assert.throws(()=>validateRelease(n,n.installerVersion));});

test('nightly accepts the published Cowork date/commit format but refuses other channels and selectors',()=>{
 const m=manifest('nightly');
 m.packages['@ours.network/cowork'].version='1.3.2-nightly.20260918.4d9242e';
 assert.equal(validateRelease(m,m.installerVersion),m);
 for(const version of ['nightly','^1.3.2-nightly.20260918.4d9242e','1.3.2-rc.1','1.3.2-nightly.20260918.not-a-sha']){
  m.packages['@ours.network/cowork'].version=version;
  assert.throws(()=>validateRelease(m,m.installerVersion));
 }
});

test('optional host CLI artifacts require a complete exact pair and valid digest', () => {
 const m=manifest('nightly');
 m.hostCli=Object.fromEntries(['sdk','cli'].map(n=>['@ours.network/'+n,{version:'9.9.9-nightly.2',integrity:`sha512-${Buffer.alloc(64).toString('base64')}`} ]));
 assert.equal(validateRelease(m,m.installerVersion),m);
 for(const bad of [null,{}, {...m.hostCli, extra:{}}, {'@ours.network/sdk':m.hostCli['@ours.network/sdk'] }]) {
  assert.throws(()=>validateRelease({...m,hostCli:bad},m.installerVersion));
 }
 m.hostCli['@ours.network/sdk'].integrity='bad';
 assert.throws(()=>validateRelease(m,m.installerVersion));
});

test('Fleet plugins ship together at the selected Fleet version', () => {
 const m = manifest('nightly');
 const fleet = m.packages['@ours.network/fleet'];
 m.packages['@ours.network/fleet-codex'] = fleet;
 assert.throws(() => validateRelease(m, m.installerVersion), /Fleet plugins/);
 m.packages['@ours.network/fleet-claude-code'] = fleet;
 assert.equal(validateRelease(m, m.installerVersion), m);
 m.packages['@ours.network/fleet-codex'] = { ...fleet, version: '9.9.9-nightly.2' };
 assert.throws(() => validateRelease(m, m.installerVersion), /Fleet plugins/);
});
