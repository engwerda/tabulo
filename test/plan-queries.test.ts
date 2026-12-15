import { env } from "cloudflare:workers"
import { Effect } from "effect"
import { generateKeyBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import { BOARD_DELETE_SQL, DEFAULT_BOARD } from "../src/worker/board-store.ts"
import {
  makePlanStore,
  PLAN_SQL,
  type PlanIssue,
  planKey,
  toRepoId,
  UNPLANNED,
} from "../src/worker/plan-store.ts"

// Every plan read seeks a key or an index and reads only rows for the issues it is given, so D1's
// rows read stay bounded by what is on screen.

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM issue_plans").run()
  await env.DB.prepare("DELETE FROM epics").run()
})

/** The values for the `?N` parameters of `sql`, all null. */
const nullParameters = (sql: string) =>
  Array.from(
    { length: Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((match) => Number(match[1]))) },
    () => null,
  )

/** What D1 plans for `sql`, one line per step. */
const queryPlan = async (sql: string) => {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...nullParameters(sql))
    .all<{ detail: string }>()
  return results.map((step) => step.detail)
}

/** The program D1 compiles `sql` to, one row per instruction. */
const program = async (sql: string) => {
  const { results } = await env.DB.prepare(`EXPLAIN ${sql}`)
    .bind(...nullParameters(sql))
    .all<{ addr: number; opcode: string; p1: number; p2: number }>()
  return results
}

/** The indexes of issue_plans, which hold fewer columns than some statements read. */
const issuePlanIndexes = async () => {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'issue_plans'",
  ).all<{ name: string }>()
  return new Set(results.map((index) => index.name))
}

/** The root page of sqlite_sequence, the one row per table that AUTOINCREMENT reads. */
const sequenceRoot = async () =>
  (
    await env.DB.prepare(
      "SELECT rootpage FROM sqlite_master WHERE name = 'sqlite_sequence'",
    ).first<{ rootpage: number }>()
  )?.rootpage

const WHOLE_READS = new Set(["Rewind", "Last", "Count"])

/**
 * The instructions that read all of a stored table or index: Rewind or Last, which start reading
 * it from one end (a scan, or the build of an automatic index), and Count, which counts every
 * entry. The program names a stored b-tree by its root page whatever the statement calls it, so
 * no alias or subquery name hides one. sqlite_sequence is left out.
 */
const fullReads = async (sql: string) => {
  const steps = await program(sql)
  const sequence = await sequenceRoot()
  const stored = new Set(
    steps.flatMap((step) =>
      (step.opcode === "OpenRead" || step.opcode === "OpenWrite") && step.p2 !== sequence
        ? [step.p1]
        : [],
    ),
  )
  return steps
    .filter((step) => WHOLE_READS.has(step.opcode) && stored.has(step.p1))
    .map((step) => `${step.addr} ${step.opcode} cursor ${step.p1}`)
}

/**
 * The foreign key check of issue_plans that D1 runs when a statement inserts or deletes a sprint or
 * an epic. Without statistics SQLite plans it by the organization alone, whatever index issue_plans
 * has. An insert's check runs only while a violation is outstanding (`FkIfZero`), which immediate
 * keys never leave. A deletion's reads every plan of the organization once per sprint or epic
 * deleted, which members do rarely; no statement Tabulo can write avoids it.
 */
const PARENT_KEY_CHECK = "SEARCH issue_plans USING PRIMARY KEY (org=?)"
const WRITES_A_PARENT = new Set([
  "sprint-create",
  "sprint-delete-2",
  "board-delete-sprints",
  "epic-create",
  "epic-delete-2",
])

/**
 * The steps that read more of a stored table than the statement's keys name: a full read of a
 * table or index, a seek by the organization alone or by a range of organizations, or a lookup
 * through an index that does not cover the statement.
 */
const wideReads = async (name: string, sql: string) => {
  const partial = await issuePlanIndexes()
  const steps = await queryPlan(sql)
  return [
    ...(await fullReads(sql)),
    ...steps.filter((step) => {
      const index = / USING INDEX (\S+)/.exec(step)?.[1]
      if (WRITES_A_PARENT.has(name) && step === PARENT_KEY_CHECK) return false
      return (
        // read-last-rank reads one entry from the end of the organization's ranks.
        (name !== "read-last-rank" && /^SEARCH .*\(org[<>=]+\?( AND org[<>=]+\?)?\)$/.test(step)) ||
        // An index that does not hold every column read looks up each entry's row as well.
        (index !== undefined && partial.has(index))
      )
    }),
  ]
}

