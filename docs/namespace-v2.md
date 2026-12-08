# Company-brain API v2 contract

Status: implemented in unpublished server0.2.0/plugin0.8.0/MCP0.6.0 candidates. Earlier isolated synthetic-fixture acceptance is not live deployment or release acceptance. Source-binding notes below are historical provenance, not consumer prerequisites.

## Source binding and boundaries

- Server base `0d2f1011575ae0fc7594483a07fbbf4b6f9913ab`, branch `company-brain/dogfood-server`, `/workspace/.worktrees/company-brain-dogfood-server` (host `/mnt/cache/workspaces/.worktrees/company-brain-dogfood-server`).
- MCP base `8596ccaf0fed6222481db2e6abec7a52619fa13f`, branch `company-brain/dogfood-mcp`, corresponding isolated worktree. Only security prerequisite changed; no remote adapter.
- Plugin contract source ONLY `8c38a78b521ff5c9eeb82fcccb4c8032c7a2826a`, `/workspace/.worktrees/company-brain-plugin-review`. Canonical `1605d33ad084bf670729bce736a6ce4448b42135` and its existing four reconciliation commits/two untracked docs untouched.
- Actual seams inspected: server `src/{auth,db,store,server,validation,embeddings}.ts`, schema001/002; MCP `package.json`/lock and existing `src/{config,index,metadata}.ts` assessment in accepted integration contract; plugin `nachos_hermes/memory_provider.py` and accepted integration contract; installed `/opt/hermes/agent/memory_provider.py`.
- Hermes official memory/provider documentation: https://hermes-agent.nousresearch.com/docs/user-guide/features/memory/ and https://hermes-agent.nousresearch.com/docs/user-guide/features/memory-providers/ . Built-in memory is profile-local and frozen at session start. Installed `MemoryProvider.initialize(..., hermes_home, agent_context, ...)`, `system_prompt_block`, `prefetch`, `handle_tool_call` are real seams, not newly invented hooks. Each manager must own a fresh profile-bound instance; worker threads carry contextvars. Stage2 must preserve primary-only writes (including excluding cron/subagent/flush) and scope secrets during initialization. No hooks, profiles or configuration changed here.

One company/trust domain per server. `common` means its authenticated principals, not public or multi-company tenancy. Distinct profile = distinct server principal/token. Explicit clients of one profile may share that principal; unrelated profiles must not share one token. Token hash resolves principal/team from DB on each HTTP request. Request fields cannot set owner/team/model/ID or authorization. Employer and family stores never become Nacho company memory by inference. USER/SOUL/skills/checkpoints/capture remain local.

## Identity and visibility

`Entry`: `{id,ownerId,key,title,summary,category,body,visibility,teamId,embeddingModel,createdAt,updatedAt}`. `id` is server-generated UUID, immutable along with `ownerId`; `key` is a case-sensitive, non-normalized owner-scoped alias, unique on `(owner_id,key)`. IDs are references; titles/aliases are not cross-owner references. Two owners can independently store `deployment-conventions`; neither can overwrite the other. Promotion/demotion and rename preserve ID/custody. Rename to another of the SAME owner's aliases returns409, even if the target is itself shared. Another owner's alias is irrelevant. Repeating a rename to its current alias succeeds. No automatic merge, custody transfer, cross-owner alias search or guessed slug resolution.

New writes are private. Supplying team/common on put returns400; sharing ONLY through explicit owner promotion. A put updating an existing alias changes content/model/timestamp but preserves visibility/team/ID. Owner may read/mutate own entries even after leaving a team. Team reads require current authenticated team matching the entry's stored team. A real visibility transition to team binds the owner's CURRENT team; same-tier replay is a no-op, not team rebinding. Common is readable across teams. Only owner can delete/rename/promote; denied/missing IDs return indistinguishable404 without bodies/audit. FORCE RLS policies remain, with explicit owner predicates on mutation. RLS is not a sandbox against incorrect app identity or compromised DB credentials. Audit is append-only for app role, not tamper-proof against compromised application SQL access.

## Version boundary and routes

**Explicit breaking API version:** authenticated `/v1/entries`, descendants and `/v1/search` return410 `{error,code:"api_version_retired"}`. They NEVER reinterpret a legacy global key as an owner alias or UUID. Unauthenticated requests still401; request/rate bounds still apply. Existing v1 clients must stop and negotiate v2. No silent compatibility promise. `/v1/healthz` and `/v1/readyz` are retained unchanged as operational probes.

All v2 operations require bearer auth:

| Method/route | Meaning/result |
| --- | --- |
| GET `/v2/capabilities` | apiVersion2; UUID identity; owner aliases; private default; actual initialized provider model ID (nullable when unavailable in provider) and dimensions; limits, search semantics and unsupported list |
| POST `/v2/entries` | owner-alias upsert with `{key,title,summary,category,body,visibility?:"private"}`;200 `{ok:true,entry}`; returns canonical ID |
| GET `/v2/aliases?key=:encodedValue` | Exact owner alias including dots/slashes/percent/case; one nonempty key, no extra parameters;200 `{entry}` or404. Legacy path form remains for ordinary aliases. |
| GET `/v2/stats` | Readable counts, decimal strings, fixed four counts; no global hidden totals |
| GET `/v2/manifest`, `/v2/resources` | Readable metadata pages; default25/max100, UUID cursor; no all-page body hydration |
| GET `/v2/entries/:uuid` | RLS-scoped shared/own ID lookup;200 `{entry}` or404 |
| DELETE `/v2/entries/:uuid` | owner-only;200 `{ok:true}` or404 `{ok:false}` |
| PATCH `/v2/entries/:uuid/alias` | owner-only rename `{key}`;200 `{entry}` or404/409 |
| POST `/v2/entries/:uuid/promote` | owner-only `{visibility:"private"|"team"|"common"}`;200 `{ok:true}` or404/400 |
| GET `/v2/entries?limit=25&after=:uuid&includeBody=false` | `{entries,nextCursor}`; default25/max100, ID ascending; metadata omits body; `after` is last returned UUID; includeBody=true explicit |
| GET `/v2/search?q=:text&limit=10` | `{results}` with bounded complete Entries plus `rank`; max100 |

