#!/bin/sh
# Runs checks.sql against the boards migration and schema.sql with foreign keys on, then prints
# the query plan of every statement in statements/. It exits 1 when a check fails, when sqlite3
# cannot parse or open a statement, when the run records fewer results than checks.sql has
# checks, or when a statement scans a stored table, seeks one by the organization alone, which
# reads every row the organization has, or reads issue_plans through an index that does not hold
# every column it wants, which looks up each entry's row as well. Otherwise it exits 0.
# Usage: ./run-checks.sh > checks.out. REPO is the Tabulo checkout whose migrations it loads; it
# defaults to the checkout that holds this folder (docs/planning/sql).
set -u
here=$(cd "$(dirname "$0")" && pwd) || exit 1
REPO=$(cd "${REPO:-$here/../../..}" && pwd) || exit 1
cd "$here" || exit 1
failed=0
expected=$(grep -c '^INSERT INTO result' checks.sql)
checks=$({
  echo 'PRAGMA foreign_keys = ON;'
  cat "$REPO/migrations/0004_boards.sql" schema.sql checks.sql
} | sqlite3 :memory: 2>&1)
rm -f ./*.tmp
printf '%s\n' "$checks"
# A statement that must fail on a constraint prints "Error near line"; nothing may fail to parse.
if printf '%s\n' "$checks" | grep -Eq '^(FAIL|Parse error|Error: )' \
  || ! printf '%s\n' "$checks" | grep -qx "$expected checks, 0 failed"; then
  failed=1
fi
echo '== Query plans'
plans_failed=0
# The aliases statement $2 gives the stored tables $1 names, each after a |.
aliases() {
  grep -v '^--' "$2" | grep -oiE "\\b($1)[[:space:]]+(AS[[:space:]]+)?[A-Za-z_]+" \
    | awk '{ printf "|%s", $NF }'
}
for f in statements/*.sql; do
  plan=$({ cat "$REPO/migrations/0004_boards.sql" schema.sql; printf 'EXPLAIN QUERY PLAN '; cat "$f"; } \
    | sqlite3 :memory: 2>&1)
  echo "-- $f"
  printf '%s\n' "$plan"
  if printf '%s\n' "$plan" | grep -q 'error'; then
    echo "FAIL $f does not parse"
    plans_failed=1
  fi
  stored="boards|sprints|epics|issue_plans$(aliases 'boards|sprints|epics|issue_plans' "$f")"
  plans="issue_plans$(aliases issue_plans "$f")"
  if printf '%s\n' "$plan" | grep -Eq "SCAN ($stored)( |\$)"; then
    echo "FAIL $f scans a stored table"
    plans_failed=1
  fi
  # read-last-rank.sql reads one entry from the end of the organization's ranks.
  if [ "$f" != statements/read-last-rank.sql ] && printf '%s\n' "$plan" | grep -Eq 'SEARCH .*\(org=\?\)$'; then
    echo "FAIL $f reads every row of the organization"
    plans_failed=1
  fi
  if printf '%s\n' "$plan" | grep -Eq "SEARCH ($plans) USING INDEX "; then
    echo "FAIL $f reads issue_plans through an index that does not cover it"
    plans_failed=1
  fi
done
if [ "$plans_failed" = 0 ]; then
  echo 'ok   no statement scans a stored table or reads all of an organization; each seeks a key or an index, and issue_plans only a covering one'
else
  failed=1
fi
exit "$failed"
