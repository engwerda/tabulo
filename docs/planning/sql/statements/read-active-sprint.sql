-- PlanStore.activeSprint(org ?1, board ?2), read by every board refresh.
SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state = 'active';
