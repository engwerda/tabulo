import { Clock, Context, Effect, Schema } from "effect"
import {
  MAX_EPIC_ISSUES,
  MAX_OPEN_EPICS,
  MAX_OPEN_SPRINTS,
  MAX_SPRINT_ISSUES,
  type MovePlace,
} from "../shared/api.ts"
import { compareRanks, type RankedKey, rankBetween, rankSuffix } from "../shared/card-order.ts"
import { type BoardId, BoardIdText } from "./board-store.ts"
import {
  BoardNotFound,
  PlanChanged,
  PlanLimitReached,
  PlanNotFound,
  SprintClosed,
  SprintFull,
  SprintGone,
} from "./errors.ts"

const RepoIdNumber = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("RepoId"))
export type RepoId = typeof RepoIdNumber.Type
export const toRepoId = Schema.decodeUnknownSync(RepoIdNumber)

export const SprintIdNumber = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("SprintId"),
)
export type SprintId = typeof SprintIdNumber.Type

export const EpicIdNumber = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("EpicId"))
export type EpicId = typeof EpicIdNumber.Type

/** The epic a plan names, with its title as the read or write of the plan found it. */
export type PlanEpic = { readonly id: EpicId; readonly title: string }

/** An issue as a plan names it: its repository's Forgejo id, which a rename keeps, and its number. */
export type PlanIssue = { readonly repoId: RepoId; readonly number: number }

/** The map key of a plan in `plansOf`'s answer. */
export const planKey = (issue: PlanIssue) => `${issue.repoId}#${issue.number}`

export type StoredPlan = {
  readonly rank: string
  /** The planned or active sprint the issue is in; null in the backlog, also after its sprint closed. */
  readonly sprint: SprintId | null
  readonly points: number | null
  /** The epic the issue belongs to, with its title of the same moment as the plan. */
  readonly epic: PlanEpic | null
  /**
   * How many times the issue changed lists, which only grows: a list repeats when someone moves
   * the issue away and back, and the count does not.
   */
  readonly listChanges: number
  /** How many times the plan was written, from 1: every statement that writes it adds one. */
  readonly revision: number
}

/**
 * One stay of an issue in a list: a planned or active sprint, or null for the backlog and New, and
 * how many times the issue had changed lists by then. The list repeats when someone moves the issue
 * away and back, and the count does not.
 */
export type InList = { readonly sprint: SprintId | null; readonly listChanges: number }

/** Where an issue without a plan is: in no sprint, after no change of list. */
export const UNPLANNED: InList = { sprint: null, listChanges: 0 }

export type SprintState = "planned" | "active" | "closed"

/** An open sprint as a plan read names it: its board, name, and state. */
export type OpenSprint = Pick<SprintRecord, "id" | "board" | "name"> & {
  readonly state: "planned" | "active"
}

/** A sprint of a board, as stored. */
export type SprintRecord = {
  readonly id: SprintId
  readonly board: BoardId
  readonly name: string
  /** `YYYY-MM-DD`. */
  readonly startsOn: string
  readonly endsOn: string
  readonly state: SprintState
  readonly version: number
}

/** What a member sets of a sprint: its name and its first and last day. */
export type SprintFields = Pick<SprintRecord, "name" | "startsOn" | "endsOn">

/** A sprint at the version its writer read, which a write compares and swaps on (S7). */
export type SprintVersion = Pick<SprintRecord, "id" | "version">

/** An issue of a sprint, as `sprintIssues` answers it. */
export type SprintIssue = PlanIssue & { readonly sprint: SprintId }

/**
 * An issue a deletion or close of its sprint moved to another list, the backlog or the sprint the
 * close rolled over to, with its plan after it.
 */
export type ReturnedIssue = PlanIssue & { readonly plan: StoredPlan }

/** What a closed sprint finished, frozen when it closed: its issues and the sum of their points. */
export type SprintTotals = { readonly issues: number; readonly points: number }

/** A closed sprint with the totals it froze when it closed. */
export type ClosedSprint = SprintRecord & { readonly done: SprintTotals }

/**
 * What a close stored: the sprint, closed with its totals, the issues it rolled over, and the
 * issues it kept, which it then returned to the backlog.
 */
export type StoredClose = {
  readonly sprint: ClosedSprint
  readonly rolledOver: ReadonlyArray<ReturnedIssue>
  readonly kept: ReadonlyArray<ReturnedIssue>
}

export type EpicState = "open" | "closed"

/** An epic of an organization, as stored. */
export type EpicRecord = {
  readonly id: EpicId
  readonly title: string
  readonly state: EpicState
  readonly version: number
}

/** What a member sets of an epic: its title and whether it is open. */
export type EpicFields = Pick<EpicRecord, "title" | "state">

/** An epic at the version its writer read, which a write compares and swaps on (E4). */
export type EpicVersion = Pick<EpicRecord, "id" | "version">

/** An epic as the Epics page reads it: the record, when it closed and changed, and its issue. */
export type ShownEpic = EpicRecord & {
  /** When it closed, in epoch milliseconds; null while it is open. */
  readonly closedAt: number | null
  /** When a member last changed it, in epoch milliseconds. */
  readonly updatedAt: number
  /**
   * The issue that describes it, which only the import sets, with the parts of its own plan the
   * page shows: its estimate and the epic it is in, either null without a plan.
   */
  readonly issue: DescribingIssue | null
}

/** The issue that describes an epic, with its estimate and the epic its own plan names. */
export type DescribingIssue = PlanIssue & {
  readonly points: number | null
  readonly epic: { readonly id: EpicId; readonly title: string } | null
}

/** An issue of a shown epic, with the parts of its plan the Epics page shows. */
export type EpicMember = PlanIssue & {
  readonly epic: EpicId
  readonly rank: string
  readonly points: number | null
}

/** A parsed epic as the import adds it: the issue that describes it, its title, and its state. */
export type ImportedEpic = {
  readonly issue: PlanIssue
  /** A title the API's epic title rule takes, so a rename or close can send it back. */
  readonly title: string
  readonly state: EpicState
  /** When the issue closed, in epoch milliseconds; null for an open epic. */
  readonly closedAt: number | null
}

/**
 * An issue an epic of the import lists, which it names by the issue that describes it, with the
 * rank a plan of the issue gets when it has none yet. The import names each issue once for each
 * epic that lists it, in its order: the issue joins only the first.
 */
export type ImportedIssue = {
  readonly issue: PlanIssue
  readonly epic: PlanIssue
  readonly rank: string
}

/**
 * What an import's batch did: the epics and issues it added, and the issues it left out, each
 * once for every epic that lists it and does not hold it.
 */
export type ImportOutcome = {
  readonly epics: number
  readonly issues: number
  /** Issues another epic holds, which they keep. */
  readonly claimed: number
  /** Issues that hold no epic, since the first epic that lists them holds 200. */
  readonly full: number
}

/** Where a placement puts the issue: a planned or active sprint, or null for the backlog. */
export type Placement = {
  readonly to: SprintId | null
  /**
   * The stays the writer may have the issue in, the compare and swap of P6: it is placed only
   * while it is in one of them.
   */
  readonly from: ReadonlyArray<InList>
  readonly rank: string
}

/** A planned issue and its rank: where a placement starts to look for the next rank. */
export type RankedIssue = { readonly issue: PlanIssue; readonly rank: string }

/**
 * Where `neighbourRank` looks: the next rank at or above one issue's rank, the next at or below,
 * or the organization's last.
 */
export type RankSeek = { readonly above: RankedIssue } | { readonly below: RankedIssue } | "last"

