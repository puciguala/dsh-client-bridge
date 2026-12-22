import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { apply, inject } from '../index.js';
import { initialState, MAPPING_TTL_MS } from '../model.js';

const temp = mkdtempSync(join(tmpdir(), 'dsh-bridge-test-'));
const storagePath = join(temp, 'state.json');
let tick = Date.UTC(2026, 11, 21);
mock.method(Date, 'now', () => tick);
mock.method(performance, 'now', () => tick);
const legacy = initialState();
const startedAt = new Date(tick - MAPPING_TTL_MS).toISOString();
legacy.clients.existing = { clientId: 'existing', clientName: 'Old', lastSeen: startedAt, presence: { foreground: true } };
legacy.rounds.old = { sessionId: 'old', roundId: 'old-round', startedAt, ownerClientId: 'existing' };
legacy.settledWaiting.old = { round: legacy.rounds.old, deadline: tick + 1000 };
legacy.pendingClaims.old = { createdAt: tick - MAPPING_TTL_MS };
legacy.interactions.old = { roundId: 'old-round', createdAt: tick - MAPPING_TTL_MS };
legacy.pendingEvents.existing = { old: { createdAt: tick - MAPPING_TTL_MS } };
writeFileSync(storagePath, JSON.stringify(legacy));
const disk = () => JSON.parse(readFileSync(storagePath, 'utf8'));
const listeners = {};
assert.ok(inject.includes('webServer'), 'the bridge must receive WebServer before registering the upgrade');
let handle;
let upgrade;
let stop;
apply({
  webServer: {
    register({ auth, handler }) { assert.equal(auth, 'required'); handle = handler; return () => {}; },
    registerUpgrade({ auth, handler }) { assert.equal(auth, 'required'); upgrade = handler; return () => {}; },
  },
  on(event, callback) { listeners[event] = callback; return () => {}; },
  effect(run) { stop = run(); },
}, { storagePath, discoveryPort: '0' });

