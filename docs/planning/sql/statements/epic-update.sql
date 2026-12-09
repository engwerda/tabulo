-- PlanStore.updateEpic(org ?1, epic ?2, title ?3, state ?4, now ?5, relink ?6 (0 or 1),
-- issueRepoId ?7, issueNumber ?8, login ?9, version ?10). Reopening counts against the 100.
UPDATE epics SET title = ?3, state = ?4,
  closed_at = CASE WHEN ?4 = 'closed' THEN coalesce(closed_at, ?5) END,
  issue_repo_id = iif(?6, ?7, issue_repo_id), issue_number = iif(?6, ?8, issue_number),
  version = version + 1, updated_at = ?5, updated_by = ?9
WHERE org = ?1 AND id = ?2 AND version = ?10
  AND (?4 = 'closed' OR state = 'open'
       OR (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100)
  AND (NOT ?6 OR ?7 IS NULL
       OR NOT EXISTS (SELECT 1 FROM epics AS other
                      WHERE other.org = ?1 AND other.issue_repo_id = ?7
                        AND other.issue_number = ?8 AND other.id <> ?2))
RETURNING id, title, state, issue_repo_id, issue_number, version;
