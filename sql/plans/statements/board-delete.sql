-- BoardStore.remove(org ?1, board ?2, version ?3), replacing today's statement: a board with a
-- planned or active sprint is not deleted.
DELETE FROM boards WHERE org = ?1 AND id = ?2 AND version = ?3
  AND NOT EXISTS (SELECT 1 FROM sprints
                  WHERE org = ?1 AND board_id = ?2 AND state IN ('planned', 'active'));
