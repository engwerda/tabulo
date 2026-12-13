-- PlanStore.shownEpics(org ?1, closedSince ?2), in one batch after read-epics.sql: the issues of
-- the epics it answers, each epic's in rank order from the epic's index. The batch reads both at
-- one moment, so an issue shows under the epic it is in. Issues with equal ranks sort by card key
-- in the worker, which knows the repository names.
SELECT epic_id, repo_id, number, rank, points FROM issue_plans
WHERE org = ?1
  AND epic_id IN (SELECT id FROM epics WHERE org = ?1 AND state = 'open'
                  UNION ALL
                  SELECT id FROM epics WHERE org = ?1 AND state = 'closed' AND closed_at >= ?2)
ORDER BY epic_id, rank;
