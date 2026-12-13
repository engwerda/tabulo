-- PlanStore.place, batch statement 1 of 2 (org ?1, repoId ?2, number ?3, rank ?4, toSprint ?5 or
-- NULL, from ?6, now ?7, login ?8). `from` is every stay the writer's own writes can have left the
-- issue in, as [[listChanges, sprint or null], ...]: an open sprint, or null for the backlog and
-- New, which is no row, no sprint, or a closed sprint, with the times the issue had changed lists
-- there, 0 for an issue without a plan. A writer names more than one when it cannot tell which of
-- its own writes were saved. The issue is placed only while it is in one of them: a list repeats
-- when someone moves the issue away and back, and the count does not. An issue in none of them, a
-- closed or foreign `toSprint`, or a full `toSprint` returns no row, and plan-place-refusal.sql,
-- statement 2, tells which. A change of `sprint_id` counts one in `list_changes`; a new plan in a
-- sprint starts at one.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, list_changes,
  updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, ?5, NULL, ?5 IS NOT NULL, ?7, ?8
WHERE (EXISTS (SELECT 1 FROM issue_plans WHERE org = ?1 AND repo_id = ?2 AND number = ?3)
       OR EXISTS (SELECT 1 FROM json_each(?6) AS seen
                  WHERE json_extract(seen.value, '$[0]') = 0
                    AND json_extract(seen.value, '$[1]') IS NULL))
  AND (?5 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints WHERE org = ?1 AND id = ?5 AND state <> 'closed')
    AND (SELECT count(*) FROM issue_plans
         WHERE org = ?1 AND sprint_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) < 200))
ON CONFLICT (org, repo_id, number) DO UPDATE SET rank = excluded.rank,
  sprint_id = excluded.sprint_id,
  list_changes = issue_plans.list_changes + (issue_plans.sprint_id IS NOT excluded.sprint_id),
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
WHERE EXISTS (SELECT 1 FROM json_each(?6) AS seen
              WHERE json_extract(seen.value, '$[0]') = issue_plans.list_changes
                AND (json_extract(seen.value, '$[1]') IS issue_plans.sprint_id
                     OR (json_extract(seen.value, '$[1]') IS NULL
                         AND EXISTS (SELECT 1 FROM sprints
                                     WHERE sprints.org = issue_plans.org
                                       AND sprints.id = issue_plans.sprint_id
                                       AND sprints.state = 'closed'))))
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
