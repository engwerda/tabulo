#!/bin/sh
# Runs checks.sql against the boards migration and schema.sql with foreign keys on, then prints
# the query plan of every statement in statements/. It exits 1 when a check fails, when sqlite3
# cannot parse or open a statement, when the run records fewer results than checks.sql has
# checks, or when a statement reads all of a stored table or index (a scan, a count, or the build
# of an automatic index), seeks one by the organization alone or by a range of organizations,
# which reads every row of each, or reads issue_plans through an index that does not hold every
# column it wants, which looks up each entry's row as well. Otherwise it exits 0.
# Usage: ./run-checks.sh > checks.out. TABULO_REPO is the Tabulo checkout whose migrations it
# loads; it defaults to the checkout that holds this folder (sql/plans).
set -u
here=$(cd "$(dirname "$0")" && pwd) || exit 1
repo=$(cd "${TABULO_REPO:-$here/../..}" && pwd) || exit 1
cd "$here" || exit 1
failed=0
expected=$(grep -c '^INSERT INTO result' checks.sql)
checks=$({
  echo 'PRAGMA foreign_keys = ON;'
  cat "$repo/migrations/0004_boards.sql" schema.sql checks.sql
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
# The instructions of a program (EXPLAIN) on stdin that read all of a stored table or index: Rewind
# or Last, which start reading it from one end, or Count, on a cursor that OpenRead or OpenWrite
# opened on a root page other than sqlite_sequence's, the one row per table that AUTOINCREMENT
# reads. The program names a stored b-tree by its root page, so no alias or subquery name hides one.
full_reads() {
  awk -v sequence="$sequence" '($2 == "OpenRead" || $2 == "OpenWrite") && $4 != sequence { stored[$3] = 1 }
    ($2 == "Rewind" || $2 == "Last" || $2 == "Count") && ($3 in stored) { print }'
}
# The indexes of issue_plans, which hold fewer columns than some statements read, each after a |.
partial=$({ cat "$repo/migrations/0004_boards.sql" schema.sql
  echo "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'issue_plans';"; } \
  | sqlite3 :memory: | awk '{ printf "|%s", $0 }')
sequence=$({ cat "$repo/migrations/0004_boards.sql" schema.sql
  echo "SELECT rootpage FROM sqlite_master WHERE name = 'sqlite_sequence';"; } | sqlite3 :memory:)
for f in statements/*.sql; do
  plan=$({ cat "$repo/migrations/0004_boards.sql" schema.sql; printf 'EXPLAIN QUERY PLAN '; cat "$f"; } \
    | sqlite3 :memory: 2>&1)
  echo "-- $f"
  printf '%s\n' "$plan"
  if printf '%s\n' "$plan" | grep -q 'error'; then
    echo "FAIL $f does not parse"
    plans_failed=1
  fi
  if [ -n "$({ cat "$repo/migrations/0004_boards.sql" schema.sql; printf 'EXPLAIN '; cat "$f"; } \
    | sqlite3 :memory: 2>&1 | full_reads)" ]; then
    echo "FAIL $f reads all of a stored table or index"
    plans_failed=1
  fi
  # read-last-rank.sql reads one entry from the end of the organization's ranks.
  if [ "$f" != statements/read-last-rank.sql ] && printf '%s\n' "$plan" | grep -Eq 'SEARCH .*\(org[<>=]+\?( AND org[<>=]+\?)?\)$'; then
    echo "FAIL $f reads every row of an organization or of a range of them"
    plans_failed=1
  fi
  if printf '%s\n' "$plan" | grep -Eq " USING INDEX (${partial#|})( |\$)"; then
    echo "FAIL $f reads issue_plans through an index that does not cover it"
    plans_failed=1
  fi
done
if [ "$plans_failed" = 0 ]; then
  echo 'ok   no statement reads all of a stored table or of an organization; each seeks a key or an index, and issue_plans only a covering one'
else
  failed=1
fi
exit "$failed"
