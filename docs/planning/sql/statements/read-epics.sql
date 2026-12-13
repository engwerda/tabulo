-- PlanStore.shownEpics(org ?1, closedSince ?2): open epics, and epics closed since the Done
-- window started. read-epic-issues.sql reads their issues in the same batch.
SELECT id, title, state, closed_at, issue_repo_id, issue_number, version, updated_at FROM epics
WHERE org = ?1 AND state = 'open'
UNION ALL
SELECT id, title, state, closed_at, issue_repo_id, issue_number, version, updated_at FROM epics
WHERE org = ?1 AND state = 'closed' AND closed_at >= ?2;
