import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import { MAX_FROM_LISTS, type PlaceIssueRequest, type PlanItem } from "../src/shared/api.ts"
import { compareCardOrder } from "../src/shared/card-order.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"
import type { FakeIssue } from "./fake-forgejo.ts"
import { boardIssue, boardRepo } from "./fixtures.ts"
import {
  addSprint,
  backlogPlacement,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
  planOrg,
  saveDefault,
  session,
  sprintPlacement,
  stay,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type Placed = {
  key: string
  plan: { rank: string; sprint: number | null; points: number | null; listChanges: number }
}

/**
 * A placement's fields: between `afterKey` and `beforeKey` when it names either, each with the
 * repository id `shownWith` gives it, otherwise at `end` of the backlog, its bottom unless it says
 * otherwise.
 */
type PlaceFields = Partial<Omit<PlaceIssueRequest, "place">> & {
  readonly afterKey?: string
  readonly beforeKey?: string
  readonly end?: "top" | "bottom"
}

const placeOf = (
  { afterKey, beforeKey, end, ...fields }: PlaceFields,
  shownWith: (key: string) => number | undefined,
) => ({
  ...fields,
  place:
    afterKey !== undefined || beforeKey !== undefined
      ? {
          _tag: "Between",
          afterKey: afterKey ?? null,
          beforeKey: beforeKey ?? null,
          ...(afterKey === undefined ? {} : { afterRepoId: shownWith(afterKey) }),
          ...(beforeKey === undefined ? {} : { beforeRepoId: shownWith(beforeKey) }),
        }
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
  // planOrg's repository, or the id Forgejo gave one a test added.
  const repoIdOf = (repo: string) => PLAN_REPO_IDS[repo] ?? context.forgejo.repoId("acme", repo)
  const place = (
    repo: string,
    number: number,
    fields: PlaceFields = {},
    cookie = context.cookies.ada,
  ) =>
    context.post(
      "/api/plan/place",
      {
        ...backlogPlacement(repo, number),
        repoId: repoIdOf(repo),
        ...placeOf(fields, (key) => repoIdOf(key.slice(key.indexOf("/") + 1, key.indexOf("#")))),
      },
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
      repoId: expect.any(Number),
      number: 1,
      plan: {
        rank: expect.any(String),
        sprint: null,
        points: null,
        epic: null,
        listChanges: 0,
        revision: 1,
      },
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

  it("answers rank_tie and changes nothing for a drop between neighbours of equal rank", async () => {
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
    expect(await between.json()).toEqual({
      error: "Two issues where it was dropped share a place in the order",
      code: "rank_tie",
    })
    expect(above.status).toBe(409)
    expect(await above.json()).toMatchObject({ code: "rank_tie" })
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

  const PLAN_CHANGED = {
    status: 409,
    body: { error: "The plan changed since it was loaded", code: "plan_changed" },
  }
  const NEIGHBOUR_MOVED = {
    status: 409,
    body: { error: "An issue it was dropped beside is no longer there", code: "neighbour_moved" },
  }
  const NO_SPRINT = {
    status: 409,
    body: { error: "There is no such sprint", code: "sprint_not_found" },
  }

  it.each([
    ["a stay the issue is not in", "api", 1, { from: [stay(3, 0)] }, PLAN_CHANGED],
    [
      "the issue's list at a count it does not have",
      "api",
      1,
      { from: [stay(null, 1)] },
      PLAN_CHANGED,
    ],
    [
      "an afterKey of a New issue, which is not in the backlog",
      "api",
      2,
      { afterKey: "acme/web#9" },
      NEIGHBOUR_MOVED,
    ],
    [
      "a beforeKey that sorts before afterKey",
      "web",
      9,
      {
        afterKey: "acme/api#2",
        beforeKey: "acme/api#1",
      },
      NEIGHBOUR_MOVED,
    ],
    ["a toSprint, since no sprint exists", "web", 9, { toSprint: 1 }, NO_SPRINT],
  ])("answers and changes nothing for %s", async (_, repo, number, fields, refused) => {
    const { place, placed } = await placing()
    await placed(await place("api", 1))
    await placed(await place("api", 2))
    const before = await storedRows()

    const response = await place(repo, number, fields)

    expect(response.status).toBe(refused.status)
    expect(await response.json()).toEqual(refused.body)
    expect(await storedRows()).toEqual(before)
  })

  it.each([
    ["a New issue", "web", 9, { afterKey: "acme/api#1", beforeKey: "acme/api#2" }],
    ["a backlog issue moved within the backlog", "api", 1, { afterKey: "acme/api#2" }],
    ["an issue placed at an end", "web", 9, { end: "top" as const }],
  ])(
    "answers issue_closed and changes nothing for %s someone closed since",
    async (_, repo, number, fields) => {
      // Round 16: Retry of a failed placement put an issue someone had closed meanwhile in the
      // plan.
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
    expect(await response.json()).toMatchObject({ code: "neighbour_moved" })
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

  it("answers sprint_not_found for a toSprint before reading the neighbours", async () => {
    const org = planOrg()
    org.repos.push(
      boardRepo("flaky", {
        private: false,
        failIssueReads: true,
        issues: [boardIssue("flaky", 1, { title: "Unreadable today" })],
      }),
    )
    const { post, forgejo } = await session({ orgs: [org] })
    const before = await storedRows()

    const response = await post("/api/plan/place", {
      ...backlogPlacement("web", 9),
      toSprint: 1,
      place: {
        _tag: "Between",
        afterKey: "acme/flaky#1",
        afterRepoId: forgejo.repoId("acme", "flaky"),
        beforeKey: null,
      },
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "sprint_not_found" })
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
        place: {
          _tag: "Between",
          afterKey: "acme/flaky#1",
          afterRepoId: forgejo.repoId("acme", "flaky"),
          beforeKey: null,
        },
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

  /** `count` stays of the backlog, at 0 to `count - 1` list changes. */
  const backlogStays = (count: number) =>
    Array.from({ length: count }, (_, listChanges) => stay(null, listChanges))

  it.each([
    ["no list", [], 400],
    [`${MAX_FROM_LISTS} lists`, backlogStays(MAX_FROM_LISTS), 200],
    [`${MAX_FROM_LISTS + 1} lists`, backlogStays(MAX_FROM_LISTS + 1), 400],
    ["a negative count", [stay(null, -1)], 400],
    ["a count that is not whole", [stay(null, 0.5)], 400],
    ["a list twice", [stay(null, 0), stay(null, 0)], 200],
  ] as const)("answers a placement that names %s with %i", async (_, from, status) => {
    const { post } = await session()
    const before = await storedRows()

    const response = await post("/api/plan/place", sprintPlacement("api", 1, null, { from }))

    expect(response.status).toBe(status)
    if (status === 400) expect(await storedRows()).toEqual(before)
  })

  it("answers 400 to a placement that names the list it goes from as fromSprint, as before the counts", async () => {
    const { post } = await session()
    const { from: _, ...placement } = sprintPlacement("api", 1, null)
    const before = await storedRows()

    const response = await post("/api/plan/place", { ...placement, fromSprint: null })

    expect(response.status).toBe(400)
    expect(await storedRows()).toEqual(before)
  })
})

describe("POST /api/plan/place of an issue whose repository's name another repository took", () => {
  it("answers 409 issue_replaced and changes neither issue's plan", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, forgejo, cookies } = await session({ orgs: [org] })
    const sprint = await addSprint(post)
    const nextId = forgejo.issue("acme", "next", 9)?.repository.id
    for (const [name, repoId] of [
      ["web", PLAN_REPO_IDS.web],
      ["next", nextId],
    ] as const) {
      const placement = sprintPlacement(name, 9, null, { repoId })
      expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
    }
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await storedRows()

    // Ada moves the issue she saw as web#9, whose repository is now legacy.
    const response = await post(
      "/api/plan/place",
      sprintPlacement("web", 9, sprint.id, { from: [stay(null, 1)] }),
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "issue_replaced",
      error: "acme/web#9 is now another issue: its repository was renamed or replaced meanwhile",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answers 409 neighbour_moved to a drop beside an issue of the repository that took the name", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, forgejo } = await session({ orgs: [org] })
    const nextId = forgejo.issue("acme", "next", 9)?.repository.id
    // The member saw web's #9 in the backlog; next's #9 is there too.
    for (const [name, repoId] of [
      ["web", PLAN_REPO_IDS.web],
      ["next", nextId],
    ] as const) {
      expect(
        (await post("/api/plan/place", sprintPlacement(name, 9, null, { repoId }))).status,
      ).toBe(200)
    }
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await storedRows()

    const response = await post(
      "/api/plan/place",
      sprintPlacement("api", 1, null, {
        place: {
          _tag: "Between",
          afterKey: "acme/web#9",
          beforeKey: null,
          afterRepoId: PLAN_REPO_IDS.web,
        },
      }),
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "neighbour_moved" })
    expect(await storedRows()).toEqual(before)
  })

  it("places an issue beside the one the drop showed after the organization renamed its repository", async () => {
    const { place, placed, forgejo } = await placing()
    const nine = await placed(await place("web", 9))
    const one = await placed(await place("api", 1))
    // The member saw web#9 above api#1; web was renamed site since, and Forgejo redirects web.
    forgejo.renameRepo("acme", "web", "site")

    const two = await placed(
      await place("api", 2, { afterKey: "acme/web#9", beforeKey: "acme/api#1" }),
    )

    expect(nine.plan.rank < two.plan.rank && two.plan.rank < one.plan.rank).toBe(true)
  })

  it("answers 400 to a drop of an issue beside itself under its repository's old name", async () => {
    const { place, placed, forgejo } = await placing()
    await placed(await place("web", 9))
    await placed(await place("api", 1))
    forgejo.renameRepo("acme", "web", "site")
    expect(forgejo.repoId("acme", "site")).toBe(PLAN_REPO_IDS.web)
    const before = await storedRows()

    // site#9 and web#9 name one issue, each with web's id, since Forgejo redirects web.
    const response = await place("site", 9, { afterKey: "acme/web#9", beforeKey: "acme/api#1" })

    expect(response.status).toBe(400)
    expect(await storedRows()).toEqual(before)
  })

  it("answers 409 neighbour_moved to a drop beside an issue of a repository another organization holds now", async () => {
    const org = planOrg()
    const globex = { ...org, name: "globex", full_name: "Globex", repos: [] }
    const { post, forgejo } = await session({ orgs: [org, globex] })
    expect((await post("/api/plan/place", sprintPlacement("web", 9, null))).status).toBe(200)
    forgejo.transferRepo("acme", "web", "globex")
    const before = await storedRows()

    const response = await post(
      "/api/plan/place",
      sprintPlacement("api", 1, null, {
        place: {
          _tag: "Between",
          afterKey: "acme/web#9",
          beforeKey: null,
          afterRepoId: PLAN_REPO_IDS.web,
        },
      }),
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "neighbour_moved" })
    expect(await storedRows()).toEqual(before)
  })

  it.each([
    ["afterKey", { afterKey: "acme/web#9", beforeKey: null }],
    ["beforeKey", { afterKey: null, beforeKey: "acme/web#9" }],
  ])(
    "answers 400 to a drop whose %s names no repository id, so it never lands beside another repository's issue under the key",
    async (_, neighbours) => {
      const org = planOrg()
      org.repos.push(
        boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
      )
      const { post, forgejo } = await session({ orgs: [org] })
      const nextId = forgejo.issue("acme", "next", 9)?.repository.id
      // The member saw web's #9 in the backlog; next's #9, there too, takes its key.
      for (const [name, repoId] of [
        ["web", PLAN_REPO_IDS.web],
        ["next", nextId],
      ] as const) {
        expect(
          (await post("/api/plan/place", sprintPlacement(name, 9, null, { repoId }))).status,
        ).toBe(200)
      }
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
      const before = await storedRows()

      const response = await post(
        "/api/plan/place",
        sprintPlacement("api", 1, null, { place: { _tag: "Between", ...neighbours } }),
      )

      expect(response.status).toBe(400)
      expect(await storedRows()).toEqual(before)
    },
  )

  it("answers 409 issue_replaced, not 404, when the repository that took the name has no such issue", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next"))
    const { post, forgejo } = await session({ orgs: [org] })
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await storedRows()

    const response = await post("/api/plan/place", sprintPlacement("web", 9, null))

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(await storedRows()).toEqual(before)
  })

  it.each([
    ["labels", "/api/v1/orgs/acme/labels", 404],
    ["repositories, which the unchanged default board lists,", "/api/v1/orgs/acme/repos", 500],
  ])(
    "answers 409 issue_replaced though the organization's %s fail to load",
    async (_, failing, status) => {
      const org = planOrg()
      org.repos.push(
        boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
      )
      let swapped = false
      const { post, forgejo } = await session({
        orgs: [org],
        intercept: (method, path) =>
          swapped && method === "GET" && path === failing
            ? Response.json({ message: "Failed" }, { status })
            : undefined,
      })
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
      swapped = true
      const before = await storedRows()

      const response = await post("/api/plan/place", sprintPlacement("web", 9, null))

      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: "issue_replaced" })
      expect(await storedRows()).toEqual(before)
    },
  )
})

describe("POST /api/plan/place into a sprint", () => {
  /** A session with one planned sprint of the default board. */
  const sprinting = async () => {
    const context = await placing()
    const sprint = await addSprint(context.post)
    /** The keys of a list of the board's plan in order: a sprint's, or the backlog's for null. */
    const list = async (id: number | null) => {
      const answer = await plan(await context.get("/api/plan?org=acme&board=default"))
      return answer.items
        .filter((item: PlanItem) => item.plan !== null && item.plan.sprint === id)
        .sort(compareCardOrder)
        .map((item) => item.key)
    }
    const closeIssue = (repo: string, number: number, closedAt: string) =>
      Object.assign(context.forgejo.issue("acme", repo, number) ?? {}, {
        state: "closed",
        closed_at: closedAt,
        updated_at: closedAt,
      })
    return {
      ...context,
      sprint,
      list,
      closeIssue,
      // Where an issue placed into the sprint from New is, and stays when it moves within it.
      within: { from: [stay(sprint.id, 1)], toSprint: sprint.id },
    }
  }

  it("puts an issue placed into a planned sprint in that sprint, apart from the backlog", async () => {
    const { place, placed, sprint, list } = await sprinting()
    await placed(await place("api", 2))

    const answer = await placed(await place("api", 1, { toSprint: sprint.id }))

    expect(answer.plan.sprint).toBe(sprint.id)
    expect(await list(sprint.id)).toEqual(["acme/api#1"])
    expect(await list(null)).toEqual(["acme/api#2"])
  })

  it("reorders an issue within its sprint, between its issues and at either end", async () => {
    const { place, placed, sprint, list, within } = await sprinting()
    await placed(await place("api", 1, { toSprint: sprint.id }))
    await placed(await place("api", 2, { toSprint: sprint.id }))

    await placed(await place("api", 1, { ...within, afterKey: "acme/api#2" }))
    expect(await list(sprint.id)).toEqual(["acme/api#2", "acme/api#1"])

    await placed(await place("web", 9, { toSprint: sprint.id, end: "top" }))
    expect(await list(sprint.id)).toEqual(["acme/web#9", "acme/api#2", "acme/api#1"])

    await placed(await place("web", 9, { ...within, end: "bottom" }))
    expect(await list(sprint.id)).toEqual(["acme/api#2", "acme/api#1", "acme/web#9"])
  })

  it("counts each change of the issue's list in its answer, and no move within a list", async () => {
    const { place, placed, sprint } = await sprinting()
    const counts = []
    counts.push((await placed(await place("api", 1))).plan)
    counts.push((await placed(await place("api", 1, { toSprint: sprint.id }))).plan)
    counts.push(
      (
        await placed(
          await place("api", 1, { from: [stay(sprint.id, 1)], toSprint: sprint.id, end: "top" }),
        )
      ).plan,
    )
    counts.push((await placed(await place("api", 1, { from: [stay(sprint.id, 1)] }))).plan)

    expect(counts.map(({ sprint, listChanges }) => [sprint, listChanges])).toEqual([
      [null, 0],
      [sprint.id, 1],
      [sprint.id, 1],
      [null, 2],
    ])
  })

  it("answers plan_changed to a placement from the issue's list at the count it had before it left and came back", async () => {
    const { place, placed, sprint } = await sprinting()
    await placed(await place("api", 1, { toSprint: sprint.id }))
    await placed(await place("api", 1, { from: [stay(sprint.id, 1)] }))
    await placed(await place("api", 1, { from: [stay(null, 2)], toSprint: sprint.id }))
    const before = await storedRows()

    const stale = await place("api", 1, { from: [stay(sprint.id, 1)] })

    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: "plan_changed" })
    expect(await storedRows()).toEqual(before)
    // Any one of the stays it names that the issue is in places it.
    const named = [stay(sprint.id, 1), stay(null, 2), stay(sprint.id, 3)]
    expect((await placed(await place("api", 1, { from: named }))).plan).toMatchObject({
      sprint: null,
      listChanges: 4,
    })
  })

  it("returns an issue from its sprint to the place in the backlog the drop names", async () => {
    const { place, placed, sprint, list } = await sprinting()
    await placed(await place("api", 2))
    await placed(await place("web", 9))
    await placed(await place("api", 1, { toSprint: sprint.id }))

    await placed(
      await place("api", 1, {
        from: [stay(sprint.id, 1)],
        afterKey: "acme/api#2",
        beforeKey: "acme/web#9",
      }),
    )

    expect(await list(null)).toEqual(["acme/api#2", "acme/api#1", "acme/web#9"])
    expect(await list(sprint.id)).toEqual([])
  })

  it.each([
    ["a sprint deleted since", "api", 1, {}, true, [409, "sprint_not_found"]],
    [
      "an issue of the sprint that the placement names in the backlog",
      "api",
      2,
      {},
      false,
      [409, "plan_changed"],
    ],
    [
      "a neighbour in the backlog, which is not in the sprint",
      "web",
      9,
      { afterKey: "acme/api#1" },
      false,
      [409, "neighbour_moved"],
    ],
  ] as const)(
    "answers and changes nothing for %s",
    async (_, repo, number, fields, deleteFirst, [status, code]) => {
      const { post, place, placed, sprint } = await sprinting()
      await placed(await place("api", 1))
      await placed(await place("api", 2, { toSprint: sprint.id }))
      if (deleteFirst) {
        const deleted = await post("/api/sprints/delete", {
          org: "acme",
          sprint: sprint.id,
          version: 1,
        })
        expect(deleted.status).toBe(200)
      }
      const before = await storedRows()

      const response = await place(repo, number, { toSprint: sprint.id, ...fields })

      expect(response.status).toBe(status)
      expect(await response.json()).toMatchObject({ code })
      expect(await storedRows()).toEqual(before)
    },
  )

  it("answers sprint_closed and changes nothing for a sprint that closed since", async () => {
    const { place, placed, sprint } = await sprinting()
    await placed(await place("api", 1))
    await env.DB.prepare(
      "UPDATE sprints SET state = 'closed', closed_at = 1, done_issues = 0, done_points = 0 WHERE id = ?1",
    )
      .bind(sprint.id)
      .run()
    const before = await storedRows()

    const response = await place("api", 1, { toSprint: sprint.id })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: "The sprint is closed", code: "sprint_closed" })
    expect(await storedRows()).toEqual(before)
  })

  it("answers sprint_full to a 201st issue of a sprint and still reorders its own", async () => {
    const { place, placed, sprint, list, within } = await sprinting()
    await placed(await place("api", 1, { toSprint: sprint.id }))
    await placed(await place("api", 2, { toSprint: sprint.id }))
    // 198 issues of a repository the board does not read fill the sprint, below the others.
    await env.DB.batch(
      generateNKeysBetween(null, "a0", 198).map((rank, index) =>
        env.DB.prepare(
          `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
           VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
        ).bind(index + 1, rank, sprint.id),
      ),
    )
    const before = await storedRows()

    const full = await place("web", 9, { toSprint: sprint.id })

    expect(full.status).toBe(400)
    expect(await full.json()).toEqual({
      error: "A sprint holds at most 200 issues",
      code: "sprint_full",
    })
    expect(await storedRows()).toEqual(before)
    await placed(await place("api", 1, { ...within, afterKey: "acme/api#2" }))
    expect(await list(sprint.id)).toEqual(["acme/api#2", "acme/api#1"])
  })

  it("tells a full sprint by the plan its write found, though someone frees a place right after", async () => {
    // D1 for the Worker, which lets an issue of the sprint go back to the backlog once the first
    // placement statement has run: alone, or in a batch with what runs after it.
    let free: (() => Promise<unknown>) | undefined
    const freeOnce = async () => {
      const freeing = free
      free = undefined
      await freeing?.()
    }
    const placing = new WeakSet<object>()
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql)
            if (sql !== PLAN_SQL["plan-place"]) return statement
            const bind = statement.bind.bind(statement)
            statement.bind = (...values: Array<unknown>) => {
              const bound = bind(...values)
              const first = bound.first.bind(bound)
              bound.first = (async () => {
                const row = await first()
                await freeOnce()
                return row
              }) as typeof bound.first
              placing.add(bound)
              return bound
            }
            return statement
          }
        }
        if (property === "batch") {
          return async (statements: Array<D1PreparedStatement>) => {
            const results = await target.batch(statements)
            if (statements.some((statement) => placing.has(statement))) await freeOnce()
            return results
          }
        }
        const value = Reflect.get(target, property)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    const { post } = await session({}, { DB: db })
    const sprint = await addSprint(post)
    await env.DB.batch(
      generateNKeysBetween(null, "a0", 200).map((rank, index) =>
        env.DB.prepare(
          `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
           VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
        ).bind(index + 1, rank, sprint.id),
      ),
    )
    free = () =>
      env.DB.prepare(
        "UPDATE issue_plans SET sprint_id = NULL WHERE repo_id = 999999 AND number = 1",
      ).run()

    const full = await post("/api/plan/place", sprintPlacement("web", 9, sprint.id))

    expect(free).toBeUndefined()
    expect(full.status).toBe(400)
    expect(await full.json()).toMatchObject({ code: "sprint_full" })
  })

  it("answers 400 and changes nothing for an issue of a repository a stored sprint's board does not list", async () => {
    const { post, place } = await sprinting()
    const apiOnly = await addBoard(post, ["api"])
    const sprint = await addSprint(post, { board: apiOnly, name: "API sprint" })
    const before = await storedRows()

    // The unchanged default board, which the placement names, reads acme/web; the sprint's board
    // does not.
    const response = await place("web", 9, { toSprint: sprint.id })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: "API sprint takes only issues of its board's repositories, which leave out web",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answers 400 and changes nothing for an issue of a repository the unchanged default board does not list", async () => {
    // The unchanged default board of an organization with more than 20 repositories lists none.
    const org = planOrg()
    org.repos.push(...Array.from({ length: 18 }, (_, index) => boardRepo(`extra${index}`)))
    const { post } = await session({ orgs: [org] })
    const sprint = await addSprint(post)
    const apiOnly = await addBoard(post, ["api"])
    const before = await storedRows()

    const response = await post("/api/plan/place", {
      ...sprintPlacement("api", 1, sprint.id),
      board: apiOnly,
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: "Sprint 1 takes only issues of its board's repositories, which leave out api",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("takes a neighbour in the sprint closed within the Done window, and not one closed before", async () => {
    const { place, placed, sprint, list, within, closeIssue } = await sprinting()
    await placed(await place("api", 1, { toSprint: sprint.id }))
    await placed(await place("api", 2, { toSprint: sprint.id }))
    closeIssue("api", 1, "2026-11-06T09:00:00Z")

    await placed(
      await place("web", 9, {
        toSprint: sprint.id,
        afterKey: "acme/api#1",
        beforeKey: "acme/api#2",
      }),
    )
    expect(await list(sprint.id)).toEqual(["acme/api#1", "acme/web#9", "acme/api#2"])

    closeIssue("api", 1, "2026-10-01T09:00:00Z")
    const before = await storedRows()
    const stale = await place("web", 9, { ...within, afterKey: "acme/api#1" })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: "neighbour_moved" })
    expect(await storedRows()).toEqual(before)
  })

  it("takes a neighbour and an end of the active sprint closed since its first day", async () => {
    const { post, place, placed, sprint, list, within, closeIssue } = await sprinting()
    // Today is 2026-11-07: the sprint started 20 days ago, before the 14 days of the Done window.
    const redated = await post("/api/sprints/update", {
      org: "acme",
      sprint: sprint.id,
      version: 1,
      name: sprint.name,
      startsOn: "2026-10-18",
      endsOn: "2026-11-13",
    })
    expect(redated.status).toBe(200)
    const started = await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 2 })
    expect(started.status).toBe(200)
    await placed(await place("api", 1, { toSprint: sprint.id }))
    await placed(await place("api", 2, { toSprint: sprint.id }))
    closeIssue("api", 1, "2026-10-20T09:00:00Z")
    closeIssue("api", 2, "2026-10-20T09:00:00Z")

    await placed(await place("web", 9, { toSprint: sprint.id, afterKey: "acme/api#1" }))
    expect(await list(sprint.id)).toEqual(["acme/api#1", "acme/web#9", "acme/api#2"])

    await placed(await place("web", 9, { ...within, end: "bottom" }))
    expect(await list(sprint.id)).toEqual(["acme/api#1", "acme/api#2", "acme/web#9"])

    closeIssue("api", 1, "2026-10-17T09:00:00Z")
    const before = await storedRows()
    const stale = await place("web", 9, { ...within, afterKey: "acme/api#1" })
    expect(stale.status).toBe(409)
    expect(await storedRows()).toEqual(before)
  })

  it("keeps an issue's sprint when its points are set or its card moves on the board", async () => {
    const { post, place, placed, sprint, forgejo } = await sprinting()
    await placed(await place("api", 1, { toSprint: sprint.id }))

    const estimated = await post("/api/plan/points", {
      org: "acme",
      repo: "api",
      number: 1,
      repoId: PLAN_REPO_IDS.api,
      points: 3,
    })
    const moved = await post("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: forgejo.repoId("acme", "api"),
      number: 1,
      fromColumn: "todo",
      toColumn: "Status/Review",
      place: { _tag: "End", end: "top" },
    })

    expect((await placed(estimated)).plan.sprint).toBe(sprint.id)
    expect(moved.status).toBe(200)
    expect(((await moved.json()) as { card: Placed }).card.plan.sprint).toBe(sprint.id)
  })
})

/** A board ada adds with the given repositories, answered with its id. */
const addBoard = async (
  post: (path: string, body: unknown) => Promise<Response>,
  repos: ReadonlyArray<string>,
) => {
  const response = await post("/api/boards", { org: "acme", name: "API", repos })
  expect(response.status).toBe(200)
  return ((await response.json()) as { board: { id: string } }).board.id
}
