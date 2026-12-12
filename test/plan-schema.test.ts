import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"

// The constraints of migrations/0005_plans.sql and 0006_list_changes.sql on D1 itself.
// docs/planning/sql/checks.sql proves them in sqlite3; the statements below are the ones it expects
// to fail.

const snapshot = async () =>
  Promise.all(
    ["SELECT * FROM sprints ORDER BY id", "SELECT * FROM issue_plans", "SELECT * FROM epics"].map(
      async (sql) => (await env.DB.prepare(sql).all()).results,
    ),
  )

const sprintId = (org: string, name: string) =>
  `(SELECT id FROM sprints WHERE org = '${org}' AND name = '${name}')`

beforeEach(async () => {
  await env.DB.batch(
    ["DELETE FROM issue_plans", "DELETE FROM sprints", "DELETE FROM epics"].map((sql) =>
      env.DB.prepare(sql),
    ),
  )
  await env.DB.batch(
    [
      `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
       VALUES ('acme', 'default', 'Sprint 1', '2026-12-01', '2026-12-14', 'active', 2, 0, 'ada')`,
      `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
       VALUES ('acme', 'default', 'Sprint 2', '2026-12-15', '2026-12-28', 'planned', 1, 0, 'ada')`,
      `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
         done_points, version, updated_at, updated_by)
       VALUES ('acme', 'team0001', 'Old', '2026-01-01', '2026-01-14', 'closed', 5, 4, 7, 2, 0, 'ada')`,
      `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
       VALUES ('other', 'default', 'Other org', '2026-12-01', '2026-12-14', 'planned', 1, 0, 'eve')`,
      `INSERT INTO epics (org, title, state, issue_repo_id, issue_number, version, updated_at, updated_by)
       VALUES ('acme', 'Checkout redesign', 'open', 11, 9, 1, 0, 'ada')`,
      `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at, updated_by)
       SELECT 'acme', 11, 1, 'a0', 3, ${sprintId("acme", "Sprint 1")}, epics.id, 0, 'ada'
       FROM epics WHERE org = 'acme'`,
    ].map((sql) => env.DB.prepare(sql)),
  )
})

describe("the plan tables", () => {
  it("start a plan written without a count of list changes or a revision at none and 1", async () => {
    await env.DB.prepare(
      `INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
       VALUES ('acme', 11, 46, 'a0', 0, 'ada')`,
    ).run()

    const row = await env.DB.prepare(
      `SELECT list_changes, revision FROM issue_plans
       WHERE org = 'acme' AND repo_id = 11 AND number = 46`,
    ).first()
    expect(row).toEqual({ list_changes: 0, revision: 1 })
  })

  it("store a valid epic, a planned, active, and closed sprint, and a plan", async () => {
    const sprints = await env.DB.prepare(
      "SELECT org, board_id, name, state, done_issues, done_points FROM sprints ORDER BY id",
    ).all()
    const plans = await env.DB.prepare(
      `SELECT issue_plans.org, repo_id, number, rank, points, sprints.name AS sprint, epics.title AS epic
       FROM issue_plans
       JOIN sprints ON sprints.id = issue_plans.sprint_id
       JOIN epics ON epics.id = issue_plans.epic_id`,
    ).all()

    expect(sprints.results).toEqual([
      {
        org: "acme",
        board_id: "default",
        name: "Sprint 1",
        state: "active",
        done_issues: null,
        done_points: null,
      },
      {
        org: "acme",
        board_id: "default",
        name: "Sprint 2",
        state: "planned",
        done_issues: null,
        done_points: null,
      },
      {
        org: "acme",
        board_id: "team0001",
        name: "Old",
        state: "closed",
        done_issues: 4,
        done_points: 7,
      },
      {
        org: "other",
        board_id: "default",
        name: "Other org",
        state: "planned",
        done_issues: null,
        done_points: null,
      },
    ])
    expect(plans.results).toEqual([
      {
        org: "acme",
        repo_id: 11,
        number: 1,
        rank: "a0",
        points: 3,
        sprint: "Sprint 1",
        epic: "Checkout redesign",
      },
    ])
  })

  it.each([
    {
      refused: "an empty rank",
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
            VALUES ('acme', 11, 40, '', 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    {
      refused: "a rank that is not base 62",
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, updated_at, updated_by)
            VALUES ('acme', 11, 41, 'a-1', 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    {
      refused: "points of 101",
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, points, updated_at, updated_by)
            VALUES ('acme', 11, 42, 'a0', 101, 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    {
      refused: "points of 2.5",
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, points, updated_at, updated_by)
            VALUES ('acme', 11, 44, 'a0', 2.5, 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    ...[-1, 2.5, "'x'", "NULL"].map((count) => ({
      refused: `a count of list changes of ${count}`,
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, list_changes, updated_at, updated_by)
            VALUES ('acme', 11, 45, 'a0', ${count}, 0, 'ada')`,
      error: /constraint failed/,
    })),
    ...[0, 2.5, "'x'", "NULL"].map((revision) => ({
      refused: `a revision of ${revision}`,
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, revision, updated_at, updated_by)
            VALUES ('acme', 11, 45, 'a0', ${revision}, 0, 'ada')`,
      error: /constraint failed/,
    })),
    {
      refused: "a day of 2026-02-30",
      sql: `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
            VALUES ('acme', 'default', 'Bad day', '2026-02-30', '2026-03-10', 'planned', 1, 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    {
      refused: "a last day before the first",
      sql: `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
            VALUES ('acme', 'default', 'Backwards', '2026-03-10', '2026-03-09', 'planned', 1, 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    {
      refused: "a second active sprint of a board",
      sql: "UPDATE sprints SET state = 'active' WHERE name = 'Sprint 2'",
      error: /UNIQUE constraint failed: sprints\.org, sprints\.board_id/,
    },
    {
      refused: "a plan whose sprint belongs to another organization",
      sql: `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
            SELECT 'acme', 11, 2, 'b0', id, 0, 'ada' FROM sprints
            WHERE org = 'other' AND name = 'Other org'`,
      error: /FOREIGN KEY constraint failed/,
    },
    {
      refused: "a closed sprint without its issue count",
      sql: `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
              done_points, version, updated_at, updated_by)
            VALUES ('acme', 'default', 'Closed, no count', '2026-03-10', '2026-03-11', 'closed', 9, NULL, 0, 1, 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
    {
      refused: "a closed sprint without its points",
      sql: `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at, done_issues,
              done_points, version, updated_at, updated_by)
            VALUES ('acme', 'default', 'Closed, no points', '2026-03-10', '2026-03-11', 'closed', 9, 0, NULL, 1, 0, 'ada')`,
      error: /CHECK constraint failed/,
    },
  ])("refuse $refused", async ({ sql, error }) => {
    const before = await snapshot()

    await expect(env.DB.prepare(sql).run()).rejects.toThrow(error)

    expect(await snapshot()).toEqual(before)
  })
})
