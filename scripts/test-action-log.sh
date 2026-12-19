#!/usr/bin/env bash
# Runs the action-log tests against a throwaway Postgres and Neo4j, both deleted
# afterwards. They live in their own directories on their own port, so this
# cannot reach, or be, a real database.
#
# Postgres comes from the system. Neo4j (community 5.x) is optional: point
# NEO4J_TEST_HOME at an unpacked copy with the APOC core jar in plugins/, and
# JAVA_HOME at a Java 17 or 21. Without it the graph tests are skipped.
set -euo pipefail
cd "$(dirname "$0")/.."

PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
DIR="$(mktemp -d)"
NEO_PID=""
cleanup() {
  [ -n "$NEO_PID" ] && kill "$NEO_PID" 2>/dev/null && wait "$NEO_PID" 2>/dev/null
  "$PG_BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1
  rm -rf "$DIR"
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$DIR/data" -U test -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$DIR/data" -w -l "$DIR/pg.log" -o "-k $DIR -c listen_addresses=''" start >/dev/null
"$PG_BIN/createdb" -h "$DIR" -U test actionlog

URL="postgresql://test@localhost/actionlog?host=$DIR"
DATABASE_URL="$URL" npx prisma migrate diff --from-empty \
  --to-schema prisma/schema.prisma --script > "$DIR/schema.sql" 2>/dev/null
"$PG_BIN/psql" -h "$DIR" -U test -d actionlog -v ON_ERROR_STOP=1 -q -f "$DIR/schema.sql" 2>/dev/null
export ACTION_LOG_TEST_DATABASE_URL="$URL"

if [ -n "${NEO4J_TEST_HOME:-}" ]; then
  mkdir -p "$DIR/neo/conf" "$DIR/neo/data"
  cat > "$DIR/neo/conf/neo4j.conf" <<CONF
server.directories.data=$DIR/neo/data
server.directories.logs=$DIR/neo/logs
server.directories.run=$DIR/neo/run
server.directories.plugins=$NEO4J_TEST_HOME/plugins
server.bolt.listen_address=127.0.0.1:17687
server.http.enabled=false
server.memory.heap.max_size=1g
server.memory.pagecache.size=128m
dbms.security.procedures.unrestricted=apoc.*
CONF
  export NEO4J_CONF="$DIR/neo/conf"
  "$NEO4J_TEST_HOME/bin/neo4j-admin" dbms set-initial-password dev_password >/dev/null
  "$NEO4J_TEST_HOME/bin/neo4j" console >"$DIR/neo.log" 2>&1 &
  NEO_PID=$!
  for _ in $(seq 60); do
    grep -q "Started\." "$DIR/neo.log" && break
    sleep 1
  done
  grep -q "Started\." "$DIR/neo.log" || { cat "$DIR/neo.log"; exit 1; }
  export ACTION_LOG_TEST_NEO4J_URI="bolt://127.0.0.1:17687"
fi

npx jest --runInBand --forceExit src/lib/action-log "$@"
