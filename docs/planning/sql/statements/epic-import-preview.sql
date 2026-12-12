-- The import's dry run (PlanStore.newEpics), and the last statement of its batch (org ?1, every
-- parsed epic ?2 as statement 1's ?5): the place in ?2 of each parsed epic that no epic describes,
-- which an import adds, with the organization's open epics. After the batch, a row means statement
-- 1 refused.
SELECT want.key AS at, (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') AS open
FROM json_each(?2) AS want
WHERE NOT EXISTS (SELECT 1 FROM epics
                  WHERE org = ?1 AND issue_repo_id = json_extract(want.value, '$[0]')
                    AND issue_number = json_extract(want.value, '$[1]'));
