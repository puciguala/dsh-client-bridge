import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const storage = new Map();
function start(url, localStorage = { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) }, uiWorkspace = null, native = false) {
  const registrations = [];
  const requests = [];
  const disposers = [];
  const dictionaries = new Map();
  const timers = new Set();
  const events = new EventTarget();
  let render;
  let hook;
  let savedState;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [hook++ === 0 ? savedState : initial, () => {}],
    useEffect() {},
  };
  const scope = {
    __ModuleLoader__: { load: ({ factory }) => factory(() => React).apply({
      locale: {
        register: (id, dict) => { dictionaries.set(id, dict); return () => dictionaries.delete(id); },
        bind: (id) => (key) => dictionaries.get(id).zh[key],
      },
      slots: {
        inject: (name, register) => { register(); return () => registrations.splice(registrations.indexOf(name), 1); },
        register: ({ name, id, label }, view) => {
          assert.equal(id, 'dsh-client-bridge');
          assert.equal(label(), '桥接管理');
          registrations.push(name);
          render = view;
        },
      },
      effect: (effect) => disposers.push(effect()),
      inject: uiWorkspace ? (names, callback) => { assert.equal(names.length, 1); assert.equal(names[0], 'uiWorkspace'); callback({ uiWorkspace }); } : undefined,
    }) },
    URL, URLSearchParams, AbortSignal, crypto: webcrypto, localStorage, location: new URL(url), __DSH_SHELL__: native,
    fetch: async (path, init) => { requests.push({ path, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ ok: true }) }; },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false }),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    setInterval: (callback) => { timers.add(callback); return callback; },
    clearInterval: (callback) => timers.delete(callback),
  };
  scope.window = scope;
  runInNewContext(source, scope);
  assert.deepEqual(registrations, native ? [] : ['settings.section']);
  return { requests, timers, events, buttons(delivery) {
    hook = 0;
    savedState = { host: { hostName: 'Host' }, client: { clientName: 'Client', delivery } };
    const panel = render();
    function buttons(node) {
      if (Array.isArray(node)) return node.flatMap(buttons);
      if (node?.type === 'button') return [[node.children[0], node.props]];
      return node?.children ? buttons(node.children) : [];
    }
    return Object.fromEntries(buttons(panel.type(panel.props)));
  }, identify(clientId) {
    scope.__DSH_CLIENT_ID__ = clientId;
    scope.__DSH_CLIENT_MODE__ = 'client';
    events.dispatchEvent(new Event('dsh-shell-identity'));
    assert.deepEqual(registrations, ['settings.section']);
  }, async prompt(path = 'api/session/prompt', content = [{ type: 'text', text: 'test' }]) {
    await scope.fetch(path, { method: 'POST', body: JSON.stringify({ type: 'client-request', method: 'session/prompt', rpcId: 'wire-id', payload: { args: { request: { requestId: 'request', sessionId: 'session', mode: 'queue', content } } } }) });
  }, stop() {
    for (const dispose of disposers) dispose();
    const count = requests.length;
    events.dispatchEvent(new Event('focus'));
    scope.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(requests.length, count);
    assert.equal(timers.size, 0);
    assert.equal(registrations.length, 0);
    assert.equal(dictionaries.size, 0);
  } };
}

const http = 'http://192.168.31.238:3081';
const first = start(http);
assert.equal(first.requests[0].path, '/_dsh-bridge/presence');
const id = first.requests[0].body.clientId;
assert.match(id, /^browser-[a-f0-9]{32}$/);
assert.equal(first.requests[0].body.foreground, false);
assert.equal(first.timers.size, 1);
first.events.dispatchEvent(new Event('focus'));
assert.equal(first.requests.length, 2);
const browserTests = first.buttons({ mode: 'push', endpointLabel: 'https://example.test' });
assert.ok(browserTests['测试外部推送']);
assert.equal(browserTests['测试应用内通知'], undefined);
first.stop();

const reloaded = start(http);
assert.equal(reloaded.requests[0].body.clientId, id);
reloaded.stop();
const tauri = start(`${http}/?dshClientId=tauri-1&dshClientMode=client`);
assert.equal(tauri.requests[0].body.clientId, 'tauri-1');
const nativeTests = tauri.buttons({ mode: 'ws' });
assert.equal(nativeTests['测试应用内通知'].disabled, false);
await nativeTests['测试应用内通知'].onClick();
assert.deepEqual(tauri.requests.at(-1), { path: '/_dsh-bridge/test-notification', body: { clientId: 'tauri-1', channel: 'ws', scene: 'attention' } });
tauri.stop();
for (const origin of [http, 'http://100.98.236.52:3081']) {
  // DSH authentication redirects to / without preserving the original URL parameters.
  const paired = start(`${origin}/`, undefined, null, true);
  assert.equal(paired.requests.length, 0, 'never register a Browser while waiting for the shell');
  paired.identify('tauri-1');
  paired.identify('tauri-1');
  assert.equal(paired.requests.length, 1);
  assert.equal(paired.requests[0].body.clientId, 'tauri-1');
  await paired.prompt('https://another.example/api/session/prompt');
  await paired.prompt('api/session/prompt', []);
  await paired.prompt();
  assert.deepEqual(paired.requests.filter(({ path }) => path === '/_dsh-bridge/claim'), [{ path: '/_dsh-bridge/claim', body: { sessionId: 'session', requestId: 'request', clientId: 'tauri-1' } }]);
  paired.stop();
}
const opened = [];
const selection = {
  value: 'restored-session',
  getSnapshot() { return { sessionId: this.value }; },
  listeners: new Set(),
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); },
  notify() { for (const listener of this.listeners) listener(); },
};
const workspace = {
  selection,
  openSession(id) {
    opened.push(id);
    if (opened.length > 1) selection.value = id;
  },
};
const deepLink = start(`${http}/?dshClientId=tauri-1&dshClientMode=client&dshOpenSession=native-session`, undefined, workspace);
assert.deepEqual(opened, ['native-session']);
selection.value = 'restored-session';
selection.notify();
assert.deepEqual(opened, ['native-session', 'native-session']);
deepLink.stop();
const browserQuery = start(`${http}/?dshOpenSession=must-not-open`);
assert.equal(opened.length, 2);
browserQuery.stop();
for (const host of ['http://127.0.0.1:3081', 'http://localhost:3081', 'http://[::1]:3081', `${http}/?dshClientMode=host`]) {
  const local = start(host);
  assert.equal(local.requests.length, 0);
  local.stop();
}
const blockedStorage = start(http, { getItem() { throw new Error('blocked'); } });
assert.equal(blockedStorage.requests.length, 0);
blockedStorage.stop();
console.log('bridge client lifecycle test passed');
