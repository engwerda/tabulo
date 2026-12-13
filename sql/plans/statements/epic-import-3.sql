-- The import's batch (PlanStore.importEpics), statement 3 of 3, once per part of the listed issues
-- after every statement 2 (org ?1, part ?2 as [[epicRepoId, epicNumber, [[repoId, number], ...]],
-- ...], each issue once for every epic that lists it): of the issues each epic lists and does not
-- hold, how many another epic holds, and how many hold none, which only the 200 of the first epic
-- that lists them left out.
SELECT count(*) FILTER (WHERE plan.epic_id <> epics.id) AS claimed,
  count(*) FILTER (WHERE plan.epic_id IS NULL) AS full
FROM json_each(?2) AS part
CROSS JOIN epics ON epics.org = ?1
  AND epics.issue_repo_id = json_extract(part.value, '$[0]')
  AND epics.issue_number = json_extract(part.value, '$[1]')
CROSS JOIN json_each(part.value, '$[2]') AS member
LEFT JOIN issue_plans AS plan ON plan.org = ?1
  AND plan.repo_id = json_extract(member.value, '$[0]')
  AND plan.number = json_extract(member.value, '$[1]');
