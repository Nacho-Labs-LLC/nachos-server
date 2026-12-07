import http from 'node:http';
import type pg from 'pg';
import { NachosStore } from './store.js';
import { extractBearerToken, resolveIdentity } from './auth.js';
import { RateLimiter } from './rateLimit.js';
import { EmbeddingBusyError, getEmbedder } from './embeddings.js';
import { InputError, integer, LIMITS, object, putInput, text, visibility } from './validation.js';

export interface ServerOptions { pool: pg.Pool; rateLimiter?: RateLimiter; }

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let oversized = false;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (oversized) return;
      if (bytes > LIMITS.requestBytes) {
        oversized = true;
        chunks.length = 0;
        req.pause();
        reject(new InputError('request too large', 413));
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (oversized) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new InputError('malformed JSON')); }
    });
    req.on('aborted', () => reject(new InputError('request aborted')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  // Close rejected requests: never keep an unread/oversized upload on a live socket.
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
    ...(status >= 400 ? { Connection: 'close' } : {}) });
  res.end(payload);
}

/** Auth identity binding is trusted code. RLS is defense against missing row
 * filters, NOT incorrect identities or compromised application DB credentials. */
export function createServer(options: ServerOptions): http.Server {
  const store = new NachosStore(options.pool);
  const rateLimiter = options.rateLimiter ?? new RateLimiter();
  const server = http.createServer({ requestTimeout: 30_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent || res.destroyed) return;
      if (err instanceof InputError) sendJson(res, err.status, { error: err.message });
      else if (err instanceof EmbeddingBusyError) {
        res.setHeader('Retry-After', '1');
        sendJson(res, 503, { error: 'embedding queue full' });
      } else if (err instanceof URIError) sendJson(res, 400, { error: 'malformed path encoding' });
      else {
        console.error('[nachos-server] unhandled error:', err);
        sendJson(res, 500, { error: 'internal error' });
      }
    });
  });
  return server;

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    // Byte cap applies before DB/auth work when length is known; streaming cap
    // below covers chunked and dishonest uploads. No forwarded-IP trust is used.
    if (Number(req.headers['content-length'] ?? 0) > LIMITS.requestBytes) throw new InputError('request too large', 413);
    if (method === 'GET' && url.pathname === '/v1/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (method === 'GET' && url.pathname === '/v1/readyz') {
      try {
        await options.pool.query('SELECT 1');
        await getEmbedder();
        sendJson(res, 200, { status: 'ready' });
      } catch {
        sendJson(res, 503, { status: 'not ready' });
      }
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    if (!token) { sendJson(res, 401, { error: 'missing bearer token' }); return; }
    const identity = await resolveIdentity(options.pool, token);
    if (!identity) { sendJson(res, 401, { error: 'invalid bearer token' }); return; }
    if (!rateLimiter.tryConsume(identity.principalId)) { sendJson(res, 429, { error: 'rate limit exceeded' }); return; }
    // v1 global keys are deliberately retired, never rebound to owner aliases.
    if (/^\/v1\/(entries|search)(\/|$)/.test(url.pathname)) {
      sendJson(res, 410, { error: 'global-key API retired; negotiate /v2/capabilities', code: 'api_version_retired' });
      return;
    }
    if (req.headers['idempotency-key'] !== undefined) throw new InputError('idempotency-key unsupported');
    if (/^\/v2\/(batch|atomic-batch|history|revert|reconciliation|provenance)(\/|$)/.test(url.pathname)) {
      sendJson(res, 400, { error: 'operation unsupported', code: 'unsupported' });
      return;
    }
    if (method === 'GET' && url.pathname === '/v2/capabilities') {
      const model = await getEmbedder();
      sendJson(res, 200, { apiVersion: 2, entryIdentity: 'uuid', aliases: 'owner-scoped', defaultVisibility: 'private',
        model: { id: model.getModelId?.() ?? null, dimensions: await model.getDimension() },
        search: { ordering: '0.6*cosine+0.4*ts_rank', rank: 'cosine_similarity', threshold: false },
        features: { manifest: true, resources: true, stats: true, promotion: true },
        limits: LIMITS, unsupported: ['batch', 'atomic-batch', 'history', 'revert', 'reconciliation', 'provenance', 'idempotency-key'] });
      return;
    }
    if (method === 'GET' && url.pathname === '/v2/stats') {
      sendJson(res, 200, await store.stats(identity));
      return;
    }
    if (method === 'GET' && (url.pathname === '/v2/manifest' || url.pathname === '/v2/resources')) {
      const page = await store.listPage(identity, {
        limit: integer(url.searchParams.get('limit'), LIMITS.page, 25),
        ...(url.searchParams.has('after') ? { after: text(url.searchParams.get('after'), 'key', true) } : {}),
        includeBody: false,
      });
      sendJson(res, 200, { ...page, snapshot: false });
      return;
    }
    const resourceMatch = /^\/v2\/resources\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && resourceMatch) {
      const entry = await store.getById(identity, decodeURIComponent(resourceMatch[1]));
      sendJson(res, entry ? 200 : 404, entry ? { entry } : { error: 'not found' });
      return;
    }
    // Query values are not URL path segments: '.' and '..' stay exact aliases
    // through WHATWG clients, proxies and this server's URL parser.
    if (method === 'GET' && url.pathname === '/v2/aliases') {
      if (url.searchParams.size !== 1 || !url.searchParams.has('key')) throw new InputError('exactly one key required');
      const entry = await store.get(identity, text(url.searchParams.get('key'), 'key', true));
      sendJson(res, entry ? 200 : 404, entry ? { entry } : { error: 'not found' });
      return;
    }
    // Retain the existing path route for clients using ordinary encoded aliases.
    const aliasMatch = /^\/v2\/aliases\/([^/]+)$/.exec(url.pathname);
    if (aliasMatch && method === 'GET') {
      const entry = await store.get(identity, text(decodeURIComponent(aliasMatch[1]), 'key', true));
      sendJson(res, entry ? 200 : 404, entry ? { entry } : { error: 'not found' });
      return;
    }
    const entryMatch = /^\/v2\/entries\/([^/]+)(?:\/(promote|alias))?$/.exec(url.pathname);
    const key = entryMatch ? decodeURIComponent(entryMatch[1]) : undefined;
    if (key && entryMatch?.[2] === 'alias' && method === 'PATCH') {
      const body = object(await readBody(req), ['key']);
      sendJson(res, 200, { entry: await store.rename(identity, key, text(body.key, 'key', true)) });
      return;
    }
    if (method === 'POST' && url.pathname === '/v2/entries') {
      const entry = await store.put(identity, putInput(await readBody(req)));
      sendJson(res, 200, { ok: true, entry });
      return;
    }
    if (method === 'GET' && url.pathname === '/v2/entries') {
      const includeBody = url.searchParams.get('includeBody');
      if (includeBody !== null && includeBody !== 'true' && includeBody !== 'false') throw new InputError('includeBody must be true or false');
      const page = await store.listPage(identity, {
        limit: integer(url.searchParams.get('limit'), LIMITS.page, 25),
        ...(url.searchParams.has('after') ? { after: text(url.searchParams.get('after'), 'key', true) } : {}),
        includeBody: includeBody === 'true',
      });
      sendJson(res, 200, page);
      return;
    }
    if (method === 'GET' && url.pathname === '/v2/search') {
      const q = text(url.searchParams.get('q'), 'query', true);
      const limit = integer(url.searchParams.get('limit'), LIMITS.search, 10);
      sendJson(res, 200, { results: await store.search(identity, q, limit) });
      return;
    }
    if (key && entryMatch?.[2] === 'promote' && method === 'POST') {
      const body = object(await readBody(req), ['visibility']);
      await store.promoteById(identity, key, visibility(body.visibility));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (key && !entryMatch?.[2] && method === 'GET') {
      const entry = await store.getById(identity, key);
      sendJson(res, entry ? 200 : 404, entry ? { entry } : { error: 'not found' });
      return;
    }
    if (key && !entryMatch?.[2] && method === 'DELETE') {
      const removed = await store.removeById(identity, key);
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return;
    }
    sendJson(res, 404, { error: 'no such route' });
  }
}
