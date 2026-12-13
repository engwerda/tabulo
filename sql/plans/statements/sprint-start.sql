-- PlanStore.startSprint(org ?1, sprint ?2, now ?3, login ?4, version ?5). The NOT EXISTS answers
-- a second start with no row instead of the sprints_active constraint error.
UPDATE sprints SET state = 'active', version = version + 1, updated_at = ?3, updated_by = ?4
WHERE org = ?1 AND id = ?2 AND version = ?5 AND state = 'planned'
  AND NOT EXISTS (SELECT 1 FROM sprints AS active
                  WHERE active.org = sprints.org AND active.board_id = sprints.board_id
                    AND active.state = 'active')
RETURNING id, board_id, name, starts_on, ends_on, state, version;
