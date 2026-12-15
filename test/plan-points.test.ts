import { beforeEach, describe, expect, it } from "vitest"
import type { CardPlan, PlanItem, PlanResult } from "../src/shared/api.ts"
import { compareCardOrder } from "../src/shared/card-order.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"
import { boardIssue, boardRepo } from "./fixtures.ts"
import {
  backlogPlacement,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
  planOrg,
  recordingDb,
  renamedBetweenReads,
  saveDefault,
  session,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

/**
 * A session whose `estimate` sets the points of `repo#number`, as ada unless told otherwise, and
 * whose D1 records the SQL of every statement it prepares in `statements`.
 */
const estimating = async () => {
  const org = planOrg()
  org.repos.push(
    boardRepo("old", { archived: true, issues: [boardIssue("old", 7, { title: "Frozen" })] }),
  )
  const statements: Array<string> = []
  const context = await session({ orgs: [org] }, { DB: recordingDb(statements) })
  /**
   * The Forgejo id of `repo`, named in any case: planOrg's, or the one Forgejo gave the issue's.
   */
  const idOf = (repo: string, number: number) =>
    PLAN_REPO_IDS[repo.toLowerCase()] ??
    context.forgejo.issue("acme", repo.toLowerCase(), number)?.repository.id
  const estimate = (repo: string, number: number, points: unknown, cookie = context.cookies.ada) =>
    context.post(
      "/api/plan/points",
      { org: "acme", repo, number, repoId: idOf(repo, number), points },
      cookie,
    )
  const answered = async (response: Response) => {
    expect(response.status).toBe(200)
    return (await response.json()) as PlanResult
  }
  const placed = async (repo: string, number: number) => {
    const response = await context.post("/api/plan/place", backlogPlacement(repo, number))
    return ((await answered(response)).plan as CardPlan).rank
  }
  /** The plan as ada reads it: each item's plan by key, and the backlog in plan order. */
  const read = async () => {
    const answer = await plan(await context.get("/api/plan?org=acme"))
    return {
      plans: new Map(answer.items.map((item: PlanItem) => [item.key, item.plan])),
      backlog: answer.items
        .filter((item) => item.plan !== null)
        .sort(compareCardOrder)
        .map((item) => item.key),
    }
  }
  return { ...context, estimate, answered, placed, read, statements }
}

describe("POST /api/plan/points", () => {
  it("gives a New issue a plan with its points in the backlog, after every other plan", async () => {
    const { estimate, answered, placed, read } = await estimating()
    await placed("api", 1)
    await placed("api", 2)

    const answer = await answered(await estimate("web", 9, 5))

    expect(answer).toEqual({
      key: "acme/web#9",
      repoId: expect.any(Number),
      number: 9,
      plan: {
        rank: expect.any(String),
        sprint: null,
        points: 5,
        epic: null,
        listChanges: 0,
        revision: 1,
      },
    })
    const { plans, backlog } = await read()
    expect(backlog).toEqual(["acme/api#1", "acme/api#2", "acme/web#9"])
    expect(plans.get("acme/web#9")).toEqual(answer.plan)
  })

  it("ranks a New issue it estimates after the plans the user cannot see", async () => {
    const { estimate, answered, placed, read, cookies } = await estimating()
    await placed("api", 1)
    const hidden = await placed("secret", 4)

    // Grace cannot read acme/secret, whose plan is the organization's last.
    const answer = await answered(await estimate("web", 9, 2, cookies.grace))

    expect((answer.plan as CardPlan).rank > hidden).toBe(true)
    expect((await read()).backlog).toEqual(["acme/api#1", "acme/secret#4", "acme/web#9"])
  })

  it("changes the points of a planned issue and keeps its rank and place", async () => {
    const { estimate, answered, placed, read } = await estimating()
    const rank = await placed("api", 1)
    await placed("api", 2)

    const answer = await answered(await estimate("api", 1, 3))

    expect(answer).toEqual({
      key: "acme/api#1",
      repoId: expect.any(Number),
      number: 1,
      // Placed, then estimated: the second write of the plan.
      plan: { rank, sprint: null, points: 3, epic: null, listChanges: 0, revision: 2 },
    })
    expect((await read()).backlog).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("clears the points of a planned issue, which stays in the backlog", async () => {
    const { estimate, answered, placed, read } = await estimating()
    const rank = await placed("api", 1)
    await answered(await estimate("api", 1, 8))

    const answer = await answered(await estimate("api", 1, null))

    expect(answer).toEqual({
      key: "acme/api#1",
      repoId: expect.any(Number),
      number: 1,
      // Placed, estimated, then cleared: the third write of the plan.
      plan: { rank, sprint: null, points: null, epic: null, listChanges: 0, revision: 3 },
    })
    expect((await read()).plans.get("acme/api#1")).toEqual(answer.plan)
  })

  it("reads the rank a new plan gets only for an estimate, never to clear one", async () => {
    const { estimate, answered, placed, statements } = await estimating()
    await placed("api", 1)

    statements.length = 0
    await answered(await estimate("api", 1, null))
    await answered(await estimate("web", 9, null))
    expect(statements).not.toContain(PLAN_SQL["read-last-rank"])
    expect(statements.filter((sql) => sql === PLAN_SQL["plan-points-clear"])).toHaveLength(2)

    statements.length = 0
    await answered(await estimate("web", 9, 5))
    expect(statements).toContain(PLAN_SQL["read-last-rank"])
  })

  it("leaves an issue without a plan New when its points are cleared", async () => {
    const { estimate, answered, read } = await estimating()
    const before = await storedRows()

    const answer = await answered(await estimate("web", 9, null))

    expect(answer).toEqual({ key: "acme/web#9", repoId: expect.any(Number), number: 9, plan: null })
    expect(await storedRows()).toEqual(before)
    expect((await read()).plans.get("acme/web#9")).toBeNull()
  })

  it("takes 0 and 100 points", async () => {
    const { estimate, answered } = await estimating()

    expect((await answered(await estimate("api", 1, 0))).plan?.points).toBe(0)
    expect((await answered(await estimate("api", 1, 100))).plan?.points).toBe(100)
  })

  it("answers the issue's key in the case Forgejo names it", async () => {
    const { estimate, answered } = await estimating()

    expect((await answered(await estimate("WEB", 9, 1))).key).toBe("acme/web#9")
  })

  it.each([
    ["101", 101],
    ["-1", -1],
    ["2.5", 2.5],
    ['"5"', "5"],
    ["no points", undefined],
  ])("refuses %s points with 400 and changes nothing", async (_, points) => {
    const { estimate } = await estimating()
    const before = await storedRows()

    const response = await estimate("api", 1, points)

    expect(response.status).toBe(400)
    expect(await storedRows()).toEqual(before)
  })

  it.each([
    ["a non-member", "api", 1, "linus", 403],
    ["an archived repository", "old", 7, "ada", 403],
    ["a pull request", "api", 5, "ada", 400],
    ["an issue the user cannot read", "secret", 4, "grace", 404],
    ["an issue Forgejo does not have", "api", 99, "ada", 404],
    ["a repository name that is not one", "api#1", 1, "ada", 400],
  ] as const)("refuses %s and changes nothing", async (_, repo, number, user, status) => {
    const { estimate, cookies } = await estimating()
    const before = await storedRows()

    const response = await estimate(repo, number, 3, cookies[user])

    expect(response.status).toBe(status)
    expect(await storedRows()).toEqual(before)
  })

  it("refuses a non-member before reading the issue", async () => {
    const { estimate, cookies, forgejo } = await estimating()

    const response = await estimate("api", 1, 3, cookies.linus)

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: "Only members of acme can change its plans" })
    expect(forgejo.requests.map(({ path }) => path)).not.toContain(
      "/api/v1/repos/acme/api/issues/1",
    )
  })

  it("estimates an issue of a repository no board shows, since it names no board", async () => {
    const { estimate, answered, post } = await estimating()
    await saveDefault(post, ["api"])

    const answer = await answered(await estimate("web", 9, 5))

    expect(answer.plan?.points).toBe(5)
  })
})

describe("an estimate and the board", () => {
  it("keeps its points when the card moves on the board", async () => {
    const { estimate, answered, placed, post, get, forgejo } = await estimating()
    await placed("api", 2)
    await answered(await estimate("api", 1, 3))

    const moved = await post("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: forgejo.repoId("acme", "api"),
      number: 1,
      fromColumn: "todo",
      toColumn: "Status/In Progress",
      place: {
        _tag: "Between",
        afterKey: null,
        beforeKey: "acme/api#2",
        beforeRepoId: forgejo.repoId("acme", "api"),
      },
    })

    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({
      card: { key: "acme/api#1", column: "Status/In Progress", plan: { points: 3 } },
      orderSaved: true,
    })
    const answer = await plan(await get("/api/plan?org=acme"))
    expect(answer.items.find((item) => item.key === "acme/api#1")?.plan?.points).toBe(3)
  })

  it("shows on the card of the board's read", async () => {
    const { estimate, answered, get } = await estimating()
    await answered(await estimate("web", 9, 13))

    const response = await get("/api/board?org=acme")

    const board = (await response.json()) as { cards: ReadonlyArray<PlanItem> }
    expect(board.cards.find((card) => card.key === "acme/web#9")?.plan?.points).toBe(13)
  })
})

