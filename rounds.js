import { newId, PROTOCOL_VERSION } from './model.js';

const CLAIM_TTL_MS = 20_000;

function getSourceRpcId(message) {
  return message?.source?.rpcId || message?.source?.requestId || message?.rpcId || message?.requestId || null;
}

function claimKey(sessionId, requestId) { return `${sessionId}:${requestId}`; }

function getSessionId(agent, message) {
  return agent?.session?.id || agent?.id || message?.sessionId || null;
}

function getOrigin(agent) {
  return agent?.session?.header?.origin || agent?.session?.header?.source || null;
}

function titleOf(session) {
  return session?.header?.title || session?.title || session?.summary?.title || 'DSH 会话';
}

export function createRoundTracker({ state, save, now = () => Date.now(), getHostName, route, presenceTtlMs, replayWindowMs }) {
  const scheduled = new Map();
  const scheduledResults = new Map();

  function pruneClaims() {
    const cutoff = now() - CLAIM_TTL_MS;
    for (const [requestId, claim] of Object.entries(state.pendingClaims)) {
      if (claim.createdAt < cutoff) delete state.pendingClaims[requestId];
    }
  }

  function claim({ sessionId, requestId, clientId }) {
    pruneClaims();
    if (!sessionId || !requestId || !clientId) throw new Error('sessionId, requestId and clientId are required');
    const key = claimKey(sessionId, requestId);
    const previous = state.pendingClaims[key];
    if (previous && previous.clientId && previous.clientId !== clientId) {
      state.pendingClaims[key] = { sessionId, requestId, clientId: null, conflict: true, createdAt: now() };
    } else {
      state.pendingClaims[key] = { sessionId, requestId, clientId, createdAt: previous?.createdAt || now() };
    }
    const active = state.rounds[sessionId];
    if (active && !active.ownerClientId && active.ownerPending && active.firstRequestId === requestId && state.pendingClaims[key].clientId) {
      active.ownerClientId = state.pendingClaims[key].clientId;
      active.ownerPending = false;
    }
    for (const [roundId, waiting] of Object.entries(state.settledWaiting || {})) {
      if (waiting.deadline > now() && waiting.round.sessionId === sessionId && waiting.round.firstRequestId === requestId && state.pendingClaims[key].clientId) {
        const event = buildEvent(waiting.round, 'round-finished', { result: waiting.result });
        route(state.pendingClaims[key].clientId, event);
        delete state.settledWaiting[roundId];
      } else if (waiting.deadline <= now()) delete state.settledWaiting[roundId];
    }
    save();
    return state.pendingClaims[key];
  }

  function activeRound(sessionId) { return state.rounds[sessionId]; }

  function startFromMessage(agent, message) {
    const sessionId = getSessionId(agent, message);
    if (!sessionId || getOrigin(agent) === 'subagent') return undefined;
    const requestId = getSourceRpcId(message);
    const claimRecord = requestId ? state.pendingClaims[claimKey(sessionId, requestId)] : undefined;
    const existing = activeRound(sessionId);
    if (existing) {
      existing.lastInputAt = now();
      existing.pendingInputs = Math.max(0, (existing.pendingInputs || 0) + 1);
      save();
      return existing;
    }
    const round = {
      roundId: newId(),
      sessionId,
      ownerClientId: claimRecord?.clientId || null,
      startedAt: new Date(now()).toISOString(),
      lastInputAt: now(),
      pendingInputs: 1,
      status: 'running',
      sessionTitle: titleOf(agent?.session),
      requestIds: requestId ? [requestId] : [],
      firstRequestId: requestId,
      ownerPending: !claimRecord && Boolean(requestId),
    };
    state.rounds[sessionId] = round;
    if (requestId) delete state.pendingClaims[claimKey(sessionId, requestId)];
    save();
    return round;
  }

function interactionId(request) {
    return request?.interactionId || request?.id || request?.callId || request?.wait?.callId || request?.timeout?.id || request?.request?.id || null;
}

  function attention(agent, request, interactionType) {
    const sessionId = getSessionId(agent, request);
    const round = sessionId && activeRound(sessionId);
    if (!round || !round.ownerClientId) return;
    const id = interactionId(request);
    if (!id) return;
    const key = `${interactionType}:${id}`;
    const known = state.interactions[key];
    if (known?.answered || known?.notified) return;
    state.interactions[key] = { sessionId, roundId: round.roundId, interactionType, notified: true, answered: false, createdAt: now() };
    save();
    const event = buildEvent(round, 'needs-attention', { interactionId: id, interactionType });
    route(round.ownerClientId, event);
  }

  function buildEvent(round, type, extra = {}) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      type,
      eventId: type === 'round-finished' ? `${round.roundId}:finished` : `${round.roundId}:${extra.interactionType || 'interaction'}:${extra.interactionId || 'unknown'}`,
      hostId: state.hostId,
      hostName: getHostName(),
      sessionId: round.sessionId,
      roundId: round.roundId,
      sessionTitle: round.sessionTitle,
      time: new Date(now()).toISOString(),
      ...extra,
    };
  }

  function finish(agent, result = 'completed') {
    const sessionId = getSessionId(agent);
    const round = sessionId && activeRound(sessionId);
    if (!round || round.status !== 'running') return;
    round.status = result;
    round.finishedAt = new Date(now()).toISOString();
    if (round.ownerClientId && result !== 'aborted') route(round.ownerClientId, buildEvent(round, 'round-finished', { result }));
    else if (round.ownerPending && result !== 'aborted') state.settledWaiting[round.roundId] = { round: { ...round }, result, deadline: now() + 5000 };
    delete state.rounds[sessionId];
    save();
  }

  function scheduleFinish(agent, result) {
    const sessionId = getSessionId(agent);
    if (!sessionId) return;
    const previousResult = scheduledResults.get(sessionId);
    if (previousResult && previousResult !== 'completed') result = previousResult;
    scheduledResults.set(sessionId, result);
    if (scheduled.has(sessionId)) clearTimeout(scheduled.get(sessionId));
    const timer = setTimeout(() => {
      scheduled.delete(sessionId);
      const finalResult = scheduledResults.get(sessionId) || result;
      scheduledResults.delete(sessionId);
      const round = activeRound(sessionId);
      if (!round) return;
      // The DSH driver reports idle only after its current queue is closed. A short
      // debounce coalesces the final status event with a post-commit inbox insert.
      finish(agent, finalResult);
    }, 250);
    scheduled.set(sessionId, timer);
  }

  function setPresence(clientId, presence) {
    const client = state.clients[clientId];
    if (!client) return;
    client.presence = { ...client.presence, ...presence, receivedAt: now() };
    save();
  }

  function shouldSuppress(clientId, sessionId) {
    const client = state.clients[clientId];
    if (!client) return false;
    const presence = client.presence || {};
    if (now() - (presence.receivedAt || 0) > presenceTtlMs) return false;
    return Boolean(presence.foreground && presence.visible && presence.activeSessionId === sessionId);
  }

  return { claim, startFromMessage, attention, scheduleFinish, finish, setPresence, shouldSuppress, replayWindowMs };
}
