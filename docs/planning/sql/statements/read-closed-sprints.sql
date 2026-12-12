-- PlanStore.boardSprints(org ?1, board ?2, limit ?3), its second statement: the board's closed
-- sprints with the totals frozen when each closed, the latest first day first. A deleted board's
-- closed sprints are deleted after it (board-delete-sprints.sql).
SELECT id, board_id, name, starts_on, ends_on, state, version, closed_at, done_issues, done_points
FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state = 'closed'
ORDER BY starts_on DESC, id DESC
LIMIT ?3;
