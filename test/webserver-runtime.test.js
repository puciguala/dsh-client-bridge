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
  const { agentEvents } = require('@deepseek-ai/dsh-agent');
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
  // Like the Web answerer, these handlers claim requests without calling next().
  const questionAnswer = { answers: [{ id: 'choice', selected: ['A'] }] };
  ctx.on('user-questions/request', async () => questionAnswer);
  ctx.on('approval/request', async () => 'allowed-once');
  let plugin = ctx.plugin({ apply, inject }, config);
  const web = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'none' });
  const sockets = [];
  const realFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (input, init) => {
    const target = new URL(input.url ?? input);
    if (target.hostname === '127.0.0.1') return realFetch(input, init);
    assert.equal(target.origin + target.pathname, 'https://oapi.dingtalk.com/robot/send');
    pushes.push({ token: target.searchParams.get('access_token'), body: JSON.parse(init.body) });
    return Response.json(pushes.at(-1).body.text.content.includes('值班通知') ? { errcode: 0 } : { errcode: 310000, errmsg: 'keywords not in content' });
  };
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
    let socket;
    const next = (type, peer = socket) => new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(3000);
      const cleanup = new AbortController();
      const { signal } = cleanup;
      const finish = (settle) => (value) => { cleanup.abort(); settle(value); };
      deadline.addEventListener('abort', () => finish(reject)(new Error(`Timed out waiting for WebSocket ${type}`, { cause: deadline.reason })), { once: true, signal });
      peer.addEventListener(type, finish(resolve), { once: true, signal });
      peer.addEventListener('error', finish(reject), { once: true, signal });
    });
    const clientId = 'integration-client';
    const connect = async (messages = []) => {
      const peer = new WebSocket(`${url.replace('http:', 'ws:')}/ws`, { headers });
      sockets.push(peer);
      peer.addEventListener('message', ({ data }) => messages.push(JSON.parse(data)));
      await next('open', peer);
      const welcome = next('message', peer);
      peer.send(JSON.stringify({ type: 'hello', protocolVersion, expectedHostId: hostId, clientId, clientName: 'Native name' }));
      assert.equal(JSON.parse((await welcome).data).hostId, hostId);
      return peer;
    };
    socket = await connect();
    const superseded = next('close');
    const messages = [];
    socket = await connect(messages);
    await superseded;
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
    const browserId = `browser-${'b'.repeat(32)}`;
    const browserHeartbeat = () => post('/presence', { clientId: browserId });
    assert.equal((await browserHeartbeat()).status, 200);
    assert.equal((await post(`/clients/${browserId}/name`, { clientName: 'Browser name' })).status, 200);
    assert.equal((await post('/test-notification', { ...probe, clientId: browserId })).status, 409);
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

    const agent = { id: sessionId, session: { id: sessionId }, status: 'idle' };
    const dispatch = agentEvents(ctx, agent);
    const sessionTarget = scopeTarget(agent.session, agent.session);
    const append = (type, data) => ctx.emit(sessionTarget, 'session/event', agent.session, { type, data });
    let completeOnAdmission = true;
    let turn = 0;
    const endTurn = (kind = 'completed') => append('turn/end', { turn: ++turn, reason: { kind } });
    const idle = () => { agent.status = 'idle'; dispatch.emit('agent/status', { status: 'idle' }); };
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
        const { requestId: admittedId } = frame.payload.args[wire];
        assert.notEqual(frame.rpcId, admittedId);
        // The real Session Controller echoes this argument as source.rpcId on admission.
        const message = { source: { kind: 'user', rpcId: admittedId } };
        dispatch.emit('agent/inbox/inserted', { message });
        agent.status = 'running';
        append('user/message', message);
        agent.session.liveTitle = '最新会话标题';
        if (completeOnAdmission) { endTurn(); idle(); }
        return Response.json({ type: 'server-response', rpcId: frame.rpcId, result: { ok: true, value: { accepted: true } } });
      },
    };
    page.window = page;
    runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), page);
    const client = new Context();
    installConnection(client, { transport: { fetch: (path, init) => page.fetch(path, init) } });
    const prompt = (id) => client.get('connection').rpc.call('/api', endpoint, { args: { [wire]: { sessionId, requestId: id, mode: 'queue', content: [{ type: 'text', text: 'integration' }] } } });
    const notification = next('message');
    assert.equal((await prompt(requestId)).ok, true);
    const event = JSON.parse((await notification).data);
    assert.deepEqual([event.type, event.hostId, event.sessionId], ['round-finished', hostId, sessionId]);
    assert.deepEqual([event.sessionTitle, event.summary, event.sound], ['最新会话标题', '本轮已完成，打开会话查看结果。', true]);

    completeOnAdmission = false;
    assert.equal((await prompt('waiting-for-input')).ok, true);
    const agentTarget = scopeTarget(agent, agent);
    const question = () => ({ agent, questions: [{ id: 'choice', question: 'Choose A or B', options: [{ label: 'A' }, { label: 'B' }] }], signal: new AbortController().signal });
    const ignored = () => { throw new Error('the existing answerer must still claim the request'); };
    const firstQuestion = question();
    const dispatchQuestion = (request) => ctx.waterfall(agentTarget, 'user-questions/request', request, ignored);
    const pendingQuestion = next('message');
    assert.equal(await dispatchQuestion(firstQuestion), questionAnswer);
    const questionEvent = JSON.parse((await pendingQuestion).data);
    assert.deepEqual([questionEvent.type, questionEvent.interactionType, questionEvent.sessionId, questionEvent.sound, questionEvent.summary], ['needs-attention', 'question', sessionId, false, '等待你回答问题。']);
    assert.equal(await dispatchQuestion(firstQuestion), questionAnswer);
    const secondQuestion = next('message');
    assert.equal(await dispatchQuestion(question()), questionAnswer);
    const secondQuestionEvent = JSON.parse((await secondQuestion).data);
    assert.notEqual(secondQuestionEvent.eventId, questionEvent.eventId, 'question item IDs can be reused by later requests');
    const pendingApproval = next('message');
    assert.equal(await ctx.waterfall(agentTarget, 'approval/request', { agent, toolName: 'fixture' }, ignored), 'allowed-once');
    const approvalEvent = JSON.parse((await pendingApproval).data);
    assert.deepEqual([approvalEvent.type, approvalEvent.interactionType, approvalEvent.sessionId, approvalEvent.summary], ['needs-attention', 'approval', sessionId, '等待你批准操作。']);
    const genericApproval = next('message');
    const consent = { kind: 'approval', approve: 'A', reject: 'B' };
    const approvalQuestion = question();
    approvalQuestion.questions[0].intent = consent;
    assert.equal(await dispatchQuestion(approvalQuestion), questionAnswer);
    assert.equal(JSON.parse((await genericApproval).data).interactionType, 'approval');
    const attentionDone = next('message');
    endTurn();
    idle();
    assert.equal(JSON.parse((await attentionDone).data).type, 'round-finished');

    // Same-session presence suppresses in-app delivery, not explicit external push.
    assert.equal((await presence(true)).status, 200);
    const wsCount = messages.length;
    const wsCompletions = messages.filter(({ type }) => type === 'round-finished').length;
    assert.equal((await prompt('visible-ws')).ok, true);
    assert.equal(await dispatchQuestion(question()), questionAnswer);
    endTurn();
    idle();
    await delay(50);
    assert.equal(messages.length, wsCount);
    const messageTemplate = '值班通知｜{{type}} · {{sessionTitle}}\n{{summary}}';
    for (const [id, token] of [[clientId, 'fixture-owner'], [browserId, 'fixture-other']]) {
      const updated = await post('/delivery', { clientId: id, delivery: { mode: 'push', provider: 'dingtalk', endpoint: `https://oapi.dingtalk.com/robot/send?access_token=${token}`, messageTemplate } });
      assert.equal(updated.status, 200);
      assert.equal((await updated.json()).delivery.messageTemplate, messageTemplate);
    }
    const readState = async () => (await fetch(`${url}/state?clientId=${clientId}`, { headers })).json();
    const view = await readState();
    assert.equal(view.client.delivery.messageTemplate, messageTemplate);
    assert.ok(view.clients.every((client) => client.delivery.messageTemplate === undefined));
    for (const invalid of [123, 'x'.repeat(4097)]) {
      assert.equal((await post('/delivery', { clientId, delivery: { mode: 'push', messageTemplate: invalid } })).status, 400);
    }
    assert.equal((await readState()).client.delivery.messageTemplate, messageTemplate);
    assert.equal(JSON.parse(readFileSync(config.storagePath, 'utf8')).clients[clientId].delivery.messageTemplate, messageTemplate);
    assert.equal((await post('/test-notification', { clientId })).status, 200);
    assert.deepEqual(pushes.map((push) => push.token), ['fixture-owner']);
    assert.match(pushes[0].body.text.content, /^值班通知｜需要处理 · DSH 测试通知\n/);
    const release = Promise.withResolvers();
    agent.whenIdle = () => release.promise;
    assert.equal((await prompt('push-first')).ok, true);
    // Another client queues a follow-up while the first turn is still running.
    const followUp = 'push-second';
    assert.equal((await post('/claim', { clientId: browserId, sessionId, requestId: followUp })).status, 200);
    dispatch.emit('agent/inbox/inserted', { message: { source: { kind: 'user', rpcId: followUp } } });
    endTurn();
    await delay(300);
    assert.equal(pushes.length, 1, 'turn/end alone cannot settle a queued logical Round');
    append('user/message', { source: { kind: 'user', rpcId: followUp } });
    endTurn();
    idle();
    await delay(10);
    assert.equal(pushes.length, 1, 'settlement waits for the current driver to converge');
    release.resolve();
    for (let i = 0; i < 50 && pushes.length < 2; i++) await delay(10);
    assert.deepEqual(pushes.map((push) => push.token), ['fixture-owner', 'fixture-owner']);
    assert.equal(pushes[1].body.text.content, '值班通知｜轮次完成 · 最新会话标题\n本轮已完成，打开会话查看结果。');
    assert.equal((await readState()).client.lastDelivery.ok, true);
    assert.equal(messages.filter(({ type }) => type === 'round-finished').length, wsCompletions, 'explicit push is not duplicated over WS');

    const getClient = async (id) => (await (await fetch(`${url}/state?clientId=${id}`, { headers })).json()).client;
    const disk = () => JSON.parse(readFileSync(config.storagePath, 'utf8'));
    const claim = (id, sessionId) => post('/claim', { clientId: id, sessionId, requestId: sessionId });
    assert.equal((await claim(clientId, 'pending')).status, 200);
    assert.equal((await claim(browserId, 'other-pending')).status, 200);
    const active = { id: 'active' };
    assert.equal((await claim(clientId, active.id)).status, 200);
    ctx.emit(scopeTarget(active, active), 'agent/inbox/inserted', { agent: active, message: { source: { kind: 'user', rpcId: active.id } } });
    assert.equal((await presence(true)).status, 200);

    const removePath = (id) => `/clients/${id}/remove`;
    const actionHeader = { 'x-dsh-bridge-action': 'remove-client' };
    const marked = { 'x-fixture-local': 'yes' };
    const remove = (id, extra) => fetch(`${url}${removePath(id)}`, { method: 'POST', headers: { ...headers, ...extra }, body: '{}' });
    assert.equal((await post(removePath(clientId), {}, false)).status, 401);
    assert.equal((await remove(clientId, actionHeader)).status, 403, 'pairing alone cannot act as a Host operator');
    assert.equal((await remove(clientId, marked)).status, 403, 'browser form submissions cannot set the action header');
    assert.equal((await remove(clientId, { ...marked, ...actionHeader, origin: 'https://unrelated.example' })).status, 403);
    assert.equal((await remove(clientId, { ...marked, ...actionHeader, 'sec-fetch-site': 'same-site' })).status, 403);
    const preflight = await fetch(`${url}${removePath(clientId)}`, { method: 'OPTIONS', headers: { ...headers, ...marked, origin: 'https://unrelated.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-dsh-bridge-action' } });
    assert.equal(preflight.status, 405);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.equal((await post(`/clients/${clientId}/delivery/reset`, {})).status, 404);
    const disconnected = next('close');
    // Installed Desktop's protocol handler strips Origin and Sec-Fetch-Site before forwarding.
    assert.equal((await remove(clientId, { ...marked, ...actionHeader })).status, 200);
    await disconnected;
    assert.equal((await remove(clientId, { ...marked, ...actionHeader })).status, 404);
    const removed = disk();
    assert.equal(removed.clients[clientId], undefined);
    assert.equal(removed.pendingEvents[clientId], undefined);
    assert.equal(removed.pendingClaims['pending:pending'], undefined);
    assert.equal(removed.pendingClaims['other-pending:other-pending'].clientId, browserId);
    assert.deepEqual([removed.rounds.active.ownerClientId, removed.rounds.active.ownerPending], [null, false]);
    assert.equal(removed.clients[browserId].clientName, 'Browser name');
    assert.doesNotMatch(JSON.stringify(removed), /fixture-only|SECfixture/);
    assert.equal((await presence(true)).status, 200, 'stale native HTTP presence does not re-register a disconnected peer');
    assert.equal((await claim(clientId, 'stale')).status, 404);
    assert.equal((await post(`/clients/${clientId}/name`, { clientName: 'Stale name' })).status, 404);
    assert.equal(await getClient(clientId), null);

    const rejoinedMessages = [];
    socket = await connect(rejoinedMessages);
    const rejoined = await getClient(clientId);
    assert.deepEqual([rejoined.clientName, rejoined.presence, rejoined.lastDelivery, rejoined.delivery.mode, rejoined.delivery.hasToken, rejoined.delivery.endpointLabel], ['Native name', null, null, 'ws', false, '']);
    assert.deepEqual(rejoined.delivery.sounds, { completed: false, attention: true, error: true });
    assert.equal(disk().clients[clientId].clientName, 'Native name', 're-registration is persisted immediately');
    ctx.emit(scopeTarget(active, active), 'agent/status', { agent: active, status: 'idle' });
    const afterRejoin = next('message');
    assert.equal((await post('/test-notification', probe)).status, 200);
    assert.equal(JSON.parse((await afterRejoin).data).test, true);
    assert.deepEqual(rejoinedMessages.map(({ type, test }) => [type, test]), [['welcome', undefined], ['needs-attention', true]]);

    assert.equal((await remove(browserId, { ...marked, ...actionHeader, origin: new URL(url).origin, 'sec-fetch-site': 'same-origin' })).status, 200);
    assert.equal(await getClient(browserId), null);
    assert.equal((await browserHeartbeat()).status, 200);
    const browser = await getClient(browserId);
    assert.deepEqual([browser.platform, browser.delivery.mode, browser.delivery.hasToken], ['browser', 'ws', false]);
    assert.notEqual(browser.clientName, 'Browser name');
    assert.equal(disk().clients[browserId].clientName, browser.clientName);
    assert.equal((await post('/delivery', { clientId: browserId, delivery: { mode: 'push', provider: 'webhook', endpoint: 'https://example.test/hook', messageTemplate } })).status, 200);

    const closed = next('close');
    await plugin.dispose();
    await closed;
    assert.equal((await discover()).status, 404);
    plugin = ctx.plugin({ apply, inject }, config);
    assert.equal((await (await discover()).json()).hostId, hostId);
    assert.equal((await getClient(browserId)).delivery.messageTemplate, messageTemplate);
    assert.equal((await post('/delivery', { clientId: browserId, delivery: { mode: 'push', messageTemplate: '' } })).status, 200);
    assert.equal(disk().clients[browserId].delivery.messageTemplate, '');
  } finally {
    globalThis.fetch = realFetch;
    for (const peer of sockets) peer.close();
    await plugin.dispose();
    await web.dispose();
    off();
    mark();
    rmSync(tmp, { recursive: true, force: true });
  }
});
