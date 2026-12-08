# 0.2.1 — dependency refresh candidate (unpublished)

- Refresh pg, types and tooling; preserve API v2, schema, model384, ACL/RLS and Node >=20.9.0 consumers.
- Pin maintained Node26.14.0 stable Debian13 build/distroless nonroot runtime and PgBouncer1.26.1. Remove genuinely unused shell/ACL-linked utilities from the HTTP image by using the supported minimal base; no cross-distro library transplant. Entrypoint/health use /nodejs/bin/node directly.
- Use a new UID65532-owned model-cache-nonroot volume; preserve the previous cache and PostgreSQL volumes for rollback. See docs/container-dependencies.md for ownership, external ACL-tooling and exact security holds.
- Track statement_timeout through transaction pooling, cancellation and cross-client reset. No PostgreSQL major migration/live changes.
- See docs/container-dependencies.md; package audits do not waive image findings.

# 0.2.0 — published API v2 source release

This is the pre-1.0 minor breaking boundary from 0.1.0: authenticated v1 entry/search routes return 410; health/readiness probes remain at v1. Upgrade clients together: hermes-plugin-nachos 0.8.0 and @nacho-labs/mcp-semantic-search 0.6.0. Neither client enables remote storage by default.

- UUID entry identity, immutable owner custody, exact owner-scoped aliases and private-at-creation writes; sharing is a separate, audited owner action.
- Fresh authorization on every request; current-team ACLs, transactional promotions and safe same-tier replay after team changes.
- Bounded manifests, stats, resources, search, embeddings and HTTP work. Remote clients do not promise local history/reconciliation or exactly-once writes.
- `npm pack` now builds and includes executable JavaScript, declarations and ordered SQL migrations. `npm run test:package` inspects the actual npm payload. The npm archive is a compiled runtime package, NOT a Docker build context. The tracked source archive (including Dockerfile, lockfile, src, compose and init scripts) is the Docker build context.

## Build and release route

`npm ci && npm run typecheck && npm run build && npm run test:package`; the real DB suite requires a disposable DB, never a live DATABASE_URL. Build the source archive with `docker build -t nachos-server:0.2.0 .`. No server release publisher, registry destination or public npm package currently exists in the inspected repository. The coordinator must inspect private repository protections before merge and use the approved existing publication surface; a local npm tarball is NOT registry publication. No new publisher or credentials are configured by this candidate.

## Data and rollback

Use one Nacho home trust domain, not employer/family pooling. New principals require distinct tokens; API DB role must be non-owner/NOSUPERUSER/NOBYPASSRLS. Never publish the DB port. Bind the API privately behind controlled HTTPS before enrolling remote clients; compose's development port is not production ingress policy.

Fresh empty DB bootstrap is 001, 002, 003 then the app grants; entrypoint init does not upgrade an existing volume. Existing DB: stop writers, take and verify a raw backup, apply 002 then 003 as schema owner. Preserve ACL/RLS, old rows/vectors/timestamps and audit history. The app cannot perform schema migrations. See docs/namespace-v2.md and REMOTE.md for exact constraints and v2 semantics; historical stage labels there are not current release acceptance.

Before any v2 writes, 003 rollback is guarded and may refuse unsafe reversal. After v2 writes, never force down-migration: stop writes and restore a verified backup into another approved EMPTY DB, reconcile post-backup writes separately, then switch endpoints. Adapter rollback restores exact local selector/config and the previously released plugin/MCP bytes; it does not delete remote data or reverse remote writes.
