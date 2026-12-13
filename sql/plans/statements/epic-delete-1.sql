-- PlanStore.deleteEpic, batch statement 1 of 3 (org ?1, epic ?2, now ?3, login ?4, version ?5).
-- Takes the epic's issues out of it while the epic is at `version`, and keeps their rank, sprint,
-- estimate, and count of list changes (E5). The epic's issues are named by key so that SQLite
-- reads them from the epic's index.
UPDATE issue_plans SET epic_id = NULL, revision = revision + 1, updated_at = ?3,
  updated_by = ?4
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND epic_id = ?2)
  AND EXISTS (SELECT 1 FROM epics WHERE org = ?1 AND id = ?2 AND version = ?5);
