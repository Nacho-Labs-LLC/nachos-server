import type pg from 'pg';
import { withIdentity, type Identity } from './db.js';
import { embedDocument, embedQuery, toPgVectorLiteral } from './embeddings.js';

export type VisibilityTier = 'private' | 'team' | 'common';

export interface Entry {
  key: string;
  title: string;
  summary: string;
  category: string;
  body: string;
  visibility: VisibilityTier;
  teamId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PutInput {
  key: string;
  title: string;
  summary: string;
  category: string;
  body: string;
  /** Only honored on first insert — see `put()`. Visibility changes go through `promote()`, which audits them (Decision 3). */
  visibility?: VisibilityTier;
}

export interface SearchResult extends Entry {
  rank: number;
}

/**
 * Component 2: the Postgres-backed store. Every method runs through
 * `withIdentity()` so RLS (schema/001_init.sql) is the real enforcement
 * boundary — this class does not implement its own authorization checks,
 * it relies on the database refusing rows the caller cannot see.
 */
export class NachosStore {
  constructor(private readonly pool: pg.Pool) {}

  async put(identity: Identity, input: PutInput): Promise<void> {
    const vector = toPgVectorLiteral(await embedDocument(`${input.title}\n${input.summary}\n${input.body}`));
    await withIdentity(this.pool, identity, async (client) => {
      await client.query(
        `INSERT INTO entries (key, title, summary, category, body, owner_id, team_id, visibility, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (key) DO UPDATE SET
           title = EXCLUDED.title,
           summary = EXCLUDED.summary,
           category = EXCLUDED.category,
           body = EXCLUDED.body,
           embedding = EXCLUDED.embedding,
           updated_at = now()`,
        [
          input.key,
          input.title,
          input.summary,
          input.category,
          input.body,
          identity.principalId,
          identity.teamId,
          input.visibility ?? 'private',
          vector,
        ],
      );
    });
  }

  async get(identity: Identity, key: string): Promise<Entry | null> {
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(
        `SELECT key, title, summary, category, body, visibility, team_id, created_at, updated_at
         FROM entries WHERE key = $1`,
        [key],
      );
      return res.rows[0] ? rowToEntry(res.rows[0]) : null;
    });
  }

  async remove(identity: Identity, key: string): Promise<boolean> {
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(`DELETE FROM entries WHERE key = $1 RETURNING key`, [key]);
      return res.rowCount !== null && res.rowCount > 0;
    });
  }

  async list(identity: Identity): Promise<Entry[]> {
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(
        `SELECT key, title, summary, category, body, visibility, team_id, created_at, updated_at
         FROM entries ORDER BY category ASC, title ASC`,
      );
      return res.rows.map(rowToEntry);
    });
  }

  /**
   * Hybrid search: pgvector cosine distance (semantic) + tsvector rank (lexical),
   * combined by a simple weighted sum. RLS filters the candidate set before
   * ranking even runs, so a result the caller can't see never gets scored.
   */
  async search(identity: Identity, query: string, limit = 10): Promise<SearchResult[]> {
    const vector = toPgVectorLiteral(await embedQuery(query));
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(
        `SELECT key, title, summary, category, body, visibility, team_id, created_at, updated_at,
                (1 - (embedding <=> $1::vector)) AS semantic_score,
                ts_rank(search_vector, to_tsquery('english', $2)) AS lexical_score
         FROM entries
         WHERE search_vector @@ to_tsquery('english', $2) OR embedding IS NOT NULL
         ORDER BY (0.6 * (1 - (embedding <=> $1::vector)) + 0.4 * ts_rank(search_vector, to_tsquery('english', $2))) DESC
         LIMIT $3`,
        [vector, toTsQuery(query), limit],
      );
      return res.rows.map((row) => ({ ...rowToEntry(row), rank: Number(row.semantic_score) }));
    });
  }

  /**
   * Visibility promotion/demotion: self-service, audited, no admin gate (Decision 3).
   * Promoting to 'team' requires the caller's OWN team (enforced here, not just
   * trusted from input) since RLS's INSERT/UPDATE check only verifies ownership,
   * not which team a row claims membership in.
   */
  async promote(identity: Identity, key: string, toTier: VisibilityTier): Promise<void> {
    await withIdentity(this.pool, identity, async (client) => {
      const current = await client.query(`SELECT visibility FROM entries WHERE key = $1`, [key]);
      if (current.rowCount === 0) throw new Error(`entry not found or not visible: ${key}`);
      const fromTier = current.rows[0].visibility as VisibilityTier;

      const teamIdForUpdate = toTier === 'team' ? identity.teamId : null;
      if (toTier === 'team' && !identity.teamId) {
        throw new Error('cannot promote to team visibility: caller has no team');
      }

      await client.query(`UPDATE entries SET visibility = $1, team_id = $2, updated_at = now() WHERE key = $3`, [
        toTier,
        teamIdForUpdate,
        key,
      ]);
      await client.query(
        `INSERT INTO visibility_audit_log (entry_key, actor_id, from_tier, to_tier) VALUES ($1, $2, $3, $4)`,
        [key, identity.principalId, fromTier, toTier],
      );
    });
  }
}

function rowToEntry(row: Record<string, unknown>): Entry {
  return {
    key: row.key as string,
    title: row.title as string,
    summary: row.summary as string,
    category: row.category as string,
    body: row.body as string,
    visibility: row.visibility as VisibilityTier,
    teamId: (row.team_id as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Naive tsquery builder: AND the query's words together. Good enough for v1;
 * revisit if users expect phrase/OR search syntax. */
function toTsQuery(query: string): string {
  const words = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[^a-zA-Z0-9]/g, ''))
    .filter(Boolean);
  return words.length > 0 ? words.join(' & ') : query;
}
