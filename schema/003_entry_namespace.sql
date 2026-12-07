-- Offline, owner-role migration. Apply 001 then 002 then 003, with writers stopped.
-- No destructive collision resolution: old global keys are already unique.
BEGIN;
SELECT pg_advisory_xact_lock(773003);
CREATE TABLE IF NOT EXISTS nachos_schema_versions (version integer PRIMARY KEY);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM nachos_schema_versions WHERE version = 3) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'principals_token_hash_uidx'::regclass AND indisunique) THEN
    RAISE EXCEPTION 'apply migration 002 first';
  END IF;
  LOCK TABLE entries, visibility_audit_log IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE entries ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
  ALTER TABLE entries ADD COLUMN embedding_model text;
  ALTER TABLE entries ADD COLUMN legacy_key text;
  UPDATE entries SET legacy_key = key;
  ALTER TABLE entries ADD COLUMN superseded_by_id uuid;
  UPDATE entries e SET superseded_by_id = target.id FROM entries target WHERE e.superseded_by = target.key;
  ALTER TABLE entries DROP COLUMN superseded_by;
  ALTER TABLE entries DROP CONSTRAINT entries_pkey;
  ALTER TABLE entries ADD PRIMARY KEY(id);
  ALTER TABLE entries ADD CONSTRAINT entries_superseded_by_id_fkey FOREIGN KEY(superseded_by_id) REFERENCES entries(id);
  ALTER TABLE visibility_audit_log ADD COLUMN entry_id uuid;
  -- Legacy audit keys were reusable even after deletion. No old audit identity can
  -- be proven from a key alone: retain every record but leave entry_id NULL.
  ALTER TABLE entries ADD CONSTRAINT entries_owner_key_unique UNIQUE(owner_id,key);
  ALTER TABLE entries ADD CONSTRAINT entries_legacy_key_unique UNIQUE(legacy_key);
  INSERT INTO nachos_schema_versions(version) VALUES(3);
END $$;
CREATE OR REPLACE FUNCTION entries_immutable_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.legacy_key IS DISTINCT FROM OLD.legacy_key THEN
    RAISE EXCEPTION 'entry identity and custody are immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS entries_immutable_identity ON entries;
CREATE TRIGGER entries_immutable_identity BEFORE UPDATE ON entries FOR EACH ROW EXECUTE FUNCTION entries_immutable_identity();
COMMIT;
