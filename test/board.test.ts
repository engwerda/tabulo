import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { composerRepo, creatableRepos } from "../src/client/board/board-view.ts"
import { repositoryLinks } from "../src/client/palette/repositories.ts"
import {
  Board,
  type BoardColumn,
  type CardLabel,
  type CardPlan,
  chipLabels,
  OrgRepo,
  type Plan,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import {
  createFakeForgejo,
  type FakeForgejoFixtures,
  type FakeRepo,
  FORGEJO_URL,
} from "./fake-forgejo.ts"
import {
  acme,
  ada,
  backlog,
  boardIssue,
  boardRepo,
  bug,
  grace,
  highPriority,
  inProgress,
  issueComment,
  label,
  milestone,
  outsider,
  repoLabel,
  retired,
  review,
  testRepoId,
} from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"

type Card = {
  key: string
  column: string
  plan: CardPlan | null
  labels: Array<CardLabel>
  readOnlyReason: string | null
}
type BoardBody = {
  viewerCanArrange: boolean
  columns: Array<{ key: string }>
  cards: Array<Card>
  failedRepos: Array<unknown>
  readRepos: Array<unknown>
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM sprints"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

const boardOrg = () =>
  acme([
    boardRepo("api", {
      issues: [
        boardIssue("api", 1, { title: "Plain open issue" }),
        boardIssue("api", 2, {
          title: "Retry failed webhooks",
          labels: [inProgress, bug],
          assignees: [{ id: 7, login: "ada", full_name: "Ada Lovelace", avatar_url: "" }],
          comments: 4,
          updated_at: "2026-11-06T10:00:00Z",
        }),
        boardIssue("api", 3, {
          title: "Closed three days ago",
          state: "closed",
          labels: [review],
          closed_at: "2026-11-04T09:00:00Z",
          updated_at: "2026-11-04T09:00:00Z",
        }),
        boardIssue("api", 4, {
          title: "Closed a month ago, commented on yesterday",
          state: "closed",
          closed_at: "2026-10-08T09:00:00Z",
          updated_at: "2026-11-06T09:00:00Z",
        }),
        boardIssue("api", 5, {
          title: "A pull request",
          pull_request: { merged: false, draft: false, html_url: "" },
        }),
        boardIssue("api", 6, { title: "High priority, no status", labels: [highPriority] }),
      ],
    }),
    boardRepo("web", {
      writers: ["grace"],
      issues: [
        boardIssue("web", 9, {
          title: "Dark mode toggle",
          labels: [review],
          user: { id: 9, login: "grace" },
          assignees: [
            {
              id: 9,
              login: "grace",
              full_name: "Grace Hopper",
              avatar_url: "https://forgejo.example/avatars/grace",
            },
          ],
          milestone: { id: 3, title: "1.0", state: "open" },
        }),
      ],
    }),
  ])

describe("GET /api/board", () => {
  it("places issues in columns from their status label, state, and close date", async () => {
    // A page size of 2 makes Tabulo follow Forgejo's pagination to see every issue.
    const forgejo = createFakeForgejo({ orgs: [boardOrg()], maxPageSize: 2 })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)

    const response = await call("/api/board?org=acme", { headers: { cookie } })

    expect(response.status).toBe(200)
    const board = (await response.json()) as BoardBody
    expect(board.columns).toEqual([
      { _tag: "Todo", key: "todo", title: "Todo" },
      {
        _tag: "Status",
        key: "Status/Backlog",
        title: "Backlog",
        label: { id: 10, name: "Status/Backlog", color: "#c5def5", exclusive: true },
      },
      {
        _tag: "Status",
        key: "Status/In Progress",
        title: "In Progress",
        label: { id: 11, name: "Status/In Progress", color: "#fbca04", exclusive: true },
      },
      {
        _tag: "Status",
        key: "Status/Review",
        title: "Review",
        label: { id: 12, name: "Status/Review", color: "#5319e7", exclusive: true },
      },
      { _tag: "Done", key: "done", title: "Done" },
    ])
    expect(board.failedRepos).toEqual([])
    expect([...board.cards].sort((a, b) => (a.key < b.key ? -1 : 1))).toEqual([
      {
        key: "acme/api#1",
        repo: "api",
        repoId: expect.any(Number),
        number: 1,
        title: "Plain open issue",
        url: "https://forgejo.example/acme/api/issues/1",
        state: "open",
        labels: [],
        assignees: [],
        milestone: null,
        author: { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
        comments: 0,
        createdAt: "2026-10-01T08:00:00Z",
        updatedAt: "2026-11-01T08:00:00Z",
        closedAt: null,
        column: "todo",
        plan: null,
        readOnlyReason: null,
      },
      {
        key: "acme/api#2",
        repo: "api",
        repoId: expect.any(Number),
        number: 2,
        title: "Retry failed webhooks",
        url: "https://forgejo.example/acme/api/issues/2",
        state: "open",
        // Every label in Forgejo's order, each with whose it is and whether it names a column.
        labels: [
          {
            id: inProgress.id,
            name: "Status/In Progress",
            color: "#fbca04",
            exclusive: true,
            org: true,
            column: true,
          },
          {
            id: 20,
            name: "Kind/Bug",
            color: "#d73a4a",
            exclusive: false,
            org: true,
            column: false,
          },
        ],
        assignees: [{ login: "ada", avatarUrl: "" }],
        milestone: null,
        author: { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
        comments: 4,
        createdAt: "2026-10-01T08:00:00Z",
        updatedAt: "2026-11-06T10:00:00Z",
        closedAt: null,
        column: "Status/In Progress",
        plan: null,
        readOnlyReason: null,
      },
      expect.objectContaining({
        key: "acme/api#3",
        state: "closed",
        closedAt: "2026-11-04T09:00:00Z",
        column: "done",
      }),
      expect.objectContaining({
        key: "acme/api#6",
        labels: [
          {
            id: 21,
            name: "Priority/High",
            color: "#b60205",
            exclusive: true,
            org: true,
            column: false,
          },
        ],
        column: "todo",
      }),
      {
        key: "acme/web#9",
        repo: "web",
        repoId: expect.any(Number),
        number: 9,
        title: "Dark mode toggle",
        url: "https://forgejo.example/acme/web/issues/9",
        state: "open",
        labels: [
          {
            id: review.id,
            name: "Status/Review",
            color: "#5319e7",
            exclusive: true,
            org: true,
            column: true,
          },
        ],
        assignees: [{ login: "grace", avatarUrl: "https://forgejo.example/avatars/grace" }],
        milestone: "1.0",
        author: { login: "grace", avatarUrl: "https://forgejo.example/avatars/grace" },
        comments: 0,
        createdAt: "2026-10-01T08:00:00Z",
        updatedAt: "2026-11-01T08:00:00Z",
        closedAt: null,
        column: "Status/Review",
        plan: null,
        readOnlyReason: null,
      },
    ])
  })

  it("answers each Status column's label as exclusive as Forgejo has it, and lays no column out of a label that is not", async () => {
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)
    const reviewLabel = async () => {
      const response = await call("/api/board?org=acme", { headers: { cookie } })
      expect(response.status).toBe(200)
      const { allColumns } = (await response.json()) as { allColumns: Array<BoardColumn> }
      const column = allColumns.find((each) => each.key === review.name)
      return column?._tag === "Status" ? column.label : undefined
    }

    forgejo.setLabelExclusive("acme", review.id, false)
    expect(await reviewLabel()).toBeUndefined()
    forgejo.setLabelExclusive("acme", review.id, true)
    expect(await reviewLabel()).toEqual({
      id: review.id,
      name: review.name,
      color: "#5319e7",
      exclusive: true,
    })
  })

  it("follows every page when Forgejo leaves out X-Total-Count", async () => {
    // Pages of 2 are below the 50 Tabulo asks for, as with a low MAX_RESPONSE_ITEMS.
    const forgejo = createFakeForgejo({ orgs: [boardOrg()], maxPageSize: 2, omitTotalCount: true })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)

    const response = await call("/api/board?org=acme", { headers: { cookie } })

    const board = (await response.json()) as BoardBody
    expect(board.columns.map((column) => column.key)).toContain("Status/Review")
    expect(board.cards.map((card) => card.key).sort()).toEqual([
      "acme/api#1",
      "acme/api#2",
      "acme/api#3",
      "acme/api#6",
      "acme/web#9",
    ])
  })

  describe("when an issue changes state between two pages of a listing", () => {
    const listingRead = (
      method: string,
      path: string,
      query: URLSearchParams,
      state: string,
      page: number,
    ) =>
      method === "GET" &&
      path === "/api/v1/repos/acme/api/issues" &&
      query.get("state") === state &&
      query.get("page") === String(page)

    /**
     * `count` issues of `api`, of which `closed` are closed, and the repositories `others`, on
     * pages of `pageSize`. Each read of page `changeAt` of api's `state` listing first runs the
     * next of `changes`.
     */
    const shiftingBoard = async ({
      closed = [],
      state = "open",
      count = 5,
      pageSize = 2,
      changeAt = 2,
      omitTotalCount = false,
      others = [],
      intercept = () => undefined,
    }: {
      readonly closed?: ReadonlyArray<number>
      readonly state?: "open" | "closed"
      readonly count?: number
      readonly pageSize?: number
      readonly changeAt?: number
      readonly omitTotalCount?: boolean
      readonly others?: ReadonlyArray<FakeRepo>
      readonly intercept?: FakeForgejoFixtures["intercept"]
    }) => {
      const issues = Array.from({ length: count }, (_, index) => index + 1).map((number) =>
        boardIssue(
          "api",
          number,
          closed.includes(number)
            ? {
                state: "closed",
                closed_at: "2026-11-06T09:00:00Z",
                updated_at: "2026-11-06T09:00:00Z",
              }
            : {},
        ),
      )
      const changes: Array<() => void> = []
      const forgejo = createFakeForgejo({
        orgs: [acme([boardRepo("api", { issues }), ...others])],
        maxPageSize: pageSize,
        omitTotalCount,
        intercept: (method, path, query) => {
          if (listingRead(method, path, query, state, changeAt)) changes.shift()?.()
          return intercept(method, path, query)
        },
      })
      const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
      const cookie = await signIn(call, forgejo)
      const read = async (board?: string) => {
        const query = board === undefined ? "" : `&board=${board}`
        const response = await call(`/api/board?org=acme${query}`, { headers: { cookie } })
        expect(response.status).toBe(200)
        return (await response.json()) as BoardBody
      }
      const save = async (repos: ReadonlyArray<string>) => {
        const response = await postJson(call, cookie, "/api/boards", {
          org: "acme",
          name: "Saved",
          repos,
        })
        expect(response.status).toBe(200)
        return ((await response.json()) as { board: { id: string } }).board.id
      }
      return { forgejo, changes, read, save }
    }

    const setState =
      (issue: { state: string; closed_at: string | null; updated_at: string }) =>
      (state: "open" | "closed") => {
        issue.state = state
        issue.closed_at = state === "closed" ? "2026-11-07T09:00:00Z" : null
        issue.updated_at = "2026-11-07T09:00:00Z"
      }

    it("lists each issue that stays open when an earlier one closes", async () => {
      const { forgejo, changes, read } = await shiftingBoard({})
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("closed"))

      const board = await read()

      expect(board.failedRepos).toEqual([])
      expect(board.cards.map((card) => [card.key, card.column])).toEqual(
        expect.arrayContaining([
          ["acme/api#2", "todo"],
          ["acme/api#3", "todo"],
          ["acme/api#4", "todo"],
          ["acme/api#5", "todo"],
        ]),
      )
      expect(board.cards.find((card) => card.key === "acme/api#1")?.column).toBe("done")
      expect(board.cards).toHaveLength(5)
    })

    it.each([
      { header: "with X-Total-Count", omitTotalCount: false },
      // Only the issue that the second page repeats shows that the pages shifted.
      { header: "without X-Total-Count", omitTotalCount: true },
    ])("lists each issue once when an earlier one reopens, $header", async ({ omitTotalCount }) => {
      const { forgejo, changes, read } = await shiftingBoard({ closed: [1], omitTotalCount })
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("open"))

      const board = await read()

      expect(board.failedRepos).toEqual([])
      expect(board.cards.map((card) => card.key).sort()).toEqual([
        "acme/api#1",
        "acme/api#2",
        "acme/api#3",
        "acme/api#4",
        "acme/api#5",
      ])
      expect(board.cards.every((card) => card.column === "todo")).toBe(true)
    })

    it("gives the second read of a listing its own 100 pages", async () => {
      // One issue a page: the first read takes 50 pages before the change shows, and the second 51,
      // more than 100 together.
      const { forgejo, changes, read } = await shiftingBoard({
        count: 52,
        pageSize: 1,
        changeAt: 50,
      })
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("closed"))

      const board = await read()

      expect(board.failedRepos).toEqual([])
      expect(board.cards.filter((card) => card.column === "todo")).toHaveLength(51)
      expect(board.cards.find((card) => card.key === "acme/api#1")?.column).toBe("done")
    })

    it("stops reading a listing at the page that shows it changed", async () => {
      // On Workers Free a request takes one of 50 subrequests, which the second read needs.
      const { forgejo, changes, read } = await shiftingBoard({ count: 25, pageSize: 1 })
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("closed"))
      const asked = forgejo.requests.length

      const board = await read()

      expect(board.cards.filter((card) => card.column === "todo")).toHaveLength(24)
      const pages = forgejo.requests
        .slice(asked)
        .filter(
          ({ path, query }) =>
            path === "/api/v1/repos/acme/api/issues" && query.get("state") === "open",
        )
        .map(({ query }) => Number(query.get("page")))
      expect(pages).toEqual([1, 2, ...Array.from({ length: 24 }, (_, index) => index + 1)])
    })

    it("stops reading the other listing too once one shows a change", async () => {
      // Three open issues, 25 closed in the Done window, and #29, closed before it, which reopens:
      // only the open listing changes, and the closed one's other pages would be read for nothing.
      const { forgejo, changes, read } = await shiftingBoard({
        count: 29,
        closed: Array.from({ length: 25 }, (_, index) => index + 4),
        pageSize: 1,
      })
      const old = forgejo.issue("acme", "api", 29)
      if (old === undefined) throw new Error("no api#29")
      old.state = "closed"
      old.closed_at = "2025-01-06T09:00:00Z"
      old.updated_at = "2025-01-06T09:00:00Z"
      changes.push(() => setState(old)("open"))
      const asked = forgejo.requests.length

      const board = await read()

      expect(board.failedRepos).toEqual([])
      expect(board.cards.filter((card) => card.column === "todo")).toHaveLength(4)
      expect(board.cards.filter((card) => card.column === "done")).toHaveLength(25)
      const listings = forgejo.requests
        .slice(asked)
        .filter(({ path }) => path === "/api/v1/repos/acme/api/issues")
      const reads = listings.flatMap(({ query }, index) =>
        query.get("state") === "open" && query.get("page") === "1" ? [index] : [],
      )
      expect(reads).toHaveLength(2)
      const firstClosedPages = listings
        .slice(0, reads[1])
        .filter(({ query }) => query.get("state") === "closed")
      expect(firstClosedPages.length).toBeLessThanOrEqual(3)
    })

    it("lists each closed issue once when one reopens between the closed listing's pages", async () => {
      const { forgejo, changes, read } = await shiftingBoard({
        closed: [1, 2, 3, 4, 5],
        state: "closed",
      })
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("open"))

      const board = await read()

      expect(board.failedRepos).toEqual([])
      expect(board.cards.map((card) => [card.key, card.column]).sort()).toEqual([
        ["acme/api#1", "todo"],
        ["acme/api#2", "done"],
        ["acme/api#3", "done"],
        ["acme/api#4", "done"],
        ["acme/api#5", "done"],
      ])
    })

    it("fails the repository when its issues change again while Tabulo reads them again", async () => {
      const { forgejo, changes, read } = await shiftingBoard({})
      const [first, second] = [1, 2].map((number) => forgejo.issue("acme", "api", number))
      if (first === undefined || second === undefined) throw new Error("no api#1 or api#2")
      changes.push(
        () => setState(first)("closed"),
        () => setState(second)("closed"),
      )

      const board = await read()

      expect(board.failedRepos).toEqual([
        expect.objectContaining({ repo: "api", message: expect.stringContaining("changed") }),
      ])
      expect(board.cards).toEqual([])
    })

    it("reads a repository whose issues changed again only after the board's others", async () => {
      // The second read cannot then take the Forgejo requests another repository's read needs.
      const web = boardRepo("web", {
        issues: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((number) => boardIssue("web", number)),
      })
      const { forgejo, changes, read } = await shiftingBoard({ others: [web] })
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("closed"))
      const asked = forgejo.requests.length

      const board = await read()

      expect(board.failedRepos).toEqual([])
      expect(board.cards.filter((card) => card.key.startsWith("acme/web#"))).toHaveLength(9)
      const requests = forgejo.requests.slice(asked)
      const openListings = requests.flatMap(({ path, query }, index) =>
        path === "/api/v1/repos/acme/api/issues" &&
        query.get("state") === "open" &&
        query.get("page") === "1"
          ? [index]
          : [],
      )
      expect(openListings).toHaveLength(2)
      expect(
        requests.findLastIndex(({ path }) => path.startsWith("/api/v1/repos/acme/web")),
      ).toBeLessThan(openListings[1] ?? -1)
      // The second read takes the repository's own read from the first.
      expect(requests.filter(({ path }) => path === "/api/v1/repos/acme/api")).toHaveLength(1)
    })

    it("reads the organization's repositories before a changed repository's second read", async () => {
      // web's own read fails, so whether the user can read it takes the organization's listing,
      // which the second read must not take the requests of.
      const web = boardRepo("web", { issues: [boardIssue("web", 1)] })
      const { forgejo, changes, read, save } = await shiftingBoard({
        others: [web],
        intercept: (method, path) =>
          method === "GET" && path === "/api/v1/repos/acme/web"
            ? new Response("{}", { status: 500 })
            : undefined,
      })
      const board = await save(["api", "web"])
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("closed"))
      const asked = forgejo.requests.length

      const answer = await read(board)

      expect(answer.failedRepos).toEqual([expect.objectContaining({ repo: "web" })])
      expect(answer.cards.filter((card) => card.column === "todo")).toHaveLength(4)
      const requests = forgejo.requests.slice(asked)
      const orgListing = requests.findIndex(({ path }) => path === "/api/v1/orgs/acme/repos")
      const secondRead = requests.findLastIndex(
        ({ path, query }) =>
          path === "/api/v1/repos/acme/api/issues" &&
          query.get("state") === "open" &&
          query.get("page") === "1",
      )
      expect(orgListing).toBeGreaterThan(-1)
      expect(orgListing).toBeLessThan(secondRead)
    })

    it("fails only the changed repository when its second read fails", async () => {
      // Every request from api's second read on fails, as on Workers once the subrequests run out.
      // A saved board reads the organization's repositories only when a repository's own read
      // fails, and the second read must not make that read, whose failure fails the board.
      const web = boardRepo("web", { issues: [boardIssue("web", 1)] })
      let reading = false
      const apiReads = { repo: 0, openFirstPage: 0 }
      const { forgejo, changes, read, save } = await shiftingBoard({
        others: [web],
        intercept: (method, path, query) => {
          if (!reading || method !== "GET") return undefined
          if (path === "/api/v1/repos/acme/api") apiReads.repo += 1
          if (
            path === "/api/v1/repos/acme/api/issues" &&
            query.get("state") === "open" &&
            query.get("page") === "1"
          ) {
            apiReads.openFirstPage += 1
          }
          return apiReads.repo > 1 || apiReads.openFirstPage > 1
            ? new Response("{}", { status: 500 })
            : undefined
        },
      })
      const board = await save(["api", "web"])
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => setState(first)("closed"))
      const asked = forgejo.requests.length
      reading = true

      const answer = await read(board)

      expect(answer.failedRepos).toEqual([expect.objectContaining({ repo: "api" })])
      expect(answer.cards.map((card) => card.key)).toEqual(["acme/web#1"])
      expect(apiReads.openFirstPage).toBe(2)
      expect(forgejo.requests.slice(asked).map(({ path }) => path)).not.toContain(
        "/api/v1/orgs/acme/repos",
      )
    })

    it("leaves out a repository renamed while its listing was read, and the name it took", async () => {
      // big keeps the second of two reads at a time busy until api's read has ended, so web is
      // read after the renames, which come between two pages of api's open listing.
      const big = boardRepo("big", {
        issues: Array.from({ length: 12 }, (_, index) => boardIssue("big", index + 1)),
      })
      const web = boardRepo("web", { issues: [boardIssue("web", 1)] })
      const { forgejo, changes, read, save } = await shiftingBoard({ others: [big, web] })
      const board = await save(["api", "big", "web"])
      changes.push(() => {
        forgejo.renameRepo("acme", "web", "legacy")
        forgejo.renameRepo("acme", "api", "web")
      })

      const answer = await read(board)

      expect(changes).toEqual([])
      expect(answer.failedRepos).toEqual([])
      expect(answer.cards.map((card) => card.key.split("#")[0])).toEqual(Array(12).fill("acme/big"))
    })

    it("leaves out a changed repository and another name that its own read answered once renamed", async () => {
      // big keeps the second of two reads at a time busy until api's first read has ended, so web
      // is read after the renames and api only again after that.
      const big = boardRepo("big", {
        issues: Array.from({ length: 12 }, (_, index) => boardIssue("big", index + 1)),
      })
      const web = boardRepo("web", { issues: [boardIssue("web", 1)] })
      let renames = () => {}
      const { forgejo, changes, read, save } = await shiftingBoard({
        others: [big, web],
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/web") renames()
          return undefined
        },
      })
      const board = await save(["api", "big", "web"])
      const first = forgejo.issue("acme", "api", 1)
      if (first === undefined) throw new Error("no api#1")
      changes.push(() => {
        setState(first)("closed")
        renames = () => {
          renames = () => {}
          forgejo.renameRepo("acme", "web", "legacy")
          forgejo.renameRepo("acme", "api", "web")
        }
      })
      const asked = forgejo.requests.length

      const answer = await read(board)

      expect(answer.failedRepos).toEqual([])
      expect(answer.cards.map((card) => card.key.split("#")[0])).toEqual(Array(12).fill("acme/big"))
      // Left out either way, api is not read again, which would take requests others may need.
      const apiFirstPages = forgejo.requests
        .slice(asked)
        .filter(
          ({ path, query }) =>
            path === "/api/v1/repos/acme/api/issues" &&
            query.get("state") === "open" &&
            query.get("page") === "1",
        )
      expect(apiFirstPages).toHaveLength(1)
    })
  })

  it("answers 503 rather than build columns from part of the labels", async () => {
    // At two labels a page, 201 labels need more than the 100 pages one label read may take.
    const org = boardOrg()
    org.labels = [
      ...org.labels,
      ...Array.from({ length: 201 - org.labels.length }, (_, i) =>
        label(1000 + i, `Area/${i}`, "ededed", false),
      ),
    ]
    const { forgejo, call, cookie, move } = await boardSession({ orgs: [org], maxPageSize: 2 })
    const tooManyPages = {
      error: "Too many Forgejo pages for one request; choose fewer repositories",
      code: "page_budget_exhausted",
    }

    const board = await call("/api/board?org=acme", { headers: { cookie } })
    expect(board.status).toBe(503)
    expect(await board.json()).toEqual(tooManyPages)

    const moved = await move({ repo: "api", number: 1, toColumn: "Status/Review" })
    expect(moved.status).toBe(503)
    expect(await moved.json()).toEqual(tooManyPages)
    expect(writes(forgejo)).toEqual([])
  })

  it("orders columns as BOARD_COLUMNS says and puts unlisted status labels before Done", async () => {
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(forgejo.fetch, {
      clock: createFakeClock().clock,
      vars: {
        BOARD_COLUMNS: "Status/Review, Todo, Status/Retired, Status/In Progress",
        BOARD_DONE_DAYS: "2",
      },
    })
    const cookie = await signIn(call, forgejo)

    const response = await call("/api/board?org=acme", { headers: { cookie } })

    const board = (await response.json()) as BoardBody
    expect(board.columns.map((column) => column.key)).toEqual([
      "Status/Review",
      "todo",
      "Status/In Progress",
      "Status/Backlog",
      "done",
    ])
    // Closed three days ago is outside a two-day window.
    expect(board.cards.map((card) => card.key)).not.toContain("acme/api#3")
    const closedListing = forgejo.requests.find(
      (r) => r.path === "/api/v1/repos/acme/api/issues" && r.query.get("state") === "closed",
    )
    expect(closedListing?.query.get("since")).toBe("2026-11-05T09:00:00.000Z")
    expect(closedListing?.query.get("type")).toBe("issues")
  })

  it("treats any label named like a status column as that column, and other scope labels as chips, answering every label in Forgejo's order with whose it is and whether it names a column", async () => {
    const repoReview = repoLabel("api", 30, "Status/Review", "00aabb", true)
    const abandoned = repoLabel("api", 31, "Status/Abandoned", "999999", true)
    const org = boardOrg()
    org.labels = [...org.labels, retired]
    org.repos = [
      boardRepo("api", {
        labels: [repoReview, abandoned],
        issues: [
          boardIssue("api", 7, { labels: [repoReview, bug] }),
          boardIssue("api", 8, { labels: [abandoned] }),
          boardIssue("api", 9, { labels: [retired] }),
        ],
      }),
    ]
    const forgejo = createFakeForgejo({ orgs: [org] })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)

    const response = await call("/api/board?org=acme", { headers: { cookie } })

    const board = (await response.json()) as BoardBody
    expect(board.columns.map((column) => column.key)).toEqual([
      "todo",
      "Status/Backlog",
      "Status/In Progress",
      "Status/Review",
      "done",
    ])
    const summary = board.cards
      .map((card) => ({
        key: card.key,
        column: card.column,
        labels: card.labels.map(({ name, exclusive, org, column }) => ({
          name,
          exclusive,
          org,
          column,
        })),
        chips: chipLabels(card.labels).map((label) => label.name),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : 1))
    // The repository's Review names the organization's column by its name; its Abandoned names
    // none, and the organization's archived Retired is no column's.
    expect(summary).toEqual([
      {
        key: "acme/api#7",
        column: "Status/Review",
        labels: [
          { name: "Status/Review", exclusive: true, org: false, column: true },
          { name: "Kind/Bug", exclusive: false, org: true, column: false },
        ],
        chips: ["Kind/Bug"],
      },
      {
        key: "acme/api#8",
        column: "todo",
        labels: [{ name: "Status/Abandoned", exclusive: true, org: false, column: false }],
        chips: ["Status/Abandoned"],
      },
      {
        key: "acme/api#9",
        column: "todo",
        labels: [{ name: "Status/Retired", exclusive: true, org: true, column: false }],
        chips: ["Status/Retired"],
      },
    ])
  })

  it("reports a repository whose issues fail to load and still shows the others", async () => {
    const org = boardOrg()
    org.repos.push(boardRepo("docs", { failIssueListing: true }))
    const forgejo = createFakeForgejo({ orgs: [org] })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)
    await defaultBoardRepos(call, "acme")(cookie, ["docs", "web"])

    const response = await call("/api/board?org=acme", { headers: { cookie } })

    expect(response.status).toBe(200)
    const board = (await response.json()) as BoardBody
    expect(board.failedRepos).toEqual([
      { repo: "docs", message: "Forgejo had a problem (HTTP 500); try again in a moment" },
    ])
    expect(board.cards.map((card) => card.key)).toEqual(["acme/web#9"])
    // It names by name and id only the repositories whose issues it listed.
    expect(board.readRepos).toEqual([{ repo: "web", repoId: forgejo.repoId("acme", "web") }])
  })

  it.each([
    ["open issues", { state: "open" }, "Too many open issues for Tabulo to read in one request"],
    [
      "recently closed issues",
      { state: "closed", closed_at: "2026-11-05T00:00:00Z", updated_at: "2026-11-05T00:00:00Z" },
      "Too many recently closed issues for Tabulo to read in one request",
    ],
  ] as const)(
    "names a repository with too many %s as failed and shows none of its cards",
    async (_, fields, message) => {
      // At two issues a page, 201 issues need more than the 100 pages one listing may take. Part of
      // them would show the others as moved or closed on every page of the member's.
      const org = boardOrg()
      org.repos.push(
        boardRepo("huge", {
          issues: Array.from({ length: 201 }, (_, index) =>
            boardIssue("huge", index + 1, { ...fields }),
          ),
        }),
      )
      const forgejo = createFakeForgejo({ orgs: [org], maxPageSize: 2 })
      const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
      const cookie = await signIn(call, forgejo)
      await defaultBoardRepos(call, "acme")(cookie, ["huge", "web"])

      const response = await call("/api/board?org=acme", { headers: { cookie } })

      expect(response.status).toBe(200)
      const board = (await response.json()) as BoardBody
      expect(board.failedRepos).toEqual([{ repo: "huge", message }])
      expect(board.cards.map((card) => card.key)).toEqual(["acme/web#9"])
    },
  )

  it("finds the organization whatever the case of its name", async () => {
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)

    const response = await call("/api/board?org=ACME", { headers: { cookie } })

    const board = (await response.json()) as BoardBody & { org: string }
    expect(board.org).toBe("acme")
    expect(board.cards.map((card) => card.key)).toContain("acme/web#9")
  })

  it("answers every card with its repository's id, and the client refuses a card without one", async () => {
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)

    const response = await call("/api/board?org=acme", { headers: { cookie } })

    const json = (await response.json()) as { readonly cards: ReadonlyArray<object> }
    const board = Schema.decodeUnknownSync(Board)(json)
    expect(board.cards.length).toBeGreaterThan(0)
    const [first, ...rest] = json.cards
    const { repoId: _, ...withoutId } = first as { readonly repoId: unknown }
    for (const card of [withoutId, { ...first, repoId: null }]) {
      expect(() => Schema.decodeUnknownSync(Board)({ ...json, cards: [card, ...rest] })).toThrow(
        /repoId/,
      )
    }
  })

  it.each([
    ["no org", "/api/board"],
    ["a slash in the org", "/api/board?org=acme%2Fapi"],
  ])("answers 400 to a board request with %s", async (_, path) => {
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(forgejo.fetch)
    const cookie = await signIn(call, forgejo)

    const response = await call(path, { headers: { cookie } })

    expect(response.status).toBe(400)
    expect(forgejo.requests.filter((r) => r.path.startsWith("/api/v1/orgs"))).toEqual([])
  })
})

