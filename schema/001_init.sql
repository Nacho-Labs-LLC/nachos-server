-- Component 1: schema + Row-Level Security for the nachos-server "company brain".
-- RLS filters visibility for the identity assigned by trusted application code.
-- It does not protect against incorrect auth identity binding or compromised app
-- credentials (which can set these identity GUCs). One company per deployment.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

CREATE TYPE visibility_tier AS ENUM ('private', 'team', 'common');

CREATE TABLE teams (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text UNIQUE NOT NULL
);

CREATE TABLE principals (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name          text UNIQUE NOT NULL,
    team_id       uuid REFERENCES teams(id),
    token_hash    text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_used_at  timestamptz
);

-- Also applied to existing installs by ordered migration 002_token_hash_unique.sql.
CREATE UNIQUE INDEX principals_token_hash_uidx ON principals (token_hash);

CREATE TABLE entries (
    key               text PRIMARY KEY,
    title             text NOT NULL,
    summary           text NOT NULL,
    category          text NOT NULL,
    body              text NOT NULL,
    owner_id          uuid NOT NULL REFERENCES principals(id),
    team_id           uuid REFERENCES teams(id),
    visibility        visibility_tier NOT NULL DEFAULT 'private',
    embedding         vector(384),  -- default local model dim (e.g. MiniLM); configurable
    search_vector     tsvector GENERATED ALWAYS AS (
                          to_tsvector('english', title || ' ' || summary || ' ' || body)
                      ) STORED,
    superseded_by     text REFERENCES entries(key),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    approx_timestamps boolean NOT NULL DEFAULT false,
    CONSTRAINT team_required_for_team_visibility
        CHECK (visibility <> 'team' OR team_id IS NOT NULL)
);

CREATE INDEX entries_search_idx ON entries USING GIN (search_vector);
CREATE INDEX entries_embedding_idx ON entries USING hnsw (embedding vector_cosine_ops);
CREATE INDEX entries_owner_idx ON entries (owner_id);
CREATE INDEX entries_team_idx ON entries (team_id) WHERE team_id IS NOT NULL;

-- Immutable audit log for visibility promotions/demotions (Decision 3: self-service,
-- no admin gate, accountability-after-the-fact instead of friction-before-the-fact).
CREATE TABLE visibility_audit_log (
    id          bigserial PRIMARY KEY,
    entry_key   text NOT NULL,
    actor_id    uuid NOT NULL REFERENCES principals(id),
    from_tier   visibility_tier NOT NULL,
    to_tier     visibility_tier NOT NULL,
    at          timestamptz NOT NULL DEFAULT now()
);
-- No UPDATE/DELETE grants issued on this table anywhere in the app layer — append-only.

ALTER TABLE entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE entries FORCE ROW LEVEL SECURITY;  -- applies even to the table owner role

-- The app connection role must NEVER be a superuser/table-owner that bypasses RLS.
-- nachos-server connects as this role; schema migrations run as a separate owner role.
-- (Role creation is environment-specific — see docs/deployment.md — not inlined here
-- so this script stays idempotent and environment-agnostic.)

-- current_principal()/current_team(): a custom GUC that was SET then RESET (or never
-- SET on a pooled connection) reads back as '' — NOT NULL — and ''::uuid throws instead
-- of failing closed. nullif() turns that into NULL first so the cast never errors; an
-- absent/cleared session var then correctly yields "no private/team rows", not a crash.
CREATE FUNCTION current_principal() RETURNS uuid AS $$
    SELECT nullif(current_setting('app.current_principal', true), '')::uuid
$$ LANGUAGE sql STABLE;

CREATE FUNCTION current_team() RETURNS uuid AS $$
    SELECT nullif(current_setting('app.current_team', true), '')::uuid
$$ LANGUAGE sql STABLE;

CREATE POLICY entries_select ON entries FOR SELECT
    USING (
        visibility = 'common'
        OR owner_id = current_principal()
        OR (
            visibility = 'team'
            AND team_id IS NOT NULL
            AND team_id = current_team()
        )
    );

CREATE POLICY entries_insert ON entries FOR INSERT
    WITH CHECK (owner_id = current_principal());

CREATE POLICY entries_update ON entries FOR UPDATE
    USING (owner_id = current_principal())
    WITH CHECK (owner_id = current_principal());

CREATE POLICY entries_delete ON entries FOR DELETE
    USING (owner_id = current_principal());

-- Audit log: any authenticated principal may insert a row about their OWN action;
-- nobody may update or delete (append-only, enforced by omitting those policies
-- entirely combined with FORCE ROW LEVEL SECURITY + no bypass role).
ALTER TABLE visibility_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE visibility_audit_log FORCE ROW LEVEL SECURITY;

CREATE POLICY audit_insert ON visibility_audit_log FOR INSERT
    WITH CHECK (actor_id = current_principal());

CREATE POLICY audit_select ON visibility_audit_log FOR SELECT
    USING (actor_id = current_principal());

-- teams/principals are not row-level-secured in v1 (small, admin-managed tables);
-- revisit if the principal roster grows large enough that team membership itself
-- becomes sensitive.
