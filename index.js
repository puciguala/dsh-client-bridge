import os from 'node:os';
import { defaultStoragePath, loadJson, createStateSaver } from './storage.js';
import { DEFAULT_DISCOVERY_PORT, DEFAULT_HTTP_PORT, DEFAULT_PRESENCE_TTL_MS, DEFAULT_REPLAY_WINDOW_MS, MAPPING_TTL_MS, defaultDelivery, ensureClient, normalizeState, notificationSounds, publicDelivery, publicDiscovery, PROTOCOL_VERSION } from './model.js';
import { getLanAddresses, sameAddresses, startUdpDiscovery } from './network.js';
import { isDingTalkEndpoint, sendPush, validateWebhookTemplate } from './push.js';
import { createRoundTracker } from './rounds.js';
import { acceptKey, WebSocketPeer } from './websocket.js';

const PREFIX = '/_dsh-bridge';
const browserClientId = /^browser-[a-f0-9]{32}$/;
const validClientId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
// The sidecar may rewrite remoteAddress to loopback for paired devices. Trust only its server-side mark.
const localOperator = Symbol.for('dsh-remote-mobile.local-operator');

function browserName(clientId, agent = '') {
  const device = /iPhone|iPad|iPod/i.test(agent) ? 'iOS'
    : /Android/i.test(agent) ? 'Android'
    : /CrOS/i.test(agent) ? 'ChromeOS'
    : /Windows/i.test(agent) ? 'Windows'
    : /Macintosh/i.test(agent) ? 'Mac'
    : /Linux/i.test(agent) ? 'Linux' : '设备';
  return `${device} 的 Browser ${clientId.slice(-6)}`;
}

export const inject = ['webServer'];

async function readBody(request, maxBytes = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(body);
}

function text(response, status, value) {
  response.statusCode = status;
  response.setHeader('content-type', 'text/plain; charset=utf-8');
  response.end(value);
}

function parseUrl(request) {
  return new URL(request.url || '/', 'http://dsh-client-bridge.local');
}

function sanitizeHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).filter(([key]) => /^[a-z0-9-]{1,64}$/i.test(key)).slice(0, 32));
}

function safeError(error) { return error instanceof Error ? error.message : String(error); }

function canRemoveClient(request) {
  const headers = request.headers;
  // Desktop verifies its renderer origin, then strips Origin and Fetch Metadata.
  // A webpage on another origin cannot send the action header without a CORS preflight; we don't allow one.
  if (request[localOperator] !== true || headers['x-dsh-bridge-action'] !== 'remove-client') return false;
  if (headers['sec-fetch-site'] !== undefined && headers['sec-fetch-site'] !== 'same-origin') return false;
  if (headers.origin === undefined) return true;
  const origin = typeof headers.origin === 'string' && URL.parse(headers.origin);
  return origin && ['http:', 'https:'].includes(origin.protocol) && origin.host === headers.host && origin.origin === headers.origin;
}

