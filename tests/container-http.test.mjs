import assert from 'node:assert/strict';
import { test } from 'node:test';

// Executed inside the exact built image, sharing ONLY a disposable PG network namespace.
const base = 'http://127.0.0.1:8420';
const headers = { Authorization: 'Bearer container-owner-fixture', 'Content-Type': 'application/json' };
const other = { Authorization: 'Bearer container-other-fixture' };

test('built container real model, transaction-pool ACL and restart persistence', async () => {
  assert.equal(process.versions.node, '26.14.0');
  const health = await fetch(base + '/v1/healthz');
  assert.equal(health.status, 200);
  assert.equal((await fetch(base + '/v2/entries')).status, 401);
  const caps = await (await fetch(base + '/v2/capabilities', { headers })).json();
  assert.equal(caps.model.id, 'Xenova/all-MiniLM-L6-v2');
  assert.equal(caps.model.dimensions, 384);
  if (process.env.NACHOS_CONTAINER_PHASE !== 'readback') {
    const response = await fetch(base + '/v2/entries', {
      method: 'POST', headers,
      body: JSON.stringify({ key: 'container-proof', title: 'Container dependency validation', summary: 'transaction pool inference', category: 'fixture', body: 'ORBITAL-CONTAINER-PRIVATE-SENTINEL' }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).entry.embeddingModel, caps.model.id);
  }
  const entries = await (await fetch(base + '/v2/entries?includeBody=true', { headers })).json();
  const entry = entries.entries.find(item => item.key === 'container-proof');
  assert.ok(entry);
  assert.equal((await fetch(base + '/v2/entries/' + entry.id, { headers: other })).status, 404);
  const peerText = await (await fetch(base + '/v2/entries?includeBody=true', { headers: other })).text();
  assert.ok(!peerText.includes('ORBITAL-CONTAINER-PRIVATE-SENTINEL'));
  const result = await fetch(base + '/v2/search?q=transaction%20pool%20inference', { headers });
  assert.equal(result.status, 200);
  assert.ok((await result.json()).results.some(item => item.key === 'container-proof'));
});
