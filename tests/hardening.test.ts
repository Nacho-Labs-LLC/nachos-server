import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createPool } from '../src/db.js';
import { NachosStore, type VisibilityTier } from '../src/store.js';
import { createServer } from '../src/server.js';
import { RateLimiter } from '../src/rateLimit.js';
import { hashToken } from '../src/auth.js';
import { LIMITS } from '../src/validation.js';

// No fallback database: these tests only run with explicitly supplied disposable resources.
const appUrl = process.env.NACHOS_TEST_DB_URL;
const ownerUrl = process.env.NACHOS_TEST_OWNER_DB_URL;
const A = { principalId: '12345678-aaaa-aaaa-aaaa-aaaaaaaaaaaa', teamId: '12345678-1111-1111-1111-111111111111' };
const B = { principalId: '12345678-bbbb-bbbb-bbbb-bbbbbbbbbbbb', teamId: A.teamId };
const C = { principalId: '12345678-cccc-cccc-cccc-cccccccccccc', teamId: null };
const tokens = ['hardening-owner-test', 'hardening-peer-test', 'hardening-outsider-test'];

test('hardening: real DB ownership, serialized audits, rollback, HTTP bounds, pages and readiness', { timeout: 180_000 }, async () => {
  assert.ok(appUrl && ownerUrl, 'explicit disposable DB URLs required');
  const owner = new pg.Pool({ connectionString: ownerUrl });
  const pool = createPool({ connectionString: appUrl });
  const store = new NachosStore(pool);
  const server = createServer({ pool, rateLimiter: new RateLimiter(1000, 1000) });
  try {
    const role = await pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    assert.deepEqual(role.rows[0], { rolsuper: false, rolbypassrls: false });
    assert.equal((await pool.query("SELECT tableowner = current_user AS owns FROM pg_tables WHERE tablename = 'entries'")).rows[0].owns, false);
    await owner.query("INSERT INTO teams(id,name) VALUES($1,'hardening-team')", [A.teamId]);
    for (const [i, identity] of [A, B, C].entries()) {
      await owner.query('INSERT INTO principals(id,name,team_id,token_hash) VALUES($1,$2,$3,$4)',
        [identity.principalId, `hardening-${i}`, identity.teamId, hashToken(tokens[i])]);
    }
    await owner.query(`INSERT INTO entries(key,title,summary,category,body,owner_id,team_id,visibility)
      VALUES ('hardening-transition','t','s','test','body',$1,$2,'team')`, [A.principalId, A.teamId]);
    const audits = async () => (await owner.query("SELECT from_tier,to_tier,actor_id FROM visibility_audit_log WHERE entry_key='hardening-transition' ORDER BY id")).rows;
    await assert.rejects(store.promote(B, 'hardening-transition', 'common'), /not owned/);
    await assert.rejects(store.promote(A, 'missing-hardening', 'common'), /not owned/);
    assert.equal((await audits()).length, 0);
    assert.equal((await store.get(A, 'hardening-transition'))?.visibility, 'team');
    await store.promote(A, 'hardening-transition', 'common');
    await assert.rejects(store.promote(B, 'hardening-transition', 'private'), /not owned/);
    await assert.rejects(store.promote(C, 'hardening-transition', 'team'), /not owned/);
    assert.equal((await audits()).length, 1);
    await store.promote(A, 'hardening-transition', 'team');
    const before = (await audits()).length;
    await Promise.all([store.promote(A, 'hardening-transition', 'common'), store.promote(A, 'hardening-transition', 'private')]);
    const history = await audits();
    assert.equal(history.length, before + 2);
    for (let i = 1; i < history.length; i++) assert.equal(history[i].from_tier, history[i - 1].to_tier);
    assert.ok(history.every((row) => row.actor_id === A.principalId));
    const finalTier = history.at(-1).to_tier as VisibilityTier;
    assert.equal((await store.get(A, 'hardening-transition'))?.visibility, finalTier);
    await store.promote(A, 'hardening-transition', finalTier);
    assert.equal((await audits()).length, history.length, 'no-op creates no audit');

    // Force an actual audit failure; the successful UPDATE must roll back too.
    await owner.query(`CREATE FUNCTION hardening_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit rejected by test'; END $$;
      CREATE TRIGGER hardening_fail_audit BEFORE INSERT ON visibility_audit_log FOR EACH ROW EXECUTE FUNCTION hardening_fail_audit()`);
    try {
      await assert.rejects(store.promote(A, 'hardening-transition', finalTier === 'private' ? 'common' : 'private'), /audit rejected/);
      assert.equal((await store.get(A, 'hardening-transition'))?.visibility, finalTier);
      assert.equal((await audits()).length, history.length);
    } finally { await owner.query('DROP TRIGGER hardening_fail_audit ON visibility_audit_log; DROP FUNCTION hardening_fail_audit()'); }
    await owner.query(`CREATE FUNCTION hardening_skip_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER hardening_skip_update BEFORE UPDATE ON entries FOR EACH ROW EXECUTE FUNCTION hardening_skip_update()`);
    try {
      await assert.rejects(store.promote(A, 'hardening-transition', finalTier === 'private' ? 'common' : 'private'), /exactly one row/);
      assert.equal((await audits()).length, history.length, 'zero-row UPDATE cannot create a fake audit');
      assert.equal((await store.get(A, 'hardening-transition'))?.visibility, finalTier);
    } finally { await owner.query('DROP TRIGGER hardening_skip_update ON entries; DROP FUNCTION hardening_skip_update()'); }
    await store.remove(A, 'hardening-transition');
    // Prove RLS scope on paginated traversal with 31 equal-title keys and one hidden row.
    await owner.query(`INSERT INTO entries(key,title,summary,category,body,owner_id,visibility)
      SELECT 'hardening-page-'||lpad(n::text,3,'0'),'same','summary','test','BODY-SENTINEL',$1,'private' FROM generate_series(1,31) n`, [A.principalId]);
    await owner.query(`INSERT INTO entries(key,title,summary,category,body,owner_id,visibility) VALUES ('hardening-hidden','same','','test','hidden',$1,'private')`, [B.principalId]);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const request = (path: string, init: RequestInit = {}, token = tokens[0]) => fetch(base + path, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
    const post = (path: string, body: string) => request(path, { method: 'POST', body });
    for (const value of ['{', 'null', '[]', '42', '{}', JSON.stringify({ key: 1, title: [], body: false })]) {
      assert.equal((await post('/v2/entries', value)).status, 400, value);
      assert.equal((await post('/v2/entries/' + (await store.get(A, 'hardening-page-001'))!.id + '/promote', value)).status, 400, value);
    }
    const good = { key: 'unused', title: 't', summary: '', category: '', body: '' };
    for (const field of ['key','title','summary','category','body'] as const) {
      assert.equal((await post('/v2/entries', JSON.stringify({ ...good, [field]: 'x'.repeat(LIMITS[field] + 1) }))).status, 400, field);
    }
    for (const limit of ['0', '-1', '1.5', 'NaN', 'Infinity', '101', '1e2', '']) {
      assert.equal((await request('/v2/search?q=test&limit=' + limit)).status, 400);
      assert.equal((await request('/v2/entries?limit=' + limit)).status, 400);
    }
    assert.equal((await request('/v2/search?q=' + 'x'.repeat(LIMITS.query + 1))).status, 400);
    assert.equal((await request('/v2/entries?includeBody=yes')).status, 400);
    assert.equal((await request('/v2/entries/%ZZ')).status, 400);
    assert.equal((await post('/v2/entries', 'x'.repeat(LIMITS.requestBytes + 1))).status, 413);
    const streamedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(base + '/v2/entries', { method: 'POST', headers: { Authorization: `Bearer ${tokens[0]}`, 'Transfer-Encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.write('x'.repeat(LIMITS.requestBytes)); req.end('x');
    });
    assert.equal(streamedStatus, 413);
    let after: string | null = null;
    const keys: string[] = [];
    do {
      const response = await request('/v2/entries?limit=7' + (after ? '&after=' + encodeURIComponent(after) : ''));
      assert.equal(response.status, 200);
      const page = await response.json() as { entries: Array<{ key: string; body?: string }>; nextCursor: string | null };
      assert.ok(page.entries.length <= 7);
      assert.ok(page.entries.every((entry) => !('body' in entry)));
      keys.push(...page.entries.map((entry) => entry.key));
      after = page.nextCursor;
    } while (after);
    assert.deepEqual(keys.sort(), Array.from({ length: 31 }, (_, i) => `hardening-page-${String(i + 1).padStart(3,'0')}`));
    const defaultPage = await (await request('/v2/entries')).json() as { entries: unknown[]; nextCursor: unknown };
    assert.equal(defaultPage.entries.length, 25); assert.ok(defaultPage.nextCursor);
    const withBody = await (await request('/v2/entries?limit=1&includeBody=true')).json() as { entries: Array<{ body: string }> };
    assert.equal(withBody.entries[0].body, 'BODY-SENTINEL');
    assert.equal((await post('/v2/entries/' + (await store.get(A, 'hardening-page-001'))!.id + '/promote', '{"visibility":"common"}')).status, 200);
    const denied = await request('/v2/entries/' + (await store.get(A, 'hardening-page-001'))!.id + '/promote', { method: 'POST', body: '{"visibility":"private"}' }, tokens[1]);
    assert.equal(denied.status, 404);
    assert.equal((await owner.query("SELECT count(*) FROM visibility_audit_log WHERE entry_key='hardening-page-001'")).rows[0].count, '1');
    assert.equal((await fetch(base + '/v1/healthz')).status, 200);
    assert.equal((await fetch(base + '/v1/readyz')).status, 200, 'real DB and actual model must initialize');
    await pool.end();
    assert.equal((await fetch(base + '/v1/healthz')).status, 200, 'liveness survives DB loss');
    assert.equal((await fetch(base + '/v1/readyz')).status, 503, 'no synthetic readiness on DB failure');
  } finally {
    server.close(); server.closeAllConnections();
    if (!(pool as pg.Pool & { ended: boolean }).ended) await pool.end();
    await owner.query("DELETE FROM entries WHERE key LIKE 'hardening-%'");
    await owner.end();
  }
});

test('token migration upgrades existing table, replays, and fails closed on duplicate hashes', async () => {
  assert.ok(ownerUrl, 'explicit disposable DB URL required');
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const migration = await readFile(new URL('../schema/002_token_hash_unique.sql', import.meta.url), 'utf8');
  try {
    await client.query('CREATE SCHEMA hardening_upgrade; SET search_path=hardening_upgrade,public; CREATE TABLE principals(id int, token_hash text NOT NULL)');
    await client.query("INSERT INTO principals VALUES (1,'one'),(2,'two')");
    await client.query(migration); await client.query(migration);
    await assert.rejects(client.query("INSERT INTO principals VALUES (3,'one')"), (err: unknown) => (err as { code: string }).code === '23505');
    await client.query('DROP INDEX principals_token_hash_uidx');
    await client.query("INSERT INTO principals VALUES (3,'one')");
    await assert.rejects(client.query(migration), /duplicate|unique/i);
    await client.query('ROLLBACK');
    assert.equal((await client.query('SELECT count(*) FROM principals')).rows[0].count, '3', 'failed migration never deletes duplicates');
    assert.equal((await client.query("SELECT to_regclass('hardening_upgrade.principals_token_hash_uidx') AS idx")).rows[0].idx, null);
    await client.query('CREATE INDEX principals_token_hash_uidx ON principals(token_hash)');
    await assert.rejects(client.query(migration), /not the expected unique token index/);
    await client.query('ROLLBACK');
    // Fresh bootstrap's public index is independently present and unique.
    assert.equal((await client.query("SELECT indisunique FROM pg_index WHERE indexrelid='public.principals_token_hash_uidx'::regclass")).rows[0].indisunique, true);
  } finally {
    await client.query('ROLLBACK; SET search_path=public; DROP SCHEMA IF EXISTS hardening_upgrade CASCADE');
    await client.end();
  }
});
