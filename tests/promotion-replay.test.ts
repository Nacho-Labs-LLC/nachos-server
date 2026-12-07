import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createServer } from '../src/server.js';
import { hashToken } from '../src/auth.js';
import { RateLimiter } from '../src/rateLimit.js';

test('team replay preserves custody and audit after membership removal/change; transitions still require ownership and team', { timeout: 180_000 }, async () => {
  assert.ok(process.env.NACHOS_TEST_OWNER_DB_URL && process.env.NACHOS_TEST_DB_URL, 'explicit disposable DB URLs required');
  const owner = new pg.Pool({ connectionString: process.env.NACHOS_TEST_OWNER_DB_URL });
  const pool = new pg.Pool({ connectionString: process.env.NACHOS_TEST_DB_URL });
  const principal = '66666666-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const peer = '66666666-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const team = '66666666-1111-1111-1111-111111111111';
  const otherTeam = '66666666-2222-2222-2222-222222222222';
  const token = 'promotion-replay-owner-fixture';
  const peerToken = 'promotion-replay-peer-fixture';
  const server = createServer({ pool, rateLimiter: new RateLimiter(1000, 1000) });
  try {
    const role = (await pool.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
    assert.equal((await pool.query("SELECT tableowner=current_user AS owns FROM pg_tables WHERE schemaname='public' AND tablename='entries'")).rows[0].owns, false);
    await owner.query('INSERT INTO teams(id,name) VALUES($1,$2),($3,$4)', [team, 'replay-original', otherTeam, 'replay-new']);
    await owner.query('INSERT INTO principals(id,name,team_id,token_hash) VALUES($1,$2,$3,$4),($5,$6,$3,$7)',
      [principal, 'replay-owner', team, hashToken(token), peer, 'replay-peer', hashToken(peerToken)]);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const request = (path: string, method = 'GET', body?: unknown, auth = token) => fetch(base + path, {
      method, headers: { Authorization: `Bearer ${auth}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const put = await request('/v2/entries', 'POST', { key: 'membership-replay', title: 'Replay', summary: '', category: '', body: 'synthetic replay custody' });
    assert.equal(put.status, 200);
    const { entry } = await put.json() as { entry: { id: string } };
    const promote = (auth = token) => request(`/v2/entries/${entry.id}/promote`, 'POST', { visibility: 'team' }, auth);
    assert.equal((await promote()).status, 200);
    const snapshot = async () => ({
      entry: (await owner.query('SELECT * FROM entries WHERE id=$1', [entry.id])).rows[0],
      audits: (await owner.query('SELECT * FROM visibility_audit_log WHERE entry_id=$1 ORDER BY id', [entry.id])).rows,
    });
    const before = await snapshot();
    assert.equal(before.entry.id, entry.id);
    assert.equal(before.entry.owner_id, principal);
    assert.equal(before.entry.team_id, team);
    assert.equal(before.audits.length, 1);
    assert.equal(before.audits[0].actor_id, principal);
    assert.equal(before.audits[0].from_tier, 'private');
    assert.equal(before.audits[0].to_tier, 'team');
    assert.equal((await promote()).status, 200, 'ordinary same-tier replay');
    assert.deepEqual(await snapshot(), before);
    for (const membership of [null, otherTeam]) {
      await owner.query('UPDATE principals SET team_id=$1 WHERE id=$2', [membership, principal]);
      const read = await request(`/v2/entries/${entry.id}`);
      assert.equal(read.status, 200, 'owner retains read custody after membership change');
      assert.equal((await read.json() as { entry: { teamId: string } }).entry.teamId, team);
      assert.equal((await promote()).status, 200, 'same tier is a no-op regardless of current membership');
      assert.deepEqual(await snapshot(), before, 'no row, stored team, timestamp or audit changes');
      assert.equal((await request(`/v2/entries/${entry.id}`, 'GET', undefined, peerToken)).status, 200, 'original-team peer can still read');
      const denied = await promote(peerToken);
      assert.equal(denied.status, 404, 'readable nonowner cannot use same-tier shortcut');
      assert.ok(!(await denied.text()).includes('synthetic replay custody'));
      assert.deepEqual(await snapshot(), before);
    }
    // A real transition must still validate the freshly resolved owner's membership.
    await owner.query('UPDATE principals SET team_id=NULL WHERE id=$1', [principal]);
    assert.equal((await request(`/v2/entries/${entry.id}/promote`, 'POST', { visibility: 'private' })).status, 200);
    const privateState = await snapshot();
    assert.equal(privateState.entry.visibility, 'private');
    assert.equal(privateState.entry.team_id, null);
    assert.equal(privateState.audits.length, 2);
    assert.equal((await promote()).status, 400, 'actual private-to-team transition without a team fails');
    assert.equal((await promote(peerToken)).status, 404, 'hidden nonowner fails too');
    assert.deepEqual(await snapshot(), privateState, 'denied transitions have no state/audit effect');
  } finally {
    server.close(); server.closeAllConnections();
    await pool.end();
    await owner.query('DELETE FROM entries WHERE owner_id IN ($1,$2)', [principal, peer]);
    await owner.query('DELETE FROM visibility_audit_log WHERE actor_id IN ($1,$2)', [principal, peer]);
    await owner.query('DELETE FROM principals WHERE id IN ($1,$2)', [principal, peer]);
    await owner.query('DELETE FROM teams WHERE id IN ($1,$2)', [team, otherTeam]);
    await owner.end();
  }
});
