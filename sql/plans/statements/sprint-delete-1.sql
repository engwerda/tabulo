-- PlanStore.deleteSprint, batch statement 1 of 2 (org ?1, sprint ?2, now ?3, login ?4, version ?5):
-- the sprint's issues return to the backlog, only if the sprint is planned or active and still at
-- `version`. A closed sprint is history, deleted only with its board (board-delete-sprints.sql).
-- Each issue's change of list counts one, and each issue it returns is answered with its plan, its
-- count and revision included, so the writer learns which issues its deletion moved and where they
-- are now. The issues are named by key so that SQLite reads them from the sprint's index.
UPDATE issue_plans SET sprint_id = NULL, list_changes = list_changes + 1,
  revision = revision + 1, updated_at = ?3, updated_by = ?4
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND sprint_id = ?2)
  AND EXISTS (SELECT 1 FROM sprints
              WHERE org = ?1 AND id = ?2 AND version = ?5 AND state <> 'closed')
RETURNING repo_id, number, rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
