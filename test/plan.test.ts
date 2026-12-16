import { beforeEach, describe, expect, it } from "vitest"
import type { Board, Plan } from "../src/shared/api.ts"
import type { FakeForgejoFixtures } from "./fake-forgejo.ts"
import { boardIssue, boardRepo, inProgress } from "./fixtures.ts"
import {
  addSprint,
  backlogPlacement,
  clearPlanTables,
  plan,
  planOrg,
  renamedBetweenReads,
  saveDefault,
  session,
  sprintPlacement,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

describe("GET /api/plan", () => {
  it("lists every open issue of the board's repositories without a plan, hidden columns too", async () => {
    const { post, get } = await session()
    await saveDefault(post, ["api", "web", "secret"], ["Status/Review"])

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.items.map((item) => [item.key, item.column, item.plan])).toEqual([
      ["acme/api#1", "todo", null],
      ["acme/api#2", "Status/In Progress", null],
      ["acme/web#9", "Status/Review", null],
      ["acme/secret#4", "todo", null],
    ])
    expect(answer.items[1]).toEqual({
      key: "acme/api#2",
      repo: "api",
      repoId: expect.any(Number),
      number: 2,
      title: "Retry failed webhooks",
      url: "https://forgejo.example/acme/api/issues/2",
      state: "open",
      labels: [
        {
          id: inProgress.id,
          name: "Status/In Progress",
          color: "#fbca04",
          exclusive: true,
          org: true,
          column: true,
        },
        { id: 20, name: "Kind/Bug", color: "#d73a4a", exclusive: false, org: true, column: false },
      ],
      assignees: [],
      milestone: null,
      author: { login: "ada", avatarUrl: "https://forgejo.example/avatars/ada" },
      comments: 0,
      createdAt: "2026-10-01T08:00:00Z",
      updatedAt: "2026-11-01T08:00:00Z",
      closedAt: null,
      column: "Status/In Progress",
      readOnlyReason: null,
      plan: null,
    })
    expect(answer).toMatchObject({
      org: "acme",
      board: { id: "default", repos: ["api", "web", "secret"], unreadableRepos: 0 },
      viewerCanArrange: true,
      sprints: [],
      unlisted: {},
      failedRepos: [],
    })
    expect(answer.columns.map((column) => column.key)).toEqual([
      "todo",
      "Status/Backlog",
      "Status/In Progress",
      "Status/Review",
      "done",
    ])
  })

  it("names no repository the user cannot read and counts it unreadable", async () => {
    const { get, post, cookies } = await session()
    await saveDefault(post, ["api", "web", "secret"])
    expect((await post("/api/plan/place", backlogPlacement("secret", 4))).status).toBe(200)

    const response = await get("/api/plan?org=acme", cookies.grace)
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(text).not.toMatch(/secret|Acquisition/i)
    const answer = JSON.parse(text) as Plan
    expect(answer.board).toMatchObject({ repos: ["api", "web"], unreadableRepos: 1 })
    expect(answer.items.map((item) => item.key)).toEqual(["acme/api#1", "acme/api#2", "acme/web#9"])
  })

  it("names a repository whose listing fails and lists the others' issues", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("broken", { failIssueListing: true }))
    const { forgejo, get } = await session({ orgs: [org] })

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.failedRepos).toEqual([
      { repo: "broken", message: "Forgejo had a problem (HTTP 500); try again in a moment" },
    ])
    // The unchanged default board lists the organization's repositories by name.
    expect(answer.board.repos).toEqual(["api", "broken", "secret", "web"])
    // It names only the repositories whose issues it listed, by name and id.
    expect(answer.readRepos).toEqual(
      ["api", "secret", "web"].map((repo) => ({ repo, repoId: forgejo.repoId("acme", repo) })),
    )
    expect(answer.items.map((item) => item.key)).toEqual([
      "acme/api#1",
      "acme/api#2",
      "acme/secret#4",
      "acme/web#9",
    ])
  })

  it("names a repository with too many open issues as failed and lists none of them", async () => {
    // At two issues a page, 201 open issues need more than the 100 pages one listing may take.
    const org = planOrg()
    org.repos.push(
      boardRepo("huge", {
        issues: Array.from({ length: 201 }, (_, index) => boardIssue("huge", index + 1)),
      }),
    )
    const { get, post } = await session({ orgs: [org], maxPageSize: 2 })
    await saveDefault(post, ["api", "huge"])

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.board.repos).toEqual(["api", "huge"])
    expect(answer.failedRepos).toEqual([
      { repo: "huge", message: "Too many open issues for Tabulo to read in one request" },
    ])
    expect(answer.items.map((item) => item.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("answers a plan with the issue's rank, sprint, estimate, and epic", async () => {
    const { get, post } = await session()
    const placed = await post("/api/plan/place", backlogPlacement("web", 9))

    const answer = await plan(await get("/api/plan?org=acme"))

    const { plan: stored } = (await placed.json()) as { plan: Plan["items"][number]["plan"] }
    expect(answer.items.find((item) => item.key === "acme/web#9")?.plan).toEqual(stored)
    expect(stored).toEqual({
      rank: expect.any(String),
      sprint: null,
      points: null,
      epic: null,
      listChanges: 0,
      revision: 1,
    })
  })

  it("answers 404 for an organization Forgejo hides and board_not_found for an unknown board", async () => {
    const org = { ...planOrg(), hiddenFrom: ["linus"] }
    const { get, cookies } = await session({ orgs: [org] })

    const hidden = await get("/api/plan?org=acme", cookies.linus)
    const unknown = await get("/api/plan?org=acme&board=abcd1234")

    expect(hidden.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({
      error: "There is no such board",
      code: "board_not_found",
    })
  })

  it("names the other boards' open sprints its items are in, and only those the user reads an item of", async () => {
    const { get, post, cookies, forgejo } = await session()
    const boardOf = async (name: string, repos: ReadonlyArray<string>) =>
      ((await (await post("/api/boards", { org: "acme", name, repos })).json()) as Board).board.id
    const apiBoard = await boardOf("API", ["api"])
    const secretBoard = await boardOf("Secret", ["secret"])
    const theirs = await addSprint(post, { board: apiBoard, name: "Theirs" })
    await addSprint(post, { board: apiBoard, name: "Empty" })
    const hidden = await addSprint(post, { board: secretBoard, name: "Hidden" })
    const own = await addSprint(post, { name: "Own" })
    const placeIn = async (board: string, repo: string, number: number, sprint: number) =>
      expect(
        (await post("/api/plan/place", { ...sprintPlacement(repo, number, sprint), board })).status,
      ).toBe(200)
    await placeIn(apiBoard, "api", 1, theirs.id)
    await placeIn(secretBoard, "secret", 4, hidden.id)
    await placeIn("default", "web", 9, own.id)

    const answer = await plan(await get("/api/plan?org=acme"))
    expect(answer.otherSprints).toEqual([
      { id: theirs.id, board: apiBoard, name: "Theirs", state: "planned", version: 1 },
      { id: hidden.id, board: secretBoard, name: "Hidden", state: "planned", version: 1 },
    ])
    // Grace cannot read secret, so no item of hers is in Hidden, which her answer does not name.
    const hers = await plan(await get("/api/plan?org=acme", cookies.grace))
    expect(hers.otherSprints).toEqual([
      { id: theirs.id, board: apiBoard, name: "Theirs", state: "planned", version: 1 },
    ])
    // It names each at the version its plans' read found it, which every change raises.
    const started = await post("/api/sprints/start", {
      org: "acme",
      sprint: theirs.id,
      version: theirs.version,
    })
    expect(started.status).toBe(200)
    expect((await plan(await get("/api/plan?org=acme", cookies.grace))).otherSprints).toEqual([
      { id: theirs.id, board: apiBoard, name: "Theirs", state: "active", version: 2 },
    ])
    // A board's own plan names its sprints in `sprints`, never in `otherSprints`.
    const apiPlan = await plan(await get(`/api/plan?org=acme&board=${apiBoard}`))
    expect(apiPlan.otherSprints).toEqual([])

    // The plan lists a closed issue only in a sprint of its own board, so once acme/api#1 closed,
    // no item is in Theirs, which the answer no longer names.
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-11-06T10:00:00Z",
      updated_at: "2026-11-06T10:00:00Z",
    })
    const after = await plan(await get("/api/plan?org=acme"))
    expect(after.items.map((item) => item.key)).not.toContain("acme/api#1")
    expect(after.otherSprints).toEqual([
      { id: hidden.id, board: secretBoard, name: "Hidden", state: "planned", version: 1 },
    ])
  })

  it("writes no row", async () => {
    const { get, post, cookies } = await session()
    expect((await post("/api/plan/place", backlogPlacement("api", 2))).status).toBe(200)
    const before = await storedRows()

    await plan(await get("/api/plan?org=acme"))
    await plan(await get("/api/plan?org=acme", cookies.grace))

    expect(await storedRows()).toEqual(before)
  })
})

