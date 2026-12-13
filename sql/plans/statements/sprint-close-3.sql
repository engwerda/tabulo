-- PlanStore.closeSprint, batch statement 3 of 3. Returns the issues the sprint kept to the
-- backlog once statement 2 has frozen their totals, so no issue names a closed sprint. It runs
-- only when this batch closed the sprint: closed at the version after `version`. A refused close
-- leaves the sprint at `version`, and a repeated batch finds no issue left. Each issue's change of
-- list counts one, and each issue it returns is answered with its plan. The sprint's issues are
-- named by key so that SQLite reads them from the sprint's index.
UPDATE issue_plans SET sprint_id = NULL, list_changes = list_changes + 1,
  revision = revision + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND sprint_id = ?2)
  AND EXISTS (SELECT 1 FROM sprints
              WHERE org = ?1 AND id = ?2 AND version = ?7 + 1 AND state = 'closed')
RETURNING repo_id, number, rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
