#!/bin/sh
# Runs automatically on first container init (docker-entrypoint-initdb.d), after
# 001_init.sql (schema/RLS). Creates the non-superuser, non-table-owner app role
# nachos-server actually connects as -- see schema/001_init.sql and README.md
# for why this MUST stay non-superuser (superusers bypass RLS regardless of
# FORCE ROW LEVEL SECURITY).
set -eu

: "${NACHOS_APP_USER:?NACHOS_APP_USER is required}"
: "${NACHOS_APP_PASSWORD:?NACHOS_APP_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-SQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$NACHOS_APP_USER') THEN
      CREATE ROLE $NACHOS_APP_USER LOGIN PASSWORD '$NACHOS_APP_PASSWORD';
    END IF;
  END
  \$\$;

  GRANT CONNECT ON DATABASE $POSTGRES_DB TO $NACHOS_APP_USER;
  GRANT USAGE ON SCHEMA public TO $NACHOS_APP_USER;
  GRANT SELECT, INSERT, UPDATE, DELETE ON entries TO $NACHOS_APP_USER;
  GRANT SELECT, INSERT ON visibility_audit_log TO $NACHOS_APP_USER;
  GRANT SELECT ON teams, principals TO $NACHOS_APP_USER;
  GRANT UPDATE (last_used_at) ON principals TO $NACHOS_APP_USER;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO $NACHOS_APP_USER;
SQL

echo "nachos_app-equivalent role '$NACHOS_APP_USER' created and granted."
