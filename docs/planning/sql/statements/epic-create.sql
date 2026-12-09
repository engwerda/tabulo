-- PlanStore.createEpic(org ?1, title ?2, issueRepoId ?3 or NULL, issueNumber ?4 or NULL, now ?5,
-- login ?6). At most 100 open epics, and an issue describes at most one epic.
INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version,
  updated_at, updated_by)
SELECT ?1, ?2, 'open', NULL, ?3, ?4, 1, ?5, ?6
WHERE (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100
  AND (?3 IS NULL OR NOT EXISTS (SELECT 1 FROM epics
                                 WHERE org = ?1 AND issue_repo_id = ?3 AND issue_number = ?4))
RETURNING id, title, state, issue_repo_id, issue_number, version;
