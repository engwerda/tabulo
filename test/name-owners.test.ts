import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { heardWrite } from "../src/client/api.ts"
import { storeBoardCard, storeSprintEnded } from "../src/client/board/board-sync.ts"
import { ownerIds } from "../src/client/board/projection.ts"
import { claimedTaken } from "../src/client/issue/preview.ts"
import { planLists, planQueryKey, sprintIssues } from "../src/client/plan/plan-view.ts"
import {
  CardUpdateResult,
  type Plan,
  type SavedBoardResult,
  type Sprint,
  SprintDeleted,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, inProgress } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// Which repository the pages take a name for once another repository takes the name of one
// renamed away, whatever issues and columns each read lists.

beforeEach(clearPlanTables)

/** The Forgejo ids of acme/api, and of acme/service, which takes api's name. */
const API = 11
const SERVICE = 12

const EMPTY = { items: [], sprints: [], unlisted: {} }

type FakeForgejo = ReturnType<typeof createFakeForgejo>

/** The Forgejo id of acme/docs, a repository no rename touches. */
const DOCS = 13

/**
 * A member of acme with the repositories api, holding `apiIssues`, service, holding
 * `serviceIssues`, and docs, with Forgejo answering `intercept` first, which may hold a request
 * until what it returned settles, and running `answered` once it answered a request.
 */
const setUp = async (setting: {
  readonly apiIssues: ReturnType<typeof boardIssue>[]
  readonly serviceIssues: ReturnType<typeof boardIssue>[]
  readonly intercept?: (forgejo: FakeForgejo, method: string, path: string) => unknown
  readonly answered?: (forgejo: FakeForgejo, method: string, path: string) => void
}) => {
  const forgejo: FakeForgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: setting.apiIssues }),
        boardRepo("service", { id: SERVICE, issues: setting.serviceIssues }),
        boardRepo("docs", { id: DOCS, issues: [boardIssue("docs", 3, { id: 3003 })] }),
      ]),
      // An organization a repository of acme may be transferred to.
      { ...acme([]), name: "globex", full_name: "Globex" },
    ],
    intercept: async (method, path) => {
      await setting.intercept?.(forgejo, method, path)
      return undefined
    },
  })
  const call = tabulo(
    async (request) => {
      const response = await forgejo.fetch(request)
      setting.answered?.(forgejo, request.method, new URL(request.url).pathname)
      return response
    },
    { clock: createFakeClock().clock },
  )
  const cookie = await signIn(call, forgejo)
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status).toBe(200)
    return (await response.json()) as A
  }
  const defaultRepos = defaultBoardRepos(call, "acme")
  /** Saves the settings of the board `id`, at `version`, to read `repos` and hide `hidden`. */
  const update = (
    id: string,
    version: number,
    name: string,
    repos: ReadonlyArray<string>,
    hidden: ReadonlyArray<string>,
  ) =>
    ok<SavedBoardResult>("/api/boards/update", {
      org: "acme",
      board: id,
      version,
      name,
      repos,
      columns: [],
      hidden,
      dropUnreadable: false,
    })
  /** A board named `name` that reads `repos` and hides `hidden`. */
  const board = async (name: string, repos: ReadonlyArray<string>, hidden: Array<string> = []) => {
    const { board: created } = await ok<SavedBoardResult>("/api/boards", {
      org: "acme",
      name,
      repos,
    })
    if (hidden.length === 0) return created.id
    await update(created.id, created.version, name, repos, hidden)
    return created.id
  }
  const sprint = async (name: string) =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints", {
        org: "acme",
        board: "default",
        name,
        startsOn: "2026-12-01",
        endsOn: "2026-12-14",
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
  /**
   * Assigns or unassigns the member to the issue `repo#number` of the repository `repoId`, and
   * answers as the page's card edit does, heard as it came (`heardWrite`).
   */
  const assign = (repo: string, repoId: number, number: number, assigned: boolean) =>
    heardWrite(client.queryClient, "acme", CardUpdateResult, async () =>
      Schema.decodeUnknownSync(CardUpdateResult)(
        await ok("/api/board/assignees", {
          org: "acme",
          repo,
          repoId,
          number,
          login: "ada",
          assigned,
        }),
      ),
    )
  const client = orgClient(call, cookie)
  /** How many issues the default board's plan shows in `id`, listed or not; null when unknown. */
  const counted = (id: number) =>
    sprintIssues(planLists(client.views().plans.get("default") ?? EMPTY), id)
  const post = (path: string, body: unknown) => postJson(call, cookie, path, body)
  return {
    forgejo,
    call,
    cookie,
    client,
    defaultRepos,
    update,
    board,
    sprint,
    place,
    assign,
    counted,
    post,
  }
}

