-- PlanStore.plansOf(org ?1, repository id ?2, issue numbers ?3 to ?n): the plans of the issues on
-- screen in one repository, one primary key lookup each and no other table. The store runs one
-- such statement per repository and per 98 numbers, because D1 binds at most 100 parameters, and
-- sends them all in one db.batch, which D1 counts as one query. This file shows three numbers;
-- the store writes one placeholder per number it passes. D1 counts about two rows read per plan
-- found and almost none per issue without a plan, where a json_each list of the issues would
-- count every issue passed: on miniflare's D1, 300 issues with 60 plans read 123 rows this way
-- and 360 through json_each.
-- `sprint_id` is the sprint the plan names, also when that sprint is closed; the worker reads each
-- named sprint once with read-sprint-states.sql and treats a plan whose sprint closed as a
-- backlog plan, as plan-place.sql does. It reads each named epic's title once with
-- read-epic-titles.sql.
SELECT repo_id, number, rank, points, sprint_id, epic_id
FROM issue_plans
WHERE org = ?1 AND repo_id = ?2 AND number IN (?3, ?4, ?5);
