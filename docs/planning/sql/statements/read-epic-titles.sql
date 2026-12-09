-- PlanStore.epicTitles(org ?1, epics ?2 as [id, ...]): the title of each epic the plans on screen
-- name, one primary key lookup per distinct id. An epic of another organization is not answered.
-- CROSS JOIN keeps the ids the outer loop.
SELECT epics.id, epics.title
FROM (SELECT DISTINCT value FROM json_each(?2)) AS named
CROSS JOIN epics ON epics.id = named.value AND epics.org = ?1;
