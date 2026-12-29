/**
 * After a real installation: a room created by the installed Fleet admits the
 * person's own Messenger identity (its full `<agent ID>@<principal CID>` address) as its
 * Owner, and refuses another identity of the same principal. Uses the
 * running published Messenger, Cowork and daemon through the installed gateway;
 * no account App, tunnel or agent is involved. Prints identities and room
 * state only: never the invitation or the credential.
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const CID = /^[0-9A-Fa-f]{64}$/;
const ADDRESS = /^([0-9a-f]{32})@([0-9A-Fa-f]{64})$/;
/** Identity addresses and principal CIDs: only the CID may be written in either case. */
const canonical = value => { const m = ADDRESS.exec(String(value ?? '')); return m ? `${m[1]}@${m[2].toLowerCase()}` : CID.test(String(value ?? '')) ? String(value).toLowerCase() : String(value ?? ''); };
const same = (a, b) => canonical(a) === canonical(b);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function verifyOwnerAdmission({ env, prefix, root, expectedAddress }) {
  const profile = JSON.parse(fs.readFileSync(join(homedir(), '.ours-client', 'profile.json'), 'utf8'));
  const token = fs.readFileSync(profile.credentialPath, 'utf8').trim();
  const origin = new URL(profile.serverUrl).origin;
  const messenger = async (path, body) => {
    const response = await fetch(`${profile.serverUrl.replace(/\/$/, '')}/messenger/api/${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { 'X-Ours-Api-Token': token, ...(body ? { 'Content-Type': 'application/json', Origin: origin, 'X-Ours-Messenger-CSRF': '1' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.ok(response.ok, `Messenger ${path} answered HTTP ${response.status}`);
    return response.json();
  };

  // The identity Fleet records as Owner: Messenger's own full address in the default principal.
  const identity = await messenger('identity');
  assert.match(String(identity.principalCid), CID);
  assert.match(String(identity.address), ADDRESS);
  assert.equal(identity.address, `${identity.agentId}@${identity.principalCid}`, 'Messenger reports its full identity address');
  assert.ok(same(identity.address, expectedAddress), 'Messenger runs as the identity the installation selected');
  const owner = canonical(identity.address);
  // Another identity of the same principal: same CID, a valid but different agent ID. It must not be admitted as this Owner.
  const sibling = canonical(`${identity.agentId.replace(/^./, first => first === '0' ? '1' : '0')}@${identity.principalCid}`);
  assert.match(sibling, ADDRESS); assert.ok(!same(sibling, owner), 'the other identity differs only in its agent ID');
  const invitation = (await messenger('invites', { mode: 'public' })).blob;
  assert.ok(typeof invitation === 'string' && invitation.length > 0, 'Messenger issues a public invitation for its identity');

  /** The configuration tunnel setup generates, with the Owner written as `owner`. */
  const fleetHome = (name, owner) => {
    const home = join(root, name), workspace = join(home, '.ours-fleet', 'workspace'), invite = join(workspace, 'owner.invite');
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 }); fs.mkdirSync(join(home, 'fleet', 'agents'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(invite, invitation + '\n', { mode: 0o600 });
    fs.writeFileSync(join(home, 'fleet.yaml'), `api_version: ours.network/fleet/v2\n\nrooms:\n  owner:\n    provider: messenger-server\n    expected_cid: ${owner}\n    public_invite_file: ${invite}\n    role: Owner\n  defaults:\n    attach_owner: true\n    close_when_task_done: true\n`, { mode: 0o600 });
    return home;
  };
  /** Runs the installed Fleet. Its raw output can carry invitation data, so only `brief` is ever printed. */
  const fleet = (home, args) => {
    const result = spawnSync(join(prefix, 'bin', 'ours-fleet'), args, { env: { ...env, OURS_FLEET_HOME: home }, encoding: 'utf8', timeout: 180000 });
    let json; try { json = JSON.parse(result.stdout); } catch { /* reported by the caller */ }
    const said = (result.stdout + result.stderr).split(invitation).join('<invitation>').replace(/[A-Za-z0-9+/_=-]{24,}/g, '<long value>').replace(/\s+/g, ' ').trim().slice(0, 300);
    return { status: result.status, signal: result.signal, json, brief: `exit ${result.status}${result.signal ? ' ' + result.signal : ''}: ${said}` };
  };
  /** What the evidence shows of a room and of a seat: identifiers, roles and states only. */
  const roomFacts = room => ({ room_id: room?.room_id, state: room?.state, provisioning_detail: room?.provisioning_detail ?? room?.orchestration?.provisioning_detail, room_identity_cid: room?.room_identity_cid ?? room?.orchestration?.room_identity_cid, owner_seat_cid: room?.owner_seat_cid ?? room?.orchestration?.owner_seat_cid });
  const seatFacts = member => ({ identity_cid: member.identity_cid, role: member.role, seat_state: member.seat_state });
  const members = (home, id) => { const listed = fleet(home, ['room', 'members', id, '--json']); assert.equal(listed.status, 0, `room members failed (${listed.brief})`); return listed.json; };
  const listed = (home, name) => { const all = fleet(home, ['room', 'list', '--state', 'all', '--json']); assert.equal(all.status, 0, `room list failed (${all.brief})`); return all.json.rooms.filter(room => room.room_name === name); };

  // The principal CID written in mixed case, as a person editing the file might: the same identity must still be admitted.
  const cid = owner.slice(owner.lastIndexOf('@') + 1);
  const mixed = `${identity.agentId}@${[...cid].map((char, index) => index % 2 ? char : char.toUpperCase()).join('')}`;
  assert.ok(mixed !== owner, 'the expected identity is written with a mixed-case principal CID');
  const home = fleetHome('fleet-owner', mixed), name = `owner-gate-${randomBytes(4).toString('hex')}`;
  const created = fleet(home, ['room', 'create', '--name', name, '--goal', 'Owner admission check', '--json']);
  assert.equal(created.status, 0, `the installed Fleet creates a room (${created.brief})`);
  const room = created.json.room, roomId = room.room_id;
  console.log('Room created with the Messenger identity as expected Owner:', JSON.stringify(roomFacts(room)));
  assert.equal(typeof roomId, 'string');
  assert.ok(same(room.owner_seat_cid, owner), 'the Owner seat is the Messenger identity address');
  assert.ok(room.room_identity_cid, 'the room has its own identity');
  const seated = member => same(member.identity_cid, owner) && member.seat_state === 'active';
  let seats;
  for (let attempt = 0; attempt < 90; attempt++) {
    seats = members(home, roomId);
    if (seats.members.some(seated)) break;
    await wait(1000);
  }
  console.log('Room members:', JSON.stringify(seats.members.map(seatFacts)));
  const owners = seats.members.filter(member => member.role === 'Owner' && member.seat_state === 'active');
  assert.equal(owners.length, 1, 'exactly one active Owner');
  assert.ok(same(owners[0].identity_cid, owner), 'the active Owner is the Messenger identity');
  assert.ok(!seats.members.some(member => same(member.identity_cid, sibling)), 'no other identity of the principal holds a seat');
  assert.ok(same(seats.owner_seat_cid, owner));
  const [stored, ...duplicates] = listed(home, name);
  console.log('Room as listed:', JSON.stringify(roomFacts(stored)));
  assert.equal(duplicates.length, 0); assert.equal(stored?.room_id, roomId);
  assert.equal(stored.state, 'active', 'the room is active once its Owner is seated');

  // The person's Messenger can reach the room's identity. Identities of one principal talk directly,
  // without contacts. So a room hosted on Messenger's own principal must be one of that principal's
  // identities. A room on another principal must be one of Messenger's contacts, by its full address.
  const roomAddress = ADDRESS.exec(String(room.room_identity_cid));
  assert.ok(roomAddress, `the room identity is a full identity address (${room.room_identity_cid})`);
  if (same(roomAddress[2], identity.principalCid)) {
    let sibling;
    for (let attempt = 0; attempt < 60 && !sibling; attempt++) {
      const listed = await messenger('identities');
      const rows = Array.isArray(listed) ? listed : listed.identities ?? [];
      sibling = rows.find(row => same(row.address, room.room_identity_cid));
      if (!sibling) await wait(1000);
    }
    assert.ok(sibling, 'the room identity is an identity of the Messenger principal');
    console.log('Room identity on the Messenger principal:', JSON.stringify({ name: sibling.name, type: sibling.type, principal: sibling.principal }));
  } else {
    let contact;
    for (let attempt = 0; attempt < 60 && !contact; attempt++) {
      contact = (await messenger('contacts')).contacts.find(entry => same(entry.address, room.room_identity_cid));
      if (!contact) await wait(1000);
    }
    assert.ok(contact, 'the room appears among the Messenger contacts of the admitted identity');
    assert.equal(contact.agentId, roomAddress[1], 'the contact is the room identity by its agent ID');
  }

  // The check is real: with another identity of the same principal written as Owner (a valid agent ID that
  // does not exist), the room gets no Owner and never becomes active, and Messenger is not seated in its place.
  const other = fleetHome('fleet-sibling-owner', sibling), otherName = `owner-gate-sibling-${randomBytes(4).toString('hex')}`;
  const refused = fleet(other, ['room', 'create', '--name', otherName, '--goal', 'Owner admission check', '--json']);
  assert.equal(refused.signal, null, `the refused creation ran to its end (${refused.brief})`);
  assert.notEqual(refused.status, 0, 'a room expecting another identity is not created through the Messenger invitation');
  const [kept, ...others] = listed(other, otherName);
  console.log('Room kept after expecting another identity as Owner:', JSON.stringify(roomFacts(kept)));
  assert.equal(others.length, 0); assert.ok(kept, 'Fleet keeps the room it could not give an Owner');
  // A cross-Principal Owner is admitted through Messenger's invitation, and Cowork refuses an inviter other than the
  // expected one (owner_cid_mismatch). A same-Principal Owner is admitted locally by its exact address, with no
  // invitation, so an Owner that does not exist is simply never admitted. Fleet does not report that as a mismatch.
  if (!same(roomAddress[2], identity.principalCid))
    assert.equal(roomFacts(kept).provisioning_detail, 'owner_cid_mismatch', 'the refusal is the Owner identity mismatch');
  assert.notEqual(kept.state, 'active');
  const refusedSeats = members(other, kept.room_id).members;
  console.log('Its members:', JSON.stringify(refusedSeats.map(seatFacts)));
  assert.ok(!refusedSeats.some(member => member.seat_state === 'active' && member.role === 'Owner'), 'that room has no active Owner');
  assert.ok(!refusedSeats.some(member => same(member.identity_cid, sibling)), 'the other identity is not seated there either');
  assert.ok(!refusedSeats.some(member => same(member.identity_cid, owner)), 'Messenger is not seated in a room that expects another Owner');
  return { owner, room: roomId };
}
