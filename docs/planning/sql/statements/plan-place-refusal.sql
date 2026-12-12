-- PlanStore.place, batch statement 2 of 2 (org ?1, repoId ?2, number ?3, toSprint ?5 or NULL, as
-- plan-place.sql, statement 1, binds them; ?4 is not read): the state of `toSprint`, NULL for a
-- sprint the organization does not have, and how many issues besides this one it holds. It runs in
-- the same batch as plan-place, so it reads the plan as the write found it, and tells why the
-- write returned no row: a gone, closed, or full `toSprint`, or else a `from` the issue is in none
-- of. After a write that placed the issue, PlanStore does not read it.
SELECT (SELECT state FROM sprints WHERE org = ?1 AND id = ?5) AS state,
  (SELECT count(*) FROM issue_plans
   WHERE org = ?1 AND sprint_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) AS others;
