import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import type {
  Board,
  CreateCardResult,
  MoveCardResult,
  Plan,
  SavedBoardResult,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeForgejoFixtures } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, grace, outsider, review } from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"
import { clearPlanTables } from "./plan-session.ts"

// The write contract of moves, new issues, and placements: each names the board it was made on,
// sends an end of a list as an end, and the server finds that end on the board as it is now.

beforeEach(clearPlanTables)

const closedOn = (day: string) => ({
  state: "closed" as const,
  closed_at: `${day}T09:00:00Z`,
  updated_at: `${day}T09:00:00Z`,
})

const endsOrg = () =>
  acme([
    boardRepo("api", {
      writers: ["ada", "grace"],
      issues: [
        boardIssue("api", 1),
        boardIssue("api", 2),
        boardIssue("api", 3),
        boardIssue("api", 4, { labels: [review] }),
        boardIssue("api", 5, closedOn("2026-11-06")),
        boardIssue("api", 6, closedOn("2026-10-01")),
      ],
    }),
    boardRepo("web", {
      writers: ["ada", "grace"],
      issues: [boardIssue("web", 1), boardIssue("web", 2)],
    }),
    boardRepo("mobile", { writers: ["ada", "grace"], issues: [boardIssue("mobile", 1)] }),
    boardRepo("secret", {
      writers: ["ada", "grace"],
      hiddenFrom: ["grace"],
      issues: [boardIssue("secret", 1)],
    }),
  ])

const TOP = { _tag: "End", end: "top" } as const
const BOTTOM = { _tag: "End", end: "bottom" } as const

type Place =
  | typeof TOP
  | typeof BOTTOM
  | {
      readonly _tag: "Between"
      readonly afterKey: string | null
      readonly beforeKey: string | null
      readonly afterRepoId?: number | undefined
      readonly beforeRepoId?: number | undefined
    }
  | { readonly _tag: "Rank"; readonly rank: string }

type FakeForgejo = ReturnType<typeof createFakeForgejo>

/** Forgejo as Tabulo reaches it: the fake itself, or the fake as `outbound` makes it answer. */
type Outbound = (forgejo: FakeForgejo) => (request: Request) => Promise<Response>

