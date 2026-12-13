-- PlanStore.shownEpics(org ?1, closedSince ?2): open epics, and epics closed since the Done
-- window started, each with the plan of the issue that describes it, if one has a plan: its
-- points, and the id and title of its own epic, which may be one the read does not show.
-- read-epic-issues.sql reads their issues in the same batch.
SELECT e.id, e.title, e.state, e.closed_at, e.issue_repo_id, e.issue_number, e.version,
  e.updated_at, p.points AS issue_points, p.epic_id AS issue_epic_id,
  pe.title AS issue_epic_title
FROM (SELECT org, id, title, state, closed_at, issue_repo_id, issue_number, version, updated_at
      FROM epics WHERE org = ?1 AND state = 'open'
      UNION ALL
      SELECT org, id, title, state, closed_at, issue_repo_id, issue_number, version, updated_at
      FROM epics WHERE org = ?1 AND state = 'closed' AND closed_at >= ?2) AS e
LEFT JOIN issue_plans AS p
  ON p.org = e.org AND p.repo_id = e.issue_repo_id AND p.number = e.issue_number
LEFT JOIN epics AS pe ON pe.org = p.org AND pe.id = p.epic_id;