try {
  async function request(path, body, operator = false) {
    const req = {
      url: `/_dsh-bridge${path}`, method: body ? 'POST' : 'GET',
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', ...(operator && { 'x-dsh-bridge-action': 'remove-client' }) },
      [Symbol.for('dsh-remote-mobile.local-operator')]: operator,
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    const res = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
    await handle(req, res);
    return { status: res.statusCode, body: res.body };
  }

  const clientId = `browser-${'a'.repeat(32)}`;
  const readClient = async () => (await request(`/state?clientId=${clientId}`)).body.client;
  assert.ok(disk().rounds.old);
  assert.equal(await readClient(), null);
  for (const bucket of ['rounds', 'settledWaiting', 'pendingClaims', 'interactions', 'pendingEvents']) assert.deepEqual(disk()[bucket], {});
  assert.equal(disk().clients.existing.clientName, 'Old');
  assert.equal(disk().clients.existing.presence, undefined);
  assert.equal(disk().clients.existing.lastSeen, undefined);
  tick += 5000;
  assert.equal((await request('/presence', { clientId, visible: true })).status, 200);
  assert.equal((await readClient()).platform, 'browser');
  assert.ok((await readClient()).lastSeen);
  assert.equal(disk().clients[clientId].presence, undefined);
  assert.equal(disk().clients[clientId].lastSeen, undefined);
  const defaultName = disk().clients[clientId].clientName;
  assert.equal(defaultName, 'Mac 的 Browser aaaaaa');
  assert.equal((await request(`/clients/${clientId}/name`, { clientName: 'LAN Chrome' })).status, 200);
  const first = await request('/delivery', { clientId, delivery: { mode: 'push', provider: 'webhook', endpoint: 'https://example.test/hook?key=sample' } });
  assert.equal(first.body.delivery.endpointLabel, 'https://example.test/••••');
  assert.equal((await request('/delivery', { clientId, delivery: { mode: 'push', provider: 'webhook', bodyTemplate: 'invalid' } })).status, 400);
  const template = '{"text":"{{summary}}"}';
  assert.equal((await request('/delivery', { clientId, delivery: { mode: 'push', provider: 'webhook', bodyTemplate: template } })).status, 200);
  assert.equal(disk().clients[clientId].delivery.bodyTemplate, template, 'explicit settings are written immediately');
  assert.equal((await request(`/clients/${clientId}/name`, { clientName: 'Skipped write' })).status, 200);
  assert.equal((await request(`/clients/${clientId}/name`, { clientName: 'LAN Chrome' })).status, 200);
  tick += 5000;
  const beforeHeartbeat = disk();
  await request('/presence', { clientId, visible: true, foreground: true, activeSessionId: 'visible' });
  assert.deepEqual(disk(), beforeHeartbeat, 'an ordinary heartbeat must not flush skipped writes');
  const client = await readClient();
  assert.equal(client.clientName, 'LAN Chrome');
  assert.equal(client.delivery.endpointLabel, 'https://example.test/••••');
  assert.equal(client.delivery.bodyTemplate, template);
  assert.equal(client.presence.activeSessionId, 'visible');
  await request('/host/name', { hostName: 'Updated host' });
  assert.equal(disk().clients[clientId].clientName, 'LAN Chrome');
  assert.equal(disk().clients[clientId].delivery.bodyTemplate, template);
  assert.equal((await request('/presence', { clientId: {} })).status, 400);

  // Feed valid WebSocket control messages into the registered Host handler.
  const socket = new EventEmitter();
  const frames = [];
  socket.write = (frame) => { frames.push(frame); };
  socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
  await upgrade({ url: '/_dsh-bridge/ws', headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } }, socket);
  function peer(message) {
    const data = Buffer.from(JSON.stringify(message));
    assert.ok(data.length <= 125);
    const mask = Buffer.from([1, 2, 3, 4]);
    socket.emit('data', Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, Buffer.from(data.map((byte, i) => byte ^ mask[i % 4]))]));
  }
  tick += 5000;
  peer({ type: 'hello', protocolVersion: 1, clientId: 'shell' });
  assert.ok(disk().clients.shell);
  const shellBefore = disk();
  tick += 5000;
  peer({ type: 'presence', foreground: true, visible: true, activeSessionId: 'shell-view' });
  assert.deepEqual(disk(), shellBefore);
  assert.equal((await request('/state?clientId=shell')).body.client.presence.activeSessionId, 'shell-view');

  async function start(sessionId, ownerId) {
    await request('/claim', { sessionId, requestId: sessionId, clientId: ownerId });
    const agent = { id: sessionId };
    listeners['agent/inbox/inserted']({ agent, message: { source: { kind: 'user', rpcId: sessionId } } });
    return agent;
  }
  const shellRound = await start('shell-task', 'shell');
  tick += 5000;
  const framesBefore = frames.length;
  listeners['approval/request']({ agent: shellRound, id: 'request' }, () => {});
  listeners['approval/request']({ agent: shellRound, id: 'request' }, () => {});
  assert.equal(frames.length, framesBefore + 1);
  tick += 5000;
  await request('/host/name', { hostName: 'Checkpoint' });
  const [approval] = Object.keys(disk().pendingEvents.shell);
  assert.match(approval, /:approval:request$/);
  tick += 5000;
  peer({ type: 'ack', eventId: approval });
  assert.equal(disk().pendingEvents.shell, undefined);
  assert.ok(disk().rounds['shell-task'], 'the approval ACK must not end the round');
  const framesAfterAck = frames.length;
  listeners['approval/request']({ agent: shellRound, id: 'request' }, () => {});
  assert.equal(frames.length, framesAfterAck, 'clearing delivery must not duplicate an approval during the same round');
  tick += 5000;
  listeners['agent/status']({ status: 'idle', agent: shellRound });
  assert.equal(disk().rounds['shell-task'], undefined);
  const [completion] = Object.keys(disk().pendingEvents.shell);
  assert.match(completion, /:finished$/);
  tick += 5000;
  peer({ type: 'ack', eventId: completion });
  assert.equal(disk().pendingEvents.shell, undefined);

  let pushOk = true;
  let holdPush = false;
  let pendingPush;
  const send = mock.method(globalThis, 'fetch', async (_, { signal }) => holdPush
    ? new Promise((resolve) => { pendingPush = { resolve, signal }; })
    : { ok: pushOk, status: pushOk ? 200 : 503 });
  const sentRound = await start('push-ok', clientId);
  tick += 5000;
  listeners['agent/status']({ status: 'idle', agent: sentRound });
  await new Promise(setImmediate);
  tick += 5000;
  await request('/host/name', { hostName: 'Checkpoint' });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(disk().rounds['push-ok'], undefined);
  assert.equal(disk().pendingEvents[clientId], undefined);

  pushOk = false;
  const failedRound = await start('push-failed', clientId);
  tick += 5000;
  listeners['agent/status']({ status: 'idle', agent: failedRound });
  await new Promise(setImmediate);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(Object.keys(disk().pendingEvents[clientId]).length, 1);
  tick += MAPPING_TTL_MS - 1;
  await request('/state');
  assert.equal(Object.keys(disk().pendingEvents[clientId]).length, 1);
  tick += 1;
  assert.equal(Object.keys(disk().pendingEvents[clientId]).length, 1, 'no background sweep');
  await request('/presence', { clientId });
  assert.equal(disk().pendingEvents[clientId], undefined);
  assert.equal(disk().clients[clientId].clientName, 'LAN Chrome');

  holdPush = true;
  const inFlight = await start('push-in-flight', clientId);
  tick += 5000;
  listeners['agent/status']({ status: 'idle', agent: inFlight });
  assert.ok(pendingPush);
  const removal = `/clients/${clientId}/remove`;
  const failedSave = mock.method(fs, 'renameSync', () => { throw new Error('fixture write failure'); });
  assert.equal((await request(removal, {}, true)).status, 400);
  failedSave.mock.restore();
  assert.equal(pendingPush.signal.aborted, false);
  assert.equal((await readClient()).clientName, 'LAN Chrome', 'failed writes must not remove the live registration');
  assert.equal((await request(removal, {}, true)).status, 200);
  assert.equal(pendingPush.signal.aborted, true);
  assert.equal(disk().pendingEvents[clientId], undefined);
  assert.equal(await readClient(), null);
  await request('/presence', { clientId });
  pendingPush.resolve({ ok: true, status: 200 });
  await new Promise(setImmediate);
  assert.equal((await readClient()).lastDelivery, null);
  assert.equal(disk().pendingEvents[clientId], undefined);
  assert.equal(disk().clients[clientId].clientName, defaultName);
  console.log('bridge registration, heartbeat, write throttle, delivery and lazy expiry test passed');
} finally {
  stop();
  mock.restoreAll();
  rmSync(temp, { recursive: true });
}
