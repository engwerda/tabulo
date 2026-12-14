import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import { dropColumn } from "../src/client/board/board-settings.ts"
import { storeSavedBoard } from "../src/client/board/board-sync.ts"
import {
  boardQueryKey,
  boardWriteKey,
  type CardMove,
  cardName,
  columnCards,
  composerRepo,
  creatableRepos,
  isAnswered,
  NO_HOLD,
  nextHold,
  panelCards,
  type ShownBoard,
  unloadedColumns,
} from "../src/client/board/board-view.ts"
import {
  composerHolds,
  composerOf,
  composerTitles,
  discardTitle,
  draftRepos,
  editOnBoard,
} from "../src/client/board/composer.ts"
import type { OrgViews } from "../src/client/board/projection.ts"
import {
  draftAfterCreate,
  issueMove,
  MoveSkipped,
  NeighbourNotSaved,
  notSavedBeside,
  sendingFrom,
  undoMove,
} from "../src/client/board/writes.ts"
import { forgejoUrl } from "../src/client/issue/preview.ts"
import { planLists, type ShownPlan } from "../src/client/plan/plan-view.ts"
import type {
  Board,
  BoardCard,
  MoveCardRequest,
  MoveCardResult,
  MovePlace,
  Plan,
  SavedBoard,
  Sprint,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import {
  createFakeForgejo,
  type FakeForgejoFixtures,
  type FakeIssue,
  type FakeRepo,
} from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, inProgress, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, refusingD1, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

const API = 11
const MOBILE = 12
const WEB = 13
const DOCS = 14
const REVIEW = review.name

const issue = (repo: string, number: number, column = "todo"): FakeIssue =>
  column === "done"
    ? boardIssue(repo, number, { state: "closed", closed_at: "2026-11-05T00:00:00Z" })
    : boardIssue(repo, number, {
        labels: column === REVIEW ? [review] : column === inProgress.name ? [inProgress] : [],
      })

const repo = (name: string, id: number, issues: Array<FakeIssue>) => boardRepo(name, { id, issues })

/**
 * A signed-in member of acme, whose default board shows every repository of `repos`. `intercept`
 * answers Forgejo's requests in place of the fake when it returns a response.
 */
const session = async (
  repos: Array<FakeRepo>,
  intercept: FakeForgejoFixtures["intercept"] = () => undefined,
) => {
  const forgejo = createFakeForgejo({ orgs: [acme(repos)], intercept })
  const d1 = refusingD1(env.DB)
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock, vars: { DB: d1.db } })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, [...repos.map((each) => each.name)])
  const ok = async (path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as { board: SavedBoard }
  }
  /** A board over `boardRepos` with the columns `hidden` hidden, and its id. */
  const boardOver = async (
    name: string,
    boardRepos: ReadonlyArray<string>,
    hidden: ReadonlyArray<string> = [],
  ) => {
    const created = await ok("/api/boards", { org: "acme", name, repos: boardRepos })
    if (hidden.length === 0) return created.board.id
    await ok("/api/boards/update", {
      org: "acme",
      board: created.board.id,
      version: created.board.version,
      name,
      repos: boardRepos,
      columns: [],
      hidden,
      dropUnreadable: false,
    })
    return created.board.id
  }
  /** The Forgejo id of the repository `name` among `repos`. */
  const idOf = (name: string) => repos.find((each) => each.name === name)?.id
  /** Gives the issues `keys` plans in this order, one directly after another. */
  const order = async (keys: ReadonlyArray<string>) => {
    let after: { readonly afterKey: string; readonly afterRepoId: number | undefined } | null = null
    for (const key of keys) {
      const [name = "", number = ""] = key.replace("acme/", "").split("#")
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: name,
        number: Number(number),
        repoId: idOf(name),
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: null,
        place:
          after === null
            ? { _tag: "End", end: "bottom" }
            : { _tag: "Between", ...after, beforeKey: null },
      })
      after = { afterKey: key, afterRepoId: idOf(name) }
    }
  }
  /**
   * Stores a plan of the rank `rank` for an issue, as concurrent writers or past drops left it, at
   * a revision one past the plan's, as every write of a plan stores it.
   */
  const seed = (repoId: number, number: number, rank: string) =>
    env.DB.prepare(
      `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at, updated_by)
       VALUES ('acme', ?1, ?2, ?3, NULL, NULL, NULL, 0, 'ada')
       ON CONFLICT (org, repo_id, number) DO UPDATE SET rank = ?3, revision = revision + 1`,
    )
      .bind(repoId, number, rank)
      .run()
  return {
    forgejo,
    call,
    cookie,
    ok,
    boardOver,
    order,
    seed,
    idOf,
    /** Makes the server store no plan for the next write, as when the plan changed meanwhile. */
    refusePlacement: d1.arm,
    client: orgClient(call, cookie),
  }
}

const short = (key: string) => key.replace("acme/", "")

/** The keys a board shows in `column`, in order. */
const column = (board: ShownBoard | undefined, key = "todo") =>
  columnCards(board?.cards ?? [], key).map((card) => short(card.key))

/** The board's Todo and Review columns, those it shows. */
const layout = (board: ShownBoard | undefined) =>
  Object.fromEntries(
    ["todo", REVIEW]
      .filter((key) => board?.columns.some((each) => each.key === key))
      .map((key) => [key, column(board, key)]),
  )

/** The plan's backlog, in order. */
const backlogOf = (plan: ShownPlan | undefined) =>
  plan === undefined ? [] : planLists(plan).backlog.map((item) => short(item.key))

const toTop = (key: string, toColumn: string): CardMove => ({
  key,
  toColumn,
  target: { _tag: "End", end: "top" },
})

const fulfilled = { status: "fulfilled" }

describe("a move on its way on another board", () => {
  it("shows two moves to the top of a narrow board where the server puts them on a wider one", async () => {
    const { client, ok, boardOver, seed, idOf } = await session([
      repo("api", API, [issue("api", 70), issue("api", 66)]),
      repo("mobile", MOBILE, [issue("mobile", 54)]),
      repo("web", WEB, [
        issue("web", 57),
        issue("web", 58, inProgress.name),
        issue("web", 60, REVIEW),
      ]),
    ])
    // The ranks of the round 7 run on the demo; mobile#54 went between api#70 and web#57 since.
    await seed(API, 70, "a011211821")
    await seed(WEB, 57, "a01142v11")
    await seed(WEB, 58, "aG21021")
    await seed(WEB, 60, "aH")
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "mobile",
      repoId: idOf("mobile"),
      number: 54,
      fromColumn: "todo",
      toColumn: "todo",
      place: {
        _tag: "Between",
        afterKey: "acme/api#70",
        afterRepoId: API,
        beforeKey: "acme/web#57",
        beforeRepoId: WEB,
      },
    })
    const web = await boardOver("Web", ["web"])
    await client.readBoard("default")
    await client.readBoard(web)
    const board = (id: string) => client.views().boards.get(id)

    // Offline, on the web board, web#58 and then web#60 go to the top of Todo.
    client.move(web, toTop("acme/web#58", "todo"))
    client.move(web, toTop("acme/web#60", "todo"))
    expect(column(board(web))).toEqual(["web#60", "web#58", "web#57"])
    expect(column(board("default"))).toEqual([
      "api#70",
      "mobile#54",
      "web#60",
      "web#58",
      "web#57",
      "api#66",
    ])
    // On the full board, the member drops api#66 directly below mobile#54.
    client.drop("default", {
      key: "acme/api#66",
      toColumn: "todo",
      afterKey: "acme/mobile#54",
      beforeKey: "acme/web#60",
    })
    const seen = column(board("default"))
    expect(seen).toEqual(["api#70", "mobile#54", "api#66", "web#60", "web#58", "web#57"])

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
    expect(client.sent.at(-1)?.body).toMatchObject({
      number: 66,
      place: { _tag: "Between", afterKey: "acme/mobile#54", beforeKey: "acme/web#60" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
  })

  it("shows a move on a board without its upper neighbour, and a drop made there on a third", async () => {
    const { client, boardOver, order } = await session([
      repo("api", API, [issue("api", 71, REVIEW)]),
      repo("mobile", MOBILE, [issue("mobile", 54)]),
      repo("web", WEB, [issue("web", 57), issue("web", 58), issue("web", 59)]),
    ])
    await order(["acme/web#57", "acme/mobile#54", "acme/web#58", "acme/web#59", "acme/api#71"])
    const mobileWeb = await boardOver("Mobile and web", ["mobile", "web"])
    const apiWeb = await boardOver("API and web", ["api", "web"])
    for (const id of ["default", mobileWeb, apiWeb]) await client.readBoard(id)
    const todo = (id: string) => column(client.views().boards.get(id))

    // On the board of every repository, api#71 goes between mobile#54 and web#58.
    client.drop("default", {
      key: "acme/api#71",
      toColumn: "todo",
      afterKey: "acme/mobile#54",
      beforeKey: "acme/web#58",
    })
    expect(todo(apiWeb)).toEqual(["web#57", "api#71", "web#58", "web#59"])
    // On the API and web board, which does not show mobile#54, web#59 goes directly above api#71.
    client.drop(apiWeb, {
      key: "acme/web#59",
      toColumn: "todo",
      afterKey: "acme/web#57",
      beforeKey: "acme/api#71",
    })
    const seen = {
      default: ["web#57", "web#59", "mobile#54", "api#71", "web#58"],
      [mobileWeb]: ["web#57", "web#59", "mobile#54", "web#58"],
      [apiWeb]: ["web#57", "web#59", "api#71", "web#58"],
    }
    for (const [id, cards] of Object.entries(seen)) expect(todo(id), id).toEqual(cards)

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent[1]?.body).toMatchObject({
      number: 59,
      place: { _tag: "Between", afterKey: "acme/web#57", beforeKey: "acme/api#71" },
    })
    for (const [id, cards] of Object.entries(seen)) {
      expect(column(await client.fetchBoard(id)), id).toEqual(cards)
    }
  })

  it("is shown beside a card that only a plan of the client lists", async () => {
    const { client, boardOver, order } = await session([
      repo("api", API, [issue("api", 61)]),
      repo("mobile", MOBILE, [issue("mobile", 54)]),
      repo("web", WEB, [issue("web", 57), issue("web", 58), issue("web", 60, REVIEW)]),
    ])
    await order(["acme/web#57", "acme/mobile#54", "acme/web#58", "acme/web#60"])
    const web = await boardOver("Web", ["web"])
    // The client holds the web board, and the plan of every repository, not its board.
    await client.readBoard(web)
    await client.readPlan("default")
    const plan = () => backlogOf(client.views().plans.get("default"))

    // On the web board, web#60 goes between web#57 and web#58; mobile#54 lies between them.
    client.drop(web, {
      key: "acme/web#60",
      toColumn: "todo",
      afterKey: "acme/web#57",
      beforeKey: "acme/web#58",
    })
    expect(plan()).toEqual(["web#57", "web#60", "mobile#54", "web#58"])
    // On the plan, api#61 goes between web#60 and mobile#54.
    client.place("default", {
      key: "acme/api#61",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#60", beforeKey: "acme/mobile#54" },
    })
    const seen = plan()
    expect(seen).toEqual(["web#57", "web#60", "api#61", "mobile#54", "web#58"])

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
    expect(column(await client.fetchBoard(web))).toEqual(["web#57", "web#60", "web#58"])
  })
})

describe("a move on its way, on each board of the organization, against the one rank", () => {
  // Todo holds web#57, docs#90, mobile#54, api#85, docs#91, and web#58, in that order; web#60 is
  // in Review. On the board of every repository, the member drops web#60 into Todo between
  // mobile#54 and api#85.
  const setUp = async () => {
    const all = await session([
      repo("api", API, [issue("api", 85)]),
      repo("mobile", MOBILE, [issue("mobile", 54)]),
      repo("web", WEB, [issue("web", 57), issue("web", 58), issue("web", 60, REVIEW)]),
      repo("docs", DOCS, [issue("docs", 90), issue("docs", 91)]),
    ])
    await all.order([
      "acme/web#57",
      "acme/docs#90",
      "acme/mobile#54",
      "acme/api#85",
      "acme/docs#91",
      "acme/web#58",
      "acme/web#60",
    ])
    return all
  }
  const shows = ["web#57", "mobile#54", "web#60", "api#85", "web#58"]
  const unmoved = ["web#57", "mobile#54", "api#85", "web#58"]

  it.each([
    {
      board: "shows the card",
      repos: ["api", "mobile", "web"],
      hidden: [],
      pending: { todo: shows, [REVIEW]: [] },
    },
    {
      board: "hides the column the card leaves",
      repos: ["api", "mobile", "web"],
      hidden: [REVIEW],
      pending: { todo: shows },
    },
    {
      board: "does not show the card's repository",
      repos: ["api", "mobile", "docs"],
      hidden: [],
      pending: { todo: ["docs#90", "mobile#54", "api#85", "docs#91"], [REVIEW]: [] },
    },
    {
      board: "hides the column the card goes to",
      repos: ["api", "mobile", "web"],
      hidden: ["todo"],
      pending: { [REVIEW]: [] },
    },
    {
      board: "hides both columns",
      repos: ["api", "mobile", "web"],
      hidden: ["todo", REVIEW],
      pending: {},
    },
    {
      board: "does not show the card's upper neighbour",
      repos: ["api", "web"],
      hidden: [],
      pending: { todo: ["web#57", "web#60", "api#85", "web#58"], [REVIEW]: [] },
    },
    {
      board: "does not show the card's lower neighbour",
      repos: ["mobile", "web"],
      hidden: [],
      pending: { todo: ["web#57", "mobile#54", "web#60", "web#58"], [REVIEW]: [] },
    },
    {
      board: "shows neither neighbour",
      repos: ["web", "docs"],
      hidden: [],
      pending: { todo: ["web#57", "docs#90", "web#60", "docs#91", "web#58"], [REVIEW]: [] },
    },
    {
      board: "shows the card, while the board the move was made on is not cached",
      repos: ["api", "mobile", "web"],
      hidden: [],
      uncached: true,
      pending: { todo: unmoved, [REVIEW]: ["web#60"] },
      confirmed: { todo: shows, [REVIEW]: [] },
    },
  ])("on a board that $board", async ({ repos, hidden, uncached, pending, confirmed }) => {
    const { client, boardOver } = await setUp()
    const other = await boardOver("Other", repos, hidden)
    await client.readBoard("default")
    await client.readBoard(other)

    client.drop("default", {
      key: "acme/web#60",
      toColumn: "todo",
      afterKey: "acme/mobile#54",
      beforeKey: "acme/api#85",
    })
    if (uncached === true) {
      client.queryClient.removeQueries({ queryKey: boardQueryKey("acme", "default"), exact: true })
    }
    expect(layout(client.views().boards.get(other))).toEqual(pending)

    expect(await client.step()).toMatchObject(fulfilled)
    const answered = layout(client.views().boards.get(other))
    expect(answered).toEqual(confirmed ?? pending)
    expect(layout(await client.fetchBoard(other))).toEqual(answered)
  })

  it("leaves the card on every board when no rank fits, as the server refuses it", async () => {
    const { client, boardOver, seed } = await setUp()
    // web#58 shares mobile#54's rank, as two writers at once can leave it, so it sorts right
    // after mobile#54 and nothing fits between them.
    const read = await client.fetchBoard("default")
    const rank = read.cards.find((card) => card.key === "acme/mobile#54")?.plan?.rank ?? ""
    await seed(WEB, 58, rank)
    const other = await boardOver("Other", ["api", "mobile", "web"])
    await client.readBoard("default")
    await client.readBoard(other)
    const before = layout(client.views().boards.get(other))
    expect(before).toEqual({
      todo: ["web#57", "mobile#54", "web#58", "api#85"],
      [REVIEW]: ["web#60"],
    })

    client.drop("default", {
      key: "acme/web#60",
      toColumn: "todo",
      afterKey: "acme/mobile#54",
      beforeKey: "acme/web#58",
    })
    expect(layout(client.views().boards.get(other))).toEqual(before)

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "board_changed" },
    })
    expect(layout(client.views().boards.get(other))).toEqual(before)
    expect(layout(await client.fetchBoard(other))).toEqual(before)
  })
})

describe("a write on its way on the other page", () => {
  it("shows a Plan page placement on the board, so a drop beside it saves what the member saw", async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 70), issue("api", 71)]),
      repo("mobile", MOBILE, [issue("mobile", 53)]),
      repo("web", WEB, [issue("web", 57), issue("web", 67)]),
    ])
    await order(["acme/api#70", "acme/web#57", "acme/mobile#53", "acme/api#71"])
    await client.readBoard("default")
    await client.readPlan("default")
    const todo = () => column(client.views().boards.get("default"))

    // Offline, on the Plan page, api#71 goes to the top of the backlog.
    client.place("default", {
      key: "acme/api#71",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(todo()).toEqual(["api#71", "api#70", "web#57", "mobile#53", "web#67"])
    // On the board, web#67 goes directly below api#70.
    client.drop("default", {
      key: "acme/web#67",
      toColumn: "todo",
      afterKey: "acme/api#70",
      beforeKey: "acme/web#57",
    })
    const seen = todo()
    expect(seen).toEqual(["api#71", "api#70", "web#67", "web#57", "mobile#53"])

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("shows a board move on the Plan page, so a drop beside it saves what the member saw", async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 70)]),
      repo("mobile", MOBILE, [
        issue("mobile", 53),
        issue("mobile", 54),
        issue("mobile", 55, REVIEW),
      ]),
      repo("web", WEB, [issue("web", 57)]),
    ])
    await order([
      "acme/api#70",
      "acme/web#57",
      "acme/mobile#53",
      "acme/mobile#54",
      "acme/mobile#55",
    ])
    await client.readBoard("default")
    await client.readPlan("default")
    const plan = () => backlogOf(client.views().plans.get("default"))

    // Offline, on the board, mobile#55 goes from Review to the top of Todo.
    client.move("default", toTop("acme/mobile#55", "todo"))
    expect(plan()).toEqual(["mobile#55", "api#70", "web#57", "mobile#53", "mobile#54"])
    // On the Plan page, mobile#54 goes directly below mobile#55.
    client.place("default", {
      key: "acme/mobile#54",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/mobile#55", beforeKey: "acme/api#70" },
    })
    const seen = plan()
    expect(seen).toEqual(["mobile#55", "mobile#54", "api#70", "web#57", "mobile#53"])

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
  })
})

