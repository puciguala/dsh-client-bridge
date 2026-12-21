import os from 'node:os';
import { defaultStoragePath, createPersistentState } from './storage.js';
import { DEFAULT_DISCOVERY_PORT, DEFAULT_HTTP_PORT, DEFAULT_PRESENCE_TTL_MS, DEFAULT_REPLAY_WINDOW_MS, ensureClient, initialState, normalizeState, publicDelivery, publicDiscovery, PROTOCOL_VERSION } from './model.js';
import { getLanAddresses, sameAddresses, startUdpDiscovery } from './network.js';
import { sendPush } from './push.js';
import { createRoundTracker } from './rounds.js';
import { acceptKey, WebSocketPeer } from './websocket.js';

const PREFIX = '/_dsh-bridge';
const browserClientId = /^browser-[a-f0-9]{32}$/;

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

export function apply(ctx, config = {}) {
  const httpPort = Number(config.httpPort || DEFAULT_HTTP_PORT);
  const discoveryPort = Number(config.discoveryPort || DEFAULT_DISCOVERY_PORT);
  const presenceTtlMs = Number(config.presenceTtlMs || DEFAULT_PRESENCE_TTL_MS);
  const replayWindowMs = Number(config.replayWindowMs || DEFAULT_REPLAY_WINDOW_MS);
  const store = createPersistentState(config.storagePath || defaultStoragePath(), normalizeState(initialState()));
  const state = store.get();
  const peers = new Map();
  const disposers = [];
  let lastAddresses = getLanAddresses();

  const save = () => store.update((current) => current);
  const discovery = () => publicDiscovery(state, lastAddresses, httpPort);

  function publicClient(client) {
    return {
      clientId: client.clientId,
      clientName: client.clientName,
      platform: client.platform,
      appVersion: client.appVersion,
      lastSeen: client.lastSeen,
      presence: client.presence,
      delivery: publicDelivery(client.delivery),
      lastDelivery: client.lastDelivery,
    };
  }

  function stateView(clientId) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      host: discovery(),
      client: clientId && state.clients[clientId] ? publicClient(state.clients[clientId]) : null,
      clients: Object.values(state.clients).map(publicClient),
    };
  }

  function rememberEvent(clientId, event) {
    if (!state.pendingEvents[clientId]) state.pendingEvents[clientId] = {};
    state.pendingEvents[clientId][event.eventId] = { event, createdAt: Date.now() };
    for (const [id, pending] of Object.entries(state.pendingEvents[clientId])) {
      if (Date.now() - pending.createdAt > replayWindowMs) delete state.pendingEvents[clientId][id];
    }
    save();
  }

  function sendToPeer(clientId, event) {
    const peer = peers.get(clientId);
    if (!peer) return false;
    peer.send(event);
    return true;
  }

  async function route(clientId, event) {
    const client = state.clients[clientId];
    if (!client) return { delivered: false, reason: 'unknown-client' };
    const presence = client.presence || {};
    if (Date.now() - (presence.receivedAt || 0) <= presenceTtlMs && presence.foreground && presence.visible && presence.activeSessionId === event.sessionId) {
      return { delivered: false, reason: 'active-session' };
    }
    const mode = client.delivery?.mode || 'ws';
    if (mode === 'ws' && client.platform === 'browser') return { delivered: false, reason: 'browser-push-disabled' };
    const wsOnline = peers.has(clientId);
    if (mode === 'ws' || mode === 'fallback' && wsOnline) {
      rememberEvent(clientId, event);
      if (sendToPeer(clientId, event)) return { delivered: true, channel: 'ws' };
      return { delivered: false, reason: 'ws-disconnected' };
    }
    if (mode === 'push' || mode === 'fallback') {
      try {
        const result = await sendPush(client.delivery, event);
        client.lastDelivery = { ok: true, channel: 'push', provider: result.provider, at: new Date().toISOString() };
        save();
        return { delivered: true, channel: 'push', provider: result.provider };
      } catch (error) {
        client.lastDelivery = { ok: false, channel: 'push', error: safeError(error), at: new Date().toISOString() };
        save();
        return { delivered: false, reason: 'push-failed', error: safeError(error) };
      }
    }
    return { delivered: false, reason: 'no-delivery-route' };
  }

  const tracker = createRoundTracker({ state, save, getHostName: () => state.hostName, route, presenceTtlMs, replayWindowMs });

  function onHello(peer, message) {
    if (message.protocolVersion !== PROTOCOL_VERSION || !message.clientId) return peer.close();
    if (message.expectedHostId && message.expectedHostId !== state.hostId) return peer.close();
    const client = ensureClient(state, message.clientId, {
      clientName: message.clientName || undefined,
      platform: message.platform || 'unknown',
      appVersion: message.appVersion || 'unknown',
      lastSeen: new Date().toISOString(),
    });
    // Host-side rename wins over a stale reconnect hello. Client names only sync
    // after the Host UI changes them, so reconnecting does not undo that action.
    if (!client.nameRevision || client.nameRevision.issuer === client.clientId) {
      client.clientName = message.clientName || client.clientName;
    }
    peers.set(client.clientId, peer);
    save();
    peer.clientId = client.clientId;
    peer.send({ type: 'welcome', ...discovery(), hostTime: new Date().toISOString(), clientName: client.clientName });
    for (const pending of Object.values(state.pendingEvents[client.clientId] || {})) {
      if (Date.now() - pending.createdAt <= replayWindowMs) peer.send(pending.event);
    }
  }

  function onPeerMessage(peer, message) {
    if (message?.type === 'hello') return onHello(peer, message);
    if (!peer.clientId) return peer.close();
    const client = ensureClient(state, peer.clientId, { lastSeen: new Date().toISOString() });
    if (message.type === 'presence') tracker.setPresence(peer.clientId, {
      foreground: Boolean(message.foreground), visible: Boolean(message.visible), activeSessionId: message.activeSessionId || null,
    });
    else if (message.type === 'ack' && message.eventId) {
      delete state.pendingEvents[peer.clientId]?.[message.eventId];
      save();
    } else if (message.type === 'setDelivery' && message.delivery) {
      updateDelivery(peer.clientId, message.delivery);
    } else if (message.type === 'claimPrompt') {
      tracker.claim({ ...message, clientId: peer.clientId });
    }
    client.lastSeen = new Date().toISOString();
    save();
  }

  function updateDelivery(clientId, input) {
    const client = ensureClient(state, clientId);
    const mode = ['ws', 'push', 'fallback'].includes(input.mode) ? input.mode : 'ws';
    const provider = ['bark', 'webhook'].includes(input.provider) ? input.provider : 'webhook';
    client.delivery = {
      ...client.delivery,
      mode,
      provider,
      endpoint: typeof input.endpoint === 'string' ? input.endpoint.slice(0, 2048) : client.delivery.endpoint,
      token: typeof input.token === 'string' && input.token ? input.token.slice(0, 4096) : client.delivery.token,
      chatId: typeof input.chatId === 'string' ? input.chatId.slice(0, 256) : client.delivery.chatId,
      headers: sanitizeHeaders(input.headers || client.delivery.headers),
      bodyTemplate: typeof input.bodyTemplate === 'string' ? input.bodyTemplate.slice(0, 16_384) : client.delivery.bodyTemplate,
    };
    save();
    sendToPeer(clientId, { type: 'delivery-updated', clientId, delivery: publicDelivery(client.delivery) });
    return client;
  }

  async function onRequest(request, response, next) {
    const url = parseUrl(request);
    if (!url.pathname.startsWith(PREFIX)) return typeof next === 'function' ? next() : text(response, 404, 'not found');
    try {
      const suffix = url.pathname.slice(PREFIX.length) || '/';
      if (request.method === 'GET' && (suffix === '/discover' || suffix === '/discovery')) return json(response, 200, discovery());
      if (request.method === 'GET' && suffix === '/health') return json(response, 200, { ok: true, ...discovery() });
      if (request.method === 'GET' && suffix === '/state') return json(response, 200, stateView(url.searchParams.get('clientId')));
      const body = await readBody(request);
      if (request.method !== 'POST') return text(response, 405, 'method not allowed');
      if (suffix === '/claim') {
        const result = tracker.claim(body);
        ensureClient(state, body.clientId);
        return json(response, 200, { ok: true, claim: result });
      }
      if (suffix === '/presence') {
        const { clientId, foreground, visible, activeSessionId } = body;
        if (typeof clientId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(clientId)) throw new Error('invalid clientId');
        const lastSeen = new Date().toISOString();
        if (browserClientId.test(clientId)) {
          const client = ensureClient(state, clientId, { platform: 'browser', lastSeen });
          if (!client.nameRevision && client.clientName === `设备-${clientId.slice(0, 6)}`) client.clientName = `Browser ${clientId.slice(-6)}`;
        } else if (Object.hasOwn(state.clients, clientId)) {
          state.clients[clientId].lastSeen = lastSeen;
        }
        tracker.setPresence(clientId, {
          foreground: foreground === true, visible: visible === true,
          activeSessionId: typeof activeSessionId === 'string' ? activeSessionId.slice(0, 128) : null,
        });
        return json(response, 200, { ok: true });
      }
      if (suffix === '/delivery') { const client = updateDelivery(body.clientId, body.delivery || body); return json(response, 200, { ok: true, delivery: publicDelivery(client.delivery) }); }
      if (suffix === '/ack') { delete state.pendingEvents[body.clientId]?.[body.eventId]; save(); return json(response, 200, { ok: true }); }
      if (suffix === '/host/name') {
        if (typeof body.hostName !== 'string' || !body.hostName.trim()) throw new Error('hostName is required');
        state.hostName = body.hostName.trim().slice(0, 128); save();
        for (const peer of peers.values()) peer.send({ type: 'host-updated', hostId: state.hostId, hostName: state.hostName });
        return json(response, 200, { ok: true, hostName: state.hostName });
      }
      const clientName = suffix.match(/^\/clients\/([^/]+)\/name$/);
      if (clientName) {
        const client = ensureClient(state, decodeURIComponent(clientName[1]));
        if (typeof body.clientName !== 'string' || !body.clientName.trim()) throw new Error('clientName is required');
        client.clientName = body.clientName.trim().slice(0, 128);
        client.nameRevision = { counter: (client.nameRevision?.counter || 0) + 1, issuer: state.hostId };
        save();
        for (const peer of peers.values()) peer.send({ type: 'client-updated', clientId: client.clientId, clientName: client.clientName, nameRevision: client.nameRevision });
        return json(response, 200, { ok: true, client: publicClient(client) });
      }
      if (suffix === '/test-notification') {
        const client = ensureClient(state, body.clientId);
        const event = { protocolVersion: PROTOCOL_VERSION, type: 'needs-attention', eventId: `test:${Date.now()}`, hostId: state.hostId, hostName: state.hostName, sessionId: body.sessionId || 'test', roundId: 'test', sessionTitle: 'DSH 测试通知', time: new Date().toISOString() };
        const result = await sendPush(client.delivery, event);
        client.lastDelivery = { ok: true, channel: 'push', provider: result.provider, at: new Date().toISOString() }; save();
        return json(response, 200, { ok: true, provider: result.provider });
      }
      return text(response, 404, 'not found');
    } catch (error) {
      return json(response, 400, { ok: false, error: safeError(error) });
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

  async function settleAfterIdle(agent) {
    try { if (typeof agent?.whenIdle === 'function') await agent.whenIdle(); } catch {}
    tracker.finish(agent, 'completed');
  }

  function statusChanged(payload) {
    if (payload?.status === 'idle') void settleAfterIdle(payload?.agent);
  }

  function agentError(payload) { tracker.scheduleFinish(payload?.agent, 'error'); }

  function sessionEvent(session, event) {
    if (event?.type === 'user/message') {
      const message = event.data;
      if (message?.source?.kind === 'user' && message?.source?.rpcId) tracker.startFromMessage({ id: session.id, session }, message);
    }
    if (event?.type === 'turn/end') {
      const kind = event.data?.reason?.kind;
      if (kind && ['completed', 'error', 'max-tokens', 'blocked', 'interrupted', 'aborted'].includes(kind)) tracker.scheduleFinish({ id: session.id, session }, kind);
    }
  }

  function approvalRequest(request, next) {
    tracker.attention(this?.agent || request?.agent, request, 'approval');
    return next();
  }

  function questionRequest(request, next) {
    tracker.attention(this?.agent || request?.agent, request, 'question');
    return next();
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

  let registeredWebServer = false;
  try {
    if (ctx.webServer?.register && ctx.webServer?.registerUpgrade) {
      disposers.push(ctx.webServer.register({ kind: 'prefix', path: PREFIX, auth: 'required', handler: onRequest }));
      disposers.push(ctx.webServer.registerUpgrade({ path: `${PREFIX}/ws`, auth: 'required', handler: onUpgrade }));
      registeredWebServer = true;
    }
  } catch (error) { console.warn('[dsh-client-bridge] WebServer route registration failed', error?.message || error); }
  for (const [event, listener] of [['agent/inbox/inserted', inboxInserted], ['agent/status', statusChanged], ['agent/error', agentError], ['session/event', sessionEvent], ['approval/request', approvalRequest], ['user-questions/request', questionRequest]]) {
    try { disposers.push(ctx.on(event, listener)); } catch (error) { console.warn(`[dsh-client-bridge] listener ${event} unavailable`, error?.message || error); }
  }
  if (!registeredWebServer) {
    for (const [event, listener] of [['webserver/request', onRequest], ['webserver/upgrade', onUpgrade]]) {
      try { disposers.push(ctx.on(event, listener)); } catch (error) { console.warn(`[dsh-client-bridge] listener ${event} unavailable`, error?.message || error); }
    }
  }

  return () => {
    for (const dispose of disposers) { try { dispose?.(); } catch {} }
    clearInterval(addressTimer);
    udpStop();
    for (const peer of peers.values()) peer.close();
    peers.clear();
  };
}
