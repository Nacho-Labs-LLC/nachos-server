#!/usr/bin/env node
/**
 * nachos-server admin CLI — manual principal/token management (Decision 4:
 * deliberately simple for v1, no self-service token issuance/rotation).
 *
 * Usage:
 *   DATABASE_URL=... node dist/admin.js create-principal --name X --team Y
 *   DATABASE_URL=... node dist/admin.js create-team --name Y
 *   DATABASE_URL=... node dist/admin.js rotate-token --name X
 *   DATABASE_URL=... node dist/admin.js list-principals
 *
 * Connects as the OWNER/superuser role (not nachos_app) — this is an admin
 * tool operating on tables RLS doesn't even cover (teams/principals), run
 * outside the request path, by a human.
 */
import crypto from 'node:crypto';
import pg from 'pg';

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function generateToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (key) out[key] = argv[i + 1] ?? '';
  }
  return out;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is required (connect as the owner/superuser role, not nachos_app)');
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString });

  try {
    switch (command) {
      case 'create-team': {
        if (!args.name) throw new Error('--name is required');
        const res = await pool.query<{ id: string }>(
          'INSERT INTO teams (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
          [args.name],
        );
        console.log(`team "${args.name}" id=${res.rows[0].id}`);
        break;
      }
      case 'create-principal': {
        if (!args.name) throw new Error('--name is required');
        let teamId: string | null = null;
        if (args.team) {
          const teamRes = await pool.query<{ id: string }>('SELECT id FROM teams WHERE name = $1', [args.team]);
          if (teamRes.rows.length === 0) throw new Error(`team "${args.team}" does not exist — create it first`);
          teamId = teamRes.rows[0].id;
        }
        const token = generateToken();
        await pool.query(
          `INSERT INTO principals (name, team_id, token_hash) VALUES ($1, $2, $3)
           ON CONFLICT (name) DO UPDATE SET team_id = EXCLUDED.team_id, token_hash = EXCLUDED.token_hash`,
          [args.name, teamId, hashToken(token)],
        );
        console.log(`principal "${args.name}" created (team=${args.team ?? 'none'})`);
        console.log(`TOKEN (shown once, store it now): ${token}`);
        break;
      }
      case 'rotate-token': {
        if (!args.name) throw new Error('--name is required');
        const token = generateToken();
        const res = await pool.query(
          'UPDATE principals SET token_hash = $1 WHERE name = $2 RETURNING id',
          [hashToken(token), args.name],
        );
        if (res.rowCount === 0) throw new Error(`no principal named "${args.name}"`);
        console.log(`token rotated for "${args.name}" — OLD TOKEN IS NOW INVALID`);
        console.log(`NEW TOKEN (shown once, store it now): ${token}`);
        break;
      }
      case 'list-principals': {
        const res = await pool.query(
          `SELECT p.name, t.name AS team, p.created_at, p.last_used_at
           FROM principals p LEFT JOIN teams t ON t.id = p.team_id
           ORDER BY p.name`,
        );
        for (const row of res.rows) {
          console.log(`${row.name}\tteam=${row.team ?? '-'}\tlast_used=${row.last_used_at ?? 'never'}`);
        }
        break;
      }
      default:
        console.error('Usage: admin.js <create-team|create-principal|rotate-token|list-principals> [--flags]');
        process.exit(1);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
