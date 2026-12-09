-- PlanStore.deleteBoardSprints(org ?1, board ?2): the closed sprints of a deleted board. The
-- worker runs it after board-delete.sql deleted the board, which it does only when the board has
-- no planned or active sprint. It deletes nothing while the board exists, so it is safe to run
-- again, and never touches the default board, which has no boards row until a member changes it
-- and is never deleted.
DELETE FROM sprints
WHERE ?2 <> 'default' AND org = ?1 AND board_id = ?2 AND state = 'closed'
  AND NOT EXISTS (SELECT 1 FROM boards WHERE org = ?1 AND id = ?2);
