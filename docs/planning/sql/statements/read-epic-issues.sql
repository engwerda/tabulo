-- PlanStore.epicIssues(org ?1, epics ?2 as [id, ...]): each epic's issues in rank order, read
-- from the epic's index without a sort. Issues with equal ranks sort by card key in the worker,
-- which knows the repository names.
SELECT epic_id, repo_id, number, rank, points FROM issue_plans
WHERE org = ?1 AND epic_id IN (SELECT value FROM json_each(?2))
ORDER BY epic_id, rank;
