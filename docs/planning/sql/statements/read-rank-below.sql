-- PlanStore.rankBelow(org ?1, rank ?2, moved repoId ?3, moved number ?4).
SELECT rank FROM issue_plans
WHERE org = ?1 AND rank < ?2 AND NOT (repo_id = ?3 AND number = ?4)
ORDER BY rank DESC LIMIT 1;