describe("GET /api/orgs", () => {
  it("lists the organizations the user belongs to and their repositories", async () => {
    const other = { ...acme([]), name: "globex", full_name: "Globex", members: ["grace"] }
    const forgejo = createFakeForgejo({ orgs: [boardOrg(), other], otherUsers: [grace] })
    const call = tabulo(forgejo.fetch)
    const cookie = await signIn(call, forgejo)

    const orgs = await call("/api/orgs", { headers: { cookie } })
    const repos = await call("/api/orgs/acme/repos", { headers: { cookie } })

    expect(await orgs.json()).toEqual([
      {
        name: "acme",
        fullName: "Acme Corporation",
        avatarUrl: "https://forgejo.example/avatars/acme",
      },
    ])
    const repoId = (name: string) => forgejo.repoId("acme", name)
    expect(await repos.json()).toEqual([
      { name: "api", fullName: "acme/api", repoId: repoId("api"), private: true, archived: false },
      { name: "web", fullName: "acme/web", repoId: repoId("web"), private: true, archived: false },
    ])
  })

  it("names each repository by the id a rename keeps", async () => {
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(forgejo.fetch)
    const cookie = await signIn(call, forgejo)
    const api = forgejo.repoId("acme", "api")
    forgejo.renameRepo("acme", "api", "service")

    const repos = await call("/api/orgs/acme/repos", { headers: { cookie } })

    expect(api).toEqual(expect.any(Number))
    expect(await repos.json()).toEqual([
      expect.objectContaining({ name: "service", fullName: "acme/service", repoId: api }),
      expect.objectContaining({ name: "web", repoId: forgejo.repoId("acme", "web") }),
    ])
  })
})

describe("GET /api/orgs/:org/repos", () => {
  // Forgejo pages the listing, so a read across a rename between two pages lists a repository
  // under its old name and its new, or one name for two repositories.
  const acrossRename =
    (
      forgejo: ReturnType<typeof createFakeForgejo>,
      extra: (repos: Array<ListedRepo>) => ListedRepo,
    ) =>
    async (request: Request) => {
      const response = await forgejo.fetch(request)
      if (new URL(request.url).pathname !== "/api/v1/orgs/acme/repos") return response
      const repos = (await response.json()) as Array<ListedRepo>
      const all = [...repos, extra(repos)]
      return Response.json(all, { headers: { "x-total-count": String(all.length) } })
    }
  type ListedRepo = { readonly id: number; readonly name: string; readonly full_name: string }
  const named = (repos: ReadonlyArray<ListedRepo>, name: string) => {
    const repo = repos.find((each) => each.name === name)
    if (repo === undefined) throw new Error(`no ${name}`)
    return repo
  }

  it.each([
    [
      "one repository under two names",
      (repos: Array<ListedRepo>) => ({
        ...named(repos, "api"),
        name: "service",
        full_name: "acme/service",
      }),
    ],
    [
      "one name for two repositories",
      (repos: Array<ListedRepo>) => ({
        ...named(repos, "web"),
        id: 99,
        name: "API",
        full_name: "acme/API",
      }),
    ],
  ])("answers every repository of %s, and no page offers one so named", async (_, extra) => {
    // Round 111: an answer that left them out gave the pages no sign that api's name or id was
    // another's, so the composer sent a remembered api's new issue to web, and the palette linked
    // api under a name another repository has.
    const forgejo = createFakeForgejo({ orgs: [boardOrg()] })
    const call = tabulo(acrossRename(forgejo, extra))
    const cookie = await signIn(call, forgejo)

    const repos = await call("/api/orgs/acme/repos", { headers: { cookie } })

    const listing = Schema.decodeUnknownSync(Schema.Array(OrgRepo))(await repos.json())
    expect(listing).toHaveLength(3)
    const listed = (name: string) => {
      const repoId = forgejo.repoId("acme", name)
      if (repoId === undefined) throw new Error(`no ${name}`)
      return { name, repoId }
    }
    const [api, web] = [listed("api"), listed("web")]
    const board = {
      board: {
        id: "k3x9q2m7",
        name: "Design",
        repos: ["api", "web"],
        unreadableRepos: 0,
        columns: [],
        hidden: [],
        version: 1,
      },
      failedRepos: [],
    }
    const creatable = creatableRepos(board, listing)
    expect(creatable).toEqual([web])
    expect(composerRepo(creatable, api, null, listing)).toBeUndefined()
    expect(composerRepo(creatable, null, api, listing)).toBeUndefined()
    expect(composerRepo(creatable, null, null, listing)).toEqual(web)
    const commands = repositoryLinks(listing, FORGEJO_URL, (page) => page.url)
    expect(commands.map(({ repo }) => repo.name)).toEqual(["web"])
  })
})

const writes = (forgejo: ReturnType<typeof createFakeForgejo>) =>
  forgejo.requests
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/v1/"))
    .map((r) => ({ method: r.method, path: r.path, body: r.json }))

const planRows = async () =>
  (
    await env.DB.prepare(
      "SELECT org, repo_id, number, rank, sprint_id, updated_at, updated_by FROM issue_plans ORDER BY repo_id, number",
    ).all()
  ).results

const BOARD_COLUMN_LABELS = [backlog.name, inProgress.name, review.name]

type MoveBody = {
  repo: string
  /** The repository's Forgejo id; by default the one that has the name now. */
  repoId?: number
  number: number
  fromColumn?: string
  toColumn: string
  board?: string
  /** Between these planned cards; with neither, `end` or `rank` names the place. */
  afterKey?: string | null
  beforeKey?: string | null
  /**
   * The repository id the member saw each neighbour with; by default the one that has its key's
   * repository name now.
   */
  afterRepoId?: number
  beforeRepoId?: number
  /** An end of the column; the bottom when nothing else names the place. */
  end?: "top" | "bottom"
  rank?: string
}

/**
 * The place a move body names, as the request carries it, each neighbour with its repository id or
 * else the one `shownWith` gives its key.
 */
const placeOf = (
  { afterKey = null, beforeKey = null, afterRepoId, beforeRepoId, end, rank }: MoveBody,
  shownWith: (key: string) => number,
) =>
  rank !== undefined
    ? { _tag: "Rank", rank }
    : afterKey !== null || beforeKey !== null
      ? {
          _tag: "Between",
          afterKey,
          beforeKey,
          ...(afterKey === null ? {} : { afterRepoId: afterRepoId ?? shownWith(afterKey) }),
          ...(beforeKey === null ? {} : { beforeRepoId: beforeRepoId ?? shownWith(beforeKey) }),
        }
      : { _tag: "End", end: end ?? "bottom" }

const boardSession = async (
  overrides: Parameters<typeof createFakeForgejo>[0] = {},
  vars: Partial<Env> = {},
) => {
  const forgejo = createFakeForgejo({
    orgs: [boardOrg()],
    otherUsers: [grace, outsider],
    ...overrides,
  })
  const clock = createFakeClock()
  const call = tabulo(forgejo.fetch, { clock: clock.clock, vars })
  const cookie = await signIn(call, forgejo)
  // Unless a test says otherwise, the client saw the card where Forgejo has it now.
  const columnInForgejo = (repo: string, number: number) => {
    const issue = forgejo.issue("acme", repo, number)
    if (issue === undefined || issue.state === "closed") return "done"
    return issue.labels.find((label) => BOARD_COLUMN_LABELS.includes(label.name))?.name ?? "todo"
  }
  // Unless a test says otherwise, the client acted on the repository that has the name now; a name
  // no repository has gets an id no repository has.
  const actedOn = (repo: string) => forgejo.repoId("acme", repo) ?? 999_999
  const move = (body: MoveBody, as = cookie) =>
    call("/api/board/move", {
      method: "POST",
      headers: {
        cookie: as,
        origin: "https://tabulo.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        org: "acme",
        board: body.board ?? "default",
        repo: body.repo,
        repoId: body.repoId ?? actedOn(body.repo),
        number: body.number,
        fromColumn: body.fromColumn ?? columnInForgejo(body.repo, body.number),
        toColumn: body.toColumn,
        place: placeOf(body, (key) => actedOn(key.slice(key.indexOf("/") + 1, key.indexOf("#")))),
      }),
    })
  const setRepos = defaultBoardRepos(call, "acme")
  let boardRepos: string | undefined
  const board = async (as = cookie, repos?: string) => {
    if (repos !== undefined && repos !== boardRepos) {
      await setRepos(cookie, repos.split(","))
      boardRepos = repos
    }
    return (await (
      await call("/api/board?org=acme", { headers: { cookie: as } })
    ).json()) as BoardBody
  }
  const post = (path: string, body: unknown, as = cookie) =>
    call(path, {
      method: "POST",
      headers: {
        cookie: as,
        origin: "https://tabulo.example",
        "content-type": "application/json",
      },
      body: JSON.stringify(withRepoId(path, body)),
    })
  /**
   * A card edit, comment, or new issue names the repository's id the client acted on, unless it
   * says one.
   */
  const withRepoId = (path: string, body: unknown) => {
    if (!NAMES_REPO_ID.has(path) || typeof body !== "object" || body === null) return body
    const fields = body as { repo?: unknown; repoId?: unknown }
    return "repoId" in fields || typeof fields.repo !== "string"
      ? body
      : { ...body, repoId: actedOn(fields.repo) }
  }
  return { forgejo, clock, call, cookie, move, board, post, actedOn }
}