describe("a renamed repository's plans", () => {
  it("keep their rank once the board names the new name", async () => {
    const { forgejo, get, post } = await session()
    const placed = await post("/api/plan/place", backlogPlacement("web", 9))
    const { plan: before } = (await placed.json()) as { plan: { rank: string } }
    forgejo.renameRepo("acme", "web", "site")
    await saveDefault(post, ["api", "site"])

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.items.find((item) => item.number === 9)).toMatchObject({
      key: "acme/site#9",
      repo: "site",
      plan: { rank: before.rank, sprint: null },
    })
  })

  it("answer 409 off_board to a write that names the old name and write nothing", async () => {
    const { forgejo, post } = await session()
    expect((await post("/api/plan/place", backlogPlacement("web", 9))).status).toBe(200)
    forgejo.renameRepo("acme", "web", "site")
    const before = await storedRows()

    const response = await post("/api/plan/place", backlogPlacement("web", 9))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "The board no longer shows web",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answer 409 off_board to a write that names the old name when the issue read fails", async () => {
    const org = planOrg()
    const repos = org.repos.map((repo) =>
      repo.name === "web" ? { ...repo, failIssueReads: true } : repo,
    )
    const { forgejo, post } = await session({ orgs: [{ ...org, repos }] })
    forgejo.renameRepo("acme", "web", "site")
    const before = await storedRows()

    const response = await post("/api/plan/place", backlogPlacement("web", 9))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "The board no longer shows web",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answer 409 off_board, not the archived refusal, to a write that names an archived repository's old name", async () => {
    const org = planOrg()
    const repos = org.repos.map((repo) =>
      repo.name === "web" ? { ...repo, archived: true } : repo,
    )
    const { forgejo, post } = await session({ orgs: [{ ...org, repos }] })
    forgejo.renameRepo("acme", "web", "site")
    const before = await storedRows()

    const response = await post("/api/plan/place", backlogPlacement("web", 9))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "The board no longer shows web",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("answer 404 to a write whose repository another took the name of between its reads", async () => {
    const { post, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues/9")
    const before = await storedRows()
    rename()

    const response = await post("/api/plan/place", backlogPlacement("web", 9))

    expect(response.status).toBe(404)
    expect(await storedRows()).toEqual(before)
  })

  it("answer 409 off_board to a write whose repository was renamed between its reads, as a move", async () => {
    // Round 18: a move stored a rank when only its issue read named the new name; both refuse.
    const { post, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues/9", [
      ["web", "site"],
    ])
    const before = await storedRows()
    rename()

    const response = await post("/api/plan/place", backlogPlacement("web", 9))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "off_board",
      error: "The board no longer shows web",
    })
    expect(await storedRows()).toEqual(before)
  })

  it("never show one repository's plan on another's issue renamed into its name between reads", async () => {
    const { post, get, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues")
    expect((await post("/api/plan/place", backlogPlacement("web", 9))).status).toBe(200)
    await saveDefault(post, ["api", "web"])
    rename()

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.board).toMatchObject({ repos: ["api"], unreadableRepos: 1 })
    expect(answer.items.map((item) => item.key)).toEqual(["acme/api#1", "acme/api#2"])
  })
})

