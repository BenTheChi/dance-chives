#!/usr/bin/env bash
# Runs the action-log tests against a throwaway Postgres, deleted afterwards.
# Socket only, own data directory: it cannot reach, or be, a real database.
set -euo pipefail
cd "$(dirname "$0")/.."

PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
DIR="$(mktemp -d)"
trap '"$PG_BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"' EXIT

"$PG_BIN/initdb" -D "$DIR/data" -U test -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$DIR/data" -w -o "-k $DIR -c listen_addresses=''" start >/dev/null
"$PG_BIN/createdb" -h "$DIR" -U test actionlog

URL="postgresql://test@localhost/actionlog?host=$DIR"
DATABASE_URL="$URL" npx prisma migrate diff --from-empty \
  --to-schema prisma/schema.prisma --script > "$DIR/schema.sql"
"$PG_BIN/psql" -h "$DIR" -U test -d actionlog -v ON_ERROR_STOP=1 -q -f "$DIR/schema.sql"

ACTION_LOG_TEST_DATABASE_URL="$URL" npx jest src/lib/action-log "$@"
