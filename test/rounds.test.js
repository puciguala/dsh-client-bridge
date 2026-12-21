import assert from 'node:assert/strict';
import { initialState } from '../model.js';
import { createRoundTracker } from '../rounds.js';

const state = initialState();
state.hostId = 'host-1';
state.clients['client-a'] = { clientId: 'client-a', presence: { foreground: false, visible: false, receivedAt: 0 } };
const sent = [];
const tracker = createRoundTracker({ state, save() {}, now: () => 1000, getHostName: () => 'Host', route: (clientId, event) => sent.push({ clientId, event }), presenceTtlMs: 15000, replayWindowMs: 30000 });

tracker.claim({ sessionId: 'session-1', requestId: 'request-1', clientId: 'client-a' });
const first = tracker.startFromMessage({ id: 'session-1', session: { id: 'session-1', header: { title: '测试', origin: 'user' } } }, { sessionId: 'session-1', source: { kind: 'user', rpcId: 'request-1' } });
const second = tracker.startFromMessage({ id: 'session-1', session: { id: 'session-1', header: { title: '测试', origin: 'user' } } }, { sessionId: 'session-1', source: { kind: 'user', rpcId: 'request-2' } });
assert.equal(first.ownerClientId, 'client-a');
assert.equal(second.roundId, first.roundId);
tracker.finish({ id: 'session-1', session: { id: 'session-1' } }, 'completed');
assert.equal(sent.length, 1);
assert.equal(sent[0].event.eventId, `${first.roundId}:finished`);
assert.equal(state.rounds['session-1'], undefined);
console.log('round ownership test passed');
