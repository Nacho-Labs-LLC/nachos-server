import pg from 'pg';

const { Pool } = pg;

export interface DbConfig {
  connectionString: string;
  max?: number;
}

export function createPool(config: DbConfig): pg.Pool {
  return new Pool({ connectionString: config.connectionString, max: config.max ?? 10,
    connectionTimeoutMillis: 5000, statement_timeout: 15000 });
}

/**
 * Identity carried into every RLS-governed query. principalId/teamId come from
 * the authenticated bearer token (see auth.ts) — NEVER from a client-supplied
 * request field. Every call sets these as SET LOCAL inside the SAME
 * transaction as the query that needs them, per the
 * postgres-row-level-security-multitenant skill's procedure.
 */
export interface Identity {
  principalId: string;
  teamId: string | null;
}

/**
 * Run `fn` inside a transaction with app.current_principal/app.current_team set
 * via SET LOCAL, so Postgres RLS policies see the right identity for every
 * statement `fn` issues. The pool connection MUST be the non-superuser,
 * non-table-owner `nachos_app` role — see schema/001_init.sql and README.md
 * for why (superusers and BYPASSRLS roles bypass RLS; FORCE applies to owners).
 */
export async function withIdentity<T>(
  pool: pg.Pool,
  identity: Identity,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // set_config with is_local=true == SET LOCAL, but accepts a bound parameter
    // (plain SET LOCAL does not support $1 placeholders).
    await client.query('SELECT set_config($1, $2, true)', ['app.current_principal', identity.principalId]);
    await client.query('SELECT set_config($1, $2, true)', ['app.current_team', identity.teamId ?? '']);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Read-only convenience: same identity wiring, no implicit COMMIT needed but kept
 * consistent (a SELECT-only transaction) so callers don't have to care either way. */
export const withIdentityReadOnly = withIdentity;
