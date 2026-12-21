import assert from 'node:assert/strict';
import { initialState, MAPPING_TTL_MS } from '../model.js';
import { createRoundTracker } from '../rounds.js';

const state = initialState();
state.hostId = 'host-1';
const sent = [];
let now = 1000;
const tracker = createRoundTracker({ state, save() {}, now: () => now, getHostName: () => 'Host', route: (clientId, event) => sent.push({ clientId, event }) });

tracker.claim({ sessionId: 'session-1', requestId: 'request-1', clientId: 'client-a' });
const first = tracker.startFromMessage({ id: 'session-1', session: { id: 'session-1', header: { title: '测试', origin: 'user' } } }, { sessionId: 'session-1', source: { kind: 'user', rpcId: 'request-1' } });
const second = tracker.startFromMessage({ id: 'session-1', session: { id: 'session-1', header: { title: '测试', origin: 'user' } } }, { sessionId: 'session-1', source: { kind: 'user', rpcId: 'request-2' } });
assert.equal(first.ownerClientId, 'client-a');
assert.equal(second.roundId, first.roundId);
tracker.finish({ id: 'session-1', session: { id: 'session-1' } }, 'completed');
assert.equal(sent.length, 1);
assert.equal(sent[0].event.eventId, `${first.roundId}:finished`);
assert.equal(state.rounds['session-1'], undefined);
const late = { id: 'late' };
const lateRound = tracker.startFromMessage(late, { source: { rpcId: 'rpc' } });
tracker.finish(late);
assert.ok(state.settledWaiting[lateRound.roundId]);
tracker.claim({ sessionId: late.id, requestId: 'rpc', clientId: 'client-a' });
assert.equal(sent[1].event.roundId, lateRound.roundId);
assert.deepEqual(state.pendingClaims, {});
assert.deepEqual(state.settledWaiting, {});

const unfinished = { id: 'unfinished' };
tracker.startFromMessage(unfinished, {});
now += MAPPING_TTL_MS - 1;
assert.equal(tracker.pruneExpired(), false);
now += 1;
assert.equal(tracker.pruneExpired(), true);
assert.deepEqual(state.rounds, {});
console.log('round ownership test passed');
