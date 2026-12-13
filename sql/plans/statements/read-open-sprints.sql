-- PlanStore.openSprints(org ?1, board ?2): the active sprint first, then by first day.
SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state IN ('planned', 'active')
ORDER BY state = 'planned', starts_on, id;
