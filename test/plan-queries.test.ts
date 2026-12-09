import { env } from "cloudflare:workers"
import { Effect } from "effect"
import { generateKeyBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import {
  makePlanStore,
  PLAN_SQL,
  type PlanIssue,
  planKey,
  toRepoId,
} from "../src/worker/plan-store.ts"

// Every plan read seeks a key or an index and reads only rows for the issues it is given, so D1's
// rows read stay bounded by what is on screen (docs/planning/design.md, section 3.6).

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM issue_plans").run()
})

/** What D1 plans for `sql`, one line per step. */
const queryPlan = async (sql: string) => {
  const parameters = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])))
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...Array.from({ length: parameters }, () => null))
    .all<{ detail: string }>()
  return results.map((step) => step.detail)
}

/** The indexes of issue_plans, which hold fewer columns than some statements read. */
const issuePlanIndexes = async () => {
  const { results } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'issue_plans'",
  ).all<{ name: string }>()
  return new Set(results.map((index) => index.name))
}

/**
 * The steps that read more of a stored table than the statement's keys name. Every SCAN counts
 * unless it reads a constant row, a virtual table such as json_each, or a subquery the plan
 * builds itself, so no spelling of an alias hides a stored table.
 */
const wideReads = async (name: string, steps: ReadonlyArray<string>) => {
  const partial = await issuePlanIndexes()
  const built = new Set(
    steps.flatMap((step) => /^(?:CO-ROUTINE|MATERIALIZE) (\S+)$/.exec(step)?.[1] ?? []),
  )
  return steps.filter((step) => {
    const scanned = /^SCAN (\S+)/.exec(step)?.[1]
    if (scanned !== undefined) {
      return !(
        step === "SCAN CONSTANT ROW" ||
        /^SCAN \S+ VIRTUAL TABLE INDEX \d+:/.test(step) ||
        (built.has(scanned) && step === `SCAN ${scanned}`)
      )
    }
    const index = / USING INDEX (\S+)/.exec(step)?.[1]
    return (
      // read-last-rank reads one entry from the end of the organization's ranks.
      (name !== "read-last-rank" && /^SEARCH .*\(org=\?\)$/.test(step)) ||
      // An index that does not hold every column read looks up each entry's row as well.
      (index !== undefined && partial.has(index))
    )
  })
}

describe("PlanStore's statements on D1", () => {
  it.each(Object.entries(PLAN_SQL))("%s seeks a key or an index", async (name, sql) => {
    const steps = await queryPlan(sql)

    expect(steps.length).toBeGreaterThan(0)
    expect(await wideReads(name, steps)).toEqual([])
  })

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
      "looks up each row through a quoted alias",
      'SELECT p.updated_by FROM issue_plans AS "p" WHERE p.org = ?1 AND p.sprint_id = ?2',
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
    expect(await wideReads("negative", await queryPlan(sql))).toHaveLength(1)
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
  it("reads one row per issue passed and one per plan found", async () => {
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
      await Effect.runPromise(store.place(org, plan, { from: null, to: null, rank }, "ada"))
    }
    const { db, reads } = measured(env.DB)

    const plans = await Effect.runPromise(makePlanStore(db).plansOf("acme", passed))

    expect(planned).toHaveLength(60)
    expect([...plans.keys()].sort()).toEqual(planned.map(planKey).sort())
    expect(reads.rows).toBeLessThanOrEqual(passed.length + planned.length)
    // Each repository's 150 numbers take two statements of at most 98, all in one batch.
    expect(reads.statements).toBe(4)
  })
})