/** The keys and repository ids of `cards` of issue `number`. */
const issuesNumbered = (
  number: number,
  cards: ReadonlyArray<{ key: string; number: number; repoId: number | null }> | undefined,
) => cards?.filter((card) => card.number === number).map((card) => [card.key, card.repoId])

describe("a name another repository took, by a read that lists none of the issues an older one does", () => {
  it("shows the older read's issue nowhere, and links no held card of it to Forgejo", async () => {
    const { forgejo, client, board } = await setUp({
      apiIssues: [boardIssue("api", 7)],
      serviceIssues: [
        boardIssue("service", 7, { id: 2007 }),
        boardIssue("service", 8, { id: 2008, labels: [inProgress] }),
      ],
    })
    // Todo shows api's Todo and hides In Progress; Doing the other way round.
    const todo = await board("Todo", ["api"], ["Status/In Progress"])
    const doing = await board("Doing", ["api"], ["todo"])
    await client.readBoard(todo)
    const held = client.views().boards.get(todo)
    expect(issuesNumbered(7, held?.cards)).toEqual([["acme/api#7", API]])
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")

    await client.readBoard(doing)

    const views = client.views()
    expect(issuesNumbered(8, views.boards.get(doing)?.cards)).toEqual([["acme/api#8", SERVICE]])
    // Doing's read reads api as service, which has a #7 of its own in a column Doing hides.
    expect(issuesNumbered(7, views.boards.get(todo)?.cards)).toEqual([])
    // A board held still while the member uses it keeps showing api's card, whose address by the
    // name now opens service's #7.
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", API)).toBe(true)
    expect(taken("acme/api", SERVICE)).toBe(false)
  })

  it("still shows it nowhere once no cached read reads the name", async () => {
    const { forgejo, client, board, update } = await setUp({
      apiIssues: [boardIssue("api", 1)],
      serviceIssues: [boardIssue("service", 2, { id: 2002 })],
    })
    const first = await board("First", ["api"])
    const second = await board("Second", ["api"])
    await client.readBoard(first)
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    const read = await client.readBoard(second)
    expect(issuesNumbered(2, client.views().boards.get(second)?.cards)).toEqual([
      ["acme/api#2", SERVICE],
    ])
    expect(issuesNumbered(1, client.views().boards.get(first)?.cards)).toEqual([])

    // Second reads docs from now on, and its read replaces the one that read api as service.
    await update(second, read.board.version, "Second", ["docs"], [])
    await client.readBoard(second)

    const views = client.views()
    expect(issuesNumbered(3, views.boards.get(second)?.cards)).toEqual([["acme/docs#3", DOCS]])
    // First's read lists api's #1 under the name service took, whose #1 its address would open.
    expect(issuesNumbered(1, views.boards.get(first)?.cards)).toEqual([])
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", API)).toBe(true)
    expect(taken("acme/api", SERVICE)).toBe(false)
  })

  it("keeps it nowhere once a read sent before that read lands after it", async () => {
    const { forgejo, client, board } = await setUp({
      apiIssues: [boardIssue("api", 1)],
      serviceIssues: [boardIssue("service", 2, { id: 2002 })],
    })
    const first = await board("First", ["api"])
    const second = await board("Second", ["api"])
    // First's read takes api as api's, and lands only after Second's read.
    await client.open({ kind: "board", board: first })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    await client.readBoard(second)

    await client.land({ kind: "board", board: first })

    const views = client.views()
    expect(issuesNumbered(1, views.boards.get(first)?.cards)).toEqual([])
    expect(issuesNumbered(2, views.boards.get(first)?.cards)).toEqual([["acme/api#2", SERVICE]])
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", API)).toBe(true)
    expect(taken("acme/api", SERVICE)).toBe(false)
  })
})

