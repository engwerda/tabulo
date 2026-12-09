-- PlanStore.setPoints(org ?1, repoId ?2, number ?3, rank for a new plan ?4, points ?5 or NULL,
-- now ?6, login ?7). An issue without a plan gets one, ranked `rank`.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7)
ON CONFLICT (org, repo_id, number) DO UPDATE SET points = excluded.points,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id;
