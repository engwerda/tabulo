-- PlanStore.createEpic(org ?1, title ?2, now ?3, login ?4). Adds an open epic at version 1 while the
-- organization has fewer than 100 open epics (E2); otherwise it returns no row. Only the import
-- links an epic to the issue that describes it (epic-import-1.sql).
INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version,
  updated_at, updated_by)
SELECT ?1, ?2, 'open', NULL, NULL, NULL, 1, ?3, ?4
WHERE (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100
RETURNING id, title, state, version;