List/search expose only access-filtered rows. No global counts, hidden aliases, inaccessible bodies or metadata are returned. Pagination is NOT a snapshot across writes: earlier newly inserted UUIDs may be missed. IDs returned by list/search are the shared retrieval reference. Alias lookup never picks a visible foreign entry.

Bounds preserved:262144 request bytes; UTF-16 limits key256/title512/summary4096/category128/body131072/query2048; nonempty key/title/query, no NUL; strict objects/unknown-field rejection; limit integer1..100. Body streams also capped.400 malformed input/UUID/encoding,401 auth,404 missing/denied/unsupported route,409 own alias conflict,410 retired API,413 bytes,429 principal rate,503 embedding overload with Retry-After:1.500 is not success. One active inference/eight queued; existing timeouts/readiness retained. Historical oversized rows are not silently rewritten.

Search orders descending by `0.6*cosine_similarity + 0.4*ts_rank`, ties by UUID. Rows without vectors have NULL combined score and sort last; returned `rank` is **cosine only**, nullable when there is no vector. It is not the combined order score, probability, local plugin threshold or MCP similarity parity. No server threshold/filter parity claimed. Query/document embeddings are server-generated only. Default provider is `Xenova/all-MiniLM-L6-v2`,384 dims; new content writes persist actual provider model ID in `embedding_model` and expose `embeddingModel`. Legacy vectors remain unchanged with NULL model identity: unknown is NOT asserted compatible. Same dimension is not proof of compatible models/prefixes. Capabilities report the running model, not historical-vector provenance. No mixed-model migration or reindex is automatic.

## Retry, atomicity and audit

Owner-alias put is atomic upsert; repeating the same alias preserves ID, content last-committed-write wins (no optimistic revision preconditions). Deleted then recreated aliases get NEW IDs; old IDs never resolve to a replacement. Delete returns404 on replay. Rename replay succeeds while current alias matches; concurrent conflict returns409, no partial rename. Promotion locks by ID/owner, checks exactly one updated row, inserts `(entry_id,entry_key snapshot,actor_id,from_tier,to_tier)` in the SAME transaction; failed audit rolls back state. Same-tier replay produces no audit. Concurrent transitions chain correctly. Network timeout may hide a committed operation: caller must read canonical ID/own alias before retry. There is NO idempotency-key registry, exactly-once request guarantee or batch API.

Unsupported: batch/atomic-batch, history, revert, reconciliation, provenance, idempotency-key and optimistic-CAS guarantees. Plugin/MCP remote adapters expose bounded access-filtered manifests/resources/stats without a local corpus or stale fallback. Sequential client multi_put (max25) can commit a prefix; unknown outcomes require canonical own-alias readback before resume. No exactly-once or atomic multi-put guarantee. Local metadata/capture/history is not server authorization or feature support.

## Offline ordered migration and rollback

Separate schema-owner role, stopped writers, verified backup retained. Fresh bootstrap applies001,002,003; existing schema applies002 then003, never reruns001. Compose mounts ordered upgrades on fresh initialization only; it does not upgrade an existing volume. See [release operations](../RELEASE.md) before any live change.

003 is one transaction with advisory lock and table locks. Existing global keys are unique: preserve each exact key as its owner's alias and immutable `legacy_key`, allocate one UUID per row without deletion/merge/suffixes, leave body/vector/owner/visibility/timestamps intact, convert `superseded_by` references by old globally unique key to target UUID. Same-slug import collisions outside this old schema are NOT auto-resolved. Ledger version3 makes successful replay preserve assigned IDs. Conflicting DDL/constraint failure rolls back all schema/data changes and permits correction/retry. Migration ownership/ACL remains separate from API app role; FORCE RLS/grants retained.

Existing audit rows are retained EXACTLY with `entry_id=NULL`: historical global keys were reusable after deletion, so neither actor nor timestamp makes their ID attribution provable. Their `entry_key` remains historical text, never silently rebound as a current shared reference. All NEW promotion audits include immutable UUID, including after rename/deletion. No audit FK to entries: deleting entries must not erase history. Supersession remains DB reference only; there is no history/reconciliation API.

`003_entry_namespace.rollback.sql` is an explicit offline lossless-schema rollback ONLY before namespace writes: refuses any new row (NULL legacy_key), changed alias, persisted model identity, duplicate global alias or new ID-bearing audit. On refusal its transaction leaves the v2 database intact. Otherwise restores original global PK and supersession text links, preserving original contents/audits; removes new columns and ledger version3. Reapplying forward after successful offline rollback allocates new UUIDs: do not expose these provisional IDs before the migration is accepted. Once clients write v2, use separately rehearsed backup restore/reconciliation, NOT forced down-migration. No live restore rehearsal or local-memory import is claimed.

Model compatibility: equal384 dimensions is insufficient; dtype, pooling, normalization and query/document prefixes define vector space. Capabilities describe the running provider, not compatibility of legacy unknown-model vectors. No automatic mixed-model reindex. [REMOTE.md](../REMOTE.md) documents client retries and [RELEASE.md](../RELEASE.md) documents build, ordered migration and separate-empty-DB recovery.
