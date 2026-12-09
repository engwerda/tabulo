-- PlanStore.setPoints(org ?1, repoId ?2, number ?3, rank for a new plan ?4, points ?5 or NULL,
-- now ?6, login ?7). An estimate gives an issue without a plan one, ranked `rank`. Clearing
-- (`points` NULL) changes only an existing plan: an issue without one stays New, and no row
-- answers that it has no plan.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7
WHERE ?5 IS NOT NULL
   OR EXISTS (SELECT 1 FROM issue_plans WHERE org = ?1 AND repo_id = ?2 AND number = ?3)
ON CONFLICT (org, repo_id, number) DO UPDATE SET points = excluded.points,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id;
