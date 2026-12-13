import { beforeEach, describe, expect, it } from "vitest"
import { planLists, planQueryKey, sprintIssues } from "../src/client/plan/plan-view.ts"
import type { Plan, SavedBoardResult, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// What a plan counts in its sprints once another repository takes the name of one its board reads,
// with no write of the member's between the reads.

beforeEach(clearPlanTables)

/** The Forgejo ids of acme/api, of the other repository, which takes api's name later, and of a third. */
const API = 11
const OTHER = 12
const THIRD = 13

const EMPTY = { items: [], sprints: [], unlisted: {} }

/**
 * A member of acme whose default board reads `repos`, with the repositories `api`, holding
 * `apiIssues`, `other` of id OTHER, holding `otherIssues`, and `more`, and a board Other that reads
 * `otherRepos`. `place` puts an issue in a sprint of the default board.
 */
const setUp = async (setting: {
  readonly other: string
  readonly apiIssues: ReturnType<typeof boardIssue>[]
  readonly otherIssues: ReturnType<typeof boardIssue>[]
  readonly more?: ReadonlyArray<ReturnType<typeof boardRepo>>
  readonly repos: ReadonlyArray<string>
  readonly otherRepos: ReadonlyArray<string>
}) => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: setting.apiIssues }),
        boardRepo(setting.other, { id: OTHER, issues: setting.otherIssues }),
        ...(setting.more ?? []),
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
  const defaultRepos = defaultBoardRepos(call, "acme")
  await defaultRepos(cookie, setting.repos)
  const other = (
    await ok<SavedBoardResult>("/api/boards", {
      org: "acme",
      name: "Other",
      repos: setting.otherRepos,
    })
  ).board.id
  const sprint = async (name: string, startsOn: string, endsOn: string) =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints", {
        org: "acme",
        board: "default",
        name,
        startsOn,
        endsOn,
      })
    ).sprint
  const place = (repo: string, repoId: number, number: number, toSprint: number) =>
    ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo,
      number,
      repoId,
      from: [stay(null, 0)],
      toSprint,
      place: { _tag: "End", end: "bottom" },
    })
  const start = (started: Sprint) =>
    ok("/api/sprints/start", { org: "acme", sprint: started.id, version: started.version })
  const client = orgClient(call, cookie)
  /** How many issues the plan of `board` shows in `id`, listed or not; null when it cannot say. */
  const counted = (board: string, id: number) =>
    sprintIssues(planLists(client.views().plans.get(board) ?? EMPTY), id)
  return { forgejo, cookie, client, other, defaultRepos, sprint, place, start, counted }
}

describe("a plan whose sprint holds an issue of a repository its board does not read", () => {
  it("still counts the sprint when its board's repository takes another name it reads, or one gets a new issue", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "service",
      apiIssues: [boardIssue("api", 7)],
      otherIssues: [],
      more: [boardRepo("legacy", { id: THIRD, issues: [boardIssue("legacy", 5)] })],
      repos: ["api", "service", "legacy"],
      otherRepos: ["service"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("api", API, 7, planned.id)
    await place("legacy", THIRD, 5, planned.id)
    await defaultRepos(cookie, ["api", "service"])
    await client.readPlan("default")
    expect(counted("default", planned.id)).toBe(2)
    // service, which the plan's read lists no issue of, gets an issue without a plan.
    forgejo.repo("acme", "service").issues.push(
      boardIssue("service", 9, {
        repository: { id: OTHER, name: "service", owner: "acme", full_name: "acme/service" },
      }),
    )
    await client.readBoard(other)
    expect(sevens(client.views().plans.get("default")?.items)).toEqual([API])
    expect(counted("default", planned.id)).toBe(2)
    // api takes the name service, which the board reads too: the plan's read lists its issue.
    forgejo.renameRepo("acme", "service", "core")
    forgejo.renameRepo("acme", "api", "service")

    await client.readBoard(other)

    const items = client.views().plans.get("default")?.items
    expect(items?.map((item) => [item.key, item.repoId])).toEqual([["acme/service#7", API]])
    expect(counted("default", planned.id)).toBe(2)
  })

  it("cannot count the sprint once that repository takes the name of one its board reads", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "legacy",
      apiIssues: [boardIssue("api", 1)],
      otherIssues: [boardIssue("legacy", 5)],
      repos: ["api", "legacy"],
      otherRepos: ["api"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("legacy", OTHER, 5, planned.id)
    // The default board stops reading legacy, whose issue stays in its sprint.
    await defaultRepos(cookie, ["api"])
    const read = await client.readPlan("default")
    expect(read.unlisted[planned.id]).toBe(1)
    expect(counted("default", planned.id)).toBe(1)
    // api takes another name, and legacy takes api's, which the board Other reads.
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "legacy", "api")

    await client.readBoard(other)

    const items = client.views().plans.get("default")?.items
    expect(items?.map((item) => [item.key, item.repoId])).toContainEqual(["acme/api#5", OTHER])
    // The plan's read counted legacy's issue among those it leaves out, and the page cannot tell
    // that the issue it lists under api now is that one.
    expect(counted("default", planned.id)).toBeNull()
    await client.readPlan("default")
    expect(counted("default", planned.id)).toBe(1)
  })

  it("cannot count the sprint once an answer stores that repository's issue under the name", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "legacy",
      apiIssues: [boardIssue("api", 1)],
      otherIssues: [boardIssue("legacy", 5)],
      repos: ["api", "legacy"],
      otherRepos: ["api"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("legacy", OTHER, 5, planned.id)
    await defaultRepos(cookie, ["api"])
    await client.readPlan("default")
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "legacy", "api")
    await client.readBoard(other)
    client.move(other, {
      key: "acme/api#5",
      toColumn: "Status/In Progress",
      target: { _tag: "End", end: "top" },
    })

    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    // The answer goes on the default plan's read, which now lists api's issues of two repositories.
    const read = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(read?.items.map((item) => [item.key, item.repoId])).toEqual(
      expect.arrayContaining([
        ["acme/api#1", API],
        ["acme/api#5", OTHER],
      ]),
    )
    expect(counted("default", planned.id)).toBeNull()
  })
})

/** The repository ids of the issues #7 among `cards`. */
const sevens = (cards: ReadonlyArray<{ number: number; repoId: number | null }> | undefined) =>
  cards?.filter((card) => card.number === 7).map((card) => card.repoId)
