-- migrations/0006_list_changes.sql
--
-- How many times an issue changed lists: every statement that changes `sprint_id` adds one
-- (plan-place.sql, sprint-delete-1.sql, sprint-close-1.sql, sprint-close-3.sql), and no other
-- write changes it. No statement deletes a plan, so a count never starts again. A list repeats
-- when someone moves an issue away and back, and this count never does, so a placement names the
-- list it takes the issue from together with the count the issue has there, and a reader orders
-- two answers about an issue's list by it. An issue without a plan is in the backlog at 0.
--
-- The migration runs before the Worker deploys. The Worker before it inserts a plan at 0 and
-- changes a list without counting, so until the deploy a count may say less than happened.
ALTER TABLE issue_plans ADD COLUMN list_changes INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(list_changes) = 'integer' AND list_changes >= 0);

-- How many times the plan was written: every statement that writes a plan adds one, whatever it
-- changes, and a new plan starts at 1, so of two answers about an issue's plan, the one of the
-- higher revision holds the later plan, whichever read reached the server first. An issue without
-- a plan has revision 0. A plan stored before this migration starts at 1. The Worker before it
-- writes plans without counting, so until the deploy one revision may stand for several plans,
-- which no answer of that Worker carries.
ALTER TABLE issue_plans ADD COLUMN revision INTEGER NOT NULL DEFAULT 1
  CHECK (typeof(revision) = 'integer' AND revision >= 1);
