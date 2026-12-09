-- EpicImport.store, batch statement 1 of 2 (org ?1, epics ?2 as [{repoId, number, title, state}],
-- now ?3, login ?4). Adds each parsed epic that no epic names yet, all or none: none when the
-- new open ones would pass 100 open epics. Rerunning adds only epics found since.
INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version,
  updated_at, updated_by)
SELECT ?1, json_extract(want.value, '$.title'), json_extract(want.value, '$.state'),
  iif(json_extract(want.value, '$.state') = 'closed', ?3, NULL),
  json_extract(want.value, '$.repoId'), json_extract(want.value, '$.number'), 1, ?3, ?4
FROM json_each(?2) AS want
WHERE NOT EXISTS (SELECT 1 FROM epics
                  WHERE org = ?1 AND issue_repo_id = json_extract(want.value, '$.repoId')
                    AND issue_number = json_extract(want.value, '$.number'))
  AND (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open')
    + (SELECT count(*) FROM json_each(?2) AS fresh
       WHERE json_extract(fresh.value, '$.state') = 'open'
         AND NOT EXISTS (SELECT 1 FROM epics
                         WHERE org = ?1 AND issue_repo_id = json_extract(fresh.value, '$.repoId')
                           AND issue_number = json_extract(fresh.value, '$.number'))) <= 100
RETURNING id;