const NAMES_REPO_ID = new Set([
  "/api/board/assignees",
  "/api/board/labels",
  "/api/board/milestone",
  "/api/board/comment",
  "/api/board/issues",
])

const labelNames = (issue: { labels: ReadonlyArray<{ name: string }> } | undefined) =>
  issue?.labels.map((label) => label.name).sort()

describe("POST /api/board/move", () => {
  it.each([
    ["a status and a plain label", 2, ["Kind/Bug", "Status/Review"]],
    ["an exclusive label of another scope", 6, ["Priority/High", "Status/Review"]],
  ])(
    "moving an issue with %s to a status column adds only the target label",
    async (_, number, labels) => {
      const { forgejo, move } = await boardSession()

      const response = await move({
        repo: "api",
        number,
        toColumn: "Status/Review",
      })

      expect(response.status).toBe(200)
      expect(writes(forgejo)).toEqual([
        {
          method: "POST",
          path: `/api/v1/repos/acme/api/issues/${number}/labels`,
          body: { labels: [12] },
        },
      ])
      expect(labelNames(forgejo.issue("acme", "api", number))).toEqual(labels)
      expect(await response.json()).toMatchObject({
        card: {
          key: `acme/api#${number}`,
          column: "Status/Review",
          state: "open",
        },
      })
    },
  )

  it("keeps a label added in Forgejo between Tabulo's read and its write", async () => {
    let added = false
    const { forgejo, move } = await boardSession({
      intercept: (method, path) => {
        if (method !== "GET" && path.endsWith("/issues/2/labels") && !added) {
          added = true
          forgejo.issue("acme", "api", 2)?.labels.push(highPriority)
        }
        return undefined
      },
    })

    const response = await move({
      repo: "api",
      number: 2,
      toColumn: "Status/Review",
    })

    expect(response.status).toBe(200)
    expect(labelNames(forgejo.issue("acme", "api", 2))).toEqual([
      "Kind/Bug",
      "Priority/High",
      "Status/Review",
    ])
    expect(await response.json()).toMatchObject({
      card: {
        labels: [
          { id: 20, name: "Kind/Bug", color: "#d73a4a", column: false },
          { id: 21, name: "Priority/High", color: "#b60205", column: false },
          { id: review.id, name: "Status/Review", column: true },
        ],
      },
    })
  })

  it("moving to Done closes the issue and leaves its labels alone", async () => {
    const { forgejo, move } = await boardSession()

    const response = await move({
      repo: "api",
      number: 2,
      toColumn: "done",
    })

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([
      { method: "PATCH", path: "/api/v1/repos/acme/api/issues/2", body: { state: "closed" } },
    ])
    expect(labelNames(forgejo.issue("acme", "api", 2))).toEqual(["Kind/Bug", "Status/In Progress"])
    expect(await response.json()).toMatchObject({
      card: {
        column: "done",
        state: "closed",
        closedAt: "2026-11-07T09:00:00Z",
        labels: [
          { id: inProgress.id, name: "Status/In Progress", column: true },
          { id: 20, name: "Kind/Bug", color: "#d73a4a", column: false },
        ],
      },
    })
  })

  it.each([
    [
      "a status column sets its label, then reopens the issue",
      "Status/In Progress",
      { method: "POST", path: "/api/v1/repos/acme/api/issues/3/labels", body: { labels: [11] } },
      ["Status/In Progress"],
    ],
    [
      "Todo removes its status label, then reopens the issue",
      "todo",
      { method: "DELETE", path: "/api/v1/repos/acme/api/issues/3/labels/Status%2FReview" },
      [],
    ],
  ])("moving out of Done to %s", async (_, toColumn, labelWrite, labels) => {
    const { forgejo, move } = await boardSession()

    const response = await move({ repo: "api", number: 3, toColumn })

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([
      { body: undefined, ...labelWrite },
      { method: "PATCH", path: "/api/v1/repos/acme/api/issues/3", body: { state: "open" } },
    ])
    expect(forgejo.issue("acme", "api", 3)?.state).toBe("open")
    expect(labelNames(forgejo.issue("acme", "api", 3))).toEqual(labels)
    expect(await response.json()).toMatchObject({
      card: { column: toColumn, state: "open", closedAt: null },
    })
  })

  it("answers 502 saying Forgejo applied part of the move when a later step fails", async () => {
    const { forgejo, move } = await boardSession({
      intercept: (method, path) =>
        method === "PATCH" && path === "/api/v1/repos/acme/api/issues/3"
          ? new Response("{}", { status: 500 })
          : undefined,
    })

    const response = await move({
      repo: "api",
      number: 3,
      toColumn: "Status/In Progress",
    })

    expect(response.status).toBe(502)
    expect(((await response.json()) as { error: string }).error).toMatch(
      /Forgejo applied part of the move/,
    )
    expect(labelNames(forgejo.issue("acme", "api", 3))).toEqual(["Status/In Progress"])
    expect(forgejo.issue("acme", "api", 3)?.state).toBe("closed")
    expect(await planRows()).toEqual([])
  })

  it("moving to Todo removes each status column label, an organization label by name, and keeps the others", async () => {
    const repoReview = repoLabel("api", 30, "Status/Review", "00aabb", true)
    const abandoned = repoLabel("api", 31, "Status/Abandoned", "999999", true)
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [repoReview, abandoned]
    api.issues.push(boardIssue("api", 7, { labels: [repoReview, bug] }))
    const { forgejo, move } = await boardSession({ orgs: [org] })

    const fromOrgLabel = await move({
      repo: "api",
      number: 2,
      toColumn: "todo",
    })
    const fromRepoLabel = await move({
      repo: "api",
      number: 7,
      toColumn: "todo",
    })

    expect([fromOrgLabel.status, fromRepoLabel.status]).toEqual([200, 200])
    expect(writes(forgejo)).toEqual([
      {
        method: "DELETE",
        path: "/api/v1/repos/acme/api/issues/2/labels/Status%2FIn%20Progress",
        body: undefined,
      },
      { method: "DELETE", path: "/api/v1/repos/acme/api/issues/7/labels/30", body: undefined },
    ])
    expect(labelNames(forgejo.issue("acme", "api", 2))).toEqual(["Kind/Bug"])
    expect(labelNames(forgejo.issue("acme", "api", 7))).toEqual(["Kind/Bug"])
  })

  it("refuses a move to Todo that Forgejo did not apply because a repository label shadows the status label", async () => {
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [repoLabel("api", 30, "Status/In Progress", "00aabb", true)]
    const { forgejo, move, board } = await boardSession({ orgs: [org] })

    const response = await move({ repo: "api", number: 2, toColumn: "todo" })

    expect(response.status).toBe(403)
    expect(labelNames(forgejo.issue("acme", "api", 2))).toContain("Status/In Progress")
    expect((await board()).cards.find((card) => card.key === "acme/api#2")?.column).toBe(
      "Status/In Progress",
    )
  })

  it("refuses a move to Todo before any write when the issue also carries the repository's label of that name", async () => {
    const own = repoLabel("api", 40, "Status/In Progress", "00aabb", false)
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [own]
    api.issues.push(boardIssue("api", 7, { labels: [inProgress, own, bug] }))
    const { forgejo, move, board } = await boardSession({ orgs: [org] })

    // The card answers both labels of the name, each with whose it is, so the page knows the
    // repository's shadows the organization's.
    expect((await board()).cards.find((card) => card.key === "acme/api#7")?.labels).toEqual([
      {
        id: inProgress.id,
        name: "Status/In Progress",
        color: "#fbca04",
        exclusive: true,
        org: true,
        column: true,
      },
      {
        id: own.id,
        name: "Status/In Progress",
        color: "#00aabb",
        exclusive: false,
        org: false,
        column: true,
      },
      {
        id: bug.id,
        name: "Kind/Bug",
        color: "#d73a4a",
        exclusive: false,
        org: true,
        column: false,
      },
    ])
    const response = await move({ repo: "api", number: 7, toColumn: "todo" })

    expect(response.status).toBe(403)
    expect(writes(forgejo)).toEqual([])
    expect(labelNames(forgejo.issue("acme", "api", 7))?.sort()).toEqual([
      "Kind/Bug",
      "Status/In Progress",
      "Status/In Progress",
    ])
  })

  it.each([
    ["another label of the repository", "repo"],
    ["a label of the organization", "org"],
    ["no label", undefined],
  ] as const)(
    "a move to Todo of an issue in In progress by the repository's own label of id 40 is refused before any write only while %s is named 40",
    async (_, named) => {
      // Forgejo 15+ finds the label a removal names first by name, the repository's and then the
      // organization's, and only then by id, so the removal of the repository's label by its id 40
      // removes the label named 40 instead.
      const own = repoLabel("api", 40, "Status/In Progress", "00aabb", false)
      const forty =
        named === "org"
          ? label(41, "40", "0075ca", false)
          : repoLabel("api", 41, "40", "0075ca", false)
      const org = boardOrg()
      if (named === "org") org.labels = [...org.labels, forty]
      const api = org.repos[0]
      if (api === undefined) throw new Error("fixture has no api repository")
      api.labels = named === "repo" ? [own, forty] : [own]
      api.issues.push(boardIssue("api", 7, { labels: named === undefined ? [own] : [own, forty] }))
      const { forgejo, move } = await boardSession({ orgs: [org] })

      const response = await move({
        repo: "api",
        number: 7,
        fromColumn: own.name,
        toColumn: "todo",
      })

      expect(response.status).toBe(named === undefined ? 200 : 403)
      if (named !== undefined) {
        expect(((await response.json()) as { error: string }).error).toBe(
          `${named === "org" ? "acme has a" : "acme/api has its own"} label named 40, which Forgejo removes in place of Status/In Progress, whose id is 40, so Tabulo cannot remove it. Rename one of them in Forgejo`,
        )
      }
      expect(writes(forgejo)).toEqual(
        named === undefined
          ? [
              {
                method: "DELETE",
                path: "/api/v1/repos/acme/api/issues/7/labels/40",
                body: undefined,
              },
            ]
          : [],
      )
      expect(forgejo.issue("acme", "api", 7)?.labels.map((each) => each.id)).toEqual(
        named === undefined ? [] : [own.id, forty.id],
      )
    },
  )

  it.each([
    ["removes nothing after the addition and answers that it applied part of the move", true],
    ["removes the repository's In progress by its id", false],
  ] as const)(
    "a move of api#7 into a column of another scope, given the repository's own nonexclusive In progress of id 40 after the worker read the issue, %s while api has a label named 40",
    async (_, named) => {
      // The worker reads api#7 in Todo, which predicts no removal, so it reads none of the
      // repository's labels then. Another member gives api#7 the repository's In progress before
      // the addition of Status/Team/Ready, which leaves it, and Forgejo would take the removal of
      // its id 40 as the label named 40.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const own = repoLabel("api", 40, "Status/In Progress", "00aabb", false)
      const forty = repoLabel("api", 41, "40", "0075ca", false)
      const org = boardOrg()
      org.labels = [...org.labels, ready]
      const api = org.repos[0]
      if (api === undefined) throw new Error("fixture has no api repository")
      api.labels = named ? [own, forty] : [own]
      api.issues.push(boardIssue("api", 7, { labels: named ? [forty] : [] }))
      const { forgejo, move } = await boardSession({
        orgs: [org],
        intercept: (method, path) => {
          if (method === "POST" && path === "/api/v1/repos/acme/api/issues/7/labels") {
            forgejo.issue("acme", "api", 7)?.labels.push(own)
          }
          return undefined
        },
      })

      const response = await move({ repo: "api", number: 7, toColumn: ready.name })

      expect(response.status).toBe(named ? 502 : 200)
      if (named) {
        expect(((await response.json()) as { error: string }).error).toBe(
          "Forgejo applied part of the move, then failed (acme/api has its own label named 40, which Forgejo removes in place of Status/In Progress, whose id is 40, so Tabulo cannot remove it. Rename one of them in Forgejo)",
        )
      }
      expect(writes(forgejo)).toEqual([
        {
          method: "POST",
          path: "/api/v1/repos/acme/api/issues/7/labels",
          body: { labels: [ready.id] },
        },
        ...(named
          ? []
          : [
              {
                method: "DELETE",
                path: "/api/v1/repos/acme/api/issues/7/labels/40",
                body: undefined,
              },
            ]),
      ])
      expect(forgejo.issue("acme", "api", 7)?.labels.map((each) => each.id)).toEqual(
        named ? [forty.id, own.id, ready.id] : [ready.id],
      )
    },
  )

  it.each([
    ["refuses it before any write when the repository has its own label of that name", true],
    ["removes it by name when the repository has no label of that name", false],
  ] as const)(
    "a move into a column of another exclusive scope leaves the organization's In progress beside it, and %s",
    async (_, shadowed) => {
      // Adding Status/Team/Ready drops no label of the scope Status, so the move then removes In
      // progress by its name, which Forgejo takes as the repository's label when it has one.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const org = boardOrg()
      org.labels = [...org.labels, ready]
      const api = org.repos[0]
      if (api === undefined) throw new Error("fixture has no api repository")
      api.labels = shadowed ? [repoLabel("api", 40, "Status/In Progress", "00aabb", true)] : []
      const { forgejo, move } = await boardSession({ orgs: [org] })

      const response = await move({ repo: "api", number: 2, toColumn: ready.name })

      expect(response.status).toBe(shadowed ? 403 : 200)
      expect(writes(forgejo)).toEqual(
        shadowed
          ? []
          : [
              {
                method: "POST",
                path: "/api/v1/repos/acme/api/issues/2/labels",
                body: { labels: [ready.id] },
              },
              {
                method: "DELETE",
                path: "/api/v1/repos/acme/api/issues/2/labels/Status%2FIn%20Progress",
                body: undefined,
              },
            ],
      )
      expect(labelNames(forgejo.issue("acme", "api", 2))?.sort()).toEqual(
        shadowed ? ["Kind/Bug", "Status/In Progress"] : ["Kind/Bug", ready.name],
      )
      expect((await planRows()).map(({ number }) => number)).toEqual(shadowed ? [] : [2])
    },
  )

  it("refuses a move of a closed issue to Todo before reopening it when Forgejo keeps the status label", async () => {
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [repoLabel("api", 30, "Status/Review", "00aabb", true)]
    const { forgejo, move } = await boardSession({ orgs: [org] })

    const response = await move({ repo: "api", number: 3, toColumn: "todo" })

    expect(response.status).toBe(403)
    expect(forgejo.issue("acme", "api", 3)?.state).toBe("closed")
    expect(writes(forgejo).filter((write) => write.method === "PATCH")).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("removes a repository's non-exclusive label with a column's name when the card moves to another column", async () => {
    const legacy = repoLabel("api", 40, "Status/In Progress", "00aabb", false)
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [legacy]
    api.issues.push(boardIssue("api", 7, { labels: [legacy, bug] }))
    const { forgejo, move } = await boardSession({ orgs: [org] })

    const response = await move({ repo: "api", number: 7, toColumn: "Status/Review" })

    expect(response.status).toBe(200)
    expect(labelNames(forgejo.issue("acme", "api", 7))?.sort()).toEqual([
      "Kind/Bug",
      "Status/Review",
    ])
    expect(((await response.json()) as { card: { column: string } }).card.column).toBe(
      "Status/Review",
    )
  })

  it("lets a member without push access move a card when Forgejo allows the issue write", async () => {
    const org = boardOrg()
    const web = org.repos[1]
    if (web === undefined) throw new Error("fixture has no web repository")
    web.writers = []
    web.triagers = ["grace"]
    const { forgejo, call, move } = await boardSession({ orgs: [org] })
    const graceCookie = await signIn(call, forgejo, "grace")

    const response = await move(
      { repo: "web", number: 9, toColumn: "Status/In Progress" },
      graceCookie,
    )

    expect(response.status).toBe(200)
    expect(labelNames(forgejo.issue("acme", "web", 9))).toEqual(["Status/In Progress"])
    expect(await planRows()).toMatchObject([{ number: 9, updated_by: "grace" }])
  })

  it("refuses arranging to someone outside the organization and shows them the board read-only", async () => {
    const { forgejo, call, move, board } = await boardSession()
    await move({
      repo: "api",
      number: 6,
      toColumn: "todo",
    })
    const before = await planRows()
    const outsiderCookie = await signIn(call, forgejo, "linus")

    const reorder = await move({ repo: "api", number: 1, toColumn: "todo" }, outsiderCookie)

    expect(reorder.status).toBe(403)
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
    expect((await board(outsiderCookie)).viewerCanArrange).toBe(false)
    expect((await board()).viewerCanArrange).toBe(true)
  })

  it("decides membership by the signed-in user, not by the login they had at sign-in", async () => {
    const { forgejo, call, move } = await boardSession({
      orgs: [{ ...boardOrg(), publicMembers: ["grace"] }],
    })
    const outsiderCookie = await signIn(call, forgejo, "linus")
    forgejo.renameUser("linus", "linus-old")
    forgejo.renameUser("grace", "linus")

    const shown = await call("/api/board?org=acme", { headers: { cookie: outsiderCookie } })
    const before = await planRows()
    const reorder = await move({ repo: "api", number: 1, toColumn: "todo" }, outsiderCookie)

    expect(shown.status).toBe(200)
    expect(((await shown.json()) as BoardBody).viewerCanArrange).toBe(false)
    expect(reorder.status).toBe(403)
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("shows the cards of an archived repository read-only and refuses to move them", async () => {
    const org = boardOrg()
    org.repos.push(
      boardRepo("old", { archived: true, issues: [boardIssue("old", 1, { labels: [review] })] }),
    )
    const { forgejo, cookie, move, board } = await boardSession({ orgs: [org] })

    const view = await board(cookie, "api,old")
    const before = await planRows()
    const response = await move({
      repo: "old",
      number: 1,
      toColumn: "todo",
    })

    expect(view.cards.find((card) => card.key === "acme/old#1")?.readOnlyReason).toBe("archived")
    expect(view.cards.find((card) => card.key === "acme/api#1")?.readOnlyReason).toBe(null)
    expect(response.status).toBe(403)
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("answers 403 and keeps the order when Forgejo refuses the write", async () => {
    const { forgejo, move } = await boardSession({ tokenScope: "read" })
    await move({
      repo: "api",
      number: 6,
      toColumn: "todo",
    })
    const before = await planRows()

    const response = await move({
      repo: "api",
      number: 2,
      toColumn: "todo",
    })

    expect(response.status).toBe(403)
    expect(writes(forgejo).map((write) => write.method)).toEqual(["DELETE"])
    expect(await planRows()).toEqual(before)
    expect(labelNames(forgejo.issue("acme", "api", 2))).toEqual(["Kind/Bug", "Status/In Progress"])
  })

  it.each([
    ["an unknown column", { toColumn: "Status/Shipped" }],
    ["a neighbour of another organization", { toColumn: "todo", afterKey: "globex/api#1" }],
    ["a neighbour that is not an issue key", { toColumn: "todo", beforeKey: "acme/api" }],
    ["issue number zero", { toColumn: "todo", afterKey: "acme/api#0" }],
    ["a space in a key", { toColumn: "todo", afterKey: "acme/a pi#1" }],
    ["a key over 200 characters", { toColumn: "todo", afterKey: `acme/${"a".repeat(196)}#1` }],
    ["a neighbour in the repository ..", { toColumn: "todo", afterKey: "acme/..#1" }],
    ["an issue number over ten digits", { toColumn: "todo", afterKey: "acme/api#12345678901" }],
    ["a repository name over 100 characters", { toColumn: "todo", repo: "a".repeat(101) }],
    ["the moved card as its own neighbour", { toColumn: "todo", afterKey: "acme/api#2" }],
    ["an empty rank", { toColumn: "todo", rank: "" }],
    ["a rank with a digit outside base 62", { toColumn: "todo", rank: "a0-V" }],
    ["a rank over 4,096 digits", { toColumn: "todo", rank: "a".repeat(4097) }],
  ])("answers 400 to %s and writes nothing", async (_, body) => {
    const { forgejo, move } = await boardSession()

    const response = await move({ repo: "api", number: 2, ...body })

    expect(response.status).toBe(400)
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it.each([
    ["D1 fails", "fail"],
    ["D1 refuses the placement, as when the plan changed meanwhile", "refuse"],
  ] as const)("keeps the move in Forgejo and says so when %s", async (_, outcome) => {
    const { forgejo, move } = await boardSession({}, { DB: placingPlans(outcome, env.DB) })

    const response = await move({ repo: "api", number: 2, toColumn: "Status/Review" })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      card: { key: "acme/api#2", column: "Status/Review", plan: null },
      orderSaved: false,
    })
    expect(labelNames(forgejo.issue("acme", "api", 2))).toEqual(["Kind/Bug", "Status/Review"])
    expect(await planRows()).toEqual([])
  })

  it("answers the plan as D1 holds it when D1 refuses the placement after another write", async () => {
    let repoId = 0
    // Someone puts api#2 in a sprint with an estimate between the move's read and its placement.
    const meanwhile = () =>
      env.DB.batch([
        env.DB.prepare(
          "INSERT INTO sprints (id, org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by) VALUES (99, 'acme', 'default', 'Sprint 9', '2026-11-02', '2026-11-13', 'active', 1, 0, 'grace')",
        ),
        env.DB.prepare(
          "INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, updated_at, updated_by) VALUES ('acme', ?1, 2, 'a5', 3, 99, 0, 'grace')",
        ).bind(repoId),
      ])
    const { forgejo, move } = await boardSession(
      {},
      { DB: placingPlans("refuse", env.DB, meanwhile) },
    )
    repoId = forgejo.issue("acme", "api", 2)?.repository.id ?? 0

    const response = await move({ repo: "api", number: 2, toColumn: "Status/Review" })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      card: {
        key: "acme/api#2",
        column: "Status/Review",
        plan: { rank: "a5", sprint: 99, points: 3, epic: null },
      },
      orderSaved: false,
    })
  })
})

/**
 * A D1 database whose plan placements fail, as when D1 is unavailable, or store nothing, as when
 * the placement's statement refuses it because the plan changed since it was read. `meanwhile`
 * is that change, made just before the refusal.
 */
const placingPlans = (
  outcome: "fail" | "refuse",
  db: D1Database,
  meanwhile: () => Promise<unknown> = async () => {},
): D1Database => {
  const placements = new WeakSet<object>()
  return new Proxy(db, {
    get: (target, property) => {
      if (property === "prepare") {
        return (sql: string) => {
          if (!sql.startsWith("INSERT INTO issue_plans")) return target.prepare(sql)
          const placement = { bind: () => placement }
          placements.add(placement)
          return placement
        }
      }
      if (property === "batch") {
        // The placement's statement runs in a batch with the read of why it found no row, which
        // reads D1 as the refusal left it.
        return async (statements: Array<D1PreparedStatement>) => {
          const [first, ...rest] = statements
          if (first === undefined || !placements.has(first)) return target.batch(statements)
          if (outcome === "fail") throw new Error("D1 is unavailable")
          await meanwhile()
          return [{ results: [] }, ...(rest.length === 0 ? [] : await target.batch(rest))]
        }
      }
      const value: unknown = Reflect.get(target, property)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** The keys of a column's cards in the order the board answers them. */
const columnOrder = (body: BoardBody, column: string) =>
  body.cards.filter((card) => card.column === column).map((card) => card.key)

// Todo holds api#1, api#2, web#1, and web#2, created on different days; In Progress holds web#3
// and Review api#3.
const orderOrg = () =>
  acme([
    boardRepo("api", {
      writers: ["ada", "grace"],
      issues: [
        boardIssue("api", 1, { created_at: "2026-11-04T00:00:00Z" }),
        boardIssue("api", 2, { created_at: "2026-11-01T00:00:00Z" }),
        boardIssue("api", 3, { created_at: "2026-10-20T00:00:00Z", labels: [review] }),
      ],
    }),
    boardRepo("web", {
      writers: ["ada", "grace"],
      issues: [
        boardIssue("web", 1, { created_at: "2026-11-05T00:00:00Z" }),
        boardIssue("web", 2, { created_at: "2026-11-03T00:00:00Z" }),
        boardIssue("web", 3, { created_at: "2026-10-25T00:00:00Z", labels: [inProgress] }),
      ],
    }),
  ])

/** A board session over `orderOrg` with `plan` placing Todo cards one after another. */
const orderSession = async () => {
  const context = await boardSession({ orgs: [orderOrg()] })
  const plan = async (cards: ReadonlyArray<[repo: string, number: number]>) => {
    let afterKey: string | null = null
    for (const [repo, number] of cards) {
      const response = await context.move({ repo, number, toColumn: "todo", afterKey })
      expect(response.status).toBe(200)
      afterKey = `acme/${repo}#${number}`
    }
  }
  const readPlan = async () =>
    (await (
      await context.call("/api/plan?org=acme", { headers: { cookie: context.cookie } })
    ).json()) as Plan
  const planFor = async (key: string) =>
    (await readPlan()).items.find((item) => item.key === key)?.plan ?? null
  /** The keys of the plan's issues in rank order. */
  const backlog = async () =>
    (await readPlan()).items
      .flatMap((item) => (item.plan === null ? [] : [{ key: item.key, rank: item.plan.rank }]))
      .sort((a, b) => (a.rank < b.rank ? -1 : 1))
      .map((item) => item.key)
  return { ...context, plan, planFor, backlog }
}

describe("card order", () => {
  it("lists a column's planned cards in plan order, then the others newest first, and the read writes nothing", async () => {
    const { board, plan } = await orderSession()
    const unplanned = await board()
    await plan([
      ["web", 2],
      ["api", 2],
    ])
    const before = await planRows()

    const view = await board()

    expect(columnOrder(unplanned, "todo")).toEqual([
      "acme/web#1",
      "acme/api#1",
      "acme/web#2",
      "acme/api#2",
    ])
    expect(columnOrder(view, "todo")).toEqual([
      "acme/web#2",
      "acme/api#2",
      "acme/web#1",
      "acme/api#1",
    ])
    expect(view.cards.find((card) => card.key === "acme/web#2")?.plan).toEqual({
      rank: expect.any(String),
      sprint: null,
      points: null,
      epic: null,
      listChanges: 0,
      revision: 1,
    })
    expect(view.cards.find((card) => card.key === "acme/web#1")?.plan).toBeNull()
    expect(view.cards.some((card) => "rank" in card)).toBe(false)
    expect(await planRows()).toEqual(before)
  })

  it("ranks a card dropped between two planned cards between them, as the Plan page shows", async () => {
    const { move, board, plan, planFor } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
    ])

    const response = await move({
      repo: "web",
      number: 3,
      toColumn: "todo",
      afterKey: "acme/web#1",
      beforeKey: "acme/api#1",
    })

    expect(response.status).toBe(200)
    const [above, moved, below] = await Promise.all(
      ["acme/web#1", "acme/web#3", "acme/api#1"].map(planFor),
    )
    expect(above !== null && moved !== null && below !== null).toBe(true)
    expect((above?.rank ?? "") < (moved?.rank ?? "")).toBe(true)
    expect((moved?.rank ?? "") < (below?.rank ?? "")).toBe(true)
    expect(((await response.json()) as CardResult).card).toMatchObject({
      column: "todo",
      plan: moved,
    })
    expect(columnOrder(await board(), "todo")).toEqual([
      "acme/web#1",
      "acme/web#3",
      "acme/api#1",
      "acme/web#2",
      "acme/api#2",
    ])
  })

  it("puts a card dropped after the column's last planned card directly after it, which takes it out of New", async () => {
    const { move, board, plan, planFor } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
    ])
    expect(await planFor("acme/api#2")).toBeNull()

    const response = await move({
      repo: "api",
      number: 2,
      toColumn: "todo",
      afterKey: "acme/api#1",
    })

    expect(response.status).toBe(200)
    expect(await planFor("acme/api#2")).toMatchObject({ sprint: null })
    expect(columnOrder(await board(), "todo")).toEqual([
      "acme/web#1",
      "acme/api#1",
      "acme/api#2",
      "acme/web#2",
    ])
  })

  it("keeps one order for boards of different repositories while their users interleave moves", async () => {
    const { forgejo, call, cookie, move, board, plan, post } = await orderSession()
    const graceCookie = await signIn(call, forgejo, "grace")
    await board(cookie, "api,web")
    const created = await post("/api/boards", { org: "acme", name: "Web", repos: ["web"] })
    const webBoard = ((await created.json()) as { board: { id: string } }).board.id
    await plan([
      ["web", 1],
      ["web", 2],
      ["api", 1],
    ])
    const views = async () => ({
      ada: columnOrder(await board(cookie), "todo"),
      grace: columnOrder(
        (await (
          await call(`/api/board?org=acme&board=${webBoard}`, { headers: { cookie: graceCookie } })
        ).json()) as BoardBody,
        "todo",
      ),
    })
    const tiedRanks = async () => {
      const ranks = (await planRows()).map((row) => String(row.rank))
      return ranks.filter((rank, index) => ranks.indexOf(rank) !== index)
    }
    expect(await views()).toEqual({
      ada: ["acme/web#1", "acme/web#2", "acme/api#1", "acme/api#2"],
      grace: ["acme/web#1", "acme/web#2"],
    })

    const graceMoves = await move(
      {
        repo: "web",
        number: 3,
        toColumn: "todo",
        board: webBoard,
        afterKey: "acme/web#1",
        beforeKey: "acme/web#2",
      },
      graceCookie,
    )
    expect(graceMoves.status).toBe(200)
    expect(await views()).toEqual({
      ada: ["acme/web#1", "acme/web#3", "acme/web#2", "acme/api#1", "acme/api#2"],
      grace: ["acme/web#1", "acme/web#3", "acme/web#2"],
    })

    const adaMoves = await move({
      repo: "api",
      number: 2,
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/web#1",
    })
    expect(adaMoves.status).toBe(200)
    const graceAgain = await move(
      {
        repo: "web",
        number: 2,
        toColumn: "todo",
        board: webBoard,
        afterKey: "ACME/WEB#1",
        beforeKey: "acme/web#3",
      },
      graceCookie,
    )
    expect(graceAgain.status).toBe(200)
    expect(await tiedRanks()).toEqual([])
    expect(await views()).toEqual({
      ada: ["acme/api#2", "acme/web#1", "acme/web#2", "acme/web#3", "acme/api#1"],
      grace: ["acme/web#1", "acme/web#2", "acme/web#3"],
    })
  })

  it("writes only the moved card's plan", async () => {
    const { clock, move, board, plan } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
      ["api", 2],
    ])
    const before = await planRows()
    clock.advance(60_000)

    const response = await move({
      repo: "api",
      number: 2,
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/web#1",
    })

    expect(response.status).toBe(200)
    const after = await planRows()
    const others = (rows: typeof after) => rows.filter((row) => row.number !== 2)
    expect(others(after)).toEqual(others(before))
    expect(after.find((row) => row.number === 2)).toMatchObject({
      updated_by: "ada",
      updated_at: Date.parse("2026-11-07T09:01:00Z"),
    })
    expect(columnOrder(await board(), "todo")).toEqual([
      "acme/api#2",
      "acme/web#1",
      "acme/api#1",
      "acme/web#2",
    ])
  })

  it("reads the board, the card, and each neighbour's issue once, the repository again before the plan, and no listing of the board", async () => {
    const { forgejo, move, plan } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
    ])
    const start = forgejo.requests.length

    const response = await move({
      repo: "api",
      number: 2,
      toColumn: "todo",
      afterKey: "acme/web#1",
      beforeKey: "acme/api#1",
    })

    expect(response.status).toBe(200)
    expect(
      forgejo.requests
        .slice(start)
        .filter((request) => request.method === "GET")
        .map((request) => request.path)
        .sort(),
    ).toEqual(
      [
        "/api/v1/orgs/acme",
        "/api/v1/orgs/acme/labels",
        // The unchanged default board is every repository of the organization.
        "/api/v1/orgs/acme/repos",
        "/api/v1/user/orgs",
        "/api/v1/repos/acme/api",
        "/api/v1/repos/acme/api/issues/2",
        "/api/v1/repos/acme/web/issues/1",
        "/api/v1/repos/acme/api/issues/1",
        // Right before the plan is written, as before any write of the move (`stillNamed`).
        "/api/v1/repos/acme/api",
      ].sort(),
    )
  })

  it.each([
    ["a card above without a plan", { afterKey: "acme/web#2" }],
    ["a card above that is no issue", { afterKey: "acme/api#99" }],
    ["a card above in another column", { afterKey: "acme/api#3" }],
    ["a card below in another column", { beforeKey: "acme/api#3" }],
    ["a card below that sorts above", { afterKey: "acme/api#1", beforeKey: "acme/web#1" }],
    ["a card that is no longer in the column the client saw", { fromColumn: "todo" }],
  ])("answers 409 board_changed to %s and changes nothing", async (_, fields) => {
    const { forgejo, move, plan } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
    ])
    await move({ repo: "api", number: 3, toColumn: "Status/Review" })
    const before = await planRows()
    const start = writes(forgejo).length

    const response = await move({ repo: "web", number: 3, toColumn: "todo", ...fields })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "board_changed" })
    expect(writes(forgejo).slice(start)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it.each([
    ["a repository the user cannot see", { hiddenFrom: ["grace"] }],
    ["a repository whose issues the user cannot read", { issuesHiddenFrom: ["grace"] }],
  ])("answers a neighbour in %s as one that does not exist", async (_, access) => {
    const org = orderOrg()
    org.repos.push(
      boardRepo("secret", { ...access, issues: [boardIssue("secret", 1, { title: "Plans" })] }),
    )
    const { forgejo, move, board, call } = await boardSession({ orgs: [org] })
    await board(undefined, "api,web,secret")
    expect((await move({ repo: "secret", number: 1, toColumn: "todo" })).status).toBe(200)
    const graceCookie = await signIn(call, forgejo, "grace")
    const before = await planRows()
    const start = writes(forgejo).length

    const answers = []
    for (const afterKey of ["acme/secret#1", "acme/secret#2"]) {
      const response = await move(
        { repo: "web", number: 3, toColumn: "todo", afterKey },
        graceCookie,
      )
      answers.push({ status: response.status, body: await response.json() })
    }

    expect(answers[0]).toEqual(answers[1])
    expect(answers[0]).toMatchObject({ status: 409, body: { code: "board_changed" } })
    expect(writes(forgejo).slice(start)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("answers 409 off_board to a card whose repository was renamed since the board was read", async () => {
    const { forgejo, move } = await orderSession()
    forgejo.renameRepo("acme", "web", "site")

    const response = await move({ repo: "web", number: 3, toColumn: "todo" })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "The board no longer shows web",
    })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("puts a card back where a rank it had sorts, as Undo sends it, and not only in its column", async () => {
    const { forgejo, move, plan, planFor, backlog } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
      ["web", 2],
      ["api", 2],
    ])
    // web#3, In Progress's only card, sits third in the plan.
    await move({ repo: "web", number: 3, toColumn: "todo", afterKey: "acme/api#1" })
    await move({ repo: "web", number: 3, toColumn: "Status/In Progress" })
    const order = await backlog()
    const third = (await planFor("acme/web#3"))?.rank ?? ""
    expect(order[2]).toBe("acme/web#3")
    await move({ repo: "web", number: 3, toColumn: "todo", beforeKey: "acme/web#1" })
    expect((await backlog())[0]).toBe("acme/web#3")

    const undo = await move({ repo: "web", number: 3, toColumn: "Status/In Progress", rank: third })

    expect(undo.status).toBe(200)
    expect(((await undo.json()) as CardResult).card.column).toBe("Status/In Progress")
    expect(await backlog()).toEqual(order)
    // A rank another plan holds leaves no place beside it.
    const before = await planRows()
    const start = writes(forgejo).length
    const tied = await move({
      repo: "web",
      number: 3,
      toColumn: "todo",
      rank: (await planFor("acme/web#1"))?.rank ?? "",
    })
    expect(tied.status).toBe(409)
    expect(writes(forgejo).slice(start)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("puts a card back at a rank that many drops into one gap made long, as Undo sends it", async () => {
    const { move, plan, planFor, backlog } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
    ])
    // Each drop lands directly after web#1, above the card dropped there before, so the gap
    // narrows and the rank grows.
    let card = { repo: "web", number: 2 }
    let rank = ""
    for (let drop = 0; rank.length <= 300; drop++) {
      card = { repo: drop % 2 === 0 ? "web" : "api", number: 2 }
      const response = await move({ ...card, toColumn: "todo", afterKey: "acme/web#1" })
      rank = ((await response.json()) as CardResult).card.plan?.rank ?? ""
    }
    const key = `acme/${card.repo}#2`
    expect(await planFor(key)).toMatchObject({ rank })
    const order = await backlog()
    expect(order.slice(0, 2)).toEqual(["acme/web#1", key])
    await move({ ...card, toColumn: "todo", afterKey: "acme/api#1" })

    const undo = await move({ ...card, toColumn: "todo", rank })

    expect(undo.status).toBe(200)
    expect(await backlog()).toEqual(order)
  })
})

type CardResult = {
  card: Card & { assignees: Array<{ login: string; avatarUrl: string }> }
  orderSaved?: boolean
}

describe("POST /api/board/issues", () => {
  it("creates an issue first in its column: before the first planned card, or after every plan", async () => {
    const { forgejo, board, post, plan, planFor } = await orderSession()
    await plan([
      ["web", 1],
      ["api", 1],
    ])

    const inTodo = await post("/api/board/issues", {
      org: "acme",
      board: "default",
      repo: "api",
      title: "Write the changelog",
      column: "todo",
    })
    const inProgressColumn = await post("/api/board/issues", {
      org: "acme",
      board: "default",
      repo: "web",
      title: "Cache the avatars",
      column: "Status/In Progress",
    })

    expect([inTodo.status, inProgressColumn.status]).toEqual([200, 200])
    expect(writes(forgejo).slice(-2)).toEqual([
      {
        method: "POST",
        path: "/api/v1/repos/acme/api/issues",
        body: { title: "Write the changelog" },
      },
      {
        method: "POST",
        path: "/api/v1/repos/acme/web/issues",
        body: { title: "Cache the avatars", labels: [11] },
      },
    ])
    const created = (await inTodo.json()) as CardResult
    expect(created).toEqual({
      card: {
        key: "acme/api#4",
        repo: "api",
        repoId: expect.any(Number),
        number: 4,
        title: "Write the changelog",
        url: "https://forgejo.example/acme/api/issues/4",
        state: "open",
        labels: [],
        assignees: [],
        milestone: null,
        author: { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
        comments: 0,
        createdAt: "2026-11-07T09:00:00Z",
        updatedAt: "2026-11-07T09:00:00Z",
        closedAt: null,
        column: "todo",
        plan: {
          rank: expect.any(String),
          sprint: null,
          points: null,
          epic: null,
          listChanges: 0,
          revision: 1,
        },
        readOnlyReason: null,
      },
      orderSaved: true,
      planSaved: true,
      sprintState: null,
      activeSprint: null,
    })
    expect(created.card.plan).toEqual(await planFor("acme/api#4"))
    const ranks = (await planRows()).map((row) => String(row.rank)).sort()
    const web1 = (await planFor("acme/web#1"))?.rank
    // Directly before web#1, with no other plan between them.
    expect(ranks.indexOf(web1 ?? "") - ranks.indexOf(created.card.plan?.rank ?? "")).toBe(1)
    const fresh = (await inProgressColumn.json()) as CardResult
    expect(fresh).toMatchObject({
      card: {
        key: "acme/web#4",
        column: "Status/In Progress",
        labels: [{ id: inProgress.id, name: "Status/In Progress", org: true, column: true }],
      },
      orderSaved: true,
    })
    expect(ranks.at(-1)).toBe(fresh.card.plan?.rank)
    expect(labelNames(forgejo.issue("acme", "web", 4))).toEqual(["Status/In Progress"])
    const view = await board()
    expect(columnOrder(view, "todo")).toEqual([
      "acme/api#4",
      "acme/web#1",
      "acme/api#1",
      "acme/web#2",
      "acme/api#2",
    ])
    expect(columnOrder(view, "Status/In Progress")).toEqual(["acme/web#4", "acme/web#3"])
  })

  it("puts the card in Todo when Forgejo drops the status label of a user who cannot write issues", async () => {
    const { forgejo, call, post } = await boardSession()
    const graceCookie = await signIn(call, forgejo, "grace")

    const response = await post(
      "/api/board/issues",
      {
        org: "acme",
        board: "default",
        repo: "api",
        title: "Found a typo",
        column: "Status/Review",
      },
      graceCookie,
    )

    expect(response.status).toBe(200)
    expect(labelNames(forgejo.issue("acme", "api", 7))).toEqual([])
    expect(await response.json()).toMatchObject({
      card: { key: "acme/api#7", column: "todo", author: { login: "grace" } },
      orderSaved: true,
    })
    expect(await planRows()).toMatchObject([{ number: 7, updated_by: "grace" }])
  })

  it("ranks a new issue after every plan when it lands in another column than the one it was made in", async () => {
    const { forgejo, call, move, post } = await boardSession()
    // Review's first planned card, and a plan after it in Todo.
    await move({ repo: "api", number: 2, toColumn: "Status/Review" })
    await move({ repo: "api", number: 1, toColumn: "todo" })
    const graceCookie = await signIn(call, forgejo, "grace")

    const response = await post(
      "/api/board/issues",
      {
        org: "acme",
        board: "default",
        repo: "api",
        title: "Found a typo",
        column: "Status/Review",
      },
      graceCookie,
    )

    expect(response.status).toBe(200)
    const { card } = (await response.json()) as CardResult
    expect(card.column).toBe("todo")
    const ranks = (await planRows()).map((row) => String(row.rank)).sort()
    expect(ranks).toHaveLength(3)
    expect(ranks.at(-1)).toBe(card.plan?.rank)
  })

  it.each([
    ["Done", { column: "done" }, 400],
    ["an empty title", { title: "" }, 400],
    ["a title with surrounding spaces", { title: " Padded " }, 400],
    ["a title over 255 characters", { title: "x".repeat(256) }, 400],
    ["an invalid repository name", { repo: ".." }, 400],
    ["no board, as a tab opened before boards were named sends it", { board: undefined }, 400],
    ["a status column the board no longer has", { column: "Status/Shipped" }, 409],
  ])("answers %s with HTTP %i and creates nothing", async (_, fields, status) => {
    const { forgejo, post } = await boardSession()

    const response = await post("/api/board/issues", {
      org: "acme",
      board: "default",
      repo: "api",
      title: "New issue",
      column: "todo",
      ...fields,
    })

    expect(response.status).toBe(status)
    if (status === 409) {
      expect(await response.json()).toMatchObject({ code: "board_changed" })
    }
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("refuses someone outside the organization, an archived repository, and a cross-origin request", async () => {
    const org = boardOrg()
    org.repos.push(boardRepo("old", { archived: true }))
    const { forgejo, call, cookie, post } = await boardSession({ orgs: [org] })
    const outsiderCookie = await signIn(call, forgejo, "linus")
    const body = { org: "acme", board: "default", repo: "api", title: "New issue", column: "todo" }

    const outsider = await post("/api/board/issues", body, outsiderCookie)
    const archived = await post("/api/board/issues", { ...body, repo: "old" })
    const crossOrigin = await call("/api/board/issues", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify(body),
    })

    expect([outsider.status, archived.status, crossOrigin.status]).toEqual([403, 403, 403])
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it.each([
    ["D1 fails", "fail"],
    ["D1 refuses the placement", "refuse"],
  ] as const)("keeps the new issue and says so when %s", async (_, outcome) => {
    const { forgejo, post } = await boardSession({}, { DB: placingPlans(outcome, env.DB) })

    const response = await post("/api/board/issues", {
      org: "acme",
      board: "default",
      repo: "api",
      title: "New issue",
      column: "Status/Backlog",
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      card: { key: "acme/api#7", column: "Status/Backlog", plan: null },
      orderSaved: false,
    })
    expect(forgejo.issue("acme", "api", 7)?.title).toBe("New issue")
    expect(await planRows()).toEqual([])
  })

  /**
   * A session whose `api` is renamed away to `legacy` and whose `next` takes its name right before
   * the request `swapsAt` picks, among those that name `api` itself: a read of the repository and
   * the creation of an issue in it. `chosen` is the id of the `api` the member chose.
   */
  const replacedWhileCreating = async (
    swapsAt: (request: { readonly method: string; readonly index: number }) => boolean,
  ) => {
    const org = boardOrg()
    org.repos.push(boardRepo("next"))
    let index = 0
    let swapped = false
    const context = await boardSession({
      orgs: [org],
      intercept: (method, path) => {
        const names =
          (method === "GET" && path === "/api/v1/repos/acme/api") ||
          (method === "POST" && path === "/api/v1/repos/acme/api/issues")
        if (!names || swapped || !swapsAt({ method, index: index++ })) return undefined
        swapped = true
        context.forgejo.renameRepo("acme", "api", "legacy")
        context.forgejo.renameRepo("acme", "next", "api")
        return undefined
      },
    })
    const chosen = context.actedOn("api")
    const nextId = context.actedOn("next")
    const create = () =>
      context.post("/api/board/issues", {
        org: "acme",
        board: "default",
        repo: "api",
        repoId: chosen,
        title: "New issue",
        column: "todo",
      })
    return { ...context, chosen, nextId, create, swapped: () => swapped }
  }

  it("refuses with 409 repo_replaced, and creates nothing, once another repository took the name of the one the member chose", async () => {
    const { forgejo, post, actedOn } = await boardSession({
      orgs: [acme([...boardOrg().repos, boardRepo("next")])],
    })
    const chosen = actedOn("api")
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")

    const response = await post("/api/board/issues", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: chosen,
      title: "New issue",
      column: "todo",
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "repo_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("reads the repository again right before Forgejo creates the issue, and creates nothing once another took its name meanwhile", async () => {
    // The first request that names the repository is the server's first read of it; the next one
    // comes after the read of the column's top.
    const { forgejo, create, swapped } = await replacedWhileCreating(({ index }) => index === 1)

    const response = await create()

    expect(swapped()).toBe(true)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "repo_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("answers an issue Forgejo created in the repository that took the name as the write went with no plan, under that repository", async () => {
    const { forgejo, create, nextId, swapped } = await replacedWhileCreating(
      ({ method }) => method === "POST",
    )

    const response = await create()

    expect(swapped()).toBe(true)
    expect(forgejo.issue("acme", "api", 1)?.repository.id).toBe(nextId)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      card: { key: "acme/api#1", repo: "api", repoId: nextId, number: 1, plan: null },
      orderSaved: false,
      planSaved: false,
      sprintState: null,
      activeSprint: null,
    })
    expect(await planRows()).toEqual([])
  })
})

const markdownRenders = (forgejo: ReturnType<typeof createFakeForgejo>) =>
  forgejo.requests.filter((r) => r.path === "/api/v1/markdown").map((r) => r.json)

const assignOrg = () => {
  const org = boardOrg()
  for (const repo of org.repos) repo.writers = ["ada", "grace"]
  org.repos[0]?.issues.push(boardIssue("api", 7, { labels: [backlog], assignees: [ada, grace] }))
  return org
}

describe("POST /api/board/assignees", () => {
  const assigneeLogins = (body: CardResult) => body.card.assignees.map((a) => a.login)

  it("adds the user and keeps the other assignees and the card's plan", async () => {
    const { forgejo, move, post } = await boardSession({ orgs: [assignOrg()] })
    const placed = (await (
      await move({ repo: "web", number: 9, toColumn: "Status/Review" })
    ).json()) as CardResult
    const start = writes(forgejo).length

    const response = await post("/api/board/assignees", {
      org: "acme",
      repo: "web",
      number: 9,
      login: "ada",
      assigned: true,
    })

    expect(response.status).toBe(200)
    expect(writes(forgejo).slice(start)).toEqual([
      {
        method: "PATCH",
        path: "/api/v1/repos/acme/web/issues/9",
        body: { assignees: ["grace", "ada"] },
      },
    ])
    const body = (await response.json()) as CardResult
    expect(body.card.assignees).toEqual([
      { login: "grace", avatarUrl: "https://forgejo.example/avatars/grace" },
      { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
    ])
    expect(placed.card.plan).toMatchObject({ rank: expect.any(String) })
    expect(body.card).toMatchObject({
      key: "acme/web#9",
      column: "Status/Review",
      plan: placed.card.plan,
    })
  })

  it("assigns someone else, and removes one assignee while keeping the others", async () => {
    const { forgejo, post } = await boardSession({ orgs: [assignOrg()] })

    const added = await post("/api/board/assignees", {
      org: "acme",
      repo: "api",
      number: 1,
      login: "Grace",
      assigned: true,
    })
    const removed = await post("/api/board/assignees", {
      org: "acme",
      repo: "api",
      number: 7,
      login: "ada",
      assigned: false,
    })

    expect([added.status, removed.status]).toEqual([200, 200])
    expect(writes(forgejo)).toEqual([
      { method: "PATCH", path: "/api/v1/repos/acme/api/issues/1", body: { assignees: ["Grace"] } },
      { method: "PATCH", path: "/api/v1/repos/acme/api/issues/7", body: { assignees: ["grace"] } },
    ])
    expect(assigneeLogins((await added.json()) as CardResult)).toEqual(["grace"])
    const body = (await removed.json()) as CardResult
    expect(assigneeLogins(body)).toEqual(["grace"])
    expect(body.card).toMatchObject({ column: "Status/Backlog", plan: null })
  })

  it.each([
    ["assigning a user who is assigned", 7, "ADA", true, ["ada", "grace"]],
    ["unassigning a user who is not assigned", 1, "ada", false, []],
  ])("writes nothing when %s", async (_, number, login, assigned, logins) => {
    const { forgejo, post } = await boardSession({ orgs: [assignOrg()] })

    const response = await post("/api/board/assignees", {
      org: "acme",
      repo: "api",
      number,
      login,
      assigned,
    })

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([])
    expect(assigneeLogins((await response.json()) as CardResult)).toEqual(logins)
  })

  it("answers 403 when Forgejo ignores the assignees from a poster who cannot write issues", async () => {
    const org = boardOrg()
    org.repos[1]?.issues.push(boardIssue("web", 10, { assignees: [grace] }))
    const { forgejo, post } = await boardSession({ orgs: [org] })

    const response = await post("/api/board/assignees", {
      org: "acme",
      repo: "web",
      number: 10,
      login: "ada",
      assigned: true,
    })

    expect(response.status).toBe(403)
    expect(writes(forgejo).map((write) => write.method)).toEqual(["PATCH"])
    expect(forgejo.issue("acme", "web", 10)?.assignees?.map((a) => a.login)).toEqual(["grace"])
  })

  it("refuses a login that is not a Forgejo name without reading the issue", async () => {
    const { forgejo, post } = await boardSession({ orgs: [assignOrg()] })
    const reads = forgejo.requests.length

    const response = await post("/api/board/assignees", {
      org: "acme",
      repo: "api",
      number: 1,
      login: "ada/../grace",
      assigned: true,
    })

    expect(response.status).toBe(400)
    expect(forgejo.requests.length).toBe(reads)
  })
})

describe("POST /api/board/labels", () => {
  const labelOrg = () => {
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [
      repoLabel("api", 30, "Status/Review", "00aabb", true),
      repoLabel("api", 31, "Area/Docs", "0075ca", false),
    ]
    api.issues.push(
      boardIssue("api", 7, {
        labels: [inProgress, repoLabel("api", 31, "Area/Docs", "0075ca", false)],
      }),
    )
    return org
  }
  const setLabel = (
    post: (path: string, body: unknown, as?: string) => Promise<Response>,
    number: number,
    labelId: number,
    present: boolean,
    as?: string,
  ) => post("/api/board/labels", { org: "acme", repo: "api", number, labelId, present }, as)

  it("adds one label without replacing the others and keeps the card's place", async () => {
    const { forgejo, board, post } = await boardSession({ orgs: [labelOrg()] })
    const before = await board()

    const response = await setLabel(post, 2, highPriority.id, true)

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([
      {
        method: "POST",
        path: "/api/v1/repos/acme/api/issues/2/labels",
        body: { labels: [highPriority.id] },
      },
    ])
    const body = (await response.json()) as CardResult
    expect(chipLabels(body.card.labels).map((label) => label.name)).toEqual([
      "Kind/Bug",
      "Priority/High",
    ])
    expect(body.card).toMatchObject({
      key: "acme/api#2",
      column: "Status/In Progress",
      plan: before.cards.find((card) => card.key === "acme/api#2")?.plan,
    })
    expect(labelNames(forgejo.issue("acme", "api", 2))).toEqual([
      "Kind/Bug",
      "Priority/High",
      "Status/In Progress",
    ])
  })

  it("removes an organization label by name and a repository label by id", async () => {
    const org = labelOrg()
    org.repos[0]?.issues.push(boardIssue("api", 8, { labels: [bug] }))
    const { forgejo, post } = await boardSession({ orgs: [org] })

    const orgLabel = await setLabel(post, 8, bug.id, false)
    const ownLabel = await setLabel(post, 7, 31, false)

    expect([orgLabel.status, ownLabel.status]).toEqual([200, 200])
    expect(writes(forgejo)).toEqual([
      {
        method: "DELETE",
        path: "/api/v1/repos/acme/api/issues/8/labels/Kind%2FBug",
        body: undefined,
      },
      { method: "DELETE", path: "/api/v1/repos/acme/api/issues/7/labels/31", body: undefined },
    ])
    expect(((await orgLabel.json()) as CardResult).card.labels).toEqual([])
    const body = (await ownLabel.json()) as CardResult
    expect(body.card).toMatchObject({
      labels: [{ name: "Status/In Progress", org: true, column: true }],
      column: "Status/In Progress",
    })
    expect(labelNames(forgejo.issue("acme", "api", 7))).toEqual(["Status/In Progress"])
  })

  it.each([
    ["another label of the repository", "repo"],
    ["a label of the organization", "org"],
    ["no label", undefined],
  ] as const)(
    "removes the repository's label of id 31 by its id, and refuses before any write while %s is named 31",
    async (_, named) => {
      // Forgejo 15+ finds the label a removal names by name first, so the removal by id 31 would
      // remove the label named 31 instead.
      const docs = repoLabel("api", 31, "Area/Docs", "0075ca", false)
      const thirtyOne =
        named === "org"
          ? label(41, "31", "c5def5", false)
          : repoLabel("api", 41, "31", "c5def5", false)
      const org = labelOrg()
      if (named === "org") org.labels = [...org.labels, thirtyOne]
      const api = org.repos[0]
      if (api === undefined) throw new Error("fixture has no api repository")
      if (named === "repo") api.labels = [...api.labels, thirtyOne]
      api.issues.push(
        boardIssue("api", 8, { labels: named === undefined ? [docs] : [docs, thirtyOne] }),
      )
      const { forgejo, post } = await boardSession({ orgs: [org] })

      const response = await setLabel(post, 8, docs.id, false)

      expect(response.status).toBe(named === undefined ? 200 : 403)
      if (named !== undefined) {
        expect(((await response.json()) as { error: string }).error).toBe(
          `${named === "org" ? "acme has a" : "acme/api has its own"} label named 31, which Forgejo removes in place of Area/Docs, whose id is 31, so Tabulo cannot remove it. Rename one of them in Forgejo`,
        )
      }
      expect(writes(forgejo)).toEqual(
        named === undefined
          ? [
              {
                method: "DELETE",
                path: "/api/v1/repos/acme/api/issues/8/labels/31",
                body: undefined,
              },
            ]
          : [],
      )
      expect(forgejo.issue("acme", "api", 8)?.labels.map((each) => each.id)).toEqual(
        named === undefined ? [] : [docs.id, thirtyOne.id],
      )
    },
  )

  it("refuses before any write to remove the organization's Kind/Bug by its name while the repository has its own Kind/Bug", async () => {
    const own = repoLabel("api", 42, bug.name, "00aabb", false)
    const org = labelOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [...api.labels, own]
    api.issues.push(boardIssue("api", 8, { labels: [bug, own] }))
    const { forgejo, post } = await boardSession({ orgs: [org] })

    const response = await setLabel(post, 8, bug.id, false)

    expect(response.status).toBe(403)
    expect(((await response.json()) as { error: string }).error).toBe(
      "acme/api has its own label named Kind/Bug, which Forgejo removes in place of the organization's, so Tabulo cannot remove it. Rename one of them in Forgejo",
    )
    expect(writes(forgejo)).toEqual([])
    expect(forgejo.issue("acme", "api", 8)?.labels.map((each) => each.id)).toEqual([bug.id, own.id])
  })

  it.each([
    ["adding a label the issue has", 2, bug.id, true],
    ["removing a label the issue lacks", 1, bug.id, false],
    ["removing a label Forgejo does not have", 1, 999, false],
  ])("writes nothing when %s", async (_, number, labelId, present) => {
    const { forgejo, post } = await boardSession({ orgs: [labelOrg()] })

    const response = await setLabel(post, number, labelId, present)

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([])
  })

  it.each([
    ["an organization status label", inProgress.id, false, 7],
    ["a repository label named like a status column", 30, true, 1],
  ])("refuses %s, because columns change through moves", async (_, labelId, present, number) => {
    const { forgejo, post } = await boardSession({ orgs: [labelOrg()] })

    const response = await setLabel(post, number, labelId, present)

    expect(response.status).toBe(400)
    expect(writes(forgejo)).toEqual([])
  })

  it("answers 403 when Forgejo ignores a label it does not know", async () => {
    const { forgejo, post } = await boardSession({ orgs: [labelOrg()] })

    const response = await setLabel(post, 1, 999, true)

    expect(response.status).toBe(403)
    expect(writes(forgejo).map((write) => write.method)).toEqual(["POST"])
    expect(forgejo.issue("acme", "api", 1)?.labels).toEqual([])
  })

  it("passes on Forgejo's 403 to a member who cannot write the repository's issues", async () => {
    const { forgejo, call, post } = await boardSession({ orgs: [labelOrg()] })
    const graceCookie = await signIn(call, forgejo, "grace")

    const response = await setLabel(post, 1, bug.id, true, graceCookie)

    expect(response.status).toBe(403)
    expect(forgejo.issue("acme", "api", 1)?.labels).toEqual([])
  })
})

describe("POST /api/board/milestone", () => {
  const milestoneOrg = () => {
    const org = assignOrg()
    const [api, web] = org.repos
    if (api === undefined || web === undefined) throw new Error("fixture lacks a repository")
    api.milestones = [milestone(5, "2.0"), milestone(6, "1.9", "closed")]
    web.milestones = [milestone(3, "1.0")]
    return org
  }
  const setMilestone = (
    post: (path: string, body: unknown, as?: string) => Promise<Response>,
    repo: string,
    number: number,
    milestoneId: number | null,
    as?: string,
  ) => post("/api/board/milestone", { org: "acme", repo, number, milestoneId }, as)

  it("sets a milestone, and clears one by sending milestone 0", async () => {
    const { forgejo, board, post } = await boardSession({ orgs: [milestoneOrg()] })
    const before = await board()

    const set = await setMilestone(post, "api", 1, 5)
    const cleared = await setMilestone(post, "web", 9, null)

    expect([set.status, cleared.status]).toEqual([200, 200])
    expect(writes(forgejo)).toEqual([
      { method: "PATCH", path: "/api/v1/repos/acme/api/issues/1", body: { milestone: 5 } },
      { method: "PATCH", path: "/api/v1/repos/acme/web/issues/9", body: { milestone: 0 } },
    ])
    expect(((await set.json()) as CardResult).card).toMatchObject({
      key: "acme/api#1",
      milestone: "2.0",
      column: "todo",
      plan: before.cards.find((card) => card.key === "acme/api#1")?.plan,
    })
    expect(((await cleared.json()) as CardResult).card).toMatchObject({ milestone: null })
    expect(forgejo.issue("acme", "web", 9)?.milestone).toBeNull()
  })

  it.each([
    ["setting the milestone the issue has", "web", 9, 3],
    ["clearing a milestone the issue lacks", "api", 1, null],
  ])("writes nothing when %s", async (_, repo, number, milestoneId) => {
    const { forgejo, post } = await boardSession({ orgs: [milestoneOrg()] })

    const response = await setMilestone(post, repo, number, milestoneId)

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([])
  })

  it("passes on Forgejo's refusals: 403 without issue write access, 502 for an unknown milestone", async () => {
    const org = milestoneOrg()
    for (const repo of org.repos) repo.writers = ["ada"]
    const { forgejo, call, post } = await boardSession({ orgs: [org] })
    const graceCookie = await signIn(call, forgejo, "grace")

    const forbidden = await setMilestone(post, "api", 1, 5, graceCookie)
    const unknown = await setMilestone(post, "api", 1, 77)

    expect([forbidden.status, unknown.status]).toEqual([403, 502])
    expect(forgejo.issue("acme", "api", 1)?.milestone).toBeNull()
  })
})

describe("POST /api/board/comment", () => {
  it("comments as the user and answers with the comment as Forgejo renders it", async () => {
    const { forgejo, call, cookie, post } = await boardSession()

    const response = await post("/api/board/comment", {
      org: "acme",
      repo: "api",
      number: 1,
      body: "Looks <fine>\nto me",
    })

    expect(response.status).toBe(200)
    expect(writes(forgejo)).toEqual([
      {
        method: "POST",
        path: "/api/v1/repos/acme/api/issues/1/comments",
        body: { body: "Looks <fine>\nto me" },
      },
      expect.objectContaining({ method: "POST", path: "/api/v1/markdown" }),
    ])
    const { comment } = (await response.json()) as { comment: unknown }
    expect(comment).toEqual({
      id: expect.any(Number),
      author: { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
      createdAt: "2026-11-07T09:00:00Z",
      bodyHtml: "<p>Looks &lt;fine&gt;<br>\nto me</p>",
      repo: "acme/api",
      repoId: forgejo.repoId("acme", "api"),
    })
    expect(markdownRenders(forgejo)).toEqual([
      { Mode: "comment", Context: "https://forgejo.example/acme/api", Text: "Looks <fine>\nto me" },
    ])
    const detail = await call(
      `/api/board/issue?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}&number=1`,
      {
        headers: { cookie },
      },
    )
    expect(await detail.json()).toMatchObject({ comments: [comment], commentCount: 1 })
    expect(forgejo.issue("acme", "api", 1)?.comments).toBe(1)
  })

  it("posts the comment once when Forgejo rejects the token while rendering it", async () => {
    let renders = 0
    const { forgejo, post } = await boardSession({
      intercept: (method, path) =>
        method === "POST" && path === "/api/v1/markdown" && renders++ === 0
          ? new Response(null, { status: 401 })
          : undefined,
    })

    const response = await post("/api/board/comment", {
      org: "acme",
      repo: "api",
      number: 1,
      body: "Once <only>",
    })

    expect(response.status).toBe(200)
    expect(
      writes(forgejo).filter((write) => write.path === "/api/v1/repos/acme/api/issues/1/comments"),
    ).toHaveLength(1)
    expect(((await response.json()) as { comment: { bodyHtml: string } }).comment.bodyHtml).toBe(
      "<p>Once &lt;only&gt;</p>",
    )
  })

  it("lets someone outside the organization comment when Forgejo allows it", async () => {
    const { forgejo, call, post } = await boardSession()
    const outsiderCookie = await signIn(call, forgejo, "linus")

    const response = await post(
      "/api/board/comment",
      { org: "acme", repo: "web", number: 9, body: "Me too" },
      outsiderCookie,
    )

    expect(response.status).toBe(200)
    expect(
      ((await response.json()) as { comment: { author: { login: string } } }).comment.author.login,
    ).toBe("linus")
  })

  it.each([
    ["an empty body", ""],
    ["a body with surrounding space", " Hi "],
    ["a body over 65535 characters", "x".repeat(65_536)],
  ])("refuses %s without writing", async (_, body) => {
    const { forgejo, post } = await boardSession()

    const response = await post("/api/board/comment", { org: "acme", repo: "api", number: 1, body })

    expect(response.status).toBe(400)
    expect(writes(forgejo)).toEqual([])
  })

  it("comments on a pull request", async () => {
    const { forgejo, post } = await boardSession()

    const response = await post("/api/board/comment", {
      org: "acme",
      repo: "api",
      number: 5,
      body: "Reviewed",
    })

    expect(response.status).toBe(200)
    expect(writes(forgejo)[0]).toEqual({
      method: "POST",
      path: "/api/v1/repos/acme/api/issues/5/comments",
      body: { body: "Reviewed" },
    })
  })

  it("refuses an archived repository, an invalid name or number, and a cross-origin request without writing", async () => {
    const org = boardOrg()
    org.repos.push(boardRepo("old", { archived: true, issues: [boardIssue("old", 1)] }))
    const { forgejo, call, cookie, post } = await boardSession({ orgs: [org] })
    const target = { org: "acme", repo: "api", number: 1, body: "Hello" }

    const responses = await Promise.all([
      post("/api/board/comment", { ...target, repo: "old" }),
      post("/api/board/comment", { ...target, repo: ".." }),
      post("/api/board/comment", { ...target, number: 0 }),
      post("/api/board/comment", { ...target, number: undefined }),
      call("/api/board/comment", {
        method: "POST",
        headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify(target),
      }),
    ])

    expect(responses.map((response) => response.status)).toEqual([403, 400, 400, 400, 403])
    expect(writes(forgejo)).toEqual([])
  })

  it("passes on Forgejo's 403 for a locked issue the user cannot write", async () => {
    const org = boardOrg()
    org.repos[0]?.issues.push(boardIssue("api", 7, { is_locked: true }))
    const { forgejo, call, post } = await boardSession({ orgs: [org] })
    const graceCookie = await signIn(call, forgejo, "grace")

    const response = await post(
      "/api/board/comment",
      { org: "acme", repo: "api", number: 7, body: "Hello" },
      graceCookie,
    )

    expect(response.status).toBe(403)
    expect(forgejo.issue("acme", "api", 7)?.comments).toBe(0)
  })
})

describe("card edits", () => {
  const edits = [
    ["/api/board/assignees", { login: "ada", assigned: true }],
    ["/api/board/labels", { labelId: bug.id, present: true }],
    ["/api/board/milestone", { milestoneId: null }],
    ["/api/board/comment", { body: "Hello" }],
  ] as const

  it.each(edits.filter(([path]) => path !== "/api/board/comment"))(
    "%s refuses an archived repository, a pull request, an invalid name or number, and a cross-origin request without writing",
    async (path, fields) => {
      const org = boardOrg()
      org.repos.push(
        boardRepo("old", {
          archived: true,
          issues: [boardIssue("old", 1, { milestone: { id: 1, title: "x", state: "open" } })],
        }),
      )
      const { forgejo, call, cookie, post } = await boardSession({ orgs: [org] })
      const target = { org: "acme", repo: "api", number: 1, ...fields }

      const responses = await Promise.all([
        post(path, { ...target, repo: "old" }),
        post(path, { ...target, number: 5 }),
        post(path, { ...target, repo: ".." }),
        post(path, { ...target, number: 0 }),
        post(path, { ...target, number: undefined }),
        call(path, {
          method: "POST",
          headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
          body: JSON.stringify(target),
        }),
      ])

      expect(responses.map((response) => response.status)).toEqual([403, 400, 400, 400, 400, 403])
      expect(writes(forgejo)).toEqual([])
    },
  )

  it.each(edits)(
    "%s passes on Forgejo's 403 to a token that may only read",
    async (path, fields) => {
      const org = boardOrg()
      org.repos[0]?.issues.push(
        boardIssue("api", 7, { milestone: { id: 1, title: "x", state: "open" } }),
      )
      const { forgejo, post } = await boardSession({ orgs: [org], tokenScope: "read" })

      const response = await post(path, { org: "acme", repo: "api", number: 7, ...fields })

      expect(response.status).toBe(403)
      expect(forgejo.issue("acme", "api", 7)).toMatchObject({
        labels: [],
        assignees: null,
        comments: 0,
      })
    },
  )
})

describe("a card edit whose repository Forgejo moves as the edit writes", () => {
  const edits = [
    [
      "an assignee",
      "/api/board/assignees",
      { login: "ada", assigned: true },
      "PATCH /api/v1/repos/acme/web/issues/9",
    ],
    [
      "a label",
      "/api/board/labels",
      { labelId: bug.id, present: true },
      "POST /api/v1/repos/acme/web/issues/9/labels",
    ],
  ] as const

  /**
   * The default board over web with issue #9, whose repository `change` renames or transfers once
   * an edit's write of it reaches Forgejo, after the edit read the repository right before it, and
   * the id of the web the member acted on.
   */
  const movingAt = async (write: string) => {
    let change: (() => void) | undefined
    const context = await boardSession({
      orgs: [
        acme([boardRepo("web", { issues: [boardIssue("web", 9)] })]),
        { ...acme([]), name: "globex", full_name: "Globex" },
      ],
      intercept: (method, path) => {
        if (change !== undefined && `${method} ${path}` === write) {
          change()
          change = undefined
        }
        return undefined
      },
    })
    const actedOn = context.actedOn("web")
    const at = (next: () => void) => {
      change = next
    }
    return { ...context, actedOn, at, changed: () => change === undefined }
  }

  it.each(edits)(
    "answers %s edit under the repository's new name when it is renamed as the edit writes",
    async (_what, path, fields, write) => {
      const { forgejo, post, actedOn, at, changed } = await movingAt(write)
      at(() => forgejo.renameRepo("acme", "web", "site"))

      const response = await post(path, {
        org: "acme",
        repo: "web",
        repoId: actedOn,
        number: 9,
        ...fields,
      })

      expect(changed()).toBe(true)
      expect(response.status).toBe(200)
      // Forgejo followed the rename, and the card names the issue where the edit wrote it.
      expect((await response.json()) as CardResult).toMatchObject({
        card: {
          key: "acme/site#9",
          repo: "site",
          repoId: actedOn,
          url: "https://forgejo.example/acme/site/issues/9",
        },
      })
      expect(forgejo.issue("acme", "site", 9)).toMatchObject(
        path === "/api/board/labels"
          ? { labels: [expect.objectContaining({ id: bug.id })] }
          : { assignees: [expect.objectContaining({ login: "ada" })] },
      )
    },
  )

  it.each(edits)(
    "answers %s edit under the other organization when the repository is transferred as the edit writes",
    async (_what, path, fields, write) => {
      const { forgejo, post, actedOn, at, changed } = await movingAt(write)
      at(() => forgejo.transferRepo("acme", "web", "globex"))

      const response = await post(path, {
        org: "acme",
        repo: "web",
        repoId: actedOn,
        number: 9,
        ...fields,
      })

      expect(changed()).toBe(true)
      expect(response.status).toBe(200)
      expect((await response.json()) as CardResult).toMatchObject({
        card: {
          key: "globex/web#9",
          repo: "web",
          repoId: actedOn,
          url: "https://forgejo.example/globex/web/issues/9",
        },
      })
    },
  )
})

describe("GET /api/board/issue", () => {
  const detailOrg = () => {
    const org = boardOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.issues.push(
      boardIssue("api", 7, { body: "Steps to <reproduce>:\nopen the page\n\nIt breaks." }),
    )
    return org
  }

  it("reads an issue of a repository whose id takes 16 digits, up to the largest safe integer", async () => {
    const org = detailOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.id = 1_000_000_000_000_000
    const { call, cookie } = await boardSession({ orgs: [org] })
    const read = (path: string, repoId: string) =>
      call(`${path}&repoId=${repoId}`, { headers: { cookie } })

    const detail = await read("/api/board/issue?org=acme&repo=api&number=7", "1000000000000000")
    const options = await read("/api/board/issue-options?org=acme&repo=api", "1000000000000000")
    const largest = await read("/api/board/issue?org=acme&repo=api&number=7", "9007199254740991")
    const unsafe = await read("/api/board/issue?org=acme&repo=api&number=7", "9007199254740992")

    expect([detail.status, options.status, largest.status, unsafe.status]).toEqual([
      200, 200, 409, 400,
    ])
    expect(await largest.json()).toMatchObject({ code: "issue_replaced" })
  })

  it("answers with the description rendered by Forgejo, to anyone who can read the issue", async () => {
    const { forgejo, call, cookie } = await boardSession({ orgs: [detailOrg()] })
    const outsiderCookie = await signIn(call, forgejo, "linus")

    const member = await call(
      `/api/board/issue?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}&number=7`,
      {
        headers: { cookie },
      },
    )
    const outsider = await call(
      `/api/board/issue?org=ACME&repo=API&repoId=${forgejo.repoId("acme", "api")}&number=7`,
      {
        headers: { cookie: outsiderCookie },
      },
    )

    const detail = {
      key: "acme/api#7",
      bodyHtml: "<p>Steps to &lt;reproduce&gt;:<br>\nopen the page</p>\n<p>It breaks.</p>",
      comments: [],
      commentCount: 0,
    }
    expect([member.status, outsider.status]).toEqual([200, 200])
    expect(await member.json()).toEqual(detail)
    expect(await outsider.json()).toEqual(detail)
    expect(markdownRenders(forgejo)[0]).toEqual({
      Mode: "comment",
      Context: "https://forgejo.example/acme/api",
      Text: "Steps to <reproduce>:\nopen the page\n\nIt breaks.",
    })
  })

  it("refuses to answer the issue of a repository that took the name of the one the member saw", async () => {
    // Before the request, or while the server reads the comments, web is renamed away and next,
    // whose #9 is another issue, takes its name.
    for (const swapAt of ["before", "comments"] as const) {
      let swap: (() => void) | undefined
      const { forgejo, call, cookie } = await boardSession({
        orgs: [
          acme([
            boardRepo("web", { issues: [boardIssue("web", 9, { body: "The web issue" })] }),
            boardRepo("next", { issues: [boardIssue("next", 9, { body: "Another issue" })] }),
          ]),
        ],
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/web/issues/9/comments") swap?.()
          return undefined
        },
      })
      const web = forgejo.repoId("acme", "web")
      swap = () => {
        forgejo.renameRepo("acme", "web", "legacy")
        forgejo.renameRepo("acme", "next", "web")
        swap = undefined
      }
      if (swapAt === "before") swap()

      const response = await call(`/api/board/issue?org=acme&repo=web&repoId=${web}&number=9`, {
        headers: { cookie },
      })

      expect(swap, swapAt).toBeUndefined()
      expect(response.status, swapAt).toBe(409)
      expect(await response.json()).toMatchObject({ code: "issue_replaced" })
      expect(markdownRenders(forgejo), swapAt).toEqual([])
    }
  })

  it("refuses another repository's comments though the name comes back before the issue read", async () => {
    // A stale panel asks for web's #9 while next has web's name, and next gives it back while the
    // server reads the comments, so the issue read answers web's issue.
    let giveBack: (() => void) | undefined
    const { forgejo, call, cookie } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9, { body: "The web issue" })] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { body: "Another issue" })] }),
        ]),
      ],
      intercept: (method, path) => {
        if (method === "GET" && path === "/api/v1/repos/acme/web/issues/9") giveBack?.()
        return undefined
      },
    })
    const web = forgejo.repoId("acme", "web")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    giveBack = () => {
      forgejo.renameRepo("acme", "web", "next")
      forgejo.renameRepo("acme", "legacy", "web")
      giveBack = undefined
    }

    const response = await call(`/api/board/issue?org=acme&repo=web&repoId=${web}&number=9`, {
      headers: { cookie },
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(markdownRenders(forgejo)).toEqual([])
  })

  it("answers 409, not 404, when the repository that took the name has no such issue", async () => {
    const { forgejo, call, cookie } = await boardSession({
      orgs: [acme([boardRepo("web", { issues: [boardIssue("web", 9)] }), boardRepo("next")])],
    })
    const web = forgejo.repoId("acme", "web")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")

    const response = await call(`/api/board/issue?org=acme&repo=web&repoId=${web}&number=9`, {
      headers: { cookie },
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
  })

  it("answers an empty description without asking Forgejo to render it", async () => {
    const { forgejo, call, cookie } = await boardSession()

    const response = await call(
      `/api/board/issue?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}&number=1`,
      {
        headers: { cookie },
      },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      key: "acme/api#1",
      bodyHtml: "",
      comments: [],
      commentCount: 0,
    })
    expect(markdownRenders(forgejo)).toEqual([])
  })

  it("answers the latest 20 comments oldest first, each rendered like the description, and the full count", async () => {
    const org = boardOrg()
    const commentRecords = Array.from({ length: 52 }, (_, index) =>
      issueComment(
        "api",
        7,
        100 + index,
        index % 2 === 0 ? ada : grace,
        index === 51 ? "" : `Comment **${index}**`,
        `2026-11-0${1 + Math.floor(index / 10)}T09:${String(index).padStart(2, "0")}:00Z`,
      ),
    )
    org.repos[0]?.issues.push(boardIssue("api", 7, { commentRecords }))
    const { forgejo, call, cookie } = await boardSession({ orgs: [org] })

    const response = await call(
      `/api/board/issue?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}&number=7`,
      {
        headers: { cookie },
      },
    )

    expect(response.status).toBe(200)
    const detail = (await response.json()) as {
      comments: Array<{
        id: number
        author: { login: string }
        createdAt: string
        bodyHtml: string
      }>
      commentCount: number
    }
    expect(detail.commentCount).toBe(52)
    expect(detail.comments.map((comment) => comment.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => 132 + index),
    )
    expect(detail.comments[0]).toEqual({
      id: 132,
      author: { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
      createdAt: "2026-11-04T09:32:00Z",
      bodyHtml: "<p>Comment **32**</p>",
      repo: "acme/api",
      repoId: forgejo.repoId("acme", "api"),
    })
    expect(detail.comments[19]).toMatchObject({ id: 151, author: { login: "grace" }, bodyHtml: "" })
    const renders = markdownRenders(forgejo) as Array<{
      Mode: string
      Context: string
      Text: string
    }>
    expect(renders.map((render) => render.Text).sort()).toEqual(
      Array.from({ length: 19 }, (_, index) => `Comment **${index + 32}**`).sort(),
    )
    expect(new Set(renders.map((render) => `${render.Mode} ${render.Context}`))).toEqual(
      new Set(["comment https://forgejo.example/acme/api"]),
    )
  })

  it("renders at most four Markdown texts at once", async () => {
    const org = boardOrg()
    const commentRecords = Array.from({ length: 20 }, (_, index) =>
      issueComment("api", 7, 100 + index, ada, `Comment ${index}`, "2026-11-01T09:00:00Z"),
    )
    org.repos[0]?.issues.push(boardIssue("api", 7, { body: "Body", commentRecords }))
    const forgejo = createFakeForgejo({ orgs: [org], otherUsers: [grace, outsider] })
    let open = 0
    let mostOpen = 0
    const call = tabulo(async (request) => {
      if (new URL(request.url).pathname !== "/api/v1/markdown") return forgejo.fetch(request)
      open += 1
      mostOpen = Math.max(mostOpen, open)
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      open -= 1
      return forgejo.fetch(request)
    })
    const cookie = await signIn(call, forgejo)

    const response = await call(
      `/api/board/issue?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}&number=7`,
      {
        headers: { cookie },
      },
    )

    expect(response.status).toBe(200)
    expect(markdownRenders(forgejo)).toHaveLength(21)
    expect(mostOpen).toBe(4)
  })

  it.each([
    ["no number", `/api/board/issue?org=acme&repo=api&repoId=${testRepoId("api")}`, 400],
    ["no repository id", "/api/board/issue?org=acme&repo=api&number=1", 400],
    ["repository id zero", "/api/board/issue?org=acme&repo=api&repoId=0&number=1", 400],
    ["number zero", `/api/board/issue?org=acme&repo=api&repoId=${testRepoId("api")}&number=0`, 400],
    ["a path in the repository", "/api/board/issue?org=acme&repo=..&repoId=1&number=1", 400],
  ])("answers %s with HTTP 400", async (_, path, status) => {
    const { call, cookie } = await boardSession()

    const response = await call(path, { headers: { cookie } })

    expect(response.status).toBe(status)
  })

  it("answers 404 for an issue Forgejo does not have", async () => {
    const { forgejo, call, cookie } = await boardSession()

    const response = await call(
      `/api/board/issue?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}&number=99`,
      { headers: { cookie } },
    )

    expect(response.status).toBe(404)
  })
})

