-- PlanStore.clearPoints(org ?1, repoId ?2, number ?3, now ?4, login ?5). Clears the estimate of a
-- plan the issue has, and answers the plan. It changes only an existing plan: an issue without one
-- stays New, and no row answers that it has no plan (P11).
UPDATE issue_plans SET points = NULL, revision = revision + 1, updated_at = ?4,
  updated_by = ?5
WHERE org = ?1 AND repo_id = ?2 AND number = ?3
RETURNING rank, sprint_id, points, epic_id, list_changes, revision;
