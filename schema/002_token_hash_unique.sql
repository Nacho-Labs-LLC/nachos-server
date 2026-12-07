-- Ordered, narrow upgrade after 001. Run as schema owner with psql -v ON_ERROR_STOP=1.
-- Maintenance window: ordinary index build locks principal writes. No row deletion,
-- credential rotation or duplicate repair is automatic. Duplicate hashes abort.
BEGIN;
LOCK TABLE principals IN SHARE MODE;
CREATE UNIQUE INDEX IF NOT EXISTS principals_token_hash_uidx ON principals (token_hash);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'token_hash'
    WHERE i.indrelid = 'principals'::regclass AND c.relname = 'principals_token_hash_uidx'
      AND i.indisunique AND i.indisvalid AND i.indisready
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnatts = 1 AND i.indkey[0] = a.attnum
  ) THEN RAISE EXCEPTION 'principals_token_hash_uidx exists but is not the expected unique token index';
  END IF;
END $$;
COMMIT;
