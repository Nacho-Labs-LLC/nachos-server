import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embedDocument } from '../src/embeddings.js';

// Regression test for the race caught live against the production
// docker-compose stack (Dec 2026): memoizing the resolved Embedder instance
// (assigned before init() resolves) let a concurrent second call see it as
// "ready" and call embed() before init() actually finished, throwing
// "Embedder not initialized." Fired two embed calls concurrently on a cold
// process -- both must succeed, not just the one that happened to win the
// init race.
test('embeddings: concurrent first calls do not race the init() singleton', async () => {
  const [a, b] = await Promise.all([embedDocument('first concurrent call'), embedDocument('second concurrent call')]);
  assert.ok(Array.isArray(a) && a.length > 0, 'first concurrent embed call should succeed');
  assert.ok(Array.isArray(b) && b.length > 0, 'second concurrent embed call should succeed');
});
