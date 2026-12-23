import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const storage = new Map();
function start(url, localStorage = { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) }, uiWorkspace = null, native = false, waitForWorkspace = false) {
  const registrations = [];
  const requests = [];
  const disposers = [];
  const dictionaries = new Map();
  const timers = new Set();
  const events = new EventTarget();
  let render;
  let hook;
  let attachWorkspace;
  let removalResponse;
  const states = new Map();
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hook++;
      const value = states.has(index) ? states.get(index) : initial;
      return [value, (next) => states.set(index, typeof next === 'function' ? next(value) : next)];
    },
    useEffect() {},
    useId: () => 'fixture-description',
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
      inject: uiWorkspace ? (names, callback) => {
        assert.equal(names.length, 1);
        assert.equal(names[0], 'uiWorkspace');
        attachWorkspace = () => callback({ uiWorkspace });
        if (!waitForWorkspace) attachWorkspace();
      } : undefined,
    }) },
    URL, URLSearchParams, AbortSignal, crypto: webcrypto, localStorage, location: new URL(url), __DSH_SHELL__: native,
    fetch: async (path, init) => {
      const action = init.headers?.['x-dsh-bridge-action'];
      const body = JSON.parse(init.body);
      requests.push({ path, body, ...(action && { action }) });
      if (action === 'remove-client' && removalResponse) {
        const pending = removalResponse;
        removalResponse = undefined;
        return pending;
      }
      const saved = path === '/_dsh-bridge/delivery' && { delivery: { ...states.get(0).client.delivery, ...body.delivery } };
      return { ok: true, json: async () => ({ ok: true, ...saved }) };
    },
    document: Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false }),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    setInterval: (callback) => { timers.add(callback); return callback; },
    clearInterval: (callback) => timers.delete(callback),
  };
  scope.window = scope;
  runInNewContext(source, scope);
  assert.deepEqual(registrations, native ? [] : ['settings.section']);
  return { requests, timers, events, controls(type, delivery, state) {
    hook = 0;
    if (state) states.set(0, state);
    else if (delivery) states.set(0, { host: { hostName: 'Host' }, client: { clientName: 'Client', delivery } });
    const panel = render();
    function controls(node) {
      if (Array.isArray(node)) return node.flatMap(controls);
      if (node?.type === type) return [node];
      return node?.children ? controls(node.children) : [];
    }
    return controls(panel.type(panel.props));
  }, buttons(delivery, state) {
    return Object.fromEntries(this.controls('button', delivery, state).map(({ children, props }) => [children[0], props]));
  }, respondToRemoval(response) {
    removalResponse = response;
  }, identify(clientId) {
    scope.__DSH_CLIENT_ID__ = clientId;
    scope.__DSH_CLIENT_MODE__ = 'client';
    events.dispatchEvent(new Event('dsh-shell-identity'));
    assert.deepEqual(registrations, ['settings.section']);
  }, openFromNotification(sessionId) {
    return scope.__DSH_BRIDGE_OPEN_SESSION__?.(sessionId);
  }, attachWorkspace() {
    attachWorkspace();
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
assert.equal(first.controls('span').find(({ props }) => props?.className === 'dsh-bridge-badge').children[0], '浏览器客户端');
first.stop();

const reloaded = start(http);
assert.equal(reloaded.requests[0].body.clientId, id);
reloaded.stop();
const tauri = start(`${http}/?dshClientId=tauri-1&dshClientMode=client`);
assert.equal(tauri.requests[0].body.clientId, 'tauri-1');
assert.equal(tauri.controls('span').find(({ props }) => props?.className === 'dsh-bridge-badge').children[0], '客户端');
const nativeTests = tauri.buttons({ mode: 'ws' });
assert.equal(nativeTests['测试应用内通知'].disabled, false);
assert.equal(tauri.controls('textarea').length, 0);
await nativeTests['测试应用内通知'].onClick();
assert.deepEqual(tauri.requests.at(-1), { path: '/_dsh-bridge/test-notification', body: { clientId: 'tauri-1', channel: 'ws', scene: 'attention' } });
const externalTests = tauri.buttons({ mode: 'push', provider: 'dingtalk', endpointLabel: 'https://oapi.dingtalk.com/••••' });
assert.ok(externalTests['测试外部推送']);
assert.equal(externalTests['测试应用内通知'], undefined);
tauri.stop();
for (const provider of ['dingtalk', 'webhook']) {
  const settings = start(http);
  const originalBody = '{"text":"{{summary}}"}';
  const delivery = { mode: 'push', provider, endpointLabel: 'https://example.test', messageTemplate: '原正文 {{summary}}', ...(provider === 'webhook' && { bodyTemplate: originalBody }) };
  const field = (name, initial) => settings.controls('label', initial).find(({ children }) => children[0] === name).children[1].props;
  const message = (initial) => field('消息正文模板（纯文本，可选）', initial);
  const template = '通知 {{type}}\n{{sessionTitle}} {{summary}}';
  assert.equal(message(delivery).value, delivery.messageTemplate);
  assert.equal(message().placeholder, 'DSH {{title}}\n{{summary}}');
  assert.equal(message().maxLength, 4096);
  const warnsAboutJson = () => settings.controls('p').some(({ props, children }) => props?.role === 'status' && children[0].startsWith('当前 JSON 模板不会发送'));
  assert.equal(warnsAboutJson(), provider === 'webhook');
  settings.buttons()['填入默认正文'].onClick();
  assert.equal(message().value, message().placeholder);
  message().onChange({ target: { value: template } });
  assert.equal(settings.buttons()['测试外部推送'].disabled, true);
  await settings.buttons()['保存通知设置'].onClick();
  assert.deepEqual(settings.requests.at(-1), { path: '/_dsh-bridge/delivery', body: { clientId: id, delivery: { mode: 'push', provider, messageTemplate: template } } });
  assert.equal(message().value, template);
  assert.equal(settings.buttons()['测试外部推送'].disabled, false);
  await settings.buttons()['测试外部推送'].onClick();
  assert.deepEqual(settings.requests.at(-1), { path: '/_dsh-bridge/test-notification', body: { clientId: id } });
  message().onChange({ target: { value: '' } });
  await settings.buttons()['保存通知设置'].onClick();
  assert.deepEqual(settings.requests.at(-1), { path: '/_dsh-bridge/delivery', body: { clientId: id, delivery: { mode: 'push', provider, messageTemplate: '' } } });
  assert.equal(message().value, '');
  assert.equal(warnsAboutJson(), false);
  if (provider === 'webhook') assert.equal(field('高级：Webhook 请求体模板（JSON，可选）').value, originalBody);
  settings.stop();
}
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
assert.equal(browserQuery.openFromNotification('another-session'), undefined);
browserQuery.stop();
const nativeWorkspace = start(`${http}/`, undefined, workspace, true);
assert.equal(nativeWorkspace.openFromNotification('before-identity'), undefined);
nativeWorkspace.identify('tauri-1');
assert.equal(nativeWorkspace.openFromNotification(''), false);
assert.equal(nativeWorkspace.openFromNotification('from-notification'), true);
assert.equal(opened.at(-1), 'from-notification');
selection.notify();
assert.equal(nativeWorkspace.requests.at(-1).body.activeSessionId, 'from-notification');
nativeWorkspace.stop();
assert.equal(nativeWorkspace.openFromNotification('after-dispose'), undefined);
assert.equal(selection.listeners.size, 0);
const pendingWorkspace = start(`${http}/?dshOpenSession=old-cold-target`, undefined, workspace, true, true);
pendingWorkspace.identify('tauri-1');
assert.equal(pendingWorkspace.openFromNotification('first-tap'), true);
assert.equal(pendingWorkspace.openFromNotification('second-tap'), true);
pendingWorkspace.attachWorkspace();
assert.deepEqual(opened.slice(2), ['from-notification', 'second-tap']);
pendingWorkspace.stop();
for (const host of ['http://127.0.0.1:3081', 'http://localhost:3081', 'http://[::1]:3081', `${http}/?dshClientMode=host`]) {
  const local = start(host);
  assert.equal(local.requests.length, 0);
  local.stop();
}
const operator = start('dsh-app://app/');
const phoneId = 'registered-phone-01';
const registered = { host: { hostName: 'Host' }, clients: [{ clientId: 'remote', clientName: 'Remote' }, { clientId: phoneId, clientName: 'Phone' }] };
const managed = { ...registered, canManageClients: true };
const removeButtons = (state) => operator.controls('button', undefined, state).filter(({ props }) => props['aria-expanded'] !== undefined).map(({ props }) => props);
assert.deepEqual(removeButtons(registered), [], 'a Host-shaped page without the mark cannot remove a client');
const [removeRemote, removePhone] = removeButtons(managed);
removeRemote.onClick();
assert.deepEqual(operator.controls('h4').map(({ children }) => children[0]), ['移除此客户端？']);
assert.equal(operator.buttons()['确认移除']['aria-describedby'], 'fixture-description');
let focused = 0;
const currentTarget = { closest: () => ({ querySelector: () => ({ focus: () => { focused++; } }) }) };
operator.buttons()['取消'].onClick({ currentTarget });
assert.equal(focused, 1, 'cancel returns focus to the row trigger');
assert.equal(operator.buttons()['确认移除'], undefined);
assert.deepEqual(operator.requests, [], 'opening and canceling must not remove a client');
removePhone.onClick();
assert.ok(operator.controls('code').some(({ children }) => children[0] === phoneId));
removeButtons({ ...managed, clients: [managed.clients[0]] });
assert.deepEqual(removeButtons(managed).map((props) => props['aria-expanded']), [false, false], 'a re-registered client must not reopen an old confirmation');

removeRemote.onClick();
removePhone.onClick();
assert.deepEqual(removeButtons().map((props) => props['aria-expanded']), [false, true]);
const pending = Promise.withResolvers();
operator.respondToRemoval(pending.promise);
const removal = operator.buttons()['确认移除'].onClick();
assert.ok(operator.controls('span').some(({ props, children }) => props?.role === 'status' && children[0] === '正在移除…'));
assert.equal(operator.buttons()['确认移除'].disabled, true);
assert.equal(operator.buttons()['取消'].disabled, true);
pending.resolve({ ok: false, json: async () => ({ error: 'fixture refused removal' }) });
await removal;
assert.equal(operator.controls('p').find(({ props }) => props?.role === 'alert').children[0], 'fixture refused removal');
assert.equal(operator.buttons()['确认移除'].disabled, false);
await operator.buttons()['确认移除'].onClick();
assert.deepEqual(operator.requests, Array(2).fill({ path: `/_dsh-bridge/clients/${phoneId}/remove`, body: {}, action: 'remove-client' }));
assert.deepEqual(removeButtons().map((props) => props['aria-label']), ['移除 · Remote']);
assert.equal(operator.buttons()['确认移除'], undefined);
assert.ok(operator.controls('p').some(({ props, children }) => props?.role === 'status' && children[0].startsWith('已移除客户端记录')));
operator.stop();
const blockedStorage = start(http, { getItem() { throw new Error('blocked'); } });
assert.equal(blockedStorage.requests.length, 0);
blockedStorage.stop();
console.log('bridge client lifecycle test passed');