// The single copy of the plan SQL, by the name of its file in docs/planning/sql/statements/.
// test/plan-sql.test.ts holds each one to its file, and test/plan-queries.test.ts to its query plan.
export const PLAN_SQL = {
  "read-plans": `SELECT repo_id, number, rank, points, sprint_id, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision
FROM issue_plans
WHERE org = ?1 AND repo_id = ?2 AND number IN (?3, ?4, ?5);`,
  "read-sprint-states": `SELECT sprints.id, sprints.board_id, sprints.state, sprints.name
FROM (SELECT DISTINCT value FROM json_each(?2)) AS named
CROSS JOIN sprints ON sprints.id = named.value AND sprints.org = ?1;`,
  "read-last-rank": `SELECT rank FROM issue_plans WHERE org = ?1 ORDER BY rank DESC LIMIT 1;`,
  "read-rank-above": `SELECT rank FROM issue_plans
WHERE org = ?1 AND rank >= ?2 AND NOT (repo_id = ?3 AND number = ?4)
  AND NOT (repo_id = ?5 AND number = ?6)
ORDER BY rank LIMIT 1;`,
  "read-rank-below": `SELECT rank FROM issue_plans
WHERE org = ?1 AND rank <= ?2 AND NOT (repo_id = ?3 AND number = ?4)
  AND NOT (repo_id = ?5 AND number = ?6)
ORDER BY rank DESC LIMIT 1;`,
  "plan-place": `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, list_changes,
  updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, ?5, NULL, ?5 IS NOT NULL, ?7, ?8
WHERE (EXISTS (SELECT 1 FROM issue_plans WHERE org = ?1 AND repo_id = ?2 AND number = ?3)
       OR EXISTS (SELECT 1 FROM json_each(?6) AS seen
                  WHERE json_extract(seen.value, '$[0]') = 0
                    AND json_extract(seen.value, '$[1]') IS NULL))
  AND (?5 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints WHERE org = ?1 AND id = ?5 AND state <> 'closed')
    AND (SELECT count(*) FROM issue_plans
         WHERE org = ?1 AND sprint_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) < 200))
ON CONFLICT (org, repo_id, number) DO UPDATE SET rank = excluded.rank,
  sprint_id = excluded.sprint_id,
  list_changes = issue_plans.list_changes + (issue_plans.sprint_id IS NOT excluded.sprint_id),
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
WHERE EXISTS (SELECT 1 FROM json_each(?6) AS seen
              WHERE json_extract(seen.value, '$[0]') = issue_plans.list_changes
                AND (json_extract(seen.value, '$[1]') IS issue_plans.sprint_id
                     OR (json_extract(seen.value, '$[1]') IS NULL
                         AND EXISTS (SELECT 1 FROM sprints
                                     WHERE sprints.org = issue_plans.org
                                       AND sprints.id = issue_plans.sprint_id
                                       AND sprints.state = 'closed'))))
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "plan-place-refusal": `SELECT (SELECT state FROM sprints WHERE org = ?1 AND id = ?5) AS state,
  (SELECT count(*) FROM issue_plans
   WHERE org = ?1 AND sprint_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) AS others;`,
  "plan-create": `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, list_changes,
  updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, ?5, NULL, ?5 IS NOT NULL, ?6, ?7
WHERE ?5 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints WHERE org = ?1 AND id = ?5 AND state <> 'closed')
    AND (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?5) < 200)
ON CONFLICT (org, repo_id, number) DO NOTHING
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "plan-create-refusal": `SELECT plan.rank, plan.sprint_id, plan.points, plan.epic_id,
  (SELECT title FROM epics WHERE epics.org = plan.org AND epics.id = plan.epic_id) AS epic_title,
  plan.list_changes, plan.revision,
  (SELECT state FROM sprints WHERE org = ?1 AND id = ?5) AS state,
  (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?5) AS others
FROM (SELECT 1) LEFT JOIN issue_plans AS plan
  ON plan.org = ?1 AND plan.repo_id = ?2 AND plan.number = ?3;`,
  "plan-points": `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7
WHERE ?5 IS NOT NULL
ON CONFLICT (org, repo_id, number) DO UPDATE SET points = excluded.points,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "plan-points-clear": `UPDATE issue_plans SET points = NULL, revision = revision + 1, updated_at = ?4,
  updated_by = ?5
WHERE org = ?1 AND repo_id = ?2 AND number = ?3
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "read-active-sprint": `SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state = 'active';`,
  "read-open-sprints": `SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state IN ('planned', 'active')
ORDER BY state = 'planned', starts_on, id;`,
  "read-sprint": `SELECT id, board_id, name, starts_on, ends_on, state, version FROM sprints
WHERE org = ?1 AND id = ?2;`,
  "read-sprint-issues": `SELECT sprint_id, repo_id, number FROM issue_plans
WHERE org = ?1 AND sprint_id IN (SELECT value FROM json_each(?2));`,
  "sprint-create": `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
SELECT ?1, ?2, ?3, ?4, ?5, 'planned', 1, ?6, ?7
WHERE (?2 = 'default' OR EXISTS (SELECT 1 FROM boards WHERE org = ?1 AND id = ?2))
  AND (SELECT count(*) FROM sprints
       WHERE org = ?1 AND board_id = ?2 AND state IN ('planned', 'active')) < 20
RETURNING id, board_id, name, starts_on, ends_on, state, version;`,
  "sprint-update": `UPDATE sprints SET name = ?3, starts_on = ?4, ends_on = ?5, version = version + 1,
  updated_at = ?6, updated_by = ?7
WHERE org = ?1 AND id = ?2 AND version = ?8 AND state <> 'closed'
RETURNING id, board_id, name, starts_on, ends_on, state, version;`,
  "sprint-start": `UPDATE sprints SET state = 'active', version = version + 1, updated_at = ?3, updated_by = ?4
WHERE org = ?1 AND id = ?2 AND version = ?5 AND state = 'planned'
  AND NOT EXISTS (SELECT 1 FROM sprints AS active
                  WHERE active.org = sprints.org AND active.board_id = sprints.board_id
                    AND active.state = 'active')
RETURNING id, board_id, name, starts_on, ends_on, state, version;`,
  "sprint-delete-1": `UPDATE issue_plans SET sprint_id = NULL, list_changes = list_changes + 1,
  revision = revision + 1, updated_at = ?3, updated_by = ?4
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND sprint_id = ?2)
  AND EXISTS (SELECT 1 FROM sprints
              WHERE org = ?1 AND id = ?2 AND version = ?5 AND state <> 'closed')
RETURNING repo_id, number, rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "sprint-delete-2": `DELETE FROM sprints WHERE org = ?1 AND id = ?2 AND version = ?5 AND state <> 'closed';`,
  "sprint-close-1": `UPDATE issue_plans SET sprint_id = ?3, list_changes = list_changes + 1,
  revision = revision + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND sprint_id = ?2)
  AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                                FROM json_each(?4))
  AND EXISTS (SELECT 1 FROM sprints
              WHERE org = ?1 AND id = ?2 AND version = ?7 AND state = 'active')
  AND (?3 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints AS target
            WHERE target.org = ?1 AND target.id = ?3 AND target.state = 'planned'
              AND target.board_id = (SELECT board_id FROM sprints WHERE org = ?1 AND id = ?2))
    AND (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?3)
      + (SELECT count(*) FROM issue_plans
         WHERE org = ?1 AND sprint_id = ?2
           AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'),
                                                json_extract(value, '$[1]')
                                         FROM json_each(?4))) <= 200))
RETURNING repo_id, number, rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "sprint-close-2": `UPDATE sprints SET state = 'closed', closed_at = ?5,
  (done_issues, done_points) = (SELECT count(*), coalesce(sum(points), 0) FROM issue_plans
                                WHERE org = ?1 AND sprint_id = ?2),
  version = version + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1 AND id = ?2 AND version = ?7 AND state = 'active'
  AND (?3 IS NULL OR EXISTS (SELECT 1 FROM sprints AS target
                             WHERE target.org = ?1 AND target.id = ?3 AND target.state = 'planned'
                               AND target.board_id = sprints.board_id))
  AND NOT EXISTS (SELECT 1 FROM issue_plans
                  WHERE org = ?1 AND sprint_id = ?2
                    AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'),
                                                         json_extract(value, '$[1]')
                                                  FROM json_each(?4)))
RETURNING id, board_id, name, starts_on, ends_on, state, version, done_issues, done_points;`,
  "sprint-close-3": `UPDATE issue_plans SET sprint_id = NULL, list_changes = list_changes + 1,
  revision = revision + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND sprint_id = ?2)
  AND EXISTS (SELECT 1 FROM sprints
              WHERE org = ?1 AND id = ?2 AND version = ?7 + 1 AND state = 'closed')
RETURNING repo_id, number, rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "sprint-close-refusal": `SELECT (SELECT state FROM sprints WHERE org = ?1 AND id = ?2) AS state,
  (SELECT version FROM sprints WHERE org = ?1 AND id = ?2) AS version,
  ?3 IS NULL OR EXISTS (SELECT 1 FROM sprints AS target
                        WHERE target.org = ?1 AND target.id = ?3 AND target.state = 'planned'
                          AND target.board_id = (SELECT board_id FROM sprints
                                                 WHERE org = ?1 AND id = ?2)) AS rollover_open,
  (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?3)
    + (SELECT count(*) FROM issue_plans
       WHERE org = ?1 AND sprint_id = ?2
         AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'),
                                              json_extract(value, '$[1]')
                                       FROM json_each(?4))) AS rollover_holds;`,
  "read-closed-sprints": `SELECT id, board_id, name, starts_on, ends_on, state, version, closed_at, done_issues, done_points
