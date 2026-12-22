// Run against an installed DSH, including an ASAR via ELECTRON_RUN_AS_NODE=1.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { apply, inject } from '../index.js';

test('DSH WebServer upgrade, routing, and bridge reload', { timeout: 5000 }, async () => {
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { Context } = require('@deepseek-ai/cordis');
  const { WebServer } = require('@deepseek-ai/dsh-host-webserver');
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-bridge-runtime-'));
  const config = { storagePath: join(tmp, 'state.json'), discoveryPort: '0' };
  const ctx = new Context();
  const off = ctx.on('webserver/authorize', (req, policy) => {
    assert.equal(policy, 'required');
    return req.headers['x-test-admission'] === 'yes' ? { kind: 'allow', peer: { signal: req.signal } } : { kind: 'deny', status: 401 };
  });
  let plugin = ctx.plugin({ apply, inject }, config);
  const web = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'none' });
  let socket;
  try {
    for (let i = 0; i < 100 && !ctx.get('webServer')?.port; i++) await delay(10);
    const url = `${ctx.get('webServer').getOrigin()}/_dsh-bridge`;
    const headers = { 'x-test-admission': 'yes', 'content-type': 'application/json' };
    const discover = () => fetch(`${url}/discover`, { headers });
    assert.equal((await fetch(`${url}/discover`)).status, 401);
    const { hostId, protocolVersion } = await (await discover()).json();
    const status = await new Promise((resolve, reject) => {
      const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
      get(`${url}/ws`, { headers }, (res) => { res.resume(); resolve(res.statusCode); })
        .on('upgrade', (_, stream) => { stream.destroy(); resolve(101); })
        .on('error', reject);
    });
    assert.equal(status, 401);
    socket = new WebSocket(`${url.replace('http:', 'ws:')}/ws`, { headers });
    const next = (type) => new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(3000);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      socket.addEventListener(type, resolve, { once: true, signal });
      socket.addEventListener('error', reject, { once: true, signal });
    });
    await next('open');
    const clientId = 'integration-client';
    const welcome = next('message');
    socket.send(JSON.stringify({ type: 'hello', protocolVersion, expectedHostId: hostId, clientId }));
    assert.equal(JSON.parse((await welcome).data).hostId, hostId);
    const renamed = next('message');
    socket.send(JSON.stringify({ type: 'setClientName', clientId: 'another-device', clientName: '我的客户端' }));
    const updated = JSON.parse((await renamed).data);
    assert.deepEqual([updated.type, updated.clientId, updated.clientName], ['client-updated', clientId, '我的客户端']);

    const sessionId = 'integration-session';
    const requestId = 'integration-request';
    const presence = (foreground) => fetch(`${url}/presence`, { method: 'POST', headers, body: JSON.stringify({ clientId, visible: true, foreground, activeSessionId: sessionId }) });
    const pagePresence = await presence(true);
    assert.equal(pagePresence.status, 200);
    const { clients } = await (await fetch(`${url}/state`, { headers })).json();
    assert.deepEqual(clients.map(({ clientId, clientName, presence }) => [clientId, clientName, presence.activeSessionId]), [[clientId, '我的客户端', sessionId]]);
    const testNotification = next('message');
    socket.send(JSON.stringify({ type: 'testNotification', requestId: 'probe-1', sessionId }));
    assert.deepEqual(JSON.parse((await testNotification).data), { type: 'test-notification', hostId, requestId: 'probe-1' });
    assert.equal((await presence(false)).status, 200);
    const claim = await fetch(`${url}/claim`, { method: 'POST', headers, body: JSON.stringify({ sessionId, requestId, clientId }) });
    assert.equal(claim.status, 200);
    const notification = next('message');
    const agent = { id: sessionId };
    ctx.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user', rpcId: requestId } } });
    ctx.emit('agent/status', { agent, status: 'idle' });
    const event = JSON.parse((await notification).data);
    assert.deepEqual([event.type, event.hostId, event.sessionId], ['round-finished', hostId, sessionId]);

    const closed = next('close');
    await plugin.dispose();
    await closed;
    assert.equal((await discover()).status, 404);
    plugin = ctx.plugin({ apply, inject }, config);
    assert.equal((await (await discover()).json()).hostId, hostId);
  } finally {
    socket?.close();
    await plugin.dispose();
    await web.dispose();
    off();
    rmSync(tmp, { recursive: true, force: true });
  }
});
