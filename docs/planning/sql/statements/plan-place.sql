-- PlanStore.place(org ?1, repoId ?2, number ?3, rank ?4, toSprint ?5 or NULL, fromSprint ?6 or
-- NULL, now ?7, login ?8). `fromSprint` is where the client showed the issue: an open sprint, or
-- NULL for the backlog and New, which is no row, no sprint, or a closed sprint. A stale
-- `fromSprint`, a closed or foreign `toSprint`, or a full `toSprint` returns no row. A change of
-- `sprint_id` counts one in `list_changes`; a new plan in a sprint starts at one.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, list_changes,
  updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, ?5, NULL, ?5 IS NOT NULL, ?7, ?8
WHERE (?6 IS NULL OR EXISTS (SELECT 1 FROM issue_plans
                             WHERE org = ?1 AND repo_id = ?2 AND number = ?3 AND sprint_id = ?6))
  AND (?5 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints WHERE org = ?1 AND id = ?5 AND state <> 'closed')
    AND (SELECT count(*) FROM issue_plans
         WHERE org = ?1 AND sprint_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) < 200))
ON CONFLICT (org, repo_id, number) DO UPDATE SET rank = excluded.rank,
  sprint_id = excluded.sprint_id,
  list_changes = issue_plans.list_changes + (issue_plans.sprint_id IS NOT excluded.sprint_id),
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
WHERE issue_plans.sprint_id IS ?6
   OR (?6 IS NULL AND EXISTS (SELECT 1 FROM sprints
                              WHERE sprints.org = issue_plans.org
                                AND sprints.id = issue_plans.sprint_id
                                AND sprints.state = 'closed'))
RETURNING rank, sprint_id, points, epic_id, list_changes;