FROM sprints
WHERE org = ?1 AND board_id = ?2 AND state = 'closed'
ORDER BY starts_on DESC, id DESC
LIMIT ?3;`,
  "board-delete-sprints": `DELETE FROM sprints
WHERE ?2 <> 'default' AND org = ?1 AND board_id = ?2 AND state = 'closed'
  AND NOT EXISTS (SELECT 1 FROM boards WHERE org = ?1 AND id = ?2);`,
  "plan-epic": `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at,
  updated_by)
SELECT ?1, ?2, ?3, ?4, NULL, NULL, ?5, ?6, ?7
WHERE EXISTS (SELECT 1 FROM epics WHERE org = ?1 AND id = ?5 AND state = 'open')
  AND (SELECT count(*) FROM issue_plans
       WHERE org = ?1 AND epic_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) < 200
ON CONFLICT (org, repo_id, number) DO UPDATE SET epic_id = excluded.epic_id,
  revision = issue_plans.revision + 1,
  updated_at = excluded.updated_at, updated_by = excluded.updated_by
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "plan-epic-refusal": `SELECT (SELECT state FROM epics WHERE org = ?1 AND id = ?5) AS state,
  (SELECT count(*) FROM issue_plans
   WHERE org = ?1 AND epic_id = ?5 AND NOT (repo_id = ?2 AND number = ?3)) AS others;`,
  "plan-epic-clear": `UPDATE issue_plans SET epic_id = NULL, revision = revision + 1, updated_at = ?4,
  updated_by = ?5
WHERE org = ?1 AND repo_id = ?2 AND number = ?3
RETURNING rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;`,
  "read-open-epics": `SELECT id, title FROM epics WHERE org = ?1 AND state = 'open';`,
  "read-epics": `SELECT e.id, e.title, e.state, e.closed_at, e.issue_repo_id, e.issue_number, e.version,
  e.updated_at, p.points AS issue_points, p.epic_id AS issue_epic_id,
  pe.title AS issue_epic_title
FROM (SELECT org, id, title, state, closed_at, issue_repo_id, issue_number, version, updated_at
      FROM epics WHERE org = ?1 AND state = 'open'
      UNION ALL
      SELECT org, id, title, state, closed_at, issue_repo_id, issue_number, version, updated_at
      FROM epics WHERE org = ?1 AND state = 'closed' AND closed_at >= ?2) AS e
LEFT JOIN issue_plans AS p
  ON p.org = e.org AND p.repo_id = e.issue_repo_id AND p.number = e.issue_number
LEFT JOIN epics AS pe ON pe.org = p.org AND pe.id = p.epic_id;`,
  "read-epic-issues": `SELECT epic_id, repo_id, number, rank, points FROM issue_plans
WHERE org = ?1
  AND epic_id IN (SELECT id FROM epics WHERE org = ?1 AND state = 'open'
                  UNION ALL
                  SELECT id FROM epics WHERE org = ?1 AND state = 'closed' AND closed_at >= ?2)
ORDER BY epic_id, rank;`,
  "epic-create": `INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version,
  updated_at, updated_by)
SELECT ?1, ?2, 'open', NULL, NULL, NULL, 1, ?3, ?4
WHERE (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100
RETURNING id, title, state, version;`,
  "epic-rename": `UPDATE issue_plans SET revision = revision + 1
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND epic_id = ?2)
  AND EXISTS (SELECT 1 FROM epics
              WHERE org = ?1 AND id = ?2 AND version = ?7 AND title <> ?3
                AND (?4 = 'closed' OR state = 'open'
                     OR (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100));`,
  "epic-update": `UPDATE epics SET title = ?3, state = ?4,
  closed_at = CASE WHEN ?4 = 'closed' THEN coalesce(closed_at, ?5) END,
  version = version + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1 AND id = ?2 AND version = ?7
  AND (?4 = 'closed' OR state = 'open'
       OR (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100)
RETURNING id, title, state, version;`,
  "epic-refusal": `SELECT (SELECT version FROM epics WHERE org = ?1 AND id = ?2) AS version;`,
  "epic-delete-1": `UPDATE issue_plans SET epic_id = NULL, revision = revision + 1, updated_at = ?3,
  updated_by = ?4
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND epic_id = ?2)
  AND EXISTS (SELECT 1 FROM epics WHERE org = ?1 AND id = ?2 AND version = ?5);`,
  "epic-delete-2": `DELETE FROM epics WHERE org = ?1 AND id = ?2 AND version = ?5;`,
  "epic-import-1": `INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version,
  updated_at, updated_by)
SELECT ?1, json_extract(want.value, '$[2]'), json_extract(want.value, '$[3]'),
  json_extract(want.value, '$[4]'), json_extract(want.value, '$[0]'),
  json_extract(want.value, '$[1]'), 1, ?3, ?4
FROM json_each(?2) AS want
WHERE NOT EXISTS (SELECT 1 FROM epics
                  WHERE org = ?1 AND issue_repo_id = json_extract(want.value, '$[0]')
                    AND issue_number = json_extract(want.value, '$[1]'))
  AND (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open')
    + (SELECT count(*) FROM json_each(?5) AS fresh
       WHERE json_extract(fresh.value, '$[2]') = 1
         AND NOT EXISTS (SELECT 1 FROM epics
                         WHERE org = ?1 AND issue_repo_id = json_extract(fresh.value, '$[0]')
                           AND issue_number = json_extract(fresh.value, '$[1]'))) <= 100
RETURNING id;`,
  "epic-import-2": `WITH named AS MATERIALIZED (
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
RETURNING repo_id, number;`,
  "epic-import-3": `SELECT count(*) FILTER (WHERE plan.epic_id <> epics.id) AS claimed,
  count(*) FILTER (WHERE plan.epic_id IS NULL) AS full
FROM json_each(?2) AS part
CROSS JOIN epics ON epics.org = ?1
  AND epics.issue_repo_id = json_extract(part.value, '$[0]')
  AND epics.issue_number = json_extract(part.value, '$[1]')
CROSS JOIN json_each(part.value, '$[2]') AS member
LEFT JOIN issue_plans AS plan ON plan.org = ?1
  AND plan.repo_id = json_extract(member.value, '$[0]')
  AND plan.number = json_extract(member.value, '$[1]');`,
  "epic-import-preview": `SELECT want.key AS at, (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') AS open
FROM json_each(?2) AS want
WHERE NOT EXISTS (SELECT 1 FROM epics
                  WHERE org = ?1 AND issue_repo_id = json_extract(want.value, '$[0]')
                    AND issue_number = json_extract(want.value, '$[1]'));`,
} as const

// D1 binds at most 100 parameters, and read-plans binds the organization and the repository.
const NUMBERS_PER_READ = 98
const FILE_NUMBERS = "?3, ?4, ?5"

/** read-plans.sql with one placeholder per number, where the file shows three. */
const readPlansSql = (count: number) =>
  PLAN_SQL["read-plans"].replace(
    FILE_NUMBERS,
    Array.from({ length: count }, (_, index) => `?${index + 3}`).join(", "),
  )

