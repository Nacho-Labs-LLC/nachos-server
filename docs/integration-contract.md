# Company-brain integration boundary and unresolved gates

> Historical hardening contract. **Namespace/API sections are superseded by [namespace-v2.md](namespace-v2.md)**: v1 entries/search return410; v2 UUIDs, owner aliases, ID cursors, private-only put, model metadata and offline003 migration now exist. Unchanged RLS/bounds/operational caveats still apply. No adapters or full pilot exist.

Decision-ready local contract; not a remote implementation or feature-parity claim.
Source assessment: server ad607d9, MCP f21e1a4, plugin remote main
8c38a78b521ff5c9eeb82fcccb4c8032c7a2826a. The plugin's canonical 1605d33
plus four local commits/untracked docs is preserved, not integrated or retested here.

## Recommended ownership

Server is authoritative for shared entry state, search, identity/ACL and successful
visibility-transition audit. Embedding library supplies model/vector primitives;
Hermes plugin and MCP adapt workflow/protocol, not parallel full-corpus indexes of
server-private data. The server's current 384-dimensional vector column is a hard
model compatibility constraint; equal dimension alone does not make models or
query/document prefixes interchangeable. Persist model identity/version before
migration or mixing clients; remote Bedrock dimensions commonly differ.

One company per deployment. `common` means all authenticated principals of that
company, not all companies or public internet. RLS guards row filters, not wrong
identity assignment or compromised DB app credentials. Callers may not choose their
own owner/team; bind each bearer token to principal/team server-side. Team changes,
revocation, cached recall, resources and stats must all have the same access scope.
No local shared-directory-to-common equivalence is authorized.

## Actual seams and gaps

| Surface | Actual state | Required contract before remote clients |
| --- | --- | --- |
| Server `src/store.ts`, `src/server.ts` | key/title/summary/category/body/visibility, CRUD/list/search/promotion | Stable IDs vs slugs; team/owner namespace; collision/link/provenance mapping; compatibility and version negotiation |
| Plugin `nachos_core/store/base.py`, sqlite_store.py, md_store.py | Local storage abstraction; recall builds local lexical/vector indexes | Add server-side retrieval seam, not a CRUD swap that downloads all private bodies; normalize ranking/threshold semantics |
| Plugin `nachos_core/toc.py`, memory.py | Manifest intentionally includes every title, even over budget; profile/shared semantics | Bounded manifest/navigation and access-scoped cache invalidation/revocation; current server key pagination is only a primitive |
| Plugin history.py, snapshots.py, reconciliation code | Local provenance, links, supersession, history/revert and reconciliation workflows | Explicit capabilities, atomicity and unsupported-operation errors; server superseded_by column alone is not these APIs |
| MCP `src/index.ts`, config.ts | id/text/metadata, batch, filters, clear, resources/stats; local JSON SemanticSearch store | Mapping to server fields/visibility; batch atomicity/idempotency; bounded clear semantics; resource/stat scoping; no remote storage implemented |
| Embeddings | Server ^0.7.0, MCP ^0.6.0 dependency lines | Pin actual model/vector/dimension/prefix/score contract for pilot; do not silently re-embed or reinterpret similarity thresholds |

No reviewed remote revision implements a Hermes RemoteHTTPStore or MCP remote
storage selector. MCP provider selects embedding generation (transformers/bedrock),
not storage location; `remote` and typos are now rejected. No remote adapter or
namespace redesign is part of this slice.

The global server key primary key means a cross-owner same-slug private put fails
rather than creating independent entries. Keep that as a design gate. Decide stable
entry IDs, owner/team key namespaces, rename/link rules and collision handling once,
then carry that decision to both clients and migration tooling. Do not hide the
collision by overwriting, promoting to common, or assuming a title is identity.

Search orders by a weighted lexical/semantic score but exposes semantic rank today.
Agree score meaning, threshold, tie behavior and truncation before client parity
claims. Local recall and server search are not transparently interchangeable.

MCP reserved metadata validation protects new index and batch writes. It does not
repair legacy malformed stores or convert local store metadata into server ACLs.
Local tools/resources currently expose the entire single configured local index to
that MCP process's caller; that is not proof of scoped remote resources/stats.

## Migration and distribution hold

Require inventory of IDs, owners, teams, links, provenance/history and source model;
explicit visibility assignment; dry-run collision report; resumable/idempotent copy;
checksummed reconciliation; rollback without duplicate writes; model compatibility;
access/revocation verification; ordered schema upgrades and demonstrated independent
restore. The new token index migration is narrow, not this migration system. No live
memory read/copy/migration or backup/restore rehearsal occurred in this hardening pass.

## Smallest next pilot (not implemented)

After namespace and retrieval contract decisions, use one disposable company DB,
two principals on different teams and two clients (one plugin, one MCP), each with
its own token. Prove private exclusion through get/search/list/resources/stats and
caches, explicit owner promotion to team/common with exact audit, denial of non-owner
mutation, revocation/team-change cache invalidation, bounded navigation, model/score
agreement and one provenance/history operation or explicit unsupported result.
Include same-slug collision, failed batch/retry idempotency and resumable import/
rollback followed by independent restore. Keep employer/family contexts separate.
Only then discuss a limited distribution; this document does not authorize it.