describe("a name another repository took, by an edit's answer", () => {
  it("takes the name for the answered issue's repository, whatever read it goes on", async () => {
    const { forgejo, client, board, assign } = await setUp({
      apiIssues: [boardIssue("api", 1)],
      serviceIssues: [boardIssue("service", 5, { id: 2005 })],
    })
    // Every shows every column; Doing hides Todo, where both repositories' issues are.
    const every = await board("Every", ["service", "api"])
    const doing = await board("Doing", ["service", "api"], ["todo"])
    await client.readBoard(every)
    await client.readBoard(doing)
    expect(issuesNumbered(1, client.views().boards.get(every)?.cards)).toEqual([
      ["acme/api#1", API],
    ])
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    const answer = await assign("api", SERVICE, 5, true)
    expect(answer.card).toMatchObject({ key: "acme/api#5", repoId: SERVICE })

    // Every shows the answer in Todo; Doing, which read api as api's later, hides it.
    storeBoardCard(client.queryClient, "acme", answer)

    const views = client.views()
    expect(issuesNumbered(5, views.boards.get(every)?.cards)).toEqual([["acme/api#5", SERVICE]])
    // api's #1 is under the name legacy now, which no read reads; its address by api opens
    // service's issues.
    expect(issuesNumbered(1, views.boards.get(every)?.cards)).toEqual([])
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", API)).toBe(true)
    expect(taken("acme/api", SERVICE)).toBe(false)
  })
})

describe("a plan whose sprint issue's repository gave its name to another", () => {
  it("still counts the issue once a board read lists only another number under the name", async () => {
    const { forgejo, cookie, client, defaultRepos, sprint, place, counted } = await setUp({
      apiIssues: [boardIssue("api", 7)],
      serviceIssues: [],
    })
    await defaultRepos(cookie, ["api"])
    const planned = await sprint("Sprint 1")
    await place("api", API, 7, planned.id)
    const read = await client.readPlan("default")
    expect(read.unlisted[planned.id]).toBe(0)
    expect(counted(planned.id)).toBe(1)
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    forgejo.repo("acme", "api").issues.push(
      boardIssue("api", 8, {
        id: 2008,
        repository: { id: SERVICE, name: "api", owner: "acme", full_name: "acme/api" },
      }),
    )

    await client.readBoard("default")

    const items = client.views().plans.get("default")?.items
    expect(items?.map((item) => [item.key, item.repoId])).toEqual([["acme/api#8", SERVICE]])
    // api's #7 stays in the sprint under legacy, a name the board does not read.
    expect(counted(planned.id)).toBe(1)
    await client.readPlan("default")
    expect(counted(planned.id)).toBe(1)
  })
})

describe("a plan that counted a repository's sprint issue without naming it", () => {
  it("cannot count the sprint while an answer took that issue off it under another name", async () => {
    let renaming = false
    const setting = await setUp({
      apiIssues: [boardIssue("api", 1)],
      serviceIssues: [boardIssue("service", 5)],
      intercept: (forgejo, method, path) => {
        if (renaming && `${method} ${path}` === "PATCH /api/v1/repos/acme/api/issues/5") {
          renaming = false
          forgejo.renameRepo("acme", "api", "web")
        }
      },
    })
    const { forgejo, cookie, client, defaultRepos, board, sprint, place, assign, counted } = setting
    await defaultRepos(cookie, ["api", "service"])
    const other = await board("Other", ["api"])
    const planned = await sprint("Sprint 1")
    await place("service", SERVICE, 5, planned.id)
    // The default board stops reading service, whose issue stays in the sprint.
    await defaultRepos(cookie, ["api"])
    const read = await client.readPlan("default")
    expect(read.unlisted[planned.id]).toBe(1)
    expect(counted(planned.id)).toBe(1)
    // api takes another name and service takes api's, which Other reads.
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "service", "api")
    await client.readBoard(other)
    // An edit's answer goes on the default plan's read, which reads api by name.
    storeBoardCard(client.queryClient, "acme", await assign("api", SERVICE, 5, true))
    expect(issuesNumbered(5, client.views().plans.get("default")?.items)).toEqual([
      ["acme/api#5", SERVICE],
    ])
    expect(counted(planned.id)).toBeNull()
    // service takes the name web as the next edit writes, and its answer takes the issue off the
    // default plan's read, which no read since has replaced.
    renaming = true
    const answer = await assign("api", SERVICE, 5, false)
    expect(renaming).toBe(false)
    expect(answer.card).toMatchObject({ key: "acme/web#5", repoId: SERVICE })

    storeBoardCard(client.queryClient, "acme", answer)

    expect(issuesNumbered(5, client.views().plans.get("default")?.items)).toEqual([])
    // The read counted the issue among those it leaves out, without naming it.
    expect(counted(planned.id)).toBeNull()
    await client.readPlan("default")
    expect(counted(planned.id)).toBe(1)
  })
})

