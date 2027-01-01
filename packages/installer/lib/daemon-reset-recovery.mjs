import { replaceDurableSelection } from './config.mjs';

const consumers = ['messenger','cowork','telegram'];
const text = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\x00-\x1f\x7f]/.test(s);
const publicCid = cid => typeof cid==='string' && /^[a-f0-9]{64}$/i.test(cid);
const binding = row => row && text(row.name) && text(row.cid);
const messengerBinding = row => binding(row) && /^[0-9a-f]{32}$/.test(row.agentId ?? '');
export function readResetRecovery(record) {
  const r = record.daemonResetRecovery;
  if (r === undefined) return null;
  if (r?.version !== 1 || !['prepared','fenced','exchanging','pending'].includes(r.phase) || (r.phase==='fenced' && record.mode!=='packages')
      || !text(r.originalPrincipalCid)
      || (r.confirmedPrincipalCid !== undefined && (!['exchanging','pending'].includes(r.phase) || !publicCid(r.confirmedPrincipalCid)))
      || (r.messengerRebind !== undefined && (!record.services.includes('messenger') ||
        (r.messengerRebind!==null && !messengerBinding(r.messengerRebind))))
      || (r.nativeMessengerBefore !== undefined && (record.mode!=='packages' || !record.services.includes('messenger') ||
        (r.nativeMessengerBefore!==null && !text(r.nativeMessengerBefore))))
      || (r.verified !== undefined && (!Array.isArray(r.verified?.services)
        || (r.verified.suspending!==undefined && (r.verified.suspending!==true || r.verified.services.length || r.verified.principalCid!==undefined))
        || (r.verified.messengerState !== undefined && (!['subscriptions','outbox','unknown'].includes(r.verified.messengerState) || r.verified.services.includes('messenger')))
        || (r.verified.metadataErrors!==undefined && (!r.verified.metadataErrors || typeof r.verified.metadataErrors!=='object' ||
          Array.isArray(r.verified.metadataErrors) || Object.entries(r.verified.metadataErrors).some(([s,why])=>
            !consumers.includes(s) || !record.services.includes(s) || r.verified.services.includes(s) || !['malformed','unreadable'].includes(why))))
        || new Set(r.verified.services).size!==r.verified.services.length
        || r.verified.services.some(service=>!consumers.includes(service) || !record.services.includes(service))
        || (r.verified.services.length && !(text(r.verified.principalCid) &&
            [r.originalPrincipalCid,r.confirmedPrincipalCid].includes(r.verified.principalCid)))))
      || (r.backupLabel !== undefined && !/^pre-reset-[a-zA-Z0-9._-]{1,117}$/.test(r.backupLabel))
      || !r.bindings || Array.isArray(r.bindings) || typeof r.bindings !== 'object'
      || Object.keys(r.bindings).some(s => !consumers.includes(s) || !record.services.includes(s))
      || consumers.filter(s => record.services.includes(s)).some(s => {
        const b = r.bindings[s];
        return b !== null && (s === 'messenger' ? !messengerBinding(b) : !Array.isArray(b) || !b.every(binding));
      })
      || (record.mode === 'packages' && (!r.nativeActivation || record.services.some(s =>
        !['enabled','disabled','absent'].includes(r.nativeActivation[s])))))
    throw new Error('Invalid daemon reset recovery condition; inspect the installation record before recovery');
  return r;
}

export function requireResetComplete(record) {
  const condition = readResetRecovery(record);
  if (!condition) return;
  if (['prepared','fenced'].includes(condition.phase))
    throw new Error('Complete the interrupted server reset daemon or restore the original backup with server restore daemon LABEL before changing the installation.');
  throw new Error('Daemon reset recovery is pending. Restore the original daemon backup or run ours-install server recover --state-dir PATH --confirm.');
}

// A null inventory means custody was unknown, including a stopped consumer.
export function resetEligibility(record) {
  const r = readResetRecovery(record);
  const blocked = {};
  if (r) for (const service of consumers.filter(s => record.services.includes(s))) {
    const prior = r.bindings[service];
    if (r.verified ? r.verified.services.includes(service) : Array.isArray(prior) && prior.length === 0) continue;
    if (r.verified?.metadataErrors?.[service]) {
      blocked[service]='Retained '+service+' metadata is '+r.verified.metadataErrors[service]+'. Restore its backup or repair it using the component owner, then repeat server recover.';
      continue;
    }
    if (service==='messenger' && r.verified?.messengerState) {
      const state={subscriptions:'unscoped push subscriptions',outbox:'a retained notification outbox',unknown:'unverified retained Messenger state'}[r.verified.messengerState];
      blocked.messenger='Messenger has '+state+'. Restore its previous daemon backup and resolve this state through Messenger before changing its principal CID.';
      continue;
    }
    blocked[service] = 'Restore the original daemon backup and verify the '+service+' identity binding. '+({
      messenger:'To select or create the Messenger identity in the current default principal, run server recover with --messenger-identity NAME.',
      cowork:'An established Cowork room requires its original principal CID. Use Cowork’s supported room reconfiguration or restore the original daemon backup.',
      telegram:'A retained Telegram route requires its original route identity. Use the connector’s supported route configuration or restore the original daemon backup.'
    })[service];
  }
  return {allowed:record.services.filter(s => !blocked[s]),blocked};
}

// Maintenance may resume a wider selection than it actually starts. Quadlet
// uses that scope to restore boot links, so both lists must be filtered.
export function resetResume(record, selected, options) {
  if (!record.daemonResetRecovery) return {selected,options};
  const {allowed} = resetEligibility(record);
  const eligible = names => names.filter(s=>allowed.includes(s));
  return {selected:eligible(selected), options:options.resume ? {...options,resume:eligible(options.resume)} : options};
}

