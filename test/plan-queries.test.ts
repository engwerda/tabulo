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

/** The steps that read more of a stored table than the statement's keys name. */
const wideReads = (name: string, steps: ReadonlyArray<string>) =>
  steps.filter(
    (step) =>
      /^SCAN (boards|sprints|epics|issue_plans)\b/.test(step) ||
      // read-last-rank reads one entry from the end of the organization's ranks.
      (name !== "read-last-rank" && /^SEARCH \w+ .*\(org=\?\)$/.test(step)) ||
      // An index that does not hold every column read looks up each entry's row as well.
      /^SEARCH issue_plans USING INDEX/.test(step),
  )

describe("PlanStore's statements on D1", () => {
  it.each(Object.entries(PLAN_SQL))("%s seeks a key or an index", async (name, sql) => {
    const steps = await queryPlan(sql)

    expect(steps.length).toBeGreaterThan(0)
    expect(wideReads(name, steps)).toEqual([])
  })

  it("would fail a statement that scans or reads a whole organization", async () => {
    const scan = await queryPlan("SELECT rank FROM issue_plans WHERE points = ?1")
    const wholeOrg = await queryPlan(
      "SELECT rank FROM issue_plans WHERE org = ?1 AND updated_by = ?2",
    )
    const lookups = await queryPlan(
      "SELECT updated_by FROM issue_plans WHERE org = ?1 AND sprint_id = ?2",
    )

    expect(wideReads("scan", scan)).toHaveLength(1)
    expect(wideReads("whole-org", wholeOrg)).toHaveLength(1)
    expect(wideReads("lookups", lookups)).toHaveLength(1)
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