describe("PlanStore's statements on D1", () => {
  it.each([...Object.entries(PLAN_SQL), ["board-delete", BOARD_DELETE_SQL] as const])(
    "%s seeks a key or an index",
    async (name, sql) => {
      expect((await queryPlan(sql)).length).toBeGreaterThan(0)
      expect(await wideReads(name, sql)).toEqual([])
    },
  )

  it.each([
    ["scans", "SELECT rank FROM issue_plans WHERE points = ?1"],
    ["scans through an alias", "SELECT p.rank FROM issue_plans AS p WHERE p.points = ?1"],
    ["scans through an alias without AS", "SELECT p.rank FROM issue_plans p WHERE p.points = ?1"],
    ["scans through a quoted alias", 'SELECT p.rank FROM issue_plans AS "p" WHERE p.points = ?1'],
    [
      "scans through a backquoted alias",
      "SELECT p.rank FROM issue_plans AS `p` WHERE p.points = ?1",
    ],
    ["scans through a bracketed alias", "SELECT p.rank FROM issue_plans [p] WHERE p.points = ?1"],
    [
      "scans inside a materialized subquery",
      "WITH c AS MATERIALIZED (SELECT rank FROM issue_plans WHERE points = ?1) SELECT rank FROM c",
    ],
    [
      "scans a table under the name of a materialized subquery",
      "WITH p AS MATERIALIZED (SELECT * FROM issue_plans AS p WHERE points = ?1) SELECT p.rank FROM p",
    ],
    [
      "scans a table in a subquery under the name of a materialized one",
      "WITH p AS MATERIALIZED (SELECT * FROM issue_plans WHERE org = ?1 AND repo_id = ?2 AND number = ?3) SELECT rank FROM p WHERE updated_by IN (SELECT updated_by FROM issue_plans AS p WHERE points = ?4)",
    ],
    [
      "builds an automatic index on a stored table",
      "SELECT b.rank FROM json_each(?1) AS j CROSS JOIN json_each(?2) AS k CROSS JOIN issue_plans AS b WHERE b.updated_by = j.value",
    ],
    [
      "looks up each row through a quoted alias",
      'SELECT p.updated_by FROM issue_plans AS "p" WHERE p.org = ?1 AND p.sprint_id = ?2',
    ],
    ["counts a whole table", "SELECT count(*) FROM issue_plans"],
    ["seeks a range of organizations", "SELECT rank FROM issue_plans WHERE org > ?1"],
    [
      "seeks between two organizations",
      "SELECT rank FROM issue_plans WHERE org >= ?1 AND org < ?2",
    ],
    [
      "reads a whole organization",
      "SELECT rank FROM issue_plans WHERE org = ?1 AND updated_by = ?2",
    ],
    [
      "looks up each row an index entry names",
      "SELECT updated_by FROM issue_plans WHERE org = ?1 AND sprint_id = ?2",
    ],
  ])("would fail a statement that %s", async (_, sql) => {
    expect(await wideReads("negative", sql)).toHaveLength(1)
  })

  it("finds a count by what it reads: all of the table, or each row a filter tests", async () => {
    expect(await fullReads("SELECT count(*) FROM issue_plans")).toEqual([
      expect.stringMatching(/ Count cursor /),
    ])
    expect(await fullReads("SELECT count(*) FROM issue_plans WHERE points = ?1")).toEqual([
      expect.stringMatching(/ Rewind cursor /),
    ])
  })
})

/**
 * The real test D1, counting the rows each statement reads. It refuses the calls whose answer
 * carries no `meta`, so the count cannot leave a statement out.
 */
const measured = (db: D1Database) => {
  const reads = { rows: 0, statements: 0 }
  const count = <T>(result: D1Result<T>) => {
    reads.rows += result.meta.rows_read
    reads.statements += 1
    return result
  }
  const unmeasured = () => {
    throw new Error("this read reports no rows_read")
  }
  const statement = (prepared: D1PreparedStatement): D1PreparedStatement => {
    const bind = prepared.bind.bind(prepared)
    const all = prepared.all.bind(prepared)
    return Object.assign(prepared, {
      bind: (...values: Array<unknown>) => statement(bind(...values)),
      all: async () => count(await all()),
      first: unmeasured,
      run: unmeasured,
      raw: unmeasured,
    })
  }
  const recording = {
    prepare: (sql: string) => statement(db.prepare(sql)),
    batch: async (statements: Array<D1PreparedStatement>) =>
      (await db.batch(statements)).map(count),
  } as unknown as D1Database
  return { db: recording, reads }
}