/** Plans and sprint ids live in the organization's own tables and only PlanStore writes them. */
export class PlanStore extends Context.Service<
  PlanStore,
  {
    /**
     * The plans of the given issues, by `planKey`; issues without a plan are absent. One
     * read-plans statement per repository and per 98 issues, which reads each plan's epic title
     * too, all in one batch, then one row per distinct sprint the plans name. A plan whose sprint
     * closed answers `sprint: null`.
     */
    readonly plansOf: (
      org: string,
      issues: ReadonlyArray<PlanIssue>,
    ) => Effect.Effect<ReadonlyMap<string, StoredPlan>>
    /**
     * `plansOf` with each open sprint the plans name, by id, as the read that decides whether a
     * plan is in one found it, so a plan names a sprint exactly when `sprints` has it.
     */
    readonly plansNaming: (
      org: string,
      issues: ReadonlyArray<PlanIssue>,
    ) => Effect.Effect<{
      readonly plans: ReadonlyMap<string, StoredPlan>
      readonly sprints: ReadonlyMap<SprintId, OpenSprint>
    }>
    /**
     * `plansOf` with the board's active sprint read in the same batch, so the plans and the sprint
     * are of one moment: a plan that names the sprint is in it, and the sprint was active then.
     */
    readonly boardPlans: (
      org: string,
      board: BoardId,
      issues: ReadonlyArray<PlanIssue>,
    ) => Effect.Effect<{
      readonly plans: ReadonlyMap<string, StoredPlan>
      readonly active: SprintRecord | undefined
    }>
    /** The board's active sprint; undefined when it has none. */
    readonly activeSprint: (org: string, board: BoardId) => Effect.Effect<SprintRecord | undefined>
    /**
     * The nearest rank of another plan at or above, or at or below, the seek's issue, skipping
     * `moved`, or the organization's last rank. A rank equal to the seek's is a tie.
     */
    readonly neighbourRank: (
      org: string,
      moved: PlanIssue,
      seek: RankSeek,
    ) => Effect.Effect<string | null>
    /** The board's planned and active sprints, the active one first, then by first day. */
    readonly openSprints: (
      org: string,
      board: BoardId,
    ) => Effect.Effect<ReadonlyArray<SprintRecord>>
    /** One sprint of the organization, in any state; undefined for one it does not have. */
    readonly sprint: (org: string, id: SprintId) => Effect.Effect<SprintRecord | undefined>
    /** The issues of the given sprints, read from the sprints' index. */
    readonly sprintIssues: (
      org: string,
      sprints: ReadonlyArray<SprintId>,
    ) => Effect.Effect<ReadonlyArray<SprintIssue>>
    /**
     * Adds a planned sprint to a board at version 1. BoardNotFound when the board is gone, and
     * PlanLimitReached when it has 20 planned or active sprints (S1, S2).
     */
    readonly createSprint: (
      org: string,
      board: BoardId,
      fields: SprintFields,
      updatedBy: string,
    ) => Effect.Effect<SprintRecord, BoardNotFound | PlanLimitReached>
    /** Renames or redates a planned or active sprint at `current.version` (S6, S7). */
    readonly updateSprint: (
      org: string,
      current: SprintVersion,
      fields: SprintFields,
      updatedBy: string,
    ) => Effect.Effect<SprintRecord, PlanChanged | PlanNotFound>
    /** Starts a planned sprint at `current.version` while its board has no active one (S5). */
    readonly startSprint: (
      org: string,
      current: SprintVersion,
      updatedBy: string,
    ) => Effect.Effect<SprintRecord, PlanChanged | PlanNotFound>
    /**
     * Deletes a planned or active sprint at `current.version` and returns its issues to the
     * backlog with their ranks, in one batch (S8), and answers each issue it returned with its
     * plan after it.
     */
    readonly deleteSprint: (
      org: string,
      current: SprintVersion,
      updatedBy: string,
    ) => Effect.Effect<ReadonlyArray<ReturnedIssue>, PlanChanged | PlanNotFound>
    /**
     * Closes the active sprint at `current.version` in one batch: every issue of it but `finished`
     * rolls over to `rollover`, a planned sprint of the same board, or the backlog for null; the
     * sprint freezes the count and points of the issues left in it (S11); and those return to the
     * backlog (S12). PlanNotFound when the sprint is gone; PlanChanged when it is not active at
     * `current.version` or the rollover is not a planned sprint of its board (S9); SprintFull when
     * the rollover would hold more than 200 issues (P8).
     */
    readonly closeSprint: (
      org: string,
      current: SprintVersion,
      rollover: SprintId | null,
      finished: ReadonlyArray<PlanIssue>,
      updatedBy: string,
    ) => Effect.Effect<StoredClose, PlanChanged | PlanNotFound | SprintFull>
    /**
     * The board's planned and active sprints, as `openSprints` orders them, and its latest `limit`
     * closed sprints with their totals, latest first day first, read in one batch, so a close
     * meanwhile never shows a sprint in both.
     */
    readonly boardSprints: (
      org: string,
      board: BoardId,
      limit: number,
    ) => Effect.Effect<{
      readonly open: ReadonlyArray<SprintRecord>
      readonly closed: ReadonlyArray<ClosedSprint>
    }>
    /**
     * Deletes the closed sprints of `board` once the board is gone (S13); it deletes nothing while
     * the board exists, so it is safe to run again.
     */
    readonly deleteBoardSprints: (org: string, board: BoardId) => Effect.Effect<void>
    /**
     * Stores the issue's rank and sprint while it is in one of the stays `placement.from` names
     * (P6), counting a change of list, and answers its plan. PlanChanged when it is in none;
     * SprintGone or SprintClosed when `placement.to` is gone or closed (P7); SprintFull when it
     * holds 200 other issues (P8).
     */
    readonly place: (
      org: string,
      issue: PlanIssue,
      placement: Placement,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan, PlanChanged | SprintGone | SprintClosed | SprintFull>
    /**
     * Gives an issue Tabulo just created on `board` its first plan, at `rank` in `to`, or the
     * backlog for null, and answers it, `created`, with the state of `to` as the write's batch read
     * it (`joined`), null for the backlog. An issue that has a plan by then keeps it, which it
     * answers, not created. Either answer names the board's active sprint as the batch read it
     * (`active`). SprintGone, SprintClosed, or SprintFull when `to` is gone, closed, or holds 200
     * issues.
     */
    readonly create: (
      org: string,
      board: BoardId,
      issue: PlanIssue,
      placement: { readonly to: SprintId | null; readonly rank: string },
      updatedBy: string,
    ) => Effect.Effect<
      (
        | {
            readonly plan: StoredPlan
            readonly created: true
            readonly joined: "planned" | "active" | null
          }
        | { readonly plan: StoredPlan; readonly created: false }
      ) & { readonly active: SprintRecord | undefined },
      PlanChanged | SprintGone | SprintClosed | SprintFull
    >
    /**
     * Stores the issue's estimate and answers its plan. An issue without a plan gets one, in the
     * backlog at `newRank`.
     */
    readonly setPoints: (
      org: string,
      issue: PlanIssue,
      points: number,
      newRank: string,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan>
    /**
     * Clears the estimate of a plan the issue has and answers the plan, or null for an issue
     * without one, which stays New.
     */
    readonly clearPoints: (
      org: string,
      issue: PlanIssue,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan | null>
    /**
     * The organization's open epics and those closed since `closedSince`, in epoch milliseconds,
     * and each one's issues in rank order: read-epics.sql and read-epic-issues.sql in one batch, so
     * every issue shows under the epic it was in at that moment.
     */
    readonly shownEpics: (
      org: string,
      closedSince: number,
    ) => Effect.Effect<{
      readonly epics: ReadonlyArray<ShownEpic>
      readonly issues: ReadonlyArray<EpicMember>
    }>
    /** The organization's open epics, at most 100 (E2), in no order. */
    readonly openEpics: (
      org: string,
    ) => Effect.Effect<ReadonlyArray<Pick<EpicRecord, "id" | "title">>>
    /** Adds an open epic at version 1. PlanLimitReached when 100 are open (E2). */
    readonly createEpic: (
      org: string,
      title: string,
      updatedBy: string,
    ) => Effect.Effect<EpicRecord, PlanLimitReached>
    /**
     * Renames, closes, or reopens the epic at `current.version` (E4), and adds one to the revision
     * of each of its plans when it renames it (E7). PlanNotFound when the organization has no such
     * epic, PlanChanged when it is at another version, and PlanLimitReached when reopening it would
     * pass 100 open epics (E2).
     */
    readonly updateEpic: (
      org: string,
      current: EpicVersion,
      fields: EpicFields,
      updatedBy: string,
    ) => Effect.Effect<EpicRecord, PlanChanged | PlanNotFound | PlanLimitReached>
    /**
     * Deletes the epic at `current.version` and takes its issues out of it, in one batch (E5).
     * PlanNotFound when the organization has no such epic, PlanChanged when it is at another
     * version.
     */
    readonly deleteEpic: (
      org: string,
      current: EpicVersion,
      updatedBy: string,
    ) => Effect.Effect<void, PlanChanged | PlanNotFound>
    /**
     * Adds the issue to `epic`, which takes it out of any other, and answers its plan; an issue
     * without a plan gets one, in the backlog at `newRank`. PlanNotFound when the organization has
     * no such epic, PlanChanged when it is closed, and PlanLimitReached when it holds 200 other
     * issues (P9, P10).
     */
    readonly setEpic: (
      org: string,
      issue: PlanIssue,
      epic: EpicId,
      newRank: string,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan, PlanChanged | PlanNotFound | PlanLimitReached>
    /**
     * Takes a plan the issue has out of its epic and answers the plan, or null for an issue
     * without one, which stays New (P11).
     */
    readonly clearEpic: (
      org: string,
      issue: PlanIssue,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan | null>
    /**
     * The parsed epics that no epic describes, which an import adds now, in their order
     * (epic-import-preview.sql). PlanLimitReached when their open ones would pass 100 (E2).
     */
    readonly newEpics: <E extends ImportedEpic>(
      org: string,
      epics: ReadonlyArray<E>,
    ) => Effect.Effect<ReadonlyArray<E>, PlanLimitReached>
    /**
     * One batch: epic-import-1.sql adds the parsed epics that no epic describes, all or none (E2,
     * E6); epic-import-2.sql adds each issue, in order, to the first epic that lists it, unless it
     * has an epic or that epic holds 200 (E6, P10); epic-import-3.sql counts, for each epic, the
     * issues it lists that another epic holds and those that hold none; epic-import-preview.sql
     * tells a refusal. Statements 1 to 3 run once per
     * part of their list, so no value they bind comes near D1's 2,000,000 bytes. PlanLimitReached
     * when the open epics would pass 100, and then the batch wrote nothing.
     */
    readonly importEpics: (
      org: string,
      epics: ReadonlyArray<ImportedEpic>,
      issues: ReadonlyArray<ImportedIssue>,
      updatedBy: string,
    ) => Effect.Effect<ImportOutcome, PlanLimitReached>
  }
>()("tabulo/PlanStore") {}

const SprintRef = Schema.NullOr(SprintIdNumber)
const Points = Schema.NullOr(Schema.Int)

/** A plan's epic as a statement reads it: its id and its title, or neither. */
const EpicColumns = Schema.Union([
  Schema.Struct({ epic_id: Schema.Null, epic_title: Schema.Null }),
  Schema.Struct({ epic_id: EpicIdNumber, epic_title: Schema.String }),
])

/** The epic a row of a plan names. */
const toPlanEpic = (row: unknown): PlanEpic | null => {
  const columns = Schema.decodeUnknownSync(EpicColumns)(row)
  return columns.epic_id === null ? null : { id: columns.epic_id, title: columns.epic_title }
}

const PlanRow = Schema.Struct({
  repo_id: RepoIdNumber,
  number: Schema.Int,
  rank: Schema.String,
  points: Points,
  sprint_id: SprintRef,
  list_changes: Schema.Int,
  revision: Schema.Int,
})

const SprintStateRow = Schema.Struct({
  id: SprintIdNumber,
  board_id: BoardIdText,
  state: Schema.Literals(["planned", "active", "closed"]),
  name: Schema.String,
})

const RankRow = Schema.Struct({ rank: Schema.String })

/** Why a placement found no row, as plan-place-refusal reads it in the same batch. */
const RefusalRow = Schema.Struct({
  state: Schema.NullOr(Schema.Literals(["planned", "active", "closed"])),
  others: Schema.Int,
})

/** Why a new issue's plan was not created, as plan-create-refusal reads it in the same batch. */
const CreateRefusalRow = Schema.Struct({
  rank: Schema.NullOr(Schema.String),
  sprint_id: SprintRef,
  points: Points,
  list_changes: Schema.NullOr(Schema.Int),
  revision: Schema.NullOr(Schema.Int),
  state: Schema.NullOr(Schema.Literals(["planned", "active", "closed"])),
  others: Schema.Int,
})

const SprintRow = Schema.Struct({
  id: SprintIdNumber,
  board_id: BoardIdText,
  name: Schema.String,
  starts_on: Schema.String,
  ends_on: Schema.String,
  state: Schema.Literals(["planned", "active", "closed"]),
  version: Schema.Int,
})

const toSprintRecord = (row: unknown): SprintRecord => {
  const { id, board_id, name, starts_on, ends_on, state, version } =
    Schema.decodeUnknownSync(SprintRow)(row)
  return { id, board: board_id, name, startsOn: starts_on, endsOn: ends_on, state, version }
}

const SprintIssueRow = Schema.Struct({
  sprint_id: SprintIdNumber,
  repo_id: RepoIdNumber,
  number: Schema.Int,
})

const ReturnedRow = Schema.Struct({ repo_id: RepoIdNumber, number: Schema.Int })

const TotalsRow = Schema.Struct({ done_issues: Schema.Int, done_points: Schema.Int })

const toClosedSprint = (row: unknown): ClosedSprint => {
  const { done_issues, done_points } = Schema.decodeUnknownSync(TotalsRow)(row)
  return { ...toSprintRecord(row), done: { issues: done_issues, points: done_points } }
}

/** Why a close found no row, as sprint-close-refusal reads it in the same batch. */
const CloseRefusalRow = Schema.Struct({
  state: Schema.NullOr(Schema.Literals(["planned", "active", "closed"])),
  version: Schema.NullOr(Schema.Int),
  rollover_open: Schema.Int,
  rollover_holds: Schema.Int,
})

const OPEN_SPRINTS_FULL = `A board can have at most ${MAX_OPEN_SPRINTS} planned or active sprints`
const SPRINT_FULL = `A sprint holds at most ${MAX_SPRINT_ISSUES} issues`

const PlacedRow = Schema.Struct({
  rank: Schema.String,
  sprint_id: SprintRef,
  points: Points,
  list_changes: Schema.Int,
  revision: Schema.Int,
})

/** The plan a write's RETURNING row names, or a read's row. */
const toStoredPlan = (row: unknown): StoredPlan => {
  const placed = Schema.decodeUnknownSync(PlacedRow)(row)
  return {
    rank: placed.rank,
    sprint: placed.sprint_id,
    points: placed.points,
    epic: toPlanEpic(row),
    listChanges: placed.list_changes,
    revision: placed.revision,
  }
}

const EpicRow = Schema.Struct({
  id: EpicIdNumber,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  version: Schema.Int,
})

const toEpicRecord = (row: unknown): EpicRecord => Schema.decodeUnknownSync(EpicRow)(row)

const OpenEpicRow = Schema.Struct({ id: EpicIdNumber, title: Schema.String })

const ShownEpicRow = Schema.Struct({
  ...EpicRow.fields,
  closed_at: Schema.NullOr(Schema.Int),
  issue_repo_id: Schema.NullOr(RepoIdNumber),
  issue_number: Schema.NullOr(Schema.Int),
  updated_at: Schema.Int,
  issue_points: Points,
  issue_epic_id: Schema.NullOr(EpicIdNumber),
  issue_epic_title: Schema.NullOr(Schema.String),
})

const toShownEpic = (row: unknown): ShownEpic => {
  const epic = Schema.decodeUnknownSync(ShownEpicRow)(row)
  return {
    id: epic.id,
    title: epic.title,
    state: epic.state,
    version: epic.version,
    closedAt: epic.closed_at,
    updatedAt: epic.updated_at,
    // The table's CHECK sets both parts of the link or neither, and a plan's epic is one of the
    // organization's, whose title the join finds.
    issue:
      epic.issue_repo_id === null || epic.issue_number === null
        ? null
        : {
            repoId: epic.issue_repo_id,
            number: epic.issue_number,
            points: epic.issue_points,
            epic:
              epic.issue_epic_id === null || epic.issue_epic_title === null
                ? null
                : { id: epic.issue_epic_id, title: epic.issue_epic_title },
          },
  }
}

const EpicMemberRow = Schema.Struct({
  epic_id: EpicIdNumber,
  repo_id: RepoIdNumber,
  number: Schema.Int,
  rank: Schema.String,
  points: Points,
})

const toEpicMember = (row: unknown): EpicMember => {
  const member = Schema.decodeUnknownSync(EpicMemberRow)(row)
  return {
    epic: member.epic_id,
    repoId: member.repo_id,
    number: member.number,
    rank: member.rank,
    points: member.points,
  }
}

/** Why an epic write changed nothing, as epic-refusal reads it in the same batch. */
const EpicRefusalRow = Schema.Struct({ version: Schema.NullOr(Schema.Int) })

/** Why an issue did not join an epic, as plan-epic-refusal reads it in the same batch. */
const EpicJoinRefusalRow = Schema.Struct({
  state: Schema.NullOr(Schema.Literals(["open", "closed"])),
  others: Schema.Int,
})

const OPEN_EPICS_FULL = `An organization can have at most ${MAX_OPEN_EPICS} open epics`
const EPIC_FULL = `An epic holds at most ${MAX_EPIC_ISSUES} issues`

const NewEpicRow = Schema.Struct({ at: Schema.Int, open: Schema.Int })
const SkippedRow = Schema.Struct({ claimed: Schema.Int, full: Schema.Int })

/** The most bytes of one part of an import's list: a quarter of the most D1 binds in one value. */
const PART_BYTES = 500_000
const utf8 = new TextEncoder()

/** `values`, each a JSON value, as JSON arrays of at most PART_BYTES bytes each, in order. */
const inParts = (values: ReadonlyArray<string>) => {
  const parts: Array<string> = []
  let part: Array<string> = []
  let bytes = 2
  for (const value of values) {
    const size = utf8.encode(value).byteLength + 1
    if (part.length > 0 && bytes + size > PART_BYTES) {
      parts.push(`[${part.join(",")}]`)
      part = []
      bytes = 2
    }
    part.push(value)
    bytes += size
  }
  return part.length === 0 ? parts : [...parts, `[${part.join(",")}]`]
}

/** Every parsed epic as the import's statements name it: its issue, and 1 when it is open. */
const everyEpic = (epics: ReadonlyArray<ImportedEpic>) =>
  JSON.stringify(
    epics.map(({ issue, state }) => [issue.repoId, issue.number, state === "open" ? 1 : 0]),
  )

/** The import's issues, each run of one epic's as one value: its epic, then each as `entry`. */
const byEpic = (
  issues: ReadonlyArray<ImportedIssue>,
  entry: (issue: ImportedIssue) => ReadonlyArray<unknown>,
) => {
  const runs: Array<{ readonly epic: PlanIssue; readonly issues: Array<unknown> }> = []
  for (const imported of issues) {
    const run = runs.at(-1)
    if (run !== undefined && planKey(run.epic) === planKey(imported.epic)) {
      run.issues.push(entry(imported))
    } else runs.push({ epic: imported.epic, issues: [entry(imported)] })
  }
  return runs.map(({ epic, issues }) => JSON.stringify([epic.repoId, epic.number, issues]))
}

/** The first of each issue's entries: the epic it joins. */
const joining = (issues: ReadonlyArray<ImportedIssue>) => {
  const seen = new Set<string>()
  return issues.filter(({ issue }) => {
    const first = !seen.has(planKey(issue))
    seen.add(planKey(issue))
    return first
  })
}

/** An issue a write of its sprint moved, as its RETURNING row names it with its plan. */
const toReturnedIssue = (row: unknown): ReturnedIssue => {
  const issue = Schema.decodeUnknownSync(ReturnedRow)(row)
  return { repoId: issue.repo_id, number: issue.number, plan: toStoredPlan(row) }
}

// Only this module writes the tables, so a row that does not decode is a defect.
const decode = <S extends Schema.Decoder<unknown>>(schema: S, rows: ReadonlyArray<unknown>) =>
  rows.map((row) => Schema.decodeUnknownSync(schema)(row))

// D1 failures are infrastructure faults, not domain outcomes, so they surface as defects.
const query = <A>(run: () => Promise<A>) => Effect.promise(run)

export const makePlanStore = (db: D1Database): PlanStore["Service"] => {
  /** The sprints among `ids` that are still planned or active, by id. */
  const openSprintsAmong = (org: string, ids: ReadonlyArray<SprintId>) =>
    ids.length === 0
      ? Effect.succeed(new Map<SprintId, OpenSprint>())
      : query(() =>
          db.prepare(PLAN_SQL["read-sprint-states"]).bind(org, JSON.stringify(ids)).all(),
        ).pipe(
          Effect.map(
            ({ results }) =>
              new Map(
                decode(SprintStateRow, results).flatMap(({ id, board_id, state, name }) =>
                  state === "closed" ? [] : [[id, { id, board: board_id, name, state }] as const],
                ),
              ),
          ),
        )

  const sprintById = (org: string, id: SprintId) =>
    query(() => db.prepare(PLAN_SQL["read-sprint"]).bind(org, id).first()).pipe(
      Effect.map((row) => (row === null ? undefined : toSprintRecord(row))),
    )

  /**
   * The plans of `issues`, by `planKey`: one read-plans statement per repository and per 98 issues,
   * all in one batch with `active`, a read-active-sprint statement, when given, then one row per
   * distinct sprint the plans name besides the active one, which the batch read active. A plan whose
   * sprint closed answers `sprint: null`; the others' sprints are `sprints`.
   */
  const plansRead = (org: string, issues: ReadonlyArray<PlanIssue>, active?: D1PreparedStatement) =>
    Effect.gen(function* () {
      const byRepo = new Map<RepoId, Set<number>>()
      for (const { repoId, number } of issues) {
        byRepo.set(repoId, (byRepo.get(repoId) ?? new Set()).add(number))
      }
      const statements = [...byRepo].flatMap(([repoId, repoNumbers]) => {
        const numbers = [...repoNumbers]
        return Array.from({ length: Math.ceil(numbers.length / NUMBERS_PER_READ) }, (_, chunk) => {
          const part = numbers.slice(chunk * NUMBERS_PER_READ, (chunk + 1) * NUMBERS_PER_READ)
          return db.prepare(readPlansSql(part.length)).bind(org, repoId, ...part)
        })
      })
      const batch = active === undefined ? statements : [...statements, active]
      const results = batch.length === 0 ? [] : yield* query(() => db.batch(batch))
      const activeRow = active === undefined ? undefined : results.at(-1)?.results[0]
      const sprint = activeRow === undefined ? undefined : toSprintRecord(activeRow)
      const rows = results.slice(0, statements.length).flatMap((result) =>
        result.results.map((row) => ({
          ...Schema.decodeUnknownSync(PlanRow)(row),
          epic: toPlanEpic(row),
        })),
      )
      const named = [...new Set(rows.flatMap((row) => row.sprint_id ?? []))]
      const open = yield* openSprintsAmong(
        org,
        named.filter((id) => id !== sprint?.id),
      )
      const plans = new Map(
        rows.map((row) => [
          planKey({ repoId: row.repo_id, number: row.number }),
          {
            rank: row.rank,
            sprint:
              row.sprint_id !== null && (open.has(row.sprint_id) || row.sprint_id === sprint?.id)
                ? row.sprint_id
                : null,
            points: row.points,
            epic: row.epic,
            listChanges: row.list_changes,
            revision: row.revision,
          } satisfies StoredPlan,
        ]),
      )
      return {
        plans: plans as ReadonlyMap<string, StoredPlan>,
        active: sprint,
        sprints: open as ReadonlyMap<SprintId, OpenSprint>,
      }
    })

  const sprintIssuesOf = (org: string, sprints: ReadonlyArray<SprintId>) =>
    sprints.length === 0
      ? Effect.succeed([])
      : query(() =>
          db.prepare(PLAN_SQL["read-sprint-issues"]).bind(org, JSON.stringify(sprints)).all(),
        ).pipe(
          Effect.map(({ results }) =>
            decode(SprintIssueRow, results).map(
              (row): SprintIssue => ({
                sprint: row.sprint_id,
                repoId: row.repo_id,
                number: row.number,
              }),
            ),
          ),
        )

  /** Why a sprint write at `version` found no row: the sprint is gone, or it changed since. */
  const sprintRefusal = (org: string, id: SprintId) =>
    Effect.flatMap(
      sprintById(org, id),
      (sprint): Effect.Effect<never, PlanChanged | PlanNotFound> =>
        Effect.fail(
          sprint === undefined ? new PlanNotFound({ what: "sprint" }) : new PlanChanged(),
        ),
    )

  /** A sprint write's RETURNING row, or why it found none. */
  const sprintWritten = (org: string, id: SprintId, row: unknown) =>
    row === null ? sprintRefusal(org, id) : Effect.succeed(toSprintRecord(row))

  return {
    openSprints: (org, board) =>
      query(() => db.prepare(PLAN_SQL["read-open-sprints"]).bind(org, board).all()).pipe(
        Effect.map(({ results }) => results.map(toSprintRecord)),
      ),

    sprint: sprintById,

    sprintIssues: sprintIssuesOf,

    createSprint: (org, board, fields, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db
            .prepare(PLAN_SQL["sprint-create"])
            .bind(org, board, fields.name, fields.startsOn, fields.endsOn, now, updatedBy)
            .first(),
        )
        if (row !== null) return toSprintRecord(row)
        const open = yield* query(() =>
          db.prepare(PLAN_SQL["read-open-sprints"]).bind(org, board).all(),
        )
        return yield* open.results.length >= MAX_OPEN_SPRINTS
          ? new PlanLimitReached({ message: OPEN_SPRINTS_FULL })
          : new BoardNotFound()
      }),

    updateSprint: (org, current, fields, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db
            .prepare(PLAN_SQL["sprint-update"])
            .bind(
              org,
              current.id,
              fields.name,
              fields.startsOn,
              fields.endsOn,
              now,
              updatedBy,
              current.version,
            )
            .first(),
        )
        return yield* sprintWritten(org, current.id, row)
      }),

    startSprint: (org, current, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db
            .prepare(PLAN_SQL["sprint-start"])
            .bind(org, current.id, now, updatedBy, current.version)
            .first(),
        )
        return yield* sprintWritten(org, current.id, row)
      }),

    deleteSprint: (org, current, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const values = [org, current.id, now, updatedBy, current.version]
        const [returned, deleted] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["sprint-delete-1"]).bind(...values),
            db.prepare(PLAN_SQL["sprint-delete-2"]).bind(...values),
          ]),
        )
        if (deleted?.meta.changes === 0) return yield* sprintRefusal(org, current.id)
        return (returned?.results ?? []).map(toReturnedIssue)
      }),

    closeSprint: (org, current, rollover, finished, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const closed = JSON.stringify(finished.map(({ repoId, number }) => [repoId, number]))
        const values = [org, current.id, rollover, closed, now, updatedBy, current.version]
        // The read after the three statements sees the tables as they did when they changed
        // nothing, and tells a stale close from an invalid or full rollover.
        const [rolled, sprint, kept, refusal] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["sprint-close-1"]).bind(...values),
            db.prepare(PLAN_SQL["sprint-close-2"]).bind(...values),
            db.prepare(PLAN_SQL["sprint-close-3"]).bind(...values),
            db.prepare(PLAN_SQL["sprint-close-refusal"]).bind(...values.slice(0, 4)),
          ]),
        )
        const [row] = sprint?.results ?? []
        if (row !== undefined) {
          return {
            sprint: toClosedSprint(row),
            rolledOver: (rolled?.results ?? []).map(toReturnedIssue),
            kept: (kept?.results ?? []).map(toReturnedIssue),
          }
        }
        const why = Schema.decodeUnknownSync(CloseRefusalRow)(refusal?.results[0])
        if (why.state === null) return yield* new PlanNotFound({ what: "sprint" })
        if (why.state !== "active" || why.version !== current.version || why.rollover_open === 0) {
          return yield* new PlanChanged()
        }
        return yield* why.rollover_holds > MAX_SPRINT_ISSUES
          ? new SprintFull({
              message: `${SPRINT_FULL}, and the sprint the issues roll over to would hold ${why.rollover_holds}`,
            })
          : new PlanChanged()
      }),

    boardSprints: (org, board, limit) =>
      query(() =>
        db.batch([
          db.prepare(PLAN_SQL["read-open-sprints"]).bind(org, board),
          db.prepare(PLAN_SQL["read-closed-sprints"]).bind(org, board, limit),
        ]),
      ).pipe(
        Effect.map(([open, closed]) => ({
          open: (open?.results ?? []).map(toSprintRecord),
          closed: (closed?.results ?? []).map(toClosedSprint),
        })),
      ),

    deleteBoardSprints: (org, board) =>
      query(() => db.prepare(PLAN_SQL["board-delete-sprints"]).bind(org, board).run()).pipe(
        Effect.asVoid,
      ),

    plansOf: (org, issues) => Effect.map(plansRead(org, issues), ({ plans }) => plans),

    plansNaming: (org, issues) =>
      Effect.map(plansRead(org, issues), ({ plans, sprints }) => ({ plans, sprints })),

    boardPlans: (org, board, issues) =>
      plansRead(org, issues, db.prepare(PLAN_SQL["read-active-sprint"]).bind(org, board)),

    activeSprint: (org, board) =>
      query(() => db.prepare(PLAN_SQL["read-active-sprint"]).bind(org, board).first()).pipe(
        Effect.map((row) => (row === null ? undefined : toSprintRecord(row))),
      ),

    neighbourRank: (org, moved, seek) => {
      const around = (sql: string, { issue, rank }: RankedIssue) =>
        db.prepare(sql).bind(org, rank, moved.repoId, moved.number, issue.repoId, issue.number)
      const statement =
        seek === "last"
          ? db.prepare(PLAN_SQL["read-last-rank"]).bind(org)
          : "above" in seek
            ? around(PLAN_SQL["read-rank-above"], seek.above)
            : around(PLAN_SQL["read-rank-below"], seek.below)
      return query(() => statement.first()).pipe(
        Effect.map((row) => (row === null ? null : Schema.decodeUnknownSync(RankRow)(row).rank)),
      )
    },

    place: (org, issue, placement, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const values = [
          org,
          issue.repoId,
          issue.number,
          placement.rank,
          placement.to,
          JSON.stringify(placement.from.map((seen) => [seen.listChanges, seen.sprint])),
          now,
          updatedBy,
        ]
        // The statement refuses a stale `from`, a gone or closed `to`, and a full `to`. The read in
        // the same batch sees the plan as the write did, and tells them apart, so that only a stale
        // `from` says someone else moved the issue.
        const [written, refusal] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["plan-place"]).bind(...values),
            db.prepare(PLAN_SQL["plan-place-refusal"]).bind(...values.slice(0, 5)),
          ]),
        )
        const [row] = written?.results ?? []
        if (row !== undefined) return toStoredPlan(row)
        if (placement.to === null) return yield* new PlanChanged()
        const why = Schema.decodeUnknownSync(RefusalRow)(refusal?.results[0])
        if (why.state === null) return yield* new SprintGone()
        if (why.state === "closed") return yield* new SprintClosed()
        return yield* why.others >= MAX_SPRINT_ISSUES
          ? new SprintFull({ message: SPRINT_FULL })
          : new PlanChanged()
      }),

    create: (org, board, issue, { to, rank }, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const values = [org, issue.repoId, issue.number, rank, to, now, updatedBy]
        // The statement only inserts. The read in the same batch sees the plan as the write did,
        // so a plan someone saved meanwhile is the one answered, and tells a refused `to` apart.
        const [written, refusal, activeRead] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["plan-create"]).bind(...values),
            db.prepare(PLAN_SQL["plan-create-refusal"]).bind(...values.slice(0, 5)),
            db.prepare(PLAN_SQL["read-active-sprint"]).bind(org, board),
          ]),
        )
        const [row] = written?.results ?? []
        const why = Schema.decodeUnknownSync(CreateRefusalRow)(refusal?.results[0])
        const [activeRow] = activeRead?.results ?? []
        const active = activeRow === undefined ? undefined : toSprintRecord(activeRow)
        if (row !== undefined) {
          // The batch read `to` after the write took the issue into it, null for the backlog.
          const joined = why.state === "planned" || why.state === "active" ? why.state : null
          return { plan: toStoredPlan(row), created: true, joined, active } as const
        }
        if (why.rank !== null && why.list_changes !== null && why.revision !== null) {
          const { rank, sprint_id, points, list_changes, revision } = why
          const epic = toPlanEpic(refusal?.results[0])
          return {
            plan: { rank, sprint: sprint_id, points, epic, listChanges: list_changes, revision },
            created: false,
            active,
          } as const
        }
        if (to === null) return yield* new PlanChanged()
        if (why.state === null) return yield* new SprintGone()
        if (why.state === "closed") return yield* new SprintClosed()
        return yield* why.others >= MAX_SPRINT_ISSUES
          ? new SprintFull({ message: SPRINT_FULL })
          : new PlanChanged()
      }),

    setPoints: (org, issue, points, newRank, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db
            .prepare(PLAN_SQL["plan-points"])
            .bind(org, issue.repoId, issue.number, newRank, points, now, updatedBy)
            .first(),
        )
        return toStoredPlan(row)
      }),

    clearPoints: (org, issue, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db
            .prepare(PLAN_SQL["plan-points-clear"])
            .bind(org, issue.repoId, issue.number, now, updatedBy)
            .first(),
        )
        return row === null ? null : toStoredPlan(row)
      }),

    shownEpics: (org, closedSince) =>
      query(() =>
        db.batch([
          db.prepare(PLAN_SQL["read-epics"]).bind(org, closedSince),
          db.prepare(PLAN_SQL["read-epic-issues"]).bind(org, closedSince),
        ]),
      ).pipe(
        Effect.map(([epics, issues]) => ({
          epics: (epics?.results ?? []).map(toShownEpic),
          issues: (issues?.results ?? []).map(toEpicMember),
        })),
      ),

    openEpics: (org) =>
      query(() => db.prepare(PLAN_SQL["read-open-epics"]).bind(org).all()).pipe(
        Effect.map(({ results }) => decode(OpenEpicRow, results)),
      ),

    createEpic: (org, title, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db.prepare(PLAN_SQL["epic-create"]).bind(org, title, now, updatedBy).first(),
        )
        // The statement refuses only a 101st open epic.
        return row === null
          ? yield* new PlanLimitReached({ message: OPEN_EPICS_FULL })
          : toEpicRecord(row)
      }),

    updateEpic: (org, current, fields, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const values = [
          org,
          current.id,
          fields.title,
          fields.state,
          now,
          updatedBy,
          current.version,
        ]
        // A rename writes the epic's plans first, under the update's guards. The read after the
        // write sees the epic as the write found it when it changed nothing.
        const [, written, refusal] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["epic-rename"]).bind(...values),
            db.prepare(PLAN_SQL["epic-update"]).bind(...values),
            db.prepare(PLAN_SQL["epic-refusal"]).bind(org, current.id),
          ]),
        )
        const [row] = written?.results ?? []
        if (row !== undefined) return toEpicRecord(row)
        const why = Schema.decodeUnknownSync(EpicRefusalRow)(refusal?.results[0])
        if (why.version === null) return yield* new PlanNotFound({ what: "epic" })
        // At the version the member read, only a reopening past the limit changes nothing.
        return yield* why.version === current.version
          ? new PlanLimitReached({ message: OPEN_EPICS_FULL })
          : new PlanChanged()
      }),

    deleteEpic: (org, current, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const values = [org, current.id, now, updatedBy, current.version]
        const [, deleted, refusal] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["epic-delete-1"]).bind(...values),
            db.prepare(PLAN_SQL["epic-delete-2"]).bind(...values),
            db.prepare(PLAN_SQL["epic-refusal"]).bind(org, current.id),
          ]),
        )
        if ((deleted?.meta.changes ?? 0) > 0) return
        const why = Schema.decodeUnknownSync(EpicRefusalRow)(refusal?.results[0])
        return yield* why.version === null ? new PlanNotFound({ what: "epic" }) : new PlanChanged()
      }),

    setEpic: (org, issue, epic, newRank, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const values = [org, issue.repoId, issue.number, newRank, epic, now, updatedBy]
        // The read in the same batch sees the epic as the write did, and tells a gone, closed, or
        // full epic apart.
        const [written, refusal] = yield* query(() =>
          db.batch([
            db.prepare(PLAN_SQL["plan-epic"]).bind(...values),
            db.prepare(PLAN_SQL["plan-epic-refusal"]).bind(...values.slice(0, 5)),
          ]),
        )
        const [row] = written?.results ?? []
        if (row !== undefined) return toStoredPlan(row)
        const why = Schema.decodeUnknownSync(EpicJoinRefusalRow)(refusal?.results[0])
        if (why.state === null) return yield* new PlanNotFound({ what: "epic" })
        if (why.state === "closed") return yield* new PlanChanged()
        return yield* why.others >= MAX_EPIC_ISSUES
          ? new PlanLimitReached({ message: EPIC_FULL })
          : new PlanChanged()
      }),

    clearEpic: (org, issue, updatedBy) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const row = yield* query(() =>
          db
            .prepare(PLAN_SQL["plan-epic-clear"])
            .bind(org, issue.repoId, issue.number, now, updatedBy)
            .first(),
        )
        return row === null ? null : toStoredPlan(row)
      }),

    newEpics: (org, epics) =>
      Effect.gen(function* () {
        if (epics.length === 0) return []
        const { results } = yield* query(() =>
          db.prepare(PLAN_SQL["epic-import-preview"]).bind(org, everyEpic(epics)).all(),
        )
        const rows = decode(NewEpicRow, results)
        const fresh = rows.flatMap(({ at }) => epics[at] ?? [])
        const open = (rows[0]?.open ?? 0) + fresh.filter(({ state }) => state === "open").length
        return open > MAX_OPEN_EPICS
          ? yield* new PlanLimitReached({ message: OPEN_EPICS_FULL })
          : fresh
      }),

    importEpics: (org, epics, issues, updatedBy) =>
      Effect.gen(function* () {
        if (epics.length === 0) return { epics: 0, issues: 0, claimed: 0, full: 0 }
        const now = yield* Clock.currentTimeMillis
        const every = everyEpic(epics)
        const epicParts = inParts(
          epics.map(({ issue, title, state, closedAt }) =>
            JSON.stringify([issue.repoId, issue.number, title, state, closedAt]),
          ),
        )
        const issueParts = inParts(
          byEpic(joining(issues), ({ issue, rank }) => [issue.repoId, issue.number, rank]),
        )
        const listedParts = inParts(byEpic(issues, ({ issue }) => [issue.repoId, issue.number]))
        const results = yield* query(() =>
          db.batch([
            ...epicParts.map((part) =>
              db.prepare(PLAN_SQL["epic-import-1"]).bind(org, part, now, updatedBy, every),
            ),
            ...issueParts.map((part) =>
              db.prepare(PLAN_SQL["epic-import-2"]).bind(org, every, now, updatedBy, part),
            ),
            ...listedParts.map((part) => db.prepare(PLAN_SQL["epic-import-3"]).bind(org, part)),
            db.prepare(PLAN_SQL["epic-import-preview"]).bind(org, every),
          ]),
        )
        const rowsOf = (from: number, count: number) =>
          results.slice(from, from + count).flatMap(({ results }) => results)
        const added = rowsOf(0, epicParts.length)
        const joined = rowsOf(epicParts.length, issueParts.length)
        const counted = epicParts.length + issueParts.length
        const skipped = decode(SkippedRow, rowsOf(counted, listedParts.length))
        // Statement 1 adds every parsed epic or none, so one still missing tells its refusal.
        if (rowsOf(counted + listedParts.length, 1).length > 0) {
          return yield* new PlanLimitReached({ message: OPEN_EPICS_FULL })
        }
        return {
          epics: added.length,
          issues: joined.length,
          claimed: skipped.reduce((total, { claimed }) => total + claimed, 0),
          full: skipped.reduce((total, { full }) => total + full, 0),
        }
      }),
  }
}

