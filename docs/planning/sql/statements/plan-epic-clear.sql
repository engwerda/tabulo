-- PlanStore.clearEpic(org ?1, repoId ?2, number ?3, now ?4, login ?5). Takes a plan the issue has
-- out of its epic, and answers the plan with its rank, sprint, estimate, and count of list changes
-- as they were. It changes only an existing plan: an issue without one stays New, and no row
-- answers that it has no plan (P11).
UPDATE issue_plans SET epic_id = NULL, revision = revision + 1, updated_at = ?4,
  updated_by = ?5
WHERE org = ?1 AND repo_id = ?2 AND number = ?3
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
