-- PlanStore.setEpic, batch statement 2 of 2 (org ?1, repoId ?2, number ?3, epic ?5, as
-- plan-epic.sql, statement 1, binds them; ?4 is not read): the state of the epic, NULL for an epic
-- the organization does not have, and how many issues besides this one it holds. It runs in the
-- same batch as plan-epic, so it reads the epic as the write found it, and tells why the write
-- returned no row: a gone, closed, or full epic. After a write that saved the epic, PlanStore does
-- not read it.
SELECT (SELECT state FROM epics WHERE org = ?1 AND id = ?5) AS state,
  (SELECT count(*) FROM issue_plans
   WHERE org = ?1 AND epic_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) AS others;
