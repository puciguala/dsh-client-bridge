import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

const temp = mkdtempSync(join(tmpdir(), 'dsh-bridge-test-'));
let handle;
const stop = apply({
  webServer: {
    register({ auth, handler }) { assert.equal(auth, 'required'); handle = handler; return () => {}; },
    registerUpgrade() { return () => {}; },
  },
  on() { return () => {}; },
}, { storagePath: join(temp, 'state.json'), discoveryPort: '0' });

try {
  async function request(path, body) {
    const req = {
      url: `/_dsh-bridge${path}`, method: body ? 'POST' : 'GET',
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    const res = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
    await handle(req, res);
    return { status: res.statusCode, body: res.body };
  }

  const clientId = `browser-${'a'.repeat(32)}`;
  const readClient = async () => (await request(`/state?clientId=${clientId}`)).body.client;
  assert.equal(await readClient(), null);
  assert.equal((await request('/presence', { clientId, visible: true })).status, 200);
  assert.equal((await readClient()).platform, 'browser');
  assert.ok((await readClient()).lastSeen);
  assert.equal((await request(`/clients/${clientId}/name`, { clientName: 'LAN Chrome' })).status, 200);
  const first = await request('/delivery', { clientId, delivery: { mode: 'push', provider: 'webhook', endpoint: 'https://example.test/hook?key=sample' } });
  assert.equal(first.body.delivery.endpointLabel, 'https://example.test/••••');
  assert.equal((await request('/delivery', { clientId, delivery: { mode: 'push', provider: 'webhook', bodyTemplate: 'updated' } })).status, 200);
  await request('/presence', { clientId, visible: true });
  const client = await readClient();
  assert.equal(client.clientName, 'LAN Chrome');
  assert.equal(client.delivery.endpointLabel, 'https://example.test/••••');
  assert.equal(client.delivery.bodyTemplate, 'updated');
  assert.equal((await request('/presence', { clientId: {} })).status, 400);
  console.log('authenticated browser registration and delivery settings test passed');
} finally {
  stop();
  rmSync(temp, { recursive: true });
}
