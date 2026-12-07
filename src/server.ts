import http from 'node:http';
import type pg from 'pg';
import { NachosStore, type PutInput, type VisibilityTier } from './store.js';
import { extractBearerToken, resolveIdentity } from './auth.js';
import { RateLimiter } from './rateLimit.js';

export interface ServerOptions {
  pool: pg.Pool;
  rateLimiter?: RateLimiter;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * Component 3: the thin HTTP transport in front of NachosStore. Auth and rate
 * limiting happen here, BEFORE the store is ever touched — but the store's own
 * RLS is the real security boundary (see store.ts/db.ts), this layer just
 * decides which identity gets attached to the request and rejects abuse.
 */
export function createServer(options: ServerOptions): http.Server {
  const { pool } = options;
  const store = new NachosStore(pool);
  const rateLimiter = options.rateLimiter ?? new RateLimiter();

  return http.createServer((req, res) => {
    void handleRequest(req, res, { pool, store, rateLimiter }).catch((err) => {
      // Never leak internals in the error body; log server-side only.
      console.error('[nachos-server] unhandled error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    });
  });
}

interface HandlerContext {
  pool: pg.Pool;
  store: NachosStore;
  rateLimiter: RateLimiter;
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: HandlerContext,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';

  if (url.pathname === '/v1/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    sendJson(res, 401, { error: 'missing bearer token' });
    return;
  }
  const identity = await resolveIdentity(ctx.pool, token);
  if (!identity) {
    sendJson(res, 401, { error: 'invalid bearer token' });
    return;
  }

  if (!ctx.rateLimiter.tryConsume(identity.principalId)) {
    sendJson(res, 429, { error: 'rate limit exceeded' });
    return;
  }

  // /v1/entries/:key (and /v1/entries/:key/promote)
  const entryMatch = /^\/v1\/entries\/([^/]+)(?:\/(promote))?$/.exec(url.pathname);

  try {
    if (method === 'POST' && url.pathname === '/v1/entries') {
      const body = JSON.parse(await readBody(req)) as PutInput;
      if (!body.key || !body.title || typeof body.body !== 'string') {
        sendJson(res, 400, { error: 'key, title, and body are required' });
        return;
      }
      await ctx.store.put(identity, body);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/entries') {
      const entries = await ctx.store.list(identity);
      sendJson(res, 200, { entries });
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/search') {
      const q = url.searchParams.get('q');
      if (!q) {
        sendJson(res, 400, { error: 'q query parameter is required' });
        return;
      }
      const limit = Number(url.searchParams.get('limit') ?? '10');
      const results = await ctx.store.search(identity, q, Number.isFinite(limit) ? limit : 10);
      sendJson(res, 200, { results });
      return;
    }

    if (entryMatch && entryMatch[2] === 'promote' && method === 'POST') {
      const key = decodeURIComponent(entryMatch[1]);
      const body = JSON.parse(await readBody(req)) as { visibility?: VisibilityTier };
      if (body.visibility !== 'team' && body.visibility !== 'common' && body.visibility !== 'private') {
        sendJson(res, 400, { error: 'visibility must be private, team, or common' });
        return;
      }
      await ctx.store.promote(identity, key, body.visibility);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (entryMatch && !entryMatch[2] && method === 'GET') {
      const key = decodeURIComponent(entryMatch[1]);
      const entry = await ctx.store.get(identity, key);
      if (!entry) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      sendJson(res, 200, { entry });
      return;
    }

    if (entryMatch && !entryMatch[2] && method === 'DELETE') {
      const key = decodeURIComponent(entryMatch[1]);
      const removed = await ctx.store.remove(identity, key);
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return;
    }

    sendJson(res, 404, { error: 'no such route' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // promote()'s own-team check and similar store-level validation errors land
    // here as 400s; anything else bubbles to the outer handler as a 500.
    if (message.includes('cannot promote') || message.includes('not found or not visible')) {
      sendJson(res, 400, { error: message });
      return;
    }
    throw err;
  }
}