describe("a write dropped beside an issue whose own write failed", () => {
  const setUp = async () => {
    const all = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3), issue("api", 4)]),
    ])
    await all.order(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4"])
    await all.client.readBoard("default")
    await all.client.readPlan("default")
    return all
  }
  const sentNumbers = (client: ReturnType<typeof orgClient>) =>
    client.sent.map(({ body }) => (body as MoveCardRequest).number)

  it("is not sent after the neighbour's move fails, and its notice names the neighbour", async () => {
    const { client } = await setUp()
    // Offline, api#4 goes to the top of Todo; then api#3 directly below it; then api#2 above all.
    const first = client.drop("default", {
      key: "acme/api#4",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#1",
    })
    client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#1",
    })
    client.drop("default", {
      key: "acme/api#2",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#4",
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    const skipped = await client.step()
    expect(skipped).toMatchObject({ status: "rejected", reason: expect.any(NeighbourNotSaved) })
    const { reason } = skipped as { reason: NeighbourNotSaved }
    expect(reason.neighbour).toBe(first)
    expect(notSavedBeside(reason)).toBe(
      "It was placed next to api#4, whose move could not be confirmed.",
    )
    // A drop to the top of the column goes as an end, which the server finds when it comes, so
    // it still goes.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sentNumbers(client)).toEqual([2])
    expect(client.sent[0]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#2", "api#1", "api#3", "api#4"])
  })

  it("is not sent after the neighbour's Plan page placement fails, nor on the Plan page after its move fails", async () => {
    const { client } = await setUp()
    // Offline, on the Plan page, api#4 goes to the top; then, on the board, api#3 directly below.
    const placed = client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#1",
    })
    // Then, on the board, api#2 goes to the top; then, on the Plan page, api#1 directly below it.
    const moved = client.drop("default", {
      key: "acme/api#2",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#4",
    })
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#4" },
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ reason: { neighbour: placed } })
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ reason: { neighbour: moved } })
    expect(client.sent).toEqual([])
  })

  it("is not sent beside a card whose move failed, though a later placement of it was saved", async () => {
    const { client } = await setUp()
    // Offline, api#1 goes to Review; then, on the Plan page, it goes below api#3; then, on the
    // board, api#3 goes directly below it in Review.
    const moved = client.move("default", toTop("acme/api#1", REVIEW))
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#4" },
    })
    client.drop("default", {
      key: "acme/api#3",
      toColumn: REVIEW,
      afterKey: "acme/api#1",
      beforeKey: null,
    })
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: ["api#2", "api#4"],
      [REVIEW]: ["api#1", "api#3"],
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // The placement set the card's rank, not its column, which the drop rests on too.
    const skipped = await client.step()
    expect(skipped).toMatchObject({ status: "rejected", reason: { neighbour: moved } })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#1, whose move could not be confirmed.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place"])
    expect(layout(await client.fetchBoard("default"))).toEqual({
      todo: ["api#2", "api#3", "api#1", "api#4"],
      [REVIEW]: [],
    })
  })

  it("goes beside a card whose placement failed once a later move of it between two cards was saved", async () => {
    const { client } = await setUp()
    // Offline, on the Plan page, api#4 goes to the top; then, on the board, between api#1 and
    // api#2; then api#3 directly below it.
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.drop("default", {
      key: "acme/api#4",
      toColumn: "todo",
      afterKey: "acme/api#1",
      beforeKey: "acme/api#2",
    })
    client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#2",
    })
    const seen = layout(client.views().boards.get("default"))
    expect(seen).toEqual({ todo: ["api#1", "api#4", "api#3", "api#2"], [REVIEW]: [] })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // The move put the card directly after api#1 in Todo, where the board showed it.
    expect(await client.step()).toMatchObject(fulfilled)

    expect(sentNumbers(client)).toEqual([4, 3])
    expect(layout(await client.fetchBoard("default"))).toEqual(seen)
  })
})

describe("a write dropped beside an issue whose write kept the rank an earlier write gave it", () => {
  it("is not sent once that earlier placement failed, though a move to an empty column was saved", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)),
      ),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#1 goes between api#2 and api#3; then, on the board, to the
    // empty Review, which keeps its rank; then, on the Plan page, the New api#4 directly below it.
    const placed = client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
    })
    client.move("default", toTop("acme/api#1", REVIEW))
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#2",
      "api#1",
      "api#4",
      "api#3",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // The move kept the rank the failed placement had given api#1, which is not where the page
    // showed it, so api#4 would land above api#2.
    const skipped = await client.step()
    expect(skipped).toMatchObject({ status: "rejected", reason: { neighbour: placed } })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#1, whose move could not be confirmed.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move"])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#1", "api#2", "api#3"])
  })

  it("is not sent once that earlier placement failed, though a placement at an end of a plan it is alone in was saved", async () => {
    const { boardOver, client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 1)]),
    ])
    const narrow = await boardOver("Web", ["web"])
    await order(["acme/api#1", "acme/web#1", "acme/api#2", "acme/api#3"])
    await client.readPlan("default")
    await client.readPlan(narrow)
    // Offline, on the default plan, web#1 goes between api#2 and api#3; then, on the plan of a
    // board that reads web only, to its top, where no other issue is planned, which keeps its
    // rank; then, on the default plan, the New api#4 directly below it.
    const placed = client.place("default", {
      key: "acme/web#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
    })
    client.place(narrow, { key: "acme/web#1", toSprint: null, target: { _tag: "End", end: "top" } })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#3" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#2",
      "web#1",
      "api#4",
      "api#3",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { neighbour: placed } })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual([
      "api#1",
      "web#1",
      "api#2",
      "api#3",
    ])
  })

  it("goes once a move to the top of a column with a planned card ranked the issue anew", async () => {
    const { client, order } = await session([
      repo("api", API, [1, 2, 3, 4].map((n) => issue("api", n)).concat(issue("api", 5, REVIEW))),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#5"])
    await client.readBoard("default")
    await client.readPlan("default")
    // As above, but Review holds the planned api#5, so the move ranks api#1 directly above it.
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
    })
    client.move("default", toTop("acme/api#1", REVIEW))
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#5" },
    })
    const seen = backlogOf(client.views().plans.get("default"))
    expect(seen).toEqual(["api#2", "api#3", "api#1", "api#4", "api#5"])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("chains a refusal through a placement that was itself not sent", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)),
      ),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4"])
    await client.readPlan("default")
    // Offline, api#4 goes to the top of the backlog, api#3 directly below it, api#2 below that.
    const top = client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    const second = client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#1" },
    })
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#1" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#4",
      "api#3",
      "api#2",
      "api#1",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { neighbour: top } })
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { neighbour: second } })
    expect(client.sent).toEqual([])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual([
      "api#1",
      "api#2",
      "api#3",
      "api#4",
    ])
  })

  it("is not sent once the move that took the issue out of Done, keeping its rank, failed", async () => {
    const { client, seed } = await session([
      repo("api", API, [
        issue("api", 1),
        issue("api", 2),
        issue("api", 3, "done"),
        issue("api", 4),
      ]),
    ])
    await seed(API, 1, "a1")
    await seed(API, 2, "a2")
    await seed(API, 3, "a3")
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, the closed api#3 goes to the empty Review, which keeps its rank and
    // puts it on the Plan page; then, on the Plan page, the New api#4 goes directly above it.
    const opened = client.move("default", toTop("acme/api#3", REVIEW))
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "api#3",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // api#3 stays closed, so the plan does not list it, and the server would refuse the placement.
    const skipped = await client.step()
    expect(skipped).toMatchObject({ status: "rejected", reason: { neighbour: opened } })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#3, whose move could not be confirmed.",
    )
    expect(client.sent).toEqual([])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#1", "api#2"])
  })

  it("is not sent on the Plan page once the move that put its neighbour in an empty column failed", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4", "acme/api#5"])
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, api#5 goes to the empty Review, which keeps its rank, and api#2 to the
    // top of Review, directly above it; then, on the Plan page, the New api#6 goes between them.
    const kept = client.move("default", toTop("acme/api#5", REVIEW))
    client.move("default", toTop("acme/api#2", REVIEW))
    client.place("default", {
      key: "acme/api#6",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#5" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#3",
      "api#4",
      "api#2",
      "api#6",
      "api#5",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // Review is empty on the server, so api#2 keeps its rank, and api#6 would land above api#3.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { neighbour: kept } })
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move"])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual([
      "api#1",
      "api#2",
      "api#3",
      "api#4",
      "api#5",
    ])
  })
})

describe("Undo of a move", () => {
  const setUp = async () => {
    const all = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3, REVIEW)]),
      repo("web", WEB, [issue("web", 57)]),
    ])
    await all.order(["acme/api#1", "acme/web#57", "acme/api#2", "acme/api#3"])
    const api = await all.boardOver("API", ["api"])
    await all.client.readBoard("default")
    await all.client.readBoard(api)
    // On the API board, api#3 goes from Review to the top of Todo, and the server saves it.
    all.client.move(api, toTop("acme/api#3", "todo"))
    const moved = await all.client.step()
    const { card, was } = (moved as { value: MoveCardResult }).value
    return {
      ...all,
      api,
      undo: issueMove({ org: "acme", board: api }, card, undoMove(card.key, was)),
    }
  }
  /** Every planned card of a board, in the one order. */
  const planOrder = (board: ShownBoard | undefined) =>
    [...(board?.cards ?? [])]
      .filter((card): card is BoardCard & { plan: object } => card.plan !== null)
      .sort((a, b) => (a.plan.rank < b.plan.rank ? -1 : 1))
      .map((card) => short(card.key))

  it("shows the card where the server puts it when nothing else is on its way", async () => {
    const { client, undo } = await setUp()
    expect(undo.cardMove.target).toMatchObject({ _tag: "Rank" })
    expect(client.undo(undo)).toBeDefined()
    const pending = client.views().boards.get("default")
    expect(layout(pending)).toEqual({ todo: ["api#1", "web#57", "api#2"], [REVIEW]: ["api#3"] })
    expect(planOrder(pending)).toEqual(["api#1", "web#57", "api#2", "api#3"])

    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchBoard("default")
    expect(layout(read)).toEqual(layout(pending))
    expect(planOrder(read)).toEqual(planOrder(pending))
  })

  it("leaves the card, as the server refuses it, when another plan holds the rank it names", async () => {
    const { client, api, undo, seed } = await setUp()
    const { target } = undo.cardMove
    if (target._tag !== "Rank") throw new Error("Undo names no rank")
    await seed(WEB, 57, target.rank)
    await client.readBoard("default")
    await client.readBoard(api)
    const before = layout(client.views().boards.get("default"))

    expect(client.undo(undo)).toBeDefined()
    expect(layout(client.views().boards.get("default"))).toEqual(before)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "board_changed" },
    })
    expect(layout(await client.fetchBoard("default"))).toEqual(before)
  })
})

describe("a new issue that failed", () => {
  it("goes again only from its composer, which sends it once and then lets go of its title", async () => {
    // Round 15: the composer kept the title and the notice offered Retry; both created it.
    const { client } = await session([repo("api", API, [issue("api", 1)])])
    await client.readBoard("default")
    let draft = "Fix the login"
    const send = () => {
      if (sendingFrom(client.waiting(), "default", "todo")) return undefined
      return client.create("default", { repo: "api", title: draft.trim(), column: "todo" })
    }

    expect(send()).toBeDefined()
    expect(send()).toBeUndefined()
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(client.waiting()).toEqual([])
    expect(client.queued()).toEqual([])

    const again = send()
    expect(again).toBeDefined()
    const created = await client.step()
    expect(created).toMatchObject(fulfilled)
    draft = draftAfterCreate(draft, again?.title ?? "")
    expect(draft).toBe("")
    expect(client.failedRequests).toHaveLength(1)
    expect(client.sent).toHaveLength(1)
    const titles = (await client.fetchBoard("default")).cards.map((card) => card.title)
    expect(titles.filter((title) => title === "Fix the login")).toHaveLength(1)
  })

  it("leaves newer text in the composer once the server creates the issue", () => {
    expect(draftAfterCreate("Fix the login ", "Fix the login")).toBe("")
    expect(draftAfterCreate("Fix the logout", "Fix the login")).toBe("Fix the logout")
  })
})

describe("a new issue on its way", () => {
  /** api#1, api#2, and api#3 in Todo, in that order, and a new issue made first in Todo. */
  const queued = async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    await client.readPlan("default")
    const created = client.create("default", { repo: "api", title: "New", column: "todo" })
    return { client, created }
  }
  /** The keys of Todo on the default board, with the new issue as `name`. */
  const todoOf = (board: ShownBoard | undefined, key: string, name = "new") =>
    column(board).map((each) => (each === short(key) ? name : each))

  it("shows first in its column on every board and plan while it waits", async () => {
    const { client, created } = await queued()
    expect(todoOf(client.views().boards.get("default"), created.key)).toEqual([
      "new",
      "api#1",
      "api#2",
      "api#3",
    ])
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      short(created.key),
      "api#1",
      "api#2",
      "api#3",
    ])
  })

  it.each([
    ["above it, as a drop at the top", null, ["api#3", "new", "api#1", "api#2"]],
    ["below it, beside the issue it becomes", "new", ["new", "api#3", "api#1", "api#2"]],
  ] as const)("takes a drop %s", async (_, above, seen) => {
    const { client, created } = await queued()
    client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: above === null ? null : created.key,
      beforeKey: above === null ? created.key : "acme/api#1",
    })
    expect(todoOf(client.views().boards.get("default"), created.key)).toEqual(seen)

    const [answer, moved] = await client.settle()
    expect(moved).toMatchObject(fulfilled)
    const { card } = (answer as { value: { card: BoardCard } }).value
    // Above the new issue is the top of the column, which the server finds once it has the issue.
    expect(client.sent[1]?.body).toMatchObject({
      place:
        above === null
          ? { _tag: "End", end: "top" }
          : { _tag: "Between", afterKey: card.key, beforeKey: "acme/api#1" },
    })
    expect(todoOf(await client.fetchBoard("default"), card.key)).toEqual(seen)
  })

  it("is shown where a move on another board puts a card above it, and a drop below that card", async () => {
    // Offline: a new web issue goes first in Review on the board of every repository, web#58 goes
    // to the top of Review on the web board, and api#43 is dragged below web#58 on the first.
    const { client, order, boardOver } = await session([
      repo("api", API, [issue("api", 43), issue("api", 63, REVIEW)]),
      repo("web", WEB, [issue("web", 58)]),
    ])
    await order(["acme/api#63", "acme/web#58", "acme/api#43"])
    const web = await boardOver("Web", ["web"])
    await client.readBoard("default")
    await client.readBoard(web)
    const created = client.create("default", { repo: "web", title: "New", column: REVIEW })
    client.move(web, toTop("acme/web#58", REVIEW))
    const shown = columnCards(client.views().boards.get("default")?.cards ?? [], REVIEW)
    const below = shown[shown.findIndex((card) => card.key === "acme/web#58") + 1]?.key ?? null
    client.drop("default", {
      key: "acme/api#43",
      toColumn: REVIEW,
      afterKey: "acme/web#58",
      beforeKey: below,
    })
    const seen = column(client.views().boards.get("default"), REVIEW)
    expect(seen).toEqual(["web#58", "api#43", short(created.key), "api#63"])

    const [answer, ...rest] = await client.settle()
    expect(rest).toMatchObject([fulfilled, fulfilled])
    const { card } = (answer as { value: { card: BoardCard } }).value
    expect(client.sent[2]?.body).toMatchObject({
      place: { _tag: "Between", afterKey: "acme/web#58", beforeKey: card.key },
    })
    expect(column(await client.fetchBoard("default"), REVIEW)).toEqual(
      seen.map((each) => (each === short(created.key) ? short(card.key) : each)),
    )
  })
})

