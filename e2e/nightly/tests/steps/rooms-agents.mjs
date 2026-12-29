import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { Given, When, Then, After } from '@cucumber/cucumber';
import { attach, ensureIdentity, identity, isAddress, nodes, recordEvidence, sameAddress, serverSide, until } from './common.mjs';

const execFile = promisify(execFileCallback);
const bin = name => `/opt/ours/node_modules/.bin/${name}`;
async function command(world, name, args, timeout = 120_000) {
  try {
    const { stdout, stderr } = await execFile(bin(name), args, {
      timeout, maxBuffer: 2 * 1024 * 1024,
    });
    const value = JSON.parse(stdout);
    if (name === 'ours-fleet' && args[0] === 'task' && args[1] === 'create') {
      recordEvidence(world, 'Fleet task creation response', {
        taskId: value.task?.task_id, roomId: value.task?.room_id, state: value.task?.state,
        provisioning: value.provisioning?.kind, members: value.provisioning?.members,
      });
    } else if (!args.some(arg => ['participants', 'history', 'show', 'status'].includes(arg))) {
      recordEvidence(world, `${name} ${args.filter(arg => arg !== '--json').slice(0, 3).join(' ')}`, {
        result: value, stderr: stderr.slice(-3000),
      });
    }
    if (name === 'ours-cowork') {
      assert.equal(value.ok, true, `Cowork rejected command`);
      return value.result;
    }
    return value;
  } catch (error) {
    recordEvidence(world, `${name} failed`, {
      args, exitCode: error.code, output: "Omitted: command output may contain invite material",
    });
    throw error;
  }
}
const cowork = (world, ...args) => command(world, 'ours-cowork', ['--json', ...args]);
const fleet = (world, ...args) => command(world, 'ours-fleet', [...args, '--json']);

Given('Cowork is connected to server {word}', async function (server) {
  const side = serverSide(server);
  this.hostSide = side;
  process.env.OURS_COWORK_CONFIG = `/cowork/${side}/config.json`;
  await ensureIdentity(this, side, `RoomHost-${side}`);
  const status = await cowork(this, 'status');
  assert.equal(status.running, true);
});

When('the operator creates Cowork room {string} for goal {string}', async function (name, goal) {
  this.room = await cowork(this, 'room', 'create', '--name', name, '--goal', goal,
    '--briefing', 'Share findings in the room');
  assert.ok(this.room.room_id);
  assert.ok(this.room.identity_cid);
});

When('identity {string} on server {word} joins the room as {string}', async function (name, server, role) {
  const client = await attach(this, nodes[serverSide(server)]);
  const joined = await client.createIdentity(identity(name));
  const invite = await cowork(this, 'room', 'invite', this.room.room_id, '--role', role);
  assert.ok(invite.blob, 'Cowork must issue a real invitation');
  const contact = await client.addContact({ invite: invite.blob });
  // A Cowork seat names its member by full identity address.
  this.participant = { name, role, address: joined.info.address, client, contact };
  recordEvidence(this, 'Remote room admission', { name, role, identityAddress: joined.info.address, roomCid: this.room.identity_cid });
});

Then('the room has an active {string} seat for {string}', async function (role, name) {
  assert.equal(this.participant.name, name);
  await until(`${name} active in room`, async () => {
    const seats = await cowork(this, 'room', 'participants', this.room.room_id);
    const seat = seats.find(item => sameAddress(item.identity, this.participant.address) && item.role === role);
    return seat?.state === 'active' ? seat : undefined;
  }, 90_000);
});

When('{string} sends {string} to the room', async function (name, message) {
  assert.equal(this.participant.name, name);
  const sent = await this.participant.client.sendMessage({
    address: this.participant.contact.address, text: message,
  });
  assert.equal(sent.sent, true);
});

Then('the Cowork archive contains {string}', async function (message) {
  await until(`Cowork archive contains ${message}`, async () => {
    const records = await cowork(this, 'room', 'history', this.room.room_id);
    return records.find(item => JSON.stringify(item).includes(message));
  }, 90_000);
});

When('the operator posts {string} to the room', async function (message) {
  await cowork(this, 'room', 'message', this.room.room_id, '--text', message);
});

Then('{string} receives {string} from the room', async function (name, message) {
  assert.equal(this.participant.name, name);
  await until(`${name} receives room message`, async () => {
    const history = await this.participant.client.listHistory({ limit: 200 });
    const incoming = history.items.filter(item => item.direction === 'in');
    this.lastInbox = incoming.map(item => ({ text: item.text, wire_id: item.wire_id }));
    return incoming.find(item => {
      try { return JSON.parse(item.text).text === message; } catch { return false; }
    }) ?? undefined;
  }, 35_000).catch(error => {
    recordEvidence(this, 'Last remote inbox', this.lastInbox);
    throw error;
  });
});

