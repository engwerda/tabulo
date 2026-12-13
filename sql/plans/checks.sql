-- checks.sql: every invariant of schema.sql, exercised through the statements PlanStore runs
-- (statements/*.sql, read here unchanged). run-checks.sh feeds sqlite3 with
-- `PRAGMA foreign_keys = ON;`, migrations/0004_boards.sql, schema.sql, then this file.
--
-- Each check runs a statement, then records whether the database is in the state the invariant
-- requires. A statement that must fail on a constraint prints sqlite3's error just above its
-- check line. A batch (the statements of one D1 batch) runs here between BEGIN and COMMIT.
-- Ids are AUTOINCREMENT from 1, so the fixtures below know them. A check whose condition is NULL
-- fails, so a missing row cannot pass for a matching one, and run-checks.sh fails a run that
-- records fewer results than this file has checks.

.bail off
.mode list
.headers off
CREATE TEMP TABLE result (name TEXT NOT NULL, ok INTEGER);
-- `unchanged` says whether issue_plans and sprints hold exactly the rows of the last snapshot,
-- which a check takes by copying both tables into snapshot_plans and snapshot_sprints.
CREATE TEMP TABLE snapshot_plans AS SELECT * FROM issue_plans;
CREATE TEMP TABLE snapshot_sprints AS SELECT * FROM sprints;
CREATE TEMP VIEW unchanged AS SELECT
  NOT EXISTS (SELECT * FROM issue_plans EXCEPT SELECT * FROM snapshot_plans)
  AND NOT EXISTS (SELECT * FROM snapshot_plans EXCEPT SELECT * FROM issue_plans)
  AND NOT EXISTS (SELECT * FROM sprints EXCEPT SELECT * FROM snapshot_sprints)
  AND NOT EXISTS (SELECT * FROM snapshot_sprints EXCEPT SELECT * FROM sprints) AS ok;
-- `count_faults` records every update of a plan in this file, by a statement or a fixture, that
-- breaks the count of list changes: a change of `sprint_id` adds exactly one to `list_changes`,
-- and any other update leaves it. The last checks of '== List changes' read it.
CREATE TEMP TABLE count_faults (org TEXT, repo_id INTEGER, number INTEGER, was INTEGER, now INTEGER);
CREATE TEMP TRIGGER count_one_change AFTER UPDATE ON issue_plans
WHEN NEW.list_changes IS NOT OLD.list_changes + (NEW.sprint_id IS NOT OLD.sprint_id)
BEGIN
  INSERT INTO count_faults
  VALUES (NEW.org, NEW.repo_id, NEW.number, OLD.list_changes, NEW.list_changes);
END;
-- `revision_faults` records every write of a plan in this file, by a statement or a fixture, that
-- does not add one to its revision, and every new plan that does not start at 1. The last checks of
-- '== Revisions' read it.
CREATE TEMP TABLE revision_faults (org TEXT, repo_id INTEGER, number INTEGER, was INTEGER, now INTEGER);
CREATE TEMP TRIGGER revision_one_more AFTER UPDATE ON issue_plans
WHEN NEW.revision IS NOT OLD.revision + 1
BEGIN
  INSERT INTO revision_faults VALUES (NEW.org, NEW.repo_id, NEW.number, OLD.revision, NEW.revision);
END;
CREATE TEMP TRIGGER revision_starts_at_one AFTER INSERT ON issue_plans
WHEN NEW.revision IS NOT 1
BEGIN
  INSERT INTO revision_faults VALUES (NEW.org, NEW.repo_id, NEW.number, NULL, NEW.revision);
END;

INSERT INTO boards VALUES ('acme', 'team0001', 'Team', '["web"]', '[]', '[]', 1, 0, 'ada');
INSERT INTO boards VALUES ('acme', 'cap00001', 'Cap', '["web"]', '[]', '[]', 1, 0, 'ada');
INSERT INTO boards VALUES ('acme', 'gone0001', 'Gone', '["web"]', '[]', '[]', 1, 0, 'ada');

SELECT '== Sprints';

-- Sprint 1: default board, planned.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'default'"
.parameter set ?3 "'Sprint 1'"
.parameter set ?4 "'2026-12-01'"
.parameter set ?5 "'2026-12-14'"
.parameter set ?6 1000
.parameter set ?7 "'ada'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S1 a sprint on the unchanged default board is added, planned, at version 1',
  count(*) = 1 FROM sprints
  WHERE id = 1 AND org = 'acme' AND board_id = 'default' AND state = 'planned' AND version = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- Sprint 2: default board, planned.
.parameter set ?3 "'Sprint 2'"
.parameter set ?4 "'2026-12-15'"
.parameter set ?5 "'2026-12-28'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
-- Sprint 3: a stored board.
.parameter set ?2 "'team0001'"
.parameter set ?3 "'Team 1'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S1 a sprint on a stored board is added',
  count(*) = 1 FROM sprints WHERE id = 3 AND board_id = 'team0001'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

.parameter set ?2 "'nope0001'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S1 a sprint on a board the organization does not have is refused',
  count(*) = 0 FROM sprints WHERE board_id = 'nope0001'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

.parameter set ?1 "'other'"
.parameter set ?2 "'team0001'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S1 another organization cannot use a board id it does not have',
  count(*) = 0 FROM sprints WHERE org = 'other'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- S2: cap00001 has 19 open sprints and one closed one; the 20th open is added, the 21st refused.
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19)
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
SELECT 'acme', 'cap00001', 'Cap ' || i, '2027-01-01', '2027-01-14', 'planned', 1, 0, 'ada' FROM n;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'cap00001', 'Old', '2026-01-01', '2026-01-14', 'closed', 5, 4, 7, 2, 0, 'ada');
.parameter set ?1 "'acme'"
.parameter set ?2 "'cap00001'"
.parameter set ?3 "'Cap 20'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S2 the 20th planned or active sprint of a board is added; closed ones do not count',
  count(*) = 20 FROM sprints WHERE board_id = 'cap00001' AND state <> 'closed'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 "'Cap 21'"
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S2 the 21st planned or active sprint of a board is refused',
  count(*) = 0 FROM sprints WHERE name = 'Cap 21'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- S3: the CHECKs refuse bad names, days, and board ids (each insert below prints an error).
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Bad day', '2026-02-30', '2026-03-10', 'planned', 1, 0, 'ada');
INSERT INTO result SELECT 'S3 2026-02-30 is not a calendar day', count(*) = 0 FROM sprints
  WHERE name = 'Bad day' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Bad form', '2026-3-1', '2026-03-10', 'planned', 1, 0, 'ada');
INSERT INTO result SELECT 'S3 a day must be written YYYY-MM-DD', count(*) = 0 FROM sprints
  WHERE name = 'Bad form' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Backwards', '2026-03-10', '2026-03-09', 'planned', 1, 0, 'ada');
INSERT INTO result SELECT 'S3 the last day is not before the first', count(*) = 0 FROM sprints
  WHERE name = 'Backwards' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', 'One day', '2026-03-10', '2026-03-10', 'planned', 1, 0, 'ada');
INSERT INTO result SELECT 'S3 a one-day sprint is allowed', count(*) = 1 FROM sprints
  WHERE name = 'One day' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM sprints WHERE name = 'One day';
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', '', '2026-03-10', '2026-03-11', 'planned', 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', printf('%.61c', 'x'), '2026-03-10', '2026-03-11', 'planned', 1, 0, 'ada');
INSERT INTO result SELECT 'S3 a name has 1 to 60 characters', count(*) = 0 FROM sprints
  WHERE name = '' OR length(name) > 60 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'Team-001', 'Bad board', '2026-03-10', '2026-03-11', 'planned', 1, 0, 'ada');
INSERT INTO result SELECT 'S3 a board id is default or 8 lowercase letters and digits', count(*) = 0
  FROM sprints WHERE name = 'Bad board' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- S4: states and closed_at.
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Done?', '2026-03-10', '2026-03-11', 'done', 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, done_issues, done_points,
  version, updated_at, updated_by)
VALUES ('acme', 'default', 'Closed, no time', '2026-03-10', '2026-03-11', 'closed', 0, 0, 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, version, updated_at,
  updated_by)
VALUES ('acme', 'default', 'Planned, closed time', '2026-03-10', '2026-03-11', 'planned', 9, 1, 0, 'ada');
INSERT INTO result SELECT 'S4 a sprint is planned, active, or closed, with closed_at exactly when closed',
  count(*) = 0 FROM sprints WHERE name IN ('Done?', 'Closed, no time', 'Planned, closed time')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- S4: the frozen totals. A closed sprint has both, an open one neither (each insert below prints
-- an error), and they are whole numbers from 0.
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Closed, no count', '2026-03-10', '2026-03-11', 'closed', 9, NULL, 0, 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Closed, no points', '2026-03-10', '2026-03-11', 'closed', 9, 0, NULL, 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Planned, totals', '2026-03-10', '2026-03-11', 'planned', NULL, 0, 0, 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Active, points', '2026-03-10', '2026-03-11', 'active', NULL, NULL, 0, 1, 0, 'ada');
INSERT INTO result SELECT 'S4 a sprint has done_issues and done_points exactly when closed',
  count(*) = 0 FROM sprints
  WHERE name IN ('Closed, no count', 'Closed, no points', 'Planned, totals', 'Active, points')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Negative', '2026-03-10', '2026-03-11', 'closed', 9, -1, 0, 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Fraction', '2026-03-10', '2026-03-11', 'closed', 9, 1, 2.5, 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Text', '2026-03-10', '2026-03-11', 'closed', 9, 'two', 0, 1, 0, 'ada');
INSERT INTO result SELECT 'S4 the totals are whole numbers from 0', count(*) = 0 FROM sprints
  WHERE name IN ('Negative', 'Fraction', 'Text') RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
  done_points, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Closed, zero', '2026-03-10', '2026-03-11', 'closed', 9, 0, 0, 1, 0, 'ada');
INSERT INTO result SELECT 'S4 a closed sprint with zero issues and zero points is allowed', count(*) = 1
  FROM sprints WHERE name = 'Closed, zero' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM sprints WHERE name = 'Closed, zero';

-- S5, S6, S7: start.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')"
.parameter set ?3 2000
.parameter set ?4 "'ada'"
.parameter set ?5 7
.output discard.tmp
.read statements/sprint-start.sql
.output stdout
INSERT INTO result SELECT 'S7 a start with a stale version changes nothing', state = 'planned' AND version = 1
  FROM sprints WHERE name = 'Sprint 1' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 1
.output discard.tmp
.read statements/sprint-start.sql
.output stdout
INSERT INTO result SELECT 'S6 a planned sprint starts and its version goes up by 1',
  state = 'active' AND version = 2 FROM sprints WHERE name = 'Sprint 1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.output discard.tmp
.read statements/sprint-start.sql
.output stdout
INSERT INTO result SELECT 'S6 an active sprint does not start again', version = 2 FROM sprints
  WHERE name = 'Sprint 1' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2')"
.parameter set ?5 1
.output discard.tmp
.read statements/sprint-start.sql
.output stdout
INSERT INTO result SELECT 'S5 a second sprint of the board does not start while one is active',
  state = 'planned' FROM sprints WHERE name = 'Sprint 2' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
UPDATE sprints SET state = 'active' WHERE name = 'Sprint 2';
INSERT INTO result SELECT 'S5 the sprints_active index refuses a second active sprint written directly',
  (SELECT count(*) FROM sprints WHERE org = 'acme' AND board_id = 'default' AND state = 'active') = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Team 1')"
.output discard.tmp
.read statements/sprint-start.sql
.output stdout
INSERT INTO result SELECT 'S5 another board starts its own sprint meanwhile', state = 'active'
  FROM sprints WHERE name = 'Team 1' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- S6, S7: update.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2')"
.parameter set ?3 "'Sprint 2 renamed'"
.parameter set ?4 "'2026-12-15'"
.parameter set ?5 "'2026-12-29'"
.parameter set ?6 3000
.parameter set ?7 "'ada'"
.parameter set ?8 9
.output discard.tmp
.read statements/sprint-update.sql
.output stdout
INSERT INTO result SELECT 'S7 an update with a stale version changes nothing', count(*) = 1
  FROM sprints WHERE name = 'Sprint 2' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?8 1
.output discard.tmp
.read statements/sprint-update.sql
.output stdout
INSERT INTO result SELECT 'S7 an update at the current version renames and adds 1',
  name = 'Sprint 2 renamed' AND ends_on = '2026-12-29' AND version = 2 FROM sprints WHERE name = 'Sprint 2 renamed'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Old')"
.parameter set ?8 2
.output discard.tmp
.read statements/sprint-update.sql
.output stdout
INSERT INTO result SELECT 'S6 a closed sprint does not change', version = 2 AND ends_on = '2026-01-14' FROM sprints WHERE name = 'Old'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Plans and placement';
-- Repositories: 11 is acme/web, 12 is acme/api. On the default board, Sprint 1 is active and
-- Sprint 2 renamed is planned. Old is a closed sprint of cap00001.

-- P6, P7: place.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 1
.parameter set ?4 "'a0'"
.parameter set ?5 NULL
.parameter set ?6 "'[[0,null]]'"
.parameter set ?7 4000
.parameter set ?8 "'ada'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a New issue placed in the backlog gets a plan', sprint_id IS NULL
  AND rank = 'a0' FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?4 "'a1'"
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P7 a backlog issue placed in a planned sprint joins it',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 2 renamed') AND rank = 'a1'
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?4 "'a2'"
.parameter set ?5 NULL
.parameter set ?6 "'[[0,null]]'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a placement that thinks the issue is in the backlog leaves it in its sprint',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 2 renamed') AND rank = 'a1'
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?6 "'[[1,null]]'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a placement that names the count the issue has, in another list, leaves it in its sprint',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 2 renamed') AND rank = 'a1'
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?6 "json_array(json_array(1, (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a placement from the wrong sprint changes nothing',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 2 renamed')
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?6 "json_array(json_array(1, (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')))"
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a placement from the sprint it is in moves it to the active sprint',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 1') AND rank = 'a2'
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 2
.parameter set ?6 "json_array(json_array(0, (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 an issue without a plan that the client showed in a sprint gets none',
  count(*) = 0 FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Old')"
.parameter set ?6 "'[[0,null]]'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P7 nothing joins a closed sprint', count(*) = 0 FROM issue_plans
  WHERE org = 'acme' AND repo_id = 11 AND number = 2 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.output refusal.tmp
.read statements/plan-place-refusal.sql
.output stdout
INSERT INTO result SELECT 'P7 the refusal of a placement into a closed sprint reads it closed',
  trim(readfile('refusal.tmp'), char(10)) = 'closed|0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('other', 'default', 'Other org', '2026-12-01', '2026-12-14', 'planned', 1, 0, 'eve');
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'other' AND name = 'Other org')"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P7 nothing joins a sprint of another organization', count(*) = 0
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.output refusal.tmp
.read statements/plan-place-refusal.sql
.output stdout
INSERT INTO result SELECT 'P7 the refusal of a placement into a sprint of another organization reads no sprint',
  trim(readfile('refusal.tmp'), char(10)) = '|0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
SELECT 'acme', 11, 2, 'b0', id, 0, 'ada' FROM sprints WHERE org = 'other' AND name = 'Other org';
INSERT INTO result SELECT 'P3 the foreign key refuses a sprint of another organization written directly',
  count(*) = 0 FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P6: an issue whose sprint closed is in the backlog, so a placement from the backlog moves it.
INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
SELECT 'acme', 12, 9, 'a5', id, 0, 'ada' FROM sprints WHERE org = 'acme' AND name = 'Old';
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 12
.parameter set ?3 9
.parameter set ?4 "'a6'"
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')"
.parameter set ?6 "'[[0,null]]'"
.parameter set ?7 4100
.parameter set ?8 "'ada'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 an issue of a closed sprint is in the backlog and can be placed from there',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 2 renamed')
  FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 9
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P8: Sprint 2 renamed holds 200 issues (12#101 to 12#300); a 201st is refused, a member
-- reorders.
DELETE FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 9;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
SELECT 'acme', 12, 100 + i, 'c' || i, (SELECT id FROM sprints WHERE name = 'Sprint 2 renamed'),
  0, 'ada' FROM n;
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 3
.parameter set ?4 "'a3'"
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')"
.parameter set ?6 "'[[0,null]]'"
.parameter set ?7 4200
.parameter set ?8 "'ada'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P8 a sprint with 200 issues takes no 201st',
  (SELECT count(*) FROM issue_plans WHERE sprint_id = ?5) = 200
  AND (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 3) = 0
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.output refusal.tmp
.read statements/plan-place-refusal.sql
.output stdout
INSERT INTO result SELECT 'P8 the refusal of a 201st issue reads the sprint holding 200 others',
  trim(readfile('refusal.tmp'), char(10)) = 'planned|200'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 12
.parameter set ?3 101
.parameter set ?4 "'c0'"
.parameter set ?6 "json_array(json_array(0, (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P8 an issue of a full sprint can still move within it', rank = 'c0'
  FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 101
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P12, P7, P8: a new issue's first plan only inserts, so a plan saved meanwhile stays.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 60
.parameter set ?4 "'e0'"
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')"
.parameter set ?6 4250
.parameter set ?7 "'ada'"
.output discard.tmp
.read statements/plan-create.sql
.output stdout
INSERT INTO result SELECT 'P12 a new issue gets its first plan in an open sprint, at one change of list',
  sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 1') AND rank = 'e0'
  AND list_changes = 1 AND revision = 1
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 60
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?4 "'e1'"
.parameter set ?5 NULL
.output created-again.tmp
.read statements/plan-create.sql
.output refusal.tmp
.read statements/plan-create-refusal.sql
.output stdout
INSERT INTO result SELECT 'P12 a new issue''s plan does not replace the plan it has, and answers no row',
  (SELECT sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 1') AND rank = 'e0'
     AND list_changes = 1 AND revision = 1
   FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 60)
  AND trim(readfile('created-again.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'P12 the refusal of a new issue''s plan reads the plan it has',
  trim(readfile('refusal.tmp'), char(10))
    = 'e0|' || (SELECT id FROM sprints WHERE name = 'Sprint 1') || '||||1|1||0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 61
.output discard.tmp
.read statements/plan-create.sql
.output stdout
INSERT INTO result SELECT 'P12 a new issue gets its first plan in the backlog, at no change of list',
  sprint_id IS NULL AND rank = 'e1' AND list_changes = 0 AND revision = 1
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 61
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 62
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')"
.output discard.tmp
.read statements/plan-create.sql
.output refusal.tmp
.read statements/plan-create-refusal.sql
.output stdout
INSERT INTO result SELECT 'P8 a new issue does not join a sprint with 200 issues',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 62) = 0
  AND trim(readfile('refusal.tmp'), char(10)) = '|||||||planned|200'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Old')"
.output discard.tmp
.read statements/plan-create.sql
.output refusal.tmp
.read statements/plan-create-refusal.sql
.output stdout
INSERT INTO result SELECT 'P7 a new issue does not join a closed sprint',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 62) = 0
  AND trim(readfile('refusal.tmp'), char(10)) = '|||||||closed|'
    || (SELECT count(*) FROM issue_plans
        WHERE sprint_id = (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Old'))
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'other' AND name = 'Other org')"
.output discard.tmp
.read statements/plan-create.sql
.output refusal.tmp
.read statements/plan-create-refusal.sql
.output stdout
INSERT INTO result SELECT 'P7 a new issue does not join a sprint of another organization',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 62) = 0
  AND trim(readfile('refusal.tmp'), char(10)) = '||||||||0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- The later checks count the plans of Sprint 1 and the backlog as they had them.
DELETE FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number IN (60, 61);

-- P1, P4, P5: the primary key and the CHECKs.
INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
VALUES ('acme', 11, 1, 'z0', 0, 'ada');
INSERT INTO result SELECT 'P1 an issue has one plan per organization', count(*) = 1 FROM issue_plans
  WHERE org = 'acme' AND repo_id = 11 AND number = 1 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
VALUES ('other', 11, 1, 'a0', 0, 'eve');
INSERT INTO result SELECT 'P1 another organization keeps its own plan of the same issue', count(*) = 1
  FROM issue_plans WHERE org = 'other' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
VALUES ('acme', 11, 40, '', 0, 'ada');
INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
VALUES ('acme', 11, 41, 'a-1', 0, 'ada');
INSERT INTO result SELECT 'P4 a rank is a non-empty base-62 key', count(*) = 0 FROM issue_plans
  WHERE org = 'acme' AND number IN (40, 41) RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO issue_plans (org, repo_id, number, rank, points, updated_at, updated_by)
VALUES ('acme', 11, 42, 'a0', 101, 0, 'ada');
INSERT INTO issue_plans (org, repo_id, number, rank, points, updated_at, updated_by)
VALUES ('acme', 11, 43, 'a0', -1, 0, 'ada');
INSERT INTO issue_plans (org, repo_id, number, rank, points, updated_at, updated_by)
VALUES ('acme', 11, 44, 'a0', 2.5, 0, 'ada');
INSERT INTO issue_plans (org, repo_id, number, rank, points, updated_at, updated_by)
VALUES ('acme', 11.5, 45, 'a0', NULL, 0, 'ada');
INSERT INTO result SELECT 'P5 points are whole numbers from 0 to 100, and ids are whole numbers',
  count(*) = 0 FROM issue_plans WHERE org = 'acme' AND number IN (42, 43, 44, 45)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 46
.parameter set ?4 "'d0'"
.parameter set ?5 8
.parameter set ?6 4300
.parameter set ?7 "'ada'"
.output discard.tmp
.read statements/plan-points.sql
.output stdout
INSERT INTO result SELECT 'P5 an estimate gives a New issue a plan with the rank it is given',
  points = 8 AND rank = 'd0' AND sprint_id IS NULL
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 46
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 1
.parameter set ?5 0
.output discard.tmp
.read statements/plan-points.sql
.output stdout
INSERT INTO result SELECT 'P5 an estimate of a planned issue keeps its rank and sprint',
  points = 0 AND rank = 'a2' AND sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 1')
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 47
.parameter set ?5 NULL
.output points-cleared.tmp
.read statements/plan-points.sql
.output stdout
INSERT INTO result SELECT 'P11 an estimate without points gives a New issue no plan and answers no row',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 47) = 0
  AND trim(readfile('points-cleared.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 47
.parameter set ?4 4400
.parameter set ?5 "'ada'"
.output points-cleared.tmp
.read statements/plan-points-clear.sql
.output stdout
INSERT INTO result SELECT 'P11 clearing the estimate of a New issue gives it no plan and answers no row',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 47) = 0
  AND trim(readfile('points-cleared.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 46
.output points-cleared.tmp
.read statements/plan-points-clear.sql
.output stdout
INSERT INTO result SELECT 'P11 clearing the estimate of a planned issue clears it and keeps its plan',
  (SELECT points IS NULL AND rank = 'd0' AND updated_at = 4400
   FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 46)
  AND trim(readfile('points-cleared.tmp'), char(10)) = 'd0|||||0|2'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Closing a sprint';
-- Sprint 1 (active, version 2) holds 11#1 (open), and gets 11#3 (open, 5 points), 11#4 (open),
-- 11#5 (closed, 3 points), 11#6 (closed, no estimate), 11#9 (closed, 20 points), and 13#7 (8
-- points, in a repository the closer cannot read). The closer reads 11#5, 11#6, 11#9, and 11#77,
-- which has no plan, as closed. Sprint 3 is a planned sprint of the default board; Team 2 is a
-- planned sprint of team0001. Sprint 2 renamed holds 200 issues.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, updated_at, updated_by)
SELECT 'acme', json_extract(value, '$[0]'), json_extract(value, '$[1]'),
  'e' || json_extract(value, '$[1]'), json_extract(value, '$[2]'),
  (SELECT id FROM sprints WHERE name = 'Sprint 1'), 0, 'ada'
FROM json_each('[[11,3,5],[11,4,null],[11,5,3],[11,6,null],[11,9,20],[13,7,8]]');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'default', 'Sprint 3', '2026-12-29', '2027-01-11', 'planned', 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'team0001', 'Team 2', '2026-12-29', '2027-01-11', 'planned', 1, 0, 'ada');

.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')"
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3')"
.parameter set ?4 "'[[11,5],[11,6],[11,9],[11,77]]'"
.parameter set ?5 5000
.parameter set ?6 "'ada'"
.parameter set ?7 1
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S7 a close with a stale version moves nothing and does not close the sprint',
  (SELECT state = 'active' AND done_issues IS NULL FROM sprints WHERE id = ?2)
  AND (SELECT count(*) FROM issue_plans WHERE sprint_id = ?2) = 7
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S7 the refusal of a close with a stale version reads the sprint at its own version',
  trim(readfile('refusal.tmp'), char(10)) = 'active|2|1|4'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

.parameter set ?7 2
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Team 2')"
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 a rollover into another board''s sprint moves nothing and does not close the sprint',
  (SELECT state = 'active' AND done_issues IS NULL FROM sprints WHERE id = ?2)
  AND (SELECT count(*) FROM issue_plans WHERE sprint_id = ?2) = 7
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S9 the refusal of a rollover into another board''s sprint reads it as no rollover',
  trim(readfile('refusal.tmp'), char(10)) = 'active|2|0|4'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')"
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 a rollover that would leave the target with more than 200 issues moves nothing and does not close the sprint',
  (SELECT state = 'active' AND done_issues IS NULL FROM sprints WHERE id = ?2)
  AND (SELECT count(*) FROM issue_plans WHERE sprint_id = ?2) = 7
  AND (SELECT count(*) FROM issue_plans WHERE sprint_id = ?3) = 200
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'P8 the refusal of a rollover past 200 issues reads how many it would hold',
  trim(readfile('refusal.tmp'), char(10)) = 'active|2|1|204'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- The closer reads all seven issues as closed, so statement 1 has nothing to move; an invalid
-- rollover must still refuse the close.
.parameter set ?4 "'[[11,1],[11,3],[11,4],[11,5],[11,6],[11,9],[13,7]]'"
DELETE FROM snapshot_plans; INSERT INTO snapshot_plans SELECT * FROM issue_plans;
DELETE FROM snapshot_sprints; INSERT INTO snapshot_sprints SELECT * FROM sprints;
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Team 2')"
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 a close with every issue finished and a rollover of another board changes nothing',
  ok FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')"
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 a close with every issue finished and the sprint itself as rollover changes nothing',
  ok FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'other' AND name = 'Other org')"
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 a close with every issue finished and a rollover of another organization changes nothing',
  ok FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?4 "'[[11,5],[11,6],[11,9],[11,77]]'"

-- Before the close lands, someone moves 11#4 (open) and 11#9 (closed) to the backlog and adds
-- 11#8 (open, 2 points) to the sprint. The closer read none of that.
UPDATE issue_plans SET sprint_id = NULL, list_changes = list_changes + 1, revision = revision + 1
WHERE org = 'acme' AND repo_id = 11 AND number IN (4, 9);
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, updated_at, updated_by)
SELECT 'acme', 11, 8, 'e8', 2, id, 0, 'ada' FROM sprints WHERE org = 'acme' AND name = 'Sprint 1';
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3')"
BEGIN;
.output moved-1.tmp
.read statements/sprint-close-1.sql
.output discard.tmp
.read statements/sprint-close-2.sql
.output moved-3.tmp
.read statements/sprint-close-3.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 closing rolls over every issue not read as closed: the open ones, one the closer cannot read, and one added after the read',
  (SELECT group_concat(issue) FROM (SELECT repo_id || '#' || number AS issue FROM issue_plans
                                    WHERE sprint_id = ?3 ORDER BY repo_id, number))
    = '11#1,11#3,11#8,13#7'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S9 closing closes the sprint and leaves issues moved away meanwhile where they are',
  (SELECT state = 'closed' AND closed_at = 5000 AND version = 3 FROM sprints WHERE id = ?2)
  AND (SELECT count(*) FROM issue_plans
       WHERE org = 'acme' AND repo_id = 11 AND number IN (4, 9) AND sprint_id IS NULL
         AND updated_at = 0) = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S12 closing returns the issues read as closed to the backlog, so no issue names the closed sprint',
  (SELECT count(*) FROM issue_plans WHERE sprint_id = ?2) = 0
  AND (SELECT group_concat(issue) FROM (SELECT repo_id || '#' || number || ' ' || rank AS issue
                                        FROM issue_plans
                                        WHERE org = 'acme' AND repo_id = 11 AND number IN (5, 6)
                                          AND sprint_id IS NULL AND updated_at = 5000
                                        ORDER BY number))
    = '11#5 e5,11#6 e6'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S11 closing freezes the count and points of the issues left in the sprint, no estimate counting 0',
  done_issues = 2 AND done_points = 3 FROM sprints WHERE id = ?2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- Each line a close statement answers is
-- `repo_id|number|rank|sprint_id|points|epic_id|epic_title|list_changes|revision`.
INSERT INTO result SELECT 'S9 closing answers each issue it rolled over with its plan, and no other',
  (SELECT count(*) = 4
     AND sum(instr(char(10) || readfile('moved-1.tmp'),
                   char(10) || repo_id || '|' || number || '|' || rank || '|' || sprint_id || '|'
                     || coalesce(points, '') || '|||' || list_changes || '|' || revision || char(10))
             > 0) = 4
   FROM issue_plans WHERE org = 'acme' AND sprint_id = ?3 AND updated_at = 5000)
  AND length(readfile('moved-1.tmp')) - length(replace(readfile('moved-1.tmp'), char(10), '')) = 4
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S12 closing answers each issue it kept and returned to the backlog with its plan, and no other',
  (SELECT count(*) = 2
     AND sum(instr(char(10) || readfile('moved-3.tmp'),
                   char(10) || repo_id || '|' || number || '|' || rank || '||'
                     || coalesce(points, '') || '|||' || list_changes || '|' || revision || char(10))
             > 0) = 2
   FROM issue_plans
   WHERE org = 'acme' AND sprint_id IS NULL AND updated_at = 5000 AND repo_id = 11
     AND number IN (5, 6))
  AND length(readfile('moved-3.tmp')) - length(replace(readfile('moved-3.tmp'), char(10), '')) = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

DELETE FROM snapshot_plans; INSERT INTO snapshot_plans SELECT * FROM issue_plans;
DELETE FROM snapshot_sprints; INSERT INTO snapshot_sprints SELECT * FROM sprints;
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 the same close batch again changes nothing',
  ok FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- 12#500 is written into the closed Sprint 1 directly, the only way a closed sprint holds an
-- issue. A batch that did not close the sprint leaves it there.
INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
SELECT 'acme', 12, 500, 'h0', id, 0, 'ada' FROM sprints WHERE org = 'acme' AND name = 'Sprint 1';
.parameter set ?7 3
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S6 a closed sprint does not close again', version = 3 FROM sprints
  WHERE id = ?2 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S12 a close batch that did not close the sprint leaves its issues in it',
  (SELECT sprint_id = ?2 AND updated_at = 0
   FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 500)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- 11#5 is reopened in Forgejo, which writes nothing here. The close returned it to the backlog:
-- a member places it in Sprint 3 and estimates it at 13.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 5
.parameter set ?4 "'e5'"
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3')"
.parameter set ?6 "'[[1,null]]'"
.parameter set ?7 5100
.parameter set ?8 "'ada'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 5
.parameter set ?4 "'z0'"
.parameter set ?5 13
.parameter set ?6 5200
.parameter set ?7 "'ada'"
.output discard.tmp
.read statements/plan-points.sql
.output stdout
INSERT INTO result SELECT 'S11 a kept issue reopened, placed in another sprint, and estimated again leaves the closed sprint''s totals as they were',
  (SELECT sprint_id = (SELECT id FROM sprints WHERE name = 'Sprint 3') AND points = 13
   FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 5)
  AND (SELECT done_issues = 2 AND done_points = 3 AND version = 3 FROM sprints WHERE name = 'Sprint 1')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- Close to the backlog: Sprint 3 starts and closes. The closer reads 11#3 as closed; 11#1, 11#5,
-- 11#8, and 13#7 go to the backlog, and 11#3 follows once the totals are frozen.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3')"
.parameter set ?3 6000
.parameter set ?4 "'ada'"
.parameter set ?5 1
.output discard.tmp
.read statements/sprint-start.sql
.output stdout
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3')"
.parameter set ?3 NULL
.parameter set ?4 "'[[11,3]]'"
.parameter set ?5 6000
.parameter set ?6 "'ada'"
.parameter set ?7 2
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S9 closing to the backlog clears the sprint of every issue, those not read as closed and the one it kept',
  (SELECT state FROM sprints WHERE id = ?2) = 'closed'
  AND (SELECT count(*) FROM issue_plans WHERE sprint_id = ?2) = 0
  AND (SELECT count(*) FROM issue_plans
       WHERE org = 'acme' AND sprint_id IS NULL AND updated_at = 6000
         AND ((repo_id = 11 AND number IN (1, 3, 5, 8)) OR (repo_id = 13 AND number = 7))) = 5
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'S11 a close to the backlog freezes the totals of the issue it kept',
  done_issues = 1 AND done_points = 5 FROM sprints WHERE id = ?2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Deleting sprints and boards';
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 2 renamed')"
.parameter set ?3 7000
.parameter set ?4 "'ada'"
.parameter set ?5 1
BEGIN;
.output stale-delete.tmp
.read statements/sprint-delete-1.sql
.output stdout
.read statements/sprint-delete-2.sql
COMMIT;
INSERT INTO result SELECT 'S7 a delete with a stale version changes nothing and answers no issue',
  (SELECT count(*) FROM sprints WHERE id = ?2) = 1
  AND (SELECT count(*) FROM issue_plans WHERE sprint_id = ?2) = 200
  AND trim(readfile('stale-delete.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM sprints WHERE id = ?2;
INSERT INTO result SELECT 'S8 the foreign key refuses deleting a sprint that issues name',
  count(*) = 1 FROM sprints WHERE id = ?2 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 2
BEGIN;
.output discard.tmp
.read statements/sprint-delete-1.sql
.output stdout
.read statements/sprint-delete-2.sql
COMMIT;
INSERT INTO result SELECT 'S8 deleting a sprint returns its issues to the backlog',
  (SELECT count(*) FROM sprints WHERE name = 'Sprint 2 renamed') = 0
  AND (SELECT count(*) FROM issue_plans
       WHERE org = 'acme' AND repo_id = 12 AND number BETWEEN 101 AND 300 AND sprint_id IS NULL) = 200
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- Closed sprints at their current version: Sprint 3 holds no issue, and Sprint 1 holds 12#500,
-- written directly.
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3')"
.parameter set ?5 3
BEGIN;
.output discard.tmp
.read statements/sprint-delete-1.sql
.output stdout
.read statements/sprint-delete-2.sql
COMMIT;
INSERT INTO result SELECT 'S6 a closed sprint is not deleted',
  (SELECT count(*) FROM sprints WHERE id = ?2) = 1 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 1')"
BEGIN;
.output discard.tmp
.read statements/sprint-delete-1.sql
.output stdout
.read statements/sprint-delete-2.sql
COMMIT;
INSERT INTO result SELECT 'S6 deleting a closed sprint leaves the issues in it where they are',
  (SELECT count(*) FROM sprints WHERE id = ?2) = 1
  AND (SELECT sprint_id = ?2 AND updated_at = 0
       FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 500)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 500;

.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'team0001'"
.parameter set ?3 1
.read statements/board-delete.sql
INSERT INTO result SELECT 'S10 a board with an active sprint is not deleted', count(*) = 1 FROM boards
  WHERE id = 'team0001' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- Team 1 holds no issue. It closes to the backlog with nothing read as closed.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Team 1')"
.parameter set ?3 NULL
.parameter set ?4 "'[]'"
.parameter set ?5 7100
.parameter set ?6 "'ada'"
.parameter set ?7 2
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'S11 a close that keeps no issue freezes zero issues and zero points',
  state = 'closed' AND done_issues = 0 AND done_points = 0 FROM sprints WHERE id = ?2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'team0001'"
.parameter set ?3 1
.read statements/board-delete.sql
INSERT INTO result SELECT 'S10 a board with a planned sprint is not deleted', count(*) = 1 FROM boards
  WHERE id = 'team0001' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM sprints WHERE name = 'Team 2';
.read statements/board-delete.sql
INSERT INTO result SELECT 'S10 a board whose sprints are all closed is deleted', count(*) = 0 FROM boards
  WHERE id = 'team0001' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- team0001 is gone; its closed Team 1 goes after it. cap00001 still exists, and the default
-- board has no boards row but is never deleted, so both keep their closed sprints.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'team0001'"
.read statements/board-delete-sprints.sql
INSERT INTO result SELECT 'S13 a deleted board''s closed sprints are deleted after it',
  (SELECT count(*) FROM sprints WHERE org = 'acme' AND board_id = 'team0001') = 0
  AND (SELECT count(*) FROM sprints WHERE org = 'acme' AND state = 'closed') = 3
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM snapshot_plans; INSERT INTO snapshot_plans SELECT * FROM issue_plans;
DELETE FROM snapshot_sprints; INSERT INTO snapshot_sprints SELECT * FROM sprints;
.read statements/board-delete-sprints.sql
INSERT INTO result SELECT 'S13 deleting a deleted board''s sprints again changes nothing', ok
  FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- No statement lets a deleted board keep a planned sprint; one written directly stays.
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('acme', 'team0001', 'Stray', '2027-01-01', '2027-01-14', 'planned', 1, 0, 'ada');
.read statements/board-delete-sprints.sql
INSERT INTO result SELECT 'S13 a deleted board''s sprints that are not closed are not deleted',
  (SELECT count(*) FROM sprints WHERE org = 'acme' AND name = 'Stray') = 1 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM sprints WHERE org = 'acme' AND name = 'Stray';
.parameter set ?2 "'cap00001'"
.read statements/board-delete-sprints.sql
INSERT INTO result SELECT 'S13 a board that exists keeps its closed sprints', ok FROM unchanged
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'default'"
.read statements/board-delete-sprints.sql
INSERT INTO result SELECT 'S13 the default board, which has no boards row, keeps its closed sprints', ok
  FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?1 "'other'"
.parameter set ?2 "'cap00001'"
.read statements/board-delete-sprints.sql
INSERT INTO result SELECT 'S13 another organization that has no such board deletes none of this one''s sprints', ok
  FROM unchanged RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'gone0001'"
.parameter set ?3 "'Late'"
.parameter set ?4 "'2027-01-01'"
.parameter set ?5 "'2027-01-14'"
.parameter set ?6 8000
.parameter set ?7 "'ada'"
DELETE FROM boards WHERE id = 'gone0001';
.output discard.tmp
.read statements/sprint-create.sql
.output stdout
INSERT INTO result SELECT 'S1 a sprint for a board deleted meanwhile is refused', count(*) = 0 FROM sprints
  WHERE name = 'Late' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Epics';
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'Checkout redesign'"
.parameter set ?3 9000
.parameter set ?4 "'ada'"
.output epic-created.tmp
.read statements/epic-create.sql
.output stdout
INSERT INTO result SELECT 'E1 an epic is added open at version 1, names no issue, and is answered',
  (SELECT count(*) = 1 FROM epics
   WHERE org = 'acme' AND title = 'Checkout redesign' AND state = 'open' AND closed_at IS NULL
     AND issue_repo_id IS NULL AND issue_number IS NULL AND version = 1 AND updated_at = 9000)
  AND trim(readfile('epic-created.tmp'), char(10))
    = (SELECT id || '|Checkout redesign|open|1' FROM epics WHERE title = 'Checkout redesign')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- Only the import names the issue that describes an epic; Checkout redesign gets 11#50 here.
UPDATE epics SET issue_repo_id = 11, issue_number = 50
WHERE org = 'acme' AND title = 'Checkout redesign';
INSERT INTO epics (org, title, state, issue_repo_id, issue_number, version, updated_at, updated_by)
VALUES ('acme', 'Copy', 'open', 11, 50, 1, 0, 'ada');
INSERT INTO result SELECT 'E3 the epics_by_issue index refuses a second epic of the same issue', count(*) = 0
  FROM epics WHERE title = 'Copy' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'Search'"
.output discard.tmp
.read statements/epic-create.sql
.output stdout
.parameter set ?2 "'Onboarding'"
.output discard.tmp
.read statements/epic-create.sql
.output stdout
.parameter set ?1 "'dup'"
.parameter set ?2 "'Same'"
.output discard.tmp
.read statements/epic-create.sql
.read statements/epic-create.sql
.output stdout
INSERT INTO result SELECT 'E1 two epics of an organization may share a title', count(*) = 2 FROM epics
  WHERE org = 'dup' AND title = 'Same' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

INSERT INTO epics (org, title, state, version, updated_at, updated_by)
VALUES ('acme', '', 'open', 1, 0, 'ada');
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
VALUES ('acme', 'Closed, no time', 'closed', 1, 0, 'ada');
INSERT INTO epics (org, title, state, issue_repo_id, version, updated_at, updated_by)
VALUES ('acme', 'Half a link', 'open', 11, 1, 0, 'ada');
INSERT INTO result SELECT 'E1 a title has 1 to 255 characters, closed_at is set exactly when closed, and a link has both parts',
  count(*) = 0 FROM epics WHERE title IN ('', 'Closed, no time', 'Half a link')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P9, P10, P2: membership. 11#3 is in the backlog with rank e3 and 5 points since Sprint 3 closed,
-- after two changes of list.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 3
.parameter set ?4 "'f0'"
.parameter set ?5 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Checkout redesign')"
.parameter set ?6 9100
.parameter set ?7 "'ada'"
.output epic-joined.tmp
.read statements/plan-epic.sql
.output stdout
INSERT INTO result SELECT 'P9 a planned issue joins an open epic and keeps its rank, sprint, estimate, and count of list changes',
  epic_id = ?5 AND rank = 'e3' AND sprint_id IS NULL AND points = 5 AND list_changes = 2
  FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 3
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'P9 joining an epic answers the plan with the epic''s title',
  trim(readfile('epic-joined.tmp'), char(10))
    = (SELECT 'e3||5|' || ?5 || '|Checkout redesign|2|' || revision
       FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 3)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Search')"
.output discard.tmp
.read statements/plan-epic.sql
.output stdout
INSERT INTO result SELECT 'P2 joining another epic leaves the first: an issue has one epic',
  epic_id = ?5 FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 3
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 64
.output epic-joined.tmp
.read statements/plan-epic.sql
.output stdout
INSERT INTO result SELECT 'P9 a New issue that joins an epic gets a plan in the backlog at the rank given',
  (SELECT epic_id = ?5 AND rank = 'f0' AND sprint_id IS NULL AND points IS NULL
     AND list_changes = 0 AND revision = 1
   FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 64)
  AND trim(readfile('epic-joined.tmp'), char(10)) = 'f0|||' || ?5 || '|Search|0|1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 64;
UPDATE epics SET state = 'closed', closed_at = 1 WHERE title = 'Onboarding';
.parameter set ?3 60
.parameter set ?5 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Onboarding')"
.output epic-joined.tmp
.read statements/plan-epic.sql
.output refusal.tmp
.read statements/plan-epic-refusal.sql
.output stdout
INSERT INTO result SELECT 'P9 nothing joins a closed epic, and the refusal reads it closed',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 60) = 0
  AND trim(readfile('epic-joined.tmp'), char(10)) = ''
  AND trim(readfile('refusal.tmp'), char(10)) = 'closed|0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
VALUES ('other', 'Theirs', 'open', 1, 0, 'eve');
.parameter set ?5 "(SELECT id FROM epics WHERE org = 'other' AND title = 'Theirs')"
.output discard.tmp
.read statements/plan-epic.sql
.output refusal.tmp
.read statements/plan-epic-refusal.sql
.output stdout
INSERT INTO result SELECT 'P9 nothing joins an epic of another organization, and the refusal finds no such epic',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 60) = 0
  AND trim(readfile('refusal.tmp'), char(10)) = '|0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
SELECT 'acme', 11, 60, 'f0', id, 0, 'ada' FROM epics WHERE org = 'other' AND title = 'Theirs';
INSERT INTO result SELECT 'P3 the foreign key refuses an epic of another organization written directly',
  count(*) = 0 FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 60
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P11: taking an issue out of its epic.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 62
.parameter set ?4 9100
.parameter set ?5 "'ada'"
.output epic-cleared.tmp
.read statements/plan-epic-clear.sql
.output stdout
INSERT INTO result SELECT 'P11 taking a New issue out of an epic gives it no plan and answers no row',
  (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 62) = 0
  AND trim(readfile('epic-cleared.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- 12#300 (rank c200) is in Checkout redesign.
UPDATE issue_plans SET revision = revision + 1,
  epic_id = (SELECT id FROM epics WHERE org = 'acme' AND title = 'Checkout redesign')
WHERE org = 'acme' AND repo_id = 12 AND number = 300;
.parameter set ?2 12
.parameter set ?3 300
.output epic-cleared.tmp
.read statements/plan-epic-clear.sql
.output stdout
INSERT INTO result SELECT 'P11 taking a planned issue out of its epic clears the epic and keeps its plan',
  (SELECT epic_id IS NULL AND rank = 'c200' AND updated_at = 9100
   FROM issue_plans WHERE org = 'acme' AND repo_id = 12 AND number = 300)
  AND trim(readfile('epic-cleared.tmp'), char(10)) = 'c200|||||1|4'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P10: Search holds 200 issues (11#3 and 12#101 to 12#299).
UPDATE issue_plans SET epic_id = (SELECT id FROM epics WHERE title = 'Search'),
  revision = revision + 1
WHERE org = 'acme' AND repo_id = 12 AND number BETWEEN 101 AND 299;
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 61
.parameter set ?4 "'f0'"
.parameter set ?5 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Search')"
.parameter set ?6 9100
.parameter set ?7 "'ada'"
.output discard.tmp
.read statements/plan-epic.sql
.output refusal.tmp
.read statements/plan-epic-refusal.sql
.output stdout
INSERT INTO result SELECT 'P10 an epic with 200 issues takes no 201st, and the refusal counts them',
  (SELECT count(*) FROM issue_plans WHERE epic_id = ?5) = 200
  AND (SELECT count(*) FROM issue_plans WHERE org = 'acme' AND repo_id = 11 AND number = 61) = 0
  AND trim(readfile('refusal.tmp'), char(10)) = 'open|200'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 3
.output epic-joined.tmp
.read statements/plan-epic.sql
.output stdout
INSERT INTO result SELECT 'P10 an issue of an epic with 200 issues joins it again, as one of the 200',
  (SELECT count(*) FROM issue_plans WHERE epic_id = ?5) = 200
  AND trim(readfile('epic-joined.tmp'), char(10)) LIKE 'e3||5|' || ?5 || '|Search|2|%'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- E2: at most 100 open epics. acme has 2 open (Checkout redesign, Search); 97 more make 99.
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 97)
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
SELECT 'acme', 'Filler ' || i, 'open', 1, 0, 'ada' FROM n;
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'The hundredth'"
.parameter set ?3 9200
.parameter set ?4 "'ada'"
.output discard.tmp
.read statements/epic-create.sql
.output stdout
INSERT INTO result SELECT 'E2 an organization with 99 open epics gets a 100th',
  (SELECT count(*) FROM epics WHERE org = 'acme' AND state = 'open') = 100
  AND (SELECT count(*) FROM epics WHERE title = 'The hundredth') = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'One too many'"
.output epic-created.tmp
.read statements/epic-create.sql
.output stdout
INSERT INTO result SELECT 'E2 an organization with 100 open epics gets no 101st, and the insert answers no row',
  (SELECT count(*) FROM epics WHERE org = 'acme' AND state = 'open') = 100
  AND (SELECT count(*) FROM epics WHERE title = 'One too many') = 0
  AND trim(readfile('epic-created.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- E2, E4: update. Close Checkout redesign, fill its place, then try to reopen it.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Checkout redesign')"
.parameter set ?3 "'Checkout redesign'"
.parameter set ?4 "'closed'"
.parameter set ?5 9300
.parameter set ?6 "'ada'"
.parameter set ?7 4
.output epic-updated.tmp
.read statements/epic-update.sql
.output refusal.tmp
.read statements/epic-refusal.sql
.output stdout
INSERT INTO result SELECT 'E4 an epic update with a stale version changes nothing, and the refusal reads the version',
  (SELECT state = 'open' AND version = 1 FROM epics WHERE id = ?2)
  AND trim(readfile('epic-updated.tmp'), char(10)) = ''
  AND trim(readfile('refusal.tmp'), char(10)) = '1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?7 1
.output epic-updated.tmp
.read statements/epic-update.sql
.output stdout
INSERT INTO result SELECT 'E1 closing an epic stamps closed_at, keeps its link, and answers it',
  (SELECT state = 'closed' AND closed_at = 9300 AND issue_number = 50 AND version = 2
   FROM epics WHERE id = ?2)
  AND trim(readfile('epic-updated.tmp'), char(10)) = ?2 || '|Checkout redesign|closed|2'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 9350
.parameter set ?7 2
.output discard.tmp
.read statements/epic-update.sql
.output stdout
INSERT INTO result SELECT 'E1 closing a closed epic again keeps the time it first closed',
  state = 'closed' AND closed_at = 9300 AND version = 3 FROM epics WHERE id = ?2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
VALUES ('acme', 'Filler 99', 'open', 1, 0, 'ada');
.parameter set ?4 "'open'"
.parameter set ?7 3
.output epic-updated.tmp
.read statements/epic-update.sql
.output refusal.tmp
.read statements/epic-refusal.sql
.output stdout
INSERT INTO result SELECT 'E2 an epic does not reopen while 100 others are open, and the refusal reads the version it was at',
  (SELECT state = 'closed' AND version = 3 FROM epics WHERE id = ?2)
  AND (SELECT count(*) FROM epics WHERE org = 'acme' AND state = 'open') = 100
  AND trim(readfile('epic-updated.tmp'), char(10)) = ''
  AND trim(readfile('refusal.tmp'), char(10)) = '3'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
UPDATE epics SET state = 'closed', closed_at = 9360 WHERE org = 'acme' AND title = 'Filler 99';
.parameter set ?3 "'Checkout'"
.output epic-updated.tmp
.read statements/epic-update.sql
.output stdout
INSERT INTO result SELECT 'E2 an epic reopens as the 100th open one, renamed, with no closed_at',
  (SELECT state = 'open' AND closed_at IS NULL AND title = 'Checkout' AND version = 4
     AND issue_number = 50
   FROM epics WHERE id = ?2)
  AND (SELECT count(*) FROM epics WHERE org = 'acme' AND state = 'open') = 100
  AND trim(readfile('epic-updated.tmp'), char(10)) = ?2 || '|Checkout|open|4'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT id FROM epics WHERE org = 'other' AND title = 'Theirs')"
.parameter set ?7 1
.output epic-updated.tmp
.read statements/epic-update.sql
.output refusal.tmp
.read statements/epic-refusal.sql
.output stdout
INSERT INTO result SELECT 'E4 an epic of another organization is not updated, and the refusal finds no such epic',
  (SELECT title = 'Theirs' AND version = 1 FROM epics WHERE id = ?2)
  AND trim(readfile('epic-updated.tmp'), char(10)) = ''
  AND trim(readfile('refusal.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- E7: a rename adds one to the revision of each of the epic's plans, and only a rename that
-- epic-update.sql makes does. Onboarding (version 1, closed) holds 11#5 and 11#8; Search holds 200
-- other plans, and acme has 100 open epics.
UPDATE issue_plans SET revision = revision + 1,
  epic_id = (SELECT id FROM epics WHERE org = 'acme' AND title = 'Onboarding')
WHERE org = 'acme' AND repo_id = 11 AND number IN (5, 8);
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Onboarding')"
.parameter set ?3 "'Payments'"
.parameter set ?4 "'closed'"
.parameter set ?5 9370
.parameter set ?6 "'ada'"
.parameter set ?7 2
DELETE FROM snapshot_plans; INSERT INTO snapshot_plans SELECT * FROM issue_plans;
BEGIN;
.read statements/epic-rename.sql
.output discard.tmp
.read statements/epic-update.sql
.output stdout
COMMIT;
.parameter set ?1 "'other'"
.parameter set ?7 1
BEGIN;
.read statements/epic-rename.sql
.output discard.tmp
.read statements/epic-update.sql
.output stdout
COMMIT;
.parameter set ?1 "'acme'"
.parameter set ?4 "'open'"
BEGIN;
.read statements/epic-rename.sql
.output discard.tmp
.read statements/epic-update.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E7 a rename at a stale version, of another organization''s epic, or that reopens past 100 open epics touches no plan',
  (SELECT title = 'Onboarding' AND state = 'closed' AND version = 1 FROM epics WHERE id = ?2)
  AND NOT EXISTS (SELECT * FROM issue_plans EXCEPT SELECT * FROM snapshot_plans)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
UPDATE epics SET state = 'closed', closed_at = 9370 WHERE org = 'acme' AND title = 'Filler 97';
.parameter set ?3 "'Onboarding'"
BEGIN;
.read statements/epic-rename.sql
.output discard.tmp
.read statements/epic-update.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E7 an update that keeps the title, here a reopening, touches no plan',
  (SELECT title = 'Onboarding' AND state = 'open' AND version = 2 FROM epics WHERE id = ?2)
  AND NOT EXISTS (SELECT * FROM issue_plans EXCEPT SELECT * FROM snapshot_plans)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 "'Payments'"
.parameter set ?7 2
BEGIN;
.read statements/epic-rename.sql
.output discard.tmp
.read statements/epic-update.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E7 renaming an epic adds one to the revision of each of its plans and changes nothing else',
  (SELECT title = 'Payments' AND version = 3 FROM epics WHERE id = ?2)
  AND (SELECT count(*) FROM issue_plans WHERE epic_id = ?2) = 2
  AND NOT EXISTS (SELECT 1 FROM snapshot_plans AS was
                  JOIN issue_plans AS now USING (org, repo_id, number)
                  WHERE was.epic_id = ?2
                    AND NOT (now.revision = was.revision + 1 AND now.epic_id = ?2
                             AND now.rank = was.rank AND now.sprint_id IS was.sprint_id
                             AND now.points IS was.points AND now.list_changes = was.list_changes
                             AND now.updated_at = was.updated_at
                             AND now.updated_by = was.updated_by))
  AND NOT EXISTS (SELECT * FROM issue_plans WHERE epic_id IS NOT ?2
                  EXCEPT SELECT * FROM snapshot_plans)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- E5: delete Search, which 200 issues name.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "(SELECT id FROM epics WHERE org = 'acme' AND title = 'Search')"
.parameter set ?3 9400
.parameter set ?4 "'ada'"
.parameter set ?5 5
DELETE FROM snapshot_plans; INSERT INTO snapshot_plans SELECT * FROM issue_plans;
BEGIN;
.read statements/epic-delete-1.sql
.read statements/epic-delete-2.sql
.output refusal.tmp
.read statements/epic-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E4 an epic delete with a stale version changes nothing, and the refusal reads the version',
  (SELECT count(*) FROM epics WHERE id = ?2) = 1
  AND (SELECT count(*) FROM issue_plans WHERE epic_id = ?2) = 200
  AND trim(readfile('refusal.tmp'), char(10)) = '1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM epics WHERE id = ?2;
INSERT INTO result SELECT 'E5 the foreign key refuses deleting an epic that issues name', count(*) = 1
  FROM epics WHERE id = ?2 RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 1
BEGIN;
.read statements/epic-delete-1.sql
.read statements/epic-delete-2.sql
COMMIT;
INSERT INTO result SELECT 'E5 deleting an epic takes it off its issues, adds one to their revisions, and keeps the rest of their plans',
  (SELECT count(*) FROM epics WHERE id = ?2) = 0
  AND (SELECT count(*) FROM snapshot_plans WHERE epic_id = ?2) = 200
  AND NOT EXISTS (SELECT 1 FROM snapshot_plans AS was
                  JOIN issue_plans AS now USING (org, repo_id, number)
                  WHERE was.epic_id = ?2
                    AND NOT (now.epic_id IS NULL AND now.revision = was.revision + 1
                             AND now.rank = was.rank AND now.sprint_id IS was.sprint_id
                             AND now.points IS was.points AND now.list_changes = was.list_changes
                             AND now.updated_at = 9400))
  AND NOT EXISTS (SELECT * FROM issue_plans
                  WHERE (org, repo_id, number) NOT IN (SELECT org, repo_id, number
                                                       FROM snapshot_plans WHERE epic_id = ?2)
                  EXCEPT SELECT * FROM snapshot_plans WHERE epic_id IS NOT ?2)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Importing parsed epics';
-- Organization 'imp'. Parsed epics are web#1 (open) and web#2 (closed at 5000) of repository 31.
-- Their issues are 31#10, 31#11, and 31#12 (web#1) and 32#20 (web#2). 31#11 already has an
-- explicit epic, and 31#12 a plan without one: in sprint Imp 1 with 3 points, after 1 change of
-- list. A batch runs statement 1, then 2, then 3, then the preview, as PlanStore.importEpics does.
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
VALUES ('imp', 'Explicit', 'open', 1, 0, 'ada');
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('imp', 'default', 'Imp 1', '2026-01-05', '2026-01-16', 'planned', 1, 0, 'ada');
INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
SELECT 'imp', 31, 11, 'a0', id, 0, 'ada' FROM epics WHERE org = 'imp' AND title = 'Explicit';
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, list_changes, updated_at,
  updated_by)
SELECT 'imp', 31, 12, 'a1', 3, id, 1, 0, 'ada' FROM sprints WHERE org = 'imp' AND name = 'Imp 1';
.parameter clear
.parameter set ?1 "'imp'"
.parameter set ?2 "json_array(json_array(31, 1, 'Billing', 'open', NULL), json_array(31, 2, 'Reports', 'closed', 5000))"
.parameter set ?3 10000
.parameter set ?4 "'ada'"
.parameter set ?5 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
BEGIN;
.output discard.tmp
.read statements/epic-import-1.sql
.parameter set ?2 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
.parameter set ?5 "json_array(json_array(31, 1, json_array(json_array(31, 10, 'b0'), json_array(31, 11, 'b1'), json_array(31, 12, 'b2'))), json_array(31, 2, json_array(json_array(32, 20, 'b3'))))"
.output joined.tmp
.read statements/epic-import-2.sql
.parameter set ?2 "json_array(json_array(31, 1, json_array(json_array(31, 10), json_array(31, 11), json_array(31, 12))), json_array(31, 2, json_array(json_array(32, 20))))"
.output skipped.tmp
.read statements/epic-import-3.sql
.parameter set ?2 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
.output missing.tmp
.read statements/epic-import-preview.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E6 the import adds each parsed epic, closed when its issue closed, describing that issue',
  (SELECT count(*) FROM epics WHERE org = 'imp') = 3
  AND (SELECT state = 'open' AND closed_at IS NULL AND title = 'Billing' AND version = 1
       FROM epics WHERE org = 'imp' AND issue_repo_id = 31 AND issue_number = 1)
  AND (SELECT state = 'closed' AND closed_at = 5000 AND title = 'Reports' AND updated_at = 10000
       FROM epics WHERE org = 'imp' AND issue_repo_id = 31 AND issue_number = 2)
  AND trim(readfile('missing.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'E6 an issue without a plan joins at its rank in the backlog, and an issue keeps an explicit epic',
  (SELECT e.issue_number = 1 AND p.rank = 'b0' AND p.sprint_id IS NULL AND p.points IS NULL
            AND p.list_changes = 0 AND p.revision = 1
   FROM issue_plans p JOIN epics e ON e.id = p.epic_id
   WHERE p.org = 'imp' AND p.repo_id = 31 AND p.number = 10)
  AND (SELECT e.title FROM issue_plans p JOIN epics e ON e.id = p.epic_id
       WHERE p.org = 'imp' AND p.number = 11) = 'Explicit'
  AND (SELECT e.issue_number FROM issue_plans p JOIN epics e ON e.id = p.epic_id
       WHERE p.org = 'imp' AND p.repo_id = 32 AND p.number = 20) = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'E6 a plan without an epic joins and keeps its rank, sprint, points, and count of list changes',
  (SELECT e.issue_number = 1 AND p.rank = 'a1' AND p.points = 3 AND p.list_changes = 1
            AND p.sprint_id = (SELECT id FROM sprints WHERE org = 'imp' AND name = 'Imp 1')
            AND p.revision = 2 AND p.updated_at = 10000
   FROM issue_plans p JOIN epics e ON e.id = p.epic_id
   WHERE p.org = 'imp' AND p.repo_id = 31 AND p.number = 12)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'E6 the import answers the issues it added, and counts one another epic holds and none left out',
  trim(readfile('joined.tmp'), char(10)) = '31|10' || char(10) || '31|12' || char(10) || '32|20'
  AND trim(readfile('skipped.tmp'), char(10)) = '1|0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
CREATE TEMP TABLE before_rerun AS SELECT * FROM issue_plans WHERE org = 'imp';
CREATE TEMP TABLE epics_before_rerun AS SELECT * FROM epics WHERE org = 'imp';
.parameter set ?2 "json_array(json_array(31, 1, 'Billing', 'open', NULL), json_array(31, 2, 'Reports', 'closed', 5000))"
.parameter set ?3 11000
.parameter set ?5 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
BEGIN;
.output discard.tmp
.read statements/epic-import-1.sql
.parameter set ?2 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
.parameter set ?5 "json_array(json_array(31, 1, json_array(json_array(31, 10, 'c0'), json_array(31, 11, 'c1'), json_array(31, 12, 'c2'))), json_array(31, 2, json_array(json_array(32, 20, 'c3'))))"
.output joined.tmp
.read statements/epic-import-2.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E6 rerunning the same import adds nothing and writes no plan',
  NOT EXISTS (SELECT * FROM epics WHERE org = 'imp' EXCEPT SELECT * FROM epics_before_rerun)
  AND (SELECT count(*) FROM epics WHERE org = 'imp') = 3
  AND NOT EXISTS (SELECT * FROM issue_plans WHERE org = 'imp' EXCEPT SELECT * FROM before_rerun)
  AND trim(readfile('joined.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- A member takes 31#10 out of Billing; the import puts it back, at its own rank.
UPDATE issue_plans SET epic_id = NULL, revision = revision + 1
WHERE org = 'imp' AND repo_id = 31 AND number = 10;
BEGIN;
.output joined.tmp
.read statements/epic-import-2.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E6 rerunning puts back an issue a member took out of its epic, at its own rank',
  (SELECT e.issue_number = 1 AND p.rank = 'b0' AND p.revision = 3
   FROM issue_plans p JOIN epics e ON e.id = p.epic_id
   WHERE p.org = 'imp' AND p.repo_id = 31 AND p.number = 10)
  AND trim(readfile('joined.tmp'), char(10)) = '31|10'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- E2 in the import: 'imp' gets to 99 open epics (Explicit, Billing, and 97 fillers). Two new open
-- parsed epics, 31#3 and 31#4, would make 101, though each part holds one; the closed 31#5 rides
-- with them, and Billing, which exists, would take 31#31.
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 97)
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
SELECT 'imp', 'Filler ' || i, 'open', 1, 0, 'ada' FROM n;
DELETE FROM snapshot_plans; INSERT INTO snapshot_plans SELECT * FROM issue_plans;
DELETE FROM snapshot_sprints; INSERT INTO snapshot_sprints SELECT * FROM sprints;
CREATE TEMP TABLE epics_before_limit AS SELECT * FROM epics WHERE org = 'imp';
.parameter set ?3 12000
.parameter set ?5 "json_array(json_array(31, 1, 1), json_array(31, 3, 1), json_array(31, 4, 1), json_array(31, 5, 0))"
BEGIN;
.output discard.tmp
.parameter set ?2 "json_array(json_array(31, 3, 'A', 'open', NULL), json_array(31, 5, 'C', 'closed', 6000))"
.read statements/epic-import-1.sql
.parameter set ?2 "json_array(json_array(31, 4, 'B', 'open', NULL))"
.read statements/epic-import-1.sql
.parameter set ?2 "json_array(json_array(31, 1, 1), json_array(31, 3, 1), json_array(31, 4, 1), json_array(31, 5, 0))"
.parameter set ?5 "json_array(json_array(31, 1, json_array(json_array(31, 31, 'd0'))), json_array(31, 3, json_array(json_array(31, 30, 'd1'))), json_array(31, 5, json_array(json_array(31, 32, 'd2'))))"
.read statements/epic-import-2.sql
.output missing.tmp
.read statements/epic-import-preview.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E2 an import that would pass 100 open epics adds no epic, open or closed, in any part, and no issue',
  NOT EXISTS (SELECT * FROM epics WHERE org = 'imp' EXCEPT SELECT * FROM epics_before_limit)
  AND (SELECT count(*) FROM epics WHERE org = 'imp' AND state = 'open') = 99
  AND (SELECT ok FROM unchanged)
  AND trim(readfile('missing.tmp'), char(10))
    = '1|99' || char(10) || '2|99' || char(10) || '3|99'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- Without 31#4, the 100th open epic fits, so both parts add theirs.
.parameter set ?5 "json_array(json_array(31, 3, 1), json_array(31, 5, 0))"
BEGIN;
.output discard.tmp
.parameter set ?2 "json_array(json_array(31, 3, 'A', 'open', NULL))"
.read statements/epic-import-1.sql
.parameter set ?2 "json_array(json_array(31, 5, 'C', 'closed', 6000))"
.read statements/epic-import-1.sql
.output missing.tmp
.parameter set ?2 "json_array(json_array(31, 3, 1), json_array(31, 5, 0))"
.read statements/epic-import-preview.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'E2 an import that reaches 100 open epics adds every part''s epics',
  (SELECT count(*) FROM epics WHERE org = 'imp' AND state = 'open') = 100
  AND (SELECT closed_at FROM epics WHERE org = 'imp' AND issue_number = 5) = 6000
  AND trim(readfile('missing.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- P10 in the import: Billing (31#1) holds 31#10 and 31#12 and gets 197 fillers, 199 in all. Of
-- 34#1 and 34#2, only the first joins; 31#10, already in Billing, stays; Reports (31#2) still
-- takes 34#3. Reports lists 34#1 and 34#2 too, after Billing, so neither joins it: statement 3
-- counts 34#1 claimed for Reports, and 34#2 full for both.
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 197)
INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
SELECT 'imp', 33, i, 'e0', (SELECT id FROM epics WHERE org = 'imp' AND issue_number = 1), 0, 'ada'
FROM n;
.parameter set ?2 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
.parameter set ?3 13000
.parameter set ?5 "json_array(json_array(31, 1, json_array(json_array(34, 1, 'f0'), json_array(31, 10, 'f1'), json_array(34, 2, 'f2'))), json_array(31, 2, json_array(json_array(34, 3, 'f3'))))"
BEGIN;
.output joined.tmp
.read statements/epic-import-2.sql
.parameter set ?2 "json_array(json_array(31, 1, json_array(json_array(34, 1), json_array(31, 10), json_array(34, 2))), json_array(31, 2, json_array(json_array(34, 3), json_array(34, 1), json_array(34, 2))))"
.output skipped.tmp
.read statements/epic-import-3.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'P10 the import fills an epic to 200 in the import''s order, leaves the rest without an epic, still fills the others, and counts each listing epic',
  (SELECT count(*) FROM issue_plans p JOIN epics e ON e.id = p.epic_id
   WHERE p.org = 'imp' AND e.issue_number = 1) = 200
  AND (SELECT e.issue_number FROM issue_plans p JOIN epics e ON e.id = p.epic_id
       WHERE p.org = 'imp' AND p.repo_id = 34 AND p.number = 1) = 1
  AND (SELECT count(*) FROM issue_plans WHERE org = 'imp' AND repo_id = 34 AND number = 2) = 0
  AND (SELECT e.issue_number FROM issue_plans p JOIN epics e ON e.id = p.epic_id
       WHERE p.org = 'imp' AND p.repo_id = 34 AND p.number = 3) = 2
  AND trim(readfile('joined.tmp'), char(10)) = '34|1' || char(10) || '34|3'
  AND trim(readfile('skipped.tmp'), char(10)) = '1|2'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- A member takes 34#1 out of Billing, which leaves 199. The import's first part brings 34#4, the
-- second 34#5: the second counts the first's issue, so 34#5 stays out.
UPDATE issue_plans SET epic_id = NULL, revision = revision + 1
WHERE org = 'imp' AND repo_id = 34 AND number = 1;
.parameter set ?2 "json_array(json_array(31, 1, 1), json_array(31, 2, 0))"
BEGIN;
.output discard.tmp
.parameter set ?5 "json_array(json_array(31, 1, json_array(json_array(34, 4, 'g0'))))"
.read statements/epic-import-2.sql
.parameter set ?5 "json_array(json_array(31, 1, json_array(json_array(34, 5, 'g1'))))"
.read statements/epic-import-2.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'P10 a later part of the import counts the issues an earlier part added to the epic',
  (SELECT count(*) FROM issue_plans p JOIN epics e ON e.id = p.epic_id
   WHERE p.org = 'imp' AND e.issue_number = 1) = 200
  AND (SELECT count(*) FROM issue_plans WHERE org = 'imp' AND repo_id = 34 AND number = 4
                                               AND epic_id IS NOT NULL) = 1
  AND (SELECT count(*) FROM issue_plans WHERE org = 'imp' AND repo_id = 34 AND number = 5) = 0
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Reads';
-- 'rk' holds a0, a1, a2 (11#1, 11#2, 11#3); 11#2 is the moved issue. Each read prints its rows,
-- so its answer goes to a file that readfile() reads back.
INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
VALUES ('rk', 11, 1, 'a0', 0, 'ada'), ('rk', 11, 2, 'a1', 0, 'ada'), ('rk', 11, 3, 'a2', 0, 'ada');
.parameter clear
.parameter set ?1 "'rk'"
.parameter set ?2 "'a0'"
.parameter set ?3 11
.parameter set ?4 2
.parameter set ?5 11
.parameter set ?6 1
.output rank-above.tmp
.read statements/read-rank-above.sql
.output stdout
INSERT INTO result SELECT 'R the next rank above a drop skips the moved issue and the issue above the drop',
  trim(readfile('rank-above.tmp'), char(10)) = 'a2' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'a2'"
.parameter set ?6 3
.output rank-below.tmp
.read statements/read-rank-below.sql
.output stdout
INSERT INTO result SELECT 'R the next rank below a drop skips the moved issue and the issue below the drop',
  trim(readfile('rank-below.tmp'), char(10)) = 'a0' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- 11#4 ties 11#1 at a0 and 11#5 ties 11#3 at a2: each read answers the tied rank, where no rank
-- fits between.
INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
VALUES ('rk', 11, 4, 'a0', 0, 'ada'), ('rk', 11, 5, 'a2', 0, 'ada');
.parameter set ?2 "'a0'"
.parameter set ?6 1
.output rank-above.tmp
.read statements/read-rank-above.sql
.output stdout
INSERT INTO result SELECT 'R the next rank above a drop is its own rank when another plan ties the issue above',
  trim(readfile('rank-above.tmp'), char(10)) = 'a0' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'a2'"
.parameter set ?6 3
.output rank-below.tmp
.read statements/read-rank-below.sql
.output stdout
INSERT INTO result SELECT 'R the next rank below a drop is its own rank when another plan ties the issue below',
  trim(readfile('rank-below.tmp'), char(10)) = 'a2' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
DELETE FROM issue_plans WHERE org = 'rk' AND number IN (4, 5);
.output last-rank.tmp
.read statements/read-last-rank.sql
.output stdout
INSERT INTO result SELECT 'R a new plan ranks after the last rank of its own organization',
  trim(readfile('last-rank.tmp'), char(10)) = 'a2' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- 11#3 (5 points) and 12#300 have no sprint and no epic, 12#400 is in the planned Cap 1 of
-- another board and in the epic Checkout, and 11#99 has no plan.
INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, epic_id, updated_at, updated_by)
SELECT 'acme', 12, 400, 'g0', (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Cap 1'),
  (SELECT id FROM epics WHERE org = 'acme' AND title = 'Checkout'), 0, 'ada';
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 11
.parameter set ?3 3
.parameter set ?4 99
.parameter set ?5 99
.output plans.tmp
.read statements/read-plans.sql
.parameter set ?2 12
.parameter set ?3 300
.parameter set ?4 400
.parameter set ?5 400
.read statements/read-plans.sql
.output stdout
INSERT INTO result SELECT 'R plansOf answers one row per planned issue on screen and none for a New one, with the sprint and epic it names and the epic''s title',
  trim(readfile('plans.tmp'), char(10)) =
    '11|3|e3|5||||2|7' || char(10)
    || '12|300|c200|||||1|4' || char(10)
    || '12|400|g0||' || (SELECT id FROM sprints WHERE name = 'Cap 1') || '|'
    || (SELECT id FROM epics WHERE title = 'Checkout') || '|Checkout|0|1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 11
.parameter set ?3 3
.parameter set ?4 3
.parameter set ?5 3
.parameter set ?1 "'other'"
.output plans-other.tmp
.read statements/read-plans.sql
.output stdout
INSERT INTO result SELECT 'R plansOf answers no plan of another organization',
  trim(readfile('plans-other.tmp'), char(10)) = '' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?1 "'acme'"
.parameter set ?2 "json_array((SELECT id FROM sprints WHERE org = 'acme' AND name = 'Sprint 3'), (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Cap 1'), (SELECT id FROM sprints WHERE org = 'acme' AND name = 'Cap 1'), (SELECT id FROM sprints WHERE org = 'other' AND name = 'Other org'))"
.output sprint-states.tmp
.read statements/read-sprint-states.sql
.output stdout
INSERT INTO result SELECT 'R sprintStates answers each named sprint of the organization once, with its board, state, and name',
  trim(readfile('sprint-states.tmp'), char(10)) =
    (SELECT id FROM sprints WHERE name = 'Sprint 3') || '|default|closed|Sprint 3' || char(10)
    || (SELECT id FROM sprints WHERE name = 'Cap 1') || '|cap00001|planned|Cap 1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'acme' AND name = 'Cap 1')"
.output sprint.tmp
.read statements/read-sprint.sql
.output stdout
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'other' AND name = 'Other org')"
.output sprint-other.tmp
.read statements/read-sprint.sql
.output stdout
INSERT INTO result SELECT 'R sprint answers one sprint of the organization, and none of another',
  trim(readfile('sprint.tmp'), char(10)) =
    (SELECT id || '|cap00001|Cap 1|' || starts_on || '|' || ends_on || '|planned|' || version
     FROM sprints WHERE name = 'Cap 1')
  AND trim(readfile('sprint-other.tmp'), char(10)) = ''
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO epics (org, title, state, version, updated_at, updated_by)
VALUES ('dup', 'Alpha', 'open', 1, 0, 'ada');
INSERT INTO epics (org, title, state, closed_at, version, updated_at, updated_by)
VALUES ('dup', 'Archived', 'closed', 1, 1, 0, 'ada');
.parameter set ?1 "'dup'"
.mode json
.output open-epics.tmp
.read statements/read-open-epics.sql
.output stdout
.mode list
.parameter set ?1 "'acme'"
-- The statement orders nothing (listOpenEpics does), so the check compares the rows by id.
INSERT INTO result SELECT 'R openEpics answers the organization''s open epics, and none closed or of another organization',
  (SELECT group_concat(id || '|' || title, char(10))
   FROM (SELECT value ->> 'id' AS id, value ->> 'title' AS title
         FROM json_each(readfile('open-epics.tmp')) ORDER BY id)) =
    (SELECT group_concat(id || '|' || title, char(10))
     FROM (SELECT id, title FROM epics WHERE org = 'dup' AND title <> 'Archived' ORDER BY id))
  AND (SELECT count(*) FROM epics WHERE org = 'dup') = 4
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "(SELECT json_group_array(id) FROM sprints WHERE org = 'acme' AND name IN ('Cap 1', 'Cap 2', 'Sprint 1'))"
.output sprint-issues.tmp
.read statements/read-sprint-issues.sql
.output stdout
INSERT INTO result SELECT 'R sprintIssues answers the issues of the given sprints, and none of a closed sprint',
  trim(readfile('sprint-issues.tmp'), char(10)) =
    (SELECT id FROM sprints WHERE name = 'Cap 1') || '|12|400'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- Closed sprints: Sprint 1 and Sprint 3 of the default board, and Old of cap00001, whose other
-- sprints are planned. Team 1 of team0001 went with its board.
.parameter clear
.parameter set ?1 "'acme'"
.parameter set ?2 "'default'"
.parameter set ?3 10
.output closed-sprints.tmp
.read statements/read-closed-sprints.sql
.output stdout
INSERT INTO result SELECT 'R boardSprints, of closed sprints, answers a board''s closed sprints, the latest first day first, with the totals frozen when each closed',
  trim(readfile('closed-sprints.tmp'), char(10)) =
    (SELECT id FROM sprints WHERE name = 'Sprint 3')
      || '|default|Sprint 3|2026-12-29|2027-01-11|closed|3|6000|1|5' || char(10)
    || (SELECT id FROM sprints WHERE name = 'Sprint 1')
      || '|default|Sprint 1|2026-12-01|2026-12-14|closed|3|5000|2|3'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 1
.output closed-sprints.tmp
.read statements/read-closed-sprints.sql
.output stdout
INSERT INTO result SELECT 'R boardSprints, of closed sprints, answers at most the limit',
  trim(readfile('closed-sprints.tmp'), char(10)) =
    (SELECT id FROM sprints WHERE name = 'Sprint 3')
      || '|default|Sprint 3|2026-12-29|2027-01-11|closed|3|6000|1|5'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'team0001'"
.parameter set ?3 10
.output closed-sprints.tmp
.read statements/read-closed-sprints.sql
.output stdout
INSERT INTO result SELECT 'R boardSprints, of closed sprints, answers nothing for a deleted board once its sprints went with it',
  trim(readfile('closed-sprints.tmp'), char(10)) = '' RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?2 "'cap00001'"
.output closed-sprints.tmp
.read statements/read-closed-sprints.sql
.output stdout
INSERT INTO result SELECT 'R boardSprints, of closed sprints, leaves out planned and active sprints',
  trim(readfile('closed-sprints.tmp'), char(10)) =
    (SELECT id FROM sprints WHERE name = 'Old') || '|cap00001|Old|2026-01-01|2026-01-14|closed|2|5|4|7'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;


-- Organization 'ep': Alpha (open), Beta (closed at 50), and Gamma (closed at 5, before the Done
-- window starts at 10). Alpha holds 42#2 (rank a0, 5 points), 41#1 (a5, no estimate), and 41#3
-- (b0, 2 points), so key order is not rank order; Beta holds 41#9 (c0, 1 point), and Gamma 41#10
-- (d0, 3 points). 41#99, which has no plan, describes Alpha, and 41#10 describes Beta.
INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version, updated_at,
  updated_by)
VALUES ('ep', 'Alpha', 'open', NULL, 41, 99, 1, 100, 'ada'),
  ('ep', 'Beta', 'closed', 50, 41, 10, 2, 200, 'ada'),
  ('ep', 'Gamma', 'closed', 5, NULL, NULL, 2, 300, 'ada');
INSERT INTO issue_plans (org, repo_id, number, rank, points, epic_id, updated_at, updated_by)
SELECT 'ep', json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
  json_extract(value, '$[3]'),
  (SELECT id FROM epics WHERE org = 'ep' AND title = json_extract(value, '$[4]')), 0, 'ada'
FROM json_each('[[42,2,"a0",5,"Alpha"],[41,1,"a5",null,"Alpha"],[41,3,"b0",2,"Alpha"],[41,9,"c0",1,"Beta"],[41,10,"d0",3,"Gamma"]]');
.parameter clear
.parameter set ?1 "'ep'"
.parameter set ?2 10
.output epics.tmp
.read statements/read-epics.sql
.output stdout
INSERT INTO result SELECT 'R shownEpics answers open epics and those closed since the Done window, with when each last changed, and the estimate and epic of the plan of the issue that describes each, even an epic it does not answer',
  trim(readfile('epics.tmp'), char(10)) =
    (SELECT id FROM epics WHERE org = 'ep' AND title = 'Alpha') || '|Alpha|open||41|99|1|100|||'
    || char(10) || (SELECT id FROM epics WHERE org = 'ep' AND title = 'Beta')
    || '|Beta|closed|50|41|10|2|200|3|' || (SELECT id FROM epics WHERE org = 'ep' AND title = 'Gamma')
    || '|Gamma'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.output epic-issues.tmp
.read statements/read-epic-issues.sql
.output stdout
INSERT INTO result SELECT 'R shownEpics answers the issues of the epics it shows, each epic''s in rank order, with their ranks and points, and none of an epic closed before the Done window',
  trim(readfile('epic-issues.tmp'), char(10)) =
    (SELECT id || '|42|2|a0|5' || char(10) || id || '|41|1|a5|' || char(10) || id || '|41|3|b0|2'
     FROM epics WHERE org = 'ep' AND title = 'Alpha') || char(10)
    || (SELECT id || '|41|9|c0|1' FROM epics WHERE org = 'ep' AND title = 'Beta')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== List changes';
-- Organization 'lc': L1 and L3 are planned sprints of the default board, L2 its active one.
-- 21#1 and 21#2 have no plan yet.
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
VALUES ('lc', 'default', 'L1', '2026-12-01', '2026-12-14', 'planned', 1, 0, 'ada'),
  ('lc', 'default', 'L2', '2026-11-17', '2026-11-30', 'active', 1, 0, 'ada'),
  ('lc', 'default', 'L3', '2026-12-15', '2026-12-28', 'planned', 1, 0, 'ada');
.parameter clear
.parameter set ?1 "'lc'"
.parameter set ?2 21
.parameter set ?3 1
.parameter set ?4 "'a0'"
.parameter set ?5 NULL
.parameter set ?6 "'[[0,null]]'"
.parameter set ?7 9500
.parameter set ?8 "'ada'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L a New issue placed in the backlog starts with no list change',
  sprint_id IS NULL AND list_changes = 0
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 2
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L1')"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L a New issue placed in a sprint starts with one list change',
  sprint_id = ?5 AND list_changes = 1
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 2
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 1
.output placed.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L a placement from the backlog into a sprint counts one list change and answers the count',
  (SELECT sprint_id = ?5 AND list_changes = 1
   FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1)
  AND trim(readfile('placed.tmp'), char(10)) = 'a0|' || ?5 || '||||1|2'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?4 "'a1'"
.parameter set ?6 "json_array(json_array(1, (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L1')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L a move within a sprint, as a board move makes, counts no list change',
  sprint_id = ?5 AND rank = 'a1' AND list_changes = 1
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L a placement from one sprint to another counts one list change',
  sprint_id = ?5 AND list_changes = 2
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 NULL
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L a refused placement counts no list change',
  sprint_id = (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3') AND list_changes = 2
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?6 "json_array(json_array(2, (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')"
.parameter set ?6 "'[[3,null]]'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'L an issue moved away and back is in the same list with a higher count',
  sprint_id = ?5 AND list_changes = 4
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 NULL
.parameter set ?6 "json_array(json_array(2, (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a placement that names the issue''s list at the count it had before it left and came back changes nothing',
  sprint_id = (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3') AND list_changes = 4
  AND updated_at = 9500
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?5 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')"
.parameter set ?6 "json_array(json_array(3, NULL), json_array(4, (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')))"
.parameter set ?7 9550
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 a placement that names several stays places the issue while it is in any of them',
  sprint_id = ?5 AND list_changes = 4 AND updated_at = 9550
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?3 6
.parameter set ?5 NULL
.parameter set ?6 "'[[1,null]]'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
.parameter set ?6 "json_array(json_array(0, (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L1')))"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 an issue without a plan gets none from a placement that names another stay than the backlog at no change',
  count(*) = 0 FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 6
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter set ?6 "'[[2,null],[0,null]]'"
.output discard.tmp
.read statements/plan-place.sql
.output stdout
INSERT INTO result SELECT 'P6 an issue without a plan gets one from a placement that names the backlog at no change among others',
  sprint_id IS NULL AND list_changes = 0
  FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 6
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

.parameter clear
.parameter set ?1 "'lc'"
.parameter set ?2 21
.parameter set ?3 1
.parameter set ?4 "'z0'"
.parameter set ?5 3
.parameter set ?6 9600
.parameter set ?7 "'ada'"
.output points.tmp
.read statements/plan-points.sql
.parameter set ?3 3
.read statements/plan-points.sql
.output stdout
INSERT INTO result SELECT 'L an estimate counts no list change, gives a New issue none, and answers the count',
  (SELECT list_changes = 4 AND points = 3
   FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1)
  AND (SELECT sprint_id IS NULL AND list_changes = 0
       FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 3)
  AND trim(readfile('points.tmp'), char(10)) =
    'a1|' || (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3') || '|3|||4|8' || char(10)
    || 'z0||3|||0|1'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
.parameter clear
.parameter set ?1 "'lc'"
.parameter set ?2 21
.parameter set ?3 1
.parameter set ?4 9700
.parameter set ?5 "'ada'"
.output points.tmp
.read statements/plan-points-clear.sql
.output stdout
INSERT INTO result SELECT 'L clearing an estimate counts no list change and answers the count',
  (SELECT list_changes = 4 AND points IS NULL
   FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 1)
  AND trim(readfile('points.tmp'), char(10)) =
    'a1|' || (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3') || '||||4|9'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- Deleting L1 returns 21#2 to the backlog; 21#1 (in L3) and 21#3 (in the backlog) stay.
.parameter clear
.parameter set ?1 "'lc'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L1')"
.parameter set ?3 9800
.parameter set ?4 "'ada'"
.parameter set ?5 1
BEGIN;
.output returned.tmp
.read statements/sprint-delete-1.sql
.output stdout
.read statements/sprint-delete-2.sql
COMMIT;
INSERT INTO result SELECT 'L deleting a sprint counts one list change for each of its issues and none for others',
  (SELECT group_concat(issue) FROM (SELECT number || ':' || coalesce(sprint_id, '-') || ':'
                                             || list_changes AS issue
                                    FROM issue_plans WHERE org = 'lc' ORDER BY number))
    = '1:' || (SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3') || ':4,2:-:2,3:-:0,6:-:0'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
INSERT INTO result SELECT 'L deleting a sprint answers each issue it returned with its plan, and no other',
  trim(readfile('returned.tmp'), char(10))
    = (SELECT '21|2|' || rank || '||' || coalesce(points, '') || '|' || coalesce(epic_id, '') || '||2|2'
       FROM issue_plans WHERE org = 'lc' AND repo_id = 21 AND number = 2)
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

-- L2 holds 21#4 (open) and 21#5 (closed), written directly; closing it rolls 21#4 over to L3 and
-- returns 21#5, which it kept, to the backlog.
INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, list_changes, updated_at,
  updated_by)
SELECT 'lc', 21, json_extract(value, '$[0]'), json_extract(value, '$[1]'), sprints.id, 1, 0, 'ada'
FROM json_each('[[4,"b4"],[5,"b5"]]'), sprints WHERE sprints.org = 'lc' AND sprints.name = 'L2';
.parameter clear
.parameter set ?1 "'lc'"
.parameter set ?2 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L2')"
.parameter set ?3 "(SELECT id FROM sprints WHERE org = 'lc' AND name = 'L3')"
.parameter set ?4 "'[[21,5]]'"
.parameter set ?5 9900
.parameter set ?6 "'ada'"
.parameter set ?7 1
BEGIN;
.output discard.tmp
.read statements/sprint-close-1.sql
.read statements/sprint-close-2.sql
.read statements/sprint-close-3.sql
.output refusal.tmp
.read statements/sprint-close-refusal.sql
.output stdout
COMMIT;
INSERT INTO result SELECT 'L closing a sprint counts one list change for each issue it rolls over or returns to the backlog',
  (SELECT state FROM sprints WHERE id = ?2) = 'closed'
  AND (SELECT group_concat(issue) FROM (SELECT number || ':' || coalesce(sprint_id, '-') || ':'
                                                 || list_changes AS issue
                                        FROM issue_plans WHERE org = 'lc' AND number IN (4, 5)
                                        ORDER BY number))
    = '4:' || ?3 || ':2,5:-:2'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

INSERT INTO result SELECT 'L every update of a plan in this file that changes its sprint counts one list change, and no other changes the count',
  NOT EXISTS (SELECT 1 FROM count_faults) RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- A statement that deleted a plan and wrote it again would start its count at 0, where a writer
-- may name it already.
INSERT INTO result SELECT 'L no statement deletes or replaces a plan, so a count never starts again',
  count(*) > 0
  AND total(upper(replace(replace(CAST(data AS TEXT), char(10), ' '), '  ', ' '))
              GLOB '*DELETE FROM ISSUE_PLANS*'
            OR upper(CAST(data AS TEXT)) GLOB '*OR REPLACE*'
            OR upper(CAST(data AS TEXT)) GLOB '*REPLACE INTO*') = 0
  FROM fsdir('statements') WHERE name GLOB 'statements/*.sql'
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Revisions';

INSERT INTO result SELECT 'R every write of a plan in this file adds one to its revision, and every new plan starts at 1',
  NOT EXISTS (SELECT 1 FROM revision_faults) RETURNING iif(ok, 'ok   ', 'FAIL ') || name;
-- So the check above sees every statement that writes a plan.
INSERT INTO result SELECT 'R every statement that writes a plan runs in this file',
  count(*) > 0 AND total(instr(readfile('checks.sql'), '.read ' || name || char(10)) = 0) = 0
  FROM fsdir('statements')
  WHERE name GLOB 'statements/*.sql'
    AND (upper(replace(CAST(data AS TEXT), char(10), ' ')) GLOB '*INSERT INTO ISSUE_PLANS*'
         OR upper(replace(CAST(data AS TEXT), char(10), ' ')) GLOB '*UPDATE ISSUE_PLANS*')
  RETURNING iif(ok, 'ok   ', 'FAIL ') || name;

SELECT '== Summary';
SELECT count(*) || ' checks, ' || CAST(total(NOT coalesce(ok, 0)) AS INTEGER) || ' failed' FROM result;
