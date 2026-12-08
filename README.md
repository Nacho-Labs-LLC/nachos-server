# nachos-server

Self-hosted Postgres+pgvector memory backend with private/team/common visibility.
**One company per deployment**, not isolated multi-company tenancy. Common means
all principals in that deployment, not public internet or another company.

See [integration boundary and gaps](docs/integration-contract.md) and
[HTTP/deployment/upgrade operations](docs/hardening.md) for the current contract.

## Status

This unpublished candidate implements API v2 and opt-in remote clients: server 0.2.0, Hermes plugin 0.8.0 and MCP 0.6.0. Local client storage remains default. See [RELEASE.md](RELEASE.md) for distribution/build/rollback and [REMOTE.md](REMOTE.md) for enrollment. The [authoritative v2 contract](docs/namespace-v2.md) covers UUID identity, owner aliases, model and retries. Authenticated v1 entry/search returns410; `/v1/healthz` and `/v1/readyz` remain probes. Synthetic-fixture acceptance is not publication, Windows or live-home acceptance. No general existing-memory migration is implied.

## Component 1: schema + Row-Level Security

`schema/001_init.sql` — tables (`teams`, `principals`, `entries`, `visibility_audit_log`),
the `visibility_tier` enum, and RLS policies that defend against missing row filters
for the identity assigned by trusted app code. Incorrect token/principal/team binding
can leak data; a compromised app credential can set identity GUCs and forge its own
audit records. The audit is not tamper-proof against compromised application access.

**Critical operational rule:** `nachos-server` MUST connect to Postgres as a
non-superuser, non-table-owner role (`nachos_app` in the test setup). Superusers and
BYPASSRLS roles bypass RLS even with FORCE set. FORCE does apply to table owners,
but owners can alter policies. Never give the API migration/owner credentials.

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
# Apply schema/002_token_hash_unique.sql and schema/003_entry_namespace.sql next.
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
- No hosted CI wiring yet for the RLS proof. `tests/run-disposable.py` runs
  the assertion-based tests/proof_rls.sh plus the TS suite against its own isolated
  resources and verifies cleanup; see docs/hardening.md.
- Role creation (`nachos_app`) in the production stack runs automatically via
  `deploy/init/002_create_app_role.sh` on first container init only — schema
  changes after first deploy are not automatic. The only bounded ordered upgrade
  includes schema/002_token_hash_unique.sql followed by schema/003_entry_namespace.sql;
  see docs/namespace-v2.md for replay, offline rollback and refusal rules. No general upgrade
  framework exists. Never rerun 001 on an existing database.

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
  nachos-server /nodejs/bin/node dist/admin.js create-team --name <team>
docker compose exec -T -e DATABASE_URL="postgresql://<owner>:<pw>@postgres:5432/<db>" \
  nachos-server /nodejs/bin/node dist/admin.js create-principal --name <name> --team <team>
```

**Enrollment warning:** `create-principal --name NAME` generates a new token and replaces the team/token hash when NAME exists. Inspect the intended principal first; never replay enrollment as a health check. Token output is secret: keep it out of ordinary logs/evidence.

### Historical deployment findings (not fresh live-stack acceptance in this pass)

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