describe("an estimate of a renamed repository's issue", () => {
  it("answers 409 off_board to the old name and writes nothing", async () => {
    const { estimate, forgejo } = await estimating()
    forgejo.renameRepo("acme", "web", "site")
    const before = await storedRows()

    const response = await estimate("web", 9, 3)

    expect(response.status).toBe(409)
    // An estimate names no board, so the answer says what happened to the repository.
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "web was renamed or transferred",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answers 409 off_board when the repository is renamed between its reads, and writes nothing", async () => {
    const { post, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues/9", [
      ["web", "site"],
    ])
    const before = await storedRows()
    rename()

    const response = await post("/api/plan/points", {
      org: "acme",
      repo: "web",
      number: 9,
      repoId: PLAN_REPO_IDS.web,
      points: 3,
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "web was renamed or transferred",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answers 409 issue_replaced when another repository took the name since the member saw the issue, and writes nothing", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, forgejo, cookies } = await session({ orgs: [org] })
    expect((await post("/api/plan/place", backlogPlacement("web", 9), cookies.grace)).status).toBe(
      200,
    )
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await storedRows()

    const response = await post("/api/plan/points", {
      org: "acme",
      repo: "web",
      number: 9,
      repoId: PLAN_REPO_IDS.web,
      points: 3,
    })

    expect(response.status).toBe(409)
    expect(((await response.json()) as { code: string }).code).toBe("issue_replaced")
    expect(await storedRows()).toEqual(before)
  })

  it("answers 409 issue_replaced, not 404, when the repository that took the name has no such issue", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next"))
    const { post, forgejo } = await session({ orgs: [org] })
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await storedRows()

    const response = await post("/api/plan/points", {
      org: "acme",
      repo: "web",
      number: 9,
      repoId: PLAN_REPO_IDS.web,
      points: 3,
    })

    expect(response.status).toBe(409)
    expect(((await response.json()) as { code: string }).code).toBe("issue_replaced")
    expect(await storedRows()).toEqual(before)
  })

  it("answers 404 when another repository takes the name between its reads, and writes nothing", async () => {
    const { post, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues/9")
    const before = await storedRows()
    rename()

    const response = await post("/api/plan/points", {
      org: "acme",
      repo: "web",
      number: 9,
      repoId: PLAN_REPO_IDS.web,
      points: 3,
    })

    expect(response.status).toBe(404)
    expect(await storedRows()).toEqual(before)
  })
})
