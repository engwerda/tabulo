-- PlanStore.closedSprints(org ?1, board ?2, limit ?3): the board's closed sprints with the totals
-- frozen when each closed, the latest first day first. They outlive their board.
SELECT id, board_id, name, starts_on, ends_on, state, version, closed_at, done_issues, done_points
FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state = 'closed'
ORDER BY starts_on DESC, id DESC
LIMIT ?3;