describe("a write sent after two reads disagree", () => {
  /**
   * api#66, api#70, and api#72 in Todo, in that order, read first by `older`; then someone else
   * puts api#70 first, and `newer` reads it.
   */
  const disagreeing = async (older: "board" | "plan") => {
    const { client, order, ok } = await session([
      repo("api", API, [issue("api", 66), issue("api", 70), issue("api", 72)]),
    ])
    await order(["acme/api#66", "acme/api#70", "acme/api#72"])
    const read = (which: "board" | "plan") =>
      which === "board" ? client.readBoard("default") : client.readPlan("default")
    await read(older)
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 70,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: null,
      place: { _tag: "Between", afterKey: null, beforeKey: "acme/api#66", beforeRepoId: API },
    })
    await read(older === "board" ? "plan" : "board")
    expect(column(client.views().boards.get("default"))).toEqual(["api#70", "api#66", "api#72"])
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#70", "api#66", "api#72"])
    return client
  }

  it("goes to the top of the column as the board showed it", async () => {
    const client = await disagreeing("board")
    client.drop("default", {
      key: "acme/api#72",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#70",
    })
    expect(column(client.views().boards.get("default"))).toEqual(["api#72", "api#70", "api#66"])

    expect(await client.settle()).toMatchObject([fulfilled])
    expect(client.sent[0]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#72", "api#70", "api#66"])
  })

  it("puts a new issue first in its column as the board showed it", async () => {
    const client = await disagreeing("board")
    client.create("default", { repo: "api", title: "New", column: "todo" })

    const [created] = await client.settle()
    const { card } = (created as { value: { card: BoardCard } }).value
    expect(client.sent[0]?.body).toEqual({
      org: "acme",
      board: "default",
      repo: "api",
      repoId: API,
      title: "New",
      column: "todo",
    })
    expect(column(await client.fetchBoard("default"))).toEqual([
      short(card.key),
      "api#70",
      "api#66",
      "api#72",
    ])
  })

  it("places an issue first in the backlog as the plan showed it", async () => {
    const client = await disagreeing("plan")
    client.place("default", {
      key: "acme/api#72",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })

    expect(await client.settle()).toMatchObject([fulfilled])
    expect(client.sent[0]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#72", "api#70", "api#66"])
  })

  it("offers an Undo that puts a card back where the board showed it", async () => {
    const client = await disagreeing("board")
    client.move("default", toTop("acme/api#70", REVIEW))
    const [moved] = await client.settle()
    const { card, was } = (moved as { value: MoveCardResult }).value

    expect(
      client.undo(issueMove({ org: "acme", board: "default" }, card, undoMove(card.key, was))),
    ).toBeDefined()
    expect(column(client.views().boards.get("default"))).toEqual(["api#70", "api#66", "api#72"])
    await client.settle()
    expect(column(await client.fetchBoard("default"))).toEqual(["api#70", "api#66", "api#72"])
  })
})

describe("a drop beside a card whose move was saved without its place", () => {
  it("is not sent, and the card keeps the column its move saved", async () => {
    const { client, order, refusePlacement } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 9, REVIEW)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#9"])
    await client.readBoard("default")
    // Offline: api#1 goes below api#9 in Review, then api#2 below api#1.
    client.drop("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      afterKey: "acme/api#9",
      beforeKey: null,
    })
    const dropped = client.drop("default", {
      key: "acme/api#2",
      toColumn: REVIEW,
      afterKey: "acme/api#1",
      beforeKey: null,
    })
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "api#9",
      "api#1",
      "api#2",
    ])

    refusePlacement()
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { orderSaved: false } })
    // api#1 is in Review at the rank it had; api#2 shows where it stays.
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: ["api#2"],
      [REVIEW]: ["api#1", "api#9"],
    })
    const skipped = await client.step()
    expect(skipped).toMatchObject({ status: "rejected" })
    const reason = (skipped as { reason: unknown }).reason
    expect(reason).toBeInstanceOf(NeighbourNotSaved)
    expect(notSavedBeside(reason as NeighbourNotSaved)).toBe(
      "It was placed next to api#1, whose place in the column was not saved.",
    )
    expect(dropped).toBeDefined()
    expect(client.sent).toHaveLength(1)
    expect(layout(await client.fetchBoard("default"))).toEqual({
      todo: ["api#2"],
      [REVIEW]: ["api#1", "api#9"],
    })
  })
})

describe("a read that started before a write was stored", () => {
  it("is read again, so it does not show the write's card where it was", async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    // Offline: api#3 goes to the top of Todo, then api#2 below it. The Plan page opens meanwhile.
    client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#1",
    })
    client.drop("default", {
      key: "acme/api#2",
      toColumn: "todo",
      afterKey: "acme/api#3",
      beforeKey: "acme/api#1",
    })
    await client.open({ kind: "plan", board: "default" })
    const seen = column(client.views().boards.get("default"))
    expect(seen).toEqual(["api#3", "api#2", "api#1"])

    // api#3's move is stored; then the plan's read lands.
    expect(await client.step()).toMatchObject(fulfilled)
    await client.land({ kind: "plan", board: "default" })
    expect(column(client.views().boards.get("default"))).toEqual(seen)
    expect(backlogOf(client.views().plans.get("default"))).toEqual(seen)
  })
})

describe("a second move of a card, made on another board", () => {
  it("starts where the first puts the card, and saves what the member saw", async () => {
    const { client, boardOver, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2, REVIEW)]),
      repo("web", WEB, [issue("web", 57)]),
    ])
    await order(["acme/api#1", "acme/web#57", "acme/api#2"])
    const api = await boardOver("API", ["api"])
    await client.readBoard("default")
    await client.readBoard(api)

    // Offline, on the board of every repository, api#2 goes from Review between api#1 and
    // web#57; then, on the API board, it goes above api#1.
    client.drop("default", {
      key: "acme/api#2",
      toColumn: "todo",
      afterKey: "acme/api#1",
      beforeKey: "acme/web#57",
    })
    expect(column(client.views().boards.get(api))).toEqual(["api#1", "api#2"])
    client.drop(api, {
      key: "acme/api#2",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#1",
    })
    const seen = column(client.views().boards.get("default"))
    expect(seen).toEqual(["api#2", "api#1", "web#57"])

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent[1]?.body).toMatchObject({ fromColumn: "todo", toColumn: "todo" })
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
    expect(column(await client.fetchBoard(api))).toEqual(["api#2", "api#1"])
  })
})

describe("the ranks a projection gives", () => {
  it("reach no request, Undo, cache, or held board", async () => {
    const { client, boardOver, order } = await session([
      repo("api", API, [
        issue("api", 1),
        issue("api", 2),
        issue("api", 3),
        issue("api", 4, REVIEW),
      ]),
      repo("web", WEB, [issue("web", 57), issue("web", 58)]),
    ])
    await order([
      "acme/api#1",
      "acme/web#57",
      "acme/api#2",
      "acme/web#58",
      "acme/api#3",
      "acme/api#4",
    ])
    const api = await boardOver("API", ["api"])
    await client.readBoard("default")
    await client.readBoard(api)
    await client.readPlan("default")
    /** Every rank the caches hold. */
    const stored = () =>
      new Set(
        client.queryClient
          .getQueryCache()
          .findAll()
          .flatMap(({ state }) => {
            const data = state.data as Partial<Board & Plan> | undefined
            return [...(data?.cards ?? []), ...(data?.items ?? [])].flatMap((card) =>
              card.plan === null ? [] : [card.plan.rank],
            )
          }),
      )
    const shownRanks = (views: OrgViews) =>
      [...views.boards.values(), ...views.plans.values()].flatMap((view) =>
        ("cards" in view ? view.cards : view.items).flatMap((card) =>
          card.plan === null ? [] : [card.plan.rank],
        ),
      )

    // Offline: api#4 from Review between api#1 and web#57, api#3 to the top of the backlog, and,
    // on the API board, api#2 directly above api#4.
    const writes = [
      client.drop("default", {
        key: "acme/api#4",
        toColumn: "todo",
        afterKey: "acme/api#1",
        beforeKey: "acme/web#57",
      }),
      client.place("default", {
        key: "acme/api#3",
        toSprint: null,
        target: { _tag: "End", end: "top" },
      }),
      client.drop(api, {
        key: "acme/api#2",
        toColumn: "todo",
        afterKey: "acme/api#1",
        beforeKey: "acme/api#4",
      }),
    ]
    const projected = new Set(shownRanks(client.views()).filter((rank) => !stored().has(rank)))
    expect(projected.size).toBe(3)
    expect(
      nextHold(
        NO_HOLD,
        client.views().boards.get(api),
        client.queryClient.getQueryData<Board>(boardQueryKey("acme", api)),
        {
          using: true,
          writing: true,
          reading: false,
        },
        () => () => true,
      ),
    ).toEqual({ snapshot: null, read: undefined, following: "write" })

    const ended = await client.settle()
    const undos = ended.flatMap((result) => {
      const was = (result as { value?: Partial<MoveCardResult> }).value?.was
      return was?.rank == null ? [] : [was.rank]
    })
    expect(undos).toHaveLength(2)
    const rankOf = (place: MovePlace | undefined) => (place?._tag === "Rank" ? place.rank : null)
    const sentRanks = [
      ...writes.map((write) => (write?._tag === "Move" ? rankOf(write.cardMove.target) : null)),
      ...client.sent.map(({ body }) => rankOf((body as Partial<MoveCardRequest>).place)),
    ].flatMap((rank) => (rank == null ? [] : [rank]))
    for (const rank of [...undos, ...sentRanks, ...stored()]) {
      expect(projected.has(rank), rank).toBe(false)
    }
  })
})

describe("a move to the top of a column on its way while the board's settings are saved", () => {
  it("goes to the top of the board it was made on as the server has the board when it is sent", async () => {
    const { client, boardOver, order, ok } = await session([
      repo("api", API, [issue("api", 85), issue("api", 71, REVIEW)]),
      repo("mobile", MOBILE, [issue("mobile", 54)]),
    ])
    await order(["acme/mobile#54", "acme/api#85", "acme/api#71"])
    const triage = await boardOver("Triage", ["api", "mobile"])
    await client.readBoard("default")
    const read = await client.readBoard(triage)

    // Offline, on Triage, api#71 goes to the top of Todo, above mobile#54.
    client.move(triage, toTop("acme/api#71", "todo"))
    expect(column(client.views().boards.get(triage))).toEqual(["api#71", "mobile#54", "api#85"])
    // A settings save that takes mobile off Triage is stored first, as its dialog stores it.
    const saved = await ok("/api/boards/update", {
      org: "acme",
      board: triage,
      version: read.board.version,
      name: "Triage",
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    storeSavedBoard(client.queryClient, "acme", saved.board)
    expect(column(client.views().boards.get(triage))).toEqual(["api#71", "api#85"])
    expect(column(client.views().boards.get("default"))).toEqual(["mobile#54", "api#71", "api#85"])

    // The server finds the top of Todo on Triage as it is when the move comes: above api#85.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent[0]?.body).toMatchObject({
      board: triage,
      place: { _tag: "End", end: "top" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(["mobile#54", "api#71", "api#85"])
  })
})

describe("an issue that a newer read shows elsewhere", () => {
  it("moves on every board, so a new issue goes first in the column the member saw", async () => {
    // Round 9: the Plan page read that someone moved api#1 from Todo to Review; the board kept it
    // in Todo and named it as the new issue's neighbour, and the new issue landed second.
    const { client, order, ok, idOf } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
    ])
    await order(["acme/api#1", "acme/api#2"])
    await client.readBoard("default")
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: idOf("api"),
      number: 1,
      fromColumn: "todo",
      toColumn: REVIEW,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readPlan("default")
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: ["api#2"],
      [REVIEW]: ["api#1"],
    })

    client.create("default", { repo: "api", title: "Expected first", column: "todo" })
    const [made] = await client.settle()
    expect(made).toMatchObject({ status: "fulfilled", value: { orderSaved: true } })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#3", "api#2"])
  })

  it("leaves every board when a newer read that would show it leaves it out", async () => {
    // A board over api that hides Review reads after someone moved api#1 there; the default board,
    // read before, cannot tell where api#1 went, so it shows it nowhere and names api#2 instead.
    const { client, order, ok, boardOver, idOf } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
    ])
    await order(["acme/api#1", "acme/api#2"])
    const narrow = await boardOver("API", ["api"], [REVIEW])
    await client.readBoard("default")
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: idOf("api"),
      number: 1,
      fromColumn: "todo",
      toColumn: REVIEW,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readBoard(narrow)
    expect(layout(client.views().boards.get("default"))).toEqual({ todo: ["api#2"], [REVIEW]: [] })

    client.move("default", toTop("acme/api#2", REVIEW))
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent[0]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    // Once a read shows where api#1 went, every board shows it there, below api#2: the server put
    // api#2 at the top of Review as it was when the move came.
    await client.readBoard("default")
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: [],
      [REVIEW]: ["api#2", "api#1"],
    })
  })

  it("leaves every board and plan once a newer plan read leaves it out as closed", async () => {
    const { client, order, ok, idOf } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
    ])
    await order(["acme/api#1", "acme/api#2"])
    await client.readBoard("default")
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: idOf("api"),
      number: 1,
      fromColumn: "todo",
      toColumn: "done",
      place: { _tag: "End", end: "bottom" },
    })
    await client.readPlan("default")
    expect(column(client.views().boards.get("default"))).toEqual(["api#2"])
    expect(column(client.views().boards.get("default"), "done")).toEqual([])

    client.create("default", { repo: "api", title: "Expected first", column: "todo" })
    expect(await client.settle()).toMatchObject([fulfilled])
    expect(column(await client.fetchBoard("default"))).toEqual(["api#3", "api#2"])
  })
})

describe("a newer read on a page the member left", () => {
  const LONG = 10 * 60 * 1000
  const board = { kind: "board", board: "default" } as const
  const plan = { kind: "plan", board: "default" } as const

  it("still orders the board after TanStack Query would let go of it, so a new issue goes first", async () => {
    // Round 10: the Plan page read that someone put api#2 first, then closed. Five minutes later
    // the board showed api#1 first again, and a new issue sent beforeKey api#1 and landed second.
    const { client, order } = await session([repo("api", API, [issue("api", 1), issue("api", 2)])])
    await order(["acme/api#1", "acme/api#2"])
    await client.open(board)
    await client.land(board)
    await order(["acme/api#2", "acme/api#1"])
    await client.open(plan)
    await client.land(plan)
    client.close(plan)
    client.passTime(LONG)
    expect(column(client.views().boards.get("default"))).toEqual(["api#2", "api#1"])

    client.create("default", { repo: "api", title: "Expected first", column: "todo" })
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { orderSaved: true } })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#3", "api#2", "api#1"])
  })

  it("still shows a closed issue nowhere after TanStack Query would let go of it", async () => {
    const { client, order, ok, idOf } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
    ])
    await order(["acme/api#1", "acme/api#2"])
    await client.open(board)
    await client.land(board)
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: idOf("api"),
      number: 1,
      fromColumn: "todo",
      toColumn: "done",
      place: { _tag: "End", end: "bottom" },
    })
    await client.open(plan)
    await client.land(plan)
    client.close(plan)
    client.passTime(LONG)

    expect(column(client.views().boards.get("default"))).toEqual(["api#2"])
  })
})

describe("a write that waits longer than TanStack Query keeps one that ended", () => {
  const LONG = 10 * 60 * 1000

  it("sends the number a new issue got when a drop beside it goes", async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    await client.readPlan("default")
    const created = client.create("default", { repo: "api", title: "New", column: "todo" })
    client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: created.key,
      beforeKey: "acme/api#1",
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { orderSaved: true } })
    client.passTime(LONG)

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent[1]?.body).toMatchObject({
      place: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#1" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#4", "api#3", "api#1", "api#2"])
  })

  it("does not send a drop beside a move saved without its place", async () => {
    const { client, order, refusePlacement } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 9, REVIEW)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#9"])
    await client.readBoard("default")
    const first = client.drop("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      afterKey: "acme/api#9",
      beforeKey: null,
    })
    client.drop("default", {
      key: "acme/api#2",
      toColumn: REVIEW,
      afterKey: "acme/api#1",
      beforeKey: null,
    })
    refusePlacement()
    expect(await client.step()).toMatchObject({ value: { orderSaved: false } })
    client.passTime(LONG)

    const skipped = await client.step()
    expect(skipped).toMatchObject({ status: "rejected", reason: expect.any(NeighbourNotSaved) })
    expect((skipped as { reason: NeighbourNotSaved }).reason.neighbour).toBe(first)
    expect(client.sent).toHaveLength(1)
  })

  it("lets go of the writes that ended once none is pending", async () => {
    const { client, order } = await session([repo("api", API, [issue("api", 1), issue("api", 2)])])
    await order(["acme/api#1", "acme/api#2"])
    await client.readBoard("default")
    client.move("default", toTop("acme/api#2", "todo"))
    client.create("default", { repo: "api", title: "New", column: "todo" })
    await client.step()
    const writes = () =>
      client.queryClient.getMutationCache().findAll({ mutationKey: boardWriteKey("acme") })
    expect(writes()).toHaveLength(2)
    await client.step()
    expect(writes()).toEqual([])
  })
})

