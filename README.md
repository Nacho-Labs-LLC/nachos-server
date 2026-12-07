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
- No pytest/CI wiring yet — `tests/proof_rls.sh` is a manual proof script, not
  (yet) wired into a test runner. Needed before Component 2 lands on top of this.
- Role creation (`nachos_app`) is currently manual/inline in test setup, not yet
  scripted as part of schema bootstrap for a real deployment.
