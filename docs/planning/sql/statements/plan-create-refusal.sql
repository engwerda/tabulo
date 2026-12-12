-- PlanStore.create, batch statement 2 of 3 (org ?1, repoId ?2, number ?3, toSprint ?5 or NULL, as
-- plan-create.sql, statement 1, binds them; ?4 is not read): the issue's plan as the write found
-- it, all NULL when it has none, the state of `toSprint`, NULL for a sprint the organization does
-- not have, and how many issues it holds. It runs in the same batch as plan-create, so it tells
-- why the write returned no row: a plan the issue already has, which stays, or else a gone,
-- closed, or full `toSprint`. After a write that created the plan, PlanStore reads only the state,
-- which the answer names as the state of the sprint the new issue joined.
SELECT plan.rank, plan.sprint_id, plan.points, plan.epic_id,
  (SELECT title FROM epics WHERE epics.org = plan.org AND epics.id = plan.epic_id) AS epic_title,
  plan.list_changes, plan.revision,
  (SELECT state FROM sprints WHERE org = ?1 AND id = ?5) AS state,
  (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?5) AS others
FROM (SELECT 1) LEFT JOIN issue_plans AS plan
  ON plan.org = ?1 AND plan.repo_id = ?2 AND plan.number = ?3;
