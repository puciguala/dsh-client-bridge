// Run against an installed DSH, including an ASAR via ELECTRON_RUN_AS_NODE=1.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { apply, inject } from '../index.js';

test('DSH WebServer upgrade, routing, and bridge reload', { timeout: 5000 }, async () => {
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { Context } = require('@deepseek-ai/cordis');
  const { WebServer } = require('@deepseek-ai/dsh-host-webserver');
  const { scopeTarget } = require('@deepseek-ai/dsh-scope');
  const { installConnection } = require('@deepseek-ai/dsh-client-connection/client');
  const { spec } = require('@deepseek-ai/dsh-api-session-controller/remote').default;
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-bridge-runtime-'));
  const config = { storagePath: join(tmp, 'state.json'), discoveryPort: '0' };
  const ctx = new Context();
  const mark = ctx.on('webserver/request', (req, _res, next) => {
    if (req.headers['x-fixture-local'] === 'yes') Object.defineProperty(req, Symbol.for('dsh-remote-mobile.local-operator'), { value: true });
    return next();
  });
  ctx.provide('sessionTitle', { get: (session) => session.liveTitle && { title: session.liveTitle } });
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
    const post = (path, body, admitted = true) => fetch(`${url}${path}`, { method: 'POST', headers: admitted ? headers : {}, body: JSON.stringify(body) });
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
    const probe = { clientId, channel: 'ws' };
    assert.equal((await post('/test-notification', probe, false)).status, 401);
    assert.equal((await post('/test-notification', { ...probe, clientId: 'not-registered' })).status, 404);
    assert.equal((await post('/clients/offline-client/name', { clientName: 'Offline' })).status, 200);
    assert.equal((await post('/test-notification', { ...probe, clientId: 'offline-client' })).status, 409);
    const deliveryChanged = next('message');
    const delivery = await post('/delivery', { clientId, delivery: { mode: 'ws', provider: 'dingtalk', endpoint: 'https://oapi.dingtalk.com/robot/send?access_token=fixture-only', token: 'SECfixture', sounds: { completed: true, error: true, attention: false } } });
    const saved = await delivery.json();
    assert.equal(delivery.status, 200);
    assert.equal(JSON.parse((await deliveryChanged).data).type, 'delivery-updated');
    assert.deepEqual(saved.delivery.sounds, { completed: true, error: true, attention: false });
    assert.doesNotMatch(JSON.stringify(saved), /fixture|access_token/);
    const testNotification = next('message');
    assert.equal((await post('/test-notification', probe)).status, 200);
    const testEvent = JSON.parse((await testNotification).data);
    assert.deepEqual([testEvent.type, testEvent.hostId, testEvent.test, testEvent.sessionId, testEvent.eventId], ['needs-attention', hostId, true, undefined, undefined]);
    assert.equal(testEvent.sound, false);
    assert.equal((await presence(false)).status, 200);

    const agent = { id: sessionId, session: { id: sessionId } };
    const target = scopeTarget(agent, agent);
    const endpoint = 'session/prompt';
    const wire = spec.methods[endpoint].parameters[0].name;
    const page = {
      URL, URLSearchParams, AbortSignal, document: { visibilityState: 'hidden', addEventListener() {} },
      location: new URL(`${new URL(url).origin}/?dshClientId=${clientId}&dshClientMode=client`),
      addEventListener() {}, setInterval() {},
      __ModuleLoader__: { load: ({ factory }) => factory(() => ({})).apply({ locale: { register() {}, bind() {} }, slots: { inject() {} }, effect: (effect) => effect() }) },
      async fetch(path, init) {
        if (path !== `api/${endpoint}`) return fetch(new URL(path, page.location), { ...init, headers });
        const frame = JSON.parse(init.body);
        assert.notEqual(frame.rpcId, requestId);
        const { requestId: admittedId } = frame.payload.args[wire];
        // The real Session Controller echoes this argument as source.rpcId on admission.
        ctx.emit(target, 'agent/inbox/inserted', { agent, message: { source: { kind: 'user', rpcId: admittedId } } });
        agent.session.liveTitle = '最新会话标题';
        ctx.emit(target, 'agent/status', { agent, status: 'idle' });
        return Response.json({ type: 'server-response', rpcId: frame.rpcId, result: { ok: true, value: { accepted: true } } });
      },
    };
    page.window = page;
    runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), page);
    const client = new Context();
    installConnection(client, { transport: { fetch: (path, init) => page.fetch(path, init) } });
    const notification = next('message');
    assert.equal((await client.get('connection').rpc.call('/api', endpoint, { args: { [wire]: { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: 'integration' }] } } })).ok, true);
    const event = JSON.parse((await notification).data);
    assert.deepEqual([event.type, event.hostId, event.sessionId], ['round-finished', hostId, sessionId]);
    assert.deepEqual([event.sessionTitle, event.summary, event.sound], ['最新会话标题', '本轮已完成，打开会话查看结果。', true]);

    const resetPath = `/clients/${clientId}/delivery/reset`;
    assert.equal((await post(resetPath, {}, false)).status, 401);
    const reset = (extra = {}) => fetch(`${url}${resetPath}`, { method: 'POST', headers: { ...headers, origin: new URL(url).origin, ...extra }, body: '{}' });
    assert.equal((await reset()).status, 403, 'an authenticated client cannot act as a Host operator');
    assert.equal((await reset({ 'x-fixture-local': 'yes', origin: 'https://unrelated.example' })).status, 403);
    const resetNotice = next('message');
    const resetReply = await reset({ 'x-fixture-local': 'yes' });
    assert.equal(resetReply.status, 200);
    assert.equal(JSON.parse((await resetNotice).data).type, 'delivery-updated');
    const resetClient = (await resetReply.json()).client;
    assert.deepEqual([resetClient.clientId, resetClient.clientName, resetClient.delivery.mode, resetClient.delivery.hasToken, resetClient.delivery.endpointLabel], [clientId, '我的客户端', 'ws', false, '']);
    assert.doesNotMatch(readFileSync(config.storagePath, 'utf8'), /fixture-only|SECfixture/);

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
    mark();
    rmSync(tmp, { recursive: true, force: true });
  }
});