export function saveResetRecovery(record, condition) {
  const next = {...record};
  if (condition) next.daemonResetRecovery = condition;
  else delete next.daemonResetRecovery;
  readResetRecovery(next);
  replaceDurableSelection(record.root,next);
  return next;
}

// Identity-bound consumers are bound to (principal CID, identity name). Only a permanent identity counts.
// An agent is found by its ID; its name can change.
const permanent = (rows, agentId, cid) => rows.some(row=>row.id===agentId && row.principalCid===cid && row.temporary===false);

// A changed default principal is accepted only after the operator confirms its displayed public CID.
// Authorization is durable before any consumer is verified against it.
export function recoverPrincipal(record,args,observedCid,out) {
  const condition=readResetRecovery(record);
  // Public principal CIDs are actionable identifiers. Error diagnostics redact
  // opaque strings, so print only the owner API's canonical public CID.
  const reportObserved = () => { if (publicCid(observedCid)) out('Observed default principal CID: '+observedCid); };
  if (args.principalCid !== undefined && args.principalCid !== observedCid) {
    reportObserved();
    throw new Error('Principal confirmation differs from the observed CID. Compare the displayed public CID before retrying.');
  }
  if (args.operation==='restore' && observedCid!==condition.originalPrincipalCid) {
    reportObserved();
    throw new Error('Restored daemon does not contain the original default principal. Restore the matching backup or inspect the daemon using server recover.');
  }
  if (observedCid===condition.originalPrincipalCid || observedCid===condition.confirmedPrincipalCid) return record;
  if (args.principalCid!==observedCid) {
    reportObserved();
    throw new Error('Confirm the displayed default principal with --principal-cid CID or restore the original daemon backup.');
  }
  return saveResetRecovery(record,{...condition,confirmedPrincipalCid:observedCid,verified:{services:[]}});
}

function storedBindingsMatch(service, stored, condition, rows, principalCid) {
  if (!Array.isArray(stored)) return false;
  if (!stored.length) return true;
  if (principalCid!==condition.originalPrincipalCid) return false;
  return stored.every(item=>{
    const prior=condition.bindings[service]?.find(row=>row.name===item.name);
    const cid=service==='cowork'?item.cid:prior?.cid;
    return cid && (!prior || prior.cid===cid) && permanent(rows,item.agentId,cid);
  });
}

// The authenticated list rechecks a previously verified identity without taking
// its lease from a running Messenger.
export async function verifiedBindingsStillMatch(record,observed,inspectInventories) {
  const condition=readResetRecovery(record), {principalCid,services}=condition.verified;
  if (observed.principalCid!==principalCid) return false;
  if (services.includes('messenger')) {
    const rebind=condition.messengerRebind;
    const binding=rebind?.cid===principalCid ? rebind : principalCid===condition.originalPrincipalCid ? condition.bindings.messenger : null;
    if (!binding || record.messengerIdentity!==binding.name || !permanent(observed.rows,binding.agentId,binding.cid)) return false;
  }
  const storedServices=services.filter(service=>service==='cowork' || service==='telegram');
  if (!storedServices.length) return true;
  const inventories=await inspectInventories(storedServices);
  return storedServices.every(service=>storedBindingsMatch(service,inventories[service],condition,observed.rows,principalCid));
}

export async function verifyRecoveryBindings(record,args,owner,principalCid,inspectInventories) {
  const condition=readResetRecovery(record);
  if (await owner.serverDefaultPrincipal(record)!==principalCid) throw new Error('Default principal changed while verifying recovery. Inspect the observed CID and retry.');
  const original=principalCid===condition.originalPrincipalCid;
  const services=[];
  let messengerRebind=condition.messengerRebind;
  const previous=messengerRebind ?? condition.bindings.messenger;
  const former=messengerRebind?.cid===principalCid ? messengerRebind : original ? condition.bindings.messenger : null;
  const name=args.messengerIdentity ?? former?.name;
  let messenger, messengerState;
  if (record.services.includes('messenger') && name) {
    // An explicit selection is the operator's request to use (or create) that identity in the current principal.
    const current=args.messengerIdentity
      ? await owner.serverEnsureMessengerIdentity(record,name,{recover:true})
      : await owner.serverVerifyMessengerIdentity(record,former.agentId,principalCid);
    if (current?.cid===principalCid && (args.messengerIdentity || current.cid===former.cid)) messenger={name,cid:current.cid,agentId:current.agentId};
  }
  const rows=await owner.serverListIdentities(record);
  const changingCid=messenger && (messengerRebind===null || messenger.cid!==previous?.cid);
  const inventories=await inspectInventories(changingCid);
  const metadataErrors=Object.fromEntries(Object.entries(inventories).filter(([,value])=>['malformed','unreadable'].includes(value)));
  if (changingCid && inventories.messenger!=='compatible') {
    if (!metadataErrors.messenger) messengerState=inventories.messenger ?? 'unknown';
  } else if (messenger) {
    services.push('messenger');
    record={...record,messengerIdentity:name,messengerAgentId:messenger.agentId};
    if (args.messengerIdentity) messengerRebind=messenger;
    else if (original && messengerRebind?.cid!==principalCid) messengerRebind=undefined;
  }
  for (const service of ['cowork','telegram'].filter(s=>record.services.includes(s))) {
    if (storedBindingsMatch(service,inventories[service],condition,rows,principalCid)) services.push(service);
  }
  const updated={...condition,phase:'pending',verified:{principalCid,services,...(messengerState?{messengerState}:{}),
    ...(Object.keys(metadataErrors).length?{metadataErrors}:{})}};
  if (messengerRebind!==undefined) updated.messengerRebind=messengerRebind;
  else delete updated.messengerRebind;
  return {record,condition:updated};
}