Given('Fleet uses a deterministic ACP agent and Cowork on server {word} with room template {string}:', async function (server, template, table) {
  const side = serverSide(server);
  this.hostSide = side;
  const members = table.hashes().map(({ slot, role }) => ({ slot, role }));
  assert.match(template, /^[a-z][a-z0-9_-]*$/);
  assert.ok(members.length > 0, 'A room template requires at least one member');
  for (const { slot, role } of members) {
    assert.match(slot, /^[a-z][a-z0-9_-]*$/);
    assert.match(role, /^[A-Za-z][A-Za-z0-9_-]*$/);
  }
  assert.equal(new Set(members.map(member => member.slot)).size, members.length, 'Room member slots must be unique');
  assert.equal(new Set(members.map(member => member.role)).size, members.length, 'Room member roles must be unique');
  this.expectedRoles = members.map(member => member.role);
  this.roomTemplate = template;
  const host = await ensureIdentity(this, side, `RoomHost-${side}`, 'human');
  const owner = await host.currentIdentity();
  assert.equal(owner.principal, 'default', 'Fleet owner is an identity of the default principal');
  const home = `/agent-state/${side}-${randomUUID().slice(0, 6)}`;
  this.fleetHome = home;
  const coworkConfig = `/cowork/${side}/config.json`;
  process.env.OURS_COWORK_CONFIG = coworkConfig;
  process.env.OURS_CONFIG = `${home}/profile.json`;
  process.env.OURS_FLEET_HOME = home;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(`${home}/fleet/agent_templates`, { recursive: true, mode: 0o700 });
  mkdirSync(`${home}/fleet/agents`, { recursive: true, mode: 0o700 });
  mkdirSync(`${home}/workspace`, { recursive: true, mode: 0o700 });
  const privateFile = (path, value) => {
    writeFileSync(path, value, { mode: 0o600 });
    chmodSync(path, 0o600);
  };
  privateFile(`${home}/profile.json`, JSON.stringify({
    serverUrl: nodes[side].serverUrl,
    expectedInstanceId: nodes[side].instanceId,
    credentialPath: nodes[side].credentialPath,
  }));
  privateFile(`${home}/fleet.yaml`, [
    'api_version: ours.network/fleet/v2',
    'rooms:',
    '  owner:',
    // Fleet requires the Owner as a full identity address, not a bare principal CID.
    `    expected_cid: ${owner.address}`,
    '  defaults:',
    '    attach_owner: false',
    'room_templates:',
    `  ${template}:`,
    '    version: 1',
    '    description: Deterministic E2E agents',
    '    members:',
    ...members.map(({ slot, role }) => `      - { slot: ${slot}, role: ${role}, count: 1, agent_template: ${role} }`),
    '',
  ].join('\n'));
  for (const role of new Set(members.map(member => member.role))) {
    privateFile(`${home}/fleet/agent_templates/${role}.yaml`, [
      `role: { inline: { mission: "Act as ${role} in the assigned room" } }`,
      'brain:',
      '  inline:',
      '    harness: codex',
      '    session: acp',
      '    session_options:',
      '      acp:',
      '        command: [node, /opt/ours/tests/mock-acp.mjs]',
      'permissions: { approval: allow, filesystem: unrestricted }',
      // No cwd: Fleet runs a task's agents in the folder of the task and refuses any other one.
      '',
    ].join('\n'));
  }
  const templates = await fleet(this, 'template', 'list');
  assert.ok(templates.templates.some(item => item.name === template));
});

When('Fleet starts a task using the {string} room template', async function (template) {
  assert.equal(template, this.roomTemplate, 'The task must use the configured room template');
  const task = await fleet(this, 'task', 'create', '--title', `E2E-${randomUUID().slice(0, 8)}`,
    '--template', template, '--brief', 'Inspect and report findings');
  this.taskId = task.task?.task_id;
  assert.ok(this.taskId, `Fleet did not create a task`);
  this.roomId = task.task?.room_id;
  recordEvidence(this, 'Fleet task created', { taskId: this.taskId, roomId: this.roomId });
});

