import test from 'node:test';
import assert from 'node:assert/strict';
import {assertQuadletAuthority} from '../assets/scripts/quadlet/guard.mjs';
import {journalInstallation, planRemoval, validateJournal} from '../lib/removal-plan.mjs';

test('a stale generated Quadlet cannot boot during a fence, after switching to Compose, or before target fencing on rollback',()=>{
  const record={root:'/home/user/ours',project:'ours-workspace',instanceId:'11111111-1111-4111-8111-111111111111',
    containerBinding:{graphRoot:'/home/user/podman',namespaceDigest:'0'.repeat(64)}};
  const plan={record}, selected={...record,containerOrchestrator:'quadlet'};
  const j={id:'11111111-2222-4333-8444-555555555555',phase:'source-fenced'};
  assert.throws(()=>assertQuadletAuthority(plan,{...selected,migration:j}),/suspended/);
  const rollback={...selected,migration:{...j,recovery:'source'}};
  assert.throws(()=>assertQuadletAuthority(plan,rollback,{id:'different'}),/suspended/);
  assert.doesNotThrow(()=>assertQuadletAuthority(plan,rollback,{id:j.id}));
  assert.throws(()=>assertQuadletAuthority(plan,{...selected,containerOrchestrator:'compose'}),/no longer owns/);
  assert.doesNotThrow(()=>assertQuadletAuthority(plan,{...selected,migration:{...j,phase:'committed'}}));
});

test('scoped removal retains a former volume catalog through preview and retry and refuses an overlapping active claim',()=>{
  const home='/home/user', engineBinding={engine:'docker',endpoint:'/run/docker.sock',storeId:'d'.repeat(64)};
  const root=home+'/ours', instanceId='11111111-1111-4111-8111-111111111111', project='ours-workspace';
  const former={binding:engineBinding,instanceId,project,network:project+'_ours',volumes:{storage:project+'_server-storage',locks:project+'_owner-locks'}};
  const active={root,instanceId,mode:'docker',project:'ours-workspace-2',projectNaming:1,engineBinding,protectedGenerations:[former]};
  const item=journalInstallation(active);
  const journal={schema:1,startedAt:'2026-01-01',installations:[item],clientInstanceIds:[],generations:[],fleet:false,legacy:false,installer:false};
  validateJournal(journal,{home});
  assert.deepEqual(item.protectedGenerations,[former]);
  const found={installations:[item],otherInstallations:[]};
  const {steps,kept}=planRemoval(found,{home});
  assert.ok(kept.some(k=>k.label.includes(former.volumes.storage)&&k.label.includes(engineBinding.storeId)));
  assert.ok(steps.filter(s=>['volumes','networks'].includes(s.type)).every(s=>s.project===active.project && s.protectedNames.includes(former.volumes.storage)));
  assert.throws(()=>planRemoval({...found,installations:[{...item,project}]},{home}),/overlaps a protected/);
});

test('removal protects legacy Podman names when compatibility IDs differ',()=>{
 const home='/home/user',root=home+'/ours',instanceId='11111111-1111-4111-8111-111111111111';
 const binding={engine:'podman',endpoint:'/run/user/1000/podman/podman.sock',storeId:'7'.repeat(64)};
 const project='ours-workspace';
 const former={binding,instanceId,project,network:project+'_ours',volumes:{storage:project+'_server-storage',locks:project+'_owner-locks'}};
 const item={root,instanceId,mode:'docker',containerEngine:'podman',project:'ours-workspace-2',projectNaming:1,engineBinding:{...binding,storeId:'0'.repeat(64)},protectedGenerations:[former]};
 const found={installations:[item],otherInstallations:[]};
 const {steps}=planRemoval(found,{home});
 assert.ok(steps.filter(s=>['volumes','networks'].includes(s.type)).every(s=>s.protectedNames.includes(former.volumes.storage)));
 assert.throws(()=>planRemoval({...found,installations:[{...item,project}]},{home}),/protected/);
});