describe("Retry of a write whose issue no page shows", () => {
  /** A session whose web repository's issue listing answers 503 while `down` says so. */
  const outageSession = async () => {
    let down = false
    const all = await session(
      [repo("api", API, [issue("api", 1), issue("api", 2)]), repo("web", WEB, [issue("web", 57)])],
      (method, path) =>
        down && method === "GET" && path === "/api/v1/repos/acme/web/issues"
          ? new Response(JSON.stringify({ message: "listing outage" }), { status: 503 })
          : undefined,
    )
    await all.order(["acme/api#1", "acme/api#2"])
    return {
      ...all,
      outage: (on: boolean) => {
        down = on
      },
    }
  }

  it("sends the failed move again, and the server moves the card", async () => {
    // Round 15: the read after a 503 left the card out, and Retry sent nothing.
    const { client, outage } = await outageSession()
    await client.readBoard("default")
    outage(true)
    const moved = client.move("default", toTop("acme/web#57", REVIEW))
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "board_read_failed" },
    })
    const read = await client.readBoard("default")
    expect(read.cards.some((card) => card.key === "acme/web#57")).toBe(false)
    outage(false)

    const retried = client.retry(moved)

    expect(retried).toMatchObject({ _tag: "Move", fromColumn: "todo" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({
      repo: "web",
      number: 57,
      fromColumn: "todo",
      toColumn: REVIEW,
      place: { _tag: "End", end: "top" },
    })
    expect(column(await client.fetchBoard("default"), REVIEW)).toEqual(["web#57"])
  })

  it("shows an Undo on another board that reads the card while the board it was made on failed to read its repository", async () => {
    // Round 127: the board's read of web failed after the move was saved; the projection took the
    // Undo for one of a repository the board no longer reads, though the server takes it once web
    // reads again, and showed it nowhere.
    const { client, outage, order, boardOver } = await outageSession()
    await order(["acme/web#57"])
    const web = await boardOver("Web", ["web"])
    await client.readBoard("default")
    await client.readBoard(web)
    client.move("default", toTop("acme/web#57", REVIEW))
    const [moved] = await client.settle()
    const { card, was } = (moved as { value: MoveCardResult }).value
    outage(true)
    await client.readBoard("default")
    outage(false)
    expect(column(client.views().boards.get(web), REVIEW)).toEqual(["web#57"])

    expect(
      client.undo(issueMove({ org: "acme", board: "default" }, card, undoMove(card.key, was))),
    ).toBeDefined()

    expect(column(client.views().boards.get(web))).toEqual(["web#57"])
    expect(column(client.views().boards.get(web), REVIEW)).toEqual([])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard(web))).toEqual(["web#57"])
  })

  it("shows a placement on another board that shows the issue while its plan failed to read its repository", async () => {
    // Round 128: the placement's plan read web as it failed to list; the projection showed the
    // placement nowhere, though the server places web#57 once web lists again.
    const { client, outage, boardOver } = await outageSession()
    const scope = await boardOver("Delivery scope", ["api", "web"])
    await client.readBoard("default")
    await client.readPlan(scope)
    client.place(scope, {
      key: "acme/web#57",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    expect(column(client.views().boards.get("default"))).toEqual(["api#1", "web#57", "api#2"])
    outage(true)
    await client.readPlan(scope)
    outage(false)

    expect(column(client.views().boards.get("default"))).toEqual(["api#1", "web#57", "api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard("default"))).toEqual(["api#1", "web#57", "api#2"])
  })

  it("offers no Retry of a placement Tabulo answered 503, which a gateway may answer after a save", async () => {
    const { client, outage } = await outageSession()
    await client.readPlan("default")
    outage(true)
    const placed = client.place("default", {
      key: "acme/web#57",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "board_read_failed" },
    })
    const read = await client.readPlan("default")
    expect(read.items.some((item) => item.key === "acme/web#57")).toBe(false)
    outage(false)

    expect(client.notice(placed)?.title).toMatchObject({ before: "Could not confirm that " })
    expect(client.retry(placed)).toBeNull()
    expect(client.queued()).toEqual([])
  })

  it("sends Undo of a move whose card the board no longer shows", async () => {
    const { client, outage } = await outageSession()
    await client.readBoard("default")
    client.move("default", toTop("acme/web#57", REVIEW))
    const moved = await client.step()
    const { card, was } = (moved as { value: MoveCardResult }).value
    outage(true)
    expect((await client.readBoard("default")).failedRepos).toMatchObject([{ repo: "web" }])
    outage(false)

    const undo = client.undo(
      issueMove({ org: "acme", board: "default" }, card, undoMove(card.key, was)),
    )

    expect(undo).toMatchObject({ _tag: "Move", origin: "undo", fromColumn: REVIEW })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard("default"))).toEqual(["api#1", "api#2", "web#57"])
  })
})

