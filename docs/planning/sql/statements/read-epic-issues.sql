-- PlanStore.epicIssues(org ?1, epics ?2 as [id, ...]).
SELECT epic_id, repo_id, number, points FROM issue_plans
WHERE org = ?1 AND epic_id IN (SELECT value FROM json_each(?2));