describe("GET /api/board/issue-options", () => {
  it("lists labels without status column or archived labels, open milestones, and assignable users", async () => {
    const org = boardOrg()
    org.labels = [...org.labels, retired, { ...bug, id: 22, name: "Kind/Old", is_archived: true }]
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.writers = ["ada"]
    api.triagers = ["grace"]
    api.labels = [
      repoLabel("api", 30, "Status/Review", "00aabb", true),
      repoLabel("api", 31, "Status/Abandoned", "999999", true),
      repoLabel("api", 32, "Area/Docs", "0075ca", false),
    ]
    api.milestones = [
      milestone(5, "2.0"),
      milestone(6, "1.9", "closed"),
      milestone(7, "2.1"),
      milestone(8, "3.0"),
    ]
    const forgejo = createFakeForgejo({
      orgs: [org],
      otherUsers: [grace, outsider],
      maxPageSize: 2,
    })
    const call = tabulo(forgejo.fetch)
    const outsiderCookie = await signIn(call, forgejo, "linus")

    const response = await call(
      `/api/board/issue-options?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}`,
      { headers: { cookie: outsiderCookie } },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      labels: [
        { id: 32, name: "Area/Docs", color: "#0075ca", org: false },
        { id: 20, name: "Kind/Bug", color: "#d73a4a", org: true },
        { id: 21, name: "Priority/High", color: "#b60205", org: true },
        { id: 31, name: "Status/Abandoned", color: "#999999", org: false },
      ],
      milestones: [
        { id: 5, title: "2.0" },
        { id: 7, title: "2.1" },
        { id: 8, title: "3.0" },
      ],
      assignees: [
        { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
        { login: "grace", avatarUrl: "https://forgejo.example/avatars/grace" },
      ],
    })
    expect(
      forgejo.requests
        .filter((r) => r.path === "/api/v1/repos/acme/api/milestones")
        .map((r) => r.query.get("state")),
    ).toEqual(["open", "open"])
  })

  it("says whose each label is, of two of one name, and of one named another's id", async () => {
    // The organization and api each have a label named 40, and api one named the organization's
    // label's id, which a removal by that identifier finds first (`removedInstead`).
    const org = boardOrg()
    org.labels = [...org.labels, label(40, "40", "0075ca", false)]
    const api = org.repos[0]
    if (api === undefined) throw new Error("fixture has no api repository")
    api.labels = [
      repoLabel("api", 41, "40", "00aabb", false),
      repoLabel("api", 42, "20", "999999", false),
    ]
    const { forgejo, call, cookie } = await boardSession({ orgs: [org] })

    const response = await call(
      `/api/board/issue-options?org=acme&repo=api&repoId=${forgejo.repoId("acme", "api")}`,
      { headers: { cookie } },
    )

    expect(response.status).toBe(200)
    const { labels } = (await response.json()) as { labels: Array<{ id: number; org: boolean }> }
    expect(labels.map(({ id, org }) => [id, org])).toEqual([
      [42, false],
      [40, true],
      [41, false],
      [20, true],
      [21, true],
    ])
  })

  it("refuses the options of a repository that took the name of the one the member saw", async () => {
    // Before the request, or while the server reads the repository's labels, web is renamed away
    // and next takes its name.
    for (const swapAt of ["before", "labels"] as const) {
      let swap: (() => void) | undefined
      const { forgejo, call, cookie } = await boardSession({
        orgs: [
          acme([
            boardRepo("web", { milestones: [milestone(5, "Web 1.0")] }),
            boardRepo("next", { milestones: [milestone(6, "Next 1.0")] }),
          ]),
        ],
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/web/labels") swap?.()
          return undefined
        },
      })
      const web = forgejo.repoId("acme", "web")
      swap = () => {
        forgejo.renameRepo("acme", "web", "legacy")
        forgejo.renameRepo("acme", "next", "web")
        swap = undefined
      }
      if (swapAt === "before") swap()

      const response = await call(`/api/board/issue-options?org=acme&repo=web&repoId=${web}`, {
        headers: { cookie },
      })

      expect(swap, swapAt).toBeUndefined()
      expect(response.status, swapAt).toBe(409)
      expect(await response.json()).toEqual({
        code: "repo_replaced",
        error: "acme/web is now another repository: it was renamed or replaced meanwhile",
      })
    }
  })

  it("refuses another repository's options though the name comes back before the repository read", async () => {
    // A stale picker asks for web's options while next has web's name, and next gives it back
    // after the server read the labels, before it reads the repository.
    let labelsRead = false
    let giveBack: (() => void) | undefined
    const { forgejo, call, cookie } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { milestones: [milestone(5, "Web 1.0")] }),
          boardRepo("next", { milestones: [milestone(6, "Next 1.0")] }),
        ]),
      ],
      intercept: (method, path) => {
        if (method !== "GET") return undefined
        if (path === "/api/v1/repos/acme/web/labels") labelsRead = true
        else if (labelsRead && path === "/api/v1/repos/acme/web") giveBack?.()
        return undefined
      },
    })
    const web = forgejo.repoId("acme", "web")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    giveBack = () => {
      forgejo.renameRepo("acme", "web", "next")
      forgejo.renameRepo("acme", "legacy", "web")
      giveBack = undefined
    }

    const response = await call(`/api/board/issue-options?org=acme&repo=web&repoId=${web}`, {
      headers: { cookie },
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "repo_replaced" })
  })

  it("answers 409, not the 404 of an options read, when another repository took the name", async () => {
    let swapped = false
    const { forgejo, call, cookie } = await boardSession({
      orgs: [acme([boardRepo("web"), boardRepo("next")])],
      // The repository that took the name lets the user read no assignees.
      intercept: (method, path) =>
        swapped && method === "GET" && path === "/api/v1/repos/acme/web/assignees"
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
    })
    const web = forgejo.repoId("acme", "web")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    swapped = true

    const response = await call(`/api/board/issue-options?org=acme&repo=web&repoId=${web}`, {
      headers: { cookie },
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "repo_replaced" })
  })

  it.each([
    ["no repository", "/api/board/issue-options?org=acme&repoId=1", 400],
    ["a path for a repository", "/api/board/issue-options?org=acme&repo=..&repoId=1", 400],
    ["no repository id", "/api/board/issue-options?org=acme&repo=api", 400],
    ["repository id zero", "/api/board/issue-options?org=acme&repo=api&repoId=0", 400],
    [
      "a repository Forgejo does not have",
      "/api/board/issue-options?org=acme&repo=nope&repoId=1",
      404,
    ],
  ])("answers %s with HTTP %i", async (_, path, status) => {
    const { call, cookie } = await boardSession()

    const response = await call(path, { headers: { cookie } })

    expect(response.status).toBe(status)
  })
})

