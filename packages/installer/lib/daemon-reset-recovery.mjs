import { isDeepStrictEqual } from 'node:util';
import { replaceDurableSelection } from './config.mjs';

const consumers = ['messenger','cowork','telegram'];
const text = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\x00-\x1f\x7f]/.test(s);
const publicCid = cid => typeof cid==='string' && /^[a-f0-9]{64}$/i.test(cid);
const binding = row => row && text(row.name) && text(row.cid);
export function readResetRecovery(record) {
  const r = record.daemonResetRecovery;
  if (r === undefined) return null;
  if (r?.version !== 1 || !['prepared','fenced','exchanging','pending'].includes(r.phase) || (r.phase==='fenced' && record.mode!=='packages')
      || !(r.originalRootCid === null || text(r.originalRootCid))
      || (r.registration !== undefined && (!['exchanging','pending'].includes(r.phase) || !text(r.registration?.name)
        || (r.registration.cid !== undefined && !publicCid(r.registration.cid))))
      || (r.messengerRebind !== undefined && (!record.services.includes('messenger') ||
        (r.messengerRebind!==null && (!binding(r.messengerRebind) || !text(r.messengerRebind.rootCid)))))
      || (r.nativeMessengerBefore !== undefined && (record.mode!=='packages' || !record.services.includes('messenger') ||
        (r.nativeMessengerBefore!==null && !text(r.nativeMessengerBefore))))
      || (r.verified !== undefined && (!Array.isArray(r.verified?.services)
        || (r.verified.suspending!==undefined && (r.verified.suspending!==true || r.verified.services.length || r.verified.rootCid!==undefined))
        || (r.verified.messengerState !== undefined && (!['subscriptions','outbox','unknown'].includes(r.verified.messengerState) || r.verified.services.includes('messenger')))
        || (r.verified.metadataErrors!==undefined && (!r.verified.metadataErrors || typeof r.verified.metadataErrors!=='object' ||
          Array.isArray(r.verified.metadataErrors) || Object.entries(r.verified.metadataErrors).some(([s,why])=>
            !consumers.includes(s) || !record.services.includes(s) || r.verified.services.includes(s) || !['malformed','unreadable'].includes(why))))
        || new Set(r.verified.services).size!==r.verified.services.length
        || r.verified.services.some(service=>!consumers.includes(service) || !record.services.includes(service))
        || (r.verified.services.length && !(text(r.verified.rootCid) &&
            [r.originalRootCid,r.registration?.cid].includes(r.verified.rootCid)))))
      || (r.backupLabel !== undefined && !/^pre-reset-[a-zA-Z0-9._-]{1,117}$/.test(r.backupLabel))
      || !r.bindings || Array.isArray(r.bindings) || typeof r.bindings !== 'object'
      || Object.keys(r.bindings).some(s => !consumers.includes(s) || !record.services.includes(s))
      || consumers.filter(s => record.services.includes(s)).some(s => {
        const b = r.bindings[s];
        return b !== null && (s === 'messenger' ? !binding(b) : !Array.isArray(b) || !b.every(binding));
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

// The original owner may prove a binding again during explicit recovery.
// A null inventory means custody was unknown, including a stopped consumer.
export function resetEligibility(record, ownerFacts) {
  const r = readResetRecovery(record);
  const blocked = {};
  if (r) for (const service of consumers.filter(s => record.services.includes(s))) {
    const prior = r.bindings[service];
    if (r.verified ? r.verified.services.includes(service) : Array.isArray(prior) && prior.length === 0) continue;
    if (!r.verified && prior && r.originalRootCid && ownerFacts?.rootCid === r.originalRootCid &&
        isDeepStrictEqual(prior,ownerFacts.bindings?.[service])) continue;
    if (r.verified?.metadataErrors?.[service]) {
      blocked[service]='Retained '+service+' metadata is '+r.verified.metadataErrors[service]+'. Restore its backup or repair it using the component owner, then repeat server recover.';
      continue;
    }
    if (service==='messenger' && r.verified?.messengerState) {
      const state={subscriptions:'unscoped push subscriptions',outbox:'a retained notification outbox',unknown:'unverified retained Messenger state'}[r.verified.messengerState];
      blocked.messenger='Messenger has '+state+'. Restore its previous daemon identity and resolve this state through Messenger before changing its CID.';
      continue;
    }
    blocked[service] = 'Restore the original daemon backup and verify the '+service+' identity binding. '+({
      messenger:'To select an existing Human or permanent role, run server recover with --messenger-identity NAME.',
      cowork:'An established Cowork room requires its original identity CID. Use Cowork’s supported room reconfiguration or restore the original root.',
      telegram:'A retained Telegram route requires its original route identity. Use the connector’s supported route configuration or restore the original root.'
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

function observedRoot(rows) {
  if (rows.some(row=>!row.kind)) throw new Error('Daemon identity reconciliation is incomplete; retry after the owner has reconciled its identities.');
  return rows.find(row=>row.kind==='root');
}

// Authorization is durable before invoking the owner. Its name alone can
// never authorize an existing or concurrently created root.
export async function recoverRoot(record,args,owner,out,rows) {
  let condition=readResetRecovery(record);
  let root=observedRoot(rows);
  const reportObserved = () => {
    // Public owner CIDs are actionable identifiers. Error diagnostics redact
    // opaque strings, so print only the identity API's canonical public CID.
    if (publicCid(root?.cid)) out('Observed Human root CID: '+root.cid);
  };
  if (args.rootCid !== undefined && args.rootCid !== root?.cid) {
    reportObserved();
    throw new Error(root ? 'Root confirmation differs from the observed CID. Compare the displayed public CID before retrying.' : 'Root confirmation requires an existing Human root.');
  }
  if (args.operation==='restore' && (!root || root.cid!==condition.originalRootCid)) {
    reportObserved();
    throw new Error('Restored daemon does not contain the original root CID. Restore the matching backup or inspect the daemon using server recover.');
  }
  if (root && args.identityName && (args.identityName!==root.name || args.identityName!==condition.registration?.name ||
      root.cid===condition.originalRootCid || condition.registration.cid && root.cid!==condition.registration.cid)) {
    reportObserved();
    throw new Error('Requested registration cannot replace the existing Human root. Omit --identity-name to reconcile its CID, or restore the intended backup.');
  }
  if (!root) {
    if (!args.identityName) throw new Error('No Human root. Restore the original backup or use server recover --identity-name NAME --confirm.');
    if (condition.registration?.cid || condition.registration && condition.registration.name!==args.identityName)
      throw new Error('A different or completed registration is already recorded. Restore its root or explicitly confirm an observed CID.');
    if (rows.length) throw new Error('Daemon identities remain without a Human root. Inspect them before registering a new identity.');
    condition={...condition,registration:{name:args.identityName}};
    record=saveResetRecovery(record,condition);
    const result=await owner.serverEnsureIdentity(record,args.identityName,{recover:true});
    rows=await owner.serverListIdentities(record);
    root=observedRoot(rows);
    if (!root || !result.created || root.name!==args.identityName || result.name!==root.name || result.cid!==root.cid) {
      reportObserved();
      throw new Error('Uncertain root creation. Inspect the daemon and use --root-cid CID to confirm an observed Human root.');
    }
  } else if (root.cid!==condition.originalRootCid && root.cid!==condition.registration?.cid && args.rootCid!==root.cid) {
    reportObserved();
    throw new Error('Confirm the displayed Human root with --root-cid CID or restore the original daemon backup.');
  }
  if (root.cid!==condition.originalRootCid && root.cid!==condition.registration?.cid) {
    record=saveResetRecovery(record,{...condition,registration:{name:root.name,cid:root.cid},verified:{services:[]}});
  }
  return {record,root};
}

function storedBindingsMatch(service, stored, condition, rows, rootCid) {
  if (!Array.isArray(stored)) return false;
  if (!stored.length) return true;
  if (rootCid!==condition.originalRootCid) return false;
  return stored.every(item=>{
    const prior=condition.bindings[service]?.find(row=>row.name===item.name);
    const cid=service==='cowork'?item.cid:prior?.cid;
    return cid && (!prior || prior.cid===cid) && rows.some(row=>row.name===item.identity && row.cid===cid &&
      (row.kind==='root' || row.kind==='role' && row.temp===null));
  });
}

// The authenticated list rechecks a previously proved role without taking
// its lease from a running Messenger. The original proof binds its CID to the root.
export async function verifiedBindingsStillMatch(record,rows,inspectInventories) {
  const condition=readResetRecovery(record), {rootCid,services}=condition.verified;
  if (observedRoot(rows)?.cid!==rootCid) return false;
  if (services.includes('messenger')) {
    const rebind=condition.messengerRebind;
    const binding=rebind?.rootCid===rootCid ? rebind : rootCid===condition.originalRootCid ? condition.bindings.messenger : null;
    if (!binding || record.messengerIdentity!==binding.name || !rows.some(row=>row.name===binding.name && row.cid===binding.cid &&
        (binding.cid===rootCid ? row.kind==='root' : row.kind==='role' && row.temp===null))) return false;
  }
  const storedServices=services.filter(service=>service==='cowork' || service==='telegram');
  if (!storedServices.length) return true;
  const inventories=await inspectInventories(storedServices);
  return storedServices.every(service=>storedBindingsMatch(service,inventories[service],condition,rows,rootCid));
}

export async function verifyRecoveryBindings(record,args,owner,root,inspectInventories) {
  const condition=readResetRecovery(record);
  const rows=await owner.serverListIdentities(record);
  if (observedRoot(rows)?.cid!==root.cid) throw new Error('Human root changed while verifying recovery. Inspect the observed CID and retry.');
  const original=root.cid===condition.originalRootCid;
  const services=[];
  let messengerRebind=condition.messengerRebind;
  const previous=messengerRebind ?? condition.bindings.messenger;
  const former=messengerRebind?.rootCid===root.cid ? messengerRebind : original ? condition.bindings.messenger : null;
  const name=args.messengerIdentity ?? former?.name;
  let messenger, messengerState;
  if (record.services.includes('messenger') && name &&
      (args.messengerIdentity || rows.some(row=>row.name===name && row.cid===former.cid))) {
    const current=await owner.serverVerifyMessengerIdentity(record,name,root.cid);
    if (current && (args.messengerIdentity || current.cid===former.cid)) messenger=current;
  }
  const changingCid=messenger && (messengerRebind===null || messenger.cid!==previous?.cid);
  const inventories=await inspectInventories(changingCid);
  const metadataErrors=Object.fromEntries(Object.entries(inventories).filter(([,value])=>['malformed','unreadable'].includes(value)));
  if (changingCid && inventories.messenger!=='compatible') {
    if (!metadataErrors.messenger) messengerState=inventories.messenger ?? 'unknown';
  } else if (messenger) {
    services.push('messenger');
    record={...record,messengerIdentity:name};
    if (args.messengerIdentity) messengerRebind={...messenger,rootCid:root.cid};
    else if (original && messengerRebind?.rootCid!==root.cid) messengerRebind=undefined;
  }
  for (const service of ['cowork','telegram'].filter(s=>record.services.includes(s))) {
    if (storedBindingsMatch(service,inventories[service],condition,rows,root.cid)) services.push(service);
  }
  const updated={...condition,phase:'pending',verified:{rootCid:root.cid,services,...(messengerState?{messengerState}:{}),
    ...(Object.keys(metadataErrors).length?{metadataErrors}:{})}};
  if (messengerRebind!==undefined) updated.messengerRebind=messengerRebind;
  else delete updated.messengerRebind;
  return {record,condition:updated};
}