export function apply(ctx, config = {}) {
  const httpPort = Number(config.httpPort || DEFAULT_HTTP_PORT);
  const discoveryPort = Number(config.discoveryPort || DEFAULT_DISCOVERY_PORT);
  const presenceTtlMs = Number(config.presenceTtlMs || DEFAULT_PRESENCE_TTL_MS);
  const replayWindowMs = Number(config.replayWindowMs || DEFAULT_REPLAY_WINDOW_MS);
  const storagePath = config.storagePath || defaultStoragePath();
  const state = normalizeState(loadJson(storagePath, null));
  const save = createStateSaver(storagePath, state);
  const peers = new Map();
  const activity = new Map();
  const pushControllers = new WeakMap();
  const disposers = [];
  let lastAddresses = getLanAddresses();

  const discovery = () => publicDiscovery(state, lastAddresses, httpPort);

  function touchClient(clientId, presence) {
    const at = Date.now();
    const active = activity.get(clientId) || {};
    active.lastSeen = new Date(at).toISOString();
    if (presence) active.presence = {
      foreground: presence.foreground === true,
      visible: presence.visible === true,
      activeSessionId: typeof presence.activeSessionId === 'string' ? presence.activeSessionId.slice(0, 128) : null,
      receivedAt: at,
    };
    activity.set(clientId, active);
  }

  function editableDelivery(client) {
    return { ...publicDelivery(client.delivery), messageTemplate: client.delivery?.messageTemplate || '' };
  }

  function publicClient(client, own = false) {
    const active = activity.get(client.clientId);
    return {
      clientId: client.clientId,
      clientName: client.clientName,
      platform: client.platform,
      appVersion: client.appVersion,
      lastSeen: active?.lastSeen ?? null,
      presence: active?.presence && Date.now() - active.presence.receivedAt <= presenceTtlMs ? active.presence : null,
      delivery: own ? editableDelivery(client) : publicDelivery(client.delivery),
      lastDelivery: client.lastDelivery,
    };
  }

  function stateView(clientId, canManageClients) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      host: discovery(),
      canManageClients,
      client: clientId && Object.hasOwn(state.clients, clientId) ? publicClient(state.clients[clientId], true) : null,
      clients: Object.values(state.clients).map((client) => publicClient(client)),
    };
  }

  function rememberEvent(clientId, event, channel) {
    if (!state.pendingEvents[clientId]) state.pendingEvents[clientId] = {};
    state.pendingEvents[clientId][event.eventId] = { event, createdAt: Date.now(), channel };
  }

  function forgetEvent(clientId, eventId, channel) {
    const events = state.pendingEvents[clientId];
    if (!events || !Object.hasOwn(events, eventId) || (events[eventId].channel || 'ws') !== channel) return false;
    const event = events[eventId].event;
    if (event.type === 'needs-attention') {
      const key = `${event.interactionType}:${event.interactionId}`;
      if (state.interactions[key]?.roundId === event.roundId) delete state.interactions[key];
    }
    delete events[eventId];
    if (!Object.keys(events).length) delete state.pendingEvents[clientId];
    return true;
  }

  function acknowledge(clientId, eventId) {
    if (validClientId(clientId) && typeof eventId === 'string' && forgetEvent(clientId, eventId, 'ws')) save();
  }

  function pruneExpired() {
    const now = Date.now();
    let changed = tracker.pruneExpired(now);
    for (const [clientId, events] of Object.entries(state.pendingEvents)) {
      for (const [id, pending] of Object.entries(events)) {
        if (pending.createdAt > now - MAPPING_TTL_MS) continue;
        delete events[id];
        changed = true;
      }
      if (!Object.keys(events).length) {
        delete state.pendingEvents[clientId];
        changed = true;
      }
    }
    return changed;
  }

  function saveCleanup(changed) {
    if (!changed) return;
    try { save(); } catch (error) { console.warn('[dsh-client-bridge] cleanup save failed', safeError(error)); }
  }

  function sendToPeer(clientId, event) {
    const peer = peers.get(clientId);
    if (!peer) return false;
    peer.send(event);
    return true;
  }

  function nativeNotice(client, event, scene = event.type === 'needs-attention' ? 'attention' : event.result && event.result !== 'completed' ? 'error' : 'completed') {
    return { ...event, sound: notificationSounds(client.delivery?.sounds)[scene] };
  }

  function pushSignal(client) {
    if (!pushControllers.has(client)) pushControllers.set(client, new AbortController());
    return pushControllers.get(client).signal;
  }

  async function route(clientId, event) {
    const client = state.clients[clientId];
    if (!client) return { delivered: false, reason: 'unknown-client' };
    const mode = client.delivery?.mode || 'ws';
    const presence = activity.get(clientId)?.presence || {};
    // Explicit push is independent of the app's visibility. Only the in-app
    // modes suppress notifications while the user is viewing this conversation.
    if (mode !== 'push' && Date.now() - (presence.receivedAt || 0) <= presenceTtlMs && presence.foreground && presence.visible && presence.activeSessionId === event.sessionId) {
      return { delivered: false, reason: 'active-session' };
    }
    if (mode === 'ws' && client.platform === 'browser') return { delivered: false, reason: 'browser-push-disabled' };
    const wsOnline = peers.has(clientId);
    if (mode === 'ws' || mode === 'fallback' && wsOnline) {
      rememberEvent(clientId, event, 'ws');
      save();
      if (sendToPeer(clientId, nativeNotice(client, event))) return { delivered: true, channel: 'ws' };
      return { delivered: false, reason: 'ws-disconnected' };
    }
    if (mode === 'push' || mode === 'fallback') {
      rememberEvent(clientId, event, 'push');
      const delivery = client.delivery;
      let lastDelivery;
      try {
        const result = await sendPush(delivery, event, pushSignal(client));
        lastDelivery = { ok: true, channel: 'push', provider: result.provider, at: new Date().toISOString() };
      } catch (error) {
        lastDelivery = { ok: false, channel: 'push', error: safeError(error), at: new Date().toISOString() };
      }
      if (state.clients[clientId] !== client) return { delivered: false, reason: 'unknown-client' };
      if (lastDelivery.ok) forgetEvent(clientId, event.eventId, 'push');
      if (client.delivery === delivery) client.lastDelivery = lastDelivery;
      save();
      return { delivered: lastDelivery.ok, channel: 'push' };
    }
    return { delivered: false, reason: 'no-delivery-route' };
  }

  const tracker = createRoundTracker({ state, save, getHostName: () => state.hostName,
    getSessionTitle: (session) => ctx.get?.('sessionTitle')?.get(session)?.title, route });

  function saveRegistration(clientId, existing) {
    try { save(!existing); } catch (error) {
      if (!existing) delete state.clients[clientId];
      throw error;
    }
  }

  function removeClient(client) {
    const { clientId } = client;
    const changes = [];
    const change = (records, key, replacement) => {
      if (!Object.hasOwn(records, key)) return;
      changes.push([records, key, records[key]]);
      if (replacement) records[key] = replacement;
      else delete records[key];
    };
    const roundIds = new Set();
    for (const pending of Object.values(state.pendingEvents[clientId] || {})) {
      if (pending.event?.roundId) roundIds.add(pending.event.roundId);
    }
    change(state.clients, clientId);
    change(state.pendingEvents, clientId);
    for (const [key, claim] of Object.entries(state.pendingClaims)) {
      if (claim.clientId === clientId) change(state.pendingClaims, key);
    }
    for (const [key, waiting] of Object.entries(state.settledWaiting)) {
      if (waiting.round.ownerClientId !== clientId) continue;
      roundIds.add(waiting.round.roundId);
      change(state.settledWaiting, key);
    }
    for (const [key, round] of Object.entries(state.rounds)) {
      if (round.ownerClientId !== clientId) continue;
      roundIds.add(round.roundId);
      // The round still runs, but this registration must never receive its notifications again.
      change(state.rounds, key, { ...round, ownerClientId: null, ownerPending: false });
    }
    for (const [key, interaction] of Object.entries(state.interactions)) {
      if (roundIds.has(interaction.roundId)) change(state.interactions, key);
    }
    try { save(true); } catch (error) {
      for (const [records, key, old] of changes) records[key] = old;
      throw error;
    }
    activity.delete(clientId);
    const peer = peers.get(clientId);
    peers.delete(clientId);
    peer?.close();
    pushControllers.get(client)?.abort();
  }

  function onHello(peer, message) {
    if (peer.clientId || message.protocolVersion !== PROTOCOL_VERSION || !validClientId(message.clientId)) return peer.close();
    if (message.expectedHostId && message.expectedHostId !== state.hostId) return peer.close();
    const existing = Object.hasOwn(state.clients, message.clientId);
    const client = ensureClient(state, message.clientId, {
      platform: message.platform || 'unknown',
      appVersion: message.appVersion || 'unknown',
    });
    // Host-side rename wins over a stale reconnect hello. Client names only sync
    // after the Host UI changes them, so reconnecting does not undo that action.
    if (!client.nameRevision || client.nameRevision.issuer === client.clientId) {
      client.clientName = message.clientName || client.clientName;
    }
    try { saveRegistration(client.clientId, existing); } catch (error) {
      peer.close();
      throw error;
    }
    touchClient(client.clientId);
    peer.clientId = client.clientId;
    peers.get(client.clientId)?.close();
    peers.set(client.clientId, peer);
    peer.send({ type: 'welcome', ...discovery(), hostTime: new Date().toISOString(), clientName: client.clientName });
    for (const pending of Object.values(state.pendingEvents[client.clientId] || {})) {
      if ((pending.channel || 'ws') === 'ws' && Date.now() - pending.createdAt <= Math.min(replayWindowMs, MAPPING_TTL_MS)) peer.send(nativeNotice(client, pending.event));
    }
  }

  function onPeerMessage(peer, message) {
    if (peer.socket.destroyed || !message || typeof message !== 'object') return;
    const cleaned = pruneExpired();
    try {
      if (message.type === 'hello') return onHello(peer, message);
      if (!peer.clientId || peers.get(peer.clientId) !== peer) return peer.close();
      touchClient(peer.clientId, message.type === 'presence' ? message : null);
      if (message.type === 'testNotification' && validClientId(message.requestId)) {
        peer.send(nativeNotice(state.clients[peer.clientId], { type: 'test-notification', hostId: state.hostId, requestId: message.requestId }, 'attention'));
      } else if (message.type === 'ack') {
        acknowledge(peer.clientId, message.eventId);
      } else if (message.type === 'setClientName' && typeof message.clientName === 'string' && message.clientName.trim()) {
        renameClient(state.clients[peer.clientId], message.clientName, peer.clientId);
      } else if (message.type === 'setDelivery' && message.delivery) {
        updateDelivery(peer.clientId, message.delivery);
      } else if (message.type === 'claimPrompt') {
        tracker.claim({ ...message, clientId: peer.clientId });
      }
    } finally {
      saveCleanup(cleaned);
    }
  }

  function renameClient(client, name, issuer) {
    client.clientName = name.trim().slice(0, 128);
    client.nameRevision = { counter: (client.nameRevision?.counter || 0) + 1, issuer };
    save();
    for (const peer of peers.values()) peer.send({ type: 'client-updated', clientId: client.clientId, clientName: client.clientName, nameRevision: client.nameRevision });
  }

  function updateDelivery(clientId, input) {
    if (!validClientId(clientId) || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid notification settings');
    const client = state.clients[clientId];
    if (!client) throw new Error('当前设备尚未登记');
    const mode = ['ws', 'push', 'fallback'].includes(input.mode) ? input.mode : 'ws';
    const provider = ['bark', 'webhook', 'dingtalk'].includes(input.provider) ? input.provider : client.delivery?.provider || 'bark';
    const previous = client.delivery?.provider === provider ? client.delivery : defaultDelivery();
    if (input.messageTemplate !== undefined && (typeof input.messageTemplate !== 'string' || input.messageTemplate.length > 4096)) {
      throw new Error('通知正文模板必须是 4096 字符以内的文本');
    }
    const delivery = {
      ...previous,
      mode,
      provider,
      endpoint: typeof input.endpoint === 'string' ? input.endpoint.trim() : previous.endpoint || '',
      token: typeof input.token === 'string' ? input.token.trim() : previous.token || '',
      chatId: typeof input.chatId === 'string' ? input.chatId.slice(0, 256) : previous.chatId,
      headers: sanitizeHeaders(input.headers || previous.headers),
      messageTemplate: input.messageTemplate ?? previous.messageTemplate ?? '',
      bodyTemplate: typeof input.bodyTemplate === 'string' ? input.bodyTemplate : previous.bodyTemplate || '',
      sounds: notificationSounds(input.sounds, notificationSounds(client.delivery?.sounds)),
    };
    if (delivery.endpoint.length > 2048 || delivery.token.length > 4096 || delivery.bodyTemplate.length > 16_384) throw new Error('通知设置超过长度限制');
    if (delivery.endpoint) {
      const endpoint = URL.parse(delivery.endpoint);
      if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('请填写有效的 HTTP(S) 推送地址');
    }
    if (mode !== 'ws' && provider === 'dingtalk' && !isDingTalkEndpoint(delivery.endpoint)) throw new Error('请填写钉钉群机器人的 HTTPS Webhook 地址');
    if (mode !== 'ws' && provider === 'webhook' && !delivery.endpoint) throw new Error('请填写 Webhook 地址');
    if (mode !== 'ws' && provider === 'bark' && !delivery.token) throw new Error('请填写 Bark 密钥');
    if (provider === 'webhook' && input.bodyTemplate !== undefined) validateWebhookTemplate(delivery.bodyTemplate);
    const old = client.delivery;
    client.delivery = delivery;
    try { save(true); } catch (error) { client.delivery = old; throw error; }
    sendToPeer(clientId, { type: 'delivery-updated', clientId, delivery: publicDelivery(client.delivery) });
    return client;
  }

  async function onRequest(request, response, next) {
    const url = parseUrl(request);
    if (!url.pathname.startsWith(PREFIX)) return typeof next === 'function' ? next() : text(response, 404, 'not found');
    let cleaned;
    try {
      const suffix = url.pathname.slice(PREFIX.length) || '/';
      cleaned = pruneExpired();
      if (request.method === 'GET' && (suffix === '/discover' || suffix === '/discovery')) return json(response, 200, discovery());
      if (request.method === 'GET' && suffix === '/health') return json(response, 200, { ok: true, ...discovery() });
      if (request.method === 'GET' && suffix === '/state') return json(response, 200, stateView(url.searchParams.get('clientId'), request[localOperator] === true));
      const remove = suffix.match(/^\/clients\/([^/]+)\/remove$/);
      if (request.method === 'POST' && remove) {
        if (!canRemoveClient(request)) return json(response, 403, { ok: false, error: '请在主机本机的 DSH 页面移除设备' });
        const clientId = decodeURIComponent(remove[1]);
        if (!validClientId(clientId)) throw new Error('invalid clientId');
        const client = state.clients[clientId];
        if (!client) return json(response, 404, { ok: false, error: '未找到该设备' });
        removeClient(client);
        return json(response, 200, { ok: true });
      }
      const body = await readBody(request);
      if (request.method !== 'POST') return text(response, 405, 'method not allowed');
      if (suffix === '/claim') {
        if (!validClientId(body.clientId)) throw new Error('invalid clientId');
        if (!Object.hasOwn(state.clients, body.clientId)) return json(response, 404, { ok: false, error: '当前设备尚未登记' });
        const result = tracker.claim(body);
        return json(response, 200, { ok: true, claim: result });
      }
      if (suffix === '/presence') {
        const { clientId } = body;
        if (!validClientId(clientId)) throw new Error('invalid clientId');
        if (browserClientId.test(clientId)) {
          const previous = state.clients[clientId];
          const client = ensureClient(state, clientId);
          let changed = !previous || client.platform !== 'browser';
          client.platform = 'browser';
          if (!client.nameRevision && [undefined, `设备-${clientId.slice(0, 6)}`, `Browser ${clientId.slice(-6)}`].includes(client.clientName)) {
            client.clientName = browserName(clientId, request.headers?.['user-agent']);
            changed = true;
          }
          if (changed) saveRegistration(clientId, Boolean(previous));
        }
        if (Object.hasOwn(state.clients, clientId)) touchClient(clientId, body);
        return json(response, 200, { ok: true });
      }
      if (suffix === '/delivery') { const client = updateDelivery(body.clientId, body.delivery || body); return json(response, 200, { ok: true, delivery: editableDelivery(client) }); }
      if (suffix === '/ack') { acknowledge(body.clientId, body.eventId); return json(response, 200, { ok: true }); }
      if (suffix === '/host/name') {
        if (typeof body.hostName !== 'string' || !body.hostName.trim()) throw new Error('hostName is required');
        state.hostName = body.hostName.trim().slice(0, 128); save();
        for (const peer of peers.values()) peer.send({ type: 'host-updated', hostId: state.hostId, hostName: state.hostName });
        return json(response, 200, { ok: true, hostName: state.hostName });
      }
      const clientName = suffix.match(/^\/clients\/([^/]+)\/name$/);
      if (clientName) {
        const client = state.clients[decodeURIComponent(clientName[1])];
        if (!client) return json(response, 404, { ok: false, error: '当前设备尚未登记' });
        if (typeof body.clientName !== 'string' || !body.clientName.trim()) throw new Error('clientName is required');
        renameClient(client, body.clientName, state.hostId);
        return json(response, 200, { ok: true, client: publicClient(client, true) });
      }
      if (suffix === '/test-notification') {
        if (!validClientId(body.clientId)) throw new Error('invalid clientId');
        const client = state.clients[body.clientId];
        if (!client) return json(response, 404, { ok: false, error: '当前设备尚未登记' });
        if (body.channel === 'ws') {
          // Use the ordinary native notification event, without a session or replay ID.
          const event = { type: 'needs-attention', hostId: state.hostId, test: true, sessionTitle: 'DSH 测试通知', summary: '已收到 Host 的应用内测试通知。' };
          const scene = body.scene ?? 'attention';
          if (!['completed', 'attention', 'error'].includes(scene)) throw new Error('invalid notification sound scene');
          if (client.platform === 'browser' || !sendToPeer(client.clientId, nativeNotice(client, event, scene))) {
            return json(response, 409, { ok: false, error: '应用内通知未连接。请从 DSH Client 重新打开此主机。' });
          }
          return json(response, 200, { ok: true, channel: 'ws' });
        }
        if (body.channel !== undefined && body.channel !== 'push') throw new Error('invalid notification channel');
        const event = { protocolVersion: PROTOCOL_VERSION, type: 'needs-attention', eventId: `test:${Date.now()}`, hostId: state.hostId, hostName: state.hostName, sessionId: body.sessionId || 'test', roundId: 'test', sessionTitle: 'DSH 测试通知', time: new Date().toISOString() };
        const delivery = client.delivery;
        const result = await sendPush(delivery, event, pushSignal(client));
        if (state.clients[client.clientId] === client && client.delivery === delivery) {
          client.lastDelivery = { ok: true, channel: 'push', provider: result.provider, at: new Date().toISOString() }; save();
        }
        return json(response, 200, { ok: true, provider: result.provider });
      }
      return text(response, 404, 'not found');
    } catch (error) {
      return json(response, 400, { ok: false, error: safeError(error) });
    } finally {
      saveCleanup(cleaned);
    }
  }

  async function onUpgrade(request, socket, head, peerScope, next) {
    const url = parseUrl(request);
    if (url.pathname !== `${PREFIX}/ws`) return typeof next === 'function' ? next() : socket.destroy();
    const key = request.headers?.['sec-websocket-key'];
    if (!key) return socket.destroy();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
    const peer = new WebSocketPeer(socket, (message) => onPeerMessage(peer, message), () => {
      if (peer.clientId && peers.get(peer.clientId) === peer) peers.delete(peer.clientId);
    });
    if (head?.length) peer.read(head);
  }

  function inboxInserted(payload) {
    const agent = payload?.agent || this?.agent;
    const message = payload?.message;
    const kind = message?.source?.kind;
    // Current DSH 0.3.0-rc.4 uses `user`/`retry`, not `user-rpc`/`retry-rpc`.
    // Retries are deduplication records and must never claim a new logical Round.
    if (kind === 'retry' || kind && kind !== 'user') return;
    tracker.startFromMessage(agent, message);
  }

  function statusChanged(payload) {
    if (payload?.status === 'idle') {
      void tracker.finishWhenIdle(payload.agent).catch((error) => {
        console.warn('[dsh-client-bridge] failed to settle notification round', safeError(error));
      });
    }
  }

  function agentError(payload) { tracker.noteOutcome(payload?.agent, 'error'); }

  function sessionEvent(session, event) {
    if (event?.type === 'user/message') {
      const message = event.data;
      if (message?.source?.kind === 'user' && message?.source?.rpcId) tracker.startFromMessage({ id: session.id, session }, message);
    }
    if (event?.type === 'turn/end') {
      const kind = event.data?.reason?.kind;
      if (kind && ['completed', 'error', 'max-tokens', 'blocked', 'interrupted', 'aborted'].includes(kind)) tracker.noteOutcome({ id: session.id, session }, kind);
    }
  }

  function observeAttention(type) {
    const logError = (error) => console.warn('[dsh-client-bridge] failed to notify pending input', safeError(error));
    return (request, next) => {
      try {
        const interactionType = request?.questions?.some((item) => item.intent?.kind === 'approval') ? 'approval' : type;
        void tracker.attention(request?.agent, request, interactionType)?.catch(logError);
      } catch (error) {
        logError(error);
      }
      return next();
    };
  }

  ctx.effect(() => {
    const unregister = ctx.webServer.register({ kind: 'prefix', path: PREFIX, auth: 'required', handler: onRequest });
    try {
      disposers.push(unregister, ctx.webServer.registerUpgrade({ path: `${PREFIX}/ws`, auth: 'required', handler: onUpgrade }));
    } catch (error) {
      unregister();
      throw error;
    }
    // The Web answerer can claim a waterfall without calling next(). Observe before it.
    const beforeAnswerers = { prepend: true };
    for (const [event, listener, options] of [
      ['agent/inbox/inserted', inboxInserted], ['agent/status', statusChanged], ['agent/error', agentError], ['session/event', sessionEvent],
      ['approval/request', observeAttention('approval'), beforeAnswerers], ['user-questions/request', observeAttention('question'), beforeAnswerers],
    ]) {
      try { disposers.push(ctx.on(event, listener, options)); } catch (error) { console.warn(`[dsh-client-bridge] listener ${event} unavailable`, error?.message || error); }
    }
    const udpStop = startUdpDiscovery({ port: discoveryPort, getResponse: (request) => ({ type: 'discovered', nonce: request.nonce, ...discovery() }), onError: (error) => console.warn('[dsh-client-bridge] UDP discovery disabled', error?.message || error) });
    const addressTimer = setInterval(() => {
      const nextAddresses = getLanAddresses();
      if (sameAddresses(nextAddresses, lastAddresses)) return;
      lastAddresses = nextAddresses;
      state.lastLanAddresses = nextAddresses;
      save();
      for (const peer of peers.values()) peer.send({ type: 'endpoints-updated', hostId: state.hostId, lanAddresses: nextAddresses });
    }, 30_000);
    return () => {
      tracker.dispose();
      for (const dispose of disposers.splice(0)) { try { dispose?.(); } catch {} }
      clearInterval(addressTimer);
      udpStop();
      for (const peer of peers.values()) peer.close();
      peers.clear();
    };
  }, 'dsh-client-bridge');
}