describe("a repository a newer read read under another name", () => {
  it("shows its issue under no older name once the read of the newer one lists another repository", async () => {
    const { forgejo, client, board } = await setUp({
      apiIssues: [boardIssue("api", 7)],
      serviceIssues: [boardIssue("service", 8, { id: 2008 })],
    })
    const first = await board("First", ["api"])
    const second = await board("Second", ["service"])
    await client.readBoard(first)
    // api takes the name service, which Second reads.
    forgejo.renameRepo("acme", "service", "legacy")
    forgejo.renameRepo("acme", "api", "service")
    await client.readBoard(second)
    expect(issuesNumbered(7, client.views().boards.get(second)?.cards)).toEqual([
      ["acme/service#7", API],
    ])
    expect(issuesNumbered(7, client.views().boards.get(first)?.cards)).toEqual([])
    // api takes the name core, and the first service takes its name back.
    forgejo.renameRepo("acme", "service", "core")
    forgejo.renameRepo("acme", "legacy", "service")

    // Second's read, which replaces the only one that lists api's #7 under service, lists none.
    await client.readBoard(second)

    const views = client.views()
    expect(issuesNumbered(8, views.boards.get(second)?.cards)).toEqual([
      ["acme/service#8", SERVICE],
    ])
    // First's read lists api's #7 under the name api had before it took service.
    expect(issuesNumbered(7, views.boards.get(first)?.cards)).toEqual([])
    expect(issuesNumbered(7, views.boards.get(second)?.cards)).toEqual([])
  })

  it("shows its other issues under no older name once an edit's answer names one under a newer", async () => {
    const { forgejo, client, board, assign } = await setUp({
      apiIssues: [boardIssue("api", 7), boardIssue("api", 8)],
      serviceIssues: [],
    })
    const first = await board("First", ["api"])
    await client.readBoard(first)
    expect(issuesNumbered(7, client.views().boards.get(first)?.cards)).toEqual([
      ["acme/api#7", API],
    ])
    forgejo.renameRepo("acme", "service", "legacy")
    forgejo.renameRepo("acme", "api", "service")
    const answer = await assign("service", API, 8, true)
    expect(answer.card).toMatchObject({ key: "acme/service#8", repoId: API })

    storeBoardCard(client.queryClient, "acme", answer)

    // First reads api, a name its repository had before; its next read lists none of its issues.
    const views = client.views()
    expect(issuesNumbered(8, views.boards.get(first)?.cards)).toEqual([])
    expect(issuesNumbered(7, views.boards.get(first)?.cards)).toEqual([])
  })
})

describe("a repository an edit's answer names under another organization", () => {
  it("shows none of its issues under its old name until a newer read lists them there", async () => {
    const { forgejo, client, board, assign } = await setUp({
      apiIssues: [boardIssue("api", 1), boardIssue("api", 2)],
      serviceIssues: [boardIssue("service", 2, { id: 2002 })],
    })
    const every = await board("Every", ["api"])
    await client.readBoard(every)
    await client.readPlan(every)
    expect(issuesNumbered(2, client.views().boards.get(every)?.cards)).toEqual([
      ["acme/api#2", API],
    ])
    forgejo.transferRepo("acme", "api", "globex")
    const answer = await assign("api", API, 1, true)
    expect(answer.card).toMatchObject({ key: "globex/api#1", repoId: API })

    storeBoardCard(client.queryClient, "acme", answer)

    // api has no name in acme now, so Every's reads list its #2 under a name it no longer has.
    let views = client.views()
    expect(issuesNumbered(2, views.boards.get(every)?.cards)).toEqual([])
    expect(issuesNumbered(2, views.plans.get(every)?.items)).toEqual([])
    expect(issuesNumbered(1, views.boards.get(every)?.cards)).toEqual([])
    // The answer gives globex's name to no repository of acme.
    expect(ownerIds("acme", views.owners, "acme/api")).toEqual([API])
    // service takes the name api, which no read has read since.
    forgejo.renameRepo("acme", "service", "api")
    expect(issuesNumbered(2, client.views().boards.get(every)?.cards)).toEqual([])

    // api comes back to acme, and service gives the name up, which a newer read of Every reads.
    forgejo.renameRepo("acme", "api", "service")
    forgejo.transferRepo("globex", "api", "acme")
    await client.readBoard(every)

    views = client.views()
    expect(issuesNumbered(2, views.boards.get(every)?.cards)).toEqual([["acme/api#2", API]])
    expect(issuesNumbered(2, views.plans.get(every)?.items)).toEqual([["acme/api#2", API]])
  })
})