describe("a repository renamed between a board's reads", () => {
  it("is unreadable on the plan when it was renamed after its own read", async () => {
    const { post, get, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues", [
      ["web", "site"],
    ])
    await saveDefault(post, ["api", "web"])
    rename()

    const response = await get("/api/plan?org=acme")
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(text).not.toMatch(/site/)
    const answer = await plan(new Response(text))
    expect(answer.board).toMatchObject({ repos: ["api"], unreadableRepos: 1 })
    expect(answer.items.map((item) => item.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("is unreadable on the plan when an archived repository took its name after its read", async () => {
    const { post, get, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues", [
      ["web", "legacy"],
      ["attic", "web"],
    ])
    await saveDefault(post, ["api", "web"])
    rename()

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.board).toMatchObject({ repos: ["api"], unreadableRepos: 1 })
    expect(answer.items.map((item) => item.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("lists no issue twice on the plan when two repositories swap names", async () => {
    // web's own read answers the first repository, and its listing, read after the swap, the
    // second; next's read answers the first under its new name. Both names answered the first, so
    // neither can be trusted.
    const { post, get, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues", [
      ["web", "swap"],
      ["next", "web"],
      ["swap", "next"],
    ])
    await saveDefault(post, ["api", "web", "next"])
    rename()

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.board).toMatchObject({ repos: ["api"], unreadableRepos: 2 })
    expect(answer.items.map((item) => [item.key, item.title])).toEqual([
      ["acme/api#1", "Plain open issue"],
      ["acme/api#2", "Retry failed webhooks"],
    ])
  })

  it("are both unreadable when a rename between their reads gives two names one repository", async () => {
    const org = planOrg()
    org.repos.push(
      boardRepo("hold", { issues: [boardIssue("hold", 4, { title: "Held" })] }),
      boardRepo("next", { issues: [boardIssue("next", 7, { title: "Replacement" })] }),
    )
    let armed = false
    let release = () => {}
    const held = new Promise<void>((settle) => {
      release = settle
    })
    // Two repositories load at once: holding `hold` makes `next` start only once `web` has
    // finished, and its first request renames `web` into its name.
    const intercept: FakeForgejoFixtures["intercept"] = (method, path) => {
      if (!armed || method !== "GET") return undefined
      if (path.startsWith("/api/v1/repos/acme/hold")) return held.then(() => undefined)
      if (path.startsWith("/api/v1/repos/acme/next")) {
        armed = false
        forgejo.renameRepo("acme", "next", "gone")
        forgejo.renameRepo("acme", "web", "next")
        release()
      }
      return undefined
    }
    const { forgejo, get, post } = await session({ orgs: [org], intercept })
    await saveDefault(post, ["web", "hold", "next"])
    armed = true

    const response = await get("/api/plan?org=acme")

    expect(response.status).toBe(200)
    const answer = await plan(response)
    expect(answer.board).toMatchObject({ repos: ["hold"], unreadableRepos: 2 })
    expect(answer.items.map((item) => item.key)).toEqual(["acme/hold#4"])
  })

  it("are both unreadable when the second name's listing fails after it read the same repository", async () => {
    const org = planOrg()
    org.repos.push(
      boardRepo("hold", { issues: [boardIssue("hold", 4, { title: "Held" })] }),
      boardRepo("next", { issues: [boardIssue("next", 7, { title: "Replacement" })] }),
    )
    let armed = false
    let release = () => {}
    const held = new Promise<void>((settle) => {
      release = settle
    })
    const intercept: FakeForgejoFixtures["intercept"] = (method, path) => {
      if (!armed || method !== "GET") return undefined
      if (path.startsWith("/api/v1/repos/acme/hold")) return held.then(() => undefined)
      if (path === "/api/v1/repos/acme/next/issues") {
        return new Response(JSON.stringify({ message: "internal error" }), { status: 500 })
      }
      if (path === "/api/v1/repos/acme/next") {
        forgejo.renameRepo("acme", "next", "gone")
        forgejo.renameRepo("acme", "web", "next")
        release()
      }
      return undefined
    }
    const { forgejo, get, post } = await session({ orgs: [org], intercept })
    await saveDefault(post, ["web", "hold", "next"])
    armed = true

    const response = await get("/api/plan?org=acme")

    expect(response.status).toBe(200)
    const answer = await plan(response)
    expect(answer.board).toMatchObject({ repos: ["hold"], unreadableRepos: 2 })
    expect(answer.failedRepos).toEqual([])
    expect(answer.items.map((item) => item.key)).toEqual(["acme/hold#4"])
  })

  it("is unreadable on the board as on the plan, with no card under its old name", async () => {
    const { post, get, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues", [
      ["web", "site"],
    ])
    await saveDefault(post, ["api", "web"])
    rename()

    const response = await get("/api/board?org=acme")
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(text).not.toMatch(/site/)
    const answer = JSON.parse(text) as { board: Board; cards: ReadonlyArray<{ key: string }> }
    expect(answer.board).toMatchObject({ repos: ["api"], unreadableRepos: 1 })
    expect(answer.cards.map((card) => card.key).sort()).toEqual([
      "acme/api#1",
      "acme/api#2",
      "acme/api#3",
    ])
  })
})
