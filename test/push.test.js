import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDingTalkEndpoint, sendPush, validateWebhookTemplate } from '../push.js';

const event = { type: 'needs-attention', hostName: '主机 "1"', sessionTitle: 'Session \\', summary: 'line 1\nline "2" \\ {{title}}' };
const webhook = { provider: 'webhook', endpoint: 'https://example.test/hook', headers: { 'x-custom': 'value' } };
const endpoint = 'https://oapi.dingtalk.com/robot/send?access_token=fixture-access';
const dingTalk = { provider: 'dingtalk', endpoint, token: 'SECfixture-only' };

test('generic Webhook sends raw events by default and expands templates as JSON', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.deepEqual(await sendPush({ ...webhook, bodyTemplate: ' \n ' }, event), { ok: true, provider: 'webhook' });
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), event);
  assert.equal(fetch.mock.calls[0].arguments[1].headers['x-custom'], 'value');

  const template = '{"event": {{event}}, "serialized": "{{event}}", "msg": "text: {{summary}}", "plain": {{summary}}, "title": {{title}}, "session": "{{sessionTitle}}", "host": "{{hostName}}"}';
  assert.doesNotThrow(() => validateWebhookTemplate(template));
  await sendPush({ ...webhook, bodyTemplate: template }, event);
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body), {
    event, serialized: JSON.stringify(event), msg: `text: ${event.summary}`, plain: event.summary,
    title: `需要处理 · ${event.sessionTitle}`, session: event.sessionTitle, host: event.hostName,
  });
  assert.doesNotThrow(() => validateWebhookTemplate(''));
  for (const invalid of ['{"text": {{summary}},}', '{"text": "bad \\{{summary}}"}', 'not JSON']) {
    assert.throws(() => validateWebhookTemplate(invalid), /valid JSON/);
    await assert.rejects(sendPush({ ...webhook, bodyTemplate: invalid }, event), /valid JSON/);
  }
  assert.equal(fetch.mock.calls.length, 2);
});

test('Bark keeps its token path and notification body', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  const clickUrl = 'https://example.test/session';
  assert.deepEqual(await sendPush({ provider: 'bark', token: 'fixture/key' }, { ...event, clickUrl }), { ok: true, provider: 'bark' });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://api.day.app/fixture%2Fkey');
  assert.deepEqual(JSON.parse(options.body), { title: `需要处理 · ${event.sessionTitle}`, body: event.summary, url: clickUrl });
  await sendPush({ provider: 'bark', token: 'fixture/key', messageTemplate: '提醒：{{sessionTitle}}' }, event);
  assert.equal(JSON.parse(fetch.mock.calls[1].arguments[1].body).body, `提醒：${event.sessionTitle}`);
});

test('a text template can populate a Webhook without changing existing JSON templates', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const messageTemplate = '通知｜{{type}} · {{sessionTitle}}\n{{summary}}\n{{hostName}} / {{time}} / {{eventType}} / {{result}} / {{sessionId}}';
  const completed = { ...event, type: 'round-finished', result: 'completed', time: '2026-12-22T04:12:00.000Z', sessionId: 'fixture-session' };
  const message = `通知｜轮次完成 · ${event.sessionTitle}\n${event.summary}\n${event.hostName} / ${completed.time} / round-finished / completed / fixture-session`;
  await sendPush({ ...webhook, messageTemplate }, completed);
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), { ...completed, message });
  const bodyTemplate = '{"text":{{message}},"also":"{{message}}","type":{{type}},"original":{{event}}}';
  assert.doesNotThrow(() => validateWebhookTemplate(bodyTemplate));
  await sendPush({ ...webhook, messageTemplate, bodyTemplate }, completed);
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body), { text: message, also: message, type: '轮次完成', original: completed });
});

test('DingTalk recognizes only the official HTTPS endpoint and preserves legacy custom JSON', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ errcode: '0' }));
  assert.ok(isDingTalkEndpoint(endpoint));
  for (const other of [
    'http://oapi.dingtalk.com/robot/send', 'https://oapi.dingtalk.com.evil.test/robot/send',
    'https://oapi.dingtalk.com/robot/sendBySession', 'https://oapi.dingtalk.com:8443/robot/send',
    'https://name@oapi.dingtalk.com/robot/send', 'https://example.test/?url=' + endpoint, 'not a URL',
  ]) assert.equal(isDingTalkEndpoint(other), false);
  await assert.rejects(sendPush({ ...dingTalk, endpoint: webhook.endpoint }, event), /official HTTPS/);
  assert.equal(fetch.mock.calls.length, 0);

  assert.deepEqual(await sendPush({ provider: 'webhook', endpoint, token: 'stale Bark token' }, event), { ok: true, provider: 'dingtalk' });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, endpoint);
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), { msgtype: 'text', text: { content: `DSH 需要处理 · ${event.sessionTitle}\n${event.summary}` } });

  const bodyTemplate = '{"msgtype":"markdown","markdown":{"title":"DSH","text":"{{summary}}"}}';
  await sendPush({ ...webhook, endpoint, bodyTemplate }, event);
  assert.deepEqual(JSON.parse(fetch.mock.calls[1].arguments[1].body), { msgtype: 'markdown', markdown: { title: 'DSH', text: event.summary } });
  assert.equal(fetch.mock.calls[1].arguments[1].headers['x-custom'], 'value');
});

test('explicit DingTalk signs without exposing the secret and reports safe business errors', async (t) => {
  t.mock.method(Date, 'now', () => 1757598260132);
  let reply = { errcode: 0 };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  await sendPush({ ...dingTalk, bodyTemplate: 'ignored legacy template' }, event);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, `${endpoint}&timestamp=1757598260132&sign=uR6PJ%2BYJRhohR8Ds7WMjN9amyvwwHFWOvG7hn0J9nnE%3D`);
  assert.equal(options.redirect, 'error');
  assert.ok(!JSON.stringify([url, options]).includes(dingTalk.token));
  assert.ok(JSON.parse(options.body).text.content.startsWith('DSH '));

  for (const [errcode, detail, guidance] of [
    [310000, 'keywords not in content', /configure DSH/],
    ['310000', 'sign not match', /signing secret/],
    [310000, 'invalid timestamp', /Host clock/],
    [310000, 'ip 192.0.2.1 not in whitelist', /public egress IP/],
    [400101, 'invalid access token', /check the access token/],
  ]) {
    reply = { errcode, errmsg: `${detail}: ${endpoint} ${dingTalk.token}` };
    await assert.rejects(sendPush(dingTalk, event), (error) => {
      assert.match(error.message, guidance);
      assert.doesNotMatch(error.message, /fixture|192\.0\.2\.1|oapi\.dingtalk\.com/);
      return true;
    });
  }
  reply = {};
  await assert.rejects(sendPush(dingTalk, event), /invalid response/);
});

test('push requests honor caller abort and have their own deadline', async (t) => {
  const caller = new AbortController();
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.ok(ms > 0 && ms <= 10_000);
    return deadline.signal;
  });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(`raw error ${url}`)), { once: true });
  }));
  const canceled = sendPush(dingTalk, event, caller.signal);
  caller.abort();
  await assert.rejects(canceled, { message: 'DingTalk request canceled' });
  const timedOut = sendPush(dingTalk, event, new AbortController().signal);
  deadline.abort();
  await assert.rejects(timedOut, { message: 'DingTalk request timed out' });
});
