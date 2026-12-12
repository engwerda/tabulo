-- PlanStore.setEpic(org ?1, repoId ?2, number ?3, rank for a new plan ?4, epic ?5 or NULL,
-- now ?6, login ?7). An issue joins only an open epic of its organization with fewer than 200
-- other issues; no row means 404, 409, or 400. Removing (`epic` NULL) changes only an existing
-- plan: an issue without one stays New, and no row answers that it has no plan.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, NULL, ?5, ?6, ?7
WHERE (?5 IS NULL
       AND EXISTS (SELECT 1 FROM issue_plans WHERE org = ?1 AND repo_id = ?2 AND number = ?3))
   OR (EXISTS (SELECT 1 FROM epics WHERE org = ?1 AND id = ?5 AND state = 'open')
       AND (SELECT count(*) FROM issue_plans
            WHERE org = ?1 AND epic_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) < 200)
ON CONFLICT (org, repo_id, number) DO UPDATE SET epic_id = excluded.epic_id,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id, list_changes, revision;
