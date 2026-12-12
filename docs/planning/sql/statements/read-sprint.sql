-- PlanStore.sprint(org ?1, sprint ?2): one sprint of the organization, by its key. A sprint of
-- another organization is not answered.
SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND id = ?2;
