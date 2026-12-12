-- PlanStore.setEpic, batch statement 1 of 2 (org ?1, repoId ?2, number ?3, rank for a new plan ?4,
-- epic ?5, now ?6, login ?7). Adds the issue to an open epic of its organization that holds fewer
-- than 200 other issues, which moves it out of any other epic (P2, P9, P10). It writes only the
-- epic of a plan the issue has, so its rank, sprint, estimate, and count of list changes stay; an
-- issue without a plan gets one, in the backlog at `rank`. A gone, closed, or full epic returns no
-- row, and plan-epic-refusal.sql, statement 2, tells which.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, NULL, ?5, ?6, ?7
WHERE EXISTS (SELECT 1 FROM epics WHERE org = ?1 AND id = ?5 AND state = 'open')
  AND (SELECT count(*) FROM issue_plans
       WHERE org = ?1 AND epic_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) < 200
ON CONFLICT (org, repo_id, number) DO UPDATE SET epic_id = excluded.epic_id,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
