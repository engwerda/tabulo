-- PlanStore.create, batch statement 1 of 3 (org ?1, repoId ?2, number ?3, rank ?4, toSprint ?5 or
-- NULL, now ?6, login ?7): the first plan of an issue Tabulo just created. It only inserts, so a
-- plan someone saved for the issue meanwhile, as an Add to backlog of it as New, stays as they
-- saved it. `toSprint` takes the issue only while it is not closed and holds fewer than 200 issues.
-- An issue that has a plan, and a gone, closed, or full `toSprint`, return no row, and
-- plan-create-refusal.sql, statement 2, tells which. A new plan in a sprint starts at one change of
-- list, in the backlog at none.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, list_changes,
  updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, ?5, NULL, ?5 IS NOT NULL, ?6, ?7
WHERE ?5 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints WHERE org = ?1 AND id = ?5 AND state <> 'closed')
    AND (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?5) < 200)
ON CONFLICT (org, repo_id, number) DO NOTHING
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
