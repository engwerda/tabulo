-- PlanStore.updateEpic, batch statement 1 of 3 (org ?1, epic ?2, title ?3, state ?4, now ?5,
-- login ?6, version ?7). When the update renames the epic, adds one to the revision of each of its
-- issues' plans and writes nothing else of them (E7): their answers carry the epic's title, and two
-- answers of one revision must be the same plan. It runs before epic-update.sql, statement 2, and
-- under the same guards, so it changes plans only when that statement changes the epic. A change of
-- state alone touches no plan. The epic's issues are named by key so that SQLite reads them from
-- the epic's index, at most 200.
UPDATE issue_plans SET revision = revision + 1
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND epic_id = ?2)
  AND EXISTS (SELECT 1 FROM epics
              WHERE org = ?1 AND id = ?2 AND version = ?7 AND title <> ?3
                AND (?4 = 'closed' OR state = 'open'
                     OR (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100));