describe("a write to an issue whose repository's name another repository took since", () => {
  /**
   * The default board over web and next, each with an issue #9, after web became legacy and next
   * took its name, and the id of the web the member acted on.
   */
  const swapped = async () => {
    const context = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
    })
    const actedOn = context.actedOn("web")
    context.forgejo.renameRepo("acme", "web", "legacy")
    context.forgejo.renameRepo("acme", "next", "web")
    return { ...context, actedOn }
  }

  it("refuses a move with 409 issue_replaced and writes nothing", async () => {
    const { forgejo, move, actedOn } = await swapped()
    const before = await planRows()

    const response = await move({
      repo: "web",
      repoId: actedOn,
      number: 9,
      fromColumn: "todo",
      toColumn: "Status/In Progress",
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("refuses a move to an end when the names swap while the server reads the column", async () => {
    let swap: (() => void) | undefined
    let webReads = 0
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // The move's own read of web comes first, then the read of the column for its end.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web") {
          webReads += 1
          if (webReads === 2) swap()
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }
    const before = await planRows()

    const response = await move({
      repo: "web",
      repoId: id,
      number: 9,
      fromColumn: "todo",
      toColumn: "Status/In Progress",
      end: "top",
    })

    expect(webReads).toBeGreaterThanOrEqual(2)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("refuses a move to an end when the column read lists the issues of the repository that took the name", async () => {
    let swap: (() => void) | undefined
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // The read of the column for the end reads web, then lists its issues: after the swap.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web/issues") {
          swap()
          swap = undefined
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }
    const before = await planRows()

    const response = await move({
      repo: "web",
      repoId: id,
      number: 9,
      fromColumn: "todo",
      toColumn: "Status/In Progress",
      end: "top",
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("refuses a move beside a card when the names swap after the server read the card and its neighbour", async () => {
    let swap: (() => void) | undefined
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", {
            issues: [boardIssue("web", 5), boardIssue("web", 9, { labels: [inProgress] })],
          }),
          boardRepo("next", {
            issues: [boardIssue("next", 9, { title: "Replacement", labels: [inProgress] })],
          }),
        ]),
      ],
      // A move to Todo that removes an organization's status label reads the repository's labels
      // after reading the card and its neighbours, and before it writes.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web/labels") {
          swap()
          swap = undefined
        }
        return undefined
      },
    })
    const placed = await move({ repo: "web", number: 5, toColumn: "todo", end: "top" })
    expect(placed.status).toBe(200)
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }
    const before = await planRows()

    const response = await move({
      repo: "web",
      repoId: id,
      number: 9,
      fromColumn: "Status/In Progress",
      toColumn: "todo",
      afterKey: "acme/web#5",
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(forgejo.issue("acme", "web", 9)?.labels).toEqual([inProgress])
    expect(await planRows()).toEqual(before)
  })

  it("refuses a move beside a card whose repository's name another repository took, with 409 board_changed", async () => {
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("api", { issues: [boardIssue("api", 3)] }),
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
    })
    // The member saw web's #9 planned in Todo; next's #9 is planned there too.
    for (const repo of ["web", "next"]) {
      expect((await move({ repo, number: 9, toColumn: "todo", end: "top" })).status).toBe(200)
    }
    const seen = actedOn("web")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const [before, written] = [await planRows(), writes(forgejo).length]

    const response = await move({
      repo: "api",
      number: 3,
      toColumn: "todo",
      afterKey: "acme/web#9",
      afterRepoId: seen,
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "board_changed" })
    expect(writes(forgejo)).toHaveLength(written)
    expect(await planRows()).toEqual(before)
  })

  it("moves a card beside one the board showed after the organization renamed its repository", async () => {
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("api", { issues: [boardIssue("api", 3)] }),
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
        ]),
      ],
    })
    // The member saw web's #9 planned in Todo; web was renamed site since, and Forgejo redirects web.
    expect((await move({ repo: "web", number: 9, toColumn: "todo", end: "top" })).status).toBe(200)
    const seen = actedOn("web")
    forgejo.renameRepo("acme", "web", "site")

    const response = await move({
      repo: "api",
      number: 3,
      toColumn: "todo",
      afterKey: "acme/web#9",
      afterRepoId: seen,
    })

    expect(response.status).toBe(200)
    const rankOf = (rows: ReadonlyArray<Record<string, unknown>>, repoId: number) =>
      String(rows.find((row) => row.repo_id === repoId)?.rank)
    const rows = await planRows()
    expect(rankOf(rows, seen) < rankOf(rows, actedOn("api"))).toBe(true)
  })

  it("answers 400 to a move of a card beside itself under its repository's old name", async () => {
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("api", { issues: [boardIssue("api", 3)] }),
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
        ]),
      ],
    })
    expect((await move({ repo: "web", number: 9, toColumn: "todo", end: "top" })).status).toBe(200)
    expect((await move({ repo: "api", number: 3, toColumn: "todo", end: "top" })).status).toBe(200)
    const seen = actedOn("web")
    forgejo.renameRepo("acme", "web", "site")
    const [before, written] = [await planRows(), writes(forgejo).length]

    // site#9 and web#9 name one issue, each with web's id, since Forgejo redirects web.
    const response = await move({
      repo: "site",
      repoId: seen,
      number: 9,
      fromColumn: "todo",
      toColumn: "todo",
      afterKey: "acme/web#9",
      afterRepoId: seen,
    })

    expect(response.status).toBe(400)
    expect(writes(forgejo)).toHaveLength(written)
    expect(await planRows()).toEqual(before)
  })

  it.each([
    ["afterKey", { afterKey: "acme/web#9", beforeKey: null }],
    ["beforeKey", { afterKey: null, beforeKey: "acme/web#9" }],
  ])(
    "answers 400 to a move whose %s names no repository id, so it never lands beside another repository's issue under the key",
    async (_, neighbours) => {
      const { forgejo, post, actedOn } = await boardSession({
        orgs: [
          acme([
            boardRepo("api", { issues: [boardIssue("api", 3)] }),
            boardRepo("web", { issues: [boardIssue("web", 9)] }),
            boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
          ]),
        ],
      })
      // The member saw web's #9 planned in Todo; next's #9, planned there too, takes its key.
      for (const repo of ["web", "next"]) {
        const planned = await post("/api/board/move", {
          org: "acme",
          board: "default",
          repo,
          repoId: actedOn(repo),
          number: 9,
          fromColumn: "todo",
          toColumn: "todo",
          place: { _tag: "End", end: "top" },
        })
        expect(planned.status).toBe(200)
      }
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
      const [before, written] = [await planRows(), writes(forgejo).length]

      const response = await post("/api/board/move", {
        org: "acme",
        board: "default",
        repo: "api",
        repoId: actedOn("api"),
        number: 3,
        fromColumn: "todo",
        toColumn: "todo",
        place: { _tag: "Between", ...neighbours },
      })

      expect(response.status).toBe(400)
      expect(writes(forgejo)).toHaveLength(written)
      expect(await planRows()).toEqual(before)
    },
  )

  it("stops a move between its Forgejo writes when the names swap after the first", async () => {
    let swap: (() => void) | undefined
    let issueReads = 0
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", {
            issues: [boardIssue("web", 9, { state: "closed", labels: [review] })],
          }),
          boardRepo("next", {
            issues: [boardIssue("next", 9, { title: "Replacement", state: "closed" })],
          }),
        ]),
      ],
      // A move of a closed card to Todo removes its status label, reads the issue back, then
      // reopens it. The swap comes before the read back.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web/issues/9") {
          issueReads += 1
          if (issueReads === 2) {
            swap()
            swap = undefined
          }
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }

    const response = await move({ repo: "web", repoId: id, number: 9, toColumn: "todo" })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: "move_partly_applied" })
    expect(writes(forgejo).map(({ method, path }) => `${method} ${path}`)).toEqual([
      `DELETE /api/v1/repos/acme/web/issues/9/labels/${encodeURIComponent(review.name)}`,
    ])
    expect(forgejo.issue("acme", "web", 9)?.state).toBe("closed")
    expect(forgejo.issue("acme", "legacy", 9)).toMatchObject({ state: "closed", labels: [] })
  })

  it("refuses a move within its column when the names swap while the server reads the column", async () => {
    let swap: (() => void) | undefined
    let webReads = 0
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // The move's own read of web comes first, then the read of the column for its end.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web") {
          webReads += 1
          if (webReads === 2) {
            swap()
            swap = undefined
          }
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }
    const before = await planRows()

    const response = await move({
      repo: "web",
      repoId: id,
      number: 9,
      fromColumn: "todo",
      toColumn: "todo",
      end: "top",
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("stops a move right before its second Forgejo write when the names swap after the first read back", async () => {
    let swap: (() => void) | undefined
    let webReads = 0
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", {
            issues: [boardIssue("web", 9, { state: "closed", labels: [review] })],
          }),
          boardRepo("next", {
            issues: [boardIssue("next", 9, { title: "Replacement", state: "closed" })],
          }),
        ]),
      ],
      // The move reads web, again to list the column's top, before removing the label, and before
      // reopening.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web") {
          webReads += 1
          if (webReads === 4) {
            swap()
            swap = undefined
          }
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }

    const response = await move({ repo: "web", repoId: id, number: 9, toColumn: "todo" })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: "move_partly_applied" })
    expect(writes(forgejo).map(({ method, path }) => `${method} ${path}`)).toEqual([
      `DELETE /api/v1/repos/acme/web/issues/9/labels/${encodeURIComponent(review.name)}`,
    ])
    expect(forgejo.issue("acme", "web", 9)?.state).toBe("closed")
  })

  it("stops a move whose status label lands on the issue of the repository that took the name, and plans nothing", async () => {
    let swap: (() => void) | undefined
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // Another repository takes the name between the read of the repository right before the
      // label's write and the write, which Forgejo answers with the labels alone.
      intercept: (method, path) => {
        if (
          swap !== undefined &&
          method === "POST" &&
          path === "/api/v1/repos/acme/web/issues/9/labels"
        ) {
          swap()
          swap = undefined
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }

    const response = await move({ repo: "web", repoId: id, number: 9, toColumn: "Status/Review" })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: "move_partly_applied" })
    expect(forgejo.issue("acme", "legacy", 9)?.labels).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("stops a move whose repository is renamed between the read right before its write and the write, and plans nothing", async () => {
    let rename: (() => void) | undefined
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [acme([boardRepo("web", { issues: [boardIssue("web", 9)] })])],
      // Forgejo redirects the old name, so the label lands on the issue under the new name.
      intercept: (method, path) => {
        if (
          rename !== undefined &&
          method === "POST" &&
          path === "/api/v1/repos/acme/web/issues/9/labels"
        ) {
          rename()
          rename = undefined
        }
        return undefined
      },
    })
    const id = actedOn("web")
    rename = () => forgejo.renameRepo("acme", "web", "site")

    const response = await move({ repo: "web", repoId: id, number: 9, toColumn: "Status/Review" })

    expect(rename).toBeUndefined()
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: "move_partly_applied" })
    expect(forgejo.issue("acme", "site", 9)?.labels.map((label) => label.name)).toEqual([
      review.name,
    ])
    expect(await planRows()).toEqual([])
  })

  it("keeps a status someone set between a move's label and its read back, and answers where the issue is", async () => {
    let added = false
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [acme([boardRepo("web", { issues: [boardIssue("web", 9)] })])],
      // Someone moves the issue to Review once Tabulo added In Progress, before its read back.
      intercept: (method, path) => {
        if (method === "POST" && path === "/api/v1/repos/acme/web/issues/9/labels") added = true
        else if (added && method === "GET" && path === "/api/v1/repos/acme/web/issues/9") {
          added = false
          Object.assign(forgejo.issue("acme", "web", 9) ?? {}, { labels: [review] })
        }
        return undefined
      },
    })

    const response = await move({
      repo: "web",
      repoId: actedOn("web"),
      number: 9,
      toColumn: "Status/In Progress",
    })

    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: "move_partly_applied" })
    expect(forgejo.issue("acme", "web", 9)?.labels.map((label) => label.name)).toEqual([
      review.name,
    ])
    expect(await planRows()).toEqual([])
  })

  it("keeps a column-named label someone renamed between a move's label and its read back", async () => {
    let added = false
    const own = repoLabel("web", 41, "Status/In Progress", "aa00ff", false)
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { labels: [own], issues: [boardIssue("web", 9, { labels: [own] })] }),
        ]),
      ],
      // Someone renames the repository's label once Tabulo added Review, before its read back.
      intercept: (method, path) => {
        if (method === "POST" && path === "/api/v1/repos/acme/web/issues/9/labels") added = true
        else if (added && method === "GET" && path === "/api/v1/repos/acme/web/issues/9") {
          added = false
          const issue = forgejo.issue("acme", "web", 9)
          Object.assign(issue ?? {}, {
            labels: issue?.labels.map((label) =>
              label.id === own.id ? { ...label, name: "Kind/Needs QA" } : label,
            ),
          })
        }
        return undefined
      },
    })

    const response = await move({
      repo: "web",
      repoId: actedOn("web"),
      number: 9,
      toColumn: "Status/Review",
    })

    expect(response.status).toBe(200)
    expect(
      forgejo
        .issue("acme", "web", 9)
        ?.labels.map((label) => label.name)
        .sort(),
    ).toEqual(["Kind/Needs QA", review.name])
  })

  it("refuses a move within its column when its repository is renamed while the server reads the column", async () => {
    let rename: (() => void) | undefined
    let webReads = 0
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [acme([boardRepo("web", { issues: [boardIssue("web", 9)] })])],
      // The move's own read of web comes first, then the read of the column for its end.
      intercept: (method, path) => {
        if (rename !== undefined && method === "GET" && path === "/api/v1/repos/acme/web") {
          webReads += 1
          if (webReads === 2) {
            rename()
            rename = undefined
          }
        }
        return undefined
      },
    })
    const id = actedOn("web")
    rename = () => forgejo.renameRepo("acme", "web", "legacy")
    const before = await planRows()

    const response = await move({
      repo: "web",
      repoId: id,
      number: 9,
      fromColumn: "todo",
      toColumn: "todo",
      end: "top",
    })

    expect(rename).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "off_board" })
    expect(writes(forgejo)).toEqual([])
    expect(await planRows()).toEqual(before)
  })

  it("stops a move between its Forgejo writes when its repository is renamed after the first", async () => {
    let rename: (() => void) | undefined
    let webReads = 0
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", {
            issues: [boardIssue("web", 9, { state: "closed", labels: [review] })],
          }),
        ]),
      ],
      // The move reads web, again to list the column's top, before removing the label, and before
      // reopening.
      intercept: (method, path) => {
        if (rename !== undefined && method === "GET" && path === "/api/v1/repos/acme/web") {
          webReads += 1
          if (webReads === 4) {
            rename()
            rename = undefined
          }
        }
        return undefined
      },
    })
    const id = actedOn("web")
    rename = () => forgejo.renameRepo("acme", "web", "legacy")

    const response = await move({ repo: "web", repoId: id, number: 9, toColumn: "todo" })

    expect(rename).toBeUndefined()
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ code: "move_partly_applied" })
    expect(writes(forgejo).map(({ method, path }) => `${method} ${path}`)).toEqual([
      `DELETE /api/v1/repos/acme/web/issues/9/labels/${encodeURIComponent(review.name)}`,
    ])
    expect(forgejo.issue("acme", "legacy", 9)?.state).toBe("closed")
  })

  it("refuses a move whose issue read answers another repository's pull request, as a stale board", async () => {
    // The repository read answers web; the issue read, after another repository took the name,
    // answers that repository's pull request #9.
    let forged: (() => Response) | undefined
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", {
            issues: [
              boardIssue("next", 9, {
                title: "A pull request",
                pull_request: { merged: false, merged_at: null, draft: false, html_url: "" },
              }),
            ],
          }),
        ]),
      ],
      intercept: (method, path) =>
        method === "GET" && path === "/api/v1/repos/acme/web/issues/9" ? forged?.() : undefined,
    })
    const id = actedOn("web")
    const pull = forgejo.issue("acme", "next", 9)
    if (pull === undefined) throw new Error("next has no #9")
    forged = () =>
      Response.json({
        ...pull,
        repository: { ...pull.repository, name: "web", full_name: "acme/web" },
      })

    const response = await move({ repo: "web", repoId: id, number: 9, toColumn: "done" })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "board_changed" })
    expect(writes(forgejo)).toEqual([])
  })

  it("refuses a move whose issue read answers another repository's issue though a neighbour fails to load", async () => {
    // The repository read answers web; the issue read, after another repository took the name,
    // answers that repository's #9, and the neighbour's read fails.
    let forged: (() => Response) | undefined
    const { forgejo, move, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("api", { issues: [boardIssue("api", 3)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      intercept: (method, path) => {
        if (method !== "GET" || forged === undefined) return undefined
        if (path === "/api/v1/repos/acme/web/issues/9") return forged()
        if (path === "/api/v1/repos/acme/api/issues/3") {
          return Response.json({ message: "Internal Server Error" }, { status: 500 })
        }
        return undefined
      },
    })
    const id = actedOn("web")
    const replacement = forgejo.issue("acme", "next", 9)
    if (replacement === undefined) throw new Error("next has no #9")
    forged = () =>
      Response.json({
        ...replacement,
        repository: { ...replacement.repository, name: "web", full_name: "acme/web" },
      })

    const response = await move({
      repo: "web",
      repoId: id,
      number: 9,
      toColumn: "done",
      afterKey: "acme/api#3",
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "board_changed" })
    expect(writes(forgejo)).toEqual([])
  })

  it.each([
    ["labels", "/api/v1/orgs/acme/labels", 404],
    ["repositories, which the unchanged default board lists,", "/api/v1/orgs/acme/repos", 500],
  ])(
    "refuses a move of another repository's issue though the organization's %s fail to load",
    async (_, failing, status) => {
      let swapped = false
      const { forgejo, move, actedOn } = await boardSession({
        orgs: [
          acme([
            boardRepo("web", { issues: [boardIssue("web", 9)] }),
            boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
          ]),
        ],
        intercept: (method, path) =>
          swapped && method === "GET" && path === failing
            ? Response.json({ message: "Failed" }, { status })
            : undefined,
      })
      const id = actedOn("web")
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
      swapped = true

      const response = await move({
        repo: "web",
        repoId: id,
        number: 9,
        fromColumn: "todo",
        toColumn: "done",
      })

      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: "issue_replaced" })
      expect(writes(forgejo)).toEqual([])
    },
  )

  it("refuses a card edit of another repository's issue though the organization's labels fail to load", async () => {
    let swapped = false
    const { forgejo, post, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      intercept: (method, path) =>
        swapped && method === "GET" && path === "/api/v1/orgs/acme/labels"
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
    })
    const id = actedOn("web")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    swapped = true

    const response = await post("/api/board/labels", {
      org: "acme",
      repo: "web",
      repoId: id,
      number: 9,
      labelId: bug.id,
      present: true,
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
  })

  it("refuses to answer a label removal with the issue of the repository that took the name", async () => {
    let swap: (() => void) | undefined
    let issueReads = 0
    const { forgejo, post, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9, { labels: [bug] })] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // The edit reads the issue, removes the label, and reads the issue back after the swap.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web/issues/9") {
          issueReads += 1
          if (issueReads === 2) {
            swap()
            swap = undefined
          }
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }

    const response = await post("/api/board/labels", {
      org: "acme",
      repo: "web",
      repoId: id,
      number: 9,
      labelId: bug.id,
      present: false,
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(forgejo.issue("acme", "legacy", 9)?.labels).toEqual([])
  })

  it("refuses to answer a label addition with the issue of the repository that took the name", async () => {
    let swap: (() => void) | undefined
    const { forgejo, post, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // Another repository takes the name between the read of the repository right before the
      // label's write and the write, which Forgejo answers with the labels alone.
      intercept: (method, path) => {
        if (
          swap !== undefined &&
          method === "POST" &&
          path === "/api/v1/repos/acme/web/issues/9/labels"
        ) {
          swap()
          swap = undefined
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }

    const response = await post("/api/board/labels", {
      org: "acme",
      repo: "web",
      repoId: id,
      number: 9,
      labelId: bug.id,
      present: true,
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(forgejo.issue("acme", "legacy", 9)?.labels).toEqual([])
  })

  it("refuses a card edit when the names swap while the server reads what it needs", async () => {
    let swap: (() => void) | undefined
    const own = repoLabel("web", 40, "Needs design", "aa00ff", false)
    const { forgejo, post, actedOn } = await boardSession({
      orgs: [
        acme([
          boardRepo("web", { labels: [own], issues: [boardIssue("web", 9)] }),
          boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
        ]),
      ],
      // A label of the repository's own is read after the issue, before the write.
      intercept: (method, path) => {
        if (swap !== undefined && method === "GET" && path === "/api/v1/repos/acme/web/labels") {
          swap()
          swap = undefined
        }
        return undefined
      },
    })
    const id = actedOn("web")
    swap = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }

    const response = await post("/api/board/labels", {
      org: "acme",
      repo: "web",
      repoId: id,
      number: 9,
      labelId: own.id,
      present: true,
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
  })

  it.each([
    [
      "/api/board/move",
      {
        board: "default",
        fromColumn: "todo",
        toColumn: "Status/In Progress",
        place: { _tag: "End", end: "top" },
      },
    ],
    ["/api/board/assignees", { login: "ada", assigned: true }],
    ["/api/board/labels", { labelId: review.id, present: true }],
    ["/api/board/milestone", { milestoneId: null }],
  ])(
    "refuses %s with 409 issue_replaced when the repository that took the name lacks the issue",
    async (path, fields) => {
      const { forgejo, post, actedOn } = await boardSession({
        orgs: [
          acme([
            boardRepo("web", { issues: [boardIssue("web", 9)] }),
            boardRepo("next", { issues: [] }),
          ]),
        ],
      })
      const id = actedOn("web")
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")

      const response = await post(path, {
        org: "acme",
        repo: "web",
        repoId: id,
        number: 9,
        ...fields,
      })

      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: "issue_replaced" })
      expect(writes(forgejo)).toEqual([])
    },
  )

  it.each([
    ["/api/board/assignees", { login: "ada", assigned: true }],
    ["/api/board/labels", { labelId: review.id, present: true }],
    ["/api/board/milestone", { milestoneId: null }],
    ["/api/board/comment", { body: "Meant for the old web" }],
  ])("refuses %s with 409 issue_replaced and writes nothing", async (path, fields) => {
    const { forgejo, post, actedOn } = await swapped()

    const response = await post(path, {
      org: "acme",
      repo: "web",
      repoId: actedOn,
      number: 9,
      ...fields,
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    expect(writes(forgejo)).toEqual([])
  })

  it.each([
    [
      "a move",
      "/api/board/move",
      {
        board: "default",
        fromColumn: "todo",
        toColumn: "Status/In Progress",
        place: { _tag: "End", end: "top" },
      },
      [
        "GET /api/v1/orgs/acme",
        "GET /api/v1/orgs/acme/repos",
        "GET /api/v1/orgs/acme/labels",
        "GET /api/v1/user/orgs",
        "GET /api/v1/repos/acme/web",
        "GET /api/v1/repos/acme/web/issues/9",
        "GET /api/v1/repos/acme/web",
        "GET /api/v1/repos/acme/web/issues",
        // The read of the repository right before the write.
        "GET /api/v1/repos/acme/web",
        "POST /api/v1/repos/acme/web/issues/9/labels",
        // Forgejo answers the labels alone; the issue read back says whose issue took them.
        "GET /api/v1/repos/acme/web/issues/9",
      ],
    ],
    [
      "an assignee",
      "/api/board/assignees",
      { login: "ada", assigned: true },
      [
        "GET /api/v1/repos/acme/web",
        "GET /api/v1/repos/acme/web/issues/9",
        "GET /api/v1/orgs/acme/labels",
        // The read of the repository right before the write.
        "GET /api/v1/repos/acme/web",
        "PATCH /api/v1/repos/acme/web/issues/9",
      ],
    ],
    [
      "a label",
      "/api/board/labels",
      { labelId: bug.id, present: true },
      [
        "GET /api/v1/repos/acme/web",
        "GET /api/v1/repos/acme/web/issues/9",
        "GET /api/v1/orgs/acme/labels",
        // The read of the repository right before the write.
        "GET /api/v1/repos/acme/web",
        "POST /api/v1/repos/acme/web/issues/9/labels",
        // Forgejo answers the labels alone; the issue read back says whose issue took them.
        "GET /api/v1/repos/acme/web/issues/9",
      ],
    ],
    [
      "a milestone",
      "/api/board/milestone",
      { milestoneId: 3 },
      [
        "GET /api/v1/repos/acme/web",
        "GET /api/v1/repos/acme/web/issues/9",
        "GET /api/v1/orgs/acme/labels",
        // The read of the repository right before the write.
        "GET /api/v1/repos/acme/web",
        "PATCH /api/v1/repos/acme/web/issues/9",
      ],
    ],
    [
      "a comment",
      "/api/board/comment",
      { body: "Same as ever" },
      [
        "GET /api/v1/repos/acme/web",
        "POST /api/v1/repos/acme/web/issues/9/comments",
        "POST /api/v1/markdown",
      ],
    ],
  ])(
    "makes %s no rename hit with only the Forgejo requests it needs",
    async (_, path, fields, made) => {
      const web = boardRepo("web", {
        issues: [boardIssue("web", 9)],
        milestones: [milestone(3, "1.0")],
      })
      const { forgejo, post, actedOn } = await boardSession({ orgs: [acme([web])] })
      const asked = forgejo.requests.length

      const response = await post(path, {
        org: "acme",
        repo: "web",
        repoId: actedOn("web"),
        number: 9,
        ...fields,
      })

      expect(response.status).toBe(200)
      const requests = forgejo.requests.slice(asked).map(({ method, path }) => `${method} ${path}`)
      expect(requests.sort()).toEqual([...made].sort())
    },
  )

  it("lets a card edit through when the name moved with the repository the member acted on", async () => {
    const { forgejo, post, actedOn } = await boardSession({
      orgs: [acme([boardRepo("web", { issues: [boardIssue("web", 9)] })])],
    })
    const id = actedOn("web")
    forgejo.renameRepo("acme", "web", "site")

    const response = await post("/api/board/comment", {
      org: "acme",
      repo: "web",
      repoId: id,
      number: 9,
      body: "Still the same issue",
    })

    expect(response.status).toBe(200)
    expect(writes(forgejo).map(({ path }) => path)).toContain(
      "/api/v1/repos/acme/site/issues/9/comments",
    )
  })
})
