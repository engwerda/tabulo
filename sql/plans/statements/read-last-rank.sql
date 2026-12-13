-- PlanStore.lastRank(org ?1): a new plan ranks after it.
SELECT rank FROM issue_plans WHERE org = ?1 ORDER BY rank DESC LIMIT 1;