describe("plansOf", () => {
  it("reads one row per issue passed, one per plan found, and one per epic title", async () => {
    const store = makePlanStore(env.DB)
    const issue = (repo: number, number: number): PlanIssue => ({
      repoId: toRepoId(repo),
      number,
    })
    // Two repositories of 150 issues each; every fifth issue is planned, so planned and
    // unplanned issues are mixed in each.
    const passed = [11, 12].flatMap((repo) =>
      Array.from({ length: 150 }, (_, index) => issue(repo, index + 1)),
    )
    const planned = passed.filter((passedIssue) => passedIssue.number % 5 === 0)
    // Plans the read must not visit: another repository's and another organization's.
    const elsewhere = Array.from({ length: 200 }, (_, index) => issue(13, index + 1))
    let rank: string | null = null
    for (const [org, plan] of [
      ...planned.map((plan) => ["acme", plan] as const),
      ...elsewhere.map((plan) => ["acme", plan] as const),
      ...planned.map((plan) => ["other", plan] as const),
    ]) {
      rank = generateKeyBetween(rank, null)
      await Effect.runPromise(store.place(org, plan, { from: [UNPLANNED], to: null, rank }, "ada"))
    }
    // Every other plan found is in an epic, as is every plan of the other repository.
    const epic = await Effect.runPromise(store.createEpic("acme", "Checkout", "ada"))
    const inEpic = planned.filter((plan) => plan.number % 10 === 0)
    for (const plan of [...inEpic, ...elsewhere.slice(0, 50)]) {
      await Effect.runPromise(store.setEpic("acme", plan, epic.id, "a0", "ada"))
    }
    const { db, reads } = measured(env.DB)

    const plans = await Effect.runPromise(makePlanStore(db).plansOf("acme", passed))

    expect(planned).toHaveLength(60)
    expect([...plans.keys()].sort()).toEqual(planned.map(planKey).sort())
    expect(inEpic.map((plan) => plans.get(planKey(plan))?.epic)).toEqual(
      inEpic.map(() => ({ id: epic.id, title: "Checkout" })),
    )
    expect(reads.rows).toBeLessThanOrEqual(passed.length + planned.length + inEpic.length)
    // Each repository's 150 numbers take two statements of at most 98, all in one batch.
    expect(reads.statements).toBe(4)
  })
})

describe("plansNaming", () => {
  it("answers each plan in the sprint the statement that read it found, though the sprint closes right after", async () => {
    const store = makePlanStore(env.DB)
    const days = { startsOn: "2026-11-02", endsOn: "2026-11-13" }
    const closing = await Effect.runPromise(
      store.createSprint("acme", DEFAULT_BOARD, { name: "Sprint 1", ...days }, "ada"),
    )
    const rollover = await Effect.runPromise(
      store.createSprint("acme", DEFAULT_BOARD, { name: "Sprint 2", ...days }, "ada"),
    )
    const issue: PlanIssue = { repoId: toRepoId(11), number: 1 }
    await Effect.runPromise(
      store.place("acme", issue, { from: [UNPLANNED], to: closing.id, rank: "a0" }, "ada"),
    )
    const active = await Effect.runPromise(store.startSprint("acme", closing, "ada"))
    // Someone closes the sprint into the next one right after the read's batch.
    const racing = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: Array<D1PreparedStatement>) => {
        const results = await env.DB.batch(statements)
        await Effect.runPromise(store.closeSprint("acme", active, rollover.id, [], "grace"))
        return results
      },
    } as unknown as D1Database

    const read = await Effect.runPromise(makePlanStore(racing).plansNaming("acme", [issue]))

    expect(read.plans.get(planKey(issue))).toMatchObject({
      sprint: closing.id,
      listChanges: 1,
      revision: 1,
    })
    expect([...read.sprints.keys()]).toEqual([closing.id])
  })
})

describe("create", () => {
  it("gives a new issue its first plan and keeps one saved for it meanwhile", async () => {
    const store = makePlanStore(env.DB)
    const issue: PlanIssue = { repoId: toRepoId(11), number: 70 }
    const theirs = await Effect.runPromise(
      store.place("acme", issue, { from: [UNPLANNED], to: null, rank: "a5" }, "grace"),
    )

    const answer = await Effect.runPromise(
      store.create("acme", DEFAULT_BOARD, issue, { to: null, rank: "a0" }, "ada"),
    )

    expect(answer).toEqual({ plan: theirs, created: false, active: undefined })
    const fresh = { repoId: toRepoId(11), number: 71 }
    expect(
      await Effect.runPromise(
        store.create("acme", DEFAULT_BOARD, fresh, { to: null, rank: "a0" }, "ada"),
      ),
    ).toEqual({
      plan: { rank: "a0", sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
      created: true,
      joined: null,
      active: undefined,
    })
  })
})

describe("updateEpic", () => {
  it("reads a renamed epic's plans through the epic's index, whatever else the organization plans", async () => {
    const store = makePlanStore(env.DB)
    const epic = await Effect.runPromise(store.createEpic("acme", "Checkout", "ada"))
    // The epic holds its limit of 200 issues, and the organization plans 2,000 others.
    await env.DB.prepare(
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2200)
       INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
       SELECT 'acme', 11, x, 'a' || x, CASE WHEN x <= 200 THEN ?1 END, 0, 'ada' FROM n`,
    )
      .bind(epic.id)
      .run()
    const { db, reads } = measured(env.DB)

    await Effect.runPromise(
      makePlanStore(db).updateEpic(
        "acme",
        { id: epic.id, version: 1 },
        { title: "Payments", state: "open" },
        "ada",
      ),
    )

    const revisions = await env.DB.prepare(
      "SELECT epic_id IS NOT NULL AS inEpic, revision, count(*) AS plans FROM issue_plans GROUP BY 1, 2 ORDER BY 1",
    ).all()
    expect(revisions.results).toEqual([
      { inEpic: 0, revision: 1, plans: 2000 },
      { inEpic: 1, revision: 2, plans: 200 },
    ])
    expect(reads.statements).toBe(3)
    // 804 on miniflare's D1: four rows for each of the epic's 200 plans, and four for the epic.
    expect(reads.rows).toBeLessThanOrEqual(4 * 200 + 10)
  })
})
