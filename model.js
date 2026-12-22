import os from 'node:os';
import crypto from 'node:crypto';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_HTTP_PORT = 3081;
export const DEFAULT_DISCOVERY_PORT = 3082;
export const DEFAULT_PRESENCE_TTL_MS = 15_000;
export const DEFAULT_REPLAY_WINDOW_MS = 30_000;
export const MAPPING_TTL_MS = 24 * 60 * 60 * 1000;

export function newId() { return crypto.randomUUID(); }

export function initialState() {
  return {
    protocolVersion: PROTOCOL_VERSION,
    hostId: newId(),
    hostName: os.hostname() || 'DSH Host',
    clients: {},
    rounds: {},
    settledWaiting: {},
    pendingClaims: {},
    pendingEvents: {},
    interactions: {},
    lastLanAddresses: [],
  };
}

export function normalizeState(input) {
  const base = initialState();
  const state = { ...base, ...(input || {}) };
  state.protocolVersion = PROTOCOL_VERSION;
  state.clients = Object.assign(Object.create(null), input?.clients);
  for (const client of Object.values(state.clients)) {
    if (!client || typeof client !== 'object') continue;
    delete client.lastSeen;
    delete client.presence;
  }
  state.rounds = Object.assign(Object.create(null), input?.rounds);
  state.settledWaiting = { ...(input?.settledWaiting || {}) };
  state.pendingClaims = { ...(input?.pendingClaims || {}) };
  state.pendingEvents = Object.assign(Object.create(null), input?.pendingEvents);
  state.interactions = { ...(input?.interactions || {}) };
  state.lastLanAddresses = Array.isArray(input?.lastLanAddresses) ? input.lastLanAddresses : [];
  return state;
}

export function ensureClient(state, clientId, patch = {}) {
  if (!clientId) return undefined;
  const current = (Object.hasOwn(state.clients, clientId) && state.clients[clientId]) || {
    clientId,
    clientName: patch.clientName || `设备-${clientId.slice(0, 6)}`,
    platform: patch.platform || 'unknown',
    appVersion: patch.appVersion || 'unknown',
    delivery: defaultDelivery(),
    lastDelivery: null,
  };
  return state.clients[clientId] = Object.assign(current, patch, { clientId });
}

export function defaultDelivery() {
  return { mode: 'ws', provider: 'bark', endpoint: '', token: '', chatId: '', headers: {}, bodyTemplate: '', sounds: notificationSounds() };
}

export function notificationSounds(input, previous = { completed: false, attention: true, error: true }) {
  return Object.fromEntries(['completed', 'attention', 'error'].map((scene) => [scene, typeof input?.[scene] === 'boolean' ? input[scene] : previous[scene]]));
}

export function publicDelivery(delivery = {}) {
  let endpointLabel = '';
  try {
    const parsed = delivery.endpoint ? new URL(delivery.endpoint) : null;
    endpointLabel = parsed ? `${parsed.origin}${parsed.pathname && parsed.pathname !== '/' ? '/••••' : ''}` : '';
  } catch { endpointLabel = delivery.endpoint ? '已配置地址' : ''; }
  return {
    mode: delivery.mode || 'ws',
    provider: delivery.provider || '',
    endpointLabel,
    chatId: delivery.chatId || '',
    hasToken: Boolean(delivery.token),
    hasHeaders: Object.keys(delivery.headers || {}).length > 0,
    bodyTemplate: delivery.bodyTemplate || '',
    sounds: notificationSounds(delivery.sounds),
  };
}

export function publicDiscovery(state, lanAddresses, tcpPort = DEFAULT_HTTP_PORT) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    hostId: state.hostId,
    hostName: state.hostName,
    tcpPort,
    lanAddresses: Array.isArray(lanAddresses) ? lanAddresses : [],
  };
}
