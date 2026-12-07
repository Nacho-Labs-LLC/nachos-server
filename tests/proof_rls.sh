#!/usr/bin/env bash
# Component 1 proof: actually exercise RLS against the live Postgres container as the
# non-superuser app role. This is NOT a unit test with mocks — it's the real
# acceptance bar (see docs/architecture — "verified means real backend, no mocks").
set -euo pipefail

PSQL="docker exec -i nachos-server-postgres-test-1 psql -U nachos_app -d nachos_test -v ON_ERROR_STOP=1"

echo "=== seed teams + principals (as superuser, these tables aren't RLS'd in v1) ==="
docker exec -i nachos-server-postgres-test-1 psql -U nachos_test -d nachos_test <<'SQL'
INSERT INTO teams (id, name) VALUES
  ('11111111-1111-1111-1111-111111111111', 'deposco'),
  ('22222222-2222-2222-2222-222222222222', 'other-team');

INSERT INTO principals (id, name, team_id, token_hash) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'nate',    '11111111-1111-1111-1111-111111111111', 'x'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'adiutor', '11111111-1111-1111-1111-111111111111', 'x'),
  ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'rando',   '22222222-2222-2222-2222-222222222222', 'x');
SQL

echo
echo "=== as 'nate': insert one entry per tier ==="
$PSQL <<'SQL'
SET app.current_principal = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
SET app.current_team = '11111111-1111-1111-1111-111111111111';

INSERT INTO entries (key, title, summary, category, body, owner_id, team_id, visibility)
VALUES
  ('nate-private', 'Nate private', 'summary', 'test', 'body', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', NULL, 'private'),
  ('nate-team',    'Nate team',    'summary', 'test', 'body', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'team'),
  ('nate-common',  'Nate common',  'summary', 'test', 'body', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', NULL, 'common');
SQL

echo
echo "=== as 'nate': I should see all 3 of my own entries ==="
$PSQL -c "SET app.current_principal = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'; SET app.current_team = '11111111-1111-1111-1111-111111111111'; SELECT key, visibility FROM entries ORDER BY key;"

echo
echo "=== as 'adiutor' (SAME team as nate): should see nate-team + nate-common, NOT nate-private ==="
$PSQL -c "SET app.current_principal = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'; SET app.current_team = '11111111-1111-1111-1111-111111111111'; SELECT key, visibility FROM entries ORDER BY key;"

echo
echo "=== as 'rando' (DIFFERENT team): should see ONLY nate-common ==="
$PSQL -c "SET app.current_principal = 'cccccccc-cccc-cccc-cccc-cccccccccccc'; SET app.current_team = '22222222-2222-2222-2222-222222222222'; SELECT key, visibility FROM entries ORDER BY key;"

echo
echo "=== as 'rando': attempting INSERT with nate's owner_id should FAIL (expect error) ==="
set +e
$PSQL -c "SET app.current_principal = 'cccccccc-cccc-cccc-cccc-cccccccccccc'; INSERT INTO entries (key, title, summary, category, body, owner_id, visibility) VALUES ('rando-spoof', 't', 's', 'c', 'b', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'private');" 2>&1
RANDO_INSERT_RC=$?
set -e
if [ $RANDO_INSERT_RC -eq 0 ]; then
  echo "FAIL: spoofed insert succeeded — RLS write policy is broken"
  exit 1
else
  echo "PASS: spoofed insert correctly rejected"
fi

echo
echo "=== as 'rando': attempting to see entries with NO session var set should get ONLY common (fail-closed) ==="
$PSQL -c "RESET app.current_principal; RESET app.current_team; SELECT key, visibility FROM entries ORDER BY key;"

echo
echo "=== as 'rando': attempting UPDATE on nate's entry should affect 0 rows (RLS filters it out, not an error) ==="
$PSQL -c "SET app.current_principal = 'cccccccc-cccc-cccc-cccc-cccccccccccc'; UPDATE entries SET body = 'hacked' WHERE key = 'nate-common';"
echo "--- verify nate's entry body is untouched ---"
$PSQL -c "SET app.current_principal = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'; SELECT key, body FROM entries WHERE key = 'nate-common';"

echo
echo "=== as 'rando': attempting DELETE on nate's private entry should affect 0 rows ==="
$PSQL -c "SET app.current_principal = 'cccccccc-cccc-cccc-cccc-cccccccccccc'; DELETE FROM entries WHERE key = 'nate-private';"
echo "--- verify nate-private still exists ---"
$PSQL -c "SET app.current_principal = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'; SELECT key FROM entries WHERE key = 'nate-private';"

echo
echo "All RLS proof queries ran. Manually verify the row sets above match the expectations in each section header."