/** A neighbour of a drop with a plan: its card key, its issue, and its rank. */
export type RankedNeighbour = RankedIssue & RankedKey

/**
 * The neighbours `place` names for `placementRank`: at an end, `end`, the planned issue the server
 * found there, on its side; between two issues, the ones the drop names, each as `ranked` finds
 * it, which is undefined for one that is no longer where the drop saw it. A rank names none.
 */
export const placeBounds = <N>(
  place: MovePlace,
  end: RankedNeighbour | null,
  around: { readonly after: N | null; readonly before: N | null },
  ranked: (neighbour: N) => RankedNeighbour | undefined,
) => {
  if (place._tag === "End") {
    return place.end === "top" ? { lower: null, upper: end } : { lower: end, upper: null }
  }
  const bound = (neighbour: N | null) => (neighbour === null ? null : ranked(neighbour))
  return { lower: bound(around.after), upper: bound(around.before) }
}

/**
 * The rank the Order rule gives `moved` when it is dropped between `lower` and `upper`, the
 * planned issues shown directly above and below the drop: directly after `lower` and before the
 * next rank at or above it, or with nothing above, directly before `upper` and after the next
 * rank at or below it, so issues the user cannot see keep their places. With neither, a rank
 * between the other plans around `at`, which puts the issue back where a rank it had sorts, or
 * without `at`, `current`, or a rank after every other when the issue has no plan. Undefined
 * when `upper` does not sort after `lower`, or when a neighbour, or `at`, shares its rank with
 * another plan, which leaves no rank between them.
 */
export const placementRank = (
  org: string,
  moved: PlanIssue,
  drop: {
    readonly lower: RankedNeighbour | null
    readonly upper: RankedNeighbour | null
    readonly at?: string | null
    readonly current: string | null
  },
) =>
  Effect.gen(function* () {
    const { lower, upper, at = null, current } = drop
    if (lower !== null && upper !== null && compareRanks(lower, upper) >= 0) return undefined
    const store = yield* PlanStore
    const seek = (where: RankSeek) => store.neighbourRank(org, moved, where)
    const suffix = rankSuffix(moved)
    if (lower !== null) return rankBetween(lower.rank, yield* seek({ above: lower }), suffix)
    if (upper !== null) return rankBetween(yield* seek({ below: upper }), upper.rank, suffix)
    if (at !== null) {
      const place = { issue: moved, rank: at }
      return rankBetween(yield* seek({ below: place }), yield* seek({ above: place }), suffix)
    }
    return current ?? rankBetween(yield* seek("last"), null, suffix)
  })