const session = async (
  fixtures: Partial<FakeForgejoFixtures> = {},
  outbound: Outbound = (forgejo) => forgejo.fetch,
) => {
  const orgs = fixtures.orgs ?? [endsOrg()]
  const forgejo = createFakeForgejo({ otherUsers: [grace, outsider], ...fixtures, orgs })
  // Each repository's Forgejo id as the session starts, by name, which a placement names as the
  // member saw it, also once the repository is renamed.
  const repoIds = new Map(
    orgs.flatMap((org) =>
      org.repos.flatMap((repo) =>
        repo.issues[0] === undefined
          ? []
          : [[repo.name, forgejo.issue(org.name, repo.name, repo.issues[0].number)?.repository.id]],
      ),
    ),
  )
  const clock = createFakeClock()
  const call = tabulo(outbound(forgejo), { clock: clock.clock })
  const cookies = {
    ada: await signIn(call, forgejo),
    grace: await signIn(call, forgejo, "grace"),
    linus: await signIn(call, forgejo, "linus"),
  }
  const post = (path: string, body: unknown, cookie = cookies.ada) =>
    postJson(call, cookie, path, body)
  const read = async <A>(path: string, cookie = cookies.ada) => {
    const response = await call(path, { headers: { cookie } })
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  const newBoard = async (name: string, repos: ReadonlyArray<string>) => {
    const response = await post("/api/boards", { org: "acme", name, repos })
    expect(response.status).toBe(200)
    return ((await response.json()) as SavedBoardResult).board.id
  }
  /** The column Forgejo has the issue in, which the client saw. */
  const inForgejo = (repo: string, number: number) => {
    const issue = forgejo.issue("acme", repo, number)
    if (issue === undefined || issue.state === "closed") return "done"
    return issue.labels.find((label) => label.name.startsWith("Status/"))?.name ?? "todo"
  }
  const move = (
    body: {
      readonly board?: string
      readonly repo: string
      readonly number: number
      readonly toColumn: string
      readonly place: Place
    },
    cookie = cookies.ada,
  ) =>
    post(
      "/api/board/move",
      {
        org: "acme",
        board: "default",
        fromColumn: inForgejo(body.repo, body.number),
        repoId: repoIds.get(body.repo),
        ...body,
      },
      cookie,
    )
  const create = (
    body: { readonly board?: string; readonly repo: string; readonly column: string },
    cookie = cookies.ada,
  ) =>
    post(
      "/api/board/issues",
      {
        org: "acme",
        board: "default",
        title: "New issue",
        repoId: repoIds.get(body.repo),
        ...body,
      },
      cookie,
    )
  const place = (
    body: { readonly board?: string; readonly repo: string; readonly number: number },
    to: Place,
    cookie = cookies.ada,
  ) =>
    post(
      "/api/plan/place",
      {
        org: "acme",
        board: "default",
        repoId: repoIds.get(body.repo),
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: null,
        place: to,
        ...body,
      },
      cookie,
    )
  const ok = async <A>(response: Response | Promise<Response>) => {
    const answer = await response
    expect(answer.status, await answer.clone().text()).toBe(200)
    return (await answer.json()) as A
  }
  /** Puts open issues in the plan in this order, at the bottom of the default board's backlog. */
  const plant = async (keys: ReadonlyArray<string>) => {
    for (const key of keys) {
      const [repo = "", number = ""] = key.replace("acme/", "").split("#")
      await ok(place({ repo, number: Number(number) }, BOTTOM))
    }
  }
  /** The keys the board shows in `column`, in its order. */
  const column = async (board: string, key: string, cookie = cookies.ada) =>
    (await read<Board>(`/api/board?org=acme&board=${board}`, cookie)).cards
      .filter((card) => card.column === key)
      .map((card) => card.key)
  /** The planned keys of the board's backlog, in its order. */
  const backlog = async (board: string, cookie = cookies.ada) =>
    (await read<Plan>(`/api/plan?org=acme&board=${board}`, cookie)).items
      .flatMap((item) =>
        item.plan?.sprint === null ? [{ key: item.key, rank: item.plan.rank }] : [],
      )
      .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
      .map((item) => item.key)
  /** The stored rank of an issue, also of one that no board shows. */
  const rankOf = async (repo: string, number: number) => {
    const repoId = forgejo.issue("acme", repo, number)?.repository.id
    const row = await env.DB.prepare(
      "SELECT rank FROM issue_plans WHERE org = 'acme' AND repo_id = ?1 AND number = ?2",
    )
      .bind(repoId, number)
      .first<{ rank: string }>()
    return row?.rank
  }
  const planRows = async () =>
    (await env.DB.prepare("SELECT * FROM issue_plans ORDER BY repo_id, number").all()).results
  /** The writes Tabulo made to Forgejo's API, which leaves out signing in. */
  const forgejoWrites = () =>
    forgejo.requests.filter(
      (request) => request.method !== "GET" && request.path.startsWith("/api/v1/"),
    )
  return {
    forgejo,
    clock,
    cookies,
    post,
    read,
    newBoard,
    move,
    create,
    place,
    ok,
    plant,
    column,
    backlog,
    rankOf,
    planRows,
    forgejoWrites,
  }
}

describe("a move to an end of a column", () => {
  it("lands first or last among the planned cards the board it names shows there, across repositories, leaving the card itself out", async () => {
    const { newBoard, plant, move, ok, column } = await session()
    const board = await newBoard("Mixed", ["api", "web"])
    await plant(["web#1", "mobile#1", "api#1", "web#2", "api#2"].map((key) => `acme/${key}`))

    await ok(move({ board, repo: "api", number: 2, toColumn: "todo", place: TOP }))
    expect(await column(board, "todo")).toEqual([
      "acme/api#2",
      "acme/web#1",
      "acme/api#1",
      "acme/web#2",
      "acme/api#3",
    ])

    await ok(move({ board, repo: "web", number: 1, toColumn: "todo", place: BOTTOM }))
    await ok(move({ board, repo: "api", number: 2, toColumn: "todo", place: TOP }))
    expect(await column(board, "todo")).toEqual([
      "acme/api#2",
      "acme/api#1",
      "acme/web#2",
      "acme/web#1",
      "acme/api#3",
    ])
    // mobile#1, which the board does not read, kept its place: api#2 went directly above
    // api#1, the board's first card, and below mobile#1.
    expect(await column("default", "todo")).toEqual([
      "acme/mobile#1",
      "acme/api#2",
      "acme/api#1",
      "acme/web#2",
      "acme/web#1",
      "acme/api#3",
      "acme/secret#1",
    ])
  })

  it("lands below the column's last planned card when it comes from another column", async () => {
    const { newBoard, plant, move, ok, column } = await session()
    const board = await newBoard("Mixed", ["api", "web"])
    await plant(["acme/api#1", "acme/web#1"])
    await ok(move({ board, repo: "api", number: 4, toColumn: "Status/Review", place: BOTTOM }))

    await ok(move({ board, repo: "api", number: 2, toColumn: "Status/Review", place: BOTTOM }))
    await ok(move({ board, repo: "web", number: 2, toColumn: "Status/Review", place: TOP }))

    expect(await column(board, "Status/Review")).toEqual(["acme/web#2", "acme/api#4", "acme/api#2"])
  })

  it("resolves on the default board as it stands before anyone changed it", async () => {
    const { plant, move, ok, column } = await session()
    await plant(["acme/web#1", "acme/api#1"])

    await ok(move({ repo: "mobile", number: 1, toColumn: "todo", place: TOP }))

    expect((await column("default", "todo")).slice(0, 3)).toEqual([
      "acme/mobile#1",
      "acme/web#1",
      "acme/api#1",
    ])
  })

  it("goes first or last in Done among the issues closed within its window, as the clock moves", async () => {
    const { clock, move, ok, column, rankOf } = await session()
    // api#6 closed before the window, api#5 within it.
    await ok(move({ repo: "api", number: 6, toColumn: "done", place: BOTTOM }))
    await ok(move({ repo: "api", number: 5, toColumn: "done", place: BOTTOM }))

    await ok(move({ repo: "api", number: 1, toColumn: "done", place: TOP }))

    expect(await column("default", "done")).toEqual(["acme/api#1", "acme/api#5"])
    const [six, one, five] = await Promise.all([
      rankOf("api", 6),
      rankOf("api", 1),
      rankOf("api", 5),
    ])
    expect([six, one, five].toSorted()).toEqual([six, one, five])

    // Thirteen and a half days on, api#5 (closed on 6 November) has left the window, and api#1
    // (closed on 7 November by the move) has not.
    clock.advance(13.5 * 24 * 60 * 60 * 1000)
    await ok(move({ repo: "api", number: 2, toColumn: "done", place: BOTTOM }))

    expect(await column("default", "done")).toEqual(["acme/api#1", "acme/api#2"])
    const two = await rankOf("api", 2)
    expect([one, two, five].toSorted()).toEqual([one, two, five])
  })
})

describe("a new issue", () => {
  it("goes above the first card of another repository in its column", async () => {
    const { newBoard, plant, create, ok, column } = await session()
    const mixed = await newBoard("Mixed", ["api", "web"])
    const apiOnly = await newBoard("API", ["api"])
    await plant(["acme/web#1", "acme/api#1"])

    const { card } = await ok<{ card: { key: string } }>(
      create({ board: mixed, repo: "api", column: "todo" }),
    )

    expect(card.key).toBe("acme/api#7")
    expect((await column(mixed, "todo")).slice(0, 3)).toEqual([
      "acme/api#7",
      "acme/web#1",
      "acme/api#1",
    ])
    expect((await column(apiOnly, "todo")).slice(0, 2)).toEqual(["acme/api#7", "acme/api#1"])
  })

  it("ignores the repositories the board does not read and those the member cannot read", async () => {
    const { newBoard, plant, create, ok, column, cookies } = await session()
    const board = await newBoard("With secret", ["api", "secret"])
    await plant(["acme/secret#1", "acme/mobile#1", "acme/api#1"])

    await ok(create({ board, repo: "api", column: "todo" }, cookies.grace))

    expect((await column(board, "todo", cookies.grace)).slice(0, 2)).toEqual([
      "acme/api#7",
      "acme/api#1",
    ])
    // Ada reads secret: the new issue went directly above api#1, the first card grace saw, and
    // secret#1 and mobile#1 kept their places.
    expect((await column("default", "todo")).slice(0, 4)).toEqual([
      "acme/secret#1",
      "acme/mobile#1",
      "acme/api#7",
      "acme/api#1",
    ])
  })

  it("counts a repository the member can read now, at the board version they read before", async () => {
    const { forgejo, newBoard, plant, create, ok, column, cookies, read } = await session()
    const board = await newBoard("With secret", ["api", "secret"])
    await plant(["acme/secret#1", "acme/api#1"])
    await ok(create({ board, repo: "api", column: "todo" }, cookies.grace))
    const before = await read<Board>(`/api/board?org=acme&board=${board}`, cookies.grace)
    forgejo.repo("acme", "secret").hiddenFrom = []

    await ok(create({ board, repo: "api", column: "todo" }, cookies.grace))

    const after = await read<Board>(`/api/board?org=acme&board=${board}`, cookies.grace)
    expect(after.board.version).toBe(before.board.version)
    expect((await column(board, "todo", cookies.grace)).slice(0, 4)).toEqual([
      "acme/api#8",
      "acme/secret#1",
      "acme/api#7",
      "acme/api#1",
    ])
  })

  it("made twice at the top gets two ranks, both above the column's old first card", async () => {
    const { newBoard, plant, create, ok, column, rankOf } = await session()
    const board = await newBoard("Mixed", ["api", "web"])
    await plant(["acme/web#1", "acme/api#1"])

    await ok(create({ board, repo: "api", column: "todo" }))
    await ok(create({ board, repo: "web", column: "todo" }))

    expect((await column(board, "todo")).slice(0, 4)).toEqual([
      "acme/web#3",
      "acme/api#7",
      "acme/web#1",
      "acme/api#1",
    ])
    expect(await rankOf("web", 3)).not.toBe(await rankOf("api", 7))
  })
})

describe("a placement at an end of the backlog", () => {
  it("lands first or last among the planned issues of the board's plan in no sprint", async () => {
    const { newBoard, plant, place, ok, backlog } = await session()
    const board = await newBoard("Mixed", ["api", "web"])
    await plant(["acme/api#1", "acme/mobile#1", "acme/web#1"])

    await ok(place({ board, repo: "api", number: 2 }, TOP))
    await ok(place({ board, repo: "web", number: 2 }, BOTTOM))
    await ok(place({ board, repo: "api", number: 1 }, BOTTOM))

    expect(await backlog(board)).toEqual(["acme/api#2", "acme/web#1", "acme/web#2", "acme/api#1"])
    expect(await backlog("default")).toEqual([
      "acme/api#2",
      "acme/mobile#1",
      "acme/web#1",
      "acme/web#2",
      "acme/api#1",
    ])
  })
})

describe("the move answer", () => {
  it("says where the card was, and Undo from it puts the card back there", async () => {
    const { plant, move, ok, column, rankOf } = await session()
    await plant(["acme/web#1", "acme/api#1", "acme/web#2"])
    const rank = await rankOf("api", 1)

    const moved = await ok<MoveCardResult>(
      move({ repo: "api", number: 1, toColumn: "Status/Review", place: TOP }),
    )
    const fresh = await ok<MoveCardResult>(
      move({ repo: "api", number: 2, toColumn: "Status/Review", place: BOTTOM }),
    )

    expect(moved.was).toEqual({ column: "todo", rank })
    expect(fresh.was).toEqual({ column: "todo", rank: null })
    await ok(
      move({
        repo: "api",
        number: 1,
        toColumn: moved.was.column,
        place: { _tag: "Rank", rank: moved.was.rank ?? "" },
      }),
    )
    await ok(move({ repo: "api", number: 2, toColumn: fresh.was.column, place: BOTTOM }))
    expect((await column("default", "todo")).slice(0, 5)).toEqual([
      "acme/web#1",
      "acme/api#1",
      "acme/web#2",
      "acme/api#2",
      "acme/api#3",
    ])
  })
})

describe("a write the board it names no longer takes", () => {
  it("is refused, and nothing is written in Forgejo or D1", async () => {
    const { newBoard, post, move, create, place, ok, plant, planRows, forgejoWrites, cookies } =
      await session()
    await plant(["acme/api#1"])
    const webOnly = await newBoard("Web", ["web"])
    const hiding = await newBoard("Hiding", ["api"])
    await ok(
      post("/api/boards/update", {
        org: "acme",
        board: hiding,
        version: 1,
        name: "Hiding",
        repos: ["api"],
        columns: [],
        hidden: ["Status/Review"],
        dropUnreadable: false,
      }),
    )
    const gone = await newBoard("Gone", ["api"])
    expect(
      (await post("/api/boards/delete", { org: "acme", board: gone, version: 1 })).status,
    ).toBe(200)
    const rows = await planRows()
    const writes = forgejoWrites().length

    const refusals = [
      [move({ board: webOnly, repo: "api", number: 2, toColumn: "todo", place: TOP }), 409, "api"],
      [create({ board: webOnly, repo: "api", column: "todo" }), 409, "api"],
      [place({ board: webOnly, repo: "api", number: 2 }, TOP), 409, "api"],
      [
        move({ board: hiding, repo: "api", number: 2, toColumn: "Status/Review", place: TOP }),
        409,
        "the Review column",
      ],
      [create({ board: hiding, repo: "api", column: "Status/Review" }), 409, "the Review column"],
      [move({ board: gone, repo: "api", number: 2, toColumn: "todo", place: TOP }), 404, null],
      [create({ board: gone, repo: "api", column: "todo" }), 404, null],
      [place({ board: gone, repo: "api", number: 2 }, TOP), 404, null],
      [create({ board: "nosuchbd", repo: "api", column: "todo" }), 404, null],
      [
        move({ repo: "api", number: 2, toColumn: "todo", place: TOP }, cookies.linus),
        403,
        undefined,
      ],
      [create({ repo: "api", column: "todo" }, cookies.linus), 403, undefined],
      [place({ repo: "api", number: 2 }, TOP, cookies.linus), 403, undefined],
    ] as const

    for (const [request, status, what] of refusals) {
      const response = await request
      expect(response.status).toBe(status)
      const body = await response.json()
      if (what === null) expect(body).toMatchObject({ code: "board_not_found" })
      else if (what !== undefined) {
        expect(body).toEqual({
          error: `The board no longer shows ${what}`,
          code: what.endsWith(" column") ? "column_hidden" : "off_board",
        })
      }
    }
    expect(forgejoWrites()).toHaveLength(writes)
    expect(await planRows()).toEqual(rows)
  })

  it.each([
    ["", false],
    [", and archived since", true],
  ])(
    "is refused alike as a move, new issue, or placement when its repository was renamed%s",
    async (_, archived) => {
      // Round 16: a renamed and archived repository answered 403 to a move and 409 to a placement.
      const { forgejo, move, create, place, plant, planRows, forgejoWrites } = await session()
      await plant(["acme/web#1"])
      forgejo.renameRepo("acme", "web", "site")
      forgejo.repo("acme", "site").archived = archived
      const rows = await planRows()
      const writes = forgejoWrites().length

      const answers = await Promise.all([
        move({ repo: "web", number: 2, toColumn: "Status/Review", place: TOP }),
        create({ repo: "web", column: "todo" }),
        place({ repo: "web", number: 2 }, TOP),
      ])

      for (const answer of answers) {
        expect(answer.status).toBe(409)
        expect(await answer.json()).toEqual({
          error: "The board no longer shows web",
          code: "off_board",
        })
      }
      expect(forgejoWrites()).toHaveLength(writes)
      expect(await planRows()).toEqual(rows)
    },
  )
})

/**
 * Renames acme/web to acme/site once Tabulo has had Forgejo's answer to its read of the repository,
 * as Tabulo sends `method` to `path`, after `arm`.
 */
const renameAfterRepoRead = (method: string, path: string) => {
  let armed = false
  let renamed = false
  let read = () => {}
  const repoRead = new Promise<void>((settle) => {
    read = settle
  })
  const outbound: Outbound = (forgejo) => async (request) => {
    const { pathname } = new URL(request.url)
    if (armed && request.method === method && pathname === path) {
      await repoRead
      forgejo.renameRepo("acme", "web", "site")
      armed = false
      renamed = true
    }
    const response = await forgejo.fetch(request)
    if (armed && request.method === "GET" && pathname === "/api/v1/repos/acme/web") {
      read()
    }
    return response
  }
  return {
    outbound,
    arm: () => {
      armed = true
    },
    renamed: () => renamed,
  }
}

describe("a write whose repository is renamed between Tabulo's reads", () => {
  it("refuses a move when the issue read names the repository's new name, and writes nothing", async () => {
    // Round 18: the repository read answered acme/web and the issue read acme/site, with the same
    // id; the move stored a rank and answered the old key with the new URL. A placement answers
    // the same (plan.test.ts).
    const rename = renameAfterRepoRead("GET", "/api/v1/repos/acme/web/issues/2")
    const { newBoard, move, planRows, forgejoWrites } = await session({}, rename.outbound)
    const board = await newBoard("Web", ["web"])
    const writes = forgejoWrites().length
    rename.arm()

    const answer = await move({ board, repo: "web", number: 2, toColumn: "todo", place: TOP })

    expect(rename.renamed()).toBe(true)
    expect(answer.status).toBe(409)
    expect(await answer.json()).toEqual({
      error: "The board no longer shows web",
      code: "off_board",
    })
    expect(forgejoWrites()).toHaveLength(writes)
    expect(await planRows()).toEqual([])
  })

  it("answers a new issue Forgejo created under the new name with that name, and gives it no plan", async () => {
    // Forgejo redirects a renamed repository's old path with 307, which keeps a POST and its body,
    // so the issue is created in the repository the board no longer reads under its name.
    const rename = renameAfterRepoRead("POST", "/api/v1/repos/acme/web/issues")
    const { newBoard, create, ok, planRows, forgejo } = await session({}, rename.outbound)
    const board = await newBoard("Web", ["web"])
    rename.arm()

    const answer = await ok<CreateCardResult>(create({ board, repo: "web", column: "todo" }))

    expect(rename.renamed()).toBe(true)
    expect(forgejo.issue("acme", "site", 3)?.title).toBe("New issue")
    expect(answer).toMatchObject({
      card: {
        key: "acme/site#3",
        repo: "site",
        number: 3,
        url: "https://forgejo.example/acme/site/issues/3",
        plan: null,
      },
      orderSaved: false,
    })
    expect(await planRows()).toEqual([])
  })
})

describe("an end the server cannot find", () => {
  it("answers 503 and writes nothing when a repository of the board fails to list", async () => {
    const { newBoard, plant, move, create, place, ok, planRows, forgejoWrites, forgejo } =
      await session()
    const board = await newBoard("Mixed", ["api", "web"])
    await plant(["acme/web#1", "acme/api#1"])
    forgejo.repo("acme", "web").failIssueListing = true
    const rows = await planRows()
    const writes = forgejoWrites().length

    const answers = await Promise.all([
      create({ board, repo: "api", column: "todo" }),
      move({ board, repo: "api", number: 2, toColumn: "todo", place: TOP }),
      place({ board, repo: "api", number: 2 }, BOTTOM),
    ])

    for (const answer of answers) {
      expect(answer.status).toBe(503)
      expect(await answer.json()).toEqual({
        code: "board_read_failed",
        error:
          "Tabulo could not read web to find the end of the list. Forgejo had a problem (HTTP 500); try again in a moment",
      })
    }
    expect(forgejoWrites()).toHaveLength(writes)
    expect(await planRows()).toEqual(rows)
    expect(forgejo.issue("acme", "api", 7)).toBeUndefined()
    // A drop between two cards names its neighbours, so it reads no listing.
    await ok(
      move({
        board,
        repo: "api",
        number: 2,
        toColumn: "todo",
        place: {
          _tag: "Between",
          afterKey: "acme/web#1",
          afterRepoId: forgejo.repoId("acme", "web"),
          beforeKey: "acme/api#1",
          beforeRepoId: forgejo.repoId("acme", "api"),
        },
      }),
    )
  })

  it("answers 503 and creates nothing when a repository's listing is cut short", async () => {
    const org = endsOrg()
    org.repos.push(
      boardRepo("huge", {
        writers: ["ada"],
        issues: Array.from({ length: 201 }, (_, index) => boardIssue("huge", index + 1)),
      }),
    )
    const { newBoard, create, planRows, forgejoWrites } = await session({
      orgs: [org],
      maxPageSize: 2,
    })
    const board = await newBoard("Huge", ["api", "huge"])
    const writes = forgejoWrites().length

    const answer = await create({ board, repo: "api", column: "todo" })

    expect(answer.status).toBe(503)
    expect(await answer.json()).toMatchObject({ code: "board_read_failed" })
    expect(forgejoWrites()).toHaveLength(writes)
    expect(await planRows()).toEqual([])
  })
})

describe("a request whose place is malformed", () => {
  it.each([
    ["between no cards", { _tag: "Between", afterKey: null, beforeKey: null }],
    [
      "between a card and itself",
      // Of one repository id as well as one key, so the request is well formed but for that.
      {
        _tag: "Between",
        afterKey: "acme/web#1",
        afterRepoId: 2,
        beforeKey: "acme/web#1",
        beforeRepoId: 2,
      },
    ],
    ["an end in the middle", { _tag: "End", end: "middle" }],
    ["an unknown kind", { _tag: "Near", key: "acme/web#1" }],
    ["no place", undefined],
    ["a key as the place", "acme/web#1"],
  ])("answers 400 to %s and writes nothing", async (_, place) => {
    const { post, planRows, forgejoWrites, forgejo } = await session()

    const moved = await post("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: forgejo.repoId("acme", "api"),
      number: 1,
      fromColumn: "todo",
      toColumn: "todo",
      place,
    })
    const placed = await post("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 1,
      repoId: forgejo.issue("acme", "api", 1)?.repository.id,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: null,
      place,
    })

    expect([moved.status, placed.status]).toEqual([400, 400])
    expect(forgejoWrites()).toEqual([])
    expect(await planRows()).toEqual([])
  })

  it("answers 400 to a rank in a placement", async () => {
    const { place } = await session()

    const response = await place({ repo: "api", number: 1 }, { _tag: "Rank", rank: "a0" })

    expect(response.status).toBe(400)
  })
})
