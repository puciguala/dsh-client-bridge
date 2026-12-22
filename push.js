import { createHmac } from 'node:crypto';

const dingTalkOrigin = 'https://oapi.dingtalk.com';
const dingTalkPath = '/robot/send';
const templateError = 'Webhook body template must be valid JSON';
const placeholder = /\{\{(\w+)\}\}/g;

export function isDingTalkEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && url.origin === dingTalkOrigin && url.pathname === dingTalkPath && !url.username && !url.password;
  } catch { return false; }
}

function hasTemplate(template) {
  if (template == null) return false;
  if (typeof template !== 'string') throw new Error(templateError);
  return Boolean(template.trim());
}

function renderTemplate(template, values) {
  try {
    // Match a whole JSON string before bare placeholders; don't expand inserted text a second time.
    const body = template.replace(/"(?:[^"\\]|\\[\s\S])*"|\{\{(\w+)\}\}/g, (part, key) => {
      if (key) return Object.hasOwn(values, key) ? JSON.stringify(values[key]) : part;
      JSON.parse(part);
      return part.replace(placeholder, (token, name) => {
        if (!Object.hasOwn(values, name)) return token;
        const value = name === 'event' ? JSON.stringify(values.event) : values[name];
        return JSON.stringify(value).slice(1, -1);
      });
    });
    JSON.parse(body);
    return body;
  } catch { throw new Error(templateError); }
}

function messageValues(event) {
  const type = event.type === 'needs-attention' ? '需要处理' : event.result && event.result !== 'completed' ? '轮次未完成' : '轮次完成';
  return {
    type,
    title: `${type} · ${event.sessionTitle || event.hostName || 'DSH'}`,
    summary: String(event.summary || event.sessionTitle || 'DSH 事件'),
    sessionTitle: String(event.sessionTitle ?? ''),
    hostName: String(event.hostName ?? ''),
    time: String(event.time ?? ''),
    eventType: String(event.type ?? ''),
    result: String(event.result ?? ''),
    sessionId: String(event.sessionId ?? ''),
  };
}

export function validateWebhookTemplate(template) {
  if (hasTemplate(template)) renderTemplate(template, { ...messageValues({}), message: 'message', event: {} });
}

function signedDingTalkUrl(endpoint, secret) {
  const url = new URL(endpoint);
  const timestamp = String(Date.now());
  const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
  url.searchParams.set('timestamp', timestamp);
  url.searchParams.set('sign', sign);
  return url.href;
}

function checkDingTalkResponse(result) {
  const value = result?.errcode;
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^-?\d{1,8}$/.test(String(value))) {
    throw new Error('DingTalk returned an invalid response');
  }
  const code = Number(value);
  if (code === 0) return;
  const message = typeof result?.errmsg === 'string' ? result.errmsg : '';
  const guidance = {
    '-1': 'DingTalk is busy; try again later',
    40035: 'check that the request body is valid DingTalk JSON',
    43004: 'set the Content-Type header to application/json',
    310000: /keywords not in content/i.test(message) ? 'configure DSH as a robot keyword or include an allowed keyword in your template'
      : /invalid timestamp/i.test(message) ? 'check the Host clock and the robot signing secret'
      : /sign not match/i.test(message) ? 'check the robot signing secret in the DingTalk settings'
      : /not in whitelist/i.test(message) ? 'allow the Host’s public egress IP in the robot IP whitelist'
      : 'check the robot keyword, signing, and IP security settings',
    400101: 'check the access token in the robot webhook URL',
    400102: 'ask a DingTalk administrator to enable the robot',
    400105: 'check that the JSON uses a supported DingTalk message type',
    400106: 'check that the robot is installed in the group',
    410100: 'rate limit exceeded; try again later',
  }[code];
  throw new Error(`DingTalk rejected the message (code ${code})${guidance ? `: ${guidance}` : ''}`);
}

async function postPush(label, endpoint, headers, body, signal, dingTalk = false) {
  const timeout = AbortSignal.timeout(10_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  let result;
  try {
    response = await fetch(endpoint, { method: 'POST', headers, body, signal: requestSignal, redirect: dingTalk ? 'error' : 'follow' });
    if (dingTalk && response.ok) result = await response.json();
    else void response.body?.cancel().catch(() => {});
  } catch {
    if (signal?.aborted) throw new Error(`${label} request canceled`);
    if (timeout.aborted) throw new Error(`${label} request timed out`);
    throw new Error(`${label} ${response ? 'returned an invalid response' : 'request failed'}`);
  }
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}`);
  if (dingTalk) checkDingTalkResponse(result);
}

export async function sendPush(delivery, event, signal) {
  const provider = delivery?.provider || 'webhook';
  const values = messageValues(event);
  const template = typeof delivery?.messageTemplate === 'string' && delivery.messageTemplate.trim() ? delivery.messageTemplate : '';
  const text = template.replace(placeholder, (token, key) => Object.hasOwn(values, key) ? values[key] : token);
  const message = text.trim() ? text : provider === 'bark' ? values.summary : `DSH ${values.title}\n${values.summary}`;
  const jsonHeaders = { 'content-type': 'application/json' };
  if (provider === 'bark') {
    const endpoint = String(delivery.endpoint || 'https://api.day.app').replace(/\/$/, '');
    if (!delivery.token) throw new Error('Bark token is empty');
    const url = `${endpoint}/${encodeURIComponent(delivery.token)}`;
    await postPush('Bark', url, jsonHeaders, JSON.stringify({ title: values.title, body: message, url: event.clickUrl || undefined }), signal);
    return { ok: true, provider };
  }
  const endpoint = String(delivery?.endpoint || '');
  const dingTalk = (provider === 'webhook' || provider === 'dingtalk') && isDingTalkEndpoint(endpoint);
  if (provider === 'dingtalk' && !dingTalk) throw new Error('DingTalk requires the official HTTPS robot webhook URL');
  if (!endpoint) throw new Error('Webhook endpoint is empty');
  const custom = provider !== 'dingtalk' && hasTemplate(delivery.bodyTemplate);
  const body = custom
    ? renderTemplate(delivery.bodyTemplate, { ...values, message, event })
    : JSON.stringify(dingTalk ? { msgtype: 'text', text: { content: message } } : template ? { ...event, message } : event);
  // Only the explicit provider opts in to signing; old Webhook settings can retain a stale Bark token.
  const url = provider === 'dingtalk' && delivery.token ? signedDingTalkUrl(endpoint, delivery.token) : endpoint;
  const headers = dingTalk && !custom ? jsonHeaders : { ...jsonHeaders, ...delivery.headers };
  await postPush(dingTalk ? 'DingTalk' : 'Webhook', url, headers, body, signal, dingTalk);
  if (dingTalk) return { ok: true, provider: 'dingtalk' };
  return { ok: true, provider };
}
