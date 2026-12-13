-- PlanStore.setPoints(org ?1, repoId ?2, number ?3, rank for a new plan ?4, points ?5, now ?6,
-- login ?7). An estimate gives an issue without a plan one, ranked `rank`, and sets the points of
-- a plan the issue has. It plans no issue without an estimate: NULL points return no row (P11).
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7
WHERE ?5 IS NOT NULL
ON CONFLICT (org, repo_id, number) DO UPDATE SET points = excluded.points,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
