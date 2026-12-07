-- Offline rollback only. Stop writers, retain a tested backup and use owner role.
-- Abort rather than collapse owner-scoped aliases or discard v2 audit identities.
BEGIN;
SELECT pg_advisory_xact_lock(773003);
LOCK TABLE entries, visibility_audit_log IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM nachos_schema_versions WHERE version=3) THEN
    RAISE EXCEPTION 'namespace migration 003 is not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM entries WHERE legacy_key IS NULL OR key IS DISTINCT FROM legacy_key OR embedding_model IS NOT NULL)
     OR EXISTS (SELECT key FROM entries GROUP BY key HAVING count(*) > 1)
     OR EXISTS (SELECT 1 FROM visibility_audit_log WHERE entry_id IS NOT NULL) THEN
    RAISE EXCEPTION 'v2 namespace writes prevent lossless v1 rollback; restore isolated backup instead';
  END IF;
END $$;
DROP TRIGGER entries_immutable_identity ON entries;
DROP FUNCTION entries_immutable_identity();
ALTER TABLE entries ADD COLUMN superseded_by text;
UPDATE entries e SET superseded_by=target.key FROM entries target WHERE e.superseded_by_id=target.id;
ALTER TABLE entries DROP COLUMN superseded_by_id;
ALTER TABLE entries DROP CONSTRAINT entries_owner_key_unique;
ALTER TABLE entries DROP CONSTRAINT entries_legacy_key_unique;
ALTER TABLE entries DROP CONSTRAINT entries_pkey;
ALTER TABLE entries ADD PRIMARY KEY(key);
ALTER TABLE entries ADD CONSTRAINT entries_superseded_by_fkey FOREIGN KEY(superseded_by) REFERENCES entries(key);
ALTER TABLE visibility_audit_log DROP COLUMN entry_id;
ALTER TABLE entries DROP COLUMN id;
ALTER TABLE entries DROP COLUMN embedding_model;
ALTER TABLE entries DROP COLUMN legacy_key;
DELETE FROM nachos_schema_versions WHERE version=3;
COMMIT;
