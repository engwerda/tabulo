-- PlanStore.sprintIssues(org ?1, sprints ?2 as [id, ...]): the issues of the given sprints.
SELECT sprint_id, repo_id, number FROM issue_plans
WHERE org = ?1 AND sprint_id IN (SELECT value FROM json_each(?2));
