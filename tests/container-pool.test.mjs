import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { createPool } from '../dist/db.js';

// Exact built db.js and actual PgBouncer/Postgres; no ignored startup options.
test('transaction pool preserves production timeout, cancellation and cross-client reset', async () => {
  assert.ok(process.env.NACHOS_TEST_DB_URL);
  const pool = createPool({ connectionString: process.env.NACHOS_TEST_DB_URL, max: 1 });
  const short = new pg.Client({ connectionString: process.env.NACHOS_TEST_DB_URL, statement_timeout: 75 });
  const plain = new pg.Client({ connectionString: process.env.NACHOS_TEST_DB_URL });
  try {
    assert.equal((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout, '15s');
    await short.connect();
    assert.equal((await short.query('SHOW statement_timeout')).rows[0].statement_timeout, '75ms');
    await assert.rejects(short.query('SELECT pg_sleep(0.2)'), { code: '57014' });
    assert.equal((await short.query('SELECT 1 AS recovered')).rows[0].recovered, 1);
    await plain.connect();
    assert.equal((await plain.query('SHOW statement_timeout')).rows[0].statement_timeout, '0');
    assert.equal((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout, '15s');
  } finally {
    await Promise.all([pool.end(), short.end(), plain.end()]);
  }
});
