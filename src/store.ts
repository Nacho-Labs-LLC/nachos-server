import type pg from 'pg';
import { withIdentity, type Identity } from './db.js';
import { embedDocument, embedQuery, getEmbedder, toPgVectorLiteral } from './embeddings.js';
import { InputError, integer, LIMITS, putInput, text, visibility } from './validation.js';

export type VisibilityTier = 'private' | 'team' | 'common';
export interface Entry {
  id: string; embeddingModel: string | null; ownerId: string; key: string; title: string; summary: string;
  category: string; body: string; visibility: VisibilityTier; teamId: string | null;
  createdAt: string; updatedAt: string;
}
export interface PutInput {
  key: string; title: string; summary: string; category: string; body: string;
  visibility?: VisibilityTier;
}
export interface SearchResult extends Entry { rank: number | null; }
const columns = 'id, embedding_model, owner_id, key, title, summary, category, body, visibility, team_id, created_at, updated_at';
export function entryId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new InputError('invalid entry id');
  return value;
}

/** Every query runs as the authenticated principal under the original FORCE RLS policies.
 * Aliases resolve ONLY within that principal's namespace. Shared references use IDs. */
export class NachosStore {
  constructor(private readonly pool: pg.Pool) {}

  async put(identity: Identity, input: PutInput): Promise<Entry> {
    input = putInput(input);
    if (input.visibility !== undefined && input.visibility !== 'private') throw new InputError('use explicit promotion to share');
    const vector = toPgVectorLiteral(await embedDocument(`${input.title}\n${input.summary}\n${input.body}`));
    const model = (await getEmbedder()).getModelId?.() ?? null;
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(`INSERT INTO entries (key,title,summary,category,body,owner_id,visibility,embedding,embedding_model)
        VALUES ($1,$2,$3,$4,$5,$6,'private',$7,$8)
        ON CONFLICT (owner_id,key) DO UPDATE SET title=EXCLUDED.title, summary=EXCLUDED.summary,
        category=EXCLUDED.category, body=EXCLUDED.body, embedding=EXCLUDED.embedding, embedding_model=EXCLUDED.embedding_model, updated_at=now()
        RETURNING ${columns}`, [input.key,input.title,input.summary,input.category,input.body,identity.principalId,vector,model]);
      if (res.rowCount !== 1) throw new Error('put did not affect exactly one row');
      return rowToEntry(res.rows[0]);
    });
  }

  async get(identity: Identity, key: string): Promise<Entry | null> {
    text(key, 'key', true);
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(`SELECT ${columns} FROM entries WHERE key=$1 AND owner_id=$2`, [key,identity.principalId]);
      return res.rows[0] ? rowToEntry(res.rows[0]) : null;
    });
  }
  async getById(identity: Identity, id: string): Promise<Entry | null> {
    entryId(id);
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(`SELECT ${columns} FROM entries WHERE id=$1`, [id]);
      return res.rows[0] ? rowToEntry(res.rows[0]) : null;
    });
  }
  async rename(identity: Identity, id: string, key: string): Promise<Entry> {
    entryId(id); text(key, 'key', true);
    try {
      return await withIdentity(this.pool, identity, async (client) => {
        const res = await client.query(`UPDATE entries SET key=$1,updated_at=now() WHERE id=$2 AND owner_id=$3 RETURNING ${columns}`, [key,id,identity.principalId]);
        if (res.rowCount !== 1) throw new InputError('entry not found or not owned',404);
        return rowToEntry(res.rows[0]);
      });
    } catch (error) {
      if ((error as {code?: string; constraint?: string}).code === '23505' && (error as {constraint?: string}).constraint === 'entries_owner_key_unique') throw new InputError('alias already exists',409);
      throw error;
    }
  }
  async remove(identity: Identity, key: string): Promise<boolean> {
    const entry = await this.get(identity,key);
    return entry ? this.removeById(identity,entry.id) : false;
  }
  async removeById(identity: Identity, id: string): Promise<boolean> {
    entryId(id);
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query('DELETE FROM entries WHERE id=$1 AND owner_id=$2 RETURNING id',[id,identity.principalId]);
      return res.rowCount === 1;
    });
  }
  async list(identity: Identity): Promise<Entry[]> {
    return (await this.listPage(identity,{includeBody:true})).entries as Entry[];
  }
  async listPage(identity: Identity, options: {limit?: number; after?: string; includeBody?: boolean} = {}) {
    const limit = integer(options.limit,LIMITS.page,25);
    if (options.after !== undefined) entryId(options.after);
    if (options.includeBody !== undefined && typeof options.includeBody !== 'boolean') throw new InputError('invalid includeBody');
    return withIdentity(this.pool, identity, async (client) => {
      const res = await client.query(`SELECT ${options.includeBody ? columns : columns.replace('body,', "'' AS body,")}
        FROM entries WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2`,[options.after ?? null,limit+1]);
      const rows = res.rows.slice(0,limit);
      return { entries: rows.map(row => {
        const entry = rowToEntry(row);
        if (options.includeBody) return entry;
        const {body: _body,...metadata} = entry; return metadata;
      }), nextCursor: res.rows.length > limit ? String(rows[rows.length-1].id) : null };
    });
  }
  /** Fixed-size readable-only aggregates; FORCE RLS applies before aggregation. */
  async stats(identity: Identity) {
    return withIdentity(this.pool, identity, async client => {
      await client.query("SET LOCAL statement_timeout = '15s'");
      // Do not scan bodies or return attacker-controlled grouping keys.
      const res = await client.query(`SELECT count(*)::text AS readable,
        count(*) FILTER (WHERE visibility='private')::text AS private,
        count(*) FILTER (WHERE visibility='team')::text AS team,
        count(*) FILTER (WHERE visibility='common')::text AS common FROM entries`);
      return { counts: res.rows[0], scope: 'readable', snapshot: false };
    });
  }
  async search(identity: Identity, query: string, limit = 10): Promise<SearchResult[]> {
    text(query,'query',true); limit = integer(limit,LIMITS.search,10);
    const vector = toPgVectorLiteral(await embedQuery(query));
    return withIdentity(this.pool,identity,async client => {
      const res = await client.query(`SELECT ${columns}, (1 - (embedding <=> $1::vector)) AS semantic_score
        FROM entries WHERE search_vector @@ plainto_tsquery('english',$2) OR embedding IS NOT NULL
        ORDER BY (0.6*(1-(embedding <=> $1::vector))+0.4*ts_rank(search_vector,plainto_tsquery('english',$2))) DESC NULLS LAST,id ASC LIMIT $3`,[vector,query,limit]);
      return res.rows.map(row => ({...rowToEntry(row),rank:row.semantic_score === null ? null : Number(row.semantic_score)}));
    });
  }
  async promote(identity: Identity, key: string, toTier: VisibilityTier): Promise<void> {
    const entry = await this.get(identity,key);
    if (!entry) throw new InputError('entry not found or not owned',404);
    return this.promoteById(identity,entry.id,toTier);
  }
  async promoteById(identity: Identity, id: string, toTier: VisibilityTier): Promise<void> {
    entryId(id); visibility(toTier);
    await withIdentity(this.pool,identity,async client => {
      const current = await client.query('SELECT visibility,key FROM entries WHERE id=$1 AND owner_id=$2 FOR UPDATE',[id,identity.principalId]);
      if (current.rowCount !== 1) throw new InputError('entry not found or not owned',404);
      const fromTier = current.rows[0].visibility as VisibilityTier;
      // An authorized replay preserves custody, including the original stored team.
      // Current membership is a prerequisite only for a real transition to team.
      if (fromTier === toTier) return;
      if (toTier === 'team' && !identity.teamId) throw new InputError('cannot promote to team visibility: caller has no team');
      const updated = await client.query('UPDATE entries SET visibility=$1,team_id=$2,updated_at=now() WHERE id=$3 AND owner_id=$4 RETURNING id',[toTier,toTier === 'team' ? identity.teamId : null,id,identity.principalId]);
      if (updated.rowCount !== 1) throw new Error('visibility update did not affect exactly one row');
      await client.query('INSERT INTO visibility_audit_log(entry_id,entry_key,actor_id,from_tier,to_tier) VALUES($1,$2,$3,$4,$5)',[id,current.rows[0].key,identity.principalId,fromTier,toTier]);
    });
  }
}
function rowToEntry(row: Record<string, unknown>): Entry {
  return { id: String(row.id), embeddingModel:(row.embedding_model as string|null) ?? null, ownerId: String(row.owner_id), key: String(row.key), title: String(row.title),
    summary: String(row.summary),category:String(row.category),body:String(row.body),visibility:row.visibility as VisibilityTier,
    teamId:(row.team_id as string|null) ?? null,createdAt:String(row.created_at),updatedAt:String(row.updated_at) };
}
