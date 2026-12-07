# nachos-server

Self-hosted, multi-tenant memory backend for `hermes-plugin-nachos`. Lets multiple
Hermes gateways (different machines, different people) share one memory store with
Postgres Row-Level-Security-enforced private/team/common visibility tiers.

Design doc: see `~/.hermes/plans/2026-12-07_153300-nachos-v1-company-brain.md` for the
full 6-component architecture and the decisions behind it (why Postgres over SQLite/
NoSQL/Elasticsearch, why RLS over app-layer-only enforcement, repo split rationale).

## Status

**Component 1 (schema + RLS) — done, proven against a real container, not mocked.**
Components 2-6 (PostgresStore driver, HTTP API, RemoteHTTPStore client, docker-compose
deploy, migration) not yet started.

## Component 1: schema + Row-Level Security

`schema/001_init.sql` — tables (`teams`, `principals`, `entries`, `visibility_audit_log`),
the `visibility_tier` enum, and the RLS policies that are the actual security boundary:
a bug in the HTTP layer's auth code cannot leak a `private` row, because the database
itself refuses it regardless of what the application asks for.

**Critical operational rule:** `nachos-server` MUST connect to Postgres as a
non-superuser, non-table-owner role (`nachos_app` in the test setup). Superusers and
table owners bypass RLS even with `FORCE ROW LEVEL SECURITY` set — if the server ever
connects as the migration/owner role, every tier check silently stops applying.

**Per-request contract:** every query must run inside a transaction that calls
`SET LOCAL app.current_principal = '<uuid>'` (and `app.current_team` when applicable)
*before* touching `entries`, sourced from the authenticated bearer token — never from
a client-supplied field. `current_principal()`/`current_team()` (SQL functions in the
schema) wrap `current_setting(..., true)` with `nullif(..., '')` specifically so a
cleared/never-set session variable fails closed (returns only `common` rows) instead
of throwing `invalid input syntax for type uuid: ""`.

### Proving it

```bash
docker compose -f docker-compose.test.yml up -d
docker exec -i nachos-server-postgres-test-1 psql -U nachos_test -d nachos_test < schema/001_init.sql
# create the non-superuser nachos_app role — see tests/proof_rls.sh header comment
bash tests/proof_rls.sh
```

`tests/proof_rls.sh` seeds two teams and three principals (one pair sharing a team,
one in a different team) and asserts, against the real running container:
- each principal sees their own private entries, their team's team entries, and all
  common entries — nothing else
- a principal cannot see another team's private or team-scoped entries
- a spoofed `INSERT` asserting someone else's `owner_id` is rejected by the database
- `UPDATE`/`DELETE` against another principal's entry affects 0 rows (filtered, not
  erroring) and leaves the data untouched
- an unset/cleared session variable fails closed to common-only, not a crash

This is the acceptance bar for Component 1, not a future "nice to have": RLS
correctness is the entire security model for the company-brain use case.

### Known gaps before this is production-ready

- `teams`/`principals` are not RLS'd themselves (small, admin-managed tables in v1 —
  acceptable for now, revisit if the principal roster grows).
- No pytest/CI wiring yet for the RLS proof — `tests/proof_rls.sh` is a manual
  assertion-based script (exits non-zero on mismatch), not yet wired into a
  test runner. The TS test suite (`npm test`) covers Components 2-4.
- Role creation (`nachos_app`) in the production stack runs automatically via
  `deploy/init/002_create_app_role.sh` on first container init only — schema
  changes after first deploy need a real migration tool (not yet built; v1 is
  a single `schema/001_init.sql`).

## Component 5: Docker Compose deployment

`docker-compose.yml` — Postgres+pgvector, pgbouncer (transaction-pooled, since
many connecting gateways means many short-lived connections), nachos-server
(built from `Dockerfile`), and a backup sidecar (`pg_dump` on an interval,
retention via `find -mtime`). `src/admin.ts` is the admin CLI for
principal/token management (Decision 4: deliberately manual for v1).

```bash
cp .env.example .env   # fill in real secrets, never commit .env
docker compose up --detach
# first-ever boot: schema + nachos_app role auto-apply via docker-entrypoint-initdb.d
docker compose exec -T -e DATABASE_URL="postgresql://<owner>:<pw>@postgres:5432/<db>" \
  nachos-server node dist/admin.js create-team --name <team>
docker compose exec -T -e DATABASE_URL="postgresql://<owner>:<pw>@postgres:5432/<db>" \
  nachos-server node dist/admin.js create-principal --name <name> --team <team>
```

### Real bugs this surfaced (all fixed, all confirmed against the live stack — not reasoned about)

1. **Init script silently skipped.** `deploy/init/002_create_app_role.sh` lacked
   the executable bit; `docker-entrypoint.sh` silently continued past it
   ("Permission denied" logged, but didn't fail the boot). Schema applied, the
   `nachos_app` role never got created. Fixed with `chmod +x`; confirmed by
   tearing the stack down to a fresh volume and re-initializing.
2. **Wrong pgbouncer port.** `edoburu/pgbouncer`'s default internal listen port
   is 5432 regardless of the host-side compose port mapping; `nachos-server`
   was pointed at `pgbouncer:6432` inside the compose network, which nothing
   was listening on. Fixed with an explicit `LISTEN_PORT=6432` env var.
3. **Auth type mismatch.** Postgres 16 defaults to `scram-sha-256` password
   storage; pgbouncer's auto-generated userlist defaulted to md5-hashed
   credentials, so pgbouncer's own login to Postgres failed ("wrong password
   type"). Fixed with `AUTH_TYPE: scram-sha-256` on the pgbouncer service.
4. **Embedder init race (the real one, in application code, not deploy
   config).** `src/embeddings.ts` memoized the *resolved* `Embedder` instance,
   assigned synchronously before `await init()` resolved. A concurrent second
   call saw the variable already truthy and called `.embed()` on a
   not-yet-initialized instance, throwing `"Embedder not initialized."` This
   is exactly how it was caught: a timed-out `curl` request was still running
   server-side when a retry raced it. Fixed by memoizing the in-flight
   **promise**, not the instance (`tests/embeddings.test.ts` is the
   regression test — fires two concurrent cold calls, asserts both succeed).
5. **No persistent model cache.** `nachos-embeddings` caches its local model
   under `~/.cache/nachos-embeddings` by default; without a named volume, every
   container recreate re-downloads ~90MB and the first request after any
   redeploy pays real latency — measured live at 34.8s cold vs 0.2s warm after
   the fix. Added a `model-cache` named volume mounted into the container.
