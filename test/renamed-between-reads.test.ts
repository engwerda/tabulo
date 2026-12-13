import { beforeEach, describe, expect, it } from "vitest"
import type { ShownCard } from "../src/client/board/board-view.ts"
import { planLists, sprintIssues } from "../src/client/plan/plan-view.ts"
import type { SavedBoardResult, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// What the pages show of an issue that one board's read lists under its repository's old name and
// a later read of another board lists under the new one, with no write of the member's between.

beforeEach(clearPlanTables)

/** The Forgejo ids of acme/api, whose issues #7 and #8 the boards list, and of acme/service. */
const API = 11
const SERVICE = 12

/**
 * A member of acme whose default board reads api, with issue #7 in its sprint, whose board Both
 * reads api and service, with issue #8 in its sprint, and whose board Service reads service. The
 * client reads the default board and Both, each with its plan; then service takes another name and
 * api takes service's, and `readService` reads Service and its plan.
 */
const setUp = async () => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 7), boardIssue("api", 8)] }),
        boardRepo("service", { id: SERVICE }),
      ]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status).toBe(200)
    return (await response.json()) as A
  }
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const board = async (name: string, repos: ReadonlyArray<string>) =>
    (await ok<SavedBoardResult>("/api/boards", { org: "acme", name, repos })).board.id
  const both = await board("Both", ["api", "service"])
  const service = await board("Service", ["service"])
  /** A sprint of `board` that holds api's issue `number`. */
  const sprintOf = async (board: string, number: number) => {
    const { sprint } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board,
      name: "Sprint 1",
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
    })
    await ok("/api/plan/place", {
      org: "acme",
      board,
      repo: "api",
      number,
      repoId: API,
      from: [stay(null, 0)],
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    return sprint.id
  }
  const sprints = { own: await sprintOf("default", 7), both: await sprintOf(both, 8) }
  const client = orgClient(call, cookie)
  for (const id of ["default", both]) {
    await client.readBoard(id)
    await client.readPlan(id)
  }
  forgejo.renameRepo("acme", "service", "legacy")
  forgejo.renameRepo("acme", "api", "service")
  const readService = async () => {
    await client.readBoard(service)
    await client.readPlan(service)
  }
  /** How many issues the plan of `board` shows in `sprint`, listed or not. */
  const counted = (board: string, sprint: number) =>
    sprintIssues(planLists(client.views().plans.get(board) ?? EMPTY), sprint)
  return { client, both, service, sprints, readService, counted }
}

const EMPTY = { items: [], sprints: [], unlisted: {} }

/** The keys of the cards of issue `number` among `cards`. */
const keysOf = (number: number, cards: ReadonlyArray<ShownCard> | undefined) =>
  cards?.filter((card) => card.number === number).map((card) => card.key)

const sevens = (cards: ReadonlyArray<ShownCard> | undefined) => keysOf(7, cards)

describe("an issue a later read of another board lists under its repository's new name", () => {
  it("shows once, under the new name, on a board and plan whose older read lists the old one", async () => {
    const { client, both, service, sprints, readService, counted } = await setUp()
    expect(sevens(client.views().boards.get(both)?.cards)).toEqual(["acme/api#7"])
    expect(counted(both, sprints.both)).toBe(1)

    await readService()

    const views = client.views()
    expect(sevens(views.boards.get(service)?.cards)).toEqual(["acme/service#7"])
    expect(sevens(views.boards.get(both)?.cards)).toEqual(["acme/service#7"])
    expect(sevens(views.plans.get(both)?.items)).toEqual(["acme/service#7"])
    // Both's sprint lists its issue under the new name, which it counts once.
    expect(keysOf(8, views.plans.get(both)?.items)).toEqual(["acme/service#8"])
    expect(counted(both, sprints.both)).toBe(1)
  })

  it("leaves a board and plan that read only the old name, and still counts it in its sprint", async () => {
    const { client, sprints, readService, counted } = await setUp()
    expect(sevens(client.views().plans.get("default")?.items)).toEqual(["acme/api#7"])
    expect(counted("default", sprints.own)).toBe(1)

    await readService()

    const views = client.views()
    expect(sevens(views.boards.get("default")?.cards)).toEqual([])
    expect(sevens(views.plans.get("default")?.items)).toEqual([])
    expect(counted("default", sprints.own)).toBe(1)
  })
})
