-- The import's batch (PlanStore.importEpics), statement 2 of 3, once per part of the children after
-- every statement 1 (org ?1, every parsed epic ?2 as statement 1's ?5, now ?3, login ?4, part ?5 as
-- [[epicRepoId, epicNumber, [[repoId, number, rank], ...]], ...], each issue once in the import, in
-- the import's order). Runs only when every parsed epic exists, so statement 1's refusal refuses it
-- too. An issue joins only when it has no epic, so it keeps one it has (E6), and the join writes
-- only its epic, and adds one to its revision: its rank, sprint, points, and count of list changes
-- stay. An issue without a plan gets one in the backlog at the part's rank. An epic takes its
-- joining issues in order while it holds at most 200 (P10): its issues, counted once before the
-- statement writes, plus the part's joining issues up to this one. A later part counts what an
-- earlier one added.
WITH named AS MATERIALIZED (
  SELECT part.key AS at, part.value AS issues, epics.id AS epic_id,
    (SELECT count(*) FROM issue_plans WHERE org = ?1 AND epic_id = epics.id) AS held
  FROM json_each(?5) AS part
  CROSS JOIN epics ON epics.org = ?1
    AND epics.issue_repo_id = json_extract(part.value, '$[0]')
    AND epics.issue_number = json_extract(part.value, '$[1]')
)
INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, joining.repo_id, joining.number, joining.rank, NULL, NULL, joining.epic_id, ?3, ?4
FROM (SELECT json_extract(member.value, '$[0]') AS repo_id,
        json_extract(member.value, '$[1]') AS number,
        json_extract(member.value, '$[2]') AS rank, named.epic_id,
        plan.epic_id IS NULL AS joins,
        named.held + sum(plan.epic_id IS NULL)
          OVER (PARTITION BY named.epic_id ORDER BY named.at, member.key) AS count
      FROM named
      CROSS JOIN json_each(named.issues, '$[2]') AS member
      LEFT JOIN issue_plans AS plan ON plan.org = ?1
        AND plan.repo_id = json_extract(member.value, '$[0]')
        AND plan.number = json_extract(member.value, '$[1]')) AS joining
WHERE joining.joins AND joining.count <= 200
  AND NOT EXISTS (SELECT 1 FROM json_each(?2) AS want
                  WHERE NOT EXISTS (SELECT 1 FROM epics
                                    WHERE org = ?1
                                      AND issue_repo_id = json_extract(want.value, '$[0]')
                                      AND issue_number = json_extract(want.value, '$[1]')))
ON CONFLICT (org, repo_id, number) DO UPDATE SET epic_id = excluded.epic_id,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
WHERE issue_plans.epic_id IS NULL
RETURNING repo_id, number;
