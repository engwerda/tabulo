-- PlanStore.sprintStates(org ?1, sprints ?2 as [id, ...]): the board, state, and name of each sprint
-- the plans on screen name, one primary key lookup per distinct id, which decides whether a plan is
-- in an open sprint and names another board's sprint in a plan's answer. A sprint of another
-- organization is not answered. CROSS JOIN keeps the ids the outer loop.
SELECT sprints.id, sprints.board_id, sprints.state, sprints.name
FROM (SELECT DISTINCT value FROM json_each(?2)) AS named
CROSS JOIN sprints ON sprints.id = named.value AND sprints.org = ?1;
