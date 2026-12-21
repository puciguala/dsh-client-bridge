function redact(value) {
  if (!value) return '';
  return value.length <= 4 ? '••••' : `${value.slice(0, 2)}••••${value.slice(-2)}`;
}

export function redactDelivery(delivery = {}) {
  return { ...delivery, token: delivery.token ? redact(delivery.token) : '', hasToken: Boolean(delivery.token) };
}

export async function sendPush(delivery, event, signal) {
  const provider = delivery?.provider || 'webhook';
  const title = `${event.type === 'needs-attention' ? '需要处理' : '轮次完成'} · ${event.hostName || 'DSH'}`;
  const summary = event.summary || event.sessionTitle || 'DSH 事件';
  if (provider === 'bark') {
    const endpoint = String(delivery.endpoint || 'https://api.day.app').replace(/\/$/, '');
    if (!delivery.token) throw new Error('Bark token is empty');
    const url = `${endpoint}/${encodeURIComponent(delivery.token)}`;
    const response = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, body: summary, url: event.clickUrl || undefined }) });
    if (!response.ok) throw new Error(`Bark HTTP ${response.status}`);
    return { ok: true, provider };
  }
  const endpoint = String(delivery.endpoint || '');
  if (!endpoint) throw new Error('Webhook endpoint is empty');
  const body = delivery.bodyTemplate
    ? delivery.bodyTemplate.replaceAll('{{event}}', JSON.stringify(event)).replaceAll('{{summary}}', summary)
    : JSON.stringify(event);
  const response = await fetch(endpoint, { method: 'POST', signal, headers: { 'content-type': 'application/json', ...(delivery.headers || {}) }, body });
  if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
  return { ok: true, provider };
}
