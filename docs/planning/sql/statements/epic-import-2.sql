-- EpicImport.store, batch statement 2 of 2 (?5 as [{repoId, number, epicRepoId, epicNumber,
-- rank}], one entry per issue). Runs only when every parsed epic exists, so a refused statement 1
-- refuses it too. CROSS JOIN keeps json_each the outer loop. An issue keeps an epic it already
-- has. An epic takes its new issues only when it ends with at most 200; INSERT ... SELECT reads
-- every count before it writes.
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, json_extract(member.value, '$.repoId'), json_extract(member.value, '$.number'),
  json_extract(member.value, '$.rank'), NULL, NULL, epics.id, ?3, ?4
FROM json_each(?5) AS member
CROSS JOIN epics ON epics.org = ?1
  AND epics.issue_repo_id = json_extract(member.value, '$.epicRepoId')
  AND epics.issue_number = json_extract(member.value, '$.epicNumber')
WHERE NOT EXISTS (SELECT 1 FROM json_each(?2) AS want
                  WHERE NOT EXISTS (SELECT 1 FROM epics AS found
                                    WHERE found.org = ?1
                                      AND found.issue_repo_id = json_extract(want.value, '$.repoId')
                                      AND found.issue_number = json_extract(want.value, '$.number')))
  AND (SELECT count(*) FROM issue_plans WHERE org = ?1 AND epic_id = epics.id)
    + (SELECT count(*) FROM json_each(?5) AS joining
       WHERE json_extract(joining.value, '$.epicRepoId') = epics.issue_repo_id
         AND json_extract(joining.value, '$.epicNumber') = epics.issue_number
         AND NOT EXISTS (SELECT 1 FROM issue_plans
                         WHERE org = ?1 AND repo_id = json_extract(joining.value, '$.repoId')
                           AND number = json_extract(joining.value, '$.number')
                           AND epic_id IS NOT NULL)) <= 200
ON CONFLICT (org, repo_id, number) DO UPDATE SET epic_id = excluded.epic_id,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
WHERE issue_plans.epic_id IS NULL;