describe("a sprint deletion whose answer names two repositories under one name", () => {
  it("takes the name for neither, links neither under it, and returns each issue to the backlog by its identity", async () => {
    let deleting = false
    const checked = deferred()
    const setting = await setUp({
      apiIssues: [boardIssue("api", 7)],
      serviceIssues: [boardIssue("service", 7, { id: 2007 })],
      // The deletion reads api's repository only once it read service's issue under service.
      intercept: async (_, method, path) => {
        if (deleting && `${method} ${path}` === `GET /api/v1/repositories/${API}`) {
          await checked.promise
        }
      },
      // Then service takes another name, and api takes service's.
      answered: (forgejo, method, path) => {
        if (deleting && `${method} ${path}` === "GET /api/v1/repos/acme/service/issues/7") {
          deleting = false
          forgejo.renameRepo("acme", "service", "legacy")
          forgejo.renameRepo("acme", "api", "service")
          checked.resolve()
        }
      },
    })
    const { cookie, client, defaultRepos, sprint, place, post } = setting
    await defaultRepos(cookie, ["api", "service"])
    const planned = await sprint("Sprint 1")
    await place("api", API, 7, planned.id)
    await place("service", SERVICE, 7, planned.id)
    const before = await client.readPlan("default")
    expect(issuesNumbered(7, before.items)).toEqual([
      ["acme/api#7", API],
      ["acme/service#7", SERVICE],
    ])
    deleting = true
    // The page hears the answer as it comes (`heardWrite`), after a read of the default board, sent
    // before it came, read service as api's.
    const answer = await heardWrite(client.queryClient, "acme", SprintDeleted, async () => {
      const response = await post("/api/sprints/delete", {
        org: "acme",
        sprint: planned.id,
        version: planned.version,
      })
      expect(response.status).toBe(200)
      const json = await response.json()
      await client.readBoard("default")
      return Schema.decodeUnknownSync(SprintDeleted)(json)
    })
    expect(deleting).toBe(false)
    // The answer names both issues under service, api's last.
    expect(answer.returned.map((each) => [each.key, each.repoId])).toEqual([
      ["acme/service#7", API],
      ["acme/service#7", SERVICE],
    ])

    storeSprintEnded(
      client.queryClient,
      "acme",
      { _tag: "SprintDelete", org: "acme", board: "default", sprint: planned.id, version: 1 },
      answer,
    )

    const views = client.views()
    expect(issuesNumbered(7, views.boards.get("default")?.cards)).toEqual([["acme/service#7", API]])
    // The answer, newer than the board read, names both under service: a link to service may open
    // either, so it opens neither until a newer read says which has it.
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/service", API)).toBe(true)
    expect(taken("acme/service", SERVICE)).toBe(true)
    // The plan read before the deletion lists api's #7 under api, and the answer names it under
    // service, which it names service's #7 under too.
    const cached = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(cached?.items.map((item) => [item.key, item.repoId, item.plan?.sprint])).toEqual([
      ["acme/api#7", API, null],
      ["acme/service#7", SERVICE, null],
    ])

    await client.readBoard("default")

    expect(taken("acme/service", API)).toBe(false)
    expect(taken("acme/service", SERVICE)).toBe(true)
  })
})

describe("a write's answer and a read sent after it came", () => {
  it("takes the name as of the read, though the answer is stored after it", async () => {
    const { forgejo, client, board, assign } = await setUp({
      apiIssues: [boardIssue("api", 1)],
      serviceIssues: [boardIssue("service", 5, { id: 2005 })],
    })
    const every = await board("Every", ["api"])
    await client.readBoard(every)
    const answer = await assign("api", API, 1, true)
    expect(answer.card).toMatchObject({ key: "acme/api#1", repoId: API })
    // Then service takes the name api, which a read of Every, sent after the answer came, reads.
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    await client.readBoard(every)

    storeBoardCard(client.queryClient, "acme", answer)

    const views = client.views()
    expect(issuesNumbered(5, views.boards.get(every)?.cards)).toEqual([["acme/api#5", SERVICE]])
    expect(issuesNumbered(1, views.boards.get(every)?.cards)).toEqual([])
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", SERVICE)).toBe(false)
    expect(taken("acme/api", API)).toBe(true)
  })
})

