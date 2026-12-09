-- PlanStore.plansOf(org ?1, issues ?2 as [[repoId, number], ...]): the plans of the issues on
-- screen, one primary key lookup each and no other table. `sprint_id` is the sprint the plan
-- names, also when that sprint is closed; the worker reads each named sprint once with
-- read-sprint-states.sql and treats a plan whose sprint closed as a backlog plan, as
-- plan-place.sql does. It reads each named epic's title once with read-epic-titles.sql.
-- CROSS JOIN keeps json_each the outer loop.
SELECT issue_plans.repo_id, issue_plans.number, issue_plans.rank, issue_plans.points,
  issue_plans.sprint_id, issue_plans.epic_id
FROM json_each(?2) AS shown
CROSS JOIN issue_plans ON issue_plans.org = ?1
  AND issue_plans.repo_id = json_extract(shown.value, '$[0]')
  AND issue_plans.number = json_extract(shown.value, '$[1]');
