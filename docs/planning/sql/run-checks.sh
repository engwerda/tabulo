#!/bin/sh
# Runs checks.sql against the boards migration and schema.sql with foreign keys on, then prints
# the query plan of every statement in statements/. It fails if a statement scans a stored table,
# or seeks one by the organization alone, which reads every row the organization has.
# Usage: ./run-checks.sh > checks.out. REPO is the Tabulo checkout whose migrations it loads; it
# defaults to the checkout that holds this folder (docs/planning/sql).
set -u
here=$(cd "$(dirname "$0")" && pwd) || exit 1
REPO=$(cd "${REPO:-$here/../../..}" && pwd) || exit 1
cd "$here" || exit 1
{
  echo 'PRAGMA foreign_keys = ON;'
  cat "$REPO/migrations/0004_boards.sql" schema.sql checks.sql
} | sqlite3 :memory: 2>&1
rm -f ./*.tmp
echo '== Query plans'
failed=0
for f in statements/*.sql; do
  plan=$({ cat "$REPO/migrations/0004_boards.sql" schema.sql; printf 'EXPLAIN QUERY PLAN '; cat "$f"; } \
    | sqlite3 :memory: 2>&1)
  echo "-- $f"
  echo "$plan"
  if echo "$plan" | grep -Eq 'SCAN (boards|sprints|epics|issue_plans|target|active|other|found)( |$)'; then
    echo "FAIL $f scans a stored table"
    failed=1
  fi
  # read-last-rank.sql reads one entry from the end of the organization's ranks.
  if [ "$f" != statements/read-last-rank.sql ] && echo "$plan" | grep -Eq 'SEARCH .*\(org=\?\)$'; then
    echo "FAIL $f reads every row of the organization"
    failed=1
  fi
done
if [ "$failed" = 0 ]; then
  echo 'ok   no statement scans a stored table or reads all of an organization; each seeks a key or an index'
fi
