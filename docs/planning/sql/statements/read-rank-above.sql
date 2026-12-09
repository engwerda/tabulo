-- PlanStore.rankAbove(org ?1, rank ?2, moved repoId ?3, moved number ?4): the next larger rank in
-- the organization, skipping the moved issue. Reads at most two index entries.
SELECT rank FROM issue_plans
WHERE org = ?1 AND rank > ?2 AND NOT (repo_id = ?3 AND number = ?4)
ORDER BY rank LIMIT 1;
