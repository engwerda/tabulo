-- PlanStore.plansOf(org ?1, repository id ?2, issue numbers ?3 to ?n): the plans of the issues on
-- screen in one repository, one primary key lookup each, and the title of each plan's epic by the
-- epic's primary key. The store runs one such statement per repository and per 98 numbers,
-- because D1 binds at most 100 parameters, and sends them all in one db.batch, which D1 counts as
-- one query. This file shows three numbers; the store writes one placeholder per number it passes.
-- D1 counts one row read per number asked, one per plan found, one per plan in an epic, and one per
-- plan in a sprint; only a repository with no plan at all costs almost nothing. On miniflare's D1,
-- with planned and unplanned issues mixed in the same repositories, 300 issues of which 60 are
-- planned, 30 of them in an epic, read 390 rows before the statement read each plan's sprint too.
-- One statement per issue would read only the plans found, but 300 such statements took 650 ms on
-- local miniflare against 11 ms for the lists, so the store binds lists.
-- `sprint_id` is the sprint the plan names, and `sprint_board`, `sprint_state`, `sprint_name`, and
-- `sprint_version` its board, state, name, and version, read in the same statement by the sprint's
-- primary key, so a plan and its sprint are of one moment, as the batch's other statements are: a
-- sprint that closes after the batch never makes a plan the batch read look like a backlog plan.
-- The worker treats a plan whose sprint closed as a backlog plan, as plan-place.sql does.
-- `epic_title` is the title of the plan's epic, read in the same statement, so a plan and the epic
-- it names are of one moment.
-- `list_changes` orders two answers about the issue's list.
SELECT issue_plans.repo_id, issue_plans.number, issue_plans.rank, issue_plans.points,
  issue_plans.sprint_id, issue_plans.epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  sprints.board_id AS sprint_board, sprints.state AS sprint_state, sprints.name AS sprint_name,
  sprints.version AS sprint_version, issue_plans.list_changes, issue_plans.revision
FROM issue_plans
LEFT JOIN sprints ON sprints.org = issue_plans.org AND sprints.id = issue_plans.sprint_id
WHERE issue_plans.org = ?1 AND issue_plans.repo_id = ?2 AND issue_plans.number IN (?3, ?4, ?5);