Then('every configured Fleet member has an active Cowork room seat', async function () {
  // A task keeps its agents and room in its own layout run; Cowork itself says who has a seat.
  this.members = await until('Fleet room and all configured seats active', async () => {
    const task = await fleet(this, 'task', 'show', this.taskId);
    const { state } = await fleet(this, 'layout', 'status', `task-${this.taskId}`);
    const room = Object.values(state.rooms)[0];
    this.lastState = { task: task.task?.state, room: room?.state, ready: room?.ready };
    if (task.task?.state !== 'active' || room?.state !== 'active') return undefined;
    this.roomId = room.native.room_id;
    const participants = (await cowork(this, 'room', 'participants', this.roomId))
      .filter(item => this.expectedRoles.includes(item.role));
    this.lastState.seats = participants.map(item => ({ role: item.role, state: item.state }));
    const members = Object.entries(room.spec.roles).map(([key, role]) => ({ role, ready: room.ready.includes(key),
      agent: state.participants[key].instance.agent, address: state.participants[key].instance.cid,
      seat: participants.find(item => item.role === role && item.state === 'active') }));
    return members.length === this.expectedRoles.length && members.every(item => item.ready && item.seat) ? members : undefined;
  }, 35_000).catch(error => {
    recordEvidence(this, 'Last Fleet and Cowork state', this.lastState);
    throw error;
  });
  recordEvidence(this, 'Fleet room with admitted agents', this.members);
});

Then('each room seat belongs to a live Fleet agent', async function () {
  const tempRoot = `${this.fleetHome}/.ours-fleet/tmp`;
  const supervisors = readdirSync(tempRoot, { withFileTypes: true }).filter(e => e.isDirectory()).flatMap(e => {
    try { return [JSON.parse(readFileSync(`${tempRoot}/${e.name}/.temp-supervisor.json`, 'utf8'))]; } catch { return []; }
  });
  this.supervisorPids = supervisors.map(s => s.pid);
  this.memberCids = this.members.map(member => member.address);
  assert.equal(supervisors.length, this.expectedRoles.length, 'Expected one real supervisor per configured member');
  for (const supervisor of supervisors) {
    assert.equal(supervisor.phase, 'active');
    assert.ok(Number.isInteger(supervisor.pid));
    process.kill(supervisor.pid, 0);
    const state = readFileSync(`/proc/${supervisor.pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[0];
    assert.ok(state && !['Z', 'X'].includes(state), 'Supervisor process is not live');
  }
  for (const { role, agent, address, seat } of this.members) {
    assert.ok(sameAddress(seat.identity, address), `The ${role} seat does not belong to Fleet agent ${agent}`);
    assert.ok(supervisors.some(item => item.role === agent), `No supervisor runs ${agent}`);
  }
});

async function finishTask(world) {
  await fleet(world, 'task', 'review', world.taskId);
  await fleet(world, 'task', 'finish', world.taskId, '--summary', 'E2E completed');
  world.taskFinished = true;
}
When('the operator reviews and finishes the Fleet task', async function () { await finishTask(this); });
Then('the task is done its room is closed and members are retired', async function () {
  const task = await fleet(this, 'task', 'show', this.taskId);
  assert.equal(task.task.state, 'done');
  await until('finished room closed', async () => {
    const room = (await cowork(this, 'room', 'list')).find(item => item.room_id === this.roomId);
    return room?.state === 'closed' ? room : undefined;
  }, 15000);
  const client = await attach(this, nodes[this.hostSide ?? 'a']);
  await until('finished member identities retired', async () => {
    const identities = await client.listIdentities();
    // A name could be taken again, so only the seat's address shows that this member is retired.
    return this.memberCids.every(address => isAddress(address) && !identities.some(i => sameAddress(i.address, address))) ? true : undefined;
  }, 15000);
  await until('finished supervisors terminated', () => this.supervisorPids.every(pid => {
    try { const state = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[0]; return ['Z','X'].includes(state); }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  }) ? true : undefined, 15000);
  recordEvidence(this, 'Task finish lifecycle', { taskState: task.task.state, roomClosed: true, memberIdentitiesRetired: true, supervisorsTerminated: true });
});

// Every scenario starts a new Fleet, whose first task again names its agents MSN-1-<role>. Retire
// them, so that the next scenario on this server can use the names.
After({ timeout: 60_000 }, async function () {
  if (this.taskId && !this.taskFinished) await finishTask(this);
});

After(function () {
  if (!this.fleetHome) return;
  const records = [];
  function scan(path, depth = 0) {
    if (depth > 6) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = `${path}/${entry.name}`;
      if (entry.isDirectory()) scan(full, depth + 1);
      else if (['.temp-supervisor.json', 'termination.jsonl'].includes(entry.name)) {
        for (const line of entry.name.endsWith('.jsonl') ? readFileSync(full,'utf8').trim().split('\n') : [readFileSync(full,'utf8')]) {
          try {
            const value = JSON.parse(line);
            records.push(Object.fromEntries(['role','phase','pid','kind','reason','exitCode','signal','at'].filter(k => value[k] !== undefined).map(k => [k,value[k]])));
          } catch {}
        }
      }
    }
  }
  scan(this.fleetHome);
  recordEvidence(this, 'Fleet supervisor lifecycle metadata', records);
});
