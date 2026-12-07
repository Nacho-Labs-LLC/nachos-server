import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createPool } from '../src/db.js';
import { createServer } from '../src/server.js';
import { RateLimiter } from '../src/rateLimit.js';
import { hashToken } from '../src/auth.js';

const DB_URL = process.env.NACHOS_TEST_DB_URL ?? 'postgresql://nachos_app:nachos_app_test@localhost:55432/nachos_test';
const OWNER_DB_URL = process.env.NACHOS_TEST_OWNER_DB_URL ?? 'postgresql://nachos_test:nachos_test@localhost:55432/nachos_test';

const NATE_TOKEN = 'nate-real-token-for-http-test';
const RANDO_TOKEN = 'rando-real-token-for-http-test';
const TEAM_A = '11111111-1111-1111-1111-111111111111';
const TEAM_B = '22222222-2222-2222-2222-222222222222';

async function seed(): Promise<void> {
  const pool = new pg.Pool({ connectionString: OWNER_DB_URL });
  await pool.query(`INSERT INTO teams (id, name) VALUES ($1, 'team-a'), ($2, 'team-b') ON CONFLICT DO NOTHING`, [
    TEAM_A,
    TEAM_B,
  ]);
  await pool.query(
    `INSERT INTO principals (id, name, team_id, token_hash) VALUES
       ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'nate-http', $1, $2),
       ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'rando-http', $3, $4)
     ON CONFLICT (name) DO UPDATE SET token_hash = EXCLUDED.token_hash`,
    [TEAM_A, hashToken(NATE_TOKEN), TEAM_B, hashToken(RANDO_TOKEN)],
  );
  await pool.end();
}

test('Component 3: HTTP API end-to-end against a real running server + Postgres', async () => {
  await seed();
  const pool = createPool({ connectionString: DB_URL });
  // Tight rate limit so the 429 case is actually exercisable in a fast test.
  const server = createServer({ pool, rateLimiter: new RateLimiter(6, 0.0001) });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const asNate = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${NATE_TOKEN}` } });
  const asRando = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${RANDO_TOKEN}` } });

  // --- auth ---
  const noAuth = await fetch(`${base}/v2/entries`);
  assert.equal(noAuth.status, 401, 'missing bearer token must 401');

  const badAuth = await fetch(`${base}/v2/entries`, { headers: { Authorization: 'Bearer not-a-real-token' } });
  assert.equal(badAuth.status, 401, 'invalid bearer token must 401');

  const health = await fetch(`${base}/v1/healthz`);
  assert.equal(health.status, 200, 'healthz must not require auth');

  // --- CRUD + RLS through the real HTTP layer ---
  const putRes = await asNate('/v2/entries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key: 'http-test-entry',
      title: 'HTTP layer test',
      summary: 'proves the server respects RLS end to end',
      category: 'test',
      body: 'full body text',
      visibility: 'private',
    }),
  });
  const putBody = await putRes.json() as {entry:{id:string}};
  assert.equal(putRes.status,200);
  const id = putBody.entry.id;

  const ownerGet = await asNate(`/v2/entries/${id}`);
  assert.equal(ownerGet.status, 200);

  const randoGet = await asRando(`/v2/entries/${id}`);
  assert.equal(randoGet.status, 404, 'a different-team principal must get 404 for a private entry, not 403 or data');

  const searchRes = await asNate(`/v2/search?${new URLSearchParams({ q: 'RLS end proves' })}`);
  assert.equal(searchRes.status, 200);
  const searchBody = (await searchRes.json()) as { results: Array<{ key: string }> };
  assert.ok(searchBody.results.some((r) => r.key === 'http-test-entry'), 'search should find the entry');

  // --- promotion via HTTP, then visible to rando only after 'common' ---
  const promoteRes = await asNate(`/v2/entries/${id}/promote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visibility: 'common' }),
  });
  assert.equal(promoteRes.status, 200, `promote failed: ${await promoteRes.text()}`);

  const randoGetAfterPromote = await asRando(`/v2/entries/${id}`);
  assert.equal(randoGetAfterPromote.status, 200, 'common-tier entry must be visible across teams');

  // --- rate limiting ---
  let hit429 = false;
  for (let i = 0; i < 10; i++) {
    const r = await asRando('/v2/entries');
    if (r.status === 429) {
      hit429 = true;
      break;
    }
  }
  assert.equal(hit429, true, 'rapid requests from one principal should eventually hit the rate limit');

  // cleanup
  const delRes = await asNate(`/v2/entries/${id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  server.close();
  server.closeAllConnections();
  await pool.end();
});
