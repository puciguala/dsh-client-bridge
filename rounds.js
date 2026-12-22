import { MAPPING_TTL_MS, newId, PROTOCOL_VERSION } from './model.js';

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

function summaryOf(type, { result, interactionType }) {
  if (type === 'needs-attention') {
    return interactionType === 'approval' ? '等待你批准操作。' : '等待你回答问题。';
  }
  return ({ completed: '本轮已完成，打开会话查看结果。', error: '本轮因错误中断，打开会话查看详情。',
    'max-tokens': '本轮达到输出上限，打开会话继续。', blocked: '本轮无法继续，打开会话查看原因。',
    interrupted: '本轮已中断，打开会话查看详情。' })[result] || '本轮已结束，打开会话查看详情。';
}

export function createRoundTracker({ state, save, now = () => Date.now(), getHostName, getSessionTitle, route }) {
  const outcomes = new Map();
  const seenInteractions = new Map();
  const localInteractionIds = new WeakMap();
  const recovered = new Set(Object.values(state.rounds).map((round) => round.roundId));
  let disposed = false;
  const isCurrent = (round, at = now()) => Date.parse(round.startedAt) > at - MAPPING_TTL_MS;
  const titleOf = (session) => session && (getSessionTitle?.(session) || session.header?.title || session.title || session.summary?.title);

  function discardRound(sessionId, round) {
    outcomes.delete(round.roundId);
    seenInteractions.delete(round.roundId);
    recovered.delete(round.roundId);
    delete state.rounds[sessionId];
  }

  function pruneExpired(at = now()) {
    const cutoff = at - MAPPING_TTL_MS;
    let changed = false;
    for (const [sessionId, round] of Object.entries(state.rounds)) {
      if (isCurrent(round, at)) continue;
      discardRound(sessionId, round);
      changed = true;
    }
    for (const [records, expired] of [
      [state.pendingClaims, (claim) => claim.createdAt <= at - CLAIM_TTL_MS],
      [state.settledWaiting, (waiting) => waiting.deadline <= at || !isCurrent(waiting.round, at)],
      [state.interactions, (interaction) => interaction.createdAt <= cutoff],
    ]) {
      for (const [id, record] of Object.entries(records)) {
        if (!expired(record)) continue;
        delete records[id];
        changed = true;
      }
    }
    return changed;
  }

  function claim({ sessionId, requestId, clientId }) {
    if (![sessionId, requestId, clientId].every((id) => typeof id === 'string' && id.length > 0)) throw new Error('sessionId, requestId and clientId are required');
    const key = claimKey(sessionId, requestId);
    const previous = state.pendingClaims[key];
    if (previous && previous.clientId && previous.clientId !== clientId) {
      state.pendingClaims[key] = { sessionId, requestId, clientId: null, conflict: true, createdAt: now() };
    } else {
      state.pendingClaims[key] = { sessionId, requestId, clientId, createdAt: previous?.createdAt || now() };
    }
    const claimRecord = state.pendingClaims[key];
    const active = activeRound(sessionId);
    if (active && !active.ownerClientId && active.ownerPending && active.firstRequestId === requestId && claimRecord.clientId) {
      active.ownerClientId = claimRecord.clientId;
      active.ownerPending = false;
      delete state.pendingClaims[key];
    }
    let settled = false;
    for (const [roundId, waiting] of Object.entries(state.settledWaiting || {})) {
      if (waiting.deadline > now() && isCurrent(waiting.round) && waiting.round.sessionId === sessionId && waiting.round.firstRequestId === requestId && claimRecord.clientId) {
        const event = buildEvent(waiting.round, 'round-finished', { result: waiting.result });
        delete state.settledWaiting[roundId];
        delete state.pendingClaims[key];
        route(claimRecord.clientId, event);
        settled = true;
      } else if (waiting.deadline <= now()) delete state.settledWaiting[roundId];
    }
    save(settled);
    return claimRecord;
  }

  function activeRound(sessionId) {
    const round = Object.hasOwn(state.rounds, sessionId) && state.rounds[sessionId];
    if (round && isCurrent(round)) return round;
  }

  function startFromMessage(agent, message) {
    const sessionId = getSessionId(agent, message);
    if (!sessionId || getOrigin(agent) === 'subagent') return undefined;
    const requestId = getSourceRpcId(message);
    const key = requestId && claimKey(sessionId, requestId);
    const pendingClaim = key && state.pendingClaims[key];
    const claimRecord = pendingClaim && pendingClaim.createdAt > now() - CLAIM_TTL_MS ? pendingClaim : undefined;
    if (key) delete state.pendingClaims[key];
    let existing = activeRound(sessionId);
    const stale = existing && recovered.has(existing.roundId) && agent?.status === 'idle';
    // Agent.send inserts before waking an idle driver. An old on-disk running
    // mapping cannot own that driver's new prompt; keep recovered active drivers.
    if (stale) {
      discardRound(sessionId, existing);
      existing = undefined;
    }
    if (existing) {
      // The same admitted prompt appears in the live inbox and the durable log.
      if (requestId && (existing.requestIds ??= []).includes(requestId)) {
        if (pendingClaim) save();
        return existing;
      }
      if (requestId) existing.requestIds.push(requestId);
      existing.lastInputAt = now();
      existing.pendingInputs = Math.max(0, (existing.pendingInputs || 0) + 1);
      save();
      return existing;
    }
    if (Object.hasOwn(state.rounds, sessionId)) discardRound(sessionId, state.rounds[sessionId]);
    const round = {
      roundId: newId(),
      sessionId,
      ownerClientId: claimRecord?.clientId || null,
      startedAt: new Date(now()).toISOString(),
      lastInputAt: now(),
      pendingInputs: 1,
      status: 'running',
      sessionTitle: titleOf(agent?.session) || 'DSH 会话',
      requestIds: requestId ? [requestId] : [],
      firstRequestId: requestId,
      ownerPending: !claimRecord && Boolean(requestId),
    };
    state.rounds[sessionId] = round;
    save(Boolean(stale));
    return round;
  }

  function interactionId(request) {
    const id = request.interactionId || request.id || request.callId || request.wait?.callId || request.timeout?.id || request.request?.id;
    if (id) return id;
    // Plain questions and some approvals have no request ID. Question item IDs
    // identify answers within a request and can recur in later requests.
    if (!localInteractionIds.has(request)) localInteractionIds.set(request, newId());
    return localInteractionIds.get(request);
  }

  function attention(agent, request, interactionType) {
    if (!request || typeof request !== 'object' || request.signal?.aborted) return;
    const sessionId = getSessionId(agent, request);
    const round = sessionId && activeRound(sessionId);
    if (!round || !round.ownerClientId) return;
    const id = interactionId(request);
    const event = buildEvent(round, 'needs-attention', { interactionId: id, interactionType, sessionTitle: titleOf(agent?.session) || round.sessionTitle });
    const legacy = state.interactions[`${interactionType}:${id}`];
    if (legacy?.roundId === round.roundId || state.pendingEvents[round.ownerClientId]?.[event.eventId]) return;
    let seen = seenInteractions.get(round.roundId);
    if (!seen) seenInteractions.set(round.roundId, seen = new Set());
    if (seen.has(event.eventId)) return;
    seen.add(event.eventId);
    return route(round.ownerClientId, event);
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
      summary: summaryOf(type, extra),
      time: new Date(now()).toISOString(),
      ...extra,
    };
  }

  function finish(agent, result = 'completed') {
    if (disposed) return;
    const sessionId = getSessionId(agent);
    const round = sessionId && activeRound(sessionId);
    if (!round || round.status !== 'running') return;
    if (result === 'completed') result = outcomes.get(round.roundId) || result;
    round.sessionTitle = titleOf(agent?.session) || round.sessionTitle;
    round.status = result;
    round.finishedAt = new Date(now()).toISOString();
    discardRound(sessionId, round);
    for (const [key, interaction] of Object.entries(state.interactions)) {
      if (interaction.roundId === round.roundId) delete state.interactions[key];
    }
    if (round.ownerClientId && result !== 'aborted') route(round.ownerClientId, buildEvent(round, 'round-finished', { result }));
    else if (round.ownerPending && result !== 'aborted') state.settledWaiting[round.roundId] = { round: { ...round }, result, deadline: now() + 5000 };
    // A throttled final save can otherwise revive the previous owner's Round
    // on reload. Persist ownership removal, including a waiting late claim.
    save(true);
  }

  async function finishWhenIdle(agent) {
    const sessionId = getSessionId(agent);
    const round = sessionId && activeRound(sessionId);
    if (!round) return;
    try { if (typeof agent.whenIdle === 'function') await agent.whenIdle(); } catch {}
    if (agent.status !== 'running' && activeRound(round.sessionId)?.roundId === round.roundId) finish(agent);
  }

  function noteOutcome(agent, result) {
    const sessionId = getSessionId(agent);
    const round = sessionId && activeRound(sessionId);
    if (!round) return;
    // turn/end closes one driver turn, not its whole queue. Remember the outcome
    // until agent/status=idle and whenIdle() confirm logical Round convergence.
    const previous = outcomes.get(round.roundId);
    if (!previous || previous === 'completed') outcomes.set(round.roundId, result);
  }

  function dispose() {
    disposed = true;
    outcomes.clear();
    seenInteractions.clear();
  }

  return { claim, startFromMessage, attention, noteOutcome, finish, finishWhenIdle, pruneExpired, dispose };
}
