#!/usr/bin/env bash
# RLS proof: asserts expected row sets against a live Postgres as a non-owner role.
# Exits non-zero on any mismatch — not a human-eyeballs-the-output script.
# Adapted from the postgres-row-level-security-multitenant skill's template.
set -uo pipefail

CONTAINER=${CONTAINER:-nachos-server-postgres-test-1}
DB=${DB:-nachos_test}
OWNER=${OWNER:-nachos_test}
APP_ROLE=${APP_ROLE:-nachos_app}
FAILS=0

NATE=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
ADIUTOR=bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb
RANDO=cccccccc-cccc-cccc-cccc-cccccccccccc
TEAM_A=11111111-1111-1111-1111-111111111111
TEAM_B=22222222-2222-2222-2222-222222222222

# One connection per call. The last output line is the result; SET noise sits above it.
as_app() { # $1 principal, $2 team (may be empty), $3 sql
  local setup="SET app.current_principal = '$1';"
  [ -n "$2" ] && setup="$setup SET app.current_team = '$2';"
  docker exec -i "$CONTAINER" psql -U "$APP_ROLE" -d "$DB" -tAqX -v ON_ERROR_STOP=1 -c "$setup $3" | tail -n1
}

# Fresh connection, no identity set: the honest "unset" path.
anon() { # $1 sql
  docker exec -i "$CONTAINER" psql -U "$APP_ROLE" -d "$DB" -tAqX -v ON_ERROR_STOP=1 -c "$1" | tail -n1
}

owner() { # $1 sql, seeds as the superuser
  docker exec -i "$CONTAINER" psql -U "$OWNER" -d "$DB" -v ON_ERROR_STOP=1 -q -c "$1"
}

expect() { # $1 label, $2 expected, $3 actual
  if [ "$2" = "$3" ]; then
    echo "PASS $1"
  else
    echo "FAIL $1: expected [$2] got [$3]"
    FAILS=$((FAILS + 1))
  fi
}

KEYS_SQL="SELECT string_agg(key, ',' ORDER BY key) FROM entries;"

# --- seed ---
owner "
INSERT INTO teams (id, name) VALUES ('$TEAM_A', 'team-a'), ('$TEAM_B', 'team-b') ON CONFLICT DO NOTHING;
INSERT INTO principals (id, name, team_id, token_hash) VALUES
  ('$NATE', 'nate', '$TEAM_A', 'nate-proof-hash'), ('$ADIUTOR', 'adiutor', '$TEAM_A', 'adiutor-proof-hash'), ('$RANDO', 'rando', '$TEAM_B', 'rando-proof-hash')
ON CONFLICT DO NOTHING;
INSERT INTO entries (key, title, summary, category, body, owner_id, team_id, visibility) VALUES
  ('nate-private', 't', 's', 'test', 'body', '$NATE', NULL, 'private'),
  ('nate-team',    't', 's', 'test', 'body', '$NATE', '$TEAM_A', 'team'),
  ('nate-common',  't', 's', 'test', 'body', '$NATE', NULL, 'common')
ON CONFLICT (owner_id,key) DO NOTHING;
"

# --- visibility matrix ---
expect "owner sees own private, team, and common" \
  "nate-common,nate-private,nate-team" "$(as_app "$NATE" "$TEAM_A" "$KEYS_SQL")"
expect "same-team peer sees team and common, not private" \
  "nate-common,nate-team" "$(as_app "$ADIUTOR" "$TEAM_A" "$KEYS_SQL")"
expect "other team sees common only" \
  "nate-common" "$(as_app "$RANDO" "$TEAM_B" "$KEYS_SQL")"
expect "no identity on a fresh connection sees common only" \
  "nate-common" "$(anon "$KEYS_SQL")"

# --- write isolation ---
if as_app "$RANDO" "$TEAM_B" "INSERT INTO entries (key, title, summary, category, body, owner_id, visibility) VALUES ('spoof', 't', 's', 'c', 'b', '$NATE', 'private');" >/dev/null 2>&1; then
  echo "FAIL spoofed insert accepted"; FAILS=$((FAILS + 1))
else
  echo "PASS spoofed insert rejected"
fi

updated=$(as_app "$RANDO" "$TEAM_B" "UPDATE entries SET body = 'hacked' WHERE key = 'nate-common' RETURNING key;")
expect "cross-owner UPDATE matches zero rows" "" "$updated"
expect "owner body untouched after cross-owner UPDATE" \
  "body" "$(as_app "$NATE" "$TEAM_A" "SELECT body FROM entries WHERE key = 'nate-common';")"

deleted=$(as_app "$RANDO" "$TEAM_B" "DELETE FROM entries WHERE key = 'nate-private' RETURNING key;")
expect "cross-owner DELETE matches zero rows" "" "$deleted"
expect "owner row still present after cross-owner DELETE" \
  "nate-private" "$(as_app "$NATE" "$TEAM_A" "SELECT key FROM entries WHERE key = 'nate-private';")"

if [ "$FAILS" -gt 0 ]; then
  echo "$FAILS RLS check(s) failed"
  exit 1
fi
echo "all RLS checks passed"
