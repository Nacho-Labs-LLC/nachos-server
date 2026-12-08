# Company-brain integration boundary

Current contracts: [API/identity/model/retry](namespace-v2.md), [client enrollment](../REMOTE.md), [build/migration/rollback](../RELEASE.md). API v2 uses immutable UUIDs and exact owner-scoped aliases. Hermes0.8.0/MCP0.6.0 candidates implement opt-in remote storage; local remains default. These are unpublished candidates, not installed-release claims.

Server owns storage, embeddings, search ordering, ACL and successful visibility-transition audit. Clients do not download/rebuild a private corpus or return stale cached remote content. Common means authenticated principals in one deployment, not public/multi-company tenancy. Distinct unrelated profiles need distinct principals. Local shared directories do not imply server sharing. Employer/family data is not imported by this release.

Local provenance/history/revert/reconciliation and atomic batch are not remote APIs. Resources/stats/manifest are bounded and access-filtered; sequential client multi_put can commit prefixes and unknown outcomes require canonical readback. Equal vector dimensions do not imply model/prefix/dtype compatibility. Server embeddings0.7 and MCP local embeddings0.6 have separate intentional contexts; remote clients use the server's model.

Historical namespace/pilot gaps have been implemented and independently tested with synthetic fixtures, not deployed here. No general existing-memory migration system, mixed-model reindex, hosted CI or real-home operational acceptance is implied. Preserve complete local state and use fresh processes for rollback. See RELEASE for separate configuration, schema and data recovery constraints.
