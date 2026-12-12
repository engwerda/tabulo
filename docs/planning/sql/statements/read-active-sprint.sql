-- PlanStore.activeSprint(org ?1, board ?2), and PlanStore.boardPlans, which sends it in the batch of
-- read-plans.sql. A board read reads it first, for how far back its closed listings go, and again
-- with its cards' plans, so the sprint it answers and the plans that name it are of one moment.
SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state = 'active';
