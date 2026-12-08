import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EmbeddingProvider } from '@nacho-labs/nachos-embeddings';
import { createEmbedderLoader, EmbeddingGate, EmbeddingBusyError } from '../src/embeddings.js';
import { integer, LIMITS, putInput } from '../src/validation.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('rejected initialization is single-flight, evicted, and next concurrent attempt recovers', async () => {
  let calls = 0;
  const first = deferred<void>();
  const second = deferred<void>();
  const provider: EmbeddingProvider = { name: 'deterministic-init-regression',
    init: () => (++calls === 1 ? first.promise : second.promise),
    embed: async () => [], embedBatch: async () => [], getDimension: async () => null, isInitialized: () => false };
  const load = createEmbedderLoader(() => provider, 0);
  const a = load(); const b = load();
  assert.equal(a, b);
  const rejected = Promise.all([assert.rejects(a, /init rejected/), assert.rejects(b, /init rejected/)]);
  first.reject(new Error('init rejected'));
  await rejected;
  const c = load(); const d = load();
  assert.equal(c, d);
  second.resolve();
  assert.equal(await c, provider);
  assert.equal(await d, provider);
  assert.equal(calls, 2);
});

test('failed init cooldown prevents repeated work', async () => {
  let calls = 0;
  const load = createEmbedderLoader(() => { calls++; throw new Error('factory failed'); }, 60_000);
  await assert.rejects(load(), /factory failed/);
  await assert.rejects(load(), /factory failed/);
  assert.equal(calls, 1);
});

test('embedding gate caps active and queued work and releases capacity on failure', async () => {
  const gate = new EmbeddingGate(1, 1);
  const blocker = deferred<void>();
  let active = 0;
  let maxActive = 0;
  const work = async () => { active++; maxActive = Math.max(maxActive, active); await blocker.promise; active--; };
  const a = gate.run(work);
  const b = gate.run(work);
  await assert.rejects(gate.run(work), EmbeddingBusyError);
  assert.equal(active, 1);
  blocker.resolve(); await Promise.all([a, b]);
  assert.equal(maxActive, 1);
  await assert.rejects(gate.run(async () => { throw new Error('inference failed'); }), /inference failed/);
  assert.equal(await gate.run(async () => 'recovered'), 'recovered');
});

test('complete input types, enum, lengths and integer bounds fail before inference', () => {
  const good = { key: 'key', title: 'title', summary: '', category: '', body: '' };
  assert.deepEqual(putInput(good), good);
  for (const bad of [null, [], 3, { ...good, extra: true }, { ...good, visibility: 'public' },
    { ...good, summary: null }, { ...good, category: [] }, { ...good, title: false }, { ...good, key: {} }]) {
    assert.throws(() => putInput(bad));
  }
  for (const field of ['key', 'title', 'summary', 'category', 'body'] as const) {
    assert.doesNotThrow(() => putInput({ ...good, [field]: 'x'.repeat(LIMITS[field]) }));
    assert.throws(() => putInput({ ...good, [field]: 'x'.repeat(LIMITS[field] + 1) }));
  }
  for (const limit of ['0', '-1', '1.5', 'NaN', 'Infinity', '1e2', '101', '', 1.2, NaN]) {
    assert.throws(() => integer(limit, 100, 10));
  }
});
