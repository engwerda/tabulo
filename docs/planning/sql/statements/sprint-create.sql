-- PlanStore.createSprint(org ?1, board ?2, name ?3, startsOn ?4, endsOn ?5, now ?6, login ?7)
INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, ?5, 'planned', 1, ?6, ?7
WHERE (?2 = 'default' OR EXISTS (SELECT 1 FROM boards WHERE org = ?1 AND id = ?2))
  AND (SELECT count(*) FROM sprints
       WHERE org = ?1 AND board_id = ?2 AND state IN ('planned', 'active')) < 20
RETURNING id, board_id, name, starts_on, ends_on, state, version;