describe("Retry and Undo of a card someone changed since", () => {
  /**
   * A member whose default board shows web#68 and web#69 in Todo, and whose `close` closes an issue
   * as someone else in another session does.
   */
  const changedSession = async () => {
    const all = await session([repo("web", WEB, [issue("web", 68), issue("web", 69)])])
    await all.order(["acme/web#68", "acme/web#69"])
    await all.client.readBoard("default")
    const close = (number: number, fromColumn: string) =>
      all.ok("/api/board/move", {
        org: "acme",
        board: "default",
        repo: "web",
        repoId: all.idOf("web"),
        number,
        fromColumn,
        toColumn: "done",
        place: { _tag: "End", end: "bottom" },
      })
    /** The column the server has an issue in, and whether it is open. */
    const where = async (key: string) => {
      const card = (await all.client.fetchBoard("default")).cards.find((each) => each.key === key)
      return card === undefined ? undefined : { column: card.column, state: card.state }
    }
    return { ...all, close, where }
  }

  it("refuses Retry of a move whose card someone closed after it failed, and leaves it closed", async () => {
    // Round 16: Retry went from the column the refreshed board showed, Done, and reopened web#68.
    const { client, close, where } = await changedSession()
    const moved = client.move("default", toTop("acme/web#68", REVIEW))
    expect(await client.refuse()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    await close(68, "todo")
    await client.readBoard("default")
    expect(await where("acme/web#68")).toEqual({ column: "done", state: "closed" })

    const retried = client.retry(moved)

    expect(retried).toMatchObject({ _tag: "Move", fromColumn: "todo" })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromColumn: "todo", toColumn: REVIEW })
    expect(await where("acme/web#68")).toEqual({ column: "done", state: "closed" })
  })

  it("refuses Retry made while a reorder of the closed card waits, and leaves it closed", async () => {
    // Round 17: the reorder went Done -> Done and Retry went from Done too, which reopened web#68.
    const { client, close, where } = await changedSession()
    const moved = client.move("default", toTop("acme/web#68", REVIEW))
    expect(await client.refuse()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    await close(68, "todo")
    await client.readBoard("default")
    const reorder = client.move("default", toTop("acme/web#68", "done"))

    const retried = client.retry(moved)

    expect(retried).toMatchObject({ _tag: "Move", origin: "retry", fromColumn: "todo" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({ fromColumn: "done", toColumn: "done" })
    expect(reorder).toMatchObject({ origin: "board" })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromColumn: "todo", toColumn: REVIEW })
    expect(await where("acme/web#68")).toEqual({ column: "done", state: "closed" })
  })

  it("refuses Undo of a move whose card someone closed after it, and leaves it closed", async () => {
    const { client, close, where } = await changedSession()
    client.move("default", toTop("acme/web#69", REVIEW))
    const moved = await client.step()
    const { card, was } = (moved as { value: MoveCardResult }).value
    await close(69, REVIEW)
    await client.readBoard("default")

    const undo = client.undo(
      issueMove({ org: "acme", board: "default" }, card, undoMove(card.key, was)),
    )

    expect(undo).toMatchObject({ _tag: "Move", origin: "undo", fromColumn: REVIEW })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(await where("acme/web#69")).toEqual({ column: "done", state: "closed" })
  })

  it("refuses Retry of a placement whose issue someone closed after it failed", async () => {
    // Round 16: Retry put web#68, closed meanwhile, in the plan and said it was added.
    const { client, close } = await changedSession()
    const plans = await client.readPlan("default")
    expect(plans.items.find((item) => item.key === "acme/web#68")?.plan).not.toBeNull()
    const placed = client.place("default", {
      key: "acme/web#68",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    expect(await client.refuse()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    await close(68, "todo")
    await client.readPlan("default")

    expect(client.retry(placed)).toMatchObject({ _tag: "Place" })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_closed", message: "web#68 is closed" },
    })
    const plan = await client.fetchPlan("default")
    expect(plan.items.some((item) => item.key === "acme/web#68")).toBe(false)
    const card = (await client.fetchBoard("default")).cards.find(
      (each) => each.key === "acme/web#68",
    )
    expect(card).toMatchObject({ column: "done", state: "closed" })
  })

  it("sends Retry of a move whose card the board still shows, and the server moves it", async () => {
    const { client, where } = await changedSession()
    const moved = client.move("default", toTop("acme/web#68", REVIEW))
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await client.readBoard("default")

    expect(client.retry(moved)).toMatchObject({ fromColumn: "todo" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await where("acme/web#68")).toEqual({ column: REVIEW, state: "open" })
  })

  it("sends Undo of a move whose card the board still shows, and the server puts it back", async () => {
    const { client, where } = await changedSession()
    client.move("default", toTop("acme/web#69", REVIEW))
    const { card, was } = ((await client.step()) as { value: MoveCardResult }).value
    await client.readBoard("default")

    client.undo(issueMove({ org: "acme", board: "default" }, card, undoMove(card.key, was)))

    expect(await client.step()).toMatchObject(fulfilled)
    expect(await where("acme/web#69")).toEqual({ column: "todo", state: "open" })
    expect(column(await client.fetchBoard("default"))).toEqual(["web#68", "web#69"])
  })
})

describe("Retry of a write dropped beside a new issue", () => {
  it("names the number the issue got on the board, once no write is pending", async () => {
    // Round 10: the move failed after the new issue was saved; Retry sent its new: key, 400.
    const { client, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    const created = client.create("default", { repo: "api", title: "New", column: "todo" })
    const drop = client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: created.key,
      beforeKey: "acme/api#1",
    })
    if (drop === undefined) throw new Error("the drop moved nothing")
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(client.waiting()).toEqual([])

    client.retry(drop)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({
      place: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#1" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#4", "api#3", "api#1", "api#2"])
  })

  it("sends a Retry beside an issue whose later move failed, and the server decides it", async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    const drop = client.drop("default", {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: "acme/api#1",
      beforeKey: "acme/api#2",
    })
    if (drop === undefined) throw new Error("the drop moved nothing")
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // The member moves api#1 to the bottom, and clicks Retry while that move is on its way.
    client.move("default", {
      key: "acme/api#1",
      toColumn: "todo",
      target: { _tag: "End", end: "bottom" },
    })

    client.retry(drop)
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({
      number: 3,
      place: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#1", "api#3", "api#2"])
  })

  it("names the number the issue got on the Plan page, once no write is pending", async () => {
    const { client, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3"])
    await client.readBoard("default")
    await client.readPlan("default")
    const created = client.create("default", { repo: "api", title: "New", column: "todo" })
    const placed = client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: created.key, beforeKey: "acme/api#1" },
    })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(client.waiting()).toEqual([])

    client.retry(placed)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({
      place: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#1" },
    })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual([
      "api#4",
      "api#3",
      "api#1",
      "api#2",
    ])
  })
})

describe("a new issue on its way, which has no number yet", () => {
  it("is not among the cards the issue panel steps through, and is named by its title", async () => {
    const { client, order } = await session([repo("api", API, [issue("api", 1), issue("api", 2)])])
    await order(["acme/api#1", "acme/api#2"])
    await client.readBoard("default")
    const created = client.create("default", { repo: "api", title: "Ship it", column: "todo" })
    const cards = client.views().boards.get("default")?.cards ?? []
    expect(column(client.views().boards.get("default"))).toEqual([
      short(created.key),
      "api#1",
      "api#2",
    ])

    // Previous from api#1, the column's first card with a number, has nowhere to go.
    const steps = panelCards(cards, { key: "acme/api#1", repoId: API }, () => true).map((card) =>
      short(card.key),
    )
    expect(steps).toEqual(["api#1", "api#2"])
    const fresh = cards.find((card) => card.key === created.key)
    expect(fresh === undefined ? undefined : cardName(fresh)).toBe("the new issue “Ship it”")
    const first = cards.find((card) => card.key === "acme/api#1")
    expect(first === undefined ? undefined : cardName(first)).toBe("api#1")
  })
})

describe("a board whose settings a newer read has", () => {
  it("shows them on the board, and the server refuses a new issue made in a repository they took off", async () => {
    // Round 11: a board over api; a settings save put web in its place, and the Plan page read
    // that. Back on the board as cached before, offline, the member created an issue in api, which
    // Forgejo created on reconnect where the board cannot show it.
    const { client, ok, boardOver } = await session([
      repo("api", API, [issue("api", 85)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    const scope = await boardOver("Delivery scope", ["api"])
    const { board } = await client.readBoard(scope)
    client.create(scope, { repo: "api", title: "Made on api", column: "todo" })
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["web"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan(scope)

    // The board shows web, so its composer offers web, and leaves out the issue made on api.
    const shown = client.views().boards.get(scope)
    expect(shown?.board.repos).toEqual(["web"])
    expect(column(shown)).toEqual(["web#5"])
    client.create(scope, { repo: "web", title: "Made on web", column: "todo" })

    const [onApi, onWeb] = await client.settle()
    expect(onApi).toMatchObject({
      status: "rejected",
      reason: { code: "off_board", message: "The board no longer shows api" },
    })
    expect(onWeb).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard(scope))).toEqual(["web#6", "web#5"])
    expect(column(await client.fetchBoard("default"))).toEqual(["web#6", "api#85", "web#5"])
  })

  it("lists by them on the Plan page, and the server refuses a placement of an issue they took off", async () => {
    const { client, ok, boardOver, order } = await session([
      repo("api", API, [issue("api", 85), issue("api", 86)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    await order(["acme/api#85", "acme/api#86", "acme/web#5"])
    const scope = await boardOver("Delivery scope", ["api"])
    const { board } = await client.readPlan(scope)
    client.place(scope, { key: "acme/api#86", toSprint: null, target: { _tag: "End", end: "top" } })
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["web"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard(scope)
    expect(backlogOf(client.views().plans.get(scope))).toEqual(["web#5"])

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "off_board", message: "The board no longer shows api" },
    })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#85", "api#86", "web#5"])
  })

  it("shows no move to a column they hide, which the server refuses", async () => {
    const { client, ok, boardOver } = await session([repo("api", API, [issue("api", 85)])])
    const scope = await boardOver("Delivery scope", ["api"])
    const { board } = await client.readBoard(scope)
    client.move(scope, toTop("acme/api#85", REVIEW))
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [REVIEW],
      dropUnreadable: false,
    })
    await client.readBoard(scope)
    expect(layout(client.views().boards.get(scope))).toEqual({ todo: ["api#85"] })

    const moved = await client.step()
    expect(moved).toMatchObject({
      status: "rejected",
      reason: { code: "column_hidden", message: "The board no longer shows the Review column" },
    })
    expect(layout(await client.fetchBoard("default"))).toEqual({ todo: ["api#85"], [REVIEW]: [] })
  })

  it("shows a move from a column they hide where the server puts it, since it takes the move", async () => {
    // Round 17: the move left every page, though the server checks only the column it goes to.
    const { client, ok, boardOver } = await session([
      repo("api", API, [issue("api", 85, REVIEW), issue("api", 86)]),
    ])
    const scope = await boardOver("Delivery scope", ["api"])
    const { board } = await client.readBoard(scope)
    await client.readBoard("default")
    client.move(scope, toTop("acme/api#85", "todo"))
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [REVIEW],
      dropUnreadable: false,
    })
    await client.readBoard(scope)

    const shown = client.views()
    expect(layout(shown.boards.get(scope))).toEqual({ todo: ["api#85", "api#86"] })
    expect(layout(shown.boards.get("default"))).toEqual({
      todo: ["api#85", "api#86"],
      [REVIEW]: [],
    })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(layout(await client.fetchBoard(scope))).toEqual(layout(shown.boards.get(scope)))
  })

  it("shows a move beside an issue of a repository they took off where the server puts it", async () => {
    // The page showed the move nowhere once a read brought the settings, though the server checks
    // only that each neighbour is in the column the card goes to.
    const { client, ok, boardOver, order } = await session([
      repo("api", API, [issue("api", 85), issue("api", 86, REVIEW)]),
      repo("web", WEB, [issue("web", 5, REVIEW)]),
    ])
    await order(["acme/web#5", "acme/api#86", "acme/api#85"])
    const scope = await boardOver("Delivery scope", ["api", "web"])
    const { board } = await client.readBoard(scope)
    await client.readBoard("default")
    client.move(scope, {
      key: "acme/api#85",
      toColumn: REVIEW,
      target: { _tag: "Between", afterKey: "acme/web#5", beforeKey: "acme/api#86" },
    })
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard(scope)

    const shown = client.views()
    expect(layout(shown.boards.get(scope))).toEqual({ todo: [], [REVIEW]: ["api#85", "api#86"] })
    expect(layout(shown.boards.get("default"))).toEqual({
      todo: [],
      [REVIEW]: ["web#5", "api#85", "api#86"],
    })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(layout(await client.fetchBoard("default"))).toEqual(layout(shown.boards.get("default")))
  })

  it("keeps a saved move of a card from a repository only they read", async () => {
    // Round 17: the board's read, listed before the member could read web, left out web#5 once its
    // move to Done was saved, and the closed issue showed on no page until the board read again.
    let webReadable = true
    const { client, boardOver } = await session(
      [repo("mobile", MOBILE, [issue("mobile", 45)]), repo("web", WEB, [issue("web", 5)])],
      (_, path) =>
        !webReadable && path.startsWith("/api/v1/repos/acme/web")
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
    )
    const board = await boardOver("Delivery", ["mobile", "web"])
    webReadable = false
    expect((await client.readBoard(board)).board.repos).toEqual(["mobile"])
    webReadable = true
    await client.readPlan(board)
    client.move(board, toTop("acme/web#5", "done"))
    expect(column(client.views().boards.get(board), "done")).toEqual(["web#5"])

    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(client.views().boards.get(board), "done")).toEqual(["web#5"])
    expect(column(await client.fetchBoard(board), "done")).toEqual(["web#5"])
  })

  it("keeps a saved card on a read whose own settings show it, so no page takes it for gone", async () => {
    // Round 17: a move within Todo on the default board took api#85 off the Scope board's read,
    // whose Todo the member's save hid since. That read was newer than every other read that
    // listed the card, so every page took it for one someone moved since and showed it nowhere.
    const { client, boardOver, order } = await session([
      repo("api", API, [issue("api", 85), issue("api", 86)]),
    ])
    await order(["acme/api#85", "acme/api#86"])
    const scope = await boardOver("Scope", ["api"])
    await client.readBoard("default")
    await client.readBoard(scope)
    client.saveSettings(scope, { hidden: ["todo"] })
    expect(await client.step()).toMatchObject(fulfilled)
    client.move("default", {
      key: "acme/api#85",
      toColumn: "todo",
      target: { _tag: "End", end: "bottom" },
    })

    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(client.views().boards.get("default"))).toEqual(["api#86", "api#85"])
    expect(column(await client.fetchBoard("default"))).toEqual(["api#86", "api#85"])
  })
})

describe("a write made on a board whose listing leaves out what its newest settings show", () => {
  it("goes first on a board that a settings save widened, as the server lists the board", async () => {
    // Round 12: web#59 was first in Todo. A settings save added web to a board over mobile, and
    // while the board's read after the save was loading, the member created an issue there. It
    // went before mobile#60, behind web#59. No other read lists web#59 here, so only the board's
    // read after the save can.
    const { client, boardOver, order } = await session([
      repo("mobile", MOBILE, [issue("mobile", 60)]),
      repo("web", WEB, [issue("web", 59)]),
    ])
    await order(["acme/web#59", "acme/mobile#60"])
    const narrow = await boardOver("Mobile", ["mobile"])
    await client.readBoard(narrow)
    client.saveSettings(narrow, { repos: ["mobile", "web"] })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.views().boards.get(narrow)?.board.repos).toEqual(["mobile", "web"])
    client.create(narrow, { repo: "mobile", title: "First on the wider board", column: "todo" })

    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard(narrow))).toEqual(["mobile#61", "web#59", "mobile#60"])
  })

  it("goes first by the board as the server has it, whatever an older read of another board lists", async () => {
    // The default board's read lists web, but web#58 went first after it.
    const { client, boardOver, order, ok } = await session([
      repo("mobile", MOBILE, [issue("mobile", 60)]),
      repo("web", WEB, [issue("web", 58), issue("web", 59)]),
    ])
    await order(["acme/web#59", "acme/mobile#60"])
    const narrow = await boardOver("Mobile", ["mobile"])
    await client.readBoard("default")
    await client.readBoard(narrow)
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "web",
      number: 58,
      repoId: WEB,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: null,
      place: { _tag: "Between", afterKey: null, beforeKey: "acme/web#59", beforeRepoId: WEB },
    })
    client.saveSettings(narrow, { repos: ["mobile", "web"] })
    client.create(narrow, { repo: "mobile", title: "First on the wider board", column: "todo" })

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(column(await client.fetchBoard(narrow))).toEqual([
      "mobile#61",
      "web#58",
      "web#59",
      "mobile#60",
    ])
  })

  it("goes first in Done on a board whose wider settings only the Plan page read", async () => {
    // Round 12: the Plan page read a board that now also covers web, whose recently closed issues
    // only a board read lists. Back on the board offline, the card menu moved mobile#45 to the top
    // of Done, which sent mobile#51 as its neighbour, behind web#54.
    const { client, boardOver, ok, idOf } = await session([
      repo("mobile", MOBILE, [issue("mobile", 45), issue("mobile", 51, "done")]),
      repo("web", WEB, [issue("web", 5), issue("web", 54, "done")]),
    ])
    // A closed issue takes its place in Done with a move within the column.
    const rankInDone = (name: string, number: number, beforeKey: string | null) =>
      ok("/api/board/move", {
        org: "acme",
        board: "default",
        repo: name,
        repoId: idOf(name),
        number,
        fromColumn: "done",
        toColumn: "done",
        place:
          beforeKey === null
            ? { _tag: "End", end: "bottom" }
            : {
                _tag: "Between",
                afterKey: null,
                beforeKey,
                beforeRepoId: idOf(/^acme\/(.+)#/.exec(beforeKey)?.[1] ?? ""),
              },
      })
    await rankInDone("mobile", 51, null)
    await rankInDone("web", 54, "acme/mobile#51")
    const narrow = await boardOver("Mobile", ["mobile"])
    const { board } = await client.readBoard(narrow)
    await ok("/api/boards/update", {
      org: "acme",
      board: narrow,
      version: board.version,
      name: board.name,
      repos: ["mobile", "web"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan(narrow)
    expect(client.views().boards.get(narrow)?.board.repos).toEqual(["mobile", "web"])
    client.move(narrow, toTop("acme/mobile#45", "done"))

    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent[0]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(column(await client.fetchBoard(narrow), "done")).toEqual([
      "mobile#45",
      "web#54",
      "mobile#51",
    ])
  })

  it("goes first in the backlog of a plan whose board a settings save widened", async () => {
    const { client, boardOver, order } = await session([
      repo("mobile", MOBILE, [issue("mobile", 45), issue("mobile", 46)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    await order(["acme/web#5", "acme/mobile#46"])
    const narrow = await boardOver("Mobile", ["mobile"])
    await client.readBoard(narrow)
    await client.readPlan(narrow)
    client.saveSettings(narrow, { repos: ["mobile", "web"] })
    client.place(narrow, {
      key: "acme/mobile#45",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent[1]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(backlogOf(await client.fetchPlan(narrow))).toEqual(["mobile#45", "web#5", "mobile#46"])
  })

  it("goes first in a column that a settings save shows, as the server lists the board", async () => {
    const { client, boardOver, order } = await session([
      repo("api", API, [issue("api", 85), issue("api", 71, REVIEW)]),
    ])
    await order(["acme/api#71", "acme/api#85"])
    const triage = await boardOver("Triage", ["api"], [REVIEW])
    await client.readBoard(triage)
    client.saveSettings(triage, { hidden: [] })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(layout(client.views().boards.get(triage))).toEqual({ todo: ["api#85"], [REVIEW]: [] })
    client.move(triage, toTop("acme/api#85", REVIEW))

    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent[1]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(layout(await client.fetchBoard(triage))).toEqual({
      todo: [],
      [REVIEW]: ["api#85", "api#71"],
    })
  })

  it("goes first in Done once the board reads a repository that only a newer plan read could read", async () => {
    // Round 13: a board read at version 1 listed only mobile, since the member could not read web
    // yet. Forgejo then let them, and the Plan page's read at the same version listed both. Moving
    // mobile#45 to the top of Done sent mobile#51 as its neighbour, behind web#54.
    let webReadable = true
    const { client, boardOver, ok, idOf } = await session(
      [
        repo("mobile", MOBILE, [issue("mobile", 45), issue("mobile", 51, "done")]),
        repo("web", WEB, [issue("web", 5), issue("web", 54, "done")]),
      ],
      (_, path) =>
        !webReadable && path.startsWith("/api/v1/repos/acme/web")
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : undefined,
    )
    const board = await boardOver("Delivery", ["mobile", "web"])
    const rankInDone = (name: string, number: number, beforeKey: string | null) =>
      ok("/api/board/move", {
        org: "acme",
        board: "default",
        repo: name,
        repoId: idOf(name),
        number,
        fromColumn: "done",
        toColumn: "done",
        place:
          beforeKey === null
            ? { _tag: "End", end: "bottom" }
            : {
                _tag: "Between",
                afterKey: null,
                beforeKey,
                beforeRepoId: idOf(/^acme\/(.+)#/.exec(beforeKey)?.[1] ?? ""),
              },
      })
    await rankInDone("mobile", 51, null)
    await rankInDone("web", 54, "acme/mobile#51")
    webReadable = false
    const boardRead = await client.readBoard(board)
    webReadable = true
    const planRead = await client.readPlan(board)
    expect(boardRead.board.repos).toEqual(["mobile"])
    expect(planRead.board.repos).toEqual(["mobile", "web"])
    expect(planRead.board.version).toBe(boardRead.board.version)
    // The newer read decides what the board shows.
    expect(client.views().boards.get(board)?.board.repos).toEqual(["mobile", "web"])
    client.move(board, toTop("acme/mobile#45", "done"))

    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent[0]?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    expect(column(await client.fetchBoard(board), "done")).toEqual([
      "mobile#45",
      "web#54",
      "mobile#51",
    ])
  })
})

describe("a write made after a settings save on its way", () => {
  it("goes first on the board the save widened, once the save is stored", async () => {
    // Round 13: offline, on a board over mobile, the member added web in its settings and closed
    // the dialog while the save waited, then created an issue in Todo. On reconnect the new issue
    // went beside the save, before mobile#53, so behind web#59.
    const { client, boardOver, order } = await session([
      repo("mobile", MOBILE, [issue("mobile", 53)]),
      repo("web", WEB, [issue("web", 57), issue("web", 59)]),
    ])
    await order(["acme/web#59", "acme/mobile#53", "acme/web#57"])
    const narrow = await boardOver("Expand offline board", ["mobile"])
    await client.readBoard("default")
    await client.readBoard(narrow)
    client.saveSettings(narrow, { repos: ["mobile", "web"] })
    // The board shows by the settings the save sends while it waits.
    expect(client.views().boards.get(narrow)?.board.repos).toEqual(["mobile", "web"])
    expect(column(client.views().boards.get(narrow))).toEqual(["web#59", "mobile#53", "web#57"])
    client.create(narrow, {
      repo: "mobile",
      title: "Put this first on the expanded board",
      column: "todo",
    })

    expect(await client.online()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/boards/update", "/api/board/issues"])
    expect(client.sent[1]?.body).toMatchObject({ board: narrow, repo: "mobile", column: "todo" })
    expect(column(await client.fetchBoard(narrow))).toEqual([
      "mobile#54",
      "web#59",
      "mobile#53",
      "web#57",
    ])
  })

  it("is refused by the server in a repository the save took off, which says why", async () => {
    // Round 13: offline, the member put web in place of mobile and closed the dialog while the
    // save waited. A new issue made in mobile, as the composer offered before the save, was
    // created on reconnect where the board cannot show it.
    const { client, boardOver } = await session([
      repo("mobile", MOBILE, [issue("mobile", 61)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    const narrow = await boardOver("Offline repo switch", ["mobile"])
    await client.readBoard(narrow)
    client.saveSettings(narrow, { repos: ["web"] })
    // While the save waits, the board shows web, so its composer offers web.
    expect(client.views().boards.get(narrow)?.board.repos).toEqual(["web"])
    client.create(narrow, {
      repo: "mobile",
      repoId: MOBILE,
      title: "Review reconnect with saved repositories",
      column: "todo",
    })

    const [saved, created] = await client.online()
    expect(saved).toMatchObject(fulfilled)
    expect(created).toMatchObject({
      status: "rejected",
      reason: { code: "off_board", message: "The board no longer shows mobile" },
    })
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/boards/update", "/api/board/issues"])
    expect(column(await client.fetchBoard(narrow))).toEqual(["web#5"])
    expect(column(await client.fetchBoard("default"))).toEqual(["mobile#61", "web#5"])
  })

  it("is refused by the stored settings when the save fails", async () => {
    const { client, boardOver } = await session([
      repo("mobile", MOBILE, [issue("mobile", 61)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    const narrow = await boardOver("Offline repo switch", ["mobile"])
    await client.readBoard(narrow)
    client.saveSettings(narrow, { repos: ["web"] })
    client.create(narrow, { repo: "web", repoId: WEB, title: "Made on web", column: "todo" })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(client.views().boards.get(narrow)?.board.repos).toEqual(["mobile"])
    const created = await client.step()
    expect(created).toMatchObject({
      status: "rejected",
      reason: { code: "off_board", message: "The board no longer shows web" },
    })
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/issues"])
    expect(column(await client.fetchBoard("default"))).toEqual(["mobile#61", "web#5"])
  })

  it("leaves a new issue made before the save on every board that shows its repository", async () => {
    const { client, boardOver } = await session([
      repo("mobile", MOBILE, [issue("mobile", 61)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    const narrow = await boardOver("Offline repo switch", ["mobile"])
    await client.readBoard("default")
    await client.readBoard(narrow)
    client.create(narrow, { repo: "mobile", title: "Made before the save", column: "todo" })
    client.saveSettings(narrow, { repos: ["web"] })
    const made = (board: ShownBoard | undefined) =>
      board?.cards.filter((card) => card.title === "Made before the save").map((card) => card.repo)
    expect(made(client.views().boards.get(narrow))).toEqual([])
    expect(made(client.views().boards.get("default"))).toEqual(["mobile"])

    expect(await client.online()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/issues", "/api/boards/update"])
  })

  it("deletes a board only after the writes made before the deletion", async () => {
    const { client, boardOver } = await session([repo("mobile", MOBILE, [issue("mobile", 61)])])
    const narrow = await boardOver("Short lived", ["mobile"])
    await client.readBoard(narrow)
    client.create(narrow, { repo: "mobile", title: "Made before the deletion", column: "todo" })
    client.deleteBoard(narrow)

    expect(await client.online()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/issues", "/api/boards/delete"])
  })
})

describe("a board that shows what its own read did not list", () => {
  it("says its empty columns could not all load while a repository fails to list", async () => {
    // Round 15: Done said "Nothing closed recently" while web, whose issue was closed, failed.
    let down = true
    const { client } = await session(
      [repo("api", API, [issue("api", 1)]), repo("web", WEB, [issue("web", 55, "done")])],
      (method, path) =>
        down && method === "GET" && path === "/api/v1/repos/acme/web/issues"
          ? new Response(JSON.stringify({ message: "listing outage" }), { status: 503 })
          : undefined,
    )
    await client.readBoard("default")
    const read = () => client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))
    const unloaded = () => [...unloadedColumns(client.views().boards.get("default"), read())]
    expect(read()?.failedRepos).toMatchObject([{ repo: "web" }])
    expect(unloaded()).toContainEqual(["done", "failed"])

    down = false
    await client.readBoard("default")
    expect(unloaded()).toEqual([])
    expect(column(read(), "done")).toEqual(["web#55"])
  })

  it("says its empty columns have not loaded yet, until the board reads them", async () => {
    const { client, boardOver } = await session([
      repo("mobile", MOBILE, [issue("mobile", 53)]),
      repo("web", WEB, [issue("web", 5, REVIEW)]),
    ])
    const narrow = await boardOver("Mobile", ["mobile"], [REVIEW])
    await client.readBoard(narrow)
    const read = () => client.queryClient.getQueryData<Board>(boardQueryKey("acme", narrow))
    const unloaded = () => [...unloadedColumns(client.views().boards.get(narrow), read()).keys()]
    expect(unloaded()).toEqual([])

    // A save that shows Review waits: only Review's cards are unknown, and not yet read.
    client.saveSettings(narrow, { hidden: [] })
    expect([...unloadedColumns(client.views().boards.get(narrow), read()).entries()]).toEqual([
      [REVIEW, "pending"],
    ])
    // One that also adds web: every column's are.
    client.saveSettings(narrow, { repos: ["mobile", "web"], hidden: [] })
    const columns = client
      .views()
      .boards.get(narrow)
      ?.columns.map((each) => each.key)
    expect(columns).toContain(REVIEW)
    expect(unloaded()).toEqual(columns)

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    await client.readBoard(narrow)
    expect(unloaded()).toEqual([])
  })
})

describe("a column drag on a board whose newer column order only the Plan page read", () => {
  it("saves from the order and version the board shows, and keeps the board's read as listed", async () => {
    // Round 12: offline after the Plan page read a newer column order, every column drag on the
    // board stopped with "Someone changed the columns meanwhile", as it compared the older read.
    const { client, ok, boardOver } = await session([repo("api", API, [issue("api", 85)])])
    const scope = await boardOver("Delivery scope", ["api"])
    const read = await client.readBoard(scope)
    const [first = "", second = "", ...rest] = read.allColumns.map((each) => each.key)
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: read.board.version,
      name: read.board.name,
      repos: ["api"],
      columns: [second, first, ...rest],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan(scope)
    const order = (board: ShownBoard | undefined) => board?.allColumns.map((each) => each.key)
    expect(order(client.views().boards.get(scope))).toEqual([second, first, ...rest])

    // The member drops the first column they see after the second, which the board and its plan
    // show while the save waits.
    client.arrangeColumns(scope, (draft) => dropColumn(draft, second, first))
    expect(order(client.views().boards.get(scope))).toEqual([first, second, ...rest])
    expect(
      client
        .views()
        .plans.get(scope)
        ?.columns.map((each) => each.key),
    ).toEqual([first, second, ...rest])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(order(client.views().boards.get(scope))).toEqual([first, second, ...rest])
    expect(order(await client.fetchBoard(scope))).toEqual([first, second, ...rest])
    // The board's read keeps the settings it was listed under until the board is read again.
    const cached = client.queryClient.getQueryData<Board>(boardQueryKey("acme", scope))
    expect(cached?.board).toEqual(read.board)
  })
})

describe("a write the server refuses", () => {
  it("is not sent again, and the writes behind it still go", async () => {
    const { client, ok, boardOver, order } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    await order(["acme/api#1", "acme/api#2"])
    const scope = await boardOver("Delivery scope", ["web"])
    const { board } = await client.readBoard(scope)
    await client.readBoard("default")
    client.create(scope, { repo: "web", title: "Made on web", column: "todo" })
    client.move("default", toTop("acme/api#2", "todo"))
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })

    const [created, moved] = await client.settle()
    expect(created).toMatchObject({ status: "rejected", reason: { code: "off_board" } })
    expect(moved).toMatchObject(fulfilled)
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/issues", "/api/board/move"])
    expect(column(await client.fetchBoard("default"))).toEqual(["api#2", "api#1", "web#5"])
  })
})

describe("round 14", () => {
  it("refuses a new issue in a repository another member took off while the member's own save failed", async () => {
    // Offline, the member renamed a board over mobile, and created an issue in mobile while the
    // save waited. Meanwhile another session replaced mobile with web. On reconnect the save
    // answered 409, and the new issue was created in mobile, where the board no longer shows it.
    const { client, ok, boardOver } = await session([
      repo("mobile", MOBILE, [issue("mobile", 53)]),
      repo("web", WEB, [issue("web", 5)]),
    ])
    const release = await boardOver("Mobile release", ["mobile"])
    const { board } = await client.readBoard(release)
    await client.readBoard("default")
    client.saveSettings(release, { repos: ["mobile"] })
    client.create(release, { repo: "mobile", title: "Track release work", column: "todo" })
    await ok("/api/boards/update", {
      org: "acme",
      board: release,
      version: board.version,
      name: board.name,
      repos: ["web"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })

    const [saved, created] = await client.online()
    expect(saved).toMatchObject({ status: "rejected", reason: { code: "board_changed" } })
    expect(created).toMatchObject({
      status: "rejected",
      reason: { code: "off_board", message: "The board no longer shows mobile" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(["mobile#53", "web#5"])
  })

  it("creates nothing when a repository of the board fails to list as the server finds the top", async () => {
    // Offline, the member added web to a board over mobile, then created an issue in mobile. On
    // reconnect, listing web failed with 503, and the new issue went beside mobile#53, below
    // web#59, the first card the board showed.
    let failWeb = false
    const { client, boardOver, order } = await session(
      [repo("mobile", MOBILE, [issue("mobile", 53)]), repo("web", WEB, [issue("web", 59)])],
      (method, path) =>
        failWeb && method === "GET" && path === "/api/v1/repos/acme/web/issues"
          ? Response.json({ message: "Temporarily unavailable" }, { status: 503 })
          : undefined,
    )
    await order(["acme/web#59", "acme/mobile#53"])
    const narrow = await boardOver("Mobile", ["mobile"])
    await client.readBoard("default")
    await client.readBoard(narrow)
    client.saveSettings(narrow, { repos: ["mobile", "web"] })
    client.create(narrow, { repo: "mobile", title: "First on the wider board", column: "todo" })
    expect(column(client.views().boards.get(narrow)).slice(1)).toEqual(["web#59", "mobile#53"])

    failWeb = true
    const [saved, created] = await client.online()
    failWeb = false
    expect(saved).toMatchObject(fulfilled)
    expect(created).toMatchObject({ status: "rejected", reason: { code: "board_read_failed" } })
    expect(column(await client.fetchBoard(narrow))).toEqual(["web#59", "mobile#53"])

    // Retry, once web lists again, puts it first.
    client.create(narrow, { repo: "mobile", title: "First on the wider board", column: "todo" })
    expect(await client.settle()).toMatchObject([fulfilled])
    expect(column(await client.fetchBoard(narrow))).toEqual(["mobile#54", "web#59", "mobile#53"])
  })

  it("stores no placement made on the cached plan of a deleted board, and lets that plan go", async () => {
    // After a confirmed delete, the cached Plan page of the deleted board still offered Add to
    // backlog, and the placement stored a rank.
    const { client, ok, boardOver } = await session([repo("mobile", MOBILE, [issue("mobile", 49)])])
    const gone = await boardOver("Short lived", ["mobile"])
    const { board } = await client.readPlan(gone)
    await client.readPlan("default")
    client.place(gone, {
      key: "acme/mobile#49",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    await ok("/api/boards/delete", { org: "acme", board: gone, version: board.version })

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "board_not_found" },
    })
    expect(client.views().plans.has(gone)).toBe(false)
    expect((await client.fetchPlan("default")).items.map((item) => item.plan)).toEqual([null])
  })

  it("keeps a board that answered 404 out of every view once a move elsewhere is saved", async () => {
    // A saved move stored its card on every cached board, which made the deleted board's last
    // read current again: its page showed it, and every view showed the writes made on it.
    const { client, ok, boardOver } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
    ])
    const gone = await boardOver("Short lived", ["api"])
    const view = { kind: "board", board: gone } as const
    await client.open(view)
    await client.land(view)
    await client.readBoard("default")
    await ok("/api/boards/delete", { org: "acme", board: gone, version: 1 })
    await client.refresh(view)
    await client.land(view)
    expect(client.views().boards.has(gone)).toBe(false)

    client.move("default", toTop("acme/api#2", REVIEW))
    expect(await client.step()).toMatchObject(fulfilled)

    expect(client.views().boards.has(gone)).toBe(false)
  })

  it.each(["settings save", "delete"] as const)(
    "lets go of the cached board and plan of a board someone deleted when a %s finds it gone",
    async (write) => {
      // Round 15: a settings save answered 404, and the deleted board's cached Plan page still
      // offered Add to backlog offline.
      const { client, ok, boardOver } = await session([
        repo("mobile", MOBILE, [issue("mobile", 49)]),
      ])
      const gone = await boardOver("Short lived", ["mobile"])
      const { board } = await client.readBoard(gone)
      await client.readPlan(gone)
      if (write === "delete") client.deleteBoard(gone)
      else client.saveSettings(gone, { hidden: [REVIEW] })
      await ok("/api/boards/delete", { org: "acme", board: gone, version: board.version })

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: "board_not_found" },
      })
      expect(client.views().boards.has(gone)).toBe(false)
      expect(client.views().plans.has(gone)).toBe(false)
    },
  )
})

describe("a new issue made before another repository took its repository's name", () => {
  it("names the repository the member chose by its id, so the server creates it nowhere", async () => {
    const { client, forgejo } = await session([
      repo("api", API, [issue("api", 3)]),
      repo("next", DOCS, []),
    ])
    await client.readBoard("default")
    client.create("default", { repo: "api", title: "Made on api", column: "todo" })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "repo_replaced" },
    })
    expect(client.sent.map(({ body }) => body)).toEqual([
      {
        org: "acme",
        board: "default",
        repo: "api",
        repoId: API,
        title: "Made on api",
        column: "todo",
      },
    ])
    expect(forgejo.repo("acme", "api").issues).toEqual([])
    expect(forgejo.repo("acme", "legacy").issues.map((each) => each.number)).toEqual([3])
  })

  it("links nothing to Forgejo under the name the server refused it for, as another repository has it", async () => {
    // Round 117: the refusal left api#3's card linking to acme/api/issues/3, the issue of the
    // repository that took the name, while the board was not read again.
    const { client, forgejo } = await session([
      repo("api", API, [issue("api", 3)]),
      repo("next", DOCS, [issue("next", 3)]),
    ])
    const { cards } = await client.readBoard("default")
    const card = cards.find((each) => each.key === "acme/api#3")
    if (card === undefined) throw new Error("api#3 is on the board")
    const link = () => forgejoUrl(client.queryClient, { ...card, owner: "acme" })
    expect(link()).toBe(card.url)
    client.create("default", { repo: "api", title: "Made on api", column: "todo" })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")

    expect(await client.step()).toMatchObject({ reason: { status: 409, code: "repo_replaced" } })
    expect(link()).toBeNull()
    // The repository keeps its links under its new name.
    expect(
      forgejoUrl(client.queryClient, { ...card, owner: "acme", repo: "legacy" }),
    ).not.toBeNull()
  })
})

describe("a card panel's options read after another repository took its repository's name", () => {
  it("links nothing to Forgejo under the name once the server refused the read so", async () => {
    // Round 119: the panel's details had answered web#3, then 22 took web's name before its
    // options read; the server refused that read as repo_replaced, but Open in Forgejo, Copy issue
    // link, and O still opened 22's issue.
    const { client, forgejo } = await session([
      repo("api", API, [issue("api", 3)]),
      repo("next", DOCS, [issue("next", 3)]),
    ])
    const { cards } = await client.readBoard("default")
    const card = cards.find((each) => each.key === "acme/api#3")
    if (card === undefined) throw new Error("api#3 is on the board")
    const link = () => forgejoUrl(client.queryClient, { ...card, owner: "acme" })
    expect(await client.readIssueOptions("api", API)).toMatchObject({ labels: expect.any(Array) })
    expect(link()).toBe(card.url)

    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")
    client.queryClient.removeQueries({ queryKey: ["issue-options"] })

    await expect(client.readIssueOptions("api", API)).rejects.toMatchObject({
      status: 409,
      code: "repo_replaced",
    })
    expect(link()).toBeNull()
    expect(
      forgejoUrl(client.queryClient, { ...card, owner: "acme", repo: "legacy" }),
    ).not.toBeNull()
  })
})

describe("a new issue composed before another repository took its repository's name", () => {
  it("asks for a repository again rather than send the one that took the name", async () => {
    // Round 20: the composer held api by its name, so once the repository 14 took the name, Add
    // sent 14's id, which both checks of the server took, and Forgejo created the issue there.
    const { client, forgejo } = await session([
      repo("api", API, [issue("api", 3)]),
      repo("next", DOCS, []),
    ])
    const creatable = async () =>
      creatableRepos(await client.readBoard("default"), await client.readRepos())
    // The member chooses api and makes a new issue, which fails: api was renamed legacy, and the
    // repository 14 took the name. Its Edit reopens the composer with api.
    const chosen = (await creatable()).find((each) => each.name === "api") ?? null
    expect(chosen).toEqual({ name: "api", repoId: API })
    const write = client.create("default", {
      repo: "api",
      repoId: API,
      title: "Made",
      column: "todo",
    })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")
    expect(await client.step()).toMatchObject({ reason: { status: 409, code: "repo_replaced" } })
    const asked = composerOf("acme", write)
    // The member typed its title while the composer held api, which the title keeps.
    if (chosen === null) throw new Error("the listing offers no api")
    composerTitles.edit(asked, () => "Made")
    draftRepos.keep(asked, chosen)

    // The board and the listing read again name api under 14.
    const now = await creatable()
    expect(now).toEqual([{ name: "api", repoId: DOCS }])
    const board = client.views().boards.get("default")
    if (board === undefined) throw new Error("the page shows no default board")
    const edit = editOnBoard(asked, {
      board,
      canCreate: true,
      filteredOut: false,
      listingRead: true,
    })
    expect(edit).toEqual({ _tag: "Open", column: "todo" })

    // The composer asks, whether the member chose api, it remembers api, or Edit reopened its title.
    expect(composerRepo(now, chosen, null)).toBeUndefined()
    expect(composerRepo(now, null, chosen)).toBeUndefined()
    expect(composerHolds(asked, now, null, null)).toBeUndefined()
    // With no title and nothing held, it offers the repository that has the name now, by its own id.
    discardTitle(asked)
    expect(composerHolds(asked, now, null, null)).toEqual({ name: "api", repoId: DOCS })
  })
})

describe("a new issue in a repository whose name a refusal said another repository took", () => {
  it("shows it nowhere, nor a drop beside it, once the server refused an estimate in that repository so", async () => {
    // Round 124: an estimate of api#3 came back 409 issue_replaced while a new issue in api, and a
    // drop of api#4 beside it, waited behind it; both still showed, though the server refuses the
    // new issue under the name, and so never sends the drop.
    const { client, forgejo, order } = await session([
      repo("api", API, [issue("api", 3), issue("api", 4)]),
      repo("next", DOCS, [issue("next", 3)]),
    ])
    await order(["acme/api#3", "acme/api#4"])
    await client.readBoard("default")
    await client.readPlan("default")
    client.estimate("default", "acme/api#3", 3)
    const created = client.create("default", { repo: "api", title: "New", column: "todo" })
    client.drop("default", {
      key: "acme/api#4",
      toColumn: "todo",
      afterKey: created.key,
      beforeKey: "acme/api#3",
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      short(created.key),
      "api#4",
      "api#3",
      "next#3",
    ])
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_replaced" },
    })

    const shown = column(client.views().boards.get("default"))
    expect(shown).not.toContain(short(created.key))
    expect(client.views().placedBy.get("acme/api#4")).toBeUndefined()
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "repo_replaced" },
    })
  })
})

describe("a move beside an issue whose repository's name a refusal said another repository took", () => {
  it("shows no later move of the card once the server refused an estimate of that repository's issue so", async () => {
    // Round 125: a move of api#2 from Done into Todo beside web#9, and a move of api#2 to the top
    // of Todo, waited behind an estimate of web#9 that came back 409 issue_replaced; the board
    // showed api#2 in Todo, though the server refuses the first move and the page then does not
    // send the second.
    const { client, forgejo, order } = await session([
      repo("api", API, [issue("api", 2, "done")]),
      repo("web", WEB, [issue("web", 9)]),
      repo("next", DOCS, [issue("next", 9)]),
    ])
    await order(["acme/web#9"])
    await client.readBoard("default")
    await client.readPlan("default")
    client.estimate("default", "acme/web#9", 3)
    client.move("default", {
      key: "acme/api#2",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: null },
    })
    client.move("default", toTop("acme/api#2", "todo"))
    expect(column(client.views().boards.get("default"))).toEqual(["api#2", "web#9", "next#9"])
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_replaced" },
    })

    expect(column(client.views().boards.get("default"))).not.toContain("api#2")
    expect(column(client.views().boards.get("default"), "done")).toEqual(["api#2"])
    // The server reads web#9 as the issue of the repository that took the name.
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(MoveSkipped),
    })
  })
})

describe("a move beside an issue that another board's read shows in another column under its repository's new name", () => {
  it("shows no later move of the card", async () => {
    // Round 126: a move of api#2 from Done into Todo beside web#9, and a move of api#2 to the top
    // of Todo, waited while web was renamed site and site#9 closed; a board over site read it in
    // Done. The server reads web#9 at the old name, which Forgejo redirects, refuses the first move,
    // and the page then does not send the second, though the board showed api#2 in Todo.
    const { client, forgejo, order, boardOver } = await session([
      repo("api", API, [issue("api", 2, "done")]),
      repo("web", WEB, [issue("web", 9)]),
    ])
    await order(["acme/web#9"])
    await client.readBoard("default")
    client.move("default", {
      key: "acme/api#2",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: null },
    })
    client.move("default", toTop("acme/api#2", "todo"))
    expect(column(client.views().boards.get("default"))).toEqual(["api#2", "web#9"])
    forgejo.renameRepo("acme", "web", "site")
    Object.assign(forgejo.issue("acme", "site", 9) ?? {}, {
      state: "closed",
      closed_at: "2026-11-05T00:00:00Z",
    })
    await client.readBoard(await boardOver("Site", ["site"]))

    expect(column(client.views().boards.get("default"))).not.toContain("api#2")
    expect(column(client.views().boards.get("default"), "done")).toEqual(["api#2"])
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(MoveSkipped),
    })
  })
})

describe("a move of a card no read lists any more, of a repository a newer read of its board's settings took off", () => {
  it("shows no drop that rests on it", async () => {
    // Round 128: a move of web#1 between api#1 and api#2, and a drop of api#3 between web#1 and
    // api#2, which rests on it, waited while someone took web off the board, which a read since
    // shows. No read lists web#1, so the projection said nothing of the move, and showed the drop
    // beside the copy it kept, though the server refuses the move (off_board) and the page then
    // does not send the drop.
    const { client, ok, order, boardOver } = await session([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#1", "acme/api#2"])
    const scope = await boardOver("Delivery scope", ["api", "web"])
    const { board } = await client.readBoard(scope)
    client.move(scope, {
      key: "acme/web#1",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    client.move(scope, {
      key: "acme/api#3",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#2" },
    })
    expect(column(client.views().boards.get(scope))).toEqual(["api#1", "web#1", "api#3", "api#2"])
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard(scope)

    expect(layout(client.views().boards.get(scope))).toEqual({
      todo: ["api#1", "api#2"],
      [REVIEW]: ["api#3"],
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "off_board" },
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  })
})

describe("a move of a card someone moved since, which a newer read shows", () => {
  it("shows no later move of the card", async () => {
    // Round 127: a move of api#1 from Todo to Review, and a move of it on to In Progress, waited
    // while someone closed api#1, which a board opened since read. The server refuses the first
    // move, since the card is no longer in Todo, and the page then does not send the second, though
    // the board showed api#1 in In Progress.
    const { client, forgejo, boardOver } = await session([repo("api", API, [issue("api", 1)])])
    await client.readBoard("default")
    client.move("default", toTop("acme/api#1", REVIEW))
    client.move("default", toTop("acme/api#1", inProgress.name))
    expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
      state: "closed",
      closed_at: "2026-11-05T00:00:00Z",
    })
    await client.readBoard(await boardOver("API", ["api"]))

    expect(column(client.views().boards.get("default"), inProgress.name)).toEqual([])
    expect(column(client.views().boards.get("default"), "done")).toEqual(["api#1"])
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(MoveSkipped),
    })
  })
})

describe("a move beside an issue whose placement on its way a newer read of its board's settings refuses", () => {
  it("shows the move nowhere", async () => {
    // Round 127: a placement of web#9 at the top of a board's backlog, and a move of api#2 on
    // another board beside web#9, which rests on the placement's rank, waited while someone took
    // web off the first board, which a plan read since shows. The server refuses the placement
    // (off_board), and the page then does not send the move, though the other board showed it.
    const { client, ok, order, boardOver } = await session([
      repo("api", API, [issue("api", 2, "done")]),
      repo("web", WEB, [issue("web", 8), issue("web", 9)]),
    ])
    await order(["acme/web#8", "acme/web#9"])
    const scope = await boardOver("Delivery scope", ["api", "web"])
    const { board } = await client.readBoard(scope)
    await client.readPlan(scope)
    await client.readBoard("default")
    client.place(scope, { key: "acme/web#9", toSprint: null, target: { _tag: "End", end: "top" } })
    client.move("default", {
      key: "acme/api#2",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: null },
    })
    expect(column(client.views().boards.get("default"))).toEqual(["web#9", "api#2", "web#8"])
    await ok("/api/boards/update", {
      org: "acme",
      board: scope,
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan(scope)

    expect(column(client.views().boards.get("default"))).toEqual(["web#8", "web#9"])
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "off_board" },
    })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  })
})

describe("a move of an issue whose repository's name a refusal said another repository took", () => {
  it("shows it nowhere once the server refused an estimate of the issue so", async () => {
    // Round 123: an estimate of api#3 came back 409 issue_replaced while a move of api#3 waited
    // behind it; the board kept the card where the move put it, though the server reads api as the
    // repository that took the name and refuses the move.
    const { client, forgejo } = await session([
      repo("api", API, [issue("api", 3, REVIEW)]),
      repo("next", DOCS, [issue("next", 3)]),
    ])
    await client.readBoard("default")
    await client.readPlan("default")
    client.estimate("default", "acme/api#3", 3)
    client.move("default", toTop("acme/api#3", "todo"))
    expect(column(client.views().boards.get("default"))).toContain("api#3")
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_replaced" },
    })

    const cards = client.views().boards.get("default")?.cards ?? []
    expect(
      cards.filter((card) => card.key === "acme/api#3" && isAnswered(card) && card.repoId === API),
    ).toEqual([])
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_replaced" },
    })
  })
})

