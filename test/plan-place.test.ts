import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import type { PlaceIssueRequest, PlanItem } from "../src/shared/api.ts"
import { compareCardOrder } from "../src/shared/card-order.ts"
import type { FakeIssue } from "./fake-forgejo.ts"
import { boardIssue, boardRepo } from "./fixtures.ts"
import {
  backlogPlacement,
  clearPlanTables,
  plan,
  planOrg,
  saveDefault,
  session,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type Placed = { key: string; plan: { rank: string; sprint: number | null; points: number | null } }

/**
 * A placement's fields: between `afterKey` and `beforeKey` when it names either, otherwise at
 * `end` of the backlog, its bottom unless it says otherwise.
 */
type PlaceFields = Partial<Omit<PlaceIssueRequest, "place">> & {
  readonly afterKey?: string
  readonly beforeKey?: string
  readonly end?: "top" | "bottom"
}

const placeOf = ({ afterKey, beforeKey, end, ...fields }: PlaceFields) => ({
  ...fields,
  place:
    afterKey !== undefined || beforeKey !== undefined
      ? { _tag: "Between", afterKey: afterKey ?? null, beforeKey: beforeKey ?? null }
      : { _tag: "End", end: end ?? "bottom" },
})

/** A session whose `place` puts `repo#number` in the backlog between two card keys. */
const placing = async (issues: ReadonlyArray<FakeIssue> = []) => {
  const org = planOrg()
  org.repos.push(
    boardRepo("old", { archived: true, issues: [boardIssue("old", 7, { title: "Frozen" })] }),
    boardRepo("worker"),
  )
  for (const issue of issues) {
    org.repos.find((repo) => repo.name === issue.repository.name)?.issues.push(issue)
  }
  const context = await session({ orgs: [org] })
  const place = (
    repo: string,
    number: number,
    fields: PlaceFields = {},
    cookie = context.cookies.ada,
  ) =>
    context.post(
      "/api/plan/place",
      { ...backlogPlacement(repo, number), ...placeOf(fields) },
      cookie,
    )
  const placed = async (response: Response) => {
    expect(response.status).toBe(200)
    return (await response.json()) as Placed
  }
  /** The backlog as ada reads it: planned items in plan order. */
  const backlog = async () => {
    const answer = await plan(await context.get("/api/plan?org=acme"))
    return answer.items
      .filter((item: PlanItem) => item.plan !== null)
      .sort(compareCardOrder)
      .map((item) => item.key)
  }
  return { ...context, place, placed, backlog }
}

describe("POST /api/plan/place", () => {
  it("gives a New issue placed at the bottom of an empty backlog a plan in the backlog", async () => {
    const { place, placed } = await placing()

    const answer = await placed(await place("api", 1))

    expect(answer).toEqual({
      key: "acme/api#1",
      plan: { rank: expect.any(String), sprint: null, points: null, epic: null },
    })
  })

  it("ranks an issue between the issues shown above and below the drop", async () => {
    const { place, placed, backlog } = await placing()
    const a = await placed(await place("api", 1))
    const b = await placed(await place("api", 2))

    const c = await placed(
      await place("web", 9, { afterKey: "acme/api#1", beforeKey: "acme/api#2" }),
    )

    expect(a.plan.rank < c.plan.rank && c.plan.rank < b.plan.rank).toBe(true)
    expect(await backlog()).toEqual(["acme/api#1", "acme/web#9", "acme/api#2"])
  })

  it("ranks an issue directly above the one below the drop when nothing is above it", async () => {
    const { place, placed, backlog } = await placing()
    await placed(await place("api", 1))
    await placed(await place("api", 2))

    await placed(await place("web", 9, { beforeKey: "acme/api#2" }))

    expect(await backlog()).toEqual(["acme/api#1", "acme/web#9", "acme/api#2"])
  })

  it("keeps the rank of the backlog's only issue placed at either end", async () => {
    const { place, placed } = await placing()
    const first = await placed(await place("api", 1))

    const top = await placed(await place("api", 1, { end: "top" }))
    const bottom = await placed(await place("api", 1, { end: "bottom" }))

    expect([top.plan.rank, bottom.plan.rank]).toEqual([first.plan.rank, first.plan.rank])
  })

  it("keeps the places of issues the user cannot see", async () => {
    const { post, place, placed, backlog, cookies } = await placing()
    await saveDefault(post, ["api", "web", "secret"])
    await placed(await place("api", 1))
    await placed(await place("api", 2))
    await placed(await place("secret", 4, { afterKey: "acme/api#1", beforeKey: "acme/api#2" }))

    // Grace cannot read acme/secret, so she sees api#1 directly above api#2.
    await placed(
      await place("web", 9, { afterKey: "acme/api#1", beforeKey: "acme/api#2" }, cookies.grace),
    )

    expect(await backlog()).toEqual(["acme/api#1", "acme/web#9", "acme/secret#4", "acme/api#2"])
  })

  it("gives two issues placed into the same gap at once different ranks", async () => {
    const { place, placed, backlog, cookies } = await placing()
    await placed(await place("api", 1))
    await placed(await place("api", 2))
    const between = { afterKey: "acme/api#1", beforeKey: "acme/api#2" }

    const [web, secret] = await Promise.all([
      place("web", 9, between),
      place("secret", 4, between, cookies.ada),
    ])

    expect((await placed(web)).plan.rank).not.toBe((await placed(secret)).plan.rank)
    expect(await backlog()).toHaveLength(4)
  })

  it("gives any two issues placed into the same gap at once different ranks", async () => {
    // The old four-digit hash of the card key gave acme/worker#918 and acme/web#1120 one suffix.
    const { place, placed, backlog } = await placing([
      boardIssue("worker", 918),
      boardIssue("web", 1120),
    ])
    await placed(await place("api", 1))
    await placed(await place("api", 2))
    const between = { afterKey: "acme/api#1", beforeKey: "acme/api#2" }

    const [worker, web] = await Promise.all([
      place("worker", 918, between),
      place("web", 1120, between),
    ])

    expect((await placed(worker)).plan.rank).not.toBe((await placed(web)).plan.rank)
    expect(await backlog()).toHaveLength(4)
  })

  it("answers plan_changed and changes nothing for a drop between neighbours of equal rank", async () => {
    const { place, placed } = await placing()
    const first = await placed(await place("api", 1))
    await placed(await place("api", 2))
    await env.DB.prepare("UPDATE issue_plans SET rank = ?1 WHERE number = 2")
      .bind(first.plan.rank)
      .run()
    const before = await storedRows()

    const between = await place("web", 9, { afterKey: "acme/api#1", beforeKey: "acme/api#2" })
    const above = await place("web", 9, { beforeKey: "acme/api#2" })

    expect(between.status).toBe(409)
    expect(await between.json()).toMatchObject({ code: "plan_changed" })
    expect(above.status).toBe(409)
    expect(await storedRows()).toEqual(before)
  })

  it("lets a tied issue move away from the issue it shares its rank with", async () => {
    const { place, placed, backlog } = await placing()
    const first = await placed(await place("api", 1))
    await placed(await place("api", 2))
    await placed(await place("web", 9))
    await env.DB.prepare("UPDATE issue_plans SET rank = ?1 WHERE number = 2")
      .bind(first.plan.rank)
      .run()

    await placed(await place("api", 2, { afterKey: "acme/web#9" }))

    expect(await backlog()).toEqual(["acme/api#1", "acme/web#9", "acme/api#2"])
  })

  it.each([
    ["a fromSprint the issue is not in", "api", 1, { fromSprint: 3 }],
    [
      "an afterKey of a New issue, which is not in the backlog",
      "api",
      2,
      { afterKey: "acme/web#9" },
    ],
    [
      "a beforeKey that sorts before afterKey",
      "web",
      9,
      {
        afterKey: "acme/api#2",
        beforeKey: "acme/api#1",
      },
    ],
    ["a toSprint, since no sprint exists", "web", 9, { toSprint: 1 }],
  ])("answers plan_changed and changes nothing for %s", async (_, repo, number, fields) => {
    const { place, placed } = await placing()
    await placed(await place("api", 1))
    await placed(await place("api", 2))
    const before = await storedRows()

    const response = await place(repo, number, fields)

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: "The plan changed since it was loaded",
      code: "plan_changed",
    })
    expect(await storedRows()).toEqual(before)
  })

  it.each([
    ["a New issue", "web", 9, { afterKey: "acme/api#1", beforeKey: "acme/api#2" }],
    ["a backlog issue moved within the backlog", "api", 1, { afterKey: "acme/api#2" }],
    ["an issue placed at an end", "web", 9, { end: "top" as const }],
  ])(
    "answers issue_closed and changes nothing for %s someone closed since",
    async (_, repo, number, fields) => {
      // Round 16: Retry of a failed placement put an issue someone had closed meanwhile in the plan.
      const { place, placed, forgejo } = await placing()
      await placed(await place("api", 1))
      await placed(await place("api", 2))
      Object.assign(
        forgejo.repo("acme", repo).issues.find((each) => each.number === number) ?? {},
        {
          state: "closed",
          closed_at: "2026-11-08T00:00:00Z",
        },
      )
      const before = await storedRows()

      const response = await place(repo, number, fields)

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: `${repo}#${number} is closed`,
        code: "issue_closed",
      })
      expect(await storedRows()).toEqual(before)
    },
  )

  it("answers a closed neighbour as one not in the backlog, as before", async () => {
    const { place, placed, forgejo } = await placing()
    await placed(await place("api", 1))
    await placed(await place("api", 2))
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
      state: "closed",
      closed_at: "2026-11-08T00:00:00Z",
    })
    const before = await storedRows()

    const response = await place("web", 9, { afterKey: "acme/api#1", beforeKey: "acme/api#2" })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "plan_changed" })
    expect(await storedRows()).toEqual(before)
  })

  it("answers an afterKey the user cannot read as one not in the backlog", async () => {
    const { place, placed, cookies } = await placing()
    await placed(await place("secret", 4))
    const before = await storedRows()

    const unreadable = await place("web", 9, { afterKey: "acme/secret#4" }, cookies.grace)
    const missing = await place("web", 9, { afterKey: "acme/api#99" }, cookies.grace)

    expect(unreadable.status).toBe(409)
    expect(await unreadable.json()).toEqual(await missing.json())
    expect(await storedRows()).toEqual(before)
  })

  it("answers plan_changed for a toSprint before reading the neighbours", async () => {
    const org = planOrg()
    org.repos.push(
      boardRepo("flaky", {
        private: false,
        failIssueReads: true,
        issues: [boardIssue("flaky", 1, { title: "Unreadable today" })],
      }),
    )
    const { post } = await session({ orgs: [org] })
    const before = await storedRows()

    const response = await post("/api/plan/place", {
      ...backlogPlacement("web", 9),
      toSprint: 1,
      place: { _tag: "Between", afterKey: "acme/flaky#1", beforeKey: null },
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "plan_changed" })
    expect(await storedRows()).toEqual(before)
  })

  it("refuses a non-member before reading the neighbours", async () => {
    const org = planOrg()
    org.repos.push(
      boardRepo("flaky", {
        private: false,
        failIssueReads: true,
        issues: [boardIssue("flaky", 1, { title: "Unreadable today" })],
      }),
    )
    const { post, cookies, forgejo } = await session({ orgs: [org] })
    const before = await storedRows()

    const response = await post(
      "/api/plan/place",
      {
        ...backlogPlacement("api", 1),
        place: { _tag: "Between", afterKey: "acme/flaky#1", beforeKey: null },
      },
      cookies.linus,
    )

    expect(response.status).toBe(403)
    expect(forgejo.requests.map(({ path }) => path)).not.toContain(
      "/api/v1/repos/acme/flaky/issues/1",
    )
    expect(await storedRows()).toEqual(before)
  })

  it.each([
    ["a non-member", "api", 1, {}, "linus", 403],
    ["an archived repository", "old", 7, {}, "ada", 403],
    ["a pull request", "api", 5, {}, "ada", 400],
    ["an issue the user cannot read", "secret", 4, {}, "grace", 404],
    ["an issue Forgejo does not have", "api", 99, {}, "ada", 404],
    ["a key of another organization", "api", 1, { afterKey: "other/api#2" }, "ada", 400],
    ["the issue itself as a neighbour", "api", 1, { beforeKey: "acme/api#1" }, "ada", 400],
  ] as const)("refuses %s and changes nothing", async (_, repo, number, fields, user, status) => {
    const { place, cookies } = await placing()
    const before = await storedRows()

    const response = await place(repo, number, fields, cookies[user])

    expect(response.status).toBe(status)
    expect(await storedRows()).toEqual(before)
  })
})
