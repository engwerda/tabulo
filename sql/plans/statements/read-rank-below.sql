-- PlanStore.neighbourRank below (org ?1, rank ?2, moved repoId ?3, moved number ?4, repoId ?5 and
-- number ?6 of the issue that holds rank ?2): the largest rank at or below ?2 among the
-- organization's other plans. An answer equal to ?2 is a tie, and no rank fits before it.
SELECT rank FROM issue_plans
WHERE org = ?1 AND rank <= ?2 AND NOT (repo_id = ?3 AND number = ?4)
  AND NOT (repo_id = ?5 AND number = ?6)
ORDER BY rank DESC LIMIT 1;