describe("a write of an issue whose repository a newer read shows archived", () => {
  // Round 129: each write waited while someone archived web, which a read since shows. The server
  // refuses a move, placement, or estimate of an archived repository's issue (403), and the page
  // then does not send the drop that rests on it, though the projection showed both.
  const setUp = async () => {
    const all = await session([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    const archive = () => {
      all.forgejo.repo("acme", "web").archived = true
    }
    return { ...all, archive }
  }
  const refusedThenResting = async (client: Awaited<ReturnType<typeof setUp>>["client"]) => {
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  }

  it("shows no move of it, nor a move that rests on it", async () => {
    const { client, order, archive } = await setUp()
    await order(["acme/web#1", "acme/api#1"])
    await client.readBoard("default")
    client.move("default", toTop("acme/web#1", REVIEW))
    client.move("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["web#1", "api#1"])
    archive()
    await client.readBoard("default")

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([])
    await refusedThenResting(client)
  })

  it("shows no placement of it, nor a placement that rests on it", async () => {
    const { client, order, archive } = await setUp()
    await order(["acme/api#1", "acme/api#2", "acme/web#1"])
    await client.readPlan("default")
    client.place("default", {
      key: "acme/web#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#1" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["web#1", "api#2", "api#1"])
    archive()
    await client.readPlan("default")

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2", "web#1"])
    await refusedThenResting(client)
  })

  it("shows no estimate of it, nor a placement beside the plan the estimate would give it", async () => {
    const { client, order, archive } = await setUp()
    await order(["acme/api#1"])
    await client.readPlan("default")
    client.estimate("default", "acme/web#1", 3)
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "web#1", "api#2"])
    archive()
    await client.readPlan("default")

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1"])
    await refusedThenResting(client)
  })

  describe("of an issue no read shows", () => {
    // Round 133: the default board's newest read of web failed, so no read shows web#1, and the
    // Web board, which hides Review, lists web#2 archived.
    const setUpUnshown = async () => {
      let failing = false
      const all = await session(
        [
          repo("api", API, [issue("api", 1), issue("api", 2)]),
          repo("web", WEB, [issue("web", 1, REVIEW), issue("web", 2)]),
        ],
        (method, path) =>
          failing && method === "GET" && path === "/api/v1/repos/acme/web/issues"
            ? new Response("down", { status: 500 })
            : undefined,
      )
      const unshown = async (read: (board: string) => Promise<unknown>) => {
        all.forgejo.repo("acme", "web").archived = true
        const web = await all.boardOver("Web", ["web"], [REVIEW])
        failing = true
        await read("default")
        failing = false
        await all.client.readBoard(web)
      }
      return { ...all, unshown }
    }

    it("shows no move of it, nor a move that rests on it", async () => {
      const { client, order, unshown } = await setUpUnshown()
      await order(["acme/web#1", "acme/api#1"])
      await client.readBoard("default")
      client.move("default", toTop("acme/web#1", REVIEW))
      client.move("default", {
        key: "acme/api#1",
        toColumn: REVIEW,
        target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
      })
      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["web#1", "api#1"])
      await unshown((board) => client.readBoard(board))

      expect(column(client.views().boards.get("default"), REVIEW)).toEqual([])
      await refusedThenResting(client)
    })

    it("shows no placement of it, nor a placement that rests on it", async () => {
      const { client, order, unshown } = await setUpUnshown()
      await order(["acme/api#1", "acme/api#2", "acme/web#1"])
      await client.readPlan("default")
      client.place("default", {
        key: "acme/web#1",
        toSprint: null,
        target: { _tag: "End", end: "top" },
      })
      client.place("default", {
        key: "acme/api#2",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#1" },
      })
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["web#1", "api#2", "api#1"])
      await unshown((board) => client.readPlan(board))

      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
      await refusedThenResting(client)
    })

    it("shows a move of an issue of a repository the reads show open", async () => {
      // The mirror: web is not archived, so the server takes both moves.
      const { client, order, boardOver } = await setUpUnshown()
      await order(["acme/web#1", "acme/api#1"])
      await client.readBoard("default")
      client.move("default", toTop("acme/web#1", REVIEW))
      client.move("default", {
        key: "acme/api#1",
        toColumn: REVIEW,
        target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
      })
      await client.readBoard(await boardOver("Web", ["web"], [REVIEW]))

      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["web#1", "api#1"])
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
    })
  })
})

