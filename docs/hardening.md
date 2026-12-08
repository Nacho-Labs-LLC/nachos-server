# Bounded HTTP, deployment and upgrade operations

> Historical v1 HTTP sections below are archival, NOT current request instructions. Use [namespace-v2.md](namespace-v2.md) for current routes/private-only puts/UUID cursors and [RELEASE.md](../RELEASE.md) for current build, ordered002→003 upgrade and rollback. Remote adapters and synthetic installed fixture acceptance exist; live deployment remains separate. RLS/bounds/operational caveats still apply.

## HTTP contract

Bearer tokens bind principals/teams server-side. Put requires string key/title/
summary/category/body and optional private/team/common visibility; no unknown fields.
Malformed JSON, null, wrong types/enums and validation failures return 400. Key,
title and query must be nonblank; NUL is rejected. Limits in UTF-16 code units:
key 256, title 512, summary 4096, category 128, body 131072, query 2048.
Request cap is independently 262144 bytes, including chunked uploads; excess is 413.
Search limit defaults 10, integer 1..100 only; queries are plain text, not tsquery syntax.

`GET /v1/entries?limit=25&after=<last-key>&includeBody=false` returns
`{entries,nextCursor}`. Default 25, max 100, nextCursor null at end. Pass the
URL-encoded cursor back as after. Stable unique key order uses the database
collation; mutable title/category are not ordering keys. No snapshot across writes:
new earlier keys may be missed. Body is omitted by default; request a single entry
or explicitly opt in with includeBody=true. Store.list is now a bounded 25-row array
compatibility helper; traversal callers must use listPage. Search still returns
bounded full-body results. Existing oversized stored rows are not rewritten here.

Owner-only promotion locks the row before reading old visibility, requires one
actual UPDATE and audits in the same transaction. Missing/non-owner returns 404
without audit. Same-tier is idempotent success without UPDATE, audit or team
rebinding. Team promotion requires the caller's team. Audit failure rolls back the
UPDATE. This application integrity check does not make audit tamper-proof against
a compromised DB app credential.

One active embedding inference, eight waiting jobs process-wide; excess returns
503 with Retry-After: 1. No distributed fairness/cancellation guarantee. Init is
single-flight, rejected attempts are evicted with a one-second failure cooldown.
GET /v1/healthz is liveness, not readiness. GET /v1/readyz checks actual DB and
initializes actual model; errors are 503, never synthetic ready. Allow cold model
download latency. Header cap 8192 bytes, header timeout 10s, request timeout 30s,
DB connection timeout 5s and statement timeout 15s are narrow safeguards. Existing
per-principal limiting remains; no forwarded-IP trust or broad new rate limiter.
An upstream proxy/network boundary must bound unauthenticated connections/uploads.

## Fresh deployment safety

In a NEW deployment only, copy .env.example to .env, generate independent app/owner
credentials and run `docker compose up --build --detach`. Do not connect tests to
existing volumes. Fresh volumes apply schema/001_init.sql and the limited-role init
script; restarts do not apply upgrades. API/pgbouncer host ports bind loopback by
default. Off-host bearer-token traffic requires HTTPS termination or an encrypted,
authenticated private network; do not expose cleartext HTTP to an untrusted LAN.
Use a non-owner, non-superuser, non-BYPASSRLS role for API access. Keep admin CLI
owner access separate. RLS cannot protect against wrong identity binding or app
credential compromise. Docker context excludes env/secrets/keys, dependencies, Git,
test/build output and caches. Mutable upstream image tags remain a deployment
reproducibility gap; no unverifiable digest pin was invented.

## Narrow ordered migration for existing installs

Back up first, use a maintenance window, then as the schema owner on the intended
database: `psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1 -f schema/002_token_hash_unique.sql`.
This applies ONLY a unique token_hash index after 001 (fresh 001 includes it), locks
principal writes during the ordinary index build, and is replayable. Duplicate
hashes or an incompatible same-name index abort; no principal deletion or token
rotation is automatic. Resolve duplicates deliberately before retry. No general
migration ledger, online upgrade tool or live migration is supplied. Never rerun
001 on an existing install. This pass ran the migration only on disposable resources.

## Backup/restore rehearsal required before distribution

On a disposable clone, rehearse owner `pg_dump -Fc`, then `pg_restore --exit-on-error`
into a separate empty pgvector-enabled database with matching extension/version.
Recreate limited roles/grants separately; database dumps do not carry global roles.
Never restore production credentials into tests. Verify body checksums/counts,
visibility/audit history, token index and two-principal RLS using the limited app
role; apply pending ordered migrations and check model/DB readiness. Record restore
duration, rollback, protected dump retention/retrieval and exact versions/results.
A running Compose backup sidecar alone is NOT restore evidence. Full independent
backup/restore rehearsal remains unexecuted in this slice.

## Reproduce local tests

Run npm ci, npm run typecheck, npm run build. With modern Node test-runner flags
(Node 24 used locally), run:

`python3 tests/run-disposable.py --host <docker-ssh-host> --host-root <isolated-host-worktree>`

The stdlib-only runner creates a uniquely named pgvector/pgvector:pg16 tmpfs
container with no persistent volume, generates disposable credentials, runs all
nine RLS assertions, opens its own SSH local forward, runs npm tests, then removes
only that container/tunnel and verifies removal. No .env/runtime credentials are
read. Tests cover actual model inference, owner/non-owner/concurrent audit, rollback,
zero-row updates, HTTP validation/chunked 413, scoped pagination, readiness and
fresh/existing token-index cases. A deterministic rejected-init test complements,
not replaces, actual model smoke. No server lint/format script exists. The product
Node >=20.9 floor is unchanged; test-runner flags need a modern development Node.
