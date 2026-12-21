import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const registrations = [];
const requests = [];
const disposers = [];
const dictionaries = new Map();
const timers = new Set();
const events = new EventTarget();
const fetch = async (url) => { requests.push(url); };
const scope = {
  __ModuleLoader__: { load: ({ factory }) => factory(() => ({})).apply({
    locale: {
      register: (id, dict) => { dictionaries.set(id, dict); return () => dictionaries.delete(id); },
      bind: (id) => (key) => dictionaries.get(id).zh[key],
    },
    slots: {
      inject: (name, register) => { register(); return () => registrations.splice(registrations.indexOf(name), 1); },
      register: ({ name, id, label }) => {
        assert.equal(id, 'dsh-client-bridge');
        assert.equal(label(), '桥接管理');
        registrations.push(name);
      },
    },
    effect: (effect) => disposers.push(effect()),
  }) },
  URLSearchParams,
  fetch,
  location: { search: '?dshClientId=client-1', pathname: '/' },
  document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  setInterval: (callback) => { timers.add(callback); return callback; },
  clearInterval: (callback) => timers.delete(callback),
};
scope.window = scope;
runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), scope);

assert.deepEqual(registrations, ['settings.section']);
assert.deepEqual(requests, ['/_dsh-bridge/presence']);
assert.equal(timers.size, 1);
events.dispatchEvent(new Event('focus'));
assert.equal(requests.length, 2);

for (const dispose of disposers) dispose();
events.dispatchEvent(new Event('focus'));
scope.document.dispatchEvent(new Event('visibilitychange'));
assert.equal(requests.length, 2);
assert.equal(timers.size, 0);
assert.equal(registrations.length, 0);
assert.equal(dictionaries.size, 0);
console.log('bridge client lifecycle test passed');
