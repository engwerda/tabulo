-- PlanStore.updateSprint(org ?1, sprint ?2, name ?3, startsOn ?4, endsOn ?5, now ?6, login ?7, version ?8)
UPDATE sprints SET name = ?3, starts_on = ?4, ends_on = ?5, version = version + 1,
  updated_at = ?6, updated_by = ?7
WHERE org = ?1 AND id = ?2 AND version = ?8 AND state <> 'closed'
RETURNING id, board_id, name, starts_on, ends_on, state, version;
