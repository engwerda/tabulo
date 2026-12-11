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