describe("a write of an issue whose repository's newest read failed", () => {
  // Round 134: no read shows web#1 once the default board's or plan's read of web failed, but the
  // server still checks each write's neighbours and list, and a drop beside web#1 rests on it.
  const withWebFailing = async (repos: Array<FakeRepo>) => {
    let failing = false
    const all = await session(repos, (method, path) =>
      failing && method === "GET" && path === "/api/v1/repos/acme/web/issues"
        ? new Response("down", { status: 500 })
        : undefined,
    )
    const readFailing = async (read: () => Promise<unknown>) => {
      failing = true
      await read()
      failing = false
    }
    const changed = (name: string, number: number) => {
      const found = all.forgejo.issue("acme", name, number)
      if (found === undefined) throw new Error(`no ${name}#${number}`)
      return found
    }
    return { ...all, readFailing, changed }
  }
  const saved = async (client: Awaited<ReturnType<typeof withWebFailing>>["client"]) => {
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
  }
  const refusedThenResting = async (
    client: Awaited<ReturnType<typeof withWebFailing>>["client"],
  ) => {
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  }

  it("shows a move beside it where the server puts it", async () => {
    // web#1 goes from Todo to the top of Review, and api#1 between it and api#2.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#2", "acme/api#1", "acme/web#1"])
    await client.readBoard("default")
    client.move("default", toTop("acme/web#1", REVIEW))
    client.move("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#2" },
    })
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "web#1",
      "api#1",
      "api#2",
    ])
    await readFailing(() => client.readBoard("default"))

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1", "api#2"])
    await saved(client)
  })

  const reorders = (client: Awaited<ReturnType<typeof withWebFailing>>["client"]) => {
    // web#1 goes after api#2 in Review, and api#1 after web#1.
    client.move("default", {
      key: "acme/web#1",
      toColumn: REVIEW,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: null },
    })
    client.move("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "api#2",
      "web#1",
      "api#1",
    ])
  }
  const inReview = () =>
    withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2, REVIEW)]),
      repo("web", WEB, [issue("web", 1, REVIEW)]),
    ])

  it("shows no move of it beside an issue a newer read shows in another column, nor a move beside it", async () => {
    // Someone moved api#2 to Todo: the server refuses the first move (409 neighbour_moved).
    const { client, order, readFailing, changed } = await inReview()
    await order(["acme/web#1", "acme/api#2", "acme/api#1"])
    await client.readBoard("default")
    reorders(client)
    changed("api", 2).labels = []
    await readFailing(() => client.readBoard("default"))

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([])
    await refusedThenResting(client)
  })

  it("shows both moves while the neighbour stays", async () => {
    const { client, order, readFailing } = await inReview()
    await order(["acme/web#1", "acme/api#2", "acme/api#1"])
    await client.readBoard("default")
    reorders(client)
    await readFailing(() => client.readBoard("default"))

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#2", "api#1"])
    await saved(client)
  })

  const places = async (closesNeighbour: boolean) => {
    // The backlog is api#1, api#3, web#1, api#2: web#1 goes after api#2, and api#1 after web#1.
    const { client, order, readFailing, changed } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#1", "acme/api#3", "acme/web#1", "acme/api#2"])
    await client.readPlan("default")
    client.place("default", {
      key: "acme/web#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: null },
    })
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#3",
      "api#2",
      "web#1",
      "api#1",
    ])
    if (closesNeighbour) {
      const closed = changed("api", 2)
      closed.state = "closed"
      closed.closed_at = "2026-11-05T00:00:00Z"
    }
    await readFailing(() => client.readPlan("default"))
    return client
  }

  it("shows no placement of it beside an issue a newer read shows closed, nor a placement beside it", async () => {
    // The server refuses the first placement (409 neighbour_moved).
    const client = await places(true)

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#3"])
    await refusedThenResting(client)
  })

  it("shows a placement beside it where the server puts it", async () => {
    const client = await places(false)

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#3", "api#2", "api#1"])
    await saved(client)
  })

  // Round 135: the server finds web#1 where the writes before put it, at an end of its column or
  // list, in the list a placement of it names, and in its sprint's count, though no read shows it.
  const tops = async (reversed: boolean) => {
    // web#1 goes to the top of Review, then api#1 to the top, above it, then api#3 between them.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2, REVIEW), issue("api", 3)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#2", "acme/api#1", "acme/api#3", "acme/web#1"])
    await client.readBoard("default")
    client.move("default", toTop("acme/web#1", REVIEW))
    client.move("default", toTop("acme/api#1", REVIEW))
    client.move("default", {
      key: "acme/api#3",
      toColumn: REVIEW,
      target: reversed
        ? { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#1" }
        : { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#1" },
    })
    await readFailing(() => client.readBoard("default"))
    return client
  }

  it("shows a move to the top of its column above it, and a move between the two", async () => {
    const client = await tops(false)

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "api#1",
      "api#3",
      "api#2",
    ])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it("shows no move between the two in the wrong order", async () => {
    // The server refuses the last move (409 neighbour_moved).
    const client = await tops(true)

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1", "api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  })

  const backlogTops = async () => {
    // The backlog is api#2, api#1, api#3, web#1: web#1 goes to its top, then api#1 above it, then
    // api#3 between them.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#2", "acme/api#1", "acme/api#3", "acme/web#1"])
    await client.readPlan("default")
    const top = { _tag: "End", end: "top" } as const
    client.place("default", { key: "acme/web#1", toSprint: null, target: top })
    client.place("default", { key: "acme/api#1", toSprint: null, target: top })
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#1" },
    })
    await readFailing(() => client.readPlan("default"))
    return client
  }

  it("shows a placement at the top of its list above it, and a placement between the two", async () => {
    const client = await backlogTops()

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#3", "api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it("shows no move of it from another column than a drop beside it kept it in, and that drop", async () => {
    // web#1 goes from Todo to Review. Someone moved it to In progress, as a read shows before api#1
    // goes after it there, and before the read of web fails: the server refuses the first move (409)
    // and takes the second.
    const doing = inProgress.name
    const { client, order, readFailing, changed } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2, doing)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#2", "acme/web#1", "acme/api#1"])
    await client.readBoard("default")
    client.move("default", toTop("acme/web#1", REVIEW))
    changed("web", 1).labels = [inProgress]
    await client.readBoard("default")
    client.move("default", {
      key: "acme/api#1",
      toColumn: doing,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    await readFailing(() => client.readBoard("default"))

    expect(column(client.views().boards.get("default"), doing)).toEqual(["api#2", "api#1"])
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it("shows a placement at the bottom of the backlog below it once an estimate gave it a plan, and a placement between the two", async () => {
    // web#1 has no plan: its estimate puts it last in the backlog, api#3 goes to the bottom, below
    // it, and api#4 between them.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3), issue("api", 4)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#1", "acme/api#2"])
    await client.readPlan("default")
    client.estimate("default", "acme/web#1", 3)
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#3" },
    })
    await readFailing(() => client.readPlan("default"))

    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "api#3",
    ])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
  })

  // Round 136: the server finds web#1 at an end of its column or list, as another read shows it or
  // a placement of it before kept it, though the view's own read of web failed.
  const topsBesideListed = async (reversed: boolean) => {
    // The order is web#1, api#3, api#2, api#1: api#1 goes to the top of Todo, above web#1, which the
    // plan lists, then api#4 between them.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [
        issue("api", 1, REVIEW),
        issue("api", 2),
        issue("api", 3, REVIEW),
        issue("api", 4),
      ]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#3", "acme/api#2", "acme/api#1"])
    await client.readBoard("default")
    await client.readPlan("default")
    client.move("default", toTop("acme/api#1", "todo"))
    client.move("default", {
      key: "acme/api#4",
      toColumn: "todo",
      target: reversed
        ? { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#1" }
        : { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#1" },
    })
    await readFailing(() => client.readBoard("default"))
    return client
  }

  it("shows a move to the top of a column above an issue another read shows, and a move between the two", async () => {
    const client = await topsBesideListed(false)

    expect(column(client.views().boards.get("default"))).toEqual(["api#1", "api#4", "api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it("shows no move between it and the move above it in the wrong order", async () => {
    // The server refuses the second move (409 neighbour_moved), and api#4 stays without a plan.
    const client = await topsBesideListed(true)

    expect(column(client.views().boards.get("default"))).toEqual(["api#1", "api#2", "api#4"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  })

  it("shows a placement at the top of the backlog above an issue the board shows, and a placement between the two", async () => {
    // The backlog is web#1, api#3, api#2: api#1 goes to its top, above web#1, which the board lists,
    // then api#4 between them.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2), issue("api", 3), issue("api", 4)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#3", "acme/api#2"])
    await client.readBoard("default")
    await client.readPlan("default")
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#1" },
    })
    await readFailing(() => client.readPlan("default"))

    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#4",
      "api#3",
      "api#2",
    ])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it("keeps the rank of a placement of it into an empty sprint, at the top of its column", async () => {
    // The order is web#1, api#3, api#2, api#1: web#1 goes into the empty sprint S, keeping its rank,
    // and api#1 to the top of Todo, above it. No read shows web#1 then, and no drop kept it.
    const { client, ok, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW), issue("api", 2), issue("api", 3, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#3", "acme/api#2", "acme/api#1"])
    const s = await sprintNamed(ok, "S", "2026-11-09", "2026-11-20")
    await client.readBoard("default")
    await client.readPlan("default")
    client.place("default", {
      key: "acme/web#1",
      toSprint: s,
      target: { _tag: "End", end: "bottom" },
    })
    client.move("default", toTop("acme/api#1", "todo"))
    await readFailing(async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    })

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#3", "api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    await client.readPlan("default")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#3", "api#2"])
  })

  const sprintLists = (plan: ShownPlan | undefined) => {
    if (plan === undefined) return []
    const { active, planned } = planLists(plan)
    return active === null ? planned : [active, ...planned]
  }
  const sprintOf = (plan: ShownPlan | undefined, id: number) =>
    sprintLists(plan)
      .filter((each) => each.sprint.id === id)
      .flatMap((each) => each.items.map((item) => short(item.key)))
  /** How many issues each of the sprints `ids` holds that the plan does not list. */
  const unlistedOf = (plan: ShownPlan | undefined, ids: ReadonlyArray<number>) =>
    ids.map((id) => sprintLists(plan).find((each) => each.sprint.id === id)?.unlisted)
  /** A sprint of the default board, with its id. */
  const sprintNamed = async (
    ok: Awaited<ReturnType<typeof withWebFailing>>["ok"],
    name: string,
    startsOn: string,
    endsOn: string,
  ) => {
    const answer = (await ok("/api/sprints", {
      org: "acme",
      board: "default",
      name,
      startsOn,
      endsOn,
    })) as unknown as { sprint: Sprint }
    return answer.sprint.id
  }
  const into = (
    ok: Awaited<ReturnType<typeof withWebFailing>>["ok"],
    name: string,
    number: number,
    repoId: number,
    toSprint: number,
  ) =>
    ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: name,
      number,
      repoId,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint,
      place: { _tag: "End", end: "bottom" },
    })

  const returns = async (filledMeanwhile: boolean) => {
    // S holds web#1, api#2, and 197 issues of a repository no board reads. web#1 goes to the
    // backlog, api#1 into S, web#1 back into S, and api#2 after it.
    const { client, ok, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    const s = await sprintNamed(ok, "S", "2026-11-09", "2026-11-20")
    await into(ok, "web", 1, WEB, s)
    await into(ok, "api", 2, API, s)
    const ranks = generateNKeysBetween(null, "a0", 198)
    const fill = (from: number, to: number) =>
      env.DB.batch(
        ranks.slice(from, to).map((rank, index) =>
          env.DB.prepare(
            `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
             VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
          ).bind(from + index + 1, rank, s),
        ),
      )
    await fill(0, 197)
    await client.readPlan("default")
    client.place("default", {
      key: "acme/web#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.place("default", {
      key: "acme/api#1",
      toSprint: s,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/web#1",
      toSprint: s,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/api#2",
      toSprint: s,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    // Someone fills S's last place.
    if (filledMeanwhile) await fill(197, 198)
    await readFailing(() => client.readPlan("default"))
    return { client, s }
  }

  it("shows no placement of it back into a sprint the page counts full, nor a placement beside it", async () => {
    // The server refuses the return (400 sprint_full).
    const { client, s } = await returns(true)

    expect(sprintOf(client.views().plans.get("default"), s)).toEqual(["api#2", "api#1"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 400 } })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  })

  it("shows its placement back into a sprint with room, and a placement beside it", async () => {
    const { client, s } = await returns(false)

    expect(sprintOf(client.views().plans.get("default"), s)).toEqual(["api#1", "api#2"])
    for (let step = 0; step < 4; step += 1) {
      expect(await client.step()).toMatchObject(fulfilled)
    }
  })

  const staleList = async (movedMeanwhile: boolean) => {
    // web#1 goes from New into S7, and api#1 after it.
    const { client, ok, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    const s7 = await sprintNamed(ok, "S7", "2026-11-09", "2026-11-20")
    const s8 = await sprintNamed(ok, "S8", "2026-11-23", "2026-12-04")
    await client.readPlan("default")
    client.place("default", {
      key: "acme/web#1",
      toSprint: s7,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/api#1",
      toSprint: s7,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    if (movedMeanwhile) {
      // Someone puts web#1 into S8, which a read shows before the one whose read of web fails.
      await into(ok, "web", 1, WEB, s8)
      await client.readPlan("default")
    }
    await readFailing(() => client.readPlan("default"))
    return { client, s7, s8 }
  }

  it("shows no placement of it from a list a newer plan of it says it left, nor a placement beside it", async () => {
    // The server refuses the first placement (409 plan_changed).
    const { client, s7, s8 } = await staleList(true)
    const plan = client.views().plans.get("default")

    expect(sprintOf(plan, s7)).toEqual([])
    expect(unlistedOf(plan, [s7, s8])).toEqual([0, 1])
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  })

  it("shows its placement from the list it is in, and a placement beside it", async () => {
    const { client, s7, s8 } = await staleList(false)
    const plan = client.views().plans.get("default")

    expect(sprintOf(plan, s7)).toEqual(["api#1"])
    expect(unlistedOf(plan, [s7, s8])).toEqual([1, 0])
    await saved(client)
  })

  // Round 137: the server finds web#1 where a move or an estimate of it before put it, though no
  // read shows it then and no drop kept it.
  it("shows a move to the top of a column above it once a move of it put it there", async () => {
    // The order is web#1, api#2, api#1, all in Review: web#1 goes to the top of the empty Todo,
    // keeping its rank, then api#1 to the top, above it.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW), issue("api", 2, REVIEW)]),
      repo("web", WEB, [issue("web", 1, REVIEW)]),
    ])
    await order(["acme/web#1", "acme/api#2", "acme/api#1"])
    await client.readBoard("default")
    await client.readPlan("default")
    client.move("default", toTop("acme/web#1", "todo"))
    client.move("default", toTop("acme/api#1", "todo"))
    await readFailing(async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    })

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
    // Round 138: no read can take the first move's answer, which the page still knows.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    await client.readPlan("default")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "web#1", "api#2"])
  })

  // Round 138: the server finds web#1 where the newest read or answer that had it had it, though no
  // read shows it now and no write before names it.
  it("shows a move to the top of its column above it while only a later write names it", async () => {
    // The order is web#1, api#2, api#1, with web#1 in Todo: api#1 goes to the top of Todo, above
    // it, and then web#1 gets an estimate.
    const { client, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW), issue("api", 2, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#2", "acme/api#1"])
    await client.readBoard("default")
    await client.readPlan("default")
    client.move("default", toTop("acme/api#1", "todo"))
    client.estimate("default", "acme/web#1", 3)
    await readFailing(async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    })

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
    await saved(client)
    await client.readPlan("default")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "web#1", "api#2"])
  })

  it("finds the top of a sprint without a new issue the server put in the backlog, which the plan does not list", async () => {
    // S holds api#1, api#2, and 198 issues of a repository no board reads, so a new issue of web
    // made in it goes to the backlog, though it shows there first until its answer comes. The plan's
    // read of web failed, and api#2 goes to the top of S, above api#1.
    const { client, ok, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1), issue("api", 2)]),
      repo("web", WEB, []),
    ])
    const s = await sprintNamed(ok, "S", "2026-11-09", "2026-11-20")
    await into(ok, "api", 1, API, s)
    await into(ok, "api", 2, API, s)
    await env.DB.batch(
      generateNKeysBetween(null, "a0", 198).map((rank, index) =>
        env.DB.prepare(
          `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
           VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
        ).bind(index + 1, rank, s),
      ),
    )
    await ok("/api/sprints/start", { org: "acme", sprint: s, version: 1 })
    await client.readBoard("default")
    await readFailing(() => client.readPlan("default"))
    client.create("default", { repo: "web", title: "New", column: "todo" })
    client.place("default", {
      key: "acme/api#2",
      toSprint: s,
      target: { _tag: "End", end: "top" },
    })

    expect(sprintOf(client.views().plans.get("default"), s)).toEqual(["api#2", "api#1"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    await client.readPlan("default")
    expect(sprintOf(client.views().plans.get("default"), s)).toEqual(["api#2", "api#1"])
  })

  it("shows a placement at the bottom of the backlog below it once an estimate gave it its first plan", async () => {
    // The order is api#1, api#3, api#2, all in Review, with only api#2 in the sprint S: web#1 has no
    // plan, so its estimate puts it last, after api#2, and api#1 goes to the bottom of the backlog,
    // below it.
    const { client, ok, order, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW), issue("api", 2, REVIEW), issue("api", 3, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/api#1", "acme/api#3", "acme/api#2"])
    const s = await sprintNamed(ok, "S", "2026-11-09", "2026-11-20")
    await into(ok, "api", 2, API, s)
    await client.readBoard("default")
    await client.readPlan("default")
    client.estimate("default", "acme/web#1", 3)
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    await readFailing(async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    })

    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "api#3",
      "api#2",
      "api#1",
    ])
    await saved(client)
    await client.readBoard("default")
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "api#3",
      "api#2",
      "api#1",
    ])
  })

  // Round 139: what the page last knew of web#1 decides each write's rank, neighbours, and checks,
  // though no read shows it now.
  it("ranks an estimate and a move among the plan of an issue no read shows", async () => {
    // web#1, in Todo, is the only planned issue: api#1's estimate ranks it after web#1, and api#2
    // goes to the top of Todo, above web#1.
    const { client, seed, readFailing } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW), issue("api", 2, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await seed(WEB, 1, "a21211")
    await client.readBoard("default")
    await client.readPlan("default")
    await readFailing(async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    })
    client.estimate("default", "acme/api#1", 3)
    client.move("default", toTop("acme/api#2", "todo"))

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#2", "api#1"])
    await saved(client)
    await client.readPlan("default")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#2", "web#1", "api#1"])
  })

  it("shows no drop beside it once a read showed it in another column, though a newer read failed", async () => {
    // api#1 goes after web#1 in Todo, and someone moves web#1 to Review: the server refuses the
    // drop (409 neighbour_moved).
    const { client, order, readFailing, changed } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#1"])
    await client.readBoard("default")
    client.move("default", {
      key: "acme/api#1",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    changed("web", 1).labels = [review]
    await client.readBoard("default")
    await readFailing(() => client.readBoard("default"))

    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: [],
      [REVIEW]: ["api#1"],
    })
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  })

  it("shows no drop beside it once a read left it out of the column the drop saw it in, though a newer read failed", async () => {
    // A board that hides Review lists web#1 in Todo: api#1 goes after it, and someone moves web#1 to
    // Review, which the server answers as 409 neighbour_moved.
    const { client, order, readFailing, changed, boardOver } = await withWebFailing([
      repo("api", API, [issue("api", 1, inProgress.name)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#1"])
    const narrow = await boardOver("Narrow", ["api", "web"], [REVIEW])
    await client.readBoard(narrow)
    client.move(narrow, {
      key: "acme/api#1",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    changed("web", 1).labels = [review]
    await client.readBoard(narrow)
    await readFailing(() => client.readBoard(narrow))

    const board = client.views().boards.get(narrow)
    expect([column(board, "todo"), column(board, inProgress.name)]).toEqual([[], ["api#1"]])
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  })

  it("finds no planned issue at the top of a column a read left it out of, though a newer read failed", async () => {
    // A board that hides Review lists web#1 in Todo, and someone moves it to Review: api#1 goes to
    // the top of the empty Todo, keeping its rank after api#2.
    const { client, order, readFailing, changed, boardOver } = await withWebFailing([
      repo("api", API, [issue("api", 1, inProgress.name), issue("api", 2, inProgress.name)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#2", "acme/api#1"])
    const narrow = await boardOver("Narrow", ["api", "web"], [REVIEW])
    await client.readBoard(narrow)
    await readFailing(() => client.readPlan("default"))
    changed("web", 1).labels = [review]
    await client.readBoard(narrow)
    await readFailing(() => client.readBoard(narrow))
    client.move(narrow, toTop("acme/api#1", "todo"))

    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#2", "api#1"])
    expect(await client.step()).toMatchObject(fulfilled)
    await client.readPlan("default")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["web#1", "api#2", "api#1"])
  })

  it("shows no move of it once a read showed its repository archived, though a newer read failed, nor a move beside it", async () => {
    const { client, order, readFailing, forgejo } = await withWebFailing([
      repo("api", API, [issue("api", 1)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#1"])
    await client.readBoard("default")
    client.move("default", toTop("acme/web#1", REVIEW))
    client.move("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    forgejo.repo("acme", "web").archived = true
    await client.readBoard("default")
    await readFailing(() => client.readBoard("default"))

    expect(layout(client.views().boards.get("default"))).toEqual({ todo: ["api#1"], [REVIEW]: [] })
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(NeighbourNotSaved),
    })
  })

  // Round 140: a read the cache replaced is still newer than another board's older read of the
  // issue, and so is what it left out.
  it("shows the issue as a read since showed it, and no drop beside it where an older read of another board has it", async () => {
    // The Web board lists web#1 in Todo: api#1 goes after it on the default board, and someone moves
    // web#1 to Review, which the server answers as 409 neighbour_moved.
    const { client, order, readFailing, changed, boardOver } = await withWebFailing([
      repo("api", API, [issue("api", 1, REVIEW)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", "acme/api#1"])
    const web = await boardOver("Web", ["web"])
    await client.readBoard(web)
    await client.readBoard("default")
    client.move("default", {
      key: "acme/api#1",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: null },
    })
    changed("web", 1).labels = [review]
    await client.readBoard("default")
    await readFailing(() => client.readBoard("default"))

    expect(layout(client.views().boards.get(web))).toEqual({ todo: [], [REVIEW]: ["web#1"] })
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: [],
      [REVIEW]: ["api#1"],
    })
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  })

  it("shows the issue nowhere once a read left it out where an older read of another board has it", async () => {
    // A board that hides Review lists web#1 in Todo, as the default board does, and someone moves it
    // to Review.
    const { client, readFailing, changed, boardOver } = await withWebFailing([
      repo("api", API, []),
      repo("web", WEB, [issue("web", 1)]),
    ])
    const narrow = await boardOver("Narrow", ["web"], [REVIEW])
    await client.readBoard("default")
    await client.readBoard(narrow)
    changed("web", 1).labels = [review]
    await client.readBoard(narrow)
    await readFailing(() => client.readBoard(narrow))

    expect(layout(client.views().boards.get("default"))).toEqual({ todo: [], [REVIEW]: [] })
    await client.readBoard("default")
    expect(layout(client.views().boards.get("default"))).toEqual({ todo: [], [REVIEW]: ["web#1"] })
  })

  // Round 141: an issue a read left out stays in its sprint, which the server counts.
  it("counts in its sprint an issue a read left out, though a newer read failed, and shows no placement into it once full", async () => {
    // S holds web#1 and 199 issues of a repository no board reads. A board that hides Review lists
    // web#1 in Todo, and someone moves it to Review: api#2 goes to the bottom of S, which the server
    // refuses (400 sprint_full).
    const { client, ok, readFailing, changed, boardOver } = await withWebFailing([
      repo("api", API, [issue("api", 2)]),
      repo("web", WEB, [issue("web", 1)]),
    ])
    const s = await sprintNamed(ok, "S", "2026-11-09", "2026-11-20")
    await into(ok, "web", 1, WEB, s)
    await env.DB.batch(
      generateNKeysBetween(null, "a0", 199).map((rank, index) =>
        env.DB.prepare(
          `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
           VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
        ).bind(index + 1, rank, s),
      ),
    )
    const narrow = await boardOver("Narrow", ["web"], [REVIEW])
    await client.readPlan("default")
    await client.readBoard(narrow)
    changed("web", 1).labels = [review]
    await client.readBoard(narrow)
    await readFailing(() => client.readBoard(narrow))
    client.place("default", {
      key: "acme/api#2",
      toSprint: s,
      target: { _tag: "End", end: "bottom" },
    })

    expect(sprintOf(client.views().plans.get("default"), s)).toEqual([])
    expect(unlistedOf(client.views().plans.get("default"), [s])).toEqual([200])
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 400 } })
  })

  it("takes a read that found the repository as before as newer than an older read that showed it archived", async () => {
    // The Web board, which hides Review, lists web#1 in Todo; the Review board, which hides Todo,
    // reads web#2 while web is archived. Web is open again when the Web board reads web#1 again as it
    // did, and a new issue of web goes to the top of the default board's Todo.
    const { client, readFailing, boardOver, forgejo } = await withWebFailing([
      repo("api", API, []),
      repo("web", WEB, [issue("web", 1), issue("web", 2, REVIEW)]),
    ])
    const web = await boardOver("Web", ["web"], [REVIEW])
    const inReview = await boardOver("Review", ["web"], ["todo"])
    await client.readBoard("default")
    await client.readBoard(web)
    forgejo.repo("acme", "web").archived = true
    await client.readBoard(inReview)
    forgejo.repo("acme", "web").archived = false
    await client.readBoard(web)
    await readFailing(() => client.readBoard(web))
    const created = client.create("default", { repo: "web", title: "New", column: "todo" })

    expect(column(client.views().boards.get("default"))).toEqual([short(created.key), "web#1"])
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it("takes a repository as open once a read found it so, though a read since left that issue out", async () => {
    // Round 142: the default board lists web#1 and web#2 while web is archived. Web is open again
    // when the Review board, which hides Todo, lists web#2, which someone then moves to Todo, so
    // the Review board's next read lists nothing, and a new issue of web goes to the top of Todo.
    const { client, boardOver, forgejo, changed } = await withWebFailing([
      repo("api", API, []),
      repo("web", WEB, [issue("web", 1), issue("web", 2, REVIEW)]),
    ])
    const inReview = await boardOver("Review", ["web"], ["todo"])
    forgejo.repo("acme", "web").archived = true
    await client.readBoard("default")
    forgejo.repo("acme", "web").archived = false
    await client.readBoard(inReview)
    changed("web", 2).labels = []
    await client.readBoard(inReview)
    const created = client.create("default", { repo: "web", title: "New", column: "todo" })

    expect(column(client.views().boards.get("default"))).toEqual([short(created.key), "web#1"])
    expect(await client.step()).toMatchObject(fulfilled)
  })

  it.each([
    ["open", true, null, fulfilled],
    ["archived", false, "archived", { status: "rejected", reason: { status: 403 } }],
  ] as const)(
    "shows each issue of a repository %s as a newer read of another of its issues found it",
    async (_, before, now, step) => {
      // Round 143: the default board lists web#1 and web#2; then web is archived or opened again,
      // and the Review board, which hides Todo, lists web#2 so, which the server goes by.
      const { client, boardOver, forgejo } = await withWebFailing([
        repo("api", API, []),
        repo("web", WEB, [issue("web", 1), issue("web", 2, REVIEW)]),
      ])
      const inReview = await boardOver("Review", ["web"], ["todo"])
      forgejo.repo("acme", "web").archived = before
      await client.readBoard("default")
      forgejo.repo("acme", "web").archived = !before
      await client.readBoard(inReview)

      const card = (key: string) =>
        client
          .views()
          .boards.get("default")
          ?.cards.find((each) => each.key === key)
      expect(card("acme/web#1")?.readOnlyReason).toBe(now)
      expect(card("acme/web#2")?.readOnlyReason).toBe(now)
      client.move("default", toTop("acme/web#1", REVIEW))
      expect(await client.step()).toMatchObject(step)
    },
  )
})

describe("a placement into a sprint once a saved placement took out an issue the sprint's plan counts without naming it", () => {
  it("shows it, and the server takes it", async () => {
    // Round 130: Sprint S holds api#2, web#1, and 198 issues of a repository no board reads. The
    // default plan's read of web failed, so it counts web#1 without naming it. web#1 goes to the
    // backlog from the web board's plan, then api#1 into S, which then holds 200 issues. Once the
    // first was saved, the page counted web#1 in S again and showed api#1 nowhere, though the
    // server takes it.
    let failing = false
    const { client, ok, boardOver } = await session(
      [repo("api", API, [issue("api", 1), issue("api", 2)]), repo("web", WEB, [issue("web", 1)])],
      (method, path) =>
        failing && method === "GET" && path === "/api/v1/repos/acme/web/issues"
          ? new Response("down", { status: 500 })
          : undefined,
    )
    const { sprint } = (await ok("/api/sprints", {
      org: "acme",
      board: "default",
      name: "S",
      startsOn: "2026-11-09",
      endsOn: "2026-11-20",
    })) as unknown as { sprint: Sprint }
    const into = (name: string, number: number, repoId: number) =>
      ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: name,
        number,
        repoId,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint.id,
        place: { _tag: "End", end: "bottom" },
      })
    await into("web", 1, WEB)
    await into("api", 2, API)
    await env.DB.batch(
      generateNKeysBetween(null, "a0", 198).map((rank, index) =>
        env.DB.prepare(
          `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
           VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
        ).bind(index + 1, rank, sprint.id),
      ),
    )
    const web = await boardOver("Web", ["web"])
    failing = true
    await client.readPlan("default")
    failing = false
    await client.readPlan(web)
    const inS = () =>
      (client.views().plans.get("default")?.items ?? [])
        .filter((item) => item.plan?.sprint === sprint.id)
        .map((item) => short(item.key))
        .sort()

    client.place(web, { key: "acme/web#1", toSprint: null, target: { _tag: "End", end: "top" } })
    client.place("default", {
      key: "acme/api#1",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(inS()).toEqual(["api#1", "api#2"])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    expect(inS()).toEqual(["api#1", "api#2"])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
  })
})
