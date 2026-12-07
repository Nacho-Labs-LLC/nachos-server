import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createPool } from '../src/db.js';
import { NachosStore } from '../src/store.js';

// Real Postgres, real embeddings (Transformers.js downloads/loads the model on
// first init — slow first run, cached after). No mocks: this is the acceptance
// bar for "verified" per the postgres-row-level-security-multitenant skill and
// Nate's standing "real backend, no mocks" rule.

const DB_URL = process.env.NACHOS_TEST_DB_URL ?? 'postgresql://nachos_app:nachos_app_test@localhost:55432/nachos_test';

const NATE = { principalId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', teamId: '11111111-1111-1111-1111-111111111111' };
const ADIUTOR = { principalId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', teamId: '11111111-1111-1111-1111-111111111111' };
const RANDO = { principalId: 'cccccccc-cccc-cccc-cccc-cccccccccccc', teamId: '22222222-2222-2222-2222-222222222222' };

async function seedPrincipals(): Promise<void> {
  const superuserPool = new pg.Pool({
    connectionString: process.env.NACHOS_TEST_OWNER_DB_URL ?? 'postgresql://nachos_test:nachos_test@localhost:55432/nachos_test',
  });
  await superuserPool.query(
    `INSERT INTO teams (id, name) VALUES ($1, 'team-a'), ($2, 'team-b') ON CONFLICT DO NOTHING`,
    [NATE.teamId, RANDO.teamId],
  );
  await superuserPool.query(
    `INSERT INTO principals (id, name, team_id, token_hash) VALUES
       ($1, 'nate-ts', $2, 'nate-ts-test-hash'), ($3, 'adiutor-ts', $2, 'adiutor-ts-test-hash'), ($4, 'rando-ts', $5, 'rando-ts-test-hash')
     ON CONFLICT DO NOTHING`,
    [NATE.principalId, NATE.teamId, ADIUTOR.principalId, RANDO.principalId, RANDO.teamId],
  );
  await superuserPool.end();
}

test('Component 2: NachosStore end-to-end against real Postgres', async () => {
  await seedPrincipals();
  const pool = createPool({ connectionString: DB_URL });
  const store = new NachosStore(pool);

  await store.put(NATE, {
    key: 'ts-test-entry',
    title: 'Deposco filter operator bug',
    summary: 'text filters defaulted to Equals instead of Starts With',
    category: 'test',
    body: 'D3PL-628 root cause: operator array order in entity-views.component.ts',
    visibility: 'private',
  });

  // get() round-trip
  const fetched = await store.get(NATE, 'ts-test-entry');
  assert.ok(fetched, 'entry should be readable by its owner');
  assert.equal(fetched?.title, 'Deposco filter operator bug');

  // RLS isolation through the TS client, not just raw SQL
  const randoView = await store.get(RANDO, 'ts-test-entry');
  assert.equal(randoView, null, 'a different-team principal must not see a private entry');

  // hybrid search finds it by meaning, not just exact keywords
  const results = await store.search(NATE, 'filter default bug', 5);
  assert.ok(
    results.some((r) => r.key === 'ts-test-entry'),
    'semantic search should surface the entry for a related but non-exact query',
  );

  // promotion: self-service, audited (Decision 3)
  await store.promote(NATE, 'ts-test-entry', 'team');
  const adiutorView = await store.getById(ADIUTOR, fetched!.id);
  assert.ok(adiutorView, 'same-team principal should see it after promotion to team visibility');

  const stillHiddenFromRando = await store.get(RANDO, 'ts-test-entry');
  assert.equal(stillHiddenFromRando, null, 'a different team must still not see a team-tier entry');

  // cleanup
  const removed = await store.remove(NATE, 'ts-test-entry');
  assert.equal(removed, true);

  await pool.end();
});
