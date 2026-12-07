import crypto from 'node:crypto';
import type pg from 'pg';
import type { Identity } from './db.js';

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Resolve a bearer token to the identity Postgres RLS will enforce against.
 * `principals`/`teams` are NOT RLS'd (Component 1's deliberate v1 decision —
 * small, admin-managed tables), so this is a plain SELECT via the same
 * non-superuser `nachos_app` role everything else uses.
 *
 * Returns null on any failure to resolve — callers must treat that as 401,
 * never fall back to a default identity.
 */
export async function resolveIdentity(pool: pg.Pool, bearerToken: string): Promise<Identity | null> {
  const tokenHash = hashToken(bearerToken);
  const res = await pool.query<{ id: string; team_id: string | null }>(
    `UPDATE principals SET last_used_at = now() WHERE token_hash = $1 RETURNING id, team_id`,
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { principalId: row.id, teamId: row.team_id };
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}