describe("a sprint deletion whose answer leaves out an issue a cache has in the sprint", () => {
  it("takes the name as the reads it makes once its answer came read it", async () => {
    const { forgejo, call, cookie, defaultRepos, sprint, place, post } = await setUp({
      apiIssues: [boardIssue("api", 1), boardIssue("api", 2)],
      serviceIssues: [boardIssue("service", 5, { id: 2005 })],
    })
    await defaultRepos(cookie, ["api"])
    const planned = await sprint("Sprint 1")
    await place("api", API, 1, planned.id)
    await place("api", API, 2, planned.id)
    let renaming = false
    const client = orgClient(call, cookie, "acme", {
      // Once the server answered the deletion, service takes the name api.
      answered: () => {
        if (!renaming) return
        renaming = false
        forgejo.renameRepo("acme", "api", "legacy")
        forgejo.renameRepo("acme", "service", "api")
      },
    })
    await client.readBoard("default")
    await client.readPlan("default")
    // Someone else returns api's #2 to the backlog, which the deletion's answer then leaves out.
    const returned = await post("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      repoId: API,
      from: [stay(planned.id, 1)],
      toSprint: null,
      place: { _tag: "End", end: "bottom" },
    })
    expect(returned.status).toBe(200)
    renaming = true
    client.changeSprint("default", planned.id, "SprintDelete")

    const deleted = await client.step()

    expect(renaming).toBe(false)
    expect(deleted).toMatchObject({
      status: "fulfilled",
      value: { returned: [expect.objectContaining({ key: "acme/api#1", repoId: API })] },
    })
    // The board and plan, read again once the answer came, read api as service's.
    const views = client.views()
    expect(issuesNumbered(5, views.boards.get("default")?.cards)).toEqual([["acme/api#5", SERVICE]])
    expect(issuesNumbered(5, views.plans.get("default")?.items)).toEqual([["acme/api#5", SERVICE]])
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", SERVICE)).toBe(false)
    expect(taken("acme/api", API)).toBe(true)
  })
})

describe("two reads on their way together that read one name as two repositories", () => {
  it("overlap, though the one sent later lists no issue under the name", async () => {
    const { forgejo, call, cookie, board } = await setUp({
      apiIssues: [boardIssue("api", 7)],
      serviceIssues: [boardIssue("service", 7, { id: 2007 })],
    })
    // Every shows every column; Doing hides Todo, where both repositories' issues are.
    const every = await board("Every", ["api"])
    const doing = await board("Doing", ["api"], ["todo"])
    const reached = deferred()
    const release = deferred()
    const doingAnswered = deferred()
    let holding = true
    const client = orgClient(async (path, init) => {
      if (holding && path === `/api/board?org=acme&board=${every}`) {
        holding = false
        reached.resolve()
        await release.promise
      }
      const response = await call(path, init)
      if (path === `/api/board?org=acme&board=${doing}`) doingAnswered.resolve()
      return response
    }, cookie)
    const everyBoard = { kind: "board", board: every } as const
    const doingBoard = { kind: "board", board: doing } as const
    // Every's read is sent first and reaches the worker last.
    const everyOpened = client.open(everyBoard)
    await reached.promise
    // Doing's read, sent after it, reads api as api's.
    const doingOpened = client.open(doingBoard)
    await doingAnswered.promise
    // Then service takes the name api, and Every's read lists service's #7 under it.
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    release.resolve()
    await Promise.all([everyOpened, doingOpened])
    await client.land(doingBoard)
    await client.land(everyBoard)

    // Either may have reached the worker last: the page reads both again, one after the other.
    expect(client.reading()).toEqual([everyBoard])
    await client.land(everyBoard)
    expect(client.reading()).toEqual([doingBoard])
    await client.landAll()
    expect(client.reading()).toEqual([])
    expect(issuesNumbered(7, client.views().boards.get(every)?.cards)).toEqual([
      ["acme/api#7", SERVICE],
    ])
    client.close(everyBoard)
    client.close(doingBoard)
  })
})
