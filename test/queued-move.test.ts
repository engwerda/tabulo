import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import { dropColumn } from "../src/client/board/board-settings.ts"
import { holdForDrag, storeSavedBoard } from "../src/client/board/board-sync.ts"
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
  type ShownCard,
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
  type PlaceWrite,
  SprintRolloverLeft,
  SprintVersionPassed,
  sendingFrom,
  undoMove,
} from "../src/client/board/writes.ts"
import { forgejoUrl } from "../src/client/issue/preview.ts"
import {
  historyQueryKey,
  planLists,
  planQueryKey,
  type ShownPlan,
  sprintIssues,
  sprintLists,
} from "../src/client/plan/plan-view.ts"
import type {
  Board,
  BoardCard,
  EpicResult,
  InList,
  MoveCardRequest,
  MoveCardResult,
  MovePlace,
  Plan,
  SavedBoard,
  Sprint,
} from "../src/shared/api.ts"
import { MAX_OPEN_SPRINTS, MAX_SPRINT_HISTORY, MAX_SPRINT_ISSUES } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import {
  createFakeForgejo,
  type FakeForgejoFixtures,
  type FakeIssue,
  type FakeLabel,
  type FakeRepo,
} from "./fake-forgejo.ts"
import {
  acme,
  backlog as backlogLabel,
  boardIssue,
  boardRepo,
  bug,
  inProgress,
  label,
  repoLabel,
  review,
} from "./fixtures.ts"
import {
  defaultBoardRepos,
  historyRaceD1,
  postJson,
  refusingD1,
  signIn,
  tabulo,
} from "./harness.ts"
import { deferred, type OrgClient, orgClient, type TurnHooks } from "./org-client.ts"
import { FIELDS } from "./plan-client.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM sprints"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

const API = 11
const MOBILE = 12
const WEB = 13
const DOCS = 14
const NEXT = 15
const SERVICE = 16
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
 * answers Forgejo's requests in place of the fake when it returns a response, `hooks` run around
 * each write's turn in the member's client, `vars` configure the worker, and `now` is the time on
 * the worker's clock and Forgejo's, by default the fake clock's start.
 */
const session = async (
  repos: Array<FakeRepo>,
  intercept: FakeForgejoFixtures["intercept"] = () => undefined,
  hooks: TurnHooks = {},
  vars: Partial<Env> = {},
  now = "2026-11-07T09:00:00Z",
) => {
  const forgejo = createFakeForgejo({ orgs: [acme(repos)], intercept, now })
  const d1 = refusingD1(vars.DB ?? env.DB)
  const clock = createFakeClock()
  clock.advance(Date.parse(now) - Date.parse("2026-11-07T09:00:00Z"))
  const call = tabulo(forgejo.fetch, { clock: clock.clock, vars: { ...vars, DB: d1.db } })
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
    clock,
    call,
    cookie,
    ok,
    boardOver,
    order,
    seed,
    idOf,
    /** Makes the server store no plan for the next write, as when the plan changed meanwhile. */
    refusePlacement: d1.arm,
    client: orgClient(call, cookie, "acme", hooks),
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

const TOP_END = { _tag: "End", end: "top" } as const
const BOTTOM_END = { _tag: "End", end: "bottom" } as const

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

  it.each(["before", "after"] as const)(
    "sends a later move of a dropped card made %s the page knew the drop is not sent only when the board showed the card where the drop put it",
    async (made) => {
      const { client } = await setUp()
      const layoutOf = (board: ShownBoard | undefined) => ({
        todo: column(board),
        [REVIEW]: column(board, REVIEW),
        done: column(board, "done"),
      })
      const shown = () => layoutOf(client.views().boards.get("default"))
      // Offline, api#4 goes to the top of Review, and api#3 directly below it, which rests on it.
      const first = client.move("default", toTop("acme/api#4", REVIEW))
      client.drop("default", {
        key: "acme/api#3",
        toColumn: REVIEW,
        afterKey: "acme/api#4",
        beforeKey: null,
      })
      // The move of api#4 is refused before or after the member moves api#3 to Done, from where
      // the board shows it then: Review while the drop shows, or Todo once it is sure not to go.
      if (made === "after") expect(await client.refuse()).toMatchObject({ status: "rejected" })
      client.move("default", toTop("acme/api#3", "done"))
      if (made === "before") expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: first, outcome: "failed" },
      })

      const ended = await client.step()
      if (made === "before") {
        // The board showed api#3 in Review, where the drop that was not sent put it.
        expect(ended).toMatchObject({ status: "rejected", reason: expect.any(MoveSkipped) })
        expect(shown()).toEqual({
          todo: ["api#1", "api#2", "api#3", "api#4"],
          [REVIEW]: [],
          done: [],
        })
      } else {
        expect(ended).toMatchObject(fulfilled)
        expect(shown()).toEqual({
          todo: ["api#1", "api#2", "api#4"],
          [REVIEW]: [],
          done: ["api#3"],
        })
      }
      expect(layoutOf(await client.fetchBoard("default"))).toEqual(shown())
    },
  )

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

  /**
   * api#1 and api#2 planned in this order, and the New web#1, with `renamedAs`, which renames a
   * repository of the default board and has the board read it by its new name, and the page read
   * the board and its plan again, so the page knows which name the repository has.
   */
  const renamedMeanwhile = async (issues: ReadonlyArray<number>) => {
    const all = await session([
      repo(
        "api",
        API,
        issues.map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await all.order(["acme/api#1", "acme/api#2"])
    await all.client.readBoard("default")
    await all.client.readPlan("default")
    const renamedAs = async (from: string, to: string) => {
      const { board } = await all.client.fetchBoard("default")
      all.forgejo.renameRepo("acme", from, to)
      await all.ok("/api/boards/update", {
        org: "acme",
        board: "default",
        version: board.version,
        name: board.name,
        repos: ["api", to],
        columns: [],
        hidden: [],
        dropUnreadable: false,
      })
      await all.client.readBoard("default")
      await all.client.readPlan("default")
    }
    return { ...all, renamedAs }
  }

  /**
   * Offline, on the Plan page, the New web#1 gets an estimate. Someone renames web to legacy, and
   * the page lists legacy#1, still New, since the server refuses an estimate by the name its
   * repository no longer has; the member estimates it again. Someone renames it web again, and the
   * page lists web#1, which the first estimate plans after every other, while the server refuses
   * the second by its name; the member drops api#3 directly above it in the backlog.
   */
  const estimatedUnderBothNames = async () => {
    const { client, renamedAs } = await renamedMeanwhile([1, 2, 3])
    const first = client.estimate("default", "acme/web#1", 3)
    expect(first).toMatchObject({ fromNew: true })
    await renamedAs("web", "legacy")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
    expect(client.estimate("default", "acme/legacy#1", 5)).toMatchObject({ fromNew: true })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2", "legacy#1"])
    await renamedAs("legacy", "web")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2", "web#1"])
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/web#1" },
    })
    const seen = ["api#1", "api#2", "api#3", "web#1"]
    expect(backlogOf(client.views().plans.get("default"))).toEqual(seen)
    return { client, first, seen }
  }

  it("goes beside an issue an estimate under its repository's old name gave its plan, once a later estimate of it under the new name failed", async () => {
    const { client, seen } = await estimatedUnderBothNames()
    // The first estimate gives the issue its plan, after every other; the server refuses the second
    // by the name web no longer has.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "off_board" },
    })

    // The second would only have changed the points of a planned issue, so the drop rests on the
    // first.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.map(({ path }) => path)).toEqual([
      "/api/plan/points",
      "/api/plan/points",
      "/api/plan/place",
    ])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("is not sent beside an issue an estimate under its repository's old name was to give its plan, once that estimate failed", async () => {
    const { client, first } = await estimatedUnderBothNames()

    // The drop rests on the first estimate, which put the issue where the page showed it, whatever
    // name the page showed it under before; the second fails too, so the issue stays New.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: undefined },
    })
    expect(client.sent).toEqual([])
  })

  it("ranks an estimate of a New issue made between two estimates of an issue renamed meanwhile after the first", async () => {
    const { client, renamedAs } = await renamedMeanwhile([1, 2, 3, 4])
    // Offline, on the Plan page, the New web#1 gets an estimate. Someone renames web to legacy, and
    // the page reads again; the member estimates the New api#4, then legacy#1 again.
    client.estimate("default", "acme/web#1", 3)
    await renamedAs("web", "legacy")
    client.estimate("default", "acme/api#4", 2)
    client.estimate("default", "acme/legacy#1", 5)
    // The server refuses the first by the name its repository no longer has, so api#4 gets its
    // plan after every other, and legacy#1 its first after that one.
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "legacy#1",
    ])
    // Someone renames it web again, and the page reads again: the first estimate gives the issue
    // its plan after every other, api#4 gets its own after that one, and the server refuses the
    // last by its name. The member drops api#3 between the two.
    await renamedAs("legacy", "web")
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#1",
      "api#2",
      "web#1",
      "api#4",
    ])
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#1", beforeKey: "acme/api#4" },
    })

    expect(await client.settle()).toMatchObject([
      fulfilled,
      fulfilled,
      { status: "rejected", reason: { status: 409, code: "off_board" } },
      fulfilled,
    ])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual([
      "api#1",
      "api#2",
      "web#1",
      "api#3",
      "api#4",
    ])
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

describe("a write dropped beside an issue that a write on its way put at an end of a list", () => {
  const backlog = (...numbers: ReadonlyArray<number>) => numbers.map((n) => `api#${n}`)

  it("is not sent once the move that put a planned card at that end failed", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6, 7].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, api#5 goes to the empty Review, which keeps its rank, and api#2 to the
    // bottom of Review, directly below it; then, on the Plan page, the New api#7 goes between api#2
    // and api#6.
    const first = client.move("default", toTop("acme/api#5", REVIEW))
    const toEnd = client.move("default", {
      key: "acme/api#2",
      toColumn: REVIEW,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#6" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(1, 3, 4, 5, 2, 7, 6))

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // Review is empty on the server, so api#2 keeps its rank, and api#7 would land above api#3.
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#2, whose place at the end of its column depended on the move of api#5, which could not be confirmed.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move"])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(1, 2, 3, 4, 5, 6))
  })

  it("is not sent once the move that took a planned card from that end failed", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 6, 7].map((n) => issue("api", n)).concat(issue("api", 5, REVIEW)),
      ),
    ])
    await order(backlog(5, 1, 2, 3, 4, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, the planned api#5 leaves Review for the top of Todo; then api#2 goes to
    // the Review the board shows empty, which keeps its rank; then, on the Plan page, the New api#7
    // goes between api#2 and api#3.
    const first = client.move("default", toTop("acme/api#5", "todo"))
    const toEnd = client.move("default", toTop("acme/api#2", REVIEW))
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(5, 1, 2, 7, 3, 4, 6))

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#5 is still in Review on the server, so the move ranks api#2 directly above it, and api#7
    // would land above api#5 and api#1.
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#2, whose place at the end of its column depended on the move of api#5, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move"])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(2, 5, 1, 3, 4, 6))
  })

  it("is not sent beside a new issue once the move that took the top card from its column failed", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 5, 7]
          .map((n) => issue("api", n))
          .concat([4, 6].map((n) => issue("api", n, REVIEW))),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, api#4 leaves the top of Review for the bottom of Todo; then a new issue
    // goes to the top of Review, directly above api#6; then, on the Plan page, the New api#7 goes
    // between them.
    const first = client.move("default", {
      key: "acme/api#4",
      toColumn: "todo",
      target: { _tag: "End", end: "bottom" },
    })
    const created = client.create("default", { repo: "api", title: "Fresh", column: REVIEW })
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: created.key, beforeKey: "acme/api#6" },
    })
    const shown = backlogOf(client.views().plans.get("default"))
    expect(shown.filter((key) => key.startsWith("api#"))).toEqual(backlog(1, 2, 3, 5, 4, 7, 6))
    expect(shown.indexOf("api#7") - 1).toBe(shown.indexOf(created.key.replace("acme/", "")))

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#4 is still at the top of Review on the server, so the new issue goes directly above it,
    // and api#7 would land above api#4 and api#5.
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: created },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to the new issue “Fresh”, whose place at the end of its column depended on the move of api#4, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/issues"])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(1, 2, 3, 8, 4, 5, 6))
  })

  /** A planned sprint of the default board, added by the member before the page read it. */
  const addSprint = async (
    ok: (path: string, body: unknown) => Promise<unknown>,
    fields: typeof FIELDS = FIELDS,
    board = "default",
  ) => ((await ok("/api/sprints", { org: "acme", board, ...fields })) as { sprint: Sprint }).sprint

  /** The issues the plan lists in its open sprint `id`, in order. */
  const sprintItems = (plan: ShownPlan | undefined, id: number) =>
    plan === undefined
      ? []
      : (sprintLists(planLists(plan))
          .find((each) => each.sprint.id === id)
          ?.items.map((item) => short(item.key)) ?? [])

  it("is sent beside an issue at the top of the backlog once a reorder within Done made before that end failed", async () => {
    const { client, seed } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)).concat([5, 6].map((n) => issue("api", n, "done"))),
      ),
    ])
    for (const n of [1, 2, 3, 4, 5, 6]) await seed(API, n, `a${n}`)
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, the closed api#6, planned in no sprint, goes to the top of Done; then,
    // on the Plan page, api#3 goes to the top of the backlog, and api#4 directly below it.
    client.move("default", toTop("acme/api#6", "done"))
    client.place("default", { key: "acme/api#3", toSprint: null, target: TOP_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#1" },
    })
    const seen = ["api#3", "api#4", "api#1", "api#2"]
    expect(backlogOf(client.views().plans.get("default"))).toEqual(seen)

    // The backlog holds only open issues, so the server finds its top among them, wherever the
    // reorder left api#6.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("is sent beside an issue at the bottom of a sprint once a reorder within Done failed of an issue the sprint closed before its plan's window", async () => {
    const { client, ok, order, forgejo, clock } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(3, 4, 5).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    for (const number of [1, 2, 6]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint.id,
        place: BOTTOM_END,
      })
    }
    // Someone closed api#6, the sprint's last, ten days ago; the board shows it in Done. Ten days
    // later, the plan's window starts after it, so the plan lists the sprint without it.
    const closed = forgejo.issue("acme", "api", 6)
    if (closed === undefined) throw new Error("acme/api#6 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-10-28T09:00:00Z",
      updated_at: "2026-10-28T09:00:00Z",
    })
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#6"])
    // Offline, on the board, api#6 goes to the top of Done. Ten days later, the plan's window starts
    // after api#6 closed, so the plan lists the sprint without it, and Done no longer shows it.
    client.move("default", toTop("acme/api#6", "done"))
    clock.advance(10 * 24 * 60 * 60 * 1000)
    const sprintOf = (plan: ShownPlan | undefined) =>
      plan === undefined
        ? []
        : (planLists(plan)
            .planned.find((each) => each.sprint.id === sprint.id)
            ?.items.map((item) => short(item.key)) ?? [])
    expect(sprintOf(await client.readPlan("default"))).toEqual(["api#1", "api#2"])
    expect(column(client.views().boards.get("default"), "done")).toEqual([])
    // Then, on the Plan page, api#5 goes to the bottom of the sprint, and api#4 directly above it.
    client.place("default", { key: "acme/api#5", toSprint: sprint.id, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: sprint.id,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#5" },
    })
    const seen = ["api#1", "api#2", "api#4", "api#5"]
    expect(sprintOf(client.views().plans.get("default"))).toEqual(seen)

    // The server finds the sprint's bottom among its open issues and those closed within the plan's
    // window, wherever the reorder left api#6.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  /**
   * The default board, whose active sprint began on 28 September and holds api#1, closed on
   * 1 October, before the Done window, so only its Done shows api#1, last; and another board of
   * api without a sprint. Both show api#2 to api#4, closed within the window, in that order.
   */
  const sprintKeepsClosed = async () => {
    const { client, ok, seed, forgejo, boardOver } = await session([
      repo("api", API, [issue("api", 1), ...[2, 3, 4].map((n) => issue("api", n, "done"))]),
    ])
    const sprint = await addSprint(ok, { ...FIELDS, startsOn: "2026-09-28" })
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint.id,
      place: BOTTOM_END,
    })
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    for (const [number, rank] of [
      [2, "a1"],
      [3, "a2"],
      [4, "a3"],
      [1, "a4"],
    ] as const) {
      await seed(API, number, rank)
    }
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-10-01T09:00:00Z",
      updated_at: "2026-10-01T09:00:00Z",
    })
    const other = await boardOver("Other", ["api"])
    expect(column(await client.readBoard("default"), "done")).toEqual([
      "api#2",
      "api#3",
      "api#4",
      "api#1",
    ])
    expect(column(await client.readBoard(other), "done")).toEqual(["api#2", "api#3", "api#4"])
    return { client, other }
  }

  it("is sent beside an issue at the end of Done once a reorder failed of an issue only another board's sprint shows in Done", async () => {
    const { client, other } = await sprintKeepsClosed()
    // Offline, on the default board, api#1 goes to the top of Done; then, on the other board, api#3
    // goes to the bottom of Done, and api#2 between api#4 and it.
    client.move("default", toTop("acme/api#1", "done"))
    client.move(other, { key: "acme/api#3", toColumn: "done", target: BOTTOM_END })
    client.drop(other, {
      key: "acme/api#2",
      toColumn: "done",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#3",
    })
    const seen = ["api#4", "api#2", "api#3"]
    expect(column(client.views().boards.get(other), "done")).toEqual(seen)

    // The other board's Done shows api#1 neither before the reorder nor after it, so the server
    // finds its bottom at api#4 wherever the reorder left api#1.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move", "/api/board/move"])
    expect(column(await client.fetchBoard(other), "done")).toEqual(seen)
  })

  it("is not sent beside an issue at the end of Done once a reorder failed of an issue the board's sprint shows there", async () => {
    const { client } = await sprintKeepsClosed()
    // Offline, on the default board, api#1 goes to the top of Done, then api#3 to the bottom, and
    // api#2 between api#4 and it.
    const reorder = client.move("default", toTop("acme/api#1", "done"))
    const toEnd = client.move("default", {
      key: "acme/api#3",
      toColumn: "done",
      target: BOTTOM_END,
    })
    client.drop("default", {
      key: "acme/api#2",
      toColumn: "done",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#3",
    })
    expect(column(client.views().boards.get("default"), "done")).toEqual([
      "api#1",
      "api#4",
      "api#2",
      "api#3",
    ])

    // api#1 is still last in Done on the server, so api#3 goes below it.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: reorder, outcome: "failed", end: toEnd },
    })
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move"])
    expect(column(await client.fetchBoard("default"), "done")).toEqual([
      "api#2",
      "api#4",
      "api#1",
      "api#3",
    ])
  })

  /**
   * The default board's read from two days ago, which still shows api#1, closed on 25 October, in
   * Done, and the newer reads of another board of api, whose Done window and plan's window start
   * after it. The other board's planned sprint, from 28 September, holds api#1 and the open api#7.
   * api#2 to api#4, closed within both windows, show in both boards' Done; the open api#5, api#6,
   * and api#8 are in the backlog. `intercept` and `hooks` go to the session.
   */
  const readBeforeWindow = async (
    intercept?: FakeForgejoFixtures["intercept"],
    hooks?: TurnHooks,
  ) => {
    const { client, ok, seed, forgejo, boardOver, clock, call, cookie } = await session(
      [
        repo(
          "api",
          API,
          [1, 5, 6, 7, 8]
            .map((n) => issue("api", n))
            .concat([2, 3, 4].map((n) => issue("api", n, "done"))),
        ),
      ],
      intercept,
      hooks,
    )
    const other = await boardOver("Other", ["api"])
    const sprint = await addSprint(ok, { ...FIELDS, startsOn: "2026-09-28" }, other)
    for (const number of [1, 7]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: other,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint.id,
        place: BOTTOM_END,
      })
    }
    for (const [number, rank] of [
      [2, "a1"],
      [3, "a2"],
      [7, "a25"],
      [4, "a3"],
      [1, "a4"],
      [5, "a5"],
      [6, "a6"],
      [8, "a8"],
    ] as const) {
      await seed(API, number, rank)
    }
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-10-25T09:00:00Z",
      updated_at: "2026-10-25T09:00:00Z",
    })
    expect(column(await client.readBoard("default"), "done")).toEqual([
      "api#2",
      "api#3",
      "api#4",
      "api#1",
    ])
    clock.advance(2 * 24 * 60 * 60 * 1000)
    expect(column(await client.readBoard(other), "done")).toEqual(["api#2", "api#3", "api#4"])
    expect(sprintItems(await client.readPlan(other), sprint.id)).toEqual(["api#7"])
    /** Sends `body` to `path` as someone, and answers the worker's response, whatever its status. */
    const post = (path: string, body: unknown) => postJson(call, cookie, path, body)
    return { client, ok, post, other, sprint: sprint.id, version: sprint.version }
  }

  /**
   * On the other board, api#3 goes to the bottom of Done, and api#2 between api#4 and it; or, on
   * its plan, api#5 goes to the bottom of the sprint, and api#6 between api#7 and it. Answers the
   * write to the end, the list as the page then shows it, and a read of it as the server has it.
   */
  const dropAtBottom = (
    list: "Done" | "the sprint",
    { client, other, sprint }: Awaited<ReturnType<typeof readBeforeWindow>>,
  ) => {
    if (list === "Done") {
      const toEnd = client.move(other, { key: "acme/api#3", toColumn: "done", target: BOTTOM_END })
      client.drop(other, {
        key: "acme/api#2",
        toColumn: "done",
        afterKey: "acme/api#4",
        beforeKey: "acme/api#3",
      })
      return {
        toEnd,
        shown: column(client.views().boards.get(other), "done"),
        saved: async () => column(await client.fetchBoard(other), "done"),
      }
    }
    const toEnd = client.place(other, { key: "acme/api#5", toSprint: sprint, target: BOTTOM_END })
    client.place(other, {
      key: "acme/api#6",
      toSprint: sprint,
      target: { _tag: "Between", afterKey: "acme/api#7", beforeKey: "acme/api#5" },
    })
    return {
      toEnd,
      shown: sprintItems(client.views().plans.get(other), sprint),
      saved: async () => sprintItems(await client.fetchPlan(other), sprint),
    }
  }

  // Once the sprint started, the server's window of Done and of the plan's sprints reaches back to
  // its first day, so it finds the bottom at api#1, which the failed reorder left last. While the
  // page does not show it started, Done and the sprint leave api#1 out (`SHOWN`); once it does, they
  // list it where the reorder puts it (`STARTED`).
  const SHOWN = { Done: ["api#4", "api#2", "api#3"], "the sprint": ["api#7", "api#6", "api#5"] }
  const STARTED = {
    Done: ["api#1", "api#4", "api#2", "api#3"],
    "the sprint": ["api#1", "api#7", "api#6", "api#5"],
  }
  const SAVED = {
    Done: ["api#2", "api#4", "api#1", "api#3"],
    "the sprint": ["api#7", "api#1", "api#5"],
  }

  it.each(["Done", "the sprint"] as const)(
    "is not sent beside an issue at the bottom of %s once a reorder failed of an issue that a start on its way puts there",
    async (list) => {
      const read = await readBeforeWindow()
      const { client, other, sprint } = read
      // Offline, on the default board as read two days ago, api#1 goes to the top of Done; then the
      // other board's sprint starts, and the writes on the other board follow.
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      client.changeSprint(other, sprint, "SprintStart")
      const { toEnd, shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(STARTED[list])

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await saved()).toEqual(SAVED[list])
    },
  )

  it.each(["Done", "the sprint"] as const)(
    "is sent beside an issue at the bottom of %s once a reorder failed, and lands where the server puts it, when History lists the sprint moved past the issue's close since a start on its way named it, which is not sent, as the server would refuse it",
    async (list) => {
      const read = await readBeforeWindow()
      const { client, ok, other, sprint, version } = read
      // Offline, on the default board as read two days ago, api#1 goes to the top of Done; then the
      // other board's sprint starts, at the version its plan lists. Someone moves the sprint's first
      // day past api#1's close, and the other board's History lists it so; then the writes on the
      // other board follow.
      client.move("default", toTop("acme/api#1", "done"))
      client.changeSprint(other, sprint, "SprintStart")
      await ok("/api/sprints/update", {
        org: "acme",
        sprint,
        version,
        name: FIELDS.name,
        startsOn: "2026-11-02",
        endsOn: FIELDS.endsOn,
      })
      expect((await client.readHistory(other)).sprints).toMatchObject([
        { id: sprint, version: version + 1, startsOn: "2026-11-02" },
      ])
      const { shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(SHOWN[list])

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: expect.any(SprintVersionPassed),
      })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(client.sent.map(({ path }) => path)).toEqual([
        list === "Done" ? "/api/board/move" : "/api/plan/place",
        list === "Done" ? "/api/board/move" : "/api/plan/place",
      ])
      expect(await saved()).toEqual(SHOWN[list])
    },
  )

  /** The list `list` of the other board as the page shows it now, Done or the sprint. */
  const shownNow = (
    list: "Done" | "the sprint",
    { client, other, sprint }: Awaited<ReturnType<typeof readBeforeWindow>>,
  ) =>
    list === "Done"
      ? column(client.views().boards.get(other), "done")
      : sprintItems(client.views().plans.get(other), sprint)

  /** Renames the sprint as someone, at the version History lists, from `startsOn`, as History lists. */
  const renamedBy = async (
    { client, ok, other, sprint }: Awaited<ReturnType<typeof readBeforeWindow>>,
    startsOn: string,
  ) => {
    const now = (await client.readHistory(other)).sprints.find((each) => each.id === sprint)
    if (now === undefined) throw new Error("History lists no sprint")
    await ok("/api/sprints/update", {
      org: "acme",
      sprint,
      version: now.version,
      name: "Renamed",
      startsOn,
      endsOn: FIELDS.endsOn,
    })
    expect((await client.readHistory(other)).sprints).toMatchObject([
      { id: sprint, version: now.version + 1 },
    ])
  }

  /** Moves the planned sprint's first day to 30 October, after api#1's close, as someone. */
  const movedPast = async ({
    client,
    ok,
    other,
    sprint,
    version,
  }: Awaited<ReturnType<typeof readBeforeWindow>>) => {
    await ok("/api/sprints/update", {
      org: "acme",
      sprint,
      version,
      name: FIELDS.name,
      startsOn: "2026-10-30",
      endsOn: FIELDS.endsOn,
    })
    await client.readBoard(other)
    await client.readPlan(other)
  }

  type Turn = "step" | "refuse" | "failAtGateway"
  const NOT_SENT = { status: "rejected", reason: expect.any(SprintVersionPassed) }
  const REJECTED = { status: "rejected" }
  /**
   * How the changes on their way end: what someone does and the page reads once the drops are
   * made, before any turn (`learn`); how each change's turn ends, and what it answers (`turns`);
   * and whether the changes then gave no window and changed no list (`unsaved`).
   */
  type ChangeEnding = {
    readonly learn?: (read: Awaited<ReturnType<typeof readBeforeWindow>>) => Promise<void>
    readonly turns: ReadonlyArray<readonly [Turn, object]>
    readonly unsaved: boolean
  }
  /**
   * Changes of the other board the member makes after the reorder of api#1 and before the drops at
   * the bottom of its lists, which may decide those ends: what is done first (`ready`), the
   * changes (`make`), whether they widen the windows back to api#1's close (`widens`), and how they
   * may end (`endings`). A start of the planned sprint, from 28 September, widens them; its version
   * passes once someone moves the sprint's first day past that close, which History lists. A
   * change of the sprint someone started from 30 October back to 28 September widens them too;
   * its version passes once someone renames the sprint, which History lists. A change of the
   * planned sprint from 30 October back to 28 September and then its start widen them only
   * together. A save of the board's settings that names the same repositories puts no issue in a
   * list and takes none out, however it ends.
   */
  type ChangeCase = {
    readonly ready?: (read: Awaited<ReturnType<typeof readBeforeWindow>>) => Promise<void>
    readonly make: (read: Awaited<ReturnType<typeof readBeforeWindow>>) => void
    readonly widens: boolean
    readonly endings: Record<string, ChangeEnding>
  }
  const sprintEndings = (startsOn: string): Record<string, ChangeEnding> => ({
    "not sent, its version passed": {
      learn: (read) => renamedBy(read, startsOn),
      turns: [["step", NOT_SENT]],
      unsaved: true,
    },
    "refused below 500": { turns: [["refuse", REJECTED]], unsaved: true },
    saved: { turns: [["step", fulfilled]], unsaved: false },
  })
  const CHANGES: Record<string, ChangeCase> = {
    "a start": {
      make: ({ client, other, sprint }) => client.changeSprint(other, sprint, "SprintStart"),
      widens: true,
      endings: sprintEndings("2026-11-02"),
    },
    "a change of its days": {
      ready: async (read) => {
        await movedPast(read)
        await read.ok("/api/sprints/start", {
          org: "acme",
          sprint: read.sprint,
          version: read.version + 1,
        })
        await read.client.readBoard(read.other)
        await read.client.readPlan(read.other)
      },
      make: ({ client, other, sprint }) =>
        client.changeSprint(other, sprint, { ...FIELDS, startsOn: "2026-09-28" }),
      widens: true,
      endings: sprintEndings("2026-10-30"),
    },
    "a change of its days and then its start": {
      ready: movedPast,
      make: ({ client, other, sprint }) => {
        client.changeSprint(other, sprint, { ...FIELDS, startsOn: "2026-09-28" })
        client.changeSprint(other, sprint, "SprintStart")
      },
      widens: true,
      endings: {
        "the start refused below 500": {
          turns: [
            ["step", fulfilled],
            ["refuse", REJECTED],
          ],
          unsaved: true,
        },
        saved: {
          turns: [
            ["step", fulfilled],
            ["step", fulfilled],
          ],
          unsaved: false,
        },
      },
    },
    "a settings save of the same repositories": {
      make: ({ client, other }) => client.saveSettings(other, {}),
      widens: false,
      endings: {
        "refused below 500": { turns: [["refuse", REJECTED]], unsaved: true },
        saved: { turns: [["step", fulfilled]], unsaved: true },
        "lost, which may have been saved": {
          turns: [["failAtGateway", REJECTED]],
          unsaved: true,
        },
      },
    },
  }

  describe.each(Object.keys(CHANGES))(
    "a drop beside an issue at the bottom of a list once a reorder failed made before %s of the other board on its way, made before that end",
    (kind) => {
      const change = CHANGES[kind] as ChangeCase
      const cases = Object.keys(change.endings).flatMap((ended) =>
        (["Done", "the sprint"] as const).map((list) => [list, ended] as const),
      )
      it.each(cases)(
        "at the bottom of %s shows where the server puts it, and is sent, only once the changes changed nothing: %s",
        async (list, ended) => {
          const { learn, turns, unsaved } = change.endings[ended] as ChangeEnding
          const read = await readBeforeWindow()
          const { client } = read
          await change.ready?.(read)
          const reorder = client.move("default", toTop("acme/api#1", "done"))
          change.make(read)
          const { toEnd, shown, saved } = dropAtBottom(list, read)
          expect(shown).toEqual(change.widens ? STARTED[list] : SHOWN[list])
          await learn?.(read)

          // Once the reorder failed, the drop shows only while the page knows the changes will
          // put api#1 at that end in no way, since they may otherwise have put it below api#4,
          // where the server then has the list, once the drop beside that end is refused.
          expect(await client.refuse()).toMatchObject(REJECTED)
          expect(shownNow(list, read)).toEqual(
            change.widens && learn === undefined ? SAVED[list] : SHOWN[list],
          )
          for (const [turn, answer] of turns) expect(await client[turn]()).toMatchObject(answer)
          const where = unsaved ? SHOWN[list] : SAVED[list]
          expect(shownNow(list, read)).toEqual(where)
          expect(await client.step()).toMatchObject(fulfilled)
          expect(await client.step()).toMatchObject(
            unsaved
              ? fulfilled
              : {
                  status: "rejected",
                  reason: { neighbour: reorder, outcome: "failed", end: toEnd },
                },
          )
          expect(await saved()).toEqual(where)
        },
      )
    },
  )

  it.each([
    ["Done", "refused below 500"],
    ["Done", "saved"],
    ["the sprint", "refused below 500"],
    ["the sprint", "saved"],
  ] as const)(
    "is sent beside an issue at the bottom of %s once a reorder was %s, and lands where the server puts it, when a start on its way names the version a change of the sprint's days back to the issue's close named, whose answer was lost",
    async (list, reorder) => {
      const read = await readBeforeWindow()
      const { client, other, sprint, version } = read
      await movedPast(read)
      // A gateway loses the answer to the member's change of the planned sprint's first day back to
      // 28 September, before it reaches the server; a read of the other board and its plan after it
      // still shows the sprint from 30 October, at the version the change named.
      client.changeSprint(other, sprint, { ...FIELDS, startsOn: "2026-09-28" })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      await client.readBoard(other)
      expect((await client.readPlan(other)).sprints).toMatchObject([
        { id: sprint, version: version + 1, startsOn: "2026-10-30", state: "planned" },
      ])
      // Offline, on the default board as read two days ago, api#1 goes to the top of Done; then the
      // sprint starts, at the version its plan lists, and the writes on the other board follow.
      client.move("default", toTop("acme/api#1", "done"))
      client.changeSprint(other, sprint, "SprintStart")
      const { shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(SHOWN[list])

      // The server takes one write at a version, so once it saved the start, it refuses the change
      // whenever it comes, and the sprint's window from 30 October leaves out api#1, wherever the
      // reorder left it.
      expect(await client[reorder === "saved" ? "step" : "refuse"]()).toMatchObject(
        reorder === "saved" ? fulfilled : REJECTED,
      )
      expect(shownNow(list, read)).toEqual(SHOWN[list])
      expect(await client.step()).toMatchObject(fulfilled)
      expect(shownNow(list, read)).toEqual(SHOWN[list])
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await saved()).toEqual(SHOWN[list])
    },
  )

  // The other board's lists once the drop beside the bottom was refused, while no sprint the page
  // knows of widens their windows back to api#1's close.
  const UNWIDENED = { Done: ["api#2", "api#4", "api#3"], "the sprint": ["api#7", "api#5"] }

  /** Renames the other board's sprint as the member, keeping its days from `startsOn`. */
  const renames =
    (startsOn: string) =>
    ({ client, other, sprint }: Awaited<ReturnType<typeof readBeforeWindow>>) =>
      client.changeSprint(other, sprint, { ...FIELDS, startsOn, name: "Renamed" })

  /** Moves the other board's sprint's first day back to 28 September, as the member. */
  const movesBack = ({ client, other, sprint }: Awaited<ReturnType<typeof readBeforeWindow>>) =>
    client.changeSprint(other, sprint, { ...FIELDS, startsOn: "2026-09-28" })

  /** Starts the other board's sprint, as the member. */
  const starts = ({ client, other, sprint }: Awaited<ReturnType<typeof readBeforeWindow>>) =>
    client.changeSprint(other, sprint, "SprintStart")

  /** `movedPast`, then a start of the sprint as someone: it is active from 30 October. */
  const startedPast = async (read: Awaited<ReturnType<typeof readBeforeWindow>>) => {
    await movedPast(read)
    await read.ok("/api/sprints/start", {
      org: "acme",
      sprint: read.sprint,
      version: read.version + 1,
    })
    await read.client.readBoard(read.other)
    await read.client.readPlan(read.other)
  }

  /**
   * Two writes of the other board's sprint the member makes at one version: the first, whose answer
   * a gateway lost before it reached the server, after which a read of the other board and its plan
   * shows the sprint unchanged (`first`), and the second on its way, made after the reorder of
   * api#1 and before the drops at the bottom of the other board's lists (`second`), at the version
   * the plan lists, which the first named too. The server takes only the first of them to come and
   * refuses the other, as each names the version the other passes, so the second, once saved,
   * leaves the first unable to apply, and the first may apply only while the second changed nothing.
   * Each is what is done first (`ready`), and whether the first and the second each, alone, widen
   * the windows back to api#1's close (`firstWidens`, `widens`).
   */
  type SameVersion = {
    readonly ready?: (read: Awaited<ReturnType<typeof readBeforeWindow>>) => Promise<void>
    readonly first: (read: Awaited<ReturnType<typeof readBeforeWindow>>) => void
    readonly second: (read: Awaited<ReturnType<typeof readBeforeWindow>>) => void
    readonly firstWidens: boolean
    readonly widens: boolean
  }
  const SAME_VERSION: Record<string, SameVersion> = {
    "a change of the planned sprint's first day from 30 October back to 28 September, then its start":
      { ready: movedPast, first: movesBack, second: starts, firstWidens: false, widens: false },
    "a rename of the planned sprint from 28 September, then its start": {
      first: renames("2026-09-28"),
      second: starts,
      firstWidens: false,
      widens: true,
    },
    "a start of the planned sprint from 28 September, then its rename": {
      first: starts,
      second: renames("2026-09-28"),
      firstWidens: true,
      widens: false,
    },
    "a start of the planned sprint from 30 October, then a change of its first day back to 28 September":
      { ready: movedPast, first: starts, second: movesBack, firstWidens: false, widens: false },
    "a change of the active sprint's first day from 30 October back to 28 September, then its rename":
      {
        ready: startedPast,
        first: movesBack,
        second: renames("2026-10-30"),
        firstWidens: true,
        widens: false,
      },
    "a rename of the active sprint from 30 October, then a change of its first day back to 28 September":
      {
        ready: startedPast,
        first: renames("2026-10-30"),
        second: movesBack,
        firstWidens: false,
        widens: true,
      },
  }
  // How the second write's turn ends, and whether the first or the second may then have applied.
  const SECOND_ENDINGS = {
    "refused below 500": { turn: ["refuse", REJECTED], first: true, second: false },
    saved: { turn: ["step", fulfilled], first: false, second: true },
    "lost, which may have been saved": {
      turn: ["failAtGateway", REJECTED],
      first: true,
      second: true,
    },
  } as const

  describe.each(Object.keys(SAME_VERSION))(
    "a drop beside an issue at the bottom of a list once a reorder failed made before two writes of the other board's sprint at one version: %s",
    (kind) => {
      const pair = SAME_VERSION[kind] as SameVersion
      const cases = (["Done", "the sprint"] as const).flatMap((list) =>
        Object.keys(SECOND_ENDINGS).map((ended) => [list, ended] as const),
      )
      it.each(cases)(
        "at the bottom of %s shows where the server puts it, and is sent only once neither write may have put api#1 there alone, the first only while the second changed nothing: the second %s",
        async (list, ended) => {
          const ending = SECOND_ENDINGS[ended as keyof typeof SECOND_ENDINGS]
          const read = await readBeforeWindow()
          const { client, other } = read
          await pair.ready?.(read)
          pair.first(read)
          expect(await client.failAtGateway()).toMatchObject(REJECTED)
          await client.readBoard(other)
          await client.readPlan(other)
          const reorder = client.move("default", toTop("acme/api#1", "done"))
          pair.second(read)
          const { toEnd, shown, saved } = dropAtBottom(list, read)
          expect(shown).toEqual(pair.widens ? STARTED[list] : SHOWN[list])

          // While the second waits, either may yet have put api#1 below api#4; once it ended, the
          // second only should it have been saved, and the first only should it have changed
          // nothing. The first never reaches the server, so the server's lists are as the page's.
          expect(await client.refuse()).toMatchObject(REJECTED)
          const mayWiden = pair.firstWidens || pair.widens
          expect(shownNow(list, read)).toEqual(
            !mayWiden ? SHOWN[list] : pair.widens ? SAVED[list] : UNWIDENED[list],
          )
          const [turn, answer] = ending.turn
          expect(await client[turn]()).toMatchObject(answer)
          const rests = (ending.first && pair.firstWidens) || (ending.second && pair.widens)
          const where = !rests ? SHOWN[list] : ended === "saved" ? SAVED[list] : UNWIDENED[list]
          expect(shownNow(list, read)).toEqual(where)
          expect(await client.step()).toMatchObject(fulfilled)
          expect(await client.step()).toMatchObject(
            rests
              ? {
                  status: "rejected",
                  reason: { neighbour: reorder, outcome: "failed", end: toEnd },
                }
              : fulfilled,
          )
          expect(await saved()).toEqual(where)
        },
      )
    },
  )

  /**
   * Boards A and B, each read on the board and its plan: A over `aReads`, and B over web. web#1,
   * api#2, and api#3 are in Todo, and api#4 and web#5 in Review, all in the backlog in the order of
   * `ranks`.
   */
  const boardsOfTwoRepos = async (aReads: ReadonlyArray<string>, ranks: ReadonlyArray<string>) => {
    const { client, order, boardOver } = await session([
      repo("api", API, [issue("api", 2), issue("api", 3), issue("api", 4, REVIEW)]),
      repo("web", WEB, [issue("web", 1), issue("web", 5, REVIEW)]),
    ])
    await order(ranks.map((key) => `acme/${key}`))
    const a = await boardOver("A", aReads)
    const b = await boardOver("B", ["web"])
    for (const board of [a, b]) {
      await client.readBoard(board)
      await client.readPlan(board)
    }
    return { client, a, b }
  }

  /**
   * Adds, starts, and closes `count` sprints of `board` that hold no issue, which History then lists
   * closed: with `MAX_SPRINT_HISTORY` of them, History lists that many, so it may leave out an older
   * closed one, and tells no deletion from a close.
   */
  const closeSprints = async (
    ok: (path: string, body: unknown) => Promise<unknown>,
    count: number,
    board = "default",
  ) => {
    for (let each = 1; each <= count; each += 1) {
      const sprint = await addSprint(
        ok,
        { name: `Sprint 0.${each}`, startsOn: "2026-09-01", endsOn: "2026-09-14" },
        board,
      )
      await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version + 1,
        rollover: null,
      })
    }
  }

  /**
   * The default board's active sprint, from 1 October, holds api#1, closed on 10 October, before
   * the Done window from 24 October, and the open api#5; its planned sprint holds api#7 and api#8.
   * api#2 to api#4, closed within the Done window, show in Done with api#1; api#9, api#6, and
   * api#10 of Review are in the backlog. The plans rank api#5, api#7, api#8, api#9, api#6, api#10,
   * api#2, api#3, api#4, and api#1, read on the board and its plan. The board closed `closedBefore`
   * other sprints first, which held no issue (`closeSprints`).
   */
  const sprintsToEnd = async (closedBefore = 0) => {
    const { client, ok, seed, forgejo } = await session([
      repo(
        "api",
        API,
        [1, 5, 6, 7, 8, 9]
          .map((n) => issue("api", n))
          .concat(issue("api", 10, REVIEW), ...[2, 3, 4].map((n) => issue("api", n, "done"))),
      ),
    ])
    await closeSprints(ok, closedBefore)
    const active = await addSprint(ok, {
      name: "Sprint 1",
      startsOn: "2026-10-01",
      endsOn: "2026-11-20",
    })
    await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
    const rollover = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    for (const [number, sprint] of [
      [1, active.id],
      [5, active.id],
      [7, rollover.id],
      [8, rollover.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint,
        place: BOTTOM_END,
      })
    }
    for (const [number, rank] of [
      [5, "a1"],
      [7, "a2"],
      [8, "a3"],
      [9, "a4"],
      [6, "a5"],
      [10, "a6"],
      [2, "a7"],
      [3, "a8"],
      [4, "a9"],
      [1, "aB"],
    ] as const) {
      await seed(API, number, rank)
    }
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-10-10T09:00:00Z",
      updated_at: "2026-10-10T09:00:00Z",
    })
    expect(column(await client.readBoard("default"), "done")).toEqual([
      "api#2",
      "api#3",
      "api#4",
      "api#1",
    ])
    const plan = await client.readPlan("default")
    expect(sprintItems(plan, active.id)).toEqual(["api#5", "api#1"])
    expect(sprintItems(plan, rollover.id)).toEqual(["api#7", "api#8"])
    return { client, ok, forgejo, active: active.id, rollover: rollover.id }
  }

  /**
   * A drop at an end of a list that rests on an earlier write of another issue that failed: the
   * write that fails (`fail`), the change of a board on its way (`change`), made before or after
   * it, the write to the end and the drop beside it (`toEnd`, `drop`), the list as the page shows
   * it (`shown`) and as the server has it (`saved`), and the issues the drop goes between, in order.
   */
  type MembershipDrop = {
    readonly client: OrgClient
    readonly fail: () => object
    readonly change: () => void
    readonly toEnd: () => object
    readonly drop: () => void
    readonly shown: () => ReadonlyArray<string>
    readonly saved: () => Promise<ReadonlyArray<string>>
    readonly between: readonly [string, string, string]
  }

  /**
   * A change that puts the failed write's issue in the list of the end (`brings`) or takes it out
   * (`takes away`), on a board (`board`) and its plan (`plan`), each from its own fixture, and the
   * orders it may be made in.
   */
  type MembershipCase = {
    readonly effect: "brings" | "takes away"
    readonly orders: ReadonlyArray<"before" | "after">
    readonly lists: Record<"board" | "plan", () => Promise<MembershipDrop>>
  }

  /**
   * A save of A's settings, which changes whether A reads web: web#1's write on B fails, api#2 goes
   * to the top of A's Review or backlog, and api#3 between it and api#4.
   */
  const savedRepos = (
    aReads: ReadonlyArray<string>,
    repos: ReadonlyArray<string>,
    ranks: ReadonlyArray<string>,
  ) => ({
    board: async (): Promise<MembershipDrop> => {
      const { client, a, b } = await boardsOfTwoRepos(aReads, ranks)
      return {
        client,
        fail: () => client.move(b, toTop("acme/web#1", REVIEW)),
        change: () => client.saveSettings(a, { repos }),
        toEnd: () => client.move(a, toTop("acme/api#2", REVIEW)),
        drop: () =>
          client.drop(a, {
            key: "acme/api#3",
            toColumn: REVIEW,
            afterKey: "acme/api#2",
            beforeKey: "acme/api#4",
          }),
        shown: () => column(client.views().boards.get(a), REVIEW),
        saved: async () => column(await client.fetchBoard(a), REVIEW),
        between: ["api#2", "api#3", "api#4"],
      }
    },
    plan: async (): Promise<MembershipDrop> => {
      const { client, a, b } = await boardsOfTwoRepos(aReads, ranks)
      return {
        client,
        fail: () => client.place(b, { key: "acme/web#1", toSprint: null, target: TOP_END }),
        change: () => client.saveSettings(a, { repos }),
        toEnd: () => client.place(a, { key: "acme/api#2", toSprint: null, target: TOP_END }),
        drop: () => {
          client.place(a, {
            key: "acme/api#3",
            toSprint: null,
            target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#4" },
          })
        },
        shown: () => backlogOf(client.views().plans.get(a)),
        saved: async () => backlogOf(await client.fetchPlan(a)),
        between: ["api#2", "api#3", "api#4"],
      }
    },
  })

  type SprintFixture = Awaited<ReturnType<typeof sprintsToEnd>>
  type SprintEnding = "SprintDelete" | "close"

  /** The change that ends `fixture`'s active sprint as `ending` says. */
  const endSprint =
    ({ client, active, rollover }: SprintFixture, ending: SprintEnding) =>
    () =>
      client.changeSprint("default", active, ending === "SprintDelete" ? ending : { rollover })

  /**
   * A drop on the default board of `fixture` at the bottom of Done, once `fail` fails and the active
   * sprint ends as `ending` says: api#3 goes to the bottom of Done, and api#2 between api#4 and it.
   */
  const doneDrop = (
    fixture: SprintFixture,
    ending: SprintEnding,
    fail: () => object,
  ): MembershipDrop => {
    const { client } = fixture
    return {
      client,
      fail,
      change: endSprint(fixture, ending),
      toEnd: () =>
        client.move("default", { key: "acme/api#3", toColumn: "done", target: BOTTOM_END }),
      drop: () =>
        client.drop("default", {
          key: "acme/api#2",
          toColumn: "done",
          afterKey: "acme/api#4",
          beforeKey: "acme/api#3",
        }),
      shown: () => column(client.views().boards.get("default"), "done"),
      saved: async () => column(await client.fetchBoard("default"), "done"),
      between: ["api#4", "api#2", "api#3"],
    }
  }

  /**
   * A drop on the default board's plan of `fixture` at the top of `into`, the backlog for null, once
   * `fail` fails and the active sprint ends as `ending` says: `top` goes to the top of `into`, and
   * `dropped` between it and `next`.
   */
  const listDrop = (
    fixture: SprintFixture,
    ending: SprintEnding,
    fail: () => object,
    into: number | null,
    [top, dropped, next]: readonly [string, string, string],
  ): MembershipDrop => {
    const { client } = fixture
    const list = (plan: ShownPlan | undefined) =>
      into === null ? backlogOf(plan) : sprintItems(plan, into)
    return {
      client,
      fail,
      change: endSprint(fixture, ending),
      toEnd: () => client.place("default", { key: `acme/${top}`, toSprint: into, target: TOP_END }),
      drop: () => {
        client.place("default", {
          key: `acme/${dropped}`,
          toSprint: into,
          target: { _tag: "Between", afterKey: `acme/${top}`, beforeKey: `acme/${next}` },
        })
      },
      shown: () => list(client.views().plans.get("default")),
      saved: async () => list(await client.fetchPlan("default")),
      between: [top, dropped, next],
    }
  }

  /**
   * An end of the default board's active sprint (`ending`): on the board, api#1's reorder to the top
   * of Done fails, api#3 goes to the bottom of Done, and api#2 between api#4 and it; on the plan,
   * api#5's move to the top of Review fails, and an issue goes to the top of the list the ending
   * sends api#5 to, and another between it and the issue below.
   */
  const endedSprint = (ending: SprintEnding) => ({
    board: async (): Promise<MembershipDrop> => {
      const fixture = await sprintsToEnd()
      return doneDrop(fixture, ending, () =>
        fixture.client.move("default", toTop("acme/api#1", "done")),
      )
    },
    plan: async (): Promise<MembershipDrop> => {
      const fixture = await sprintsToEnd()
      const fail = () => fixture.client.move("default", toTop("acme/api#5", REVIEW))
      return ending === "SprintDelete"
        ? listDrop(fixture, ending, fail, null, ["api#6", "api#10", "api#9"])
        : listDrop(fixture, ending, fail, fixture.rollover, ["api#8", "api#9", "api#7"])
    },
  })

  const MEMBERSHIP: Record<string, MembershipCase> = {
    "a save that takes the failed write's repository off the board": {
      effect: "takes away",
      orders: ["before", "after"],
      lists: savedRepos(["api", "web"], ["api"], ["web#5", "api#4", "api#2", "api#3", "web#1"]),
    },
    "a save that puts the failed write's repository on the board": {
      effect: "brings",
      orders: ["before", "after"],
      lists: savedRepos(["api"], ["api", "web"], ["api#4", "web#5", "api#2", "api#3", "web#1"]),
    },
    // Once the sprint is deleted, api#1 is in the backlog, which Done shows by its own window
    // alone, and api#5 is in the backlog; once it is closed, api#1 is finished and api#5 rolls over.
    "a deletion of the sprint that holds the failed write's issue": {
      effect: "brings",
      orders: ["before", "after"],
      lists: endedSprint("SprintDelete"),
    },
    "a close with a rollover of the sprint that holds the failed write's issue": {
      effect: "brings",
      orders: ["before", "after"],
      lists: endedSprint("close"),
    },
  }

  /**
   * What a change does to the failed write's issue's place in the drop's list: puts it there
   * (`brings`), takes it out (`takes away`), or neither, by its state and list at the change's turn,
   * so the drop rests on nothing that failed (`neither`), or on the failed write whatever the change
   * does (`always`).
   */
  type ListEffect = "brings" | "takes away" | "neither" | "always"

  // How a change's turn ends: below 500, saved, or with an answer a gateway lost before the change
  // reached the server, which the page takes as one that may have been saved.
  const CHANGE_ENDINGS = {
    "refused below 500": ["refuse", REJECTED],
    saved: ["step", fulfilled],
    "lost, which may have been saved": ["failAtGateway", REJECTED],
  } as const

  /**
   * Makes `drop`'s writes with its change `order` the failed write, ends the failed write refused
   * and the change as `ended` says, and checks that the drop shows where the server puts it, and is
   * sent only when the failed write's issue cannot be in that list at its end's turn, however long
   * it waits, as the change's `effect` on that list says.
   */
  const expectMembershipDrop = async (
    drop: MembershipDrop,
    order: "before" | "after",
    ended: keyof typeof CHANGE_ENDINGS,
    listEffect: ListEffect,
  ) => {
    const [turn, answer] = CHANGE_ENDINGS[ended]
    const { client } = drop
    if (order === "before") drop.change()
    const failed = drop.fail()
    if (order === "after") drop.change()
    const toEnd = drop.toEnd()
    drop.drop()
    const shows = (shown: ReadonlyArray<string>) => shown.join(" ").includes(drop.between.join(" "))
    expect(drop.shown()).toSatisfy(shows)

    // The issue is in that list at the end's turn should the change not be saved when it
    // takes it out, or be saved when it puts it in; one whose answer was lost may be either.
    const sent =
      listEffect === "neither" ||
      (listEffect !== "always" &&
        (ended === "refused below 500"
          ? listEffect === "brings"
          : ended === "saved" && listEffect === "takes away"))
    const failing = ["refuse", REJECTED] as const
    const changing = [turn, answer] as const
    const [first, then] = order === "before" ? [changing, failing] : [failing, changing]
    expect(await client[first[0]]()).toMatchObject(first[1])
    // While the change waits, it may still leave the issue in that list or put it there.
    if (order === "after") expect(shows(drop.shown())).toBe(listEffect === "neither")
    expect(await client[then[0]]()).toMatchObject(then[1])
    // However long the drop then waits, the page keeps how the change ended.
    client.passTime(10 * 60 * 1000)
    expect(shows(drop.shown())).toBe(sent)
    const where = drop.shown()
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(
      sent
        ? fulfilled
        : {
            status: "rejected",
            reason: { neighbour: failed, outcome: "failed", end: toEnd },
          },
    )
    expect(await drop.saved()).toEqual(where)
  }

  describe.each(Object.keys(MEMBERSHIP))(
    "a drop beside an issue at an end of a list once a write failed of an issue that %s on its way moves into or out of that list",
    (kind) => {
      const { effect, orders, lists } = MEMBERSHIP[kind] as MembershipCase
      // A sprint's ending takes api#1 out of Done, and the page then shows it nowhere, so no write of
      // it comes after the ending.
      const onBoard = kind.includes("sprint")
        ? { effect: "takes away" as const, orders: ["after" as const] }
        : { effect, orders }
      const cases = (["board", "plan"] as const).flatMap((list) => {
        const each = list === "board" ? onBoard : { effect, orders }
        return each.orders.flatMap((order) =>
          Object.keys(CHANGE_ENDINGS).map((ended) => [list, order, ended, each.effect] as const),
        )
      })
      it.each(cases)(
        "on the %s, the change made %s the failed write, shows where the server puts it, and is sent only when the failed write's issue cannot be in that list at its end's turn, however long it waits: %s (%s)",
        async (list, order, ended, listEffect) =>
          expectMembershipDrop(
            await lists[list](),
            order,
            ended as keyof typeof CHANGE_ENDINGS,
            listEffect,
          ),
      )
    },
  )

  /**
   * `sprintsToEnd` once api#5 went to the top of the backlog, saved: the active sprint holds only
   * api#1, and the backlog ranks api#5 first. api#1 closed before the Done window, which Done shows
   * by the sprint's window alone, or, `inWindow`, within it, on 5 November, which Done shows
   * whatever sprint is active.
   */
  const sprintOfOne = async (inWindow = false) => {
    const fixture = await sprintsToEnd()
    const { client, forgejo } = fixture
    client.place("default", { key: "acme/api#5", toSprint: null, target: TOP_END })
    expect(await client.step()).toMatchObject(fulfilled)
    if (inWindow) {
      const closed = forgejo.issue("acme", "api", 1)
      if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
      Object.assign(closed, {
        closed_at: "2026-11-05T00:00:00Z",
        updated_at: "2026-11-05T00:00:00Z",
      })
      await client.readBoard("default")
      await client.readPlan("default")
    }
    return fixture
  }

  /**
   * For each list and each order of the change and the failed write it may be made in, the drop and
   * what the change does to the failed write's issue's place in the drop's list.
   */
  type PlacesCase = Record<
    "board" | "plan",
    Partial<
      Record<
        "before" | "after",
        {
          readonly effect: ListEffect
          readonly drop: () => Promise<MembershipDrop>
        }
      >
    >
  >

  /**
   * The reopen of api#1, the active sprint's one issue, which fails: it goes from Done to the top of
   * Review, before api#10, which ranks it after api#6. On the plan, where api#1 closed within the
   * Done window, so the board shows it whatever the ending did, the drop is where the ending sends
   * the reopened api#1: the backlog for a deletion and for a close made before the reopen, which
   * finishes the closed issue there, and the rollover for a close made after it, which rolls the
   * open issue over. On the board, where api#1 closed before the Done window, the drop is in Done,
   * which shows api#1 by the sprint's window alone, and so nowhere once the sprint ends, so no write
   * of it comes after that.
   */
  const reopened = (ending: SprintEnding): PlacesCase => {
    const reopen = (fixture: SprintFixture) => () =>
      fixture.client.move("default", toTop("acme/api#1", REVIEW))
    const backlog = async () => {
      const fixture = await sprintOfOne(true)
      return listDrop(fixture, ending, reopen(fixture), null, ["api#6", "api#10", "api#5"])
    }
    const rollover = async () => {
      const fixture = await sprintOfOne(true)
      return listDrop(fixture, ending, reopen(fixture), fixture.rollover, [
        "api#8",
        "api#9",
        "api#7",
      ])
    }
    return {
      board: {
        after: {
          effect: "takes away",
          drop: async () => {
            const fixture = await sprintOfOne()
            return doneDrop(fixture, ending, reopen(fixture))
          },
        },
      },
      plan: {
        before: { effect: "brings", drop: backlog },
        after: { effect: "brings", drop: ending === "SprintDelete" ? backlog : rollover },
      },
    }
  }

  /**
   * A placement of the failed write's issue into or out of the active sprint, whose answer a gateway
   * lost before it reached the server, and after which a read of the plan still shows the issue where
   * it was. On the plan it reaches the server then: the open api#9 goes from the backlog into the
   * sprint, which a close rolls over into the rollover, where the drop is, and the open api#7 from
   * the rollover into the sprint, which a deletion returns to the backlog, where the drop is; each
   * one's reorder to the top of Todo fails. On the board, the closed api#1 goes out of the sprint,
   * which the server never takes, since it refuses to place a closed issue, and its reorder to the
   * top of Done fails, beside a drop in Done, which shows it by the sprint's window alone.
   */
  const lostPlacement = (ending: SprintEnding): PlacesCase => {
    const plan = async () => {
      const fixture = await sprintOfOne()
      const { client, ok, active, rollover } = fixture
      const moved = ending === "SprintDelete" ? "api#7" : "api#9"
      client.place("default", { key: `acme/${moved}`, toSprint: active, target: BOTTOM_END })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      const read = await client.readPlan("default")
      expect(ending === "SprintDelete" ? sprintItems(read, rollover) : backlogOf(read)).toContain(
        moved,
      )
      const [lost] = client.failedRequests
      await ok("/api/plan/place", lost?.body)
      const fail = () => client.move("default", toTop(`acme/${moved}`, "todo"))
      return ending === "SprintDelete"
        ? listDrop(fixture, ending, fail, null, ["api#6", "api#10", "api#5"])
        : listDrop(fixture, ending, fail, rollover, ["api#8", "api#6", "api#7"])
    }
    return {
      board: {
        after: {
          effect: "takes away",
          drop: async () => {
            const fixture = await sprintOfOne()
            const { client } = fixture
            client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
            expect(await client.failAtGateway()).toMatchObject(REJECTED)
            return doneDrop(fixture, ending, () =>
              client.move("default", toTop("acme/api#1", "done")),
            )
          },
        },
      },
      plan: { before: { effect: "brings", drop: plan }, after: { effect: "brings", drop: plan } },
    }
  }

  /**
   * The close of api#5, the active sprint's open issue, which fails: it goes to the top of Done,
   * which ranks it after api#10. The drop is where the ending sends the open api#5: the backlog for
   * a deletion, and the rollover for a close. Done shows the closed api#5 whatever the ending did,
   * and Todo the open one, so no drop on the board rests on the close by a change of a sprint.
   */
  const closedIssue = (ending: SprintEnding): PlacesCase => {
    const drop = async () => {
      const fixture = await sprintsToEnd()
      const fail = () => fixture.client.move("default", toTop("acme/api#5", "done"))
      return ending === "SprintDelete"
        ? listDrop(fixture, ending, fail, null, ["api#6", "api#10", "api#9"])
        : listDrop(fixture, ending, fail, fixture.rollover, ["api#8", "api#9", "api#7"])
    }
    return {
      board: {},
      plan: { before: { effect: "brings", drop }, after: { effect: "brings", drop } },
    }
  }

  /**
   * The close of api#5 as in `closedIssue`, which fails, beside a drop at the top of the backlog,
   * which a close with a rollover puts api#5 in neither way: it rolls the open issue over, and
   * finishes the closed one, which the backlog does not hold.
   */
  const closedOutOfBacklog: PlacesCase = (() => {
    const drop = async () => {
      const fixture = await sprintsToEnd()
      const fail = () => fixture.client.move("default", toTop("acme/api#5", "done"))
      return listDrop(fixture, "close", fail, null, ["api#6", "api#10", "api#9"])
    }
    return {
      board: {},
      plan: { before: { effect: "neither", drop }, after: { effect: "neither", drop } },
    }
  })()

  /**
   * `fixture` once the answer to the close of its active sprint into its planned one was lost, before
   * it reached the server, after which a read of the board and its plan still shows the sprint
   * active: the close may still reach the server and end it, by each issue's state then.
   */
  const closeLost = async (fixture: SprintFixture) => {
    const { client, active, rollover } = fixture
    client.changeSprint("default", active, { rollover })
    expect(await client.failAtGateway()).toMatchObject(REJECTED)
    await client.readBoard("default")
    expect(sprintItems(await client.readPlan("default"), active)).not.toEqual([])
    return fixture
  }

  /**
   * `fixture` once someone moved its planned sprint's issues, api#7 and api#8, to the bottom of the
   * backlog, which a read of the board and of the plan then shows: the backlog ranks api#9, api#6,
   * api#10, api#7, and api#8, and a deletion of the planned sprint moves no issue the page knows
   * of, so its answer leaves out none a cache has in the sprint, and the page reads nothing again.
   */
  const emptyRollover = async (fixture: SprintFixture) => {
    const { client, ok, rollover } = fixture
    for (const number of [7, 8]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: rollover, listChanges: 1 }],
        toSprint: null,
        place: BOTTOM_END,
      })
    }
    await client.readBoard("default")
    const plan = await client.readPlan("default")
    expect(sprintItems(plan, rollover)).toEqual([])
    expect(backlogOf(plan)).toEqual(["api#9", "api#6", "api#10", "api#7", "api#8"])
    return fixture
  }

  /**
   * The reorder of api#5, the active sprint's open issue, to the bottom of Todo, which fails, once a
   * close of the sprint into the planned one lost its answer (`closeLost`), beside a drop at the top
   * of the backlog: the close may still roll the open api#5 over, which puts it in the backlog in no
   * way, so only the deletion on its way of that sprint, once saved, brings it there. A column holds
   * the open card whatever its plan, so no drop on the board rests on a change of a sprint.
   */
  const openOfLostClose: PlacesCase = (() => {
    const drop = async () => {
      const fixture = await closeLost(await sprintsToEnd())
      const fail = () =>
        fixture.client.move("default", {
          key: "acme/api#5",
          toColumn: "todo",
          target: BOTTOM_END,
        })
      return listDrop(fixture, "SprintDelete", fail, null, ["api#6", "api#10", "api#9"])
    }
    return {
      board: {},
      plan: { before: { effect: "brings", drop }, after: { effect: "brings", drop } },
    }
  })()

  /**
   * The reopen of api#1, the active sprint's one issue, which fails, once a close of the sprint into
   * the planned one lost its answer (`closeLost`). On the plan, where api#1 closed within the Done
   * window, the drop is at the top of the backlog: the close may still finish the closed api#1
   * there, which the reopen leaves there, so the drop rests on the reopen whatever the deletion on
   * its way of the sprint does. On the board, where api#1 closed before the Done window, the drop is
   * in Done, which shows it by the sprint's window alone, and so not once the deletion is saved.
   */
  const closedOfLostClose = (): PlacesCase => {
    const reopen = (fixture: SprintFixture) => () =>
      fixture.client.move("default", toTop("acme/api#1", REVIEW))
    const backlog = async () => {
      const fixture = await closeLost(await sprintOfOne(true))
      return listDrop(fixture, "SprintDelete", reopen(fixture), null, ["api#6", "api#10", "api#5"])
    }
    return {
      board: {
        after: {
          effect: "takes away",
          drop: async () => {
            const fixture = await closeLost(await sprintOfOne())
            return doneDrop(fixture, "SprintDelete", reopen(fixture))
          },
        },
      },
      plan: {
        before: { effect: "always", drop: backlog },
        after: { effect: "always", drop: backlog },
      },
    }
  }

  /** A rename of `fixture`'s active sprint at the version its plan shows, keeping its days. */
  const renameActive =
    ({ client, active }: SprintFixture) =>
    () =>
      client.changeSprint("default", active, {
        name: "Renamed",
        startsOn: "2026-10-01",
        endsOn: "2026-11-20",
      })

  /**
   * The reorder of api#1 to the top of Done, which fails, once a close of the sprint into the
   * planned one lost its answer (`closeLost`), where api#1, the active sprint's one issue, closed
   * before the Done window, which shows it by the sprint's window alone. The close rolls api#1 over
   * only by ending the sprint, after which no window lists it, and only while the change on its way
   * of that sprint at the same version changed nothing. On the plan, the drop at the top of the
   * rollover rests on the reorder in no way. On the board, the drop in Done rests on it while the
   * sprint may still be active: whatever a rename does, and while a deletion changed nothing. Once
   * a deletion shows, the board shows api#1 nowhere, so no reorder of it comes after the deletion.
   */
  const windowOnlyOfLostClose = (change: "SprintDelete" | "rename"): PlacesCase => {
    const reorder = (fixture: SprintFixture) => () =>
      fixture.client.move("default", toTop("acme/api#1", "done"))
    const changed = (fixture: SprintFixture, drop: MembershipDrop): MembershipDrop =>
      change === "rename" ? { ...drop, change: renameActive(fixture) } : drop
    const rollover = async () => {
      const fixture = await closeLost(await sprintOfOne())
      return changed(
        fixture,
        listDrop(fixture, "SprintDelete", reorder(fixture), fixture.rollover, [
          "api#8",
          "api#9",
          "api#7",
        ]),
      )
    }
    const done = async () => {
      const fixture = await closeLost(await sprintOfOne())
      return changed(fixture, doneDrop(fixture, "SprintDelete", reorder(fixture)))
    }
    const renamed = change === "rename"
    return {
      board: {
        ...(renamed ? { before: { effect: "always", drop: done } } : {}),
        after: { effect: renamed ? "always" : "takes away", drop: done },
      },
      plan: {
        ...(renamed ? { before: { effect: "neither", drop: rollover } } : {}),
        after: { effect: "neither", drop: rollover },
      },
    }
  }

  /**
   * The reorder of api#5, the active sprint's open issue, to the bottom of Todo, which fails, once a
   * close of the sprint into the planned one lost its answer (`closeLost`), beside a drop at the top
   * of the rollover: the close may still roll api#5 over, but the server takes one write of the
   * sprint at a version, so not once the change on its way of that sprint at the close's version
   * was saved. A column holds the open card whatever its plan, so no drop on the board rests on a
   * change of a sprint.
   */
  const openOfLostCloseInRollover = (change: "SprintDelete" | "rename"): PlacesCase => {
    const drop = async () => {
      const fixture = await closeLost(await sprintsToEnd())
      const fail = () =>
        fixture.client.move("default", {
          key: "acme/api#5",
          toColumn: "todo",
          target: BOTTOM_END,
        })
      const into = listDrop(fixture, "SprintDelete", fail, fixture.rollover, [
        "api#8",
        "api#9",
        "api#7",
      ])
      return change === "rename" ? { ...into, change: renameActive(fixture) } : into
    }
    return {
      board: {},
      plan: { before: { effect: "takes away", drop }, after: { effect: "takes away", drop } },
    }
  }

  /**
   * The default board's planned sprint Sprint 0, from 1 October, holds api#7 and api#1, closed on
   * 20 October, before 22 October, the first day of its other sprint, Sprint 1, and before the
   * Done window from 24 October; api#2 to api#4 are closed within that window, and the rest open
   * in the backlog. Board B reads api too, and its read of 28 October, whose Done window then
   * showed api#1, stays cached. On 28 October the member's start of Sprint 0 lost its answer
   * before it reached the server; by 7 November someone started Sprint 1 (`otherActive`), or no
   * one did, and a read of the default board and its plan shows Sprint 0 planned at the version
   * the start names. The start may still reach the server, which starts a sprint only while its
   * board has no other active one, and then Sprint 0's window lists api#1.
   */
  const startLost = async (otherActive: boolean) => {
    const { client, ok, seed, forgejo, clock } = await session(
      [
        repo(
          "api",
          API,
          [1, 5, 6, 7, 8, 9]
            .map((n) => issue("api", n))
            .concat(issue("api", 10, REVIEW), ...[2, 3, 4].map((n) => issue("api", n, "done"))),
        ),
      ],
      undefined,
      {},
      {},
      "2026-10-28T09:00:00Z",
    )
    const started = await addSprint(ok, {
      name: "Sprint 0",
      startsOn: "2026-10-01",
      endsOn: "2026-11-27",
    })
    const other = await addSprint(ok, {
      name: "Sprint 1",
      startsOn: "2026-10-22",
      endsOn: "2026-11-20",
    })
    for (const number of [1, 7]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: started.id,
        place: BOTTOM_END,
      })
    }
    for (const [number, rank] of [
      [5, "a1"],
      [7, "a2"],
      [8, "a3"],
      [9, "a4"],
      [6, "a5"],
      [10, "a6"],
      [2, "a7"],
      [3, "a8"],
      [4, "a9"],
      [1, "aB"],
    ] as const) {
      await seed(API, number, rank)
    }
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-10-20T09:00:00Z",
      updated_at: "2026-10-20T09:00:00Z",
    })
    const b = (await ok("/api/boards", { org: "acme", name: "B", repos: ["api"] })).board.id
    expect(column(await client.readBoard(b), "done")).toEqual(["api#2", "api#3", "api#4", "api#1"])
    await client.readPlan("default")
    client.changeSprint("default", started.id, "SprintStart")
    expect(await client.failAtGateway()).toMatchObject(REJECTED)
    clock.advance(Date.parse("2026-11-07T09:00:00Z") - Date.parse("2026-10-28T09:00:00Z"))
    if (otherActive) {
      await ok("/api/sprints/start", { org: "acme", sprint: other.id, version: other.version })
    }
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#2", "api#3", "api#4"])
    const plan = await client.readPlan("default")
    expect(plan.sprints.find((sprint) => sprint.id === started.id)).toMatchObject({
      state: "planned",
      version: started.version,
    })
    expect(sprintItems(plan, started.id)).toEqual(["api#7"])
    return { client, b, started: started.id, other: other.id }
  }

  type StartLost = Awaited<ReturnType<typeof startLost>>

  /**
   * The reorder of api#1 on board B to the top of Done, as B's read of 28 October shows it, which
   * fails, beside a drop on the default board: on its plan, api#9 goes to the bottom of Sprint 0,
   * and api#6 between api#7 and it; on the board, api#3 goes to the bottom of Done, and api#2
   * between api#4 and it. Either list holds api#1 only by Sprint 0's window, so only while the lost
   * start may make Sprint 0 active.
   */
  const startLostDrop = (fixture: StartLost, list: "board" | "plan"): MembershipDrop => {
    const { client, b, started } = fixture
    const fail = () => client.move(b, toTop("acme/api#1", "done"))
    if (list === "board") {
      return {
        client,
        fail,
        change: () => undefined,
        toEnd: () =>
          client.move("default", { key: "acme/api#3", toColumn: "done", target: BOTTOM_END }),
        drop: () =>
          client.drop("default", {
            key: "acme/api#2",
            toColumn: "done",
            afterKey: "acme/api#4",
            beforeKey: "acme/api#3",
          }),
        shown: () => column(client.views().boards.get("default"), "done"),
        saved: async () => column(await client.fetchBoard("default"), "done"),
        between: ["api#4", "api#2", "api#3"],
      }
    }
    return {
      client,
      fail,
      change: () => undefined,
      toEnd: () =>
        client.place("default", { key: "acme/api#9", toSprint: started, target: BOTTOM_END }),
      drop: () => {
        client.place("default", {
          key: "acme/api#6",
          toSprint: started,
          target: { _tag: "Between", afterKey: "acme/api#7", beforeKey: "acme/api#9" },
        })
      },
      shown: () => sprintItems(client.views().plans.get("default"), started),
      saved: async () => sprintItems(await client.fetchPlan("default"), started),
      between: ["api#7", "api#6", "api#9"],
    }
  }

  /**
   * `startLostDrop` once someone started Sprint 1, beside an end of Sprint 1 of the member's on its
   * way (`ending`): the server takes the lost start only once the board has no active sprint, so
   * only once that end was saved, or may have been, does Sprint 0's window bring api#1.
   */
  const startLostBesideEnd = (ending: "SprintDelete" | "close"): PlacesCase => {
    const drop = (list: "board" | "plan") => async () => {
      const fixture = await startLost(true)
      return {
        ...startLostDrop(fixture, list),
        change: () =>
          fixture.client.changeSprint(
            "default",
            fixture.other,
            ending === "SprintDelete" ? ending : { rollover: null },
          ),
      }
    }
    const each = (list: "board" | "plan") => ({
      before: { effect: "brings" as const, drop: drop(list) },
      after: { effect: "brings" as const, drop: drop(list) },
    })
    return { board: each("board"), plan: each("plan") }
  }

  /**
   * The reorder of api#5, the active sprint's open issue, to the bottom of Todo, which fails, once a
   * close of the sprint into the planned one lost its answer (`closeLost`), and someone then moved
   * that rollover's issues to the bottom of the backlog, beside a drop at the top of the backlog and
   * the member's deletion of the rollover on its way. The close may reach the server before the
   * deletion, while the rollover is planned, and roll api#5 over, so the deletion brings it to the
   * backlog once saved. A column holds the open card whatever its plan, so no drop on the board
   * rests on a change of a sprint.
   */
  const openOfLostCloseBesideRolloverDeletion: PlacesCase = (() => {
    const drop = async () => {
      const fixture = await emptyRollover(await closeLost(await sprintsToEnd()))
      const { client, rollover } = fixture
      const fail = () =>
        client.move("default", { key: "acme/api#5", toColumn: "todo", target: BOTTOM_END })
      return {
        ...listDrop(fixture, "SprintDelete", fail, null, ["api#6", "api#10", "api#9"]),
        change: () => client.changeSprint("default", rollover, "SprintDelete"),
      }
    }
    return {
      board: {},
      plan: { before: { effect: "brings", drop }, after: { effect: "brings", drop } },
    }
  })()

  const PLACES: Record<string, PlacesCase> = {
    "reorders an open issue of the sprint a close with a rollover, whose answer was lost, may still end, beside a deletion of that sprint on its way":
      openOfLostClose,
    "reorders an open issue of the sprint a close with a rollover, whose answer was lost, may still roll over before a deletion of that rollover on its way":
      openOfLostCloseBesideRolloverDeletion,
    "reopens a closed issue of the sprint a close with a rollover, whose answer was lost, may still end, beside a deletion of that sprint on its way":
      closedOfLostClose(),
    "closes an open issue of the sprint a close with a rollover on its way ends, which puts it in the backlog neither way":
      closedOutOfBacklog,
    "closes an open issue of the sprint a close with a rollover on its way ends":
      closedIssue("close"),
    "closes an open issue of the sprint a deletion on its way ends": closedIssue("SprintDelete"),
    "reopens a closed issue of the sprint a close with a rollover on its way ends":
      reopened("close"),
    "reopens a closed issue of the sprint a deletion on its way ends": reopened("SprintDelete"),
    "reorders an issue a lost placement moves into or out of the sprint a close with a rollover on its way ends":
      lostPlacement("close"),
    "reorders an issue a lost placement moves into or out of the sprint a deletion on its way ends":
      lostPlacement("SprintDelete"),
    "reorders a closed issue only the active sprint's window lists, of the sprint a close with a rollover, whose answer was lost, may still end, beside a deletion of that sprint on its way":
      windowOnlyOfLostClose("SprintDelete"),
    "reorders a closed issue only the active sprint's window lists, of the sprint a close with a rollover, whose answer was lost, may still end, beside a rename of that sprint at the close's version on its way":
      windowOnlyOfLostClose("rename"),
    "reorders an open issue of the sprint a close with a rollover, whose answer was lost, may still roll over, beside a deletion of that sprint at the close's version on its way":
      openOfLostCloseInRollover("SprintDelete"),
    "reorders an open issue of the sprint a close with a rollover, whose answer was lost, may still roll over, beside a rename of that sprint at the close's version on its way":
      openOfLostCloseInRollover("rename"),
    "reorders a closed issue only the window of a sprint whose start lost its answer lists, while another sprint is active, beside a deletion of that other sprint on its way":
      startLostBesideEnd("SprintDelete"),
    "reorders a closed issue only the window of a sprint whose start lost its answer lists, while another sprint is active, beside a close of that other sprint on its way":
      startLostBesideEnd("close"),
  }

  describe.each(Object.keys(PLACES))(
    "a drop beside an issue at an end of a list once a write failed that %s",
    (kind) => {
      const lists = PLACES[kind] as PlacesCase
      const cases = (["board", "plan"] as const).flatMap((list) =>
        (["before", "after"] as const).flatMap((order) => {
          const each = lists[list][order]
          return each === undefined
            ? []
            : Object.keys(CHANGE_ENDINGS).map((ended) => [list, order, ended, each.effect] as const)
        }),
      )
      it.each(cases)(
        "on the %s, the change made %s the failed write, shows where the server puts it, and is sent only when the issue cannot be in that list at its end's turn, by its state and list at each change's turn, however long it waits: %s (%s)",
        async (list, order, ended, effect) => {
          const each = lists[list][order]
          if (each === undefined) throw new Error(`no ${list} drop ${order}`)
          await expectMembershipDrop(
            await each.drop(),
            order,
            ended as keyof typeof CHANGE_ENDINGS,
            effect,
          )
        },
      )
    },
  )

  /**
   * The default board's active sprint holds api#1, closed on 5 November, within the Done window,
   * and its planned sprint the open api#2; the open api#3, api#4, and api#5 are in the backlog, all
   * in Todo, with api#6, closed in Done, and Review is empty. The plans rank api#1, api#2, api#3,
   * api#4, api#5, and api#6, read on the board and its plan.
   */
  const finishedOnClose = async () => {
    const { client, ok, seed, forgejo } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5].map((n) => issue("api", n)).concat([issue("api", 6, "done")]),
      ),
    ])
    const active = await addSprint(ok, {
      name: "Sprint 1",
      startsOn: "2026-10-01",
      endsOn: "2026-11-20",
    })
    await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
    const rollover = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    for (const [number, sprint] of [
      [1, active.id],
      [2, rollover.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint,
        place: BOTTOM_END,
      })
    }
    for (const [number, rank] of [
      [1, "a1"],
      [2, "a2"],
      [3, "a4"],
      [4, "a6"],
      [5, "a7"],
      [6, "a8"],
    ] as const) {
      await seed(API, number, rank)
    }
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-11-05T00:00:00Z",
      updated_at: "2026-11-05T00:00:00Z",
    })
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#1", "api#6"])
    expect(sprintItems(await client.readPlan("default"), active.id)).toEqual(["api#1"])
    return { client, ok, active: active.id, rollover: rollover.id }
  }

  it.each(["refused below 500", "saved"] as const)(
    "is sent beside an issue a placement on its way puts at the top of the backlog only when nothing it rests on failed, once a saved close finished a closed issue whose reopen after it was %s",
    async (reopen) => {
      const { client, active, rollover } = await finishedOnClose()
      // Offline, the active sprint closes into the planned one; api#1 goes from Done to the empty
      // Review, which keeps its rank; api#4 goes to the top of the backlog, and, on the board, api#5
      // between api#4 and api#2.
      client.changeSprint("default", active, { rollover })
      const reopened = client.move("default", toTop("acme/api#1", REVIEW))
      const toEnd = client.place("default", { key: "acme/api#4", toSprint: null, target: TOP_END })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: "todo",
        afterKey: "acme/api#4",
        beforeKey: "acme/api#2",
      })
      // The close finishes the closed api#1 to the backlog, where the reopen leaves it first.
      const seen = ["api#4", "api#5", "api#2", "api#3"]
      expect(column(client.views().boards.get("default"))).toEqual(seen)

      expect(await client.step()).toMatchObject(fulfilled)
      if (reopen === "saved") {
        expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
        expect(column(await client.fetchBoard("default"))).toEqual(seen)
        return
      }
      // api#1 stays closed, which the backlog does not hold, so the server finds its top at api#3,
      // below api#2, and would refuse api#5 between them.
      expect(await client.refuse()).toMatchObject(REJECTED)
      const where = ["api#2", "api#4", "api#3", "api#5"]
      expect(column(client.views().boards.get("default"))).toEqual(where)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reopened, outcome: "failed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"))).toEqual(where)
    },
  )

  it("is not sent beside an issue a placement on its way puts at the top of the backlog once a reorder failed of a closed issue that a close on its way after it finishes, and that a move whose answer was lost reopens after that close", async () => {
    const { client, ok, active, rollover } = await finishedOnClose()
    // A gateway loses the answer to api#1's move from Done to the empty Review, before it reaches
    // the server; a read of the board after it still shows api#1 in Done.
    client.move("default", toTop("acme/api#1", REVIEW))
    expect(await client.failAtGateway()).toMatchObject(REJECTED)
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#1", "api#6"])
    const [lost] = client.failedRequests
    // Offline, api#1 goes to the bottom of Done; the active sprint closes into the planned one; then
    // api#4 goes to the top of the backlog, and api#5 between it and api#3.
    const reordered = client.move("default", {
      key: "acme/api#1",
      toColumn: "done",
      target: BOTTOM_END,
    })
    client.changeSprint("default", active, { rollover })
    const toEnd = client.place("default", { key: "acme/api#4", toSprint: null, target: TOP_END })
    client.place("default", {
      key: "acme/api#5",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#3" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#4", "api#5", "api#3"])

    // The close finishes api#1 to the backlog; then the lost move reaches the server, which reopens
    // it there, first, so the server finds the backlog's top at api#1.
    expect(await client.refuse()).toMatchObject(REJECTED)
    expect(await client.step()).toMatchObject(fulfilled)
    await ok("/api/board/move", lost?.body)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: reordered, outcome: "failed", end: toEnd },
    })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual([
      "api#4",
      "api#1",
      "api#3",
      "api#5",
    ])
  })

  /**
   * Board A over api has a planned sprint that holds api#1, ranked first, and another that holds
   * nothing; api#2 to api#5 are in the backlog, all in Todo, and the plans rank them in order. On
   * board B over web, web#1, web#2, and web#3 are in the backlog, ranked between api#1 and api#2.
   * Each board and plan is read.
   * A placement of api#1 into the empty sprint, whose answer a gateway lost before it reached the
   * server, reaches it after a read of the plan, which still shows api#1 where it was, and keeps
   * its rank there.
   */
  const lostIntoSprint = async () => {
    const { client, ok, order, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5].map((n) => issue("api", n)),
      ),
      repo(
        "web",
        WEB,
        [1, 2, 3].map((n) => issue("web", n)),
      ),
    ])
    await order([
      "acme/api#1",
      "acme/web#1",
      "acme/web#2",
      "acme/web#3",
      "acme/api#2",
      "acme/api#3",
      "acme/api#4",
      "acme/api#5",
    ])
    const a = await boardOver("A", ["api"])
    const b = await boardOver("B", ["web"])
    const held = await addSprint(ok, FIELDS, a)
    const emptied = await addSprint(ok, { ...FIELDS, name: "Sprint 2" }, a)
    await ok("/api/plan/place", {
      org: "acme",
      board: a,
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: held.id,
      place: BOTTOM_END,
    })
    for (const board of [a, b]) {
      await client.readBoard(board)
      await client.readPlan(board)
    }
    client.place(a, { key: "acme/api#1", toSprint: emptied.id, target: TOP_END })
    expect(await client.failAtGateway()).toMatchObject(REJECTED)
    expect(sprintItems(await client.readPlan(a), held.id)).toEqual(["api#1"])
    const [lost] = client.failedRequests
    await ok("/api/plan/place", lost?.body)
    return { client, a, b, emptied: emptied.id }
  }

  it.each([
    ["refused below 500", "saved", false],
    ["saved", "saved", true],
    ["refused below 500", "refused below 500", true],
  ] as const)(
    "is sent beside an issue a placement on its way puts at the top of the backlog only when nothing it rests on failed, once a reorder of an issue a lost placement put in a sprint was %s, and the sprint's deletion after it %s",
    async (reorder, deletion, sent) => {
      const { client, a, emptied } = await lostIntoSprint()
      // Offline, on A's board, api#1 goes to the bottom of Todo; then the sprint the lost placement
      // put it in is deleted, api#4 goes to the top of A's backlog, and api#5 between it and api#2.
      const reordered = client.move(a, {
        key: "acme/api#1",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      client.changeSprint(a, emptied, "SprintDelete")
      const toEnd = client.place(a, { key: "acme/api#4", toSprint: null, target: TOP_END })
      client.place(a, {
        key: "acme/api#5",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#2" },
      })
      const backlog = () =>
        backlogOf(client.views().plans.get(a)).filter((key) => key.startsWith("api"))
      expect(backlog()).toEqual(["api#4", "api#5", "api#2", "api#3"])

      // The deletion returns api#1 to the backlog, ranked first unless the reorder was saved, so
      // the server finds the backlog's top at api#1 then, and would put api#5 below api#4 and above
      // api#1.
      expect(await client[reorder === "saved" ? "step" : "refuse"]()).toMatchObject(
        reorder === "saved" ? fulfilled : REJECTED,
      )
      expect(await client[deletion === "saved" ? "step" : "refuse"]()).toMatchObject(
        deletion === "saved" ? fulfilled : REJECTED,
      )
      const where = backlog()
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(
        sent
          ? fulfilled
          : { status: "rejected", reason: { neighbour: reordered, outcome: "failed", end: toEnd } },
      )
      expect(backlogOf(await client.fetchPlan(a)).filter((key) => key.startsWith("api"))).toEqual(
        where,
      )
      expect(where).toEqual(
        sent
          ? deletion === "saved"
            ? ["api#4", "api#5", "api#2", "api#3", "api#1"]
            : ["api#4", "api#5", "api#2", "api#3"]
          : ["api#4", "api#1", "api#2", "api#3", "api#5"],
      )
    },
  )

  it.each([
    ["refused below 500", "saved", true],
    ["saved", "saved", false],
    ["saved", "refused below 500", true],
  ] as const)(
    "is sent beside an issue at the top of another board's backlog only when nothing it rests on failed, once a reorder failed of an issue a lost placement put in a sprint, when the save that puts its repository on that board was %s and the sprint's deletion %s",
    async (save, deletion, sent) => {
      const { client, a, b, emptied } = await lostIntoSprint()
      // Offline, on A's board, api#1 goes to the bottom of Todo; then B's settings add api,
      // the sprint the lost placement put api#1 in is deleted, and on B's plan web#3 goes to the
      // top of the backlog, and web#2 between it and web#1.
      const reordered = client.move(a, {
        key: "acme/api#1",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      client.saveSettings(b, { repos: ["web", "api"] })
      client.changeSprint(a, emptied, "SprintDelete")
      const toEnd = client.place(b, { key: "acme/web#3", toSprint: null, target: TOP_END })
      client.place(b, {
        key: "acme/web#2",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/web#3", beforeKey: "acme/web#1" },
      })
      const webOf = (plan: ShownPlan | undefined) =>
        backlogOf(plan).filter((key) => key === "api#1" || key.startsWith("web"))
      expect(webOf(client.views().plans.get(b))).toEqual(["web#3", "web#2", "web#1"])

      // B's backlog holds api#1 only should the save and the deletion both be saved, ranked first,
      // where the server would find the top.
      expect(await client.refuse()).toMatchObject(REJECTED)
      for (const each of [save, deletion]) {
        expect(await client[each === "saved" ? "step" : "refuse"]()).toMatchObject(
          each === "saved" ? fulfilled : REJECTED,
        )
      }
      const where = webOf(client.views().plans.get(b))
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(
        sent
          ? fulfilled
          : { status: "rejected", reason: { neighbour: reordered, outcome: "failed", end: toEnd } },
      )
      expect(webOf(await client.fetchPlan(b))).toEqual(where)
      expect(where).toEqual(
        sent ? ["web#3", "web#2", "web#1"] : ["web#3", "api#1", "web#1", "web#2"],
      )
    },
  )

  it("is sent beside an issue at the top of the rollover once a reorder failed of a closed issue that a close on its way, whose answer was lost, rolls over only once the sprint is no longer active", async () => {
    // Once api#5 is in the backlog, the active sprint holds only api#1, closed before the Done
    // window, which it lists by its own window alone. The close rolls api#1 over only once saved,
    // which leaves no sprint active, so the rollover never lists it, whatever the close did.
    const { client, active, rollover } = await sprintsToEnd()
    client.place("default", { key: "acme/api#5", toSprint: null, target: TOP_END })
    expect(await client.step()).toMatchObject(fulfilled)
    client.move("default", toTop("acme/api#1", "done"))
    client.changeSprint("default", active, { rollover })
    client.place("default", { key: "acme/api#8", toSprint: rollover, target: TOP_END })
    client.place("default", {
      key: "acme/api#9",
      toSprint: rollover,
      target: { _tag: "Between", afterKey: "acme/api#8", beforeKey: "acme/api#7" },
    })
    const seen = ["api#8", "api#9", "api#7"]
    expect(sprintItems(client.views().plans.get("default"), rollover)).toEqual(seen)
    expect(await client.refuse()).toMatchObject(REJECTED)
    expect(await client.failAtGateway()).toMatchObject(REJECTED)
    client.passTime(10 * 60 * 1000)
    expect(sprintItems(client.views().plans.get("default"), rollover)).toEqual(seen)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(await client.fetchPlan("default"), rollover)).toEqual(seen)
  })

  it.each([
    ["the backlog", "refused below 500", true],
    ["the backlog", "saved", true],
    ["the rollover", "refused below 500", false],
    ["the rollover", "saved", true],
  ] as const)(
    "is sent beside an issue at the top of %s only when nothing it rests on failed, once a reorder was %s of an open issue that a close whose answer was lost may still roll over",
    async (into, reorder, sent) => {
      const fixture = await closeLost(await sprintsToEnd())
      const { client, ok, rollover } = fixture
      // The lost close may still reach the server, as it does here before the writes into the
      // backlog: it rolls the open api#5 over and finishes the closed api#1, which the backlog does
      // not hold, so the backlog is as the page shows it either way.
      const [lost] = client.failedRequests
      if (into === "the backlog") await ok("/api/sprints/close", lost?.body)
      // Offline, api#5 goes to the bottom of Todo; then an issue goes to the top of the list, and
      // another between it and the issue below.
      const reordered = client.move("default", {
        key: "acme/api#5",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      const toSprint = into === "the backlog" ? null : rollover
      const [top, dropped, next] =
        toSprint === null ? ["api#6", "api#10", "api#9"] : ["api#8", "api#9", "api#7"]
      const toEnd = client.place("default", { key: `acme/${top}`, toSprint, target: TOP_END })
      client.place("default", {
        key: `acme/${dropped}`,
        toSprint,
        target: { _tag: "Between", afterKey: `acme/${top}`, beforeKey: `acme/${next}` },
      })
      const list = (plan: ShownPlan | undefined) =>
        toSprint === null ? backlogOf(plan) : sprintItems(plan, toSprint)
      expect(list(client.views().plans.get("default"))).toEqual([top, dropped, next])

      // The rollover may hold api#5, first, should the close have rolled it over, so the server
      // would then find the rollover's top at api#5 wherever the failed reorder left it.
      expect(await client[reorder === "saved" ? "step" : "refuse"]()).toMatchObject(
        reorder === "saved" ? fulfilled : REJECTED,
      )
      const where = list(client.views().plans.get("default"))
      expect(where).toEqual(sent ? [top, dropped, next] : [top, next])
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(
        sent
          ? fulfilled
          : { status: "rejected", reason: { neighbour: reordered, outcome: "failed", end: toEnd } },
      )
      expect(list(await client.fetchPlan("default"))).toEqual(where)
    },
  )

  it("is sent beside an issue at the top of the rollover once a reorder failed of a closed issue a placement into it whose answer was lost would put there, as the server places no closed issue", async () => {
    // Once api#5 is in the backlog, the active sprint holds only api#1, closed within the Done
    // window, which the rollover would list. A gateway loses the answer to api#1's placement at the
    // top of the rollover, before it reaches the server, which refuses a closed issue whenever it
    // comes; a read of the plan after it still shows api#1 in the active sprint.
    const { client, active, rollover } = await sprintOfOne(true)
    client.place("default", { key: "acme/api#1", toSprint: rollover, target: TOP_END })
    expect(await client.failAtGateway()).toMatchObject(REJECTED)
    expect(client.failedRequests.map(({ path }) => path)).toEqual(["/api/plan/place"])
    expect(sprintItems(await client.readPlan("default"), active)).toEqual(["api#1"])
    // Offline, api#1 goes to the top of Done; then api#8 to the top of the rollover, and api#9
    // between it and api#7.
    client.move("default", toTop("acme/api#1", "done"))
    client.place("default", { key: "acme/api#8", toSprint: rollover, target: TOP_END })
    client.place("default", {
      key: "acme/api#9",
      toSprint: rollover,
      target: { _tag: "Between", afterKey: "acme/api#8", beforeKey: "acme/api#7" },
    })
    const seen = ["api#8", "api#9", "api#7"]
    expect(sprintItems(client.views().plans.get("default"), rollover)).toEqual(seen)
    expect(await client.refuse()).toMatchObject(REJECTED)
    expect(sprintItems(client.views().plans.get("default"), rollover)).toEqual(seen)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(await client.fetchPlan("default"), rollover)).toEqual(seen)
  })

  it.each(["saved", "refused below 500"] as const)(
    "is not sent beside an issue at the top of Done once a move to Review of an open issue whose move to Done lost its answer was %s, and its reorder there failed",
    async (toReview) => {
      // A gateway loses the answer to api#9's move from Todo to the top of Done, before it reaches
      // the server, which moves it only once it read it in Todo; a read of the board after it still
      // shows api#9 in Todo.
      const { client } = await sprintsToEnd()
      client.move("default", toTop("acme/api#9", "done"))
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      expect(column(await client.readBoard("default"))).toContain("api#9")
      // Offline, api#9 goes from Todo to the top of Review, and then to its bottom; then api#4 goes
      // to the top of Done, and api#3 between it and api#2.
      client.move("default", toTop("acme/api#9", REVIEW))
      const reorder = client.move("default", {
        key: "acme/api#9",
        toColumn: REVIEW,
        target: BOTTOM_END,
      })
      const toEnd = client.move("default", toTop("acme/api#4", "done"))
      client.drop("default", {
        key: "acme/api#3",
        toColumn: "done",
        afterKey: "acme/api#4",
        beforeKey: "acme/api#2",
      })
      const seen = ["api#4", "api#3", "api#2", "api#1"]
      expect(column(client.views().boards.get("default"), "done")).toEqual(seen)

      // The lost move may have read api#9 in Todo before the move to Review did, and close it into
      // Done whenever it comes, after the move to Review too, ranked by its own plan write or the
      // reorder's, whichever comes last. So the reorder may decide whether api#9 is at the top of
      // Done before api#4 goes there, however the move to Review ended.
      expect(await client[toReview === "saved" ? "step" : "refuse"]()).toMatchObject(
        toReview === "saved" ? fulfilled : REJECTED,
      )
      expect(await client.refuse()).toMatchObject(REJECTED)
      const where = column(client.views().boards.get("default"), "done")
      expect(where).toEqual(["api#4", "api#2", "api#3", "api#1"])
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"), "done")).toEqual(where)
    },
  )

  /**
   * A drop on `fixture`'s board at the top of Todo, once `fail` fails: api#9 goes there, and api#8
   * between it and api#5, the card below it once api#6 is at the bottom.
   */
  const todoDrop = (fixture: SprintFixture, fail: () => object): MembershipDrop => {
    const { client } = fixture
    return {
      client,
      fail,
      change: () => undefined,
      toEnd: () => client.move("default", toTop("acme/api#9", "todo")),
      drop: () =>
        client.drop("default", {
          key: "acme/api#8",
          toColumn: "todo",
          afterKey: "acme/api#9",
          beforeKey: "acme/api#5",
        }),
      shown: () => column(client.views().boards.get("default")),
      saved: async () => column(await client.fetchBoard("default")),
      between: ["api#9", "api#8", "api#5"],
    }
  }

  /**
   * A drop beside an issue at an end of a list once a reorder failed of an issue that a write whose
   * answer was lost may have moved, with no change of a board on its way: the drop on the board and
   * on the plan, each from its own fixture, and whether it rests on the reorder (`rests`). `ahead`
   * writes the fixture made before the reorder are on their way, and are saved before it.
   */
  type LostCase = Record<
    "board" | "plan",
    {
      readonly rests: boolean
      readonly drop: () => Promise<MembershipDrop>
      readonly ahead?: number
    }
  >

  /**
   * The reorder of api#1 to the top of Done, once a close of the active sprint into the planned one
   * lost its answer (`closeLost`), where api#1, the sprint's one issue, closed before the Done
   * window, which shows it by the sprint's window alone. The close rolls api#1 over only by ending
   * the sprint, after which no window lists it: the drop at the top of the rollover rests on the
   * reorder in no way, and the one in Done does, as the sprint may still be active.
   */
  const windowOnlyOfClose: LostCase = (() => {
    const reorder = (fixture: SprintFixture) => () =>
      fixture.client.move("default", toTop("acme/api#1", "done"))
    return {
      board: {
        rests: true,
        drop: async () => {
          const fixture = await closeLost(await sprintOfOne())
          return doneDrop(fixture, "SprintDelete", reorder(fixture))
        },
      },
      plan: {
        rests: false,
        drop: async () => {
          const fixture = await closeLost(await sprintOfOne())
          return listDrop(fixture, "SprintDelete", reorder(fixture), fixture.rollover, [
            "api#8",
            "api#9",
            "api#7",
          ])
        },
      },
    }
  })()

  /**
   * The reorder of api#6 to the bottom of Todo, once a gateway lost the answer to its placement from
   * the backlog into a new sprint, before it reached the server, which places it only while the
   * sprint is open, and the sprint is gone since, which the page learnt as `learnt` says:
   * - `never`: the member's deletion of it was saved, and a read of the plan sent since shows api#6
   *   in the backlog with no list change, so the placement never took it, and never will.
   * - `deleted, in History`: someone deleted it, and a read of History shows it gone, with no read of
   *   the plan since. History lists every closed sprint of the board, and not this one, so it was
   *   deleted, which sends every issue to the backlog: api#6 is there whether or not the placement
   *   took it first.
   * - `unknown`: the same, once the board closed `MAX_SPRINT_HISTORY` other sprints, so History may
   *   leave out an older closed one, and tells no deletion from a close. But the read of the plan
   *   showed the sprint planned while Sprint 1 was active, and History shows Sprint 1 still open
   *   after the sprint ended, so it never started, and ended planned, by its deletion, which sends
   *   every issue to the backlog: api#6 is there whether or not the placement took it first.
   * - `in the read that shows it gone`: someone deleted it, and the one read of the plan since shows
   *   it gone and api#6 in the backlog with no list change. That read reached the server after the
   *   deletion, as it shows, so the placement never took it, and never will, though the page sent
   *   that read before it knew the sprint was gone, and sends no other.
   * - `applied`: the placement reached the server before the member's deletion, and a read of the
   *   plan since shows api#6 two list changes on, in the backlog, where the deletion left it.
   * On the plan, the drop at the top of the rollover never rests on the reorder, as api#6 is never
   * there; on the board, the one at the top of Todo always does, as the column holds api#6 whatever
   * its plan.
   */
  const placedIntoGone = (
    learnt:
      | "never"
      | "deleted, in History"
      | "unknown"
      | "in the read that shows it gone"
      | "applied",
  ): LostCase => {
    const setUp = async () => {
      const fixture = await sprintsToEnd(learnt === "unknown" ? MAX_SPRINT_HISTORY : 0)
      const { client, ok } = fixture
      const gone = await addSprint(ok, {
        name: "Sprint 3",
        startsOn: "2026-12-07",
        endsOn: "2026-12-18",
      })
      await client.readPlan("default")
      client.place("default", { key: "acme/api#6", toSprint: gone.id, target: BOTTOM_END })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      const [lost] = client.failedRequests
      if (learnt === "applied") await ok("/api/plan/place", lost?.body)
      if (learnt !== "never" && learnt !== "applied") {
        await ok("/api/sprints/delete", { org: "acme", sprint: gone.id, version: gone.version })
        if (learnt !== "in the read that shows it gone") {
          const history = await client.readHistory("default")
          expect(history.closed).toHaveLength(learnt === "unknown" ? MAX_SPRINT_HISTORY : 0)
        } else {
          const read = await client.readPlan("default")
          expect(read.sprints.map(({ id }) => id)).not.toContain(gone.id)
          const shown = backlogOf(read)
          expect(shown).toContain("api#6")
          const item = read.items.find(({ key }) => key === "acme/api#6")
          expect(item?.plan?.listChanges ?? 0).toBe(0)
        }
      } else {
        client.changeSprint("default", gone.id, "SprintDelete")
        expect(await client.step()).toMatchObject(fulfilled)
        const read = await client.readPlan("default")
        const backlog = planLists(read as ShownPlan).backlog
        const shown = backlog.find((item) => item.key === "acme/api#6")
        expect(shown?.plan?.listChanges ?? 0).toBe(learnt === "applied" ? 2 : 0)
      }
      const fail = () =>
        client.move("default", { key: "acme/api#6", toColumn: "todo", target: BOTTOM_END })
      return { fixture, fail }
    }
    return {
      board: {
        rests: true,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return todoDrop(fixture, fail)
        },
      },
      plan: {
        rests: false,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return listDrop(fixture, "SprintDelete", fail, fixture.rollover, [
            "api#8",
            "api#9",
            "api#7",
          ])
        },
      },
    }
  }

  /**
   * The reorder of api#6 to the bottom of Todo, once a gateway lost the answer to its placement from
   * the backlog, at no list change, into the rollover, before it reached the server, and the
   * member's two placements of it since are on their way, made from the backlog as the plan showed
   * it: into the active sprint and back to the backlog, which leaves it two list changes on, past
   * the one list the lost placement named (`passed`), or to the top of the backlog and back to its
   * bottom, at no list change still. The server places the lost request only from that list, so on
   * the plan the drop at the top of the rollover rests on the reorder only while api#6 is there
   * still; on the board, the one at the top of Todo always does, as the column holds api#6 whatever
   * its plan.
   */
  const placedSinceLost = (passed: boolean): LostCase => {
    const setUp = async () => {
      const fixture = await sprintsToEnd()
      const { client, active, rollover } = fixture
      client.place("default", { key: "acme/api#6", toSprint: rollover, target: BOTTOM_END })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      expect(backlogOf(await client.readPlan("default"))).toContain("api#6")
      client.place("default", {
        key: "acme/api#6",
        toSprint: passed ? active : null,
        target: passed ? BOTTOM_END : TOP_END,
      })
      client.place("default", { key: "acme/api#6", toSprint: null, target: BOTTOM_END })
      const fail = () =>
        client.move("default", { key: "acme/api#6", toColumn: "todo", target: BOTTOM_END })
      return { fixture, fail }
    }
    return {
      board: {
        rests: true,
        ahead: 2,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return todoDrop(fixture, fail)
        },
      },
      plan: {
        rests: !passed,
        ahead: 2,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return listDrop(fixture, "SprintDelete", fail, fixture.rollover, [
            "api#8",
            "api#9",
            "api#7",
          ])
        },
      },
    }
  }

  /**
   * The reorder of api#6 to the bottom of Todo, once a gateway lost the answer to its placement from
   * the backlog into a new sprint, before it reached the server, and someone deleted that sprint
   * since, which a read of History showed, which lists `MAX_SPRINT_HISTORY` closed sprints, so it may
   * leave out an older one, and tells no deletion from a close. Board B, which reads api too, was
   * read (`readSince`)
   * after that, listing api#6 in the backlog at no list change, so the placement never took it and
   * never will, or only before the placement; either way someone deleted B since, which the member
   * learnt as their move on B answered 404 `board_not_found`, and the cache holds no read of B. The
   * read of the plan showed the deleted sprint planned while Sprint 1 was active, and History shows
   * Sprint 1 still open after it ended, so it never started, and ended planned, by its deletion,
   * which sends every issue to the backlog. On the plan, the drop at the top of the rollover never
   * rests on the reorder, as api#6 is never there, whether or not the placement took it first; on
   * the board, the one at the top of Todo always does.
   */
  const placedIntoGoneSeenOnGoneBoard = (readSince: boolean): LostCase => {
    const setUp = async () => {
      const fixture = await sprintsToEnd(MAX_SPRINT_HISTORY)
      const { client, ok } = fixture
      const b = (await ok("/api/boards", { org: "acme", name: "B", repos: ["api"] })).board
      if (!readSince) await client.readBoard(b.id)
      const gone = await addSprint(ok, {
        name: "Sprint 3",
        startsOn: "2026-12-07",
        endsOn: "2026-12-18",
      })
      await client.readPlan("default")
      client.place("default", { key: "acme/api#6", toSprint: gone.id, target: BOTTOM_END })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      await ok("/api/sprints/delete", { org: "acme", sprint: gone.id, version: gone.version })
      await client.readHistory("default")
      if (readSince) {
        const read = await client.readBoard(b.id)
        expect(read.cards.find((card) => card.key === "acme/api#6")?.plan).toMatchObject({
          sprint: null,
          listChanges: 0,
        })
      }
      await ok("/api/boards/delete", { org: "acme", board: b.id, version: b.version })
      client.move(b.id, toTop("acme/api#10", "todo"))
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 404, code: "board_not_found" },
      })
      expect(client.views().boards.has(b.id)).toBe(false)
      const fail = () =>
        client.move("default", { key: "acme/api#6", toColumn: "todo", target: BOTTOM_END })
      return { fixture, fail }
    }
    return {
      board: {
        rests: true,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return todoDrop(fixture, fail)
        },
      },
      plan: {
        rests: false,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return listDrop(fixture, "SprintDelete", fail, fixture.rollover, [
            "api#8",
            "api#9",
            "api#7",
          ])
        },
      },
    }
  }

  /**
   * `startLostDrop` once someone started the board's other sprint (`otherActive`), which no write of
   * the member's ends, so the server never takes the lost start, or with no other sprint active, so
   * it may take it whenever it comes.
   */
  const startLostBeside = (otherActive: boolean): LostCase => {
    const each = (list: "board" | "plan") => ({
      rests: !otherActive,
      drop: async () => startLostDrop(await startLost(otherActive), list),
    })
    return { board: each("board"), plan: each("plan") }
  }

  /**
   * The reorder of api#5, the active sprint's open issue, to the bottom of Todo, once a close of the
   * sprint into the planned one lost its answer (`closeLost`), and the member's deletion of that
   * rollover, emptied first unless the deletion is refused (`emptyRollover`), then ended as
   * `deletion` says:
   * - `saved`.
   * - `lost`: a gateway lost its answer after it reached the server, and the read of the plan the
   *   page makes before the next write shows the rollover gone.
   * - `lost, then deleted`: a gateway lost it before it reached the server, so the plan the page then
   *   reads shows the rollover still planned; someone deleted it after that read, which the page
   *   learns as the server refuses the member's rename of it as `sprint_not_found`.
   * - `refused below 500`: the rollover is still planned.
   *
   * Then a read of the plan (`readSince`) shows the active sprint still active at the version the
   * close names. The server takes the close only while its rollover is planned. Once the page knows
   * the rollover is gone and a read since shows the sprint still active, the close never took and
   * never will. On the plan, the drop at the top of the backlog rests on the reorder only while the
   * close may have rolled api#5 over into the rollover before the deletion sent it to the backlog.
   * While the rollover is planned, the drop is at its top, which the close may still roll api#5 over
   * into. On the board, the drop at the top of Todo always rests on the reorder, as the column holds
   * api#5 whatever its plan.
   */
  const closeIntoDeleted = (
    deletion: "saved" | "lost" | "lost, then deleted" | "refused below 500",
    readSince: boolean,
  ): LostCase => {
    const setUp = async () => {
      const fixture = await closeLost(await sprintsToEnd())
      const { client, ok, active, rollover } = fixture
      if (deletion !== "refused below 500") await emptyRollover(fixture)
      client.changeSprint("default", rollover, "SprintDelete")
      const [turn, answer] =
        deletion === "saved"
          ? (["step", fulfilled] as const)
          : deletion === "lost"
            ? (["lose", REJECTED] as const)
            : deletion === "lost, then deleted"
              ? (["failAtGateway", REJECTED] as const)
              : (["refuse", REJECTED] as const)
      expect(await client[turn]()).toMatchObject(answer)
      if (deletion === "lost, then deleted") {
        const [lost] = client.failedRequests.slice(-1)
        await ok("/api/sprints/delete", lost?.body)
        client.changeSprint("default", rollover, {
          name: "Renamed",
          startsOn: "2026-11-23",
          endsOn: "2026-12-04",
        })
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { code: "sprint_not_found" },
        })
      }
      if (readSince) {
        const plan = await client.readPlan("default")
        expect(plan.sprints.map(({ id, state }) => [id, state])).toEqual(
          deletion === "refused below 500"
            ? [
                [active, "active"],
                [rollover, "planned"],
              ]
            : [[active, "active"]],
        )
      }
      const fail = () =>
        client.move("default", { key: "acme/api#5", toColumn: "todo", target: BOTTOM_END })
      return { fixture, fail }
    }
    return {
      board: {
        rests: true,
        drop: async () => {
          const { fixture, fail } = await setUp()
          const { client } = fixture
          // Emptied, the rollover's issues are at the bottom of Todo, below api#6.
          const next = deletion === "refused below 500" ? "api#7" : "api#6"
          return {
            client,
            fail,
            change: () => undefined,
            toEnd: () => client.move("default", toTop("acme/api#9", "todo")),
            drop: () =>
              client.drop("default", {
                key: "acme/api#8",
                toColumn: "todo",
                afterKey: "acme/api#9",
                beforeKey: `acme/${next}`,
              }),
            shown: () => column(client.views().boards.get("default")),
            saved: async () => column(await client.fetchBoard("default")),
            between: ["api#9", "api#8", next],
          }
        },
      },
      plan: {
        rests: deletion === "refused below 500" || (deletion !== "lost" && !readSince),
        drop: async () => {
          const { fixture, fail } = await setUp()
          if (deletion === "refused below 500") {
            return listDrop(fixture, "SprintDelete", fail, fixture.rollover, [
              "api#8",
              "api#9",
              "api#7",
            ])
          }
          return listDrop(fixture, "SprintDelete", fail, null, ["api#6", "api#10", "api#9"])
        },
      },
    }
  }

  /**
   * The reorder of api#5, the active sprint's open issue, to the bottom of Review, once a gateway
   * lost the answer to its move from Todo to the top of Done. If the move reached the server
   * (`reached`), a read of the board since shows api#5 closed in Done; otherwise it shows api#5
   * still in Todo. Two writes made before the reorder are on their way and are saved before it: the
   * close of the active sprint into the planned one, and the move of api#5 to the top of Review from
   * the column the board shows it in. The server takes that move only from the column its request
   * names. So it refuses the move where the lost move closed api#5 before the close finished it into
   * the backlog, unless the move names Done. On the plan, the drop at the top of the backlog rests
   * on the reorder only while api#5 may be there: in no way when the move names Todo, and when it
   * names Done, once the close finished it there. On the board, the drop at the top of Review always
   * rests on it.
   */
  const movedFromLeftColumn = (reached: boolean): LostCase => {
    const setUp = async () => {
      const fixture = await sprintsToEnd()
      const { client, active, rollover } = fixture
      client.move("default", toTop("acme/api#5", "done"))
      expect(await client[reached ? "lose" : "failAtGateway"]()).toMatchObject(REJECTED)
      expect(column(await client.readBoard("default"), reached ? "done" : "todo")).toContain(
        "api#5",
      )
      await client.readPlan("default")
      client.changeSprint("default", active, { rollover })
      client.move("default", toTop("acme/api#5", REVIEW))
      const fail = () =>
        client.move("default", { key: "acme/api#5", toColumn: REVIEW, target: BOTTOM_END })
      return { fixture, fail }
    }
    return {
      board: {
        rests: true,
        ahead: 2,
        drop: async () => {
          const { fixture, fail } = await setUp()
          const { client } = fixture
          return {
            client,
            fail,
            change: () => undefined,
            toEnd: () => client.move("default", toTop("acme/api#9", REVIEW)),
            drop: () =>
              client.drop("default", {
                key: "acme/api#6",
                toColumn: REVIEW,
                afterKey: "acme/api#9",
                beforeKey: "acme/api#10",
              }),
            shown: () => column(client.views().boards.get("default"), REVIEW),
            saved: async () => column(await client.fetchBoard("default"), REVIEW),
            between: ["api#9", "api#6", "api#10"],
          }
        },
      },
      plan: {
        rests: reached,
        ahead: 2,
        drop: async () => {
          const { fixture, fail } = await setUp()
          return listDrop(fixture, "SprintDelete", fail, null, ["api#6", "api#10", "api#9"])
        },
      },
    }
  }

  /**
   * Boards A, over api and web, and B, over web, each read on the board and its plan. A's active
   * sprint holds web#1, closed on 5 November, within the Done window, so B's Done shows it whatever
   * its plan, and A's planned sprint holds api#1; web#2 to web#4 are open in B's Todo and in the
   * backlog, ranked after web#1. Unless A still reads web (`stillReads`), someone took web off A
   * since, which the reads show. Offline, A's active sprint closes into its planned one, and on B
   * web#1 goes from Done to the top of Todo; both are saved before the reorder of web#1 to the
   * bottom of Todo, which fails. With `saved`, the close is saved before the member makes the
   * reopen, and the reads that follow at once fail, so only its answer tells where web#1 went. The
   * server's close finishes, to the backlog, only a closed issue of a repository the closing board
   * reads, as its own read answers it closed (`confirmIssue`), and rolls every other over; its
   * answer names each it finished. So on B's plan the drop at the top of the backlog rests on the
   * reorder only while A reads web, and the reopen then leaves web#1 open there; on B's board, the
   * drop at the top of Todo always does, as the column holds web#1 whatever its plan.
   */
  const closedOfUnreadRepo = (
    stillReads: boolean,
    close: "on its way" | "saved" = "on its way",
  ): LostCase => {
    const setUp = async () => {
      let [down, downNext] = [false, false]
      const { client, ok, seed, forgejo } = await session(
        [
          repo("api", API, [issue("api", 1)]),
          repo(
            "web",
            WEB,
            [1, 2, 3, 4].map((n) => issue("web", n)),
          ),
        ],
        () => (down ? Response.json({ message: "unavailable" }, { status: 503 }) : undefined),
        {
          answered: () => {
            ;[down, downNext] = [downNext, false]
          },
        },
      )
      const a = (await ok("/api/boards", { org: "acme", name: "A", repos: ["api", "web"] })).board
      const b = (await ok("/api/boards", { org: "acme", name: "B", repos: ["web"] })).board.id
      const active = await addSprint(ok, FIELDS, a.id)
      const rollover = await addSprint(
        ok,
        { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
        a.id,
      )
      for (const [name, repoId, toSprint] of [
        ["web", WEB, active.id],
        ["api", API, rollover.id],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board: a.id,
          repo: name,
          number: 1,
          repoId,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      for (const number of [1, 2, 3, 4]) await seed(WEB, number, `a${number}`)
      await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
      const closed = forgejo.issue("acme", "web", 1)
      if (closed === undefined) throw new Error("acme/web#1 is not in the fake")
      Object.assign(closed, {
        state: "closed",
        closed_at: "2026-11-05T00:00:00Z",
        updated_at: "2026-11-05T00:00:00Z",
      })
      if (!stillReads) {
        await ok("/api/boards/update", {
          org: "acme",
          board: a.id,
          version: a.version,
          name: "A",
          repos: ["api"],
          columns: [],
          hidden: [],
          dropUnreadable: false,
        })
      }
      for (const board of [a.id, b]) {
        await client.readBoard(board)
        await client.readPlan(board)
      }
      expect(column(client.views().boards.get(b), "done")).toEqual(["web#1"])
      expect(backlogOf(client.views().plans.get(b))).toEqual(["web#2", "web#3", "web#4"])
      client.changeSprint(a.id, active.id, { rollover: rollover.id })
      if (close === "saved") {
        downNext = true
        expect(await client.step()).toMatchObject(fulfilled)
        down = false
        const plan = client.views().plans.get(a.id)
        expect(plan?.sprints.map(({ id }) => id)).toEqual([rollover.id])
        expect(sprintItems(plan, rollover.id)).toEqual(["api#1"])
      }
      client.move(b, toTop("acme/web#1", "todo"))
      const fail = () => client.move(b, { key: "acme/web#1", toColumn: "todo", target: BOTTOM_END })
      return { client, b, fail }
    }
    const ahead = close === "saved" ? 1 : 2
    return {
      board: {
        rests: true,
        ahead,
        drop: async () => {
          const { client, b, fail } = await setUp()
          return {
            client,
            fail,
            change: () => undefined,
            toEnd: () => client.move(b, toTop("acme/web#4", "todo")),
            drop: () =>
              client.drop(b, {
                key: "acme/web#3",
                toColumn: "todo",
                afterKey: "acme/web#4",
                beforeKey: "acme/web#2",
              }),
            shown: () => column(client.views().boards.get(b)),
            saved: async () => column(await client.fetchBoard(b)),
            between: ["web#4", "web#3", "web#2"],
          }
        },
      },
      plan: {
        rests: stillReads,
        ahead,
        drop: async () => {
          const { client, b, fail } = await setUp()
          return {
            client,
            fail,
            change: () => undefined,
            toEnd: () => client.place(b, { key: "acme/web#4", toSprint: null, target: TOP_END }),
            drop: () => {
              client.place(b, {
                key: "acme/web#3",
                toSprint: null,
                target: { _tag: "Between", afterKey: "acme/web#4", beforeKey: "acme/web#2" },
              })
            },
            shown: () => backlogOf(client.views().plans.get(b)),
            saved: async () => backlogOf(await client.fetchPlan(b)),
            between: ["web#4", "web#3", "web#2"],
          }
        },
      },
    }
  }

  /**
   * Boards A, over api and web, and B, over web, each read on the board and its plan. A's active
   * sprint holds the open web#1, its planned Sprint 2 api#1, and its planned Sprint 3 none; web#2
   * to web#4 are open in the backlog, ranked after web#1, all in B's Todo. Someone took web off A
   * since, which the reads show. On A's Plan page, the member's close of the active sprint into
   * Sprint 2 fails at a gateway before it reaches the server, so may have been saved; someone
   * closes it into Sprint 3, which takes web#1 over, as A reads no web; A's plan read then leaves
   * web#1 out, and History read after it lists the sprint closed, which decides the member's close
   * as `closed`. History names no rollover, and a close whose answer was lost tells nothing of how
   * the sprint ended, so web#1 may be in the backlog or any open sprint of A. Then web#1's reorder
   * to the bottom of B's Todo fails. On B's plan the drop at the top of the backlog rests on the
   * reorder, as web#1 may be there; on B's board the drop at the top of Todo does too, as the
   * column holds web#1 whatever its plan.
   */
  const lostCloseOfClosed: LostCase = (() => {
    const setUp = async () => {
      const { client, ok, seed } = await session([
        repo("api", API, [issue("api", 1)]),
        repo(
          "web",
          WEB,
          [1, 2, 3, 4].map((n) => issue("web", n)),
        ),
      ])
      const a = (await ok("/api/boards", { org: "acme", name: "A", repos: ["api", "web"] })).board
      const b = (await ok("/api/boards", { org: "acme", name: "B", repos: ["web"] })).board.id
      const active = await addSprint(ok, FIELDS, a.id)
      const rollover = await addSprint(
        ok,
        { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
        a.id,
      )
      const other = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        a.id,
      )
      for (const [name, repoId, toSprint] of [
        ["web", WEB, active.id],
        ["api", API, rollover.id],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board: a.id,
          repo: name,
          number: 1,
          repoId,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      for (const number of [1, 2, 3, 4]) await seed(WEB, number, `a${number}`)
      await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
      await ok("/api/boards/update", {
        org: "acme",
        board: a.id,
        version: a.version,
        name: "A",
        repos: ["api"],
        columns: [],
        hidden: [],
        dropUnreadable: false,
      })
      for (const board of [a.id, b]) {
        await client.readBoard(board)
        await client.readPlan(board)
      }
      expect(backlogOf(client.views().plans.get(b))).toEqual(["web#2", "web#3", "web#4"])
      await client.openPlanPage(a.id)
      await client.landAll()
      const close = client.changeSprint(a.id, active.id, { rollover: rollover.id })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      await client.landAll()
      expect(client.lostEnds()).toEqual([close])
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: active.id,
        version: active.version + 1,
        rollover: other.id,
      })
      void client.queryClient.refetchQueries({
        queryKey: planQueryKey("acme", a.id),
        exact: true,
      })
      await client.land({ kind: "plan", board: a.id })
      await client.landAll()
      expect(client.endsTold()).toEqual([{ write: close, outcome: "closed" }])
      client.leavePlanPage(a.id)
      expect(column(client.views().boards.get(b), "todo")).toContain("web#1")
      const fail = () => client.move(b, { key: "acme/web#1", toColumn: "todo", target: BOTTOM_END })
      return { client, b, fail }
    }
    return {
      board: {
        rests: true,
        drop: async () => {
          const { client, b, fail } = await setUp()
          return {
            client,
            fail,
            change: () => undefined,
            toEnd: () => client.move(b, toTop("acme/web#4", "todo")),
            drop: () =>
              client.drop(b, {
                key: "acme/web#3",
                toColumn: "todo",
                afterKey: "acme/web#4",
                beforeKey: "acme/web#2",
              }),
            shown: () => column(client.views().boards.get(b)),
            saved: async () => column(await client.fetchBoard(b)),
            between: ["web#4", "web#3", "web#2"],
          }
        },
      },
      plan: {
        rests: true,
        drop: async () => {
          const { client, b, fail } = await setUp()
          return {
            client,
            fail,
            change: () => undefined,
            toEnd: () => client.place(b, { key: "acme/web#4", toSprint: null, target: TOP_END }),
            drop: () => {
              client.place(b, {
                key: "acme/web#3",
                toSprint: null,
                target: { _tag: "Between", afterKey: "acme/web#4", beforeKey: "acme/web#2" },
              })
            },
            shown: () => backlogOf(client.views().plans.get(b)),
            saved: async () => backlogOf(await client.fetchPlan(b)),
            between: ["web#4", "web#3", "web#2"],
          }
        },
      },
    }
  })()

  /**
   * The default board's active sprint holds the open api#1, ranked after api#2 in the backlog, and
   * its planned one api#5, ranked after api#1; api#3 and api#4 are New, all in Todo. The page reads
   * the board and its plan; then the active sprint ends, and the page learns it as `learnt` says,
   * with no read since that lists api#1:
   * - `saved deletion its answer left it out of`: the member's deletion is saved while Forgejo
   *   answers 404 to its read of api by its id, so its answer names no issue it moved, and the reads
   *   that follow fail (`unconfirmedEnding`); one write made before it is on its way still.
   * - `deleted, in History`: someone deleted it, and a read of History, which lists every closed
   *   sprint of the board, none, shows it gone.
   * - `gone, in a History of MAX_SPRINT_HISTORY closed sprints`: the same, once the board closed
   *   `MAX_SPRINT_HISTORY` other sprints, so History may leave out an older closed one, and tells no
   *   deletion from a close.
   * A deletion sends every issue to the backlog. On the plan, the drop at the bottom of the planned
   * sprint rests on the reorder of api#1 to the bottom of Todo, after api#5, only while the page
   * cannot tell a deletion from a close, which may have rolled api#1 over there; on the board, the
   * drop at the top of Todo always does, as the column holds api#1 whatever its plan.
   */
  const plannedBesideEnded = (
    learnt:
      | "saved deletion its answer left it out of"
      | "deleted, in History"
      | "gone, in a History of MAX_SPRINT_HISTORY closed sprints",
  ): LostCase => {
    const setUp = async () => {
      if (learnt === "saved deletion its answer left it out of") {
        const { client, rollover } = await unconfirmedEnding("deletion", "omit", true)
        return { client, planned: rollover }
      }
      const { client, ok, seed } = await session([
        repo(
          "api",
          API,
          [1, 2, 3, 4, 5].map((n) => issue("api", n)),
        ),
      ])
      const closedBefore = learnt === "deleted, in History" ? 0 : MAX_SPRINT_HISTORY
      await closeSprints(ok, closedBefore)
      const sprint = await addSprint(ok)
      const planned = await addSprint(ok, {
        name: "Sprint 2",
        startsOn: "2026-11-23",
        endsOn: "2026-12-04",
      })
      for (const [number, toSprint] of [
        [1, sprint.id],
        [2, null],
        [5, planned.id],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number,
          repoId: API,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      for (const [number, rank] of [
        [2, "a1"],
        [1, "a2"],
        [5, "a3"],
      ] as const) {
        await seed(API, number, rank)
      }
      await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
      await client.readBoard("default")
      expect(sprintItems(await client.readPlan("default"), sprint.id)).toEqual(["api#1"])
      await ok("/api/sprints/delete", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version + 1,
      })
      const history = await client.readHistory("default")
      expect(history.closed).toHaveLength(closedBefore)
      expect(history.sprints.map(({ id }) => id)).toEqual([planned.id])
      return { client, planned: planned.id }
    }
    const ahead = learnt === "saved deletion its answer left it out of" ? 1 : 0
    const fail = (client: OrgClient) => () =>
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
    return {
      board: {
        rests: true,
        ahead,
        drop: async () => {
          const { client } = await setUp()
          return {
            client,
            fail: fail(client),
            change: () => undefined,
            toEnd: () => client.move("default", toTop("acme/api#3", "todo")),
            drop: () =>
              client.drop("default", {
                key: "acme/api#4",
                toColumn: "todo",
                afterKey: "acme/api#3",
                beforeKey: "acme/api#2",
              }),
            shown: () => column(client.views().boards.get("default")),
            saved: async () => column(await client.fetchBoard("default")),
            between: ["api#3", "api#4", "api#2"],
          }
        },
      },
      plan: {
        rests: learnt === "gone, in a History of MAX_SPRINT_HISTORY closed sprints",
        ahead,
        drop: async () => {
          const { client, planned } = await setUp()
          return {
            client,
            fail: fail(client),
            change: () => undefined,
            toEnd: () =>
              client.place("default", { key: "acme/api#3", toSprint: planned, target: BOTTOM_END }),
            drop: () => {
              client.place("default", {
                key: "acme/api#4",
                toSprint: planned,
                target: { _tag: "Between", afterKey: "acme/api#5", beforeKey: "acme/api#3" },
              })
            },
            shown: () => sprintItems(client.views().plans.get("default"), planned),
            saved: async () => sprintItems(await client.fetchPlan("default"), planned),
            between: ["api#5", "api#4", "api#3"],
          }
        },
      },
    }
  }

  /** A write of the member's that the server refuses as gone (`endSprintOfIssue`). */
  type GoneRefusal = "a rename's 404" | "a placement's 409"
  /** The board of a sprint the server answered gone, and what the page knows of it since. */
  type GoneBoard =
    | "the default board"
    | "another board, which a History read since shows"
    | "another board the page knows nothing more of"

  /** How the page learnt that the sprint holding api#1 ended (`endSprintOfIssue`). */
  type EndedLearnt =
    | "deleted, in History"
    | "the member's saved deletion its answer left it out of"
    | "the member's saved close its answer left it out of"
    | "the member's saved close its answer left it out of, into a rollover History shows deleted"
    | "closed, in History, which names no rollover"
    | `gone, by ${GoneRefusal}, on ${GoneBoard}`

  /**
   * The default board's active sprint holds the open api#1, ranked first of the list the drops go
   * to at `end` "top" and last at "bottom", whose other issue is api#2: the backlog, or for the
   * member's close into its planned sprint, that rollover. api#3 and api#4 are New, all in Todo.
   * The page reads the board and its plan, which lists api#1 in the sprint; then the sprint ends,
   * and the page learns it as `learnt` says, with no read since that lists api#1, so the cached
   * plan read still lists it in the sprint (`list` is the list the drops go to):
   * - `deleted, in History`: someone deleted it, and History, which lists every closed sprint of the
   *   board, none, leaves it out: a deletion, which sent api#1 to the backlog.
   * - `the member's saved deletion its answer left it out of`, and `… close …`: the member's ending
   *   is saved while Forgejo answers 404 to its read of api, by its id for a deletion and its name
   *   for a close, so its answer names no issue it moved, and the reads that follow fail. The
   *   deletion sent api#1 to the backlog; the close rolled it over, as it rolls over every issue its
   *   answer does not name.
   * - `… into a rollover History shows deleted`: the same close, while api#2 is in the backlog;
   *   then someone deletes the rollover, and History, which lists the one closed sprint, leaves it
   *   out. api#1 went to the rollover, and from there to the backlog, three list changes on.
   * - `closed, in History, which names no rollover`: someone closed it into the planned sprint, and
   *   History lists it closed, which tells no rollover, so api#1 may be in the backlog, where the
   *   drops go, or the planned sprint, where it is.
   * - `gone, by …, on …`: the member renames the sprint, or puts api#5, New in Review, in it;
   *   someone deletes the sprint, which sent api#1 to the backlog; the server refuses the member's
   *   write as `sprint_not_found`, and the reads that follow fail. The sprint is the default
   *   board's, which no one deletes, so it was deleted; or of the board Other, which reads api,
   *   whose History, read since, lists `MAX_SPRINT_HISTORY` closed sprints, so tells no deletion
   *   from a close, but shows Other outlived the refusal, so it was deleted; or of Other with no
   *   read since, so the page cannot tell a deletion from a close and Other's deletion, which sent
   *   api#1 to the backlog at a count of list changes it cannot tell: api#2 is then in the planned
   *   sprint, where the drops go, which took no issue of the gone sprint, whichever way it ended.
   */
  const endSprintOfIssue = async (learnt: EndedLearnt, end: "top" | "bottom") => {
    const close = learnt.startsWith("the member's saved close")
    const deleted = learnt.endsWith("History shows deleted")
    const gone = learnt.startsWith("gone, by ")
    let [down, downNext, hidden, hideNext] = [false, false, false, false]
    const { client, ok, seed, boardOver } = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4].map((n) => issue("api", n)).concat(gone ? [issue("api", 5, REVIEW)] : []),
        ),
      ],
      // A deletion reads api by its id, and a close by its name.
      (_, path) =>
        hidden && (path === `/api/v1/repositories/${API}` || path === "/api/v1/repos/acme/api")
          ? Response.json({ message: "not found" }, { status: 404 })
          : down
            ? Response.json({ message: "unavailable" }, { status: 503 })
            : undefined,
      {
        sending: () => {
          ;[hidden, hideNext] = [hideNext, false]
        },
        answered: () => {
          ;[down, downNext, hidden] = [downNext, false, false]
        },
      },
    )
    const board =
      !gone || learnt.endsWith("the default board") ? "default" : await boardOver("Other", ["api"])
    const shownSince = learnt.endsWith("a History read since shows")
    const unknownGone = learnt.endsWith("the page knows nothing more of")
    if (shownSince) await closeSprints(ok, MAX_SPRINT_HISTORY, board)
    const sprint = await addSprint(ok, FIELDS, board)
    const planned = await addSprint(
      ok,
      { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
      board,
    )
    const list = (close && !deleted) || unknownGone ? planned.id : null
    for (const [number, toSprint] of [
      [1, sprint.id],
      [2, list],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    await seed(API, end === "top" ? 1 : 2, "a1")
    await seed(API, end === "top" ? 2 : 1, "a2")
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    await client.readBoard(board)
    expect(sprintItems(await client.readPlan(board), sprint.id)).toEqual(["api#1"])
    const request = { org: "acme", sprint: sprint.id, version: sprint.version + 1 }
    if (gone) {
      const renames = learnt.includes("a rename's 404")
      if (renames) {
        client.changeSprint(board, sprint.id, {
          name: "Renamed",
          startsOn: sprint.startsOn,
          endsOn: sprint.endsOn,
        })
      } else client.place(board, { key: "acme/api#5", toSprint: sprint.id, target: BOTTOM_END })
      await ok("/api/sprints/delete", request)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: renames ? 404 : 409, code: "sprint_not_found" },
      })
      down = true
      await expect(client.readPlan(board)).rejects.toThrow()
      down = false
      if (shownSince) {
        const history = await client.readHistory(board)
        expect(history.closed).toHaveLength(MAX_SPRINT_HISTORY)
        expect(history.sprints.map(({ id }) => id)).toEqual([planned.id])
      }
    } else if (learnt === "deleted, in History") {
      await ok("/api/sprints/delete", request)
      const history = await client.readHistory("default")
      expect(history.closed).toHaveLength(0)
      expect(history.sprints.map(({ id }) => id)).toEqual([planned.id])
    } else if (learnt === "closed, in History, which names no rollover") {
      await ok("/api/sprints/close", { ...request, rollover: planned.id })
      const history = await client.readHistory("default")
      expect(history.closed.map(({ id }) => id)).toEqual([sprint.id])
    } else {
      client.changeSprint("default", sprint.id, close ? { rollover: planned.id } : "SprintDelete")
      ;[downNext, hideNext] = [true, true]
      expect(await client.step()).toMatchObject(fulfilled)
      down = false
      if (deleted) {
        await ok("/api/sprints/delete", {
          org: "acme",
          sprint: planned.id,
          version: planned.version,
        })
        const history = await client.readHistory("default")
        expect(history.closed.map(({ id }) => id)).toEqual([sprint.id])
        expect(history.sprints).toEqual([])
      }
    }
    // The cached plan read still lists api#1 in the sprint.
    const cached = client.queryClient.getQueryData<Plan>(planQueryKey("acme", board))
    const kept = cached?.items.find((item) => item.key === "acme/api#1")
    expect(kept?.plan?.sprint).toBe(sprint.id)
    return { client, list, board }
  }

  /**
   * The sprint of api#1 ends, as `setUp` makes it, which answers the board the drops go on and the
   * list they go to there. Then api#1's reorder on that board fails: to the bottom of Todo at "top",
   * and to its top at "bottom". The write to the end takes api#3 to that end of Todo or the list,
   * and the drop puts api#4 between api#3 and api#2. The drop on the board rests on the reorder, as
   * the column holds api#1 whatever its plan, and the one on the plan does as `planRests` says.
   */
  const endedIssue = (
    setUp: () => Promise<{
      readonly client: OrgClient
      readonly list: number | null
      readonly board: string
    }>,
    end: "top" | "bottom",
    planRests: boolean,
  ): LostCase => {
    const fail = (client: OrgClient, board: string) => () =>
      client.move(
        board,
        end === "top"
          ? { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END }
          : toTop("acme/api#1", "todo"),
      )
    const [afterKey, beforeKey] =
      end === "top" ? ["acme/api#3", "acme/api#2"] : ["acme/api#2", "acme/api#3"]
    const between = [short(afterKey), "api#4", short(beforeKey)] as const
    return {
      board: {
        rests: true,
        drop: async () => {
          const { client, board } = await setUp()
          return {
            client,
            fail: fail(client, board),
            change: () => undefined,
            toEnd: () =>
              client.move(board, {
                key: "acme/api#3",
                toColumn: "todo",
                target: end === "top" ? TOP_END : BOTTOM_END,
              }),
            drop: () =>
              client.drop(board, { key: "acme/api#4", toColumn: "todo", afterKey, beforeKey }),
            shown: () => column(client.views().boards.get(board)),
            saved: async () => column(await client.fetchBoard(board)),
            between,
          }
        },
      },
      plan: {
        rests: planRests,
        drop: async () => {
          const { client, list, board } = await setUp()
          const listOf = (plan: ShownPlan | undefined) =>
            list === null ? backlogOf(plan) : sprintItems(plan, list)
          return {
            client,
            fail: fail(client, board),
            change: () => undefined,
            toEnd: () =>
              client.place(board, {
                key: "acme/api#3",
                toSprint: list,
                target: end === "top" ? TOP_END : BOTTOM_END,
              }),
            drop: () => {
              client.place(board, {
                key: "acme/api#4",
                toSprint: list,
                target: { _tag: "Between", afterKey, beforeKey },
              })
            },
            shown: () => listOf(client.views().plans.get(board)),
            saved: async () => listOf(await client.fetchPlan(board)),
            between,
          }
        },
      },
    }
  }

  /**
   * The sprint of api#1 ends as `learnt` says (`endSprintOfIssue`), and the drops go on its board
   * (`endedIssue`). The list holds api#1, or may, so the drop there rests on the reorder; but the
   * planned sprint of a board that a gone sprint, whose board the page knows nothing more of, ended
   * on, which took no issue of it.
   */
  const endedSprintIssue = (learnt: EndedLearnt, end: "top" | "bottom"): LostCase =>
    endedIssue(
      () => endSprintOfIssue(learnt, end),
      end,
      !learnt.endsWith("the page knows nothing more of"),
    )

  /** How the page learns that the sprint of the board Other that holds api#1 ended (`endedOnOther`). */
  type OtherEnded =
    | "the server refused the member's rename of the sprint as 404 sprint_not_found"
    | "the server refused the member's placement into the sprint as 409 sprint_not_found"
    | "the server refused the member's settings save of Other as 404 board_not_found"
    | "the server refused the member's move on Other as 404 board_not_found"
    | "Other's plan read answered 404 board_not_found"
    | "Other's History read answered 404 board_not_found"
    | "Other's History read answered 404 board_not_found, as Other's deletion landed while it read Other's sprints"
    | "the server saved the member's deletion of Other"

  /** Each way the page learns the end of Other's sprint, and whether Other stays. */
  const OTHER_ENDED: ReadonlyArray<OtherEnded> = [
    "the server refused the member's rename of the sprint as 404 sprint_not_found",
    "the server refused the member's placement into the sprint as 409 sprint_not_found",
    "the server refused the member's settings save of Other as 404 board_not_found",
    "the server refused the member's move on Other as 404 board_not_found",
    "Other's plan read answered 404 board_not_found",
    "Other's History read answered 404 board_not_found",
    "Other's History read answered 404 board_not_found, as Other's deletion landed while it read Other's sprints",
    "the server saved the member's deletion of Other",
  ]

  /**
   * The board Other reads api, as the default board does. Other's active sprint holds the open
   * api#1, ranked before api#2 in the backlog at `end` "top" and after it at "bottom", and its
   * planned sprint holds nothing; api#3 and api#4 are New in Todo, and api#5 New in Review. The
   * page reads both boards and their plans, and the default board's plan lists api#1 in Other's
   * sprint. Then someone ends the sprint: deletes it, which returns api#1 to the backlog one list
   * change on, or, `via` "a rollover", closes it into the planned sprint and deletes that one, two
   * list changes on. Someone deletes Other after, which the server takes only once it has no open
   * sprint, so the planned one goes first; but, after a deletion, not when the page learns the end
   * from a refusal of `sprint_not_found`, nor when the member deletes Other, and, when Other's
   * History read races it, while that read reads Other's sprints. The page learns it as `learnt`
   * says, and no read of Other answers since, so the cached plan read of the default board still
   * lists api#1 in the sprint.
   */
  const endedOnOther = async (
    learnt: OtherEnded,
    via: "a deletion" | "a rollover",
    end: "top" | "bottom" = "top",
  ) => {
    let down = false
    const d1 = historyRaceD1(env.DB)
    const { client, ok, seed, boardOver } = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4].map((n) => issue("api", n)).concat([issue("api", 5, REVIEW)]),
        ),
      ],
      () => (down ? Response.json({ message: "unavailable" }, { status: 503 }) : undefined),
      {},
      { DB: d1.db },
    )
    const other = await boardOver("Other", ["api"])
    const sprint = await addSprint(ok, FIELDS, other)
    const planned = await addSprint(
      ok,
      { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
      other,
    )
    for (const [number, board, toSprint] of [
      [1, other, sprint.id],
      [2, "default", null],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    await seed(API, end === "top" ? 1 : 2, "a1")
    await seed(API, end === "top" ? 2 : 1, "a2")
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    for (const board of ["default", other]) {
      await client.readBoard(board)
      await client.readPlan(board)
    }
    const cachedSprint = () =>
      client.queryClient
        .getQueryData<Plan>(planQueryKey("acme", "default"))
        ?.items.find((item) => item.key === "acme/api#1")?.plan?.sprint
    expect(cachedSprint()).toBe(sprint.id)
    const active = { org: "acme", sprint: sprint.id, version: sprint.version + 1 }
    if (via === "a deletion") await ok("/api/sprints/delete", active)
    else {
      await ok("/api/sprints/close", { ...active, rollover: planned.id })
      await ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version })
    }
    // Other goes only once it has no open sprint, so its planned one goes first.
    const otherGoes =
      via === "a rollover" ||
      !(learnt.includes("sprint_not_found") || learnt.startsWith("the server saved"))
    if (via === "a deletion" && !learnt.includes("sprint_not_found")) {
      await ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version })
    }
    const deleteOther = () => ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    const raced = learnt.endsWith("while it read Other's sprints")
    if (otherGoes && !raced) await deleteOther()
    const refused = (status: number, code: string) => ({
      status: "rejected",
      reason: { status, code },
    })
    if (learnt.includes("rename")) {
      client.changeSprint(other, sprint.id, {
        name: "Renamed",
        startsOn: sprint.startsOn,
        endsOn: sprint.endsOn,
      })
      expect(await client.step()).toMatchObject(refused(404, "sprint_not_found"))
    } else if (learnt.includes("placement")) {
      client.place(other, { key: "acme/api#5", toSprint: sprint.id, target: BOTTOM_END })
      expect(await client.step()).toMatchObject(refused(409, "sprint_not_found"))
    } else if (learnt.includes("settings save")) {
      client.saveSettings(other, { hidden: [REVIEW] })
      expect(await client.step()).toMatchObject(refused(404, "board_not_found"))
    } else if (learnt.includes("move")) {
      client.move(other, { key: "acme/api#4", toColumn: "todo", target: TOP_END })
      expect(await client.step()).toMatchObject(refused(404, "board_not_found"))
    } else if (learnt.includes("plan read")) {
      await client.open({ kind: "plan", board: other })
      await client.landAll()
      const read = client.queryClient.getQueryState(planQueryKey("acme", other))
      expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
    } else if (learnt.includes("History read")) {
      if (raced) {
        d1.race("before", async () => {
          await deleteOther()
        })
      }
      await client.open({ kind: "history", board: other })
      await client.landAll()
      expect(d1.raced()).toBe(raced)
      const read = client.queryClient.getQueryState(historyQueryKey("acme", other))
      expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
    } else {
      client.deleteBoard(other)
      expect(await client.step()).toMatchObject(fulfilled)
    }
    // No read of Other answers since: one of a board that stays fails.
    down = true
    await expect(client.readPlan(other)).rejects.toThrow()
    down = false
    expect(cachedSprint()).toBe(sprint.id)
    return { client }
  }

  /**
   * Other's sprint that holds api#1 ends, and the page learns it as `learnt` says (`endedOnOther`).
   * The drops go on the default board, and to its backlog, which holds api#1 whichever way the
   * sprint ended, so the drop there rests on the reorder too (`endedIssue`).
   */
  const otherEndedIssue = (learnt: OtherEnded, end: "top" | "bottom"): LostCase =>
    endedIssue(
      async () => ({
        // A History read races Other's deletion once a rollover ended the sprint, two list changes on.
        ...(await endedOnOther(
          learnt,
          learnt.endsWith("while it read Other's sprints") ? "a rollover" : "a deletion",
          end,
        )),
        list: null,
        board: "default",
      }),
      end,
      true,
    )

  const LOST: Record<string, LostCase> = {
    "a close whose answer was lost rolls over only by ending the sprint whose window alone lists that closed issue":
      windowOnlyOfClose,
    "a close whose answer was lost never rolls over once the member's saved deletion of its rollover is followed by a read showing the sprint still active":
      closeIntoDeleted("saved", true),
    "a close whose answer was lost may have rolled over before the member's saved deletion of its rollover, with no read since":
      closeIntoDeleted("saved", false),
    "a close whose answer was lost never rolls over once the member's deletion of its rollover lost its answer after it reached the server, and the read the page makes then shows the rollover gone and the sprint still active":
      closeIntoDeleted("lost", false),
    "a close whose answer was lost may have rolled over before someone deleted its rollover, which the member's deletion of it, whose answer was lost, did not, and which a refusal since showed, with no read since":
      closeIntoDeleted("lost, then deleted", false),
    "a close whose answer was lost never rolls over once someone deleted its rollover, which the member's deletion of it, whose answer was lost, did not, and which a refusal since showed, and a read since shows the sprint still active":
      closeIntoDeleted("lost, then deleted", true),
    "a close whose answer was lost may still roll over once the member's deletion of its rollover was refused, though a read since shows the sprint still active":
      closeIntoDeleted("refused below 500", true),
    "a close whose answer was lost may still roll over once the member's deletion of its rollover was refused, with no read since":
      closeIntoDeleted("refused below 500", false),
    "a move whose answer was lost, before it reached the server, may have closed, so the server refuses the queued move from Todo there":
      movedFromLeftColumn(false),
    "a move whose answer was lost closed, after it reached the server, so the server takes the queued move from Done":
      movedFromLeftColumn(true),
    "a placement whose answer was lost, from the backlog at no list change, may still take while placements of it since, on their way, leave it there at no list change":
      placedSinceLost(false),
    "a placement whose answer was lost, from the backlog at no list change, never takes once placements of it since, on their way, leave it there two list changes on":
      placedSinceLost(true),
    "a placement whose answer was lost put into a sprint someone deleted since, which a read of a board since showed it never did, before that board answered 404":
      placedIntoGoneSeenOnGoneBoard(true),
    "a placement whose answer was lost may have put into a sprint someone deleted since, which no read since lists, before a board read before answered 404":
      placedIntoGoneSeenOnGoneBoard(false),
    "a start whose answer was lost may make active, with no other sprint of the board active, and whose window alone lists that closed issue":
      startLostBeside(false),
    "a start whose answer was lost never makes active while another sprint of the board is active, and whose window alone lists that closed issue":
      startLostBeside(true),
    "a placement whose answer was lost put into a sprint the member deleted since, which a read of the plan since shows it never did":
      placedIntoGone("never"),
    "a placement whose answer was lost put into a sprint someone deleted since, which only History read since shows deleted, as it lists every closed sprint of the board and not that one":
      placedIntoGone("deleted, in History"),
    "a placement whose answer was lost may have put into a sprint someone deleted since, which only History read since shows gone, as it lists MAX_SPRINT_HISTORY closed sprints and tells no deletion from a close":
      placedIntoGone("unknown"),
    "a placement whose answer was lost put into a sprint someone deleted since, which the one read of the plan since, sent before the page knew it gone, shows gone and that it never did":
      placedIntoGone("in the read that shows it gone"),
    "a placement whose answer was lost put into a sprint the member deleted since, which a read of the plan since shows it did":
      placedIntoGone("applied"),
    "a close on its way, made before the reopen of that closed issue on another board, rolls over, as its board no longer reads the issue's repository":
      closedOfUnreadRepo(false),
    "a close on its way, made before the reopen of that closed issue on another board, may finish to the backlog, as its board still reads the issue's repository":
      closedOfUnreadRepo(true),
    "a saved close, made before the reopen of that closed issue on another board, rolled over, as its answer did not name it, and its board no longer reads the issue's repository":
      closedOfUnreadRepo(false, "saved"),
    "a saved close, made before the reopen of that closed issue on another board, finished to the backlog, as its answer named it, and its board still reads the issue's repository":
      closedOfUnreadRepo(true, "saved"),
    "a saved deletion of its sprint, whose answer left it out, sent to the backlog, not to the board's planned sprint":
      plannedBesideEnded("saved deletion its answer left it out of"),
    "a deletion of its sprint, which only History read since shows, as it lists every closed sprint of the board and not that one, sent to the backlog, not to the board's planned sprint":
      plannedBesideEnded("deleted, in History"),
    "an end of its sprint, which only History read since shows, as it lists MAX_SPRINT_HISTORY closed sprints and tells no deletion from a close, may have rolled over to the board's planned sprint":
      plannedBesideEnded("gone, in a History of MAX_SPRINT_HISTORY closed sprints"),
    "a close of its sprint that History lists, beside the member's close of it into one planned sprint whose answer was lost, which tells nothing of how it ended, may have sent it to the backlog, though someone closed it into another":
      lostCloseOfClosed,
    ...Object.fromEntries(
      (
        [
          ["deleted, in History", "a deletion of its sprint, which only History read since shows"],
          [
            "the member's saved deletion its answer left it out of",
            "the member's saved deletion of its sprint, whose answer left it out",
          ],
          [
            "the member's saved close its answer left it out of",
            "the member's saved close of its sprint, whose answer left it out, so rolled it over",
          ],
          [
            "the member's saved close its answer left it out of, into a rollover History shows deleted",
            "the member's saved close of its sprint, whose answer left it out, rolled it over, and the rollover's deletion, which only History read since shows,",
          ],
          [
            "closed, in History, which names no rollover",
            "someone's close of its sprint into the planned one, which only History read since shows, naming no rollover, so may have",
          ],
          ...(["a rename's 404", "a placement's 409"] as const).flatMap((refusal) => {
            const shows =
              refusal === "a rename's 404"
                ? "the server's 404 to the member's rename of it"
                : "the server's 409 to the member's placement into it"
            return [
              [
                `gone, by ${refusal}, on the default board`,
                `a deletion of its sprint on the default board, which no one deletes, which only ${shows}, sprint_not_found, shows,`,
              ],
              [
                `gone, by ${refusal}, on another board, which a History read since shows`,
                `a deletion of its sprint on another board, which only ${shows}, sprint_not_found, shows, as History read since, of MAX_SPRINT_HISTORY closed sprints, shows the board outlived it,`,
              ],
              [
                `gone, by ${refusal}, on another board the page knows nothing more of`,
                `an end of its sprint on another board, which only ${shows}, sprint_not_found, shows, with nothing since of the board, which may have closed it before its own deletion, so may have`,
              ],
            ] as const
          }),
        ] as const
      ).flatMap(([learnt, says]) =>
        (["top", "bottom"] as const).map((end) => [
          `${says} sent to the list whose ${end} a New issue goes to, while the cached plan read still lists it in the sprint`,
          endedSprintIssue(learnt, end),
        ]),
      ),
    ),
    ...Object.fromEntries(
      OTHER_ENDED.flatMap((learnt) =>
        (["top", "bottom"] as const).map((end) => [
          `an end of its sprint on another board sent to the default board's backlog, whose ${end} a New issue goes to, once ${learnt}, while the cached plan read still lists it in the sprint`,
          otherEndedIssue(learnt, end),
        ]),
      ),
    ),
  }

  describe.each(Object.keys(LOST))(
    "a drop beside an issue at an end of a list once a reorder failed of an issue that %s",
    (kind) => {
      const lists = LOST[kind] as LostCase
      const cases = (["board", "plan"] as const).flatMap((list) =>
        (["refused below 500", "saved"] as const).map(
          (reorder) => [list, reorder, lists[list].rests] as const,
        ),
      )
      it.each(cases)(
        "on the %s, shows where the server puts it, and is sent only when nothing it rests on failed, once the reorder was %s (rests on it: %s)",
        async (list, reorder, rests) => {
          const drop = await lists[list].drop()
          const { client } = drop
          const failed = drop.fail()
          const toEnd = drop.toEnd()
          drop.drop()
          const shows = (shown: ReadonlyArray<string>) =>
            shown.join(" ").includes(drop.between.join(" "))
          expect(drop.shown()).toSatisfy(shows)
          for (let each = 0; each < (lists[list].ahead ?? 0); each += 1) {
            expect(await client.step()).toMatchObject(fulfilled)
          }
          expect(await client[reorder === "saved" ? "step" : "refuse"]()).toMatchObject(
            reorder === "saved" ? fulfilled : REJECTED,
          )
          const sent = reorder === "saved" || !rests
          expect(shows(drop.shown())).toBe(sent)
          const where = drop.shown()
          expect(await client.step()).toMatchObject(fulfilled)
          expect(await client.step()).toMatchObject(
            sent
              ? fulfilled
              : {
                  status: "rejected",
                  reason: { neighbour: failed, outcome: "failed", end: toEnd },
                },
          )
          expect(await drop.saved()).toEqual(where)
        },
      )
    },
  )

  it.each(["board", "plan"] as const)(
    "shows a New issue at the top of the backlog above an issue that a deletion History shows returned there, though the cached plan read still lists it in the sprint, and a drop on the %s beside both where the server puts it",
    async (view) => {
      // The active sprint holds the open api#1, ranked before api#2 in the backlog; api#3 and api#4
      // are New, all in Todo. The page reads the board and its plan.
      const { client, ok, seed } = await session([
        repo(
          "api",
          API,
          [1, 2, 3, 4].map((n) => issue("api", n)),
        ),
      ])
      const sprint = await addSprint(ok)
      for (const [number, toSprint] of [
        [1, sprint.id],
        [2, null],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number,
          repoId: API,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      await seed(API, 1, "a1")
      await seed(API, 2, "a2")
      await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
      await client.readBoard("default")
      expect(sprintItems(await client.readPlan("default"), sprint.id)).toEqual(["api#1"])
      // Someone deletes the sprint, and History, which lists every closed sprint of the board,
      // none, leaves it out: the server returned api#1 to the backlog, first, one list change on.
      await ok("/api/sprints/delete", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version + 1,
      })
      expect((await client.readHistory("default")).closed).toHaveLength(0)
      const plan = client.views().plans.get("default")
      expect(backlogOf(plan)).toEqual(["api#1", "api#2"])
      expect(plan === undefined ? undefined : planLists(plan).elsewhere).toBe(0)
      expect(plan?.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject({
        sprint: null,
        listChanges: 2,
      })

      // api#3 goes to the top of the backlog, so above api#1.
      client.place("default", { key: "acme/api#3", toSprint: null, target: TOP_END })
      const placed = ["api#3", "api#1", "api#2"]
      expect(backlogOf(client.views().plans.get("default"))).toEqual(placed)
      expect(column(client.views().boards.get("default"))).toEqual([...placed, "api#4"])
      // api#4 goes between api#3 and api#1, as the page shows them.
      if (view === "board") {
        client.drop("default", {
          key: "acme/api#4",
          toColumn: "todo",
          afterKey: "acme/api#3",
          beforeKey: "acme/api#1",
        })
      } else {
        client.place("default", {
          key: "acme/api#4",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#1" },
        })
      }
      const shown = ["api#3", "api#4", "api#1", "api#2"]
      expect(backlogOf(client.views().plans.get("default"))).toEqual(shown)
      expect(column(client.views().boards.get("default"))).toEqual(shown)

      expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
      expect(backlogOf(await client.fetchPlan("default"))).toEqual(shown)
      expect(column(await client.fetchBoard("default"))).toEqual(shown)
    },
  )

  it.each(
    (["a rename of it, 404", "a placement into it, 409"] as const).flatMap((refused) =>
      (["board", "plan"] as const).map((view) => [refused, view] as const),
    ),
  )(
    "shows a New issue at the top of the backlog above an issue that a deletion returned there, once the server refused %s sprint_not_found on the default board, which no one deletes, while the reads since failed, and a drop on the %s beside both, which rests on nothing that failed, is sent and lands where the server puts it",
    async (refused, view) => {
      // The active sprint of the default board holds the open api#1, ranked before api#2 in the
      // backlog; api#3 and api#4 are New in Todo, and api#5 New in Review. The page reads the board
      // and its plan.
      let down = false
      const { client, ok, seed } = await session(
        [
          repo(
            "api",
            API,
            [1, 2, 3, 4].map((n) => issue("api", n)).concat([issue("api", 5, REVIEW)]),
          ),
        ],
        () => (down ? Response.json({ message: "unavailable" }, { status: 503 }) : undefined),
      )
      const sprint = await addSprint(ok)
      for (const [number, toSprint] of [
        [1, sprint.id],
        [2, null],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number,
          repoId: API,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      await seed(API, 1, "a1")
      await seed(API, 2, "a2")
      await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
      await client.readBoard("default")
      expect(sprintItems(await client.readPlan("default"), sprint.id)).toEqual(["api#1"])

      // The member's rename of the sprint, or placement of api#5 into it, goes on its way; someone
      // deletes the sprint, which returns api#1 to the backlog, first, one list change on; the
      // server refuses the member's write as gone, and the reads since fail.
      if (refused === "a rename of it, 404") {
        client.changeSprint("default", sprint.id, {
          name: "Renamed",
          startsOn: sprint.startsOn,
          endsOn: sprint.endsOn,
        })
      } else client.place("default", { key: "acme/api#5", toSprint: sprint.id, target: BOTTOM_END })
      await ok("/api/sprints/delete", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version + 1,
      })
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: {
          status: refused === "a rename of it, 404" ? 404 : 409,
          code: "sprint_not_found",
        },
      })
      down = true
      await expect(client.readPlan("default")).rejects.toThrow()
      await expect(client.readBoard("default")).rejects.toThrow()
      down = false
      const cached = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
      expect(cached?.items.find((item) => item.key === "acme/api#1")?.plan?.sprint).toBe(sprint.id)
      const plan = client.views().plans.get("default")
      expect(backlogOf(plan)).toEqual(["api#1", "api#2"])
      expect(plan === undefined ? undefined : planLists(plan).elsewhere).toBe(0)
      expect(plan?.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject({
        sprint: null,
        listChanges: 2,
      })

      // api#3 goes to the top of the backlog, so above api#1, as the server puts it.
      client.place("default", { key: "acme/api#3", toSprint: null, target: TOP_END })
      const placed = ["api#3", "api#1", "api#2"]
      expect(backlogOf(client.views().plans.get("default"))).toEqual(placed)
      expect(column(client.views().boards.get("default"))).toEqual([...placed, "api#4"])
      // api#4 goes between api#3 and api#1, as the page shows them.
      if (view === "board") {
        client.drop("default", {
          key: "acme/api#4",
          toColumn: "todo",
          afterKey: "acme/api#3",
          beforeKey: "acme/api#1",
        })
      } else {
        client.place("default", {
          key: "acme/api#4",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#1" },
        })
      }
      const shown = ["api#3", "api#4", "api#1", "api#2"]
      expect(backlogOf(client.views().plans.get("default"))).toEqual(shown)
      expect(column(client.views().boards.get("default"))).toEqual(shown)

      expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
      expect(backlogOf(await client.fetchPlan("default"))).toEqual(shown)
      expect(column(await client.fetchBoard("default"))).toEqual(shown)
    },
  )

  it.each(
    OTHER_ENDED.flatMap((learnt) =>
      (["board", "plan"] as const).map((view) => [learnt, view] as const),
    ),
  )(
    "shows a New issue at the top of the default board's backlog above an issue an end of another board's sprint returned there, once %s, though the cached plan read still lists it in the sprint, and a drop on the %s beside both, which rests on nothing that failed, is sent and lands where the server puts it",
    async (learnt, view) => {
      const { client } = await endedOnOther(learnt, "a deletion")
      // api#1 is in the backlog, ahead of api#2, at a count of list changes the page may not know.
      const plan = client.views().plans.get("default")
      expect(backlogOf(plan)).toEqual(["api#1", "api#2"])
      expect(plan === undefined ? undefined : planLists(plan).elsewhere).toBe(0)

      // api#3 goes to the top of the backlog, so above api#1, as the server puts it.
      client.place("default", { key: "acme/api#3", toSprint: null, target: TOP_END })
      const placed = ["api#3", "api#1", "api#2"]
      expect(backlogOf(client.views().plans.get("default"))).toEqual(placed)
      expect(column(client.views().boards.get("default"))).toEqual([...placed, "api#4"])
      // api#4 goes between api#3 and api#1, as the page shows them.
      if (view === "board") {
        client.drop("default", {
          key: "acme/api#4",
          toColumn: "todo",
          afterKey: "acme/api#3",
          beforeKey: "acme/api#1",
        })
      } else {
        client.place("default", {
          key: "acme/api#4",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#1" },
        })
      }
      const shown = ["api#3", "api#4", "api#1", "api#2"]
      expect(backlogOf(client.views().plans.get("default"))).toEqual(shown)
      expect(column(client.views().boards.get("default"))).toEqual(shown)

      expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
      expect(backlogOf(await client.fetchPlan("default"))).toEqual(shown)
      expect(column(await client.fetchBoard("default"))).toEqual(shown)
    },
  )

  it.each(
    OTHER_ENDED.flatMap((learnt) =>
      (["a deletion", "a rollover"] as const)
        .filter(
          (via) =>
            via === "a deletion" ||
            !(learnt.includes("409 sprint_not_found") || learnt.startsWith("the server saved")),
        )
        .map((via) => [learnt, via] as const),
    ),
  )(
    "places an issue the cached plan read still lists in another board's sprint from the backlog, where the end sent it, once %s, after %s, which the server takes whatever its count of list changes",
    async (learnt, via) => {
      const { client } = await endedOnOther(learnt, via)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
      client.place("default", { key: "acme/api#1", toSprint: null, target: BOTTOM_END })
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#2", "api#1"])
      expect(await client.settle()).toMatchObject([fulfilled])
      const saved = await client.fetchPlan("default")
      expect(backlogOf(saved)).toEqual(["api#2", "api#1"])
      expect(saved.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject({
        sprint: null,
        listChanges: via === "a deletion" ? 2 : 3,
      })
    },
  )

  it.each([
    ["deleted, in History", 2],
    ["the member's saved deletion its answer left it out of", 2],
    ["the member's saved close its answer left it out of", 2],
    [
      "the member's saved close its answer left it out of, into a rollover History shows deleted",
      3,
    ],
  ] as const)(
    "places an issue the cached plan read still lists in its sprint from where the end the page knows sent it, once %s, which the server takes",
    async (learnt, listChanges) => {
      const { client, list } = await endSprintOfIssue(learnt, "top")
      const listOf = (plan: ShownPlan | undefined) =>
        list === null ? backlogOf(plan) : sprintItems(plan, list)
      // api#1 shows where each end sent it, one list change on for each.
      const plan = client.views().plans.get("default")
      expect(listOf(plan)).toEqual(["api#1", "api#2"])
      expect(plan?.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject({
        sprint: list,
        listChanges,
      })

      const placed = client.place("default", {
        key: "acme/api#1",
        toSprint: list,
        target: BOTTOM_END,
      })
      expect(placed.from).toEqual([{ sprint: list, listChanges }])
      expect(listOf(client.views().plans.get("default"))).toEqual(["api#2", "api#1"])
      expect(await client.step()).toMatchObject(fulfilled)
      expect(listOf(await client.fetchPlan("default"))).toEqual(["api#2", "api#1"])
    },
  )

  it("places an issue a deletion History shows returned to the backlog from there, once an earlier placement of it on its way was refused", async () => {
    const { client } = await endSprintOfIssue("deleted, in History", "top")
    // Offline, api#1 goes to the bottom of the backlog, and then to its top. The later placement
    // names the lists the earlier one may leave api#1 in, from where the newest read has it now.
    client.place("default", { key: "acme/api#1", toSprint: null, target: BOTTOM_END })
    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

    // The earlier one is not saved, so api#1 is where the deletion sent it, two list changes on.
    expect(await client.refuse()).toMatchObject(REJECTED)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [{ sprint: null, listChanges: 2 }] })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#1", "api#2"])
  })

  it.each([true, false])(
    "is sent beside an issue at the top of the backlog, once a reorder failed of an open issue of the active sprint whose close into the planned one, on its way, lost its answer, only when the page knew, as the member made the drop, that the planned one was gone (%s), as the server then rolls nothing over",
    async (goneFirst) => {
      // The active sprint's close into the emptied planned one goes on its way. Then someone deletes
      // the planned one, which a read of the plan shows, or the member's deletion of it goes on its
      // way after the close.
      const fixture = await emptyRollover(await sprintsToEnd())
      const { client, ok, active, rollover } = fixture
      const planned = (await client.fetchPlan("default")).sprints.find(({ id }) => id === rollover)
      client.changeSprint("default", active, { rollover })
      if (goneFirst) {
        await ok("/api/sprints/delete", {
          org: "acme",
          sprint: rollover,
          version: planned?.version,
        })
        const plan = await client.readPlan("default")
        expect(plan.sprints.map(({ id }) => id)).toEqual([active])
      } else client.changeSprint("default", rollover, "SprintDelete")
      // api#5's reorder to the bottom of Todo; api#6 to the top of the backlog, and api#10 between
      // it and api#9.
      const fail = () =>
        client.move("default", { key: "acme/api#5", toColumn: "todo", target: BOTTOM_END })
      const drop = listDrop(fixture, "SprintDelete", fail, null, ["api#6", "api#10", "api#9"])
      const failed = drop.fail()
      const toEnd = drop.toEnd()
      drop.drop()
      const shows = (shown: ReadonlyArray<string>) =>
        shown.join(" ").includes(drop.between.join(" "))
      expect(drop.shown()).toSatisfy(shows)
      // Once the page knows the planned sprint is gone, it does not send the close, which the server
      // refuses (`knownSprintRefusal`); otherwise the close reaches the server, which saves it, and
      // a gateway loses its answer.
      if (goneFirst) {
        expect(await client.lose()).toMatchObject({
          status: "rejected",
          reason: expect.any(SprintRolloverLeft),
        })
        expect(client.sent.some(({ path }) => path === "/api/sprints/close")).toBe(false)
      } else {
        expect(await client.lose()).toMatchObject(REJECTED)
        expect(client.lostAnswers.at(-1)).toMatchObject({ path: "/api/sprints/close", status: 200 })
        expect(await client.step()).toMatchObject(fulfilled)
      }
      expect(await client.refuse()).toMatchObject(REJECTED)
      // Once the page knew the planned sprint was gone, the close could roll api#5 over nowhere, so
      // the drop rests on its reorder in no way; otherwise the close may have rolled api#5 over, and
      // the deletion sent it on to the backlog.
      expect(shows(drop.shown())).toBe(goneFirst)
      const where = drop.shown()
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(
        goneFirst
          ? fulfilled
          : { status: "rejected", reason: { neighbour: failed, outcome: "failed", end: toEnd } },
      )
      expect(await drop.saved()).toEqual(where)
    },
  )

  it.each(["saved", "refused below 500"] as const)(
    "is sent beside an issue at the top of the rollover only when nothing it rests on failed, once a placement into the active sprint of an issue whose placement into the rollover lost its answer was %s, and its reorder failed",
    async (intoActive) => {
      // A gateway loses the answer to api#6's placement from the backlog at the bottom of the
      // rollover, before it reaches the server, which places it only while it is in the backlog; a
      // read of the plan after it still shows api#6 in the backlog.
      const { client, active, rollover } = await sprintsToEnd()
      client.place("default", { key: "acme/api#6", toSprint: rollover, target: BOTTOM_END })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      expect(backlogOf(await client.readPlan("default"))).toContain("api#6")
      // Offline, api#6 goes to the bottom of the active sprint, and then to the bottom of Todo;
      // then api#8 goes to the top of the rollover, and api#9 between it and api#7.
      const placed = client.place("default", {
        key: "acme/api#6",
        toSprint: active,
        target: BOTTOM_END,
      })
      client.move("default", { key: "acme/api#6", toColumn: "todo", target: BOTTOM_END })
      const toEnd = client.place("default", {
        key: "acme/api#8",
        toSprint: rollover,
        target: TOP_END,
      })
      client.place("default", {
        key: "acme/api#9",
        toSprint: rollover,
        target: { _tag: "Between", afterKey: "acme/api#8", beforeKey: "acme/api#7" },
      })
      const seen = ["api#8", "api#9", "api#7"]
      expect(sprintItems(client.views().plans.get("default"), rollover)).toEqual(seen)

      // Once the placement into the active sprint was saved, the issue is in no list the lost one
      // named, whichever came first, so the rollover holds api#6 in no way at the reorder's turn.
      // Should it not be saved, the lost one may yet put api#6 in the rollover.
      expect(await client[intoActive === "saved" ? "step" : "refuse"]()).toMatchObject(
        intoActive === "saved" ? fulfilled : REJECTED,
      )
      expect(await client.refuse()).toMatchObject(REJECTED)
      const sent = intoActive === "saved"
      const where = sprintItems(client.views().plans.get("default"), rollover)
      expect(where).toEqual(sent ? seen : ["api#8", "api#7"])
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(
        sent
          ? fulfilled
          : { status: "rejected", reason: { neighbour: placed, outcome: "failed", end: toEnd } },
      )
      expect(sprintItems(await client.fetchPlan("default"), rollover)).toEqual(where)
    },
  )

  it("is sent beside an issue at the bottom of a sprint once a reorder failed of an issue that only a start made after the write to that end puts there", async () => {
    const read = await readBeforeWindow()
    const { client, other, sprint } = read
    // Offline, on the default board as read two days ago, api#1 goes to the top of Done; then, on
    // the other board's plan, api#5 goes to the bottom of the sprint, the sprint starts, and api#6
    // goes between api#7 and api#5.
    client.move("default", toTop("acme/api#1", "done"))
    client.place(other, { key: "acme/api#5", toSprint: sprint, target: BOTTOM_END })
    client.changeSprint(other, sprint, "SprintStart")
    client.place(other, {
      key: "acme/api#6",
      toSprint: sprint,
      target: { _tag: "Between", afterKey: "acme/api#7", beforeKey: "acme/api#5" },
    })
    expect(sprintItems(client.views().plans.get(other), sprint)).toEqual(STARTED["the sprint"])

    // The server finds the sprint's bottom before the start, while the plan's window leaves out
    // api#1, wherever the reorder left it.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.map(({ path }) => path)).toEqual([
      "/api/plan/place",
      "/api/sprints/start",
      "/api/plan/place",
    ])
    // The started sprint's window reaches back to api#1, ranked after the issues placed.
    expect(sprintItems(await client.fetchPlan(other), sprint)).toEqual([
      ...SHOWN["the sprint"],
      "api#1",
    ])
  })

  it.each(["Done", "the sprint"] as const)(
    "is not sent beside an issue at the bottom of %s once a reorder failed of an issue that a saved start put there before a read",
    async (list) => {
      const read = await readBeforeWindow()
      const { client, other, sprint } = read
      // Offline, the other board's sprint starts, and api#8 goes to the bottom of Todo; the start is
      // saved, so the page holds no read since it while api#8 waits. Then, on the default board as
      // read two days ago, api#1 goes to the top of Done, and the writes on the other board follow.
      client.changeSprint(other, sprint, "SprintStart")
      client.move("default", { key: "acme/api#8", toColumn: "todo", target: BOTTOM_END })
      expect(await client.step()).toMatchObject(fulfilled)
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      const { toEnd, shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(STARTED[list])

      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await saved()).toEqual(SAVED[list])
    },
  )

  /**
   * `readBeforeWindow`, then, offline, the other board's sprint starts, and api#8 is estimated,
   * which keeps the writes going once the start's request ends as `how` says, which leaves the page
   * unable to tell whether the server saved it. The reads that follow at once, of the other board's
   * plan alone, since no page shows a view and the estimate was made on none, land, or fail when
   * `readsFail`, as when Forgejo does not answer.
   */
  const unconfirmedStart = async (how: "lose" | "failAtGateway", readsFail: boolean) => {
    let [down, downNext] = [false, false]
    const read = await readBeforeWindow(
      () => (down ? Response.json({ message: "unavailable" }, { status: 503 }) : undefined),
      {
        answered: () => {
          ;[down, downNext] = [downNext, false]
        },
      },
    )
    const { client, other, sprint } = read
    client.changeSprint(other, sprint, "SprintStart")
    client.estimate(other, "acme/api#8", 3)
    downNext = readsFail
    expect(await client[how]()).toMatchObject({ status: "rejected" })
    down = false
    return read
  }

  /** The state of the sprint `id` on the plan of `board` as the page shows it. */
  const sprintState = (views: OrgViews, board: string, id: number) =>
    views.plans.get(board)?.sprints.find((each) => each.id === id)?.state

  // A plan read since the start lists api#1 in the sprint, whose window it reads whole.
  it.each([
    ["Done", "lands"],
    ["Done", "fails"],
    ["the sprint", "fails"],
  ] as const)(
    "is not sent beside an issue at the bottom of %s once a reorder failed of an issue that a start whose answer was lost put there, when the read after the start %s",
    async (list, after) => {
      const read = await unconfirmedStart("lose", after === "fails")
      const { client, other, sprint } = read
      // The server saved the start. The other board's plan as read again says so, and as read before
      // the start it does not; no read of the other board since says either.
      expect(sprintState(client.views(), other, sprint)).toBe(
        after === "lands" ? "active" : "planned",
      )
      // Then, on the default board as read two days ago, api#1 goes to the top of Done, and the
      // writes on the other board follow.
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      const { toEnd, shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual((after === "lands" ? STARTED : SHOWN)[list])

      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await saved()).toEqual(SAVED[list])
    },
  )

  it.each(["Done", "the sprint"] as const)(
    "is not sent beside an issue at the bottom of %s once a reorder failed, after a start a gateway answered 502, though a read of the board since shows no sprint, since the start may reach the server after it",
    async (list) => {
      const read = await unconfirmedStart("failAtGateway", true)
      const { client, ok, other, sprint, version } = read
      // The page reads the other board once more, before the start reaches the server, which then
      // starts the sprint at the version the start named.
      expect((await client.readBoard(other)).sprint).toBeNull()
      await ok("/api/sprints/start", { org: "acme", sprint, version })
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      const { toEnd, shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(SHOWN[list])

      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await saved()).toEqual(SAVED[list])
    },
  )

  it.each(["Done", "the sprint"] as const)(
    "is sent beside an issue at the bottom of %s once a reorder failed, after a start a gateway answered 502, once a read of the plan shows the sprint at a later version, at which the start never applies",
    async (list) => {
      const read = await unconfirmedStart("failAtGateway", true)
      const { client, ok, post, other, sprint, version } = read
      // Someone renames the sprint, and the page reads the other board's plan once more, which shows
      // it planned at the version after the one the start named.
      await ok("/api/sprints/update", {
        org: "acme",
        sprint,
        version,
        name: "Renamed",
        startsOn: "2026-09-28",
        endsOn: FIELDS.endsOn,
      })
      expect(
        (await client.readPlan(other)).sprints.find((each) => each.id === sprint),
      ).toMatchObject({ state: "planned", version: version + 1 })
      client.move("default", toTop("acme/api#1", "done"))
      const { shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(SHOWN[list])

      // The board has no active sprint, so the server finds each bottom at an issue closed within
      // the Done window or open, wherever the reorder left api#1.
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await saved()).toEqual(SHOWN[list])
      // Should the start reach the server now, it starts nothing.
      expect((await post("/api/sprints/start", { org: "acme", sprint, version })).status).toBe(409)
    },
  )

  /**
   * `readBeforeWindow`, then someone adds a sprint to the other board from 28 September and starts
   * it, and the page reads the other board's plan, whose window then reaches back to that day, so
   * the planned sprint lists api#1 too. Then someone closes the started sprint when `closed`, and
   * the page reads the other board, whose Done window starts after api#1 closed.
   */
  const planReadBeforeClose = async (closed: boolean) => {
    const read = await readBeforeWindow()
    const { client, ok, other, sprint } = read
    const started = await addSprint(
      ok,
      { name: "Sprint 0", startsOn: "2026-09-28", endsOn: "2026-11-30" },
      other,
    )
    await ok("/api/sprints/start", { org: "acme", sprint: started.id, version: started.version })
    expect(sprintItems(await client.readPlan(other), sprint)).toEqual(["api#7", "api#1"])
    if (closed) {
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: started.id,
        version: started.version + 1,
        rollover: null,
      })
    }
    expect((await client.readBoard(other)).sprint?.id ?? null).toBe(closed ? null : started.id)
    return read
  }

  it("is sent beside an issue at the bottom of a sprint once a reorder failed of an issue only the plan's window from before a newer read of its board ended the active sprint has in it", async () => {
    const read = await planReadBeforeClose(true)
    const { client } = read
    // Offline, on the default board as read two days ago, api#1 goes to the top of Done, and the
    // placements on the other board's plan follow.
    client.move("default", toTop("acme/api#1", "done"))
    const { shown, saved } = dropAtBottom("the sprint", read)
    expect(shown).toEqual(SHOWN["the sprint"])

    // The board has no active sprint, so the server finds the sprint's bottom among its open issues
    // and those closed within the Done window, which leaves out api#1, wherever the reorder left it.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await saved()).toEqual(SHOWN["the sprint"])
  })

  it("is not sent beside an issue at the bottom of a sprint once a reorder failed of an issue the plan's window has in it, while a newer read of its board shows the active sprint", async () => {
    const read = await planReadBeforeClose(false)
    const { client } = read
    const reorder = client.move("default", toTop("acme/api#1", "done"))
    const { toEnd, saved } = dropAtBottom("the sprint", read)

    // The active sprint keeps the plan's window back to its first day, so the server finds the
    // sprint's bottom at api#1, which the failed reorder left last.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: reorder, outcome: "failed", end: toEnd },
    })
    expect(await saved()).toEqual(SAVED["the sprint"])
  })

  it.each([
    ["Done", "plan"],
    ["the sprint", "board"],
  ] as const)(
    "is not sent beside an issue at the bottom of %s once a reorder failed of an issue that someone's start put there, which only the board's %s as read since shows",
    async (list, view) => {
      const read = await readBeforeWindow()
      const { client, ok, other, sprint, version } = read
      // Someone starts the other board's sprint, and the page reads one view of that board again,
      // whose word the board and its plan both take.
      await ok("/api/sprints/start", { org: "acme", sprint, version })
      if (view === "plan") await client.readPlan(other)
      else expect((await client.readBoard(other)).sprint?.id).toBe(sprint)
      expect(sprintState(client.views(), other, sprint)).toBe("active")
      expect(client.views().boards.get(other)?.sprint?.id).toBe(sprint)
      // Offline, on the default board as read two days before, api#1 goes to the top of Done, and
      // the writes on the other board follow.
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      const { toEnd, shown, saved } = dropAtBottom(list, read)
      expect(shown).toEqual(STARTED[list])

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await saved()).toEqual(SAVED[list])
    },
  )

  it.each(["failed", "saved"] as const)(
    "is sent beside an issue at the bottom of a sprint only when nothing it rests on failed, once a reorder %s of an issue that a change on its way puts there of the active sprint only a read of the board shows",
    async (reorderAs) => {
      const read = await readBeforeWindow()
      const { client, ok, other, sprint } = read
      // Someone adds a sprint to the other board from 2 November and starts it, and the page reads
      // that board, not its plan, whose read lists the planned sprint alone; the Plan page shows the
      // started sprint too.
      const started = await addSprint(
        ok,
        { name: "Sprint 0", startsOn: "2026-11-02", endsOn: "2026-11-30" },
        other,
      )
      await ok("/api/sprints/start", { org: "acme", sprint: started.id, version: started.version })
      expect((await client.readBoard(other)).sprint?.id).toBe(started.id)
      expect(sprintState(client.views(), other, started.id)).toBe("active")
      // Offline, on the default board as read two days before, api#1 goes to the top of Done; the
      // started sprint's first day moves to 28 September, which reaches back to api#1; and the
      // writes on the other board's plan follow.
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      client.changeSprint(other, started.id, { ...FIELDS, startsOn: "2026-09-28" })
      const { toEnd, shown, saved } = dropAtBottom("the sprint", read)
      expect(shown).toEqual(STARTED["the sprint"])
      expect(sprintItems(client.views().plans.get(other), sprint)).toEqual(shown)

      if (reorderAs === "saved") {
        expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled, fulfilled])
        expect(await saved()).toEqual(shown)
        return
      }
      // The change reaches back to api#1, which the failed reorder left last in the sprint, so the
      // server finds the bottom at it.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await saved()).toEqual(SAVED["the sprint"])
    },
  )

  /**
   * The default board's active sprint holds the open api#1, ranked directly after api#2, which is in
   * the list the sprint's `ending` sends it to: the backlog for a deletion, and for a close a planned
   * sprint, its rollover. api#3 and api#4 are New. The page reads the board and its plan; then,
   * offline, the sprint ends as `ending` says, and api#2 is estimated, which keeps the writes going
   * once the ending's request ends as `how` says: lost, failed at a gateway, or, with `omit`, saved
   * while Forgejo answers 404 to the ending's read of api by its id, so its answer names no issue
   * it moved. The reads that follow at once fail, as when Forgejo does not answer. With `planned`,
   * the planned sprint of a deletion holds api#5, ranked after api#1.
   */
  const unconfirmedEnding = async (
    ending: "deletion" | "close",
    how: "lose" | "failAtGateway" | "omit",
    planned = false,
  ) => {
    let [down, downNext, hidden, hideNext] = [false, false, false, false]
    const { client, ok, seed, call, cookie } = await session(
      [
        repo(
          "api",
          API,
          (planned ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]).map((n) => issue("api", n)),
        ),
      ],
      (_, path) =>
        hidden && path === `/api/v1/repositories/${API}`
          ? Response.json({ message: "not found" }, { status: 404 })
          : down
            ? Response.json({ message: "unavailable" }, { status: 503 })
            : undefined,
      {
        sending: () => {
          ;[hidden, hideNext] = [hideNext, false]
        },
        answered: () => {
          ;[down, downNext, hidden] = [downNext, false, false]
        },
      },
    )
    const sprint = await addSprint(ok)
    const rollover = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    const into = ending === "deletion" ? null : rollover.id
    for (const [number, toSprint] of [
      [1, sprint.id],
      [2, into],
      ...(planned && into === null ? ([[5, rollover.id]] as const) : []),
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    await seed(API, 2, "a1")
    await seed(API, 1, "a2")
    if (planned) await seed(API, 5, "a3")
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    await client.readBoard("default")
    await client.readPlan("default")
    client.changeSprint(
      "default",
      sprint.id,
      ending === "deletion" ? "SprintDelete" : { rollover: rollover.id },
    )
    client.estimate("default", "acme/api#2", 3)
    downNext = true
    if (how === "omit") {
      hideNext = true
      expect(await client.step()).toMatchObject(fulfilled)
    } else expect(await client[how]()).toMatchObject({ status: "rejected" })
    down = false
    /** The list the ending sends api#1 to, as `plan` shows it. */
    const listOf = (plan: ShownPlan | undefined) =>
      into === null ? backlogOf(plan) : sprintItems(plan, into)
    const request = { org: "acme", sprint: sprint.id, version: sprint.version + 1 }
    return {
      client,
      ok,
      request,
      rollover: rollover.id,
      /** The ending's request, as the member made it, sent again; answers the worker's status. */
      endAgain: async () =>
        (
          await postJson(
            call,
            cookie,
            ending === "deletion" ? "/api/sprints/delete" : "/api/sprints/close",
            ending === "deletion" ? request : { ...request, rollover: rollover.id },
          )
        ).status,
      shownList: () => listOf(client.views().plans.get("default")),
      savedList: async () => listOf(await client.fetchPlan("default")),
      /**
       * On the plan, api#3 goes to the bottom of that list, and api#4 between api#2 and it; answers
       * the write to the end.
       */
      dropAtBottomOfInto: () => {
        const toEnd = client.place("default", {
          key: "acme/api#3",
          toSprint: into,
          target: BOTTOM_END,
        })
        client.place("default", {
          key: "acme/api#4",
          toSprint: into,
          target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
        })
        return toEnd
      },
    }
  }

  it.each(["deletion", "close"] as const)(
    "is not sent beside an issue at the bottom of the list a sprint's %s whose answer was lost sent an issue to, once a reorder of that issue failed",
    async (ending) => {
      const { client, shownList, savedList, dropAtBottomOfInto } = await unconfirmedEnding(
        ending,
        "lose",
      )
      // The server ended the sprint, which sent api#1 after api#2; no read since says so. Offline,
      // api#1 goes to the top of Todo on the board, and the placements follow on the plan.
      const reorder = client.move("default", toTop("acme/api#1", "todo"))
      const toEnd = dropAtBottomOfInto()
      expect(shownList()).toEqual(["api#2", "api#4", "api#3"])

      // api#1 is still last in that list on the server, so api#3 goes below it.
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await savedList()).toEqual(["api#2", "api#1", "api#3"])
    },
  )

  it.each([
    ["deletion", "plan"],
    ["close", "plan"],
    ["deletion", "board"],
    ["close", "board"],
  ] as const)(
    "is sent beside an issue at the bottom of a list once a reorder failed of an issue a sprint's %s a gateway answered 502 would send there, once a read of the %s shows the sprint at a later version",
    async (ending, view) => {
      const { client, ok, request, endAgain, shownList, savedList, dropAtBottomOfInto } =
        await unconfirmedEnding(ending, "failAtGateway")
      // Someone renames the sprint, and the page reads the plan or the board again, which shows it
      // at the version after the one the ending named.
      await ok("/api/sprints/update", { ...request, ...FIELDS, name: "Renamed" })
      const renamed =
        view === "plan"
          ? (await client.readPlan("default")).sprints.find((each) => each.id === request.sprint)
          : (await client.readBoard("default")).sprint
      expect(renamed).toMatchObject({ id: request.sprint, version: request.version + 1 })
      client.move("default", toTop("acme/api#1", "todo"))
      dropAtBottomOfInto()
      expect(shownList()).toEqual(["api#2", "api#4", "api#3"])

      // api#1 is still in the sprint, so the server finds the bottom at api#2, wherever the reorder
      // left api#1.
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await savedList()).toEqual(["api#2", "api#4", "api#3"])
      // Should the ending reach the server now, it changes nothing.
      expect(await endAgain()).toBe(409)
    },
  )

  it.each(["failed", "saved"] as const)(
    "is sent beside an issue at the bottom of the backlog only when nothing it rests on failed, once a reorder %s of an issue a saved deletion returned there that its answer left out, after the reads that followed failed",
    async (reorderAs) => {
      const { client, shownList, savedList, dropAtBottomOfInto } = await unconfirmedEnding(
        "deletion",
        "omit",
      )
      // The server returned api#1 to the backlog after api#2, and its answer did not say so, nor did
      // any read since; the saved deletion tells the page so. Offline, api#1 goes to the top of
      // Todo on the board, so first in the backlog, and the placements follow on the plan.
      const reorder = client.move("default", toTop("acme/api#1", "todo"))
      const toEnd = dropAtBottomOfInto()
      expect(shownList()).toEqual(["api#1", "api#2", "api#4", "api#3"])

      expect(await client.step()).toMatchObject(fulfilled)
      if (reorderAs === "saved") {
        expect(await client.step()).toMatchObject(fulfilled)
        expect(await client.step()).toMatchObject(fulfilled)
        expect(await client.step()).toMatchObject(fulfilled)
        expect(await savedList()).toEqual(["api#1", "api#2", "api#4", "api#3"])
        return
      }
      // api#1 is still last in the backlog on the server, so api#3 goes below it.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await savedList()).toEqual(["api#2", "api#1", "api#3"])
    },
  )

  /** When the page reads the plan of a board whose sprint someone starts. */
  const PLAN_READS = ["after the start", "before the start"] as const
  type PlanRead = (typeof PLAN_READS)[number]

  /**
   * A board of api that hides Review, whose active sprint holds the open api#1 in Review, ranked
   * after api#5 in Review and api#2 in Todo, both in the backlog; api#3 and api#4 are New, and its
   * planned sprint, `rollover`, holds none. The page reads the default board, which shows Review,
   * and the other board's plan, `planRead`: after the start, or before it, so the plan's read lists
   * the sprint planned and the page learns of the start by a read of the other board alone. Then
   * `before` runs, someone deletes the active sprint, which returns api#1 to the backlog, and the
   * page reads the other board, which shows no active sprint and lists no issue of Review. No read
   * lists api#1 since, and no read the page holds shows the sprint active.
   */
  const endedUnread = async (
    before: (
      client: OrgClient,
      board: string,
      rollover: number,
      sprint: number,
    ) => void | Promise<void> = () => {},
    planRead: PlanRead = "after the start",
  ) => {
    const { client, ok, seed, boardOver } = await session([
      repo("api", API, [
        issue("api", 1, REVIEW),
        issue("api", 2),
        issue("api", 3),
        issue("api", 4),
        issue("api", 5, REVIEW),
      ]),
    ])
    const hiding = await boardOver("Hiding", ["api"], [REVIEW])
    const sprint = await addSprint(ok, FIELDS, hiding)
    const rollover = await addSprint(
      ok,
      { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
      hiding,
    )
    await ok("/api/plan/place", {
      org: "acme",
      board: hiding,
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint.id,
      place: BOTTOM_END,
    })
    for (const [number, rank] of [
      [5, "a0"],
      [2, "a2"],
      [1, "a5"],
    ] as const) {
      await seed(API, number, rank)
    }
    if (planRead === "before the start") {
      expect(sprintItems(await client.readPlan(hiding), sprint.id)).toEqual(["api#1"])
    }
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    expect(column(await client.readBoard("default"), REVIEW)).toEqual(["api#5", "api#1"])
    if (planRead === "after the start") {
      expect(sprintItems(await client.readPlan(hiding), sprint.id)).toEqual(["api#1"])
    } else {
      expect((await client.readBoard(hiding)).sprint?.id).toBe(sprint.id)
      expect(sprintState(client.views(), hiding, sprint.id)).toBe("active")
    }
    await before(client, hiding, rollover.id, sprint.id)
    await ok("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: sprint.version + 1 })
    expect((await client.readBoard(hiding)).sprint).toBeNull()
    expect(sprintState(client.views(), hiding, sprint.id)).toBeUndefined()
    return {
      client,
      hiding,
      sprint: sprint.id,
      rollover: rollover.id,
      shownList: () => backlogOf(client.views().plans.get(hiding)),
      savedList: async () => backlogOf(await client.fetchPlan(hiding)),
    }
  }

  it.each(
    PLAN_READS.flatMap((planRead) =>
      (["failed", "saved"] as const).map((reorderAs) => [reorderAs, planRead] as const),
    ),
  )(
    "is sent beside an issue at the bottom of the backlog only when nothing it rests on failed, once a reorder %s on another board of an issue of a sprint a newer read of its board shows ended, which no read lists since, its plan read %s",
    async (reorderAs, planRead) => {
      const { client, hiding, shownList, savedList } = await endedUnread(undefined, planRead)
      // The server returned api#1 to the backlog, last. Offline, on the default board, api#1 goes to
      // the top of Review; then, on the other board's plan, api#3 goes to the bottom of the backlog,
      // and api#4 between api#2 and it.
      const reorder = client.move("default", toTop("acme/api#1", REVIEW))
      const toEnd = client.place(hiding, { key: "acme/api#3", toSprint: null, target: BOTTOM_END })
      client.place(hiding, {
        key: "acme/api#4",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
      })
      expect(shownList()).toEqual(["api#5", "api#2", "api#4", "api#3"])

      if (reorderAs === "saved") {
        expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
        expect(await savedList()).toEqual(["api#1", "api#5", "api#2", "api#4", "api#3"])
        return
      }
      // api#1 is still last in the backlog on the server, so api#3 goes below it.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(await savedList()).toEqual(["api#5", "api#2", "api#1", "api#3"])
    },
  )

  it.each(PLAN_READS)(
    "counts no issue of a planned sprint once a newer read of its board shows the active sprint ended, whose issues a close may have rolled over to it, its plan read %s",
    async (planRead) => {
      /** How many issues the plan of `board` counts in its sprint `id`, as the page shows it. */
      const issuesOf = (client: OrgClient, board: string, id: number) => {
        const plan = client.views().plans.get(board)
        return plan === undefined ? undefined : sprintIssues(planLists(plan), id)
      }
      let before: number | null | undefined
      const { client, hiding, rollover } = await endedUnread((client, hiding, rollover) => {
        before = issuesOf(client, hiding, rollover)
      }, planRead)
      expect(before).toBe(0)
      expect(issuesOf(client, hiding, rollover)).toBeNull()
    },
  )

  it.each(PLAN_READS)(
    "shows nowhere a placement on its way out of a sprint a newer read of its board shows ended, which the server refuses, its plan read %s",
    async (planRead) => {
      let away: PlaceWrite | undefined
      const { client, shownList, savedList } = await endedUnread((client, hiding) => {
        // Offline, on the other board's plan, api#1 goes from the sprint to the bottom of the
        // backlog.
        away = client.place(hiding, { key: "acme/api#1", toSprint: null, target: BOTTOM_END })
        expect(backlogOf(client.views().plans.get(hiding))).toEqual(["api#5", "api#2", "api#1"])
      }, planRead)
      // The placement names the sprint alone, which the deletion took api#1 out of.
      expect(shownList()).toEqual(["api#5", "api#2"])
      expect(away).toBeDefined()

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 409, code: "plan_changed" },
      })
      expect(await savedList()).toEqual(["api#5", "api#2", "api#1"])
    },
  )

  it("shows nowhere a placement on its way into a sprint a read of its board alone showed started, once a newer one shows it ended, and withholds Retry of one refused, as the server refuses both", async () => {
    let refused: PlaceWrite | undefined
    const { client, hiding, sprint, shownList, savedList } = await endedUnread(
      async (client, hiding, _, sprint) => {
        // Offline, on the other board's plan, api#3 goes to the bottom of the started sprint, which
        // a gateway refuses, and then api#4 does.
        refused = client.place(hiding, { key: "acme/api#3", toSprint: sprint, target: BOTTOM_END })
        expect(await client.refuse()).toMatchObject({ status: "rejected" })
        expect(client.notice(refused)?.retry).toMatchObject({ placement: { toSprint: sprint } })
        client.place(hiding, { key: "acme/api#4", toSprint: sprint, target: BOTTOM_END })
        expect(sprintItems(client.views().plans.get(hiding), sprint)).toEqual(["api#1", "api#4"])
      },
      "before the start",
    )
    // The plan's read lists the sprint planned, but the page saw it started, so it ended since.
    expect(sprintItems(client.views().plans.get(hiding), sprint)).toEqual([])
    expect(shownList()).toEqual(["api#5", "api#2"])
    expect(refused && client.retry(refused)).toBeNull()

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_not_found" },
    })
    expect(await savedList()).toEqual(["api#5", "api#2", "api#1"])
  })

  /**
   * The default board's planned sprint holds api#2, and api#1, api#3, and api#4 are in the backlog,
   * ranked after it in that order; with `inReview`, api#2 is in Review and the others in Todo. The
   * page reads the board and its plan. Then api#1 goes to the bottom of the sprint, or with
   * `inReview` to the bottom of Review, and a gateway answers 502 before the request reaches the
   * server, so the page cannot tell whether it was saved; the reads that follow show api#1 where
   * it was. Answers the request, which a test may send to the server later, as a slow network does.
   */
  const lostWrite = async (inReview: boolean) => {
    const { client, ok, seed } = await session([
      repo("api", API, [
        issue("api", 1),
        issue("api", 2, inReview ? REVIEW : "todo"),
        issue("api", 3),
        issue("api", 4),
      ]),
    ])
    const sprint = await addSprint(ok)
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint.id,
      place: BOTTOM_END,
    })
    for (const [number, rank] of [
      [2, "a1"],
      [1, "a2"],
      [3, "a3"],
      [4, "a4"],
    ] as const) {
      await seed(API, number, rank)
    }
    await client.readBoard("default")
    await client.readPlan("default")
    if (inReview) {
      client.move("default", { key: "acme/api#1", toColumn: REVIEW, target: BOTTOM_END })
    } else client.place("default", { key: "acme/api#1", toSprint: sprint.id, target: BOTTOM_END })
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    expect(column(client.views().boards.get("default"), "todo")).toEqual(
      inReview ? ["api#1", "api#3", "api#4"] : ["api#2", "api#1", "api#3", "api#4"],
    )
    expect(sprintItems(client.views().plans.get("default"), sprint.id)).toEqual(["api#2"])
    const [lost] = client.failedRequests
    return { client, ok, sprint: sprint.id, request: lost?.body }
  }

  /**
   * With a Done window of one day, and the worker's and Forgejo's clocks more than two days past the
   * time the member's client stamps its writes with (`MADE_AT` in `org-client.ts`), the default
   * board's Done shows api#3, api#4, and api#2, closed within the window, in that order, and api#1
   * is open in Todo, ranked after them. The page reads the board; then api#1 goes to the bottom of
   * Done, a gateway answers 502 before the request reaches the server, so the page cannot tell
   * whether it was saved, and a read of the board after it still shows api#1 open in Todo. Answers
   * the request, which a test may send to the server later, as a slow network does.
   */
  const lostToDone = async () => {
    const closed = (number: number) =>
      boardIssue("api", number, {
        state: "closed",
        closed_at: "2026-11-11T09:00:00Z",
        updated_at: "2026-11-11T09:00:00Z",
      })
    const { client, ok, seed } = await session(
      [repo("api", API, [issue("api", 1), closed(2), closed(3), closed(4)])],
      undefined,
      undefined,
      { BOARD_DONE_DAYS: "1" },
      "2026-11-11T13:00:00Z",
    )
    for (const [number, rank] of [
      [3, "a1"],
      [4, "a2"],
      [2, "a3"],
      [1, "a4"],
    ] as const) {
      await seed(API, number, rank)
    }
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#3", "api#4", "api#2"])
    client.move("default", { key: "acme/api#1", toColumn: "done", target: BOTTOM_END })
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    expect(column(await client.readBoard("default"), "todo")).toEqual(["api#1"])
    const [lost] = client.failedRequests
    return { client, ok, request: lost?.body }
  }

  it.each(["lands first", "never lands"] as const)(
    "is sent beside an issue at the bottom of Done only when nothing it rests on failed, once a reorder in Todo waits of an issue that a move whose answer was lost, stamped before the Done window by the client's clock, would close and which %s",
    async (lost) => {
      const { client, ok, request } = await lostToDone()
      // Offline, api#1 goes to the top of Todo; then api#3 goes to the bottom of Done, and api#4
      // between api#2 and it.
      const reorder = client.move("default", toTop("acme/api#1", "todo"))
      const toEnd = client.move("default", {
        key: "acme/api#3",
        toColumn: "done",
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#4",
        toColumn: "done",
        afterKey: "acme/api#2",
        beforeKey: "acme/api#3",
      })
      const shown = ["api#2", "api#4", "api#3"]
      expect(column(client.views().boards.get("default"), "done")).toEqual(shown)

      if (lost === "never lands") {
        expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
        expect(column(await client.fetchBoard("default"), "done")).toEqual(shown)
        return
      }
      // The lost move reaches the server now, which closes api#1 within its Done window and puts it
      // last in Done; the server refuses the reorder, and finds the bottom of Done at api#1.
      await ok("/api/board/move", request)
      expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"), "done")).toEqual([
        "api#4",
        "api#2",
        "api#1",
        "api#3",
      ])
    },
  )

  it.each(["the sprint", "Review"] as const)(
    "is not sent beside an issue at the bottom of %s once a reorder failed of an issue that a write whose answer was lost put there after the reads that followed it",
    async (list) => {
      const { client, ok, sprint, request } = await lostWrite(list === "Review")
      // The write reaches the server now, after those reads, and puts api#1 after api#2. Offline,
      // api#1 goes to the top of Todo; then api#3 goes to the bottom of the list, and api#4 between
      // api#2 and it.
      await ok(list === "Review" ? "/api/board/move" : "/api/plan/place", request)
      const reorder = client.move("default", toTop("acme/api#1", "todo"))
      const between = { afterKey: "acme/api#2", beforeKey: "acme/api#3" }
      const toEnd =
        list === "Review"
          ? client.move("default", { key: "acme/api#3", toColumn: REVIEW, target: BOTTOM_END })
          : client.place("default", { key: "acme/api#3", toSprint: sprint, target: BOTTOM_END })
      if (list === "Review")
        client.drop("default", { key: "acme/api#4", toColumn: REVIEW, ...between })
      else {
        client.place("default", {
          key: "acme/api#4",
          toSprint: sprint,
          target: { _tag: "Between", ...between },
        })
      }
      const shown = () =>
        list === "Review"
          ? column(client.views().boards.get("default"), REVIEW)
          : sprintItems(client.views().plans.get("default"), sprint)
      expect(shown()).toEqual(["api#2", "api#4", "api#3"])

      // api#1 is last in that list on the server, so api#3 goes below it.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(
        list === "Review"
          ? column(await client.fetchBoard("default"), REVIEW)
          : sprintItems(await client.fetchPlan("default"), sprint),
      ).toEqual(["api#2", "api#1", "api#3"])
    },
  )

  it("is sent beside an issue at the bottom of a sprint once a reorder failed of an issue a placement whose answer was lost would put there, once a read shows the issue changed lists since", async () => {
    const { client, ok, sprint } = await lostWrite(false)
    // Someone puts api#1 in another sprint, and the page reads the plan again: the placement named
    // api#1 in the backlog before any change of lists, so it can never apply.
    const second = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: second.id,
      place: BOTTOM_END,
    })
    expect(sprintItems(await client.readPlan("default"), second.id)).toEqual(["api#1"])
    client.move("default", toTop("acme/api#1", "todo"))
    client.place("default", { key: "acme/api#3", toSprint: sprint, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: sprint,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
    })
    const shown = ["api#2", "api#4", "api#3"]
    expect(sprintItems(client.views().plans.get("default"), sprint)).toEqual(shown)

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(await client.fetchPlan("default"), sprint)).toEqual(shown)
  })

  /**
   * With a Done window of 120 days, the default board's Done shows api#1, closed `closedDaysAgo`
   * days ago. Another board's active sprint, which began `startedDaysAgo` days ago, holds api#1 and
   * the open api#7, and the open api#5 and api#6 are in its backlog. The page reads the default
   * board, and of the other board only its plan, whose window reaches back no further than 90
   * days.
   */
  const pastSprintLimit = async (closedDaysAgo: number, startedDaysAgo: number) => {
    const { client, ok, seed, forgejo, boardOver } = await session(
      [
        repo(
          "api",
          API,
          [1, 5, 6, 7].map((n) => issue("api", n)).concat([issue("api", 2, "done")]),
        ),
      ],
      undefined,
      undefined,
      { BOARD_DONE_DAYS: "120" },
    )
    const day = 24 * 60 * 60 * 1000
    const now = Date.parse("2026-11-07T09:00:00Z")
    const other = await boardOver("Other", ["api"])
    const sprint = await addSprint(
      ok,
      {
        name: "Long",
        startsOn: new Date(now - startedDaysAgo * day).toISOString().slice(0, 10),
        endsOn: "2026-12-04",
      },
      other,
    )
    for (const number of [7, 1]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: other,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint.id,
        place: BOTTOM_END,
      })
    }
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    for (const [number, rank] of [
      [2, "a1"],
      [7, "a2"],
      [1, "a3"],
      [5, "a5"],
      [6, "a6"],
    ] as const) {
      await seed(API, number, rank)
    }
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    const closedAt = new Date(now - closedDaysAgo * day).toISOString()
    Object.assign(closed, { state: "closed", closed_at: closedAt, updated_at: closedAt })
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#2", "api#1"])
    return { client, other, sprint: sprint.id, readPlan: () => client.readPlan(other) }
  }

  it.each([
    [100, 110, "sent"],
    [80, 85, "not sent"],
  ] as const)(
    "beside an issue at the bottom of an active sprint the page holds only the plan of, once a reorder failed of an issue closed %i days ago in a sprint begun %i days ago, is %s",
    async (closedDaysAgo, startedDaysAgo, outcome) => {
      const { client, other, sprint, readPlan } = await pastSprintLimit(
        closedDaysAgo,
        startedDaysAgo,
      )
      const within = outcome === "not sent"
      expect(sprintItems(await readPlan(), sprint)).toEqual(within ? ["api#7", "api#1"] : ["api#7"])
      // Offline, on the default board, api#1 goes to the top of Done; then, on the other board's
      // plan, api#5 goes to the bottom of the sprint, and api#6 between api#7 and it.
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      const toEnd = client.place(other, { key: "acme/api#5", toSprint: sprint, target: BOTTOM_END })
      client.place(other, {
        key: "acme/api#6",
        toSprint: sprint,
        target: { _tag: "Between", afterKey: "acme/api#7", beforeKey: "acme/api#5" },
      })
      // The reorder ranks api#1 first, as the page shows it.
      const shown = [...(within ? ["api#1"] : []), "api#7", "api#6", "api#5"]
      expect(sprintItems(client.views().plans.get(other), sprint)).toEqual(shown)

      // The server lists a sprint's closed issues no further back than 90 days, so it finds the
      // bottom at api#1 only when it closed since then.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      if (!within) {
        expect(await client.step()).toMatchObject(fulfilled)
        expect(sprintItems(await client.fetchPlan(other), sprint)).toEqual(shown)
        return
      }
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(sprintItems(await client.fetchPlan(other), sprint)).toEqual([
        "api#7",
        "api#1",
        "api#5",
      ])
    },
  )

  it("is sent beside an issue at the end of its column once a reorder in another column failed", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3].map((n) => issue("api", n)).concat([4, 5, 6].map((n) => issue("api", n, REVIEW))),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, api#6 goes between api#4 and api#5 in Review; then api#1 to the bottom
    // of Todo; then api#2 directly above it.
    client.drop("default", {
      key: "acme/api#6",
      toColumn: REVIEW,
      afterKey: "acme/api#4",
      beforeKey: "acme/api#5",
    })
    client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
    client.drop("default", {
      key: "acme/api#2",
      toColumn: "todo",
      afterKey: "acme/api#3",
      beforeKey: "acme/api#1",
    })
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: ["api#3", "api#2", "api#1"],
      [REVIEW]: ["api#4", "api#6", "api#5"],
    })

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // api#6 stays in Review either way, so it could not change where the bottom of Todo was.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(layout(await client.fetchBoard("default"))).toEqual({
      todo: ["api#3", "api#2", "api#1"],
      [REVIEW]: ["api#4", "api#5", "api#6"],
    })
  })

  it("is not sent beside an issue whose earlier placement to an end kept its rank before a later one kept it again, once a write that decided the earlier end failed", async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    const a = await addSprint(ok)
    const b = await addSprint(ok)
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: a.id,
      place: BOTTOM_END,
    })
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#1 goes from sprint A to the top of the backlog, which empties
    // A; then api#4 goes to the bottom of A, which keeps its rank, and on to the bottom of the empty
    // sprint B, which keeps it again; then, on the board, the New api#6 goes between api#4 and api#5.
    const emptied = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const intoA = client.place("default", { key: "acme/api#4", toSprint: a.id, target: BOTTOM_END })
    client.place("default", { key: "acme/api#4", toSprint: b.id, target: BOTTOM_END })
    client.drop("default", {
      key: "acme/api#6",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#5",
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      "api#1",
      "api#2",
      "api#3",
      "api#4",
      "api#6",
      "api#5",
    ])

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#1 stays in A on the server, so api#4 goes directly below it there, above api#2, and keeps
    // that rank in B, where api#6 would land too.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: emptied, outcome: "failed", end: intoA },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#4, whose place at the end of its list depended on the move of api#1, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place", "/api/plan/place"])
    expect(column(await client.fetchBoard("default"))).toEqual([
      "api#1",
      "api#4",
      "api#2",
      "api#3",
      "api#5",
      "api#6",
    ])
  })

  it("is not sent beside an issue at the end of a column once a placement failed whose rank a move of another issue into that column kept", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n, REVIEW)).concat(issue("api", 7)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#5 goes between api#1 and api#2, a rank it keeps as it goes to
    // Todo, where no card is planned; then api#3 goes to the bottom of Todo, directly below it; then,
    // on the Plan page, the New api#7 goes between api#3 and api#2.
    const placed = client.place("default", {
      key: "acme/api#5",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    client.move("default", toTop("acme/api#5", "todo"))
    const toEnd = client.move("default", {
      key: "acme/api#3",
      toColumn: "todo",
      target: BOTTOM_END,
    })
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#2" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(1, 5, 3, 7, 2, 4, 6))

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#5 keeps its own rank in Todo, so api#3 goes directly below it, past api#2 and api#4, and
    // the server would refuse api#7's drop.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: placed, outcome: "failed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#3, whose place at the end of its column depended on the move of api#5, which could not be saved.",
    )
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(1, 2, 4, 5, 3, 6))
  })

  it("is not sent beside an issue at the end of a column once a placement failed that decided the end of the sprint another issue of the column went to", async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 7]
          .map((n) => issue("api", n))
          .concat([4, 5, 6].map((n) => issue("api", n, REVIEW))),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5, 6).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#5 of Review goes to the empty sprint, which keeps its rank, and
    // api#2 of Todo to the bottom of the sprint, directly below it; then, on the board, api#1 goes to
    // the bottom of Todo, directly below api#2; then, on the Plan page, the New api#7 goes between
    // api#1 and api#6 in the backlog.
    const placed = client.place("default", {
      key: "acme/api#5",
      toSprint: sprint.id,
      target: BOTTOM_END,
    })
    client.place("default", { key: "acme/api#2", toSprint: sprint.id, target: BOTTOM_END })
    const toEnd = client.move("default", {
      key: "acme/api#1",
      toColumn: "todo",
      target: BOTTOM_END,
    })
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#6" },
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      "api#3",
      "api#2",
      "api#1",
      "api#7",
    ])
    expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(3, 4, 1, 7, 6))

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // The sprint is empty on the server, so api#2 keeps its rank, api#1 goes below api#3, and api#7
    // would land above api#4.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: placed, outcome: "failed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#1, whose place at the end of its column depended on the move of api#5, which could not be saved.",
    )
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(3, 1, 4, 5, 6))
  })

  it("is not sent beside an issue whose place at an end another issue's earlier placement decided", async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    await client.readBoard("default")
    await client.readPlan("default")
    const toBottom = (number: number) =>
      client.place("default", {
        key: `acme/api#${number}`,
        toSprint: sprint.id,
        target: { _tag: "End", end: "bottom" },
      })
    // Offline, on the Plan page, api#4 goes to the bottom of the empty sprint, which keeps its
    // rank, then api#2 directly below it, then api#4 below api#2; then, on the board, api#5 goes
    // between api#2 and api#4.
    const first = toBottom(4)
    const second = toBottom(2)
    toBottom(4)
    client.drop("default", {
      key: "acme/api#5",
      toColumn: "todo",
      afterKey: "acme/api#2",
      beforeKey: "acme/api#4",
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      "api#1",
      "api#3",
      "api#2",
      "api#5",
      "api#4",
    ])

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // The sprint is empty on the server, so api#2 keeps its rank and api#4 goes directly below it,
    // above api#3, where api#5 would land too.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: second },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#2, whose place at the end of its list depended on the move of api#4, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place", "/api/plan/place"])
    expect(column(await client.fetchBoard("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "api#3",
      "api#5",
    ])
  })

  it("is not sent beside an issue whose own earlier placement decided another issue's end before its own", async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 6).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    await client.readBoard("default")
    await client.readPlan("default")
    const toBottom = (number: number) =>
      client.place("default", {
        key: `acme/api#${number}`,
        toSprint: sprint.id,
        target: { _tag: "End", end: "bottom" },
      })
    // As above, but api#5 goes between api#4 and api#6, which no write moved.
    const first = toBottom(4)
    toBottom(2)
    const last = toBottom(4)
    client.drop("default", {
      key: "acme/api#5",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#6",
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      "api#1",
      "api#3",
      "api#2",
      "api#4",
      "api#5",
      "api#6",
    ])

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#4 goes directly below api#2, above api#3, and api#5 would land above api#3 too.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: last },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#4, whose place at the end of its list depended on its earlier move, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place", "/api/plan/place"])
    expect(column(await client.fetchBoard("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "api#3",
      "api#6",
      "api#5",
    ])
  })

  it("is not sent beside an issue placed into a sprint that an earlier placement emptied", async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#1 leaves the sprint for the top of the backlog, and api#4 goes
    // to the bottom of the sprint the page shows empty, which keeps its rank; then, on the board,
    // api#6 goes between api#4 and api#5.
    const first = client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    const toEnd = client.place("default", {
      key: "acme/api#4",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.drop("default", {
      key: "acme/api#6",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#5",
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      "api#1",
      "api#2",
      "api#3",
      "api#4",
      "api#6",
      "api#5",
    ])

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#1 is still in the sprint on the server, so api#4 goes directly below it, above api#2, and
    // api#6 would land above api#2 and api#3.
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#4, whose place at the end of its list depended on the move of api#1, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place"])
    expect(column(await client.fetchBoard("default"))).toEqual([
      "api#1",
      "api#4",
      "api#2",
      "api#3",
      "api#5",
      "api#6",
    ])
  })

  /**
   * api#1 and api#2 in a planned sprint, and api#3, the backlog's only issue, between them, on the
   * board and Plan page the member read; api#4, api#5, and api#6 are New.
   */
  const backlogBetweenSprint = async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    for (const number of [1, 2]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint.id,
        place: { _tag: "End", end: "bottom" },
      })
    }
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: API,
      number: 3,
      fromColumn: "todo",
      toColumn: "todo",
      place: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: API,
        beforeKey: "acme/api#2",
        beforeRepoId: API,
      },
    })
    await client.readBoard("default")
    await client.readPlan("default")
    return client
  }

  /**
   * Offline, after estimates of api#4, api#3 goes to the bottom of the backlog, below api#4, which
   * the estimates gave a plan after every other; then, on the board, api#6 goes directly below it.
   */
  const placeBelowEstimated = (client: Awaited<ReturnType<typeof backlogBetweenSprint>>) => {
    const toEnd = client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    client.drop("default", {
      key: "acme/api#6",
      toColumn: "todo",
      afterKey: "acme/api#3",
      beforeKey: "acme/api#5",
    })
    expect(column(client.views().boards.get("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "api#3",
      "api#6",
      "api#5",
    ])
    return toEnd
  }

  it("is not sent beside an issue whose end a later estimate of a New issue decided once the first failed", async () => {
    const client = await backlogBetweenSprint()
    // The page makes the second estimate for an issue the first gave a plan; once the first fails,
    // the second gives api#4 its plan.
    client.estimate("default", "acme/api#4", 3)
    const second = client.estimate("default", "acme/api#4", 5)
    expect(second).toMatchObject({ fromNew: false })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    const toEnd = placeBelowEstimated(client)

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#4 has no plan on the server, so api#3 keeps its rank above api#2, and api#6 would land
    // there too.
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: second, outcome: "failed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#3, whose place at the end of its list depended on the estimate of api#4, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place"])
    expect(column(await client.fetchBoard("default"))).toEqual([
      "api#1",
      "api#3",
      "api#2",
      "api#4",
      "api#5",
      "api#6",
    ])
  })

  it("is sent beside an issue at an end once an estimate of an issue with a plan failed", async () => {
    const client = await backlogBetweenSprint()
    // The first estimate is saved, so the second only changes api#4's points.
    client.estimate("default", "acme/api#4", 3)
    client.estimate("default", "acme/api#4", 5)
    expect(await client.step()).toMatchObject(fulfilled)
    placeBelowEstimated(client)

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard("default"))).toEqual([
      "api#1",
      "api#2",
      "api#4",
      "api#3",
      "api#6",
      "api#5",
    ])
  })

  it.each(["estimate", "epic"] as const)(
    "is sent beside an issue at an end once a clear of an issue's %s made before that end failed",
    async (field) => {
      const client = await backlogBetweenSprint()
      // The New api#4 gets an estimate, and then the page clears its estimate or its epic; the
      // estimate fails, so api#4 stays New and the clear gives it no plan.
      client.estimate("default", "acme/api#4", 3)
      if (field === "estimate") client.estimate("default", "acme/api#4", null)
      else client.chooseEpic("default", "acme/api#4", null)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      // On the Plan page, api#3, the backlog's only issue, goes to its bottom, and then, on the
      // board, api#6 directly below it.
      client.place("default", {
        key: "acme/api#3",
        toSprint: null,
        target: { _tag: "End", end: "bottom" },
      })
      client.drop("default", {
        key: "acme/api#6",
        toColumn: "todo",
        afterKey: "acme/api#3",
        beforeKey: "acme/api#2",
      })
      const seen = ["api#1", "api#3", "api#6", "api#2", "api#4", "api#5"]
      expect(column(client.views().boards.get("default"))).toEqual(seen)

      // The clear would have moved no issue had it been saved, so it decided no end of a list.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(client.failedRequests.map(({ path }) => path)).toEqual([
        "/api/plan/points",
        field === "estimate" ? "/api/plan/points" : "/api/plan/epic",
      ])
      expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place", "/api/board/move"])
      expect(column(await client.fetchBoard("default"))).toEqual(seen)
    },
  )

  it("is sent beside an issue at an end once an estimate failed of a planned issue no read lists since", async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(["acme/web#1", ...backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`)])
    const { board } = await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, web#1, which has a plan, gets an estimate; then someone takes web
    // off the board, and the page reads it again, so no read lists web#1.
    client.estimate("default", "acme/web#1", 3)
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard("default")
    await client.readPlan("default")
    // On the board, api#3 goes to the bottom of Todo, and then api#6 directly above it.
    client.move("default", {
      key: "acme/api#3",
      toColumn: "todo",
      target: { _tag: "End", end: "bottom" },
    })
    client.drop("default", {
      key: "acme/api#6",
      toColumn: "todo",
      afterKey: "acme/api#5",
      beforeKey: "acme/api#3",
    })
    const seen = ["api#1", "api#2", "api#4", "api#5", "api#6", "api#3"]
    expect(column(client.views().boards.get("default"))).toEqual(seen)

    // web#1 keeps its plan, so the estimate decided no end of a list.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
  })

  /**
   * Offline, on the Plan page, the New web#1 gets an estimate and then another; then someone takes
   * web off the board, and the page reads it again, so no read lists web#1. On the board, api#3
   * goes to the bottom of Todo, and then api#6 directly above it.
   */
  const estimateTwiceUnlisted = async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 1)]),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    const { board } = await client.readBoard("default")
    await client.readPlan("default")
    const first = client.estimate("default", "acme/web#1", 3)
    expect(first).toMatchObject({ fromNew: true })
    client.estimate("default", "acme/web#1", 5)
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard("default")
    await client.readPlan("default")
    client.move("default", {
      key: "acme/api#3",
      toColumn: "todo",
      target: { _tag: "End", end: "bottom" },
    })
    client.drop("default", {
      key: "acme/api#6",
      toColumn: "todo",
      afterKey: "acme/api#5",
      beforeKey: "acme/api#3",
    })
    const seen = ["api#1", "api#2", "api#4", "api#5", "api#6", "api#3"]
    expect(column(client.views().boards.get("default"))).toEqual(seen)
    return { client, seen }
  }

  it("is sent beside an issue at an end once the later of two estimates failed of a New issue no read lists since", async () => {
    const { client, seen } = await estimateTwiceUnlisted()

    // The first estimate gives web#1 its plan, so the second, which fails, would have moved no
    // issue and decided no end of a list.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.map(({ path }) => path)).toEqual([
      "/api/plan/points",
      "/api/board/move",
      "/api/board/move",
    ])
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
  })

  it("is sent beside an issue at an end once the first of two estimates failed of a New issue no read lists since, as the session keeps where a read last listed it", async () => {
    const { client, seen } = await estimateTwiceUnlisted()

    // The first estimate fails, so the second gives web#1 its first plan after every other; but
    // the session keeps web#1's last listing (`OrgReads.seen`), of web, which the board no longer
    // reads, so its plan decided no end of Todo.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.map(({ path }) => path)).toEqual([
      "/api/plan/points",
      "/api/board/move",
      "/api/board/move",
    ])
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
  })

  /**
   * Offline, the New web#1, in progress, gets its first plan, on the Plan page by a placement at the
   * bottom of the backlog or on the board by a move to the bottom of Review, and then an estimate on
   * the Plan page. Then web fails to list, and the page reads the board and plan again, so no read
   * lists web#1. On the board, api#3 goes to the bottom of Todo, and then api#6 directly above it.
   * web lists again before anything is sent.
   */
  const plannedThenEstimatedUnlisted = async (by: "placement" | "move") => {
    const { client, forgejo, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 1, inProgress.name)]),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    if (by === "placement") {
      client.place("default", { key: "acme/web#1", toSprint: null, target: BOTTOM_END })
    } else {
      client.move("default", { key: "acme/web#1", toColumn: REVIEW, target: BOTTOM_END })
    }
    expect(client.estimate("default", "acme/web#1", 3)).toMatchObject({ fromNew: false })
    forgejo.repo("acme", "web").failIssueListing = true
    await client.readBoard("default")
    await client.readPlan("default")
    client.move("default", {
      key: "acme/api#3",
      toColumn: "todo",
      target: BOTTOM_END,
    })
    client.drop("default", {
      key: "acme/api#6",
      toColumn: "todo",
      afterKey: "acme/api#5",
      beforeKey: "acme/api#3",
    })
    const seen = ["api#1", "api#2", "api#4", "api#5", "api#6", "api#3"]
    expect(column(client.views().boards.get("default"))).toEqual(seen)
    forgejo.repo("acme", "web").failIssueListing = false
    return { client, seen }
  }

  it.each(["placement", "move"] as const)(
    "is sent beside an issue at an end once an estimate failed of a New issue that a %s before it gave a plan, which no read lists since",
    async (by) => {
      const { client, seen } = await plannedThenEstimatedUnlisted(by)

      // The placement or move gives web#1 its plan, so the estimate, which fails, would have moved
      // no issue and decided no end of a list.
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(client.sent.map(({ path }) => path)).toEqual([
        by === "placement" ? "/api/plan/place" : "/api/board/move",
        "/api/board/move",
        "/api/board/move",
      ])
      expect(column(await client.fetchBoard("default"))).toEqual(seen)
    },
  )

  it.each(["placement", "move"] as const)(
    "is sent beside an issue at an end once a %s failed that the page took for giving a New issue no read lists since its plan before an estimate, as the session keeps where a read last listed it",
    async (by) => {
      const { client, seen } = await plannedThenEstimatedUnlisted(by)

      // The estimate then gives web#1 its first plan, after every other, which the page took the
      // placement or move for; but the session keeps web#1's last listing (`OrgReads.seen`), in
      // In Progress, so its plan decided no end of Todo.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(client.sent.map(({ path }) => path)).toEqual([
        "/api/plan/points",
        "/api/board/move",
        "/api/board/move",
      ])
      expect(column(await client.fetchBoard("default"))).toEqual(seen)
    },
  )

  it("is not sent beside an issue at an end once an estimate failed of a New issue whose placement before it was not sent", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 1, inProgress.name)]),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#4 goes to the top of the backlog, and the New web#1 directly
    // below it; then the placement of api#4 fails, so the page shows web#1 New again, and the
    // member estimates it.
    const top = client.place("default", { key: "acme/api#4", toSprint: null, target: TOP_END })
    client.place("default", {
      key: "acme/web#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#1" },
    })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    const estimated = client.estimate("default", "acme/web#1", 3)
    expect(estimated).toMatchObject({ fromNew: true })
    // On the board, api#3 goes to the top of In Progress, directly above web#1; then, on the Plan
    // page, the New api#6 goes directly above api#3.
    const toEnd = client.move("default", toTop("acme/api#3", inProgress.name))
    client.place("default", {
      key: "acme/api#6",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#5", beforeKey: "acme/api#3" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      ...backlog(1, 2, 4, 5, 6, 3),
      "web#1",
    ])

    // The placement of web#1 is not sent, so it gives web#1 no plan, and the estimate would have
    // given it its first, after every other, which the page showed: without it, In Progress has no
    // planned issue, so api#3 keeps its rank above api#5, and the server would refuse api#6's drop.
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: top, outcome: "failed" },
    })
    expect(client.sent).toEqual([])
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: estimated, outcome: "failed", end: toEnd },
    })
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move"])
  })

  /**
   * A session where the member put api#3 at the top of Todo or the backlog by `first` and, once api
   * was renamed service and the page read again, put service#3 at the bottom of Todo or the backlog
   * `on` the board or the Plan page, and then service#6 directly above it on the board.
   */
  const renamedEnd = async (on: "the board" | "the Plan page", first: "placement" | "move") => {
    const { client, ok, order, forgejo } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    const { board } = await client.readBoard("default")
    await client.readPlan("default")
    // Offline, api#3 goes to the top of the backlog on the Plan page, or of Todo on the board;
    // then someone renames api to service and puts service on the board, and both views read
    // again, so no read lists api#3.
    if (first === "placement") {
      client.place("default", { key: "acme/api#3", toSprint: null, target: TOP_END })
    } else {
      client.move("default", toTop("acme/api#3", "todo"))
    }
    forgejo.renameRepo("acme", "api", "service")
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: board.version,
      name: board.name,
      repos: ["service"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard("default")
    await client.readPlan("default")
    // The same issue, service#3, goes to the bottom of Todo or of the backlog, and then, on the
    // board, service#6 directly above it.
    const bottom = { _tag: "End", end: "bottom" } as const
    if (on === "the board") {
      client.move("default", { key: "acme/service#3", toColumn: "todo", target: bottom })
    } else {
      client.place("default", { key: "acme/service#3", toSprint: null, target: bottom })
    }
    client.drop("default", {
      key: "acme/service#6",
      toColumn: "todo",
      afterKey: "acme/service#5",
      beforeKey: "acme/service#3",
    })
    const seen = ["service#1", "service#2", "service#4", "service#5", "service#6", "service#3"]
    // The page knows the server refuses the write by the old name (`namedBy`), so it shows nowhere
    // a board move of the issue after it, which is not sent, nor the drop beside where it puts it.
    expect(column(client.views().boards.get("default"))).toEqual(
      on === "the board" && first === "move" ? [1, 2, 3, 4, 5, 6].map((n) => `service#${n}`) : seen,
    )
    // The server refuses the write by the old name, as of a repository the board no longer reads.
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "off_board" },
    })
    return { client, seen }
  }

  it.each([
    ["the board", "placement"],
    ["the Plan page", "placement"],
    ["the Plan page", "move"],
  ] as const)(
    "is sent beside an issue at an end, moved there on %s under its repository's new name, once the member's %s of it under the old name failed",
    async (on, first) => {
      const { client, seen } = await renamedEnd(on, first)

      // The write by the old name was of service#3 itself, so it decided no end of its list.
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(column(await client.fetchBoard("default"))).toEqual(seen)
    },
  )

  it("does not send a board move under its repository's new name once the member's move of it under the old name failed, nor rest a drop on it", async () => {
    const { client } = await renamedEnd("the board", "move")

    // A move of an issue whose earlier move failed is not sent, whatever name each names its
    // repository by.
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: expect.any(MoveSkipped),
    })
    // The page showed the move nowhere, so the drop rests on no write and is sent; the server
    // refuses it, as service#3 is still above service#5.
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "board_changed" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(
      [1, 2, 3, 4, 5, 6].map((n) => `service#${n}`),
    )
  })

  it.each([
    ["keeps", false],
    ["gets back its name while the placement is saved, and loses it again after", true],
  ] as const)(
    "is placed beside an issue as another board's plan shows it under its repository's new name, never where a placement on its way by the old name put it, when the repository %s",
    async (_, back) => {
      const { client, forgejo, order, boardOver } = await session([
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
        repo("web", WEB, [issue("web", 1)]),
      ])
      await order(["acme/api#1", "acme/api#2", "acme/web#1"])
      expect(backlogOf(await client.readPlan("default"))).toEqual(["api#1", "api#2", "web#1"])
      // Offline, on the Plan page, web#1 goes to the top of the backlog; then web is renamed
      // legacy, and the plan of board B, which reads api and legacy, is read while the default
      // board's plan stays cached.
      client.place("default", { key: "acme/web#1", toSprint: null, target: TOP_END })
      forgejo.renameRepo("acme", "web", "legacy")
      const b = await boardOver("B", ["api", "legacy"])
      await client.readPlan(b)
      // The issue shows under its new name alone, where B's read has it: the server refuses a
      // placement by a name its repository no longer has, so no write on its way put it there.
      const views = client.views()
      expect(backlogOf(views.plans.get("default"))).toEqual(["api#1", "api#2"])
      expect(backlogOf(views.plans.get(b))).toEqual(["api#1", "api#2", "legacy#1"])
      expect(views.placedBy.get("acme/legacy#1")).toBeUndefined()
      // On B, the New api#3 goes between api#2 and legacy#1.
      client.place(b, {
        key: "acme/api#3",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/legacy#1" },
      })
      expect(backlogOf(client.views().plans.get(b))).toEqual([
        "api#1",
        "api#2",
        "api#3",
        "legacy#1",
      ])

      if (back) forgejo.renameRepo("acme", "legacy", "web")
      const first = await client.step()
      if (back) forgejo.renameRepo("acme", "web", "legacy")
      const drop = await client.step()
      if (back) {
        // The first placement is saved by the name web had back, so the server finds legacy#1 above
        // api#2 and refuses the drop, which it places nowhere.
        expect(first).toMatchObject(fulfilled)
        expect(drop).toMatchObject({ status: "rejected", reason: { code: "neighbour_moved" } })
        expect(backlogOf(await client.fetchPlan(b))).toEqual(["legacy#1", "api#1", "api#2"])
      } else {
        expect(first).toMatchObject({ status: "rejected", reason: { code: "off_board" } })
        expect(drop).toMatchObject(fulfilled)
        expect(backlogOf(await client.fetchPlan(b))).toEqual([
          "api#1",
          "api#2",
          "api#3",
          "legacy#1",
        ])
      }
    },
  )

  it("is sent beside an issue at an end once a move made before that end is sure to be skipped", async () => {
    const { client, order } = await session([
      repo("api", API, [1, 2, 3, 5].map((n) => issue("api", n)).concat(issue("api", 4, REVIEW))),
    ])
    await order(backlog(1, 2, 3, 4, 5).map((key) => `acme/${key}`))
    await client.readBoard("default")
    // Offline, on the board, api#1 goes to the top of Review and then to its bottom, below api#4;
    // then api#2 goes to the bottom of Review, below api#1.
    const first = client.move("default", toTop("acme/api#1", REVIEW))
    client.move("default", { key: "acme/api#1", toColumn: REVIEW, target: BOTTOM_END })
    client.move("default", { key: "acme/api#2", toColumn: REVIEW, target: BOTTOM_END })
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: ["api#3", "api#5"],
      [REVIEW]: ["api#4", "api#1", "api#2"],
    })
    // The first move fails, so the second is not sent, and the board shows api#2 directly below
    // api#4; then api#3 goes between them while the second waits.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    client.drop("default", {
      key: "acme/api#3",
      toColumn: REVIEW,
      afterKey: "acme/api#4",
      beforeKey: "acme/api#2",
    })
    const seen = { todo: ["api#1", "api#5"], [REVIEW]: ["api#4", "api#3", "api#2"] }
    expect(layout(client.views().boards.get("default"))).toEqual(seen)

    expect(await client.step()).toMatchObject({ status: "rejected", reason: { after: first } })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(layout(await client.fetchBoard("default"))).toEqual(seen)
  })

  it("is sent beside an issue at an end once an estimate of a planned issue made before that end was lost while a drag held the plan", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4).map((key) => `acme/${key}`))
    const plan = { kind: "plan", board: "default" } as const
    await client.open(plan)
    await client.landAll()
    // Offline, on the Plan page, the planned api#1 gets an estimate, and api#2 goes to the bottom of
    // the backlog, below api#4.
    client.estimate("default", "acme/api#1", 3)
    client.place("default", { key: "acme/api#2", toSprint: null, target: BOTTOM_END })
    // The member starts a drag while the estimate goes, whose answer a gateway loses; the drag holds
    // the plan from the read after it.
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()
    // The drag ends, and the page makes its drop: the New api#5 between api#4 and api#2.
    end()
    client.place("default", {
      key: "acme/api#5",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#2" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(1, 3, 4, 5, 2))

    // api#1 had a plan, so the estimate decided no end of a list.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(1, 3, 4, 5, 2))
    await client.landAll()
    client.close(plan)
  })

  it("is not sent beside an issue at an end once an estimate of a New issue made before that end could not be confirmed while a drag held the plan", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3, 4).map((key) => `acme/${key}`))
    const plan = { kind: "plan", board: "default" } as const
    await client.open(plan)
    await client.landAll()
    // As above, but the estimate is of the New api#5, which it gives a plan after every other, so
    // api#2 goes below api#5; and the estimate is not saved, though the page cannot tell.
    const estimate = client.estimate("default", "acme/api#5", 3)
    const toEnd = client.place("default", { key: "acme/api#2", toSprint: null, target: BOTTOM_END })
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await client.landAll()
    end()
    client.place("default", {
      key: "acme/api#6",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#2" },
    })

    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: estimate, outcome: "unconfirmed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#2, whose place at the end of its list depended on the estimate of api#5, which could not be confirmed.",
    )
    await client.landAll()
    client.close(plan)
  })

  it("names the move of another repository's issue under the key as the one that decided an end", async () => {
    const { client, ok, order, forgejo } = await session([
      repo("api", API, [issue("api", 3)]),
      repo(
        "next",
        NEXT,
        [1, 2, 3, 4, 5].map((n) => issue("next", n)),
      ),
    ])
    await order(["acme/api#3", "acme/next#1", "acme/next#2", "acme/next#4"])
    const { board } = await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, next#2 goes to the top of the backlog and api#3 to its bottom; then
    // someone renames api to legacy, next takes its name, and the board shows only api, which the
    // page reads again.
    client.place("default", { key: "acme/next#2", toSprint: null, target: TOP_END })
    const original = client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: BOTTOM_END,
    })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "next", "api")
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: board.version,
      name: board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readBoard("default")
    await client.readPlan("default")
    // The New api#3, next#3 before, goes to the bottom of the backlog, and then, on the board, the
    // New api#5 directly above it.
    const toEnd = client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: BOTTOM_END,
    })
    client.drop("default", {
      key: "acme/api#5",
      toColumn: "todo",
      afterKey: "acme/api#4",
      beforeKey: "acme/api#3",
    })

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: original, outcome: "failed", end: toEnd },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#3, whose place at the end of its list depended on the move of another issue previously named api#3, which could not be saved.",
    )
  })

  it("names another new issue of the same title as the one whose creation decided an end", async () => {
    const { client, order } = await session([
      repo("api", API, [1, 2, 3, 7].map((n) => issue("api", n)).concat(issue("api", 6, REVIEW))),
    ])
    await order(backlog(1, 2, 3, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, a new issue goes to the top of Review, directly above api#6, then
    // another of the same title above it; then, on the Plan page, the New api#7 goes between api#3
    // and the second.
    const first = client.create("default", { repo: "api", title: "Fresh", column: REVIEW })
    const second = client.create("default", { repo: "api", title: "Fresh", column: REVIEW })
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: second.key },
    })

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "failed", end: second, own: false },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to the new issue “Fresh”, whose place at the end of its column depended on the creation of another new issue “Fresh”, which could not be saved.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/issues"])
  })

  it("is sent beside issues no write on its way placed, though a failed placement decided the end that an issue shown above it went to", async () => {
    const { client, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5, 7].map((n) => issue("api", n)).concat(issue("api", 6, REVIEW)),
      ),
    ])
    await order(backlog(1, 2, 3, 4, 5, 6).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the Plan page, api#6 of Review goes between api#1 and api#2; then, on the board,
    // api#5 goes to the bottom of Review, directly below it; then, on the Plan page, the New api#7
    // goes between api#3 and api#4, which no write on its way placed.
    client.place("default", {
      key: "acme/api#6",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    client.move("default", { key: "acme/api#5", toColumn: REVIEW, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#7",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#4" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(1, 6, 5, 2, 3, 7, 4))

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#6 keeps its rank at the end, so api#5 goes below it there, past api#7's drop; the drop
    // names neither, so it goes, and lands between the issues it names.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)?.body).toMatchObject({
      number: 7,
      place: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#4" },
    })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(1, 2, 3, 7, 4, 6, 5))
  })

  it("is sent beside issues no write on its way placed, though someone else closed the card at the top of the column a new issue shown above it went to", async () => {
    const { client, forgejo, order } = await session([
      repo("api", API, [issue("api", 1)].concat([2, 3, 4].map((n) => issue("api", n, REVIEW)))),
    ])
    await order(backlog(1, 2, 3).map((key) => `acme/${key}`))
    await client.readBoard("default")
    await client.readPlan("default")
    // Offline, on the board, a new issue goes to the top of Todo, directly above api#1; then, on the
    // Plan page, the New api#4 gets an estimate, which plans it after every other issue, and api#2
    // goes between api#3 and api#4.
    const created = client.create("default", { repo: "api", title: "Fresh", column: "todo" })
    client.estimate("default", "acme/api#4", 3)
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#4" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      created.key,
      ...backlog(1, 3, 2, 4),
    ])
    // Someone else closes api#1, so no planned card is left in Todo for the new issue to go above.
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    closed.state = "closed"
    closed.closed_at = "2026-11-07T08:00:00Z"
    closed.updated_at = "2026-11-07T08:00:00Z"

    // The new issue goes after every plan, and api#4 after it; api#2 lands between the issues it
    // names all the same, above the new issue the page showed at the top.
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
    expect(client.sent.at(-1)?.body).toMatchObject({
      number: 2,
      place: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#4" },
    })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlog(3, 2, 5, 4))
  })

  /**
   * api#1 to api#3 of Todo, in the backlog in that order, and an empty planned sprint, read on the
   * board and its plan. Offline, on the Plan page, api#1 goes to the sprint; then, on the board,
   * api#2 goes to the empty Review, which keeps its rank, api#1 to the top of Review, directly above
   * it, and api#3 between them; a save of the board's settings, unchanged, comes before the move of
   * api#2 when `saved` is "first", and after it otherwise.
   */
  const settingsBetweenEnds = async (saved: "first" | "between") => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2, 3].map((n) => issue("api", n)),
      ),
    ])
    await order(backlog(1, 2, 3).map((key) => `acme/${key}`))
    const sprint = await addSprint(ok)
    await client.readBoard("default")
    await client.readPlan("default")
    const placed = client.place("default", {
      key: "acme/api#1",
      toSprint: sprint.id,
      target: BOTTOM_END,
    })
    if (saved === "first") client.saveSettings("default", {})
    const toEnd = client.move("default", toTop("acme/api#2", REVIEW))
    if (saved === "between") client.saveSettings("default", {})
    client.move("default", toTop("acme/api#1", REVIEW))
    client.drop("default", {
      key: "acme/api#3",
      toColumn: REVIEW,
      afterKey: "acme/api#1",
      beforeKey: "acme/api#2",
    })
    const seen = { todo: [], [REVIEW]: ["api#1", "api#3", "api#2"] }
    expect(layout(client.views().boards.get("default"))).toEqual(seen)
    return { client, placed, toEnd, seen }
  }

  it("is sent beside an issue at the top of a column once a placement failed of the issue above it, made before the end below it, though a settings save came before the issue's own end", async () => {
    const { client, seen } = await settingsBetweenEnds("between")
    // api#1 was in Todo and the sprint when api#2 went to the top of Review, which the save came
    // after, so the placement could not decide that end, and api#1's own placement decides none of
    // the end its own move goes to.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled, fulfilled])
    expect(client.sent.at(-1)?.body).toMatchObject({ number: 3, toColumn: REVIEW })
    expect(layout(await client.fetchBoard("default"))).toEqual(seen)
  })

  it.each([
    ["refused below 500", "refuse", REJECTED],
    ["saved", "step", fulfilled],
    ["lost, which may have been saved", "failAtGateway", REJECTED],
  ] as const)(
    "is sent beside an issue at the top of a column once a placement failed made before a settings save of the same repositories that came before that end, however long the drop then waits: %s",
    async (_, turn, answer) => {
      const { client, seen } = await settingsBetweenEnds("first")
      // The save reads api whatever it did, and the placement had api#1 in Todo and the sprint
      // alone, so it could not decide where the top of Review was when api#2 went there.
      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client[turn]()).toMatchObject(answer)
      client.passTime(10 * 60 * 1000)
      expect(layout(client.views().boards.get("default"))).toEqual(seen)
      expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
      expect(client.sent.at(-1)?.body).toMatchObject({ number: 3, toColumn: REVIEW })
      expect(layout(await client.fetchBoard("default"))).toEqual(seen)
    },
  )

  // Board A reads api, and B web and docs. web#5 of Review, docs#1, web#2, api#6 of Review, api#3,
  // and api#4 are in the backlog in that order, read on both boards. Offline, on B, docs#1 goes to
  // the top of Review and web#2 above it; A's settings are saved with web; and on A, api#3 goes to
  // the bottom of Review, and api#4 between api#6 and it. The move of docs#1 decided where the top
  // of B's Review was, which no settings of A read, and web#2's move decided where the bottom of
  // A's Review was only should the save put web on A, so docs#1's move decided it only then too.
  it.each([
    ["refused below 500", "refuse", true],
    ["saved", "step", false],
  ] as const)(
    "is sent beside an issue at the end of a column once a move failed that decided an end before it only through a settings save, only once the save put no issue in that column: %s",
    async (_, turn, sent) => {
      const { client, order, boardOver } = await session([
        repo("api", API, [issue("api", 3), issue("api", 4), issue("api", 6, REVIEW)]),
        repo("web", WEB, [issue("web", 2), issue("web", 5, REVIEW)]),
        repo("docs", DOCS, [issue("docs", 1)]),
      ])
      await order(
        ["web#5", "docs#1", "web#2", "api#6", "api#3", "api#4"].map((key) => `acme/${key}`),
      )
      const a = await boardOver("A", ["api"])
      const b = await boardOver("B", ["web", "docs"])
      await client.readBoard(a)
      await client.readBoard(b)
      const reorder = client.move(b, toTop("acme/docs#1", REVIEW))
      client.move(b, toTop("acme/web#2", REVIEW))
      client.saveSettings(a, { repos: ["api", "web"] })
      const toEnd = client.move(a, { key: "acme/api#3", toColumn: REVIEW, target: BOTTOM_END })
      client.drop(a, {
        key: "acme/api#4",
        toColumn: REVIEW,
        afterKey: "acme/api#6",
        beforeKey: "acme/api#3",
      })
      const seen = ["web#2", "web#5", "api#6", "api#4", "api#3"]
      expect(column(client.views().boards.get(a), REVIEW)).toEqual(seen)

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client[turn]()).toMatchObject({ status: sent ? "rejected" : "fulfilled" })
      const where = sent ? ["api#6", "api#4", "api#3"] : ["web#2", "web#5", "api#6", "api#3"]
      expect(column(client.views().boards.get(a), REVIEW)).toEqual(where)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(
        sent
          ? fulfilled
          : { status: "rejected", reason: { neighbour: reorder, outcome: "failed", end: toEnd } },
      )
      expect(column(await client.fetchBoard(a), REVIEW)).toEqual(where)
    },
  )

  /**
   * On 14 November, with the 14-day Done window from 31 October, the default board's active sprint
   * began on 1 October, and its planned sprint holds api#2, closed on 10 October, the open api#3,
   * api#4, closed on 5 November, and the open api#5, in that order; api#6 is New. The member opened
   * the Plan page alone, so the page holds the plan's read, whose window reaches back to the active
   * sprint's first day, and no read of the board. Offline, the active sprint is closed.
   */
  const closeWithPlanAlone = async () => {
    const { client, ok, forgejo, clock } = await session([
      repo(
        "api",
        API,
        [2, 3, 4, 5, 6].map((n) => issue("api", n)),
      ),
    ])
    const active = await addSprint(ok, {
      name: "Sprint 1",
      startsOn: "2026-10-01",
      endsOn: "2026-11-20",
    })
    await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
    const sprint = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    for (const number of [2, 3, 4, 5]) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: sprint.id,
        place: BOTTOM_END,
      })
    }
    for (const [number, at] of [
      [2, "2026-10-10T09:00:00Z"],
      [4, "2026-11-05T09:00:00Z"],
    ] as const) {
      const closed = forgejo.issue("acme", "api", number)
      if (closed === undefined) throw new Error(`acme/api#${number} is not in the fake`)
      Object.assign(closed, { state: "closed", closed_at: at, updated_at: at })
    }
    clock.advance(7 * 24 * 60 * 60 * 1000)
    const read = await client.readPlan("default")
    expect(read.closedSince).toBe("2026-10-01T00:00:00.000Z")
    expect(sprintItems(read, sprint.id)).toEqual(["api#2", "api#3", "api#4", "api#5"])
    client.changeSprint("default", active.id, { rollover: null })
    return { client, sprint: sprint.id }
  }

  it("lists a sprint by the Done window once a close of the active sprint on its way ends it, with no read of the board", async () => {
    const { client, sprint } = await closeWithPlanAlone()
    // The board has no active sprint once the close comes, so the server lists the sprint's closed
    // issues from the Done window's start, after api#2 closed: no drop may name it.
    const shown = ["api#3", "api#4", "api#5"]
    expect(sprintItems(client.views().plans.get("default"), sprint)).toEqual(shown)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(await client.fetchPlan("default"), sprint)).toEqual(shown)
  })

  it("is sent beside an issue closed within the Done window once a close of the active sprint on its way ends it, with no read of the board", async () => {
    const { client, sprint } = await closeWithPlanAlone()
    client.place("default", {
      key: "acme/api#6",
      toSprint: sprint,
      target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#5" },
    })
    const seen = ["api#3", "api#4", "api#6", "api#5"]
    expect(sprintItems(client.views().plans.get("default"), sprint)).toEqual(seen)
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(sprintItems(await client.fetchPlan("default"), sprint)).toEqual(seen)
  })

  /**
   * The board Other reads api, as the default board does. api#1 and api#2 are in the backlog, in
   * that order, and api#3, api#4, and api#5 are New, all in Todo. The page reads both boards and
   * their plans. `learnGone`: someone deletes Other, and the page's read of Other's History answers
   * 404 board_not_found, while Other's board and plan reads stay cached. `intercept` answers
   * Forgejo's requests as in `session`.
   */
  const goneOther = async (
    hooks: TurnHooks = {},
    intercept: FakeForgejoFixtures["intercept"] = () => undefined,
  ) => {
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4, 5].map((n) => issue("api", n)),
        ),
      ],
      intercept,
      hooks,
    )
    const other = await all.boardOver("Other", ["api"])
    await all.seed(API, 1, "a1")
    await all.seed(API, 2, "a2")
    for (const board of ["default", other]) {
      await all.client.readBoard(board)
      await all.client.readPlan(board)
    }
    const learnGone = async () => {
      await all.ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await all.client.open({ kind: "history", board: other })
      await all.client.landAll()
      const read = all.client.queryClient.getQueryState(historyQueryKey("acme", other))
      expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
    }
    return { ...all, other, learnGone }
  }

  /**
   * A write on Other (`goneOther`) of api#3 to the `end` of Todo or the backlog, and a drop of api#4
   * on the default board's `view` beside the issue at that end, made `made` the page learned that
   * Other is gone: the server refuses the write as 404 board_not_found, so the issue stays New, and
   * a drop made before rests on that write, which the page does not send, while one made after
   * rests on nothing and is sent.
   */
  const GONE_WRITES = (["board", "plan"] as const).flatMap((view) =>
    (["top", "bottom"] as const).flatMap((end) =>
      (["before", "after"] as const).map((made) => [view, end, made] as const),
    ),
  )

  it.each(GONE_WRITES)(
    "shows nowhere a write on a board whose History answered 404, and a drop on the default %s beside the New issue it takes to the %s, made %s the page knew, where the server puts it, sent only when it rests on nothing refused",
    async (view, end, made) => {
      const { client, other, learnGone } = await goneOther()
      const target = end === "top" ? TOP_END : BOTTOM_END
      const shown = () =>
        view === "board"
          ? column(client.views().boards.get("default"))
          : backlogOf(client.views().plans.get("default"))
      const saved = async () =>
        view === "board"
          ? column(await client.fetchBoard("default"))
          : backlogOf(await client.fetchPlan("default"))
      const writeOnOther = () =>
        view === "board"
          ? client.move(other, { key: "acme/api#3", toColumn: "todo", target })
          : client.place(other, { key: "acme/api#3", toSprint: null, target })
      const drop = ([afterKey, beforeKey]: readonly [string, string]) => {
        const keys = { afterKey: `acme/${afterKey}`, beforeKey: `acme/${beforeKey}` }
        return view === "board"
          ? client.drop("default", { key: "acme/api#4", toColumn: "todo", ...keys })
          : client.place("default", {
              key: "acme/api#4",
              toSprint: null,
              target: { _tag: "Between", ...keys },
            })
      }
      const before = shown()
      expect(before).toEqual(
        view === "board" ? ["api#1", "api#2", "api#3", "api#4", "api#5"] : ["api#1", "api#2"],
      )
      if (made === "after") await learnGone()
      const written = writeOnOther()
      const atEnd = end === "top" ? ["api#3", "api#1", "api#2"] : ["api#1", "api#2", "api#3"]
      const tail = view === "board" ? ["api#4", "api#5"] : []
      if (made === "before") {
        // The page shows api#3 at the end, and the drop beside it there, which rests on the write.
        expect(shown()).toEqual([...atEnd, ...tail])
        drop(end === "top" ? ["api#3", "api#1"] : ["api#2", "api#3"])
        await learnGone()
        // Once the page knows Other is gone, neither shows: the server refuses the write, and the
        // page does not send the drop.
        expect(shown()).toEqual(before)
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { status: 404, code: "board_not_found" },
        })
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { neighbour: written, outcome: "failed" },
        })
      } else {
        // The write shows nowhere and ranks nothing, so the drop beside the issue at the end rests
        // on nothing, and the server takes it.
        const views = client.views()
        expect(shown()).toEqual(before)
        expect(views.movesNone.has(written)).toBe(true)
        expect(views.placedBy.get("acme/api#3")).toBeUndefined()
        drop(["api#1", "api#2"])
        const dropped = ["api#1", "api#4", "api#2"]
        expect(shown()).toEqual(view === "board" ? [...dropped, "api#3", "api#5"] : dropped)
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { status: 404, code: "board_not_found" },
        })
        expect(await client.step()).toMatchObject(fulfilled)
      }
      expect(await saved()).toEqual(shown())
    },
  )

  it.each(["before", "after"] as const)(
    "sends a move of a card on the default board made %s the page knew Other gone, after a move of it on Other, only when it starts where the server has the card",
    async (made) => {
      const { client, other, learnGone } = await goneOther()
      const shown = () => layoutOf(client.views().boards.get("default"))
      const layoutOf = (board: ShownBoard | undefined) => ({
        todo: column(board),
        done: column(board, "done"),
      })
      const before = shown()
      expect(before).toEqual({ todo: ["api#1", "api#2", "api#3", "api#4", "api#5"], done: [] })
      if (made === "after") await learnGone()
      client.move(other, toTop("acme/api#3", "done"))
      if (made === "before") {
        // The default board shows api#3 in Done, where the move on Other puts it, and the member
        // moves it back to Todo from there, a move that rests on the one on Other.
        expect(shown()).toEqual({ todo: ["api#1", "api#2", "api#4", "api#5"], done: ["api#3"] })
        client.move("default", toTop("acme/api#3", "todo"))
        await learnGone()
        expect(shown()).toEqual(before)
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { status: 404, code: "board_not_found" },
        })
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: expect.any(MoveSkipped),
        })
      } else {
        // The move on Other shows nowhere, so the default board shows api#3 in Todo, and a move of
        // it from there rests on nothing the server refuses.
        expect(shown()).toEqual(before)
        client.move("default", toTop("acme/api#3", "done"))
        expect(shown()).toEqual({ todo: ["api#1", "api#2", "api#4", "api#5"], done: ["api#3"] })
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { status: 404, code: "board_not_found" },
        })
        expect(await client.step()).toMatchObject(fulfilled)
      }
      expect(layoutOf(await client.fetchBoard("default"))).toEqual(shown())
    },
  )

  it.each(["before", "after"] as const)(
    "shows nowhere a new issue on Other made %s the page knew Other gone, which the server refuses",
    async (made) => {
      const { client, other, forgejo, learnGone } = await goneOther()
      const todo = () => column(client.views().boards.get("default"))
      const before = todo()
      if (made === "after") await learnGone()
      const created = client.create(other, { repo: "api", title: "Fresh", column: "todo" })
      if (made === "before") {
        // The new issue shows at the top of Todo on every board that reads api.
        expect(todo()).toEqual([created.key, ...before])
        await learnGone()
      }
      expect(todo()).toEqual(before)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 404, code: "board_not_found" },
      })
      expect(forgejo.issue("acme", "api", 6)).toBeUndefined()
      expect(column(await client.fetchBoard("default"))).toEqual(todo())
    },
  )

  it("shows nowhere a settings save of Other made before the page knew Other gone, which the server refuses", async () => {
    const { client, other, learnGone } = await goneOther()
    const columns = () =>
      client
        .views()
        .boards.get(other)
        ?.columns.map((each) => each.key)
    const read = columns()
    expect(read).toContain(REVIEW)
    client.saveSettings(other, { hidden: [REVIEW] })
    expect(columns()).not.toContain(REVIEW)
    await learnGone()
    expect(columns()).toEqual(read)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 404, code: "board_not_found" },
    })
  })

  it("shows nowhere a deletion of Other's sprint made before the page knew Other gone, and sends a placement of its issue made since from where the server has it", async () => {
    const { client, other, sprint, rollOver, deleteOther } = await sprintOnOther()
    client.changeSprint(other, sprint.id, "SprintDelete")
    // Someone else closes the sprint into Other's planned one, deletes that, and deletes Other:
    // api#1 is in the backlog, three list changes on, not two as the deletion would leave it.
    await rollOver()
    await deleteOther()
    await client.open({ kind: "history", board: other })
    await client.landAll()
    const history = client.queryClient.getQueryState(historyQueryKey("acme", other))
    expect(history?.error).toMatchObject({ status: 404, code: "board_not_found" })
    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

    // The page knows Other gone, so it does not send the deletion, and takes the server's answer to
    // every write on Other as 404 `board_not_found` (`knownSprintRefusal`).
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 404, code: "board_not_found" },
    })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(lastFrom(client)).toContainEqual({ sprint: null, listChanges: 3 })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#1", "api#2"])
  })

  it.each(["board", "plan"] as const)(
    "shows a write on Other's %s sent before the page knew Other gone, which the server saved before Other's deletion, where the server put it",
    async (view) => {
      const { client, other, learnGone } = await goneOther()
      if (view === "board") client.move(other, toTop("acme/api#3", "todo"))
      else client.place(other, { key: "acme/api#3", toSprint: null, target: TOP_END })
      // The server saved the write, and a gateway lost its answer; then someone deletes Other, and
      // the page learns it, as no read lands while the write's answer is on its way.
      expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
      await learnGone()

      const shown = backlogOf(client.views().plans.get("default"))
      expect(shown).toEqual(["api#3", "api#1", "api#2"])
      expect(backlogOf(await client.fetchPlan("default"))).toEqual(shown)
    },
  )

  /** Adds `count` sprints to `board`, each holding nothing, and starts and closes each. */
  const addClosedSprints = async (
    ok: (path: string, body: unknown) => Promise<unknown>,
    board: string,
    count: number,
  ) => {
    for (let n = 1; n <= count; n += 1) {
      const fields = { name: `Sprint 0.${n}`, startsOn: "2026-10-12", endsOn: "2026-10-23" }
      const done = await addSprint(ok, fields, board)
      const started = { org: "acme", sprint: done.id, version: done.version }
      await ok("/api/sprints/start", started)
      await ok("/api/sprints/close", { ...started, version: done.version + 1, rollover: null })
    }
  }

  /**
   * Other's active sprint holds api#1, one list change on, and its planned sprint nothing; api#2 is
   * in the backlog, after api#1's rank. `closedBefore` sprints of Other, each holding nothing, were
   * added, started, and closed before them. The page reads both boards and their plans, so the
   * default board's plan lists api#1 in Other's sprint. Then someone ends the sprint as `ended`
   * says. `hooks` run around each write's turn in the member's client.
   */
  const sprintOnOther = async (
    d1 = historyRaceD1(env.DB),
    closedBefore = 0,
    hooks: TurnHooks = {},
  ) => {
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
      ],
      () => undefined,
      hooks,
      { DB: d1.db },
    )
    const { client, ok, seed, boardOver } = all
    const other = await boardOver("Other", ["api"])
    await addClosedSprints(ok, other, closedBefore)
    const sprint = await addSprint(ok, FIELDS, other)
    const planned = await addSprint(
      ok,
      { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
      other,
    )
    for (const [number, board, toSprint] of [
      [1, other, sprint.id],
      [2, "default", null],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    await seed(API, 1, "a1")
    await seed(API, 2, "a2")
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    for (const board of ["default", other]) {
      await client.readBoard(board)
      await client.readPlan(board)
    }
    const cached = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(cached?.items.find((item) => item.key === "acme/api#1")?.plan?.sprint).toBe(sprint.id)
    const active = { org: "acme", sprint: sprint.id, version: sprint.version + 1 }
    return {
      ...all,
      other,
      sprint,
      planned,
      d1,
      deleteSprint: () => ok("/api/sprints/delete", active),
      rollOver: async () => {
        await ok("/api/sprints/close", { ...active, rollover: planned.id })
        await ok("/api/sprints/delete", {
          org: "acme",
          sprint: planned.id,
          version: planned.version,
        })
      },
      deletePlanned: () =>
        ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version }),
      deleteOther: () => ok("/api/boards/delete", { org: "acme", board: other, version: 1 }),
    }
  }

  /** The lists the member's last request named the issue in (`PlaceIssueRequest.from`). */
  const lastFrom = (client: OrgClient) =>
    (client.sent.at(-1)?.body as { readonly from?: ReadonlyArray<InList> } | undefined)?.from

  it.each(["top", "bottom"] as const)(
    "places at the %s of the backlog an issue a rollover on Other sent there before Other's deletion, which a History read that raced the deletion answered 404, from every count of list changes the page cannot tell, which the server takes",
    async (end) => {
      const { client, other, rollOver, deleteOther, d1 } = await sprintOnOther()
      // api#1 went to the planned sprint and then to the backlog, three list changes on.
      await rollOver()
      d1.race("before", async () => {
        await deleteOther()
      })
      await client.open({ kind: "history", board: other })
      await client.landAll()
      expect(d1.raced()).toBe(true)
      const read = client.queryClient.getQueryState(historyQueryKey("acme", other))
      expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", {
        key: "acme/api#1",
        toSprint: null,
        target: end === "top" ? TOP_END : BOTTOM_END,
      })
      const shown = backlogOf(client.views().plans.get("default"))
      expect(shown).toEqual(end === "top" ? ["api#1", "api#2"] : ["api#2", "api#1"])

      expect(await client.step()).toMatchObject(fulfilled)
      expect(lastFrom(client)).toContainEqual({ sprint: null, listChanges: 3 })
      expect(backlogOf(await client.fetchPlan("default"))).toEqual(shown)
    },
  )

  /**
   * How the page knows of Other after History, read once someone deleted Other's sprint, left the
   * sprint out: nothing more; a read of Other's board sent after that History came, which shows
   * Other outlived it; or that Other is gone, by its plan read's 404 once someone deleted its
   * planned sprint and Other, with or without that board read before. History lists the planned
   * sprint open, so it read Other's sprints while Other stood, as the server deletes no board with
   * an open sprint and adds none to a gone one: the sprint's own deletion ended it. Without `open`,
   * someone deleted the planned sprint before History too, which then lists no open sprint, and
   * may have read Other's sprints after Other's deletion, as an older server read them after the
   * board, so once Other is gone the page cannot tell the sprint's deletion from a close.
   */
  const AFTER_HISTORY = {
    "nothing more": { open: true, shown: false, gone: false, from: [2] },
    "a read of Other's board since": { open: true, shown: true, gone: false, from: [2] },
    "that Other is gone": { open: true, shown: false, gone: true, from: [2] },
    "a read of Other's board since, and then that Other is gone": {
      open: true,
      shown: true,
      gone: true,
      from: [2],
    },
    "that Other is gone, after History that listed no open sprint": {
      open: false,
      shown: false,
      gone: true,
      from: [2, 3],
    },
  } as const

  it.each(Object.keys(AFTER_HISTORY) as ReadonlyArray<keyof typeof AFTER_HISTORY>)(
    "places an issue of a sprint History left out from the backlog one list change on, or at each count the page cannot tell once Other is gone unless History listed an open sprint of Other or a read showed Other outlived it, when the page knows %s",
    async (after) => {
      const { open, shown, gone, from } = AFTER_HISTORY[after]
      const { client, other, planned, deleteSprint, deletePlanned, deleteOther } =
        await sprintOnOther()
      // Someone deleted the sprint, which returned api#1 to the backlog, two list changes on.
      await deleteSprint()
      if (!open) await deletePlanned()
      const history = await client.readHistory(other)
      expect(history).toMatchObject({ sprints: open ? [{ id: planned.id }] : [], closed: [] })
      if (shown) await client.readBoard(other)
      if (gone) {
        if (open) await deletePlanned()
        await deleteOther()
        await client.open({ kind: "plan", board: other })
        await client.landAll()
        const read = client.queryClient.getQueryState(planQueryKey("acme", other))
        expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
      }
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: BOTTOM_END })

      expect(await client.step()).toMatchObject(fulfilled)
      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#2", "api#1"])
    },
  )

  /**
   * Another member moves api#1, in the backlog `at` list changes on, into a sprint of the default
   * board and back to the backlog, two list changes more.
   */
  const moveOnTwice = async (ok: (path: string, body: unknown) => Promise<unknown>, at: number) => {
    const elsewhere = await addSprint(
      ok,
      { name: "Elsewhere", startsOn: "2026-11-23", endsOn: "2026-12-04" },
      "default",
    )
    const placed = { org: "acme", board: "default", repo: "api", number: 1, repoId: API }
    await ok("/api/plan/place", {
      ...placed,
      from: [{ sprint: null, listChanges: at }],
      toSprint: elsewhere.id,
      place: BOTTOM_END,
    })
    await ok("/api/plan/place", {
      ...placed,
      from: [{ sprint: elsewhere.id, listChanges: at + 1 }],
      toSprint: null,
      place: BOTTOM_END,
    })
  }

  /**
   * How someone ended Other's active sprint, which holds api#1 one list change on, after the page
   * read History of Other, which showed two sprints closed before it, the active one, and the
   * planned one, before Other's deletion: a deletion of the sprint, which returned api#1 to the
   * backlog two list changes on, then of the planned one; or a close into the planned sprint, then
   * its deletion, which returned api#1 to the backlog three list changes on. With `movedOn`,
   * another member then moves api#1 into a sprint of the default board and back to the backlog,
   * four list changes on. The closed sprints ended while the active one was open, so no close of
   * it or of any sprint after rolled api#1 over into them: the page names the backlog at two and
   * three list changes, by the planned sprint alone, and the server refuses a placement made on
   * the picture before the other member's moves.
   */
  const CLOSED_BEFORE = {
    "deleted it": { rolled: false, movedOn: false },
    "deleted it, and another member moved api#1 on twice": { rolled: false, movedOn: true },
    "closed it into the planned sprint and deleted that": { rolled: true, movedOn: false },
  } as const

  it.each(Object.keys(CLOSED_BEFORE) as ReadonlyArray<keyof typeof CLOSED_BEFORE>)(
    "places an issue of Other's active sprint, once Other is gone after someone %s, from the backlog at the counts only the sprints that may have taken its rollover leave, none History showed closed while it was open",
    async (ended) => {
      const { rolled, movedOn } = CLOSED_BEFORE[ended]
      const { client, ok, other, sprint, rollOver, deleteSprint, deletePlanned, deleteOther } =
        await sprintOnOther(undefined, 2)
      const history = await client.readHistory(other)
      expect(history.closed).toHaveLength(2)
      expect(history.sprints.map((each) => each.id)).toContain(sprint.id)
      if (rolled) await rollOver()
      else {
        await deleteSprint()
        await deletePlanned()
      }
      await deleteOther()
      await client.open({ kind: "plan", board: other })
      await client.landAll()
      const read = client.queryClient.getQueryState(planQueryKey("acme", other))
      expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(lastFrom(client)).toEqual([2, 3].map((listChanges) => ({ sprint: null, listChanges })))
      if (movedOn) {
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "plan_changed" },
        })
        expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#2", "api#1"])
      } else {
        expect(placed).toMatchObject(fulfilled)
        expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#1", "api#2"])
      }
    },
  )

  /** The page learns Other is gone, as Other's Plan page reads it and the server answers 404. */
  const learnOtherGone = async (client: OrgClient, other: string) => {
    await client.open({ kind: "plan", board: other })
    await client.landAll()
    const read = client.queryClient.getQueryState(planQueryKey("acme", other))
    expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })
  }

  /** api#1 as the server plans it now. */
  const firstAsSaved = async (client: OrgClient) =>
    (await client.fetchPlan("default")).items.find((item) => item.key === "acme/api#1")?.plan

  /**
   * How someone ended Other's planned sprint, which holds api#1 one list change on, after the page
   * read History of Other, which showed two sprints closed and none open, and then the default
   * board's plan, which named the sprint planned among its other sprints (`Plan.otherSprints`), the
   * only source that names it: a deletion, which returned api#1 to the backlog two list changes on;
   * then Other's. With `movedOn`, another member then moves api#1 on twice (`moveOnTwice`), four
   * list changes on. The closed sprints had ended before the plan's read was sent, which found the
   * sprint open, so no close of it rolled api#1 over into them: the page names the backlog at two
   * list changes alone, and the server refuses a placement made on the picture before the other
   * member's moves.
   */
  const NAMED_PLANNED = {
    "deleted it": { movedOn: false },
    "deleted it, and another member moved api#1 on twice": { movedOn: true },
  } as const

  it.each(Object.keys(NAMED_PLANNED) as ReadonlyArray<keyof typeof NAMED_PLANNED>)(
    "places an issue of Other's planned sprint, which only another board's plan named open after History showed two sprints of Other closed, once Other is gone after someone %s, from the backlog one list change on",
    async (ended) => {
      const { movedOn } = NAMED_PLANNED[ended]
      const { client, ok, seed, boardOver } = await session([
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
      ])
      const other = await boardOver("Other", ["api"])
      await addClosedSprints(ok, other, 2)
      const history = await client.readHistory(other)
      expect(history).toMatchObject({ sprints: [], closed: [{}, {}] })
      const sprint = await addSprint(ok, FIELDS, other)
      for (const [number, board, toSprint] of [
        [1, other, sprint.id],
        [2, "default", null],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board,
          repo: "api",
          number,
          repoId: API,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      await seed(API, 1, "a1")
      await seed(API, 2, "a2")
      await client.readBoard("default")
      const plan = await client.readPlan("default")
      expect(plan.otherSprints).toMatchObject([{ id: sprint.id, board: other, state: "planned" }])
      await ok("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: sprint.version })
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual([{ sprint: null, listChanges: 2 }])
      expect(await firstAsSaved(client)).toMatchObject({
        sprint: null,
        listChanges: movedOn ? 4 : 2,
      })
    },
  )

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint and a second
   * planned one the page reads too (`sprintOnOther`). The member deletes the second planned sprint
   * and then the first, and the server saves both. Someone ends the active sprint as `ended` says,
   * and deletes Other:
   * - a deletion after the member's, which returned api#1 to the backlog two list changes on; with
   *   `movedOn`, another member then moves api#1 on twice (`moveOnTwice`), four list changes on;
   * - a close into the first planned sprint while the member's deletion of it was between its read
   *   of the sprint's issues and its write: the deletion returned api#1 to the backlog three list
   *   changes on, and its answer names no issue, as it names none of a repository it did not read;
   * - a close into the first planned sprint before the member deleted it, whose answer names api#1
   *   in the backlog three list changes on.
   * A deletion ends a chain of rollovers: neither planned sprint rolled api#1 over in turn, though
   * either may have taken it from the active one. The page names the backlog at two and three list
   * changes, of which the server has one, and refuses a placement made on the picture before the
   * other member's moves; a deletion's answer that names no issue says no more, so it keeps three.
   */
  const DELETED_PLANNED = {
    "deleted it": { closed: null, movedOn: false, from: [2, 3], at: 2 },
    "deleted it, and another member moved api#1 on twice": {
      closed: null,
      movedOn: true,
      from: [2, 3],
      at: 4,
    },
    "closed it into the planned sprint while the member's deletion of that read its issues": {
      closed: "during",
      movedOn: false,
      from: [2, 3],
      at: 3,
    },
    "closed it into the planned sprint before the member deleted that": {
      closed: "before",
      movedOn: false,
      from: [3],
      at: 3,
    },
  } as const

  it.each(Object.keys(DELETED_PLANNED) as ReadonlyArray<keyof typeof DELETED_PLANNED>)(
    "places an issue of Other's active sprint, once the member deleted both planned sprints and Other is gone after someone %s, from the backlog at the counts one rollover into a deleted sprint leaves",
    async (ended) => {
      const { closed, movedOn, from, at } = DELETED_PLANNED[ended]
      const { client, ok, d1, other, sprint, planned, deleteSprint, deleteOther } =
        await sprintOnOther()
      const second = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      await client.readPlan(other)
      const close = async () => {
        await ok("/api/sprints/close", {
          org: "acme",
          sprint: sprint.id,
          version: sprint.version + 1,
          rollover: planned.id,
        })
      }
      if (closed === "before") await close()
      client.changeSprint(other, second.id, "SprintDelete")
      client.changeSprint(other, planned.id, "SprintDelete")
      expect(await client.step()).toMatchObject(fulfilled)
      if (closed === "during") d1.race("before", close, "sprint-delete-1")
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: {
          returned: closed === "before" ? [expect.objectContaining({ key: "acme/api#1" })] : [],
        },
      })
      expect(d1.raced()).toBe(closed === "during")
      if (closed === null) await deleteSprint()
      await deleteOther()
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * Other reads api and has one sprint, planned (`only`), which holds api#2 one list change on. The
   * default board's backlog holds api#1 and then api#4, no list change on, and its active sprint
   * api#3, one on, beside a planned sprint. The page reads both boards and their plans. What
   * `whileAnswered` is given runs once, as the server's answer to the member's next write comes and
   * before the page hears it, while that write is still on its way.
   */
  const lostBefore = async () => {
    let meanwhile: (() => Promise<void>) | undefined
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4].map((n) => issue("api", n)),
        ),
      ],
      () => undefined,
      {
        answered: async () => {
          const run = meanwhile
          meanwhile = undefined
          await run?.()
        },
      },
    )
    const { client, ok, boardOver } = all
    const other = await boardOver("Other", ["api"])
    const only = await addSprint(ok, FIELDS, other)
    const active = await addSprint(ok)
    const planned = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    for (const [number, board, toSprint] of [
      [1, "default", null],
      [4, "default", null],
      [2, other, only.id],
      [3, "default", active.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
    for (const board of ["default", other]) {
      await client.readBoard(board)
      await client.readPlan(board)
    }
    return {
      ...all,
      other,
      only,
      active,
      planned,
      whileAnswered: (run: () => Promise<void>) => {
        meanwhile = run
      },
    }
  }

  /** How a row of `LOST_BEFORE` goes. */
  type LostBefore = {
    readonly write: "into" | "out" | "close"
    readonly reached: boolean
    readonly learnt: "before" | "after"
    readonly movedOn: boolean
    readonly from: ReadonlyArray<readonly [null | "only" | "active" | "planned", number]>
    readonly taken: boolean
  }

  /**
   * The member's write before a placement to the bottom of the default board's backlog, which a
   * gateway answered 502, and what happened meanwhile (`lostBefore`). The write: a placement of
   * api#1 into Other's sprint (`into`), or of api#2 out of it into the default board's planned
   * sprint (`out`), or a close of the default board's active sprint, which holds api#3, into its
   * planned one; the server saved it, or it never reached the server (`reached`). Someone then
   * deleted the sprint the write put the issue in, or took it out of, and Other with it, while
   * the write's answer was on its way. No read lands then, so the page learnt of the deletion once
   * the answer was lost, by a History read, of Other, which answers 404, or of the default board,
   * which lists the planned sprint neither open nor closed, before the member made the placement or
   * only after (`learnt`). The member made the placement while the write's answer was on its way,
   * or, to make it once the page learnt, after an estimate of api#4 made then, which keeps the
   * write among the writes before the placement; by then the page read the default board's plan
   * again (`readBoardsAgain`), which has the issue where the server does. With `movedOn`, another
   * member then moved api#1 into the default board's planned sprint. The placement names the lists
   * `from` gives, each by its sprint and count of list changes: the write's lists, and those it may
   * have left the issue in past each end the page knew when the member made the placement, or the
   * list the read since has it in; the server takes it, unless the member made it on a picture
   * someone changed since (`taken`).
   */
  const LOST_BEFORE: Record<string, LostBefore> = {
    "a placement into Other's sprint was saved, and the page learnt of the sprint's deletion before":
      {
        write: "into",
        reached: true,
        learnt: "before",
        movedOn: false,
        from: [[null, 2]],
        taken: true,
      },
    "a placement into Other's sprint never reached the server, and the page learnt of the sprint's deletion before":
      {
        write: "into",
        reached: false,
        learnt: "before",
        movedOn: false,
        from: [[null, 0]],
        taken: true,
      },
    "a placement into Other's sprint was saved, and the page learnt of the sprint's deletion only after":
      {
        write: "into",
        reached: true,
        learnt: "after",
        movedOn: false,
        from: [
          [null, 0],
          ["only", 1],
        ],
        taken: false,
      },
    "a placement into Other's sprint was saved, the page learnt of the sprint's deletion before, and another member moved the issue on":
      {
        write: "into",
        reached: true,
        learnt: "before",
        movedOn: true,
        from: [[null, 2]],
        taken: false,
      },
    "a placement out of Other's sprint was saved, and the page learnt of the sprint's deletion before":
      {
        write: "out",
        reached: true,
        learnt: "before",
        movedOn: false,
        from: [["planned", 2]],
        taken: true,
      },
    "a close into the planned sprint was saved, and the page learnt of that sprint's deletion before":
      {
        write: "close",
        reached: true,
        learnt: "before",
        movedOn: false,
        from: [[null, 3]],
        taken: true,
      },
    "a close into the planned sprint was saved, and the page learnt of that sprint's deletion only after":
      {
        write: "close",
        reached: true,
        learnt: "after",
        movedOn: false,
        from: [
          ["active", 1],
          ["planned", 2],
          [null, 2],
        ],
        taken: false,
      },
  }

  it.each(Object.keys(LOST_BEFORE))(
    "places an issue from each list a write before it whose answer was lost may have left it in, past each sprint end the page knew when the member made it, when %s",
    async (row) => {
      const how = LOST_BEFORE[row] as LostBefore
      const { client, ok, other, only, active, planned, whileAnswered } = await lostBefore()
      const number = how.write === "into" ? 1 : how.write === "out" ? 2 : 3
      const key = `acme/api#${number}`
      const learn = async () => {
        await client.open({ kind: "history", board: how.write === "close" ? "default" : other })
        await client.landAll()
      }
      // The default board's backlog as the page shows it once the member made the placement, and
      // once the write before it ended (`shown`).
      let made: ReadonlyArray<string> = []
      const place = () => {
        client.place("default", { key, toSprint: null, target: BOTTOM_END })
        made = backlogOf(client.views().plans.get("default"))
      }
      whileAnswered(async () => {
        if (how.write === "close") {
          await ok("/api/sprints/delete", {
            org: "acme",
            sprint: planned.id,
            version: planned.version,
          })
        } else {
          await ok("/api/sprints/delete", { org: "acme", sprint: only.id, version: only.version })
          await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
        }
        // No read lands while the write's answer is on its way, so the page learns only once it
        // was lost. To learn before it makes the placement, the member first estimates api#4,
        // which keeps the write among the writes before the placement until it ends.
        if (how.learnt === "before") client.estimate("default", "acme/api#4", 3)
        else place()
      })
      if (how.write === "into") client.place(other, { key, toSprint: only.id, target: BOTTOM_END })
      else if (how.write === "out") {
        client.place("default", { key, toSprint: planned.id, target: BOTTOM_END })
      } else client.changeSprint("default", active.id, { rollover: planned.id })
      const lost = how.reached ? await client.lose() : await client.failAtGateway()
      expect(lost).toMatchObject({ status: "rejected", reason: { status: 502 } })
      await learn()
      if (how.learnt === "before") place()
      if (how.movedOn) {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number,
          repoId: API,
          from: [{ sprint: null, listChanges: 2 }],
          toSprint: planned.id,
          place: BOTTOM_END,
        })
      }
      const shown = backlogOf(client.views().plans.get("default"))

      if (how.learnt === "before") expect(await client.step()).toMatchObject(fulfilled)
      const placed = await client.step()

      const sprints = { only: only.id, active: active.id, planned: planned.id }
      expect(lastFrom(client)).toEqual(
        how.from.map(([sprint, listChanges]) => ({
          sprint: sprint === null ? null : sprints[sprint],
          listChanges,
        })),
      )
      if (how.taken) {
        expect(placed).toMatchObject(fulfilled)
        expect(shown.at(-1)).toBe(`api#${number}`)
        expect(made).toEqual(shown)
        expect(backlogOf(await client.fetchPlan("default"))).toEqual(shown)
      } else {
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "plan_changed" },
        })
      }
    },
  )

  /**
   * The default board's backlog holds api#1 and then api#2, no list change on, beside its planned
   * sprints `t` and `u`, and the page reads the board and its plan. `loseHeld` lets the member's
   * next write go to the worker, which waits on Forgejo's read of api#1 while a gateway answers 502,
   * once `meanwhile` ran; `land` lets the worker go on with that request and answers the status it
   * answered.
   */
  const landsLate = async () => {
    const waits = deferred()
    const reached = deferred()
    let holding = false
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2].map((n) => issue("api", n)),
        ),
      ],
      async (method, path) => {
        if (!holding || method !== "GET" || path !== "/api/v1/repos/acme/api/issues/1") {
          return undefined
        }
        holding = false
        reached.resolve()
        await waits.promise
        return undefined
      },
    )
    const t = await addSprint(all.ok)
    const u = await addSprint(all.ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    await all.order(["acme/api#1", "acme/api#2"])
    await all.client.readBoard("default")
    await all.client.readPlan("default")
    return {
      ...all,
      t,
      u,
      loseHeld: (meanwhile: () => Promise<unknown> = async () => undefined) => {
        holding = true
        return all.client.timeOut(reached.promise.then(meanwhile))
      },
      land: async () => {
        waits.resolve()
        return (await Promise.all(all.client.lateAnswers)).map((answer) => answer.status)
      },
    }
  }

  /** How a row of `LANDS_LATE` goes. */
  type LandsLate = {
    readonly first: "held" | "unsent"
    readonly movedFirst: boolean
    readonly made: "queued" | "afterRefresh" | "afterRead"
    readonly readSince: boolean
    readonly movedAfter: boolean
    readonly from: ReadonlyArray<readonly [null | "t" | "u", number]>
    readonly taken: readonly ["u", number] | "plan_changed"
  }

  /**
   * The member places api#1 into `t` (`landsLate`), and a gateway answers 502: while the worker
   * waits on Forgejo's read of the issue, so the request goes on once the read that follows the
   * 502 and the writes queued behind it were answered (`held`), or before the request reached the
   * worker (`unsent`). With `movedFirst`, another member placed api#1 into `u` while the request
   * waited, so the server refuses it as it lands. The member then places api#1 at the bottom of
   * `u`: queued behind the first and an estimate of api#1, which the server saves with the issue
   * where the read had it, before the first lands (`queued`); made once the read that followed the
   * 502 landed (`afterRefresh`); or made once a read sent after the first landed lists the issue
   * (`afterRead`). With `readSince`, such a read lands before the last placement goes, and with
   * `movedAfter`, another member moved api#1 from `t` back to the backlog once the first landed.
   * The last placement names the lists `from` gives, each by its sprint and count of list changes:
   * where the newest read or answer has the issue, and where the first, whose request may still
   * land after it, may move it from there. The server takes it at the bottom of `u` with the count
   * `taken` gives, or refuses it, as made on a picture another member changed since.
   */
  const LANDS_LATE: Record<string, LandsLate> = {
    "the first lands after the estimate's answer": {
      first: "held",
      movedFirst: false,
      made: "queued",
      readSince: false,
      movedAfter: false,
      from: [
        [null, 0],
        ["t", 1],
      ],
      taken: ["u", 2],
    },
    "the first never reached the server": {
      first: "unsent",
      movedFirst: false,
      made: "queued",
      readSince: false,
      movedAfter: false,
      from: [
        [null, 0],
        ["t", 1],
      ],
      taken: ["u", 1],
    },
    "another member placed the issue into u before the first came, which the server then refuses": {
      first: "held",
      movedFirst: true,
      made: "queued",
      readSince: false,
      movedAfter: false,
      from: [["u", 1]],
      taken: ["u", 1],
    },
    "the member made the last after the read that followed the 502, while the first went on": {
      first: "held",
      movedFirst: false,
      made: "afterRefresh",
      readSince: false,
      movedAfter: false,
      from: [
        [null, 0],
        ["t", 1],
      ],
      taken: ["u", 2],
    },
    "a read sent once the first landed lists the issue in t before the last, made on the read before, goes":
      {
        first: "held",
        movedFirst: false,
        made: "afterRefresh",
        readSince: true,
        movedAfter: false,
        from: [
          [null, 0],
          ["t", 1],
        ],
        taken: ["u", 2],
      },
    "the member made the last after a read sent once the first landed, which lists the issue in t":
      {
        first: "held",
        movedFirst: false,
        made: "afterRead",
        readSince: true,
        movedAfter: false,
        from: [["t", 1]],
        taken: ["u", 2],
      },
    "another member moved the issue from t to the backlog once the first landed": {
      first: "held",
      movedFirst: false,
      made: "queued",
      readSince: false,
      movedAfter: true,
      from: [
        [null, 0],
        ["t", 1],
      ],
      taken: "plan_changed",
    },
  }

  it.each(Object.keys(LANDS_LATE))(
    "places an issue from each list a placement before it, whose request may still land after any read or answer, may move it to, when %s",
    async (row) => {
      const how = LANDS_LATE[row] as LandsLate
      const { client, ok, t, u, loseHeld, land } = await landsLate()
      const key = "acme/api#1"
      const placeLast = () => client.place("default", { key, toSprint: u.id, target: BOTTOM_END })
      const into = (sprint: number | null, from: InList) =>
        ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number: 1,
          repoId: API,
          from: [from],
          toSprint: sprint,
          place: BOTTOM_END,
        })
      const gateway = { status: "rejected", reason: { status: 502 } }
      client.place("default", { key, toSprint: t.id, target: BOTTOM_END })
      if (how.made === "queued") {
        client.estimate("default", key, 3)
        placeLast()
      }
      if (how.first === "unsent") expect(await client.failAtGateway()).toMatchObject(gateway)
      else {
        const meanwhile = () => into(u.id, { sprint: null, listChanges: 0 })
        expect(await loseHeld(how.movedFirst ? meanwhile : undefined)).toMatchObject(gateway)
      }
      await client.landAll()
      // The estimate finds api#1 where the read that followed the 502 has it.
      if (how.made === "queued") expect(await client.step()).toMatchObject(fulfilled)
      if (how.made === "afterRefresh") placeLast()
      if (how.first === "held") expect(await land()).toEqual([how.movedFirst ? 409 : 200])
      if (how.movedAfter) await into(null, { sprint: t.id, listChanges: 1 })
      if (how.readSince) {
        await client.readBoard("default")
        await client.readPlan("default")
      }
      if (how.made === "afterRead") placeLast()
      const shown = sprintItems(client.views().plans.get("default"), u.id)

      const placed = await client.step()

      const sprints = { t: t.id, u: u.id }
      expect(lastFrom(client)).toEqual(
        how.from.map(([sprint, listChanges]) => ({
          sprint: sprint === null ? null : sprints[sprint],
          listChanges,
        })),
      )
      if (how.taken === "plan_changed") {
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "plan_changed" },
        })
        return
      }
      expect(placed).toMatchObject(fulfilled)
      expect(shown).toEqual(["api#1"])
      const saved = await client.fetchPlan("default")
      expect(sprintItems(saved, u.id)).toEqual(["api#1"])
      expect(saved.items.find((item) => item.key === key)?.plan?.listChanges).toBe(how.taken[1])
    },
  )

  it.each(["lands after the estimate's answer", "never reached the server"] as const)(
    "places an issue from the backlog a deletion of its sprint before it, whose request may still land after any read or answer, may return it to, when the deletion %s",
    async (how) => {
      const { client, ok, t, u, loseHeld, land } = await landsLate()
      const key = "acme/api#1"
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number: 1,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: t.id,
        place: BOTTOM_END,
      })
      await client.readBoard("default")
      await client.readPlan("default")
      // The member deletes `t`, which holds api#1 one list change on, estimates api#1, and places it
      // into `u`; the deletion's request waits on Forgejo's read of api#1 while a gateway answers
      // 502, and the estimate finds api#1 still in `t`.
      client.changeSprint("default", t.id, "SprintDelete")
      client.estimate("default", key, 3)
      client.place("default", { key, toSprint: u.id, target: BOTTOM_END })
      const unsent = how === "never reached the server"
      expect(await (unsent ? client.failAtGateway() : loseHeld())).toMatchObject({
        status: "rejected",
        reason: { status: 502 },
      })
      await client.landAll()
      expect(await client.step()).toMatchObject(fulfilled)
      if (!unsent) expect(await land()).toEqual([200])
      const shown = sprintItems(client.views().plans.get("default"), u.id)

      const placed = await client.step()

      expect(lastFrom(client)).toEqual([
        { sprint: t.id, listChanges: 1 },
        { sprint: null, listChanges: 2 },
      ])
      expect(placed).toMatchObject(fulfilled)
      expect(shown).toEqual(["api#1"])
      const saved = await client.fetchPlan("default")
      expect(sprintItems(saved, u.id)).toEqual(["api#1"])
      expect(saved.items.find((item) => item.key === key)?.plan?.listChanges).toBe(unsent ? 2 : 3)
    },
  )

  /**
   * Other reads api and has one planned sprint, `s`, which holds api#1 one list change on. The
   * default board's planned sprint `u` holds api#2, and its backlog api#3 and api#4, and its plan
   * orders api#2, api#3, api#4, and api#1. The page reads both boards and their plans.
   * `loseHeld` lets the member's next write go to the worker, which waits on Forgejo's read of
   * api#1 while a gateway answers 502, once `meanwhile` ran; `land` lets the worker go on with that
   * request and answers the status it answered. `sendHeld` lets the member's next write go and
   * holds it on its way, at the worker's read of api#1 (`atWorker`) or once the worker answered,
   * until `land`, once the hold is reached, with how it ends (`ended`).
   */
  const outOfSprint = async () => {
    const waits = deferred()
    const reached = deferred()
    let holding = false
    let holdingAnswer = false
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4].map((n) => issue("api", n)),
        ),
      ],
      async (method, path) => {
        if (!holding || method !== "GET" || path !== "/api/v1/repos/acme/api/issues/1") {
          return undefined
        }
        holding = false
        reached.resolve()
        await waits.promise
        return undefined
      },
      {
        answered: async () => {
          if (!holdingAnswer) return
          holdingAnswer = false
          reached.resolve()
          await waits.promise
        },
      },
    )
    const { client, ok, boardOver, order } = all
    const other = await boardOver("Other", ["api"])
    const s = await addSprint(ok, FIELDS, other)
    const u = await addSprint(ok)
    await order(["acme/api#2", "acme/api#3", "acme/api#4", "acme/api#1"])
    for (const [number, board, toSprint] of [
      [1, other, s.id],
      [2, "default", u.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    for (const board of ["default", other]) {
      await client.readBoard(board)
      await client.readPlan(board)
    }
    return {
      ...all,
      other,
      s,
      u,
      loseHeld: (meanwhile: () => Promise<unknown> = async () => undefined) => {
        holding = true
        return all.client.timeOut(reached.promise.then(meanwhile))
      },
      sendHeld: async (atWorker: boolean) => {
        if (atWorker) holding = true
        else holdingAnswer = true
        const ended = all.client.step()
        await reached.promise
        return { ended }
      },
      land: async () => {
        waits.resolve()
        return (await Promise.all(all.client.lateAnswers)).map((answer) => answer.status)
      },
    }
  }

  /** How a row of `OUT_OF_SPRINT` goes. */
  type OutOfSprint = {
    readonly first:
      | "held"
      | "unsent"
      | "onItsWay"
      | "refusedOnItsWay"
      | "lostAfterEnd"
      | "onItsWayAfterEnd"
    readonly after: "deleted" | "open" | "movedAway" | "movedAwayThenDeleted" | "movedAwayUnseen"
    readonly moveFails: boolean
    readonly rests: false | "move" | "first"
  }

  /**
   * The member places api#1 from Other's sprint `s` at the bottom of the default board's `u`
   * (`outOfSprint`), and a gateway answers 502: while the worker waits on Forgejo's read of the
   * issue, which goes on once the read that follows the 502 landed, and saves it (`held`), or
   * before the request reached the worker (`unsent`). Or the first is on its way while the member
   * makes the writes below: the worker saved it, and its answer comes after them (`onItsWay`); or
   * the worker goes on with it only after `s`'s deletion, so the server refuses it
   * (`refusedOnItsWay`). Or the member made the first before the page learnt of `s`'s deletion,
   * and it goes only after, so the server refuses it: its answer lost at the worker
   * (`lostAfterEnd`), or on its way while the member makes the writes below
   * (`onItsWayAfterEnd`). Then (`after`) someone deleted `s` and Other, which the
   * page learnt by a History read of Other, which answers 404, before any read since lists api#1
   * (`deleted`); or nothing changed (`open`); or, while the first waited, another member placed
   * api#1 from `s` into the backlog, which the page read, so the server refused the first
   * (`movedAway`), and someone then deleted `s` and Other, which the page learnt so
   * (`movedAwayThenDeleted`); or another member placed it so only once the page read api#1 in `s`
   * again, and someone then deleted `s` and Other, which the page learnt so
   * (`movedAwayUnseen`). The member then moves api#1 to the top of Todo on the default board, which
   * reorders it before api#2, places api#3 at the bottom of `u`, and drops api#4 between api#2 and
   * api#3. The first may have put api#1 last in `u`, where the move may take it out of the way of
   * api#3's end, unless the page knows it could not (`rests`): the drop then rests on the move; and
   * once the page knows the server refuses the first on its way, on the first, which would have
   * decided that end had the server saved it. The
   * move answers 502 as Forgejo does not answer (`moveFails`), or the server saves it.
   */
  const OUT_OF_SPRINT: Record<string, OutOfSprint> = {
    "the first was saved and the page then learnt s was deleted, and the move fails": {
      first: "held",
      after: "deleted",
      moveFails: true,
      rests: "move",
    },
    "the first was saved and the page then learnt s was deleted, and the move is saved": {
      first: "held",
      after: "deleted",
      moveFails: false,
      rests: "move",
    },
    "the first never reached the server and the page then learnt s was deleted, and the move fails":
      {
        first: "unsent",
        after: "deleted",
        moveFails: true,
        rests: "move",
      },
    "the first never reached the server and the page then learnt s was deleted, and the move is saved":
      {
        first: "unsent",
        after: "deleted",
        moveFails: false,
        rests: "move",
      },
    "the first was saved and s is still open, and the move fails": {
      first: "held",
      after: "open",
      moveFails: true,
      rests: "move",
    },
    "another member placed api#1 from s into the backlog before the first came, and the move fails":
      {
        first: "held",
        after: "movedAway",
        moveFails: true,
        rests: false,
      },
    "another member placed api#1 from s into the backlog before the first came, which the page read, and s was deleted since, and the move fails":
      {
        first: "held",
        after: "movedAwayThenDeleted",
        moveFails: true,
        rests: false,
      },
    "another member placed api#1 from s into the backlog once the page read it in s, and s was deleted since, and the move fails":
      {
        first: "held",
        after: "movedAwayUnseen",
        moveFails: true,
        rests: "move",
      },
    "the first is on its way, saved before s was deleted, and the move fails": {
      first: "onItsWay",
      after: "deleted",
      moveFails: true,
      rests: "move",
    },
    "the first is on its way, saved before s was deleted, and the move is saved": {
      first: "onItsWay",
      after: "deleted",
      moveFails: false,
      rests: "move",
    },
    "the first is on its way, which the server takes after s was deleted, and the move fails": {
      first: "refusedOnItsWay",
      after: "deleted",
      moveFails: true,
      rests: "move",
    },
    "the first went only once the page learnt s was deleted, and its answer was lost, and the move fails":
      {
        first: "lostAfterEnd",
        after: "deleted",
        moveFails: true,
        rests: false,
      },
    "the first went only once the page learnt s was deleted, and it is on its way, and the move fails":
      {
        first: "onItsWayAfterEnd",
        after: "deleted",
        moveFails: true,
        rests: "first",
      },
  }

  it.each(Object.keys(OUT_OF_SPRINT))(
    "rests a drop beside an issue at the end of a list on a move of an issue a lost or sent placement out of a sprint may have put there before the sprint's known end, when %s",
    async (row) => {
      const how = OUT_OF_SPRINT[row] as OutOfSprint
      const { client, ok, other, s, u, loseHeld, sendHeld, land } = await outOfSprint()
      const gateway = { status: "rejected", reason: { status: 502 } }
      const movedAway = () =>
        ok("/api/plan/place", {
          org: "acme",
          board: other,
          repo: "api",
          number: 1,
          repoId: API,
          from: [{ sprint: s.id, listChanges: 1 }],
          toSprint: null,
          place: BOTTOM_END,
        })
      const deleteS = async () => {
        await ok("/api/sprints/delete", { org: "acme", sprint: s.id, version: s.version })
        await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
        await client.open({ kind: "history", board: other })
        await client.landAll()
      }
      const afterEnd = how.first === "lostAfterEnd" || how.first === "onItsWayAfterEnd"
      const first = client.place("default", {
        key: "acme/api#1",
        toSprint: u.id,
        target: BOTTOM_END,
      })
      // How the first ends, when it is on its way, once the writes below were made.
      let onItsWay: Promise<unknown> | undefined
      if (how.first === "unsent") expect(await client.failAtGateway()).toMatchObject(gateway)
      else if (how.first === "held") {
        const meanwhile =
          how.after === "movedAway" || how.after === "movedAwayThenDeleted" ? movedAway : undefined
        expect(await loseHeld(meanwhile)).toMatchObject(gateway)
      } else if (!afterEnd) onItsWay = (await sendHeld(how.first === "refusedOnItsWay")).ended
      else {
        await deleteS()
        if (how.first === "lostAfterEnd") expect(await client.lose()).toMatchObject(gateway)
        else onItsWay = (await sendHeld(true)).ended
      }
      await client.landAll()
      if (how.first === "held") {
        if (how.after === "movedAwayUnseen") await movedAway()
        expect(await land()).toEqual([how.after.startsWith("movedAway") ? 409 : 200])
      }
      if (how.after !== "open" && how.after !== "movedAway" && !afterEnd) await deleteS()
      const move = client.move("default", toTop("acme/api#1", "todo"))
      const toEnd = client.place("default", {
        key: "acme/api#3",
        toSprint: u.id,
        target: BOTTOM_END,
      })
      client.place("default", {
        key: "acme/api#4",
        toSprint: u.id,
        target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
      })
      const shown = sprintItems(client.views().plans.get("default"), u.id)
      expect(shown.filter((key) => key !== "api#1")).toEqual(
        how.rests === "first" ? ["api#2", "api#3"] : ["api#2", "api#4", "api#3"],
      )
      const firstSaved =
        how.first === "onItsWay" ||
        (how.first === "held" && (how.after === "deleted" || how.after === "open"))
      if (onItsWay !== undefined) {
        await land()
        expect(await onItsWay).toMatchObject(
          firstSaved
            ? fulfilled
            : { status: "rejected", reason: { status: 409, code: "plan_changed" } },
        )
      }

      if (how.moveFails) expect(await client.fail()).toMatchObject({ status: "rejected" })
      else expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = sprintItems(await client.fetchPlan("default"), u.id)
      expect(saved.includes("api#1")).toBe(firstSaved)
      if (how.rests === "first" || (how.moveFails && how.rests === "move")) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason:
            how.rests === "first"
              ? { neighbour: first, outcome: "failed", end: toEnd }
              : { neighbour: move, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved.filter((key) => key !== "api#1")).toEqual(["api#2", "api#4", "api#3"])
    },
  )

  /**
   * The default board has two planned sprints: `s`, which holds api#1, open, one list change on,
   * and `u`, which holds api#2. Its plan orders api#5, closed in Done, then api#2, api#3, api#4,
   * and api#1. The page reads the board and its plan (`readAll`).
   * `loseHeld` lets the member's next write go to the worker, which reads api#1 and then waits on
   * Forgejo's first listing of api's issues after that read while a gateway answers 502; `land`
   * lets the worker go on and answers the status it answered.
   */
  const closedSince = async () => {
    const waits = deferred()
    const reached = deferred()
    let holding = false
    let armed = false
    const all = await session(
      [repo("api", API, [...[1, 2, 3, 4].map((n) => issue("api", n)), issue("api", 5, "done")])],
      async (method, path) => {
        if (method !== "GET") return undefined
        if (holding && path === "/api/v1/repos/acme/api/issues/1") {
          holding = false
          armed = true
        } else if (armed && path === "/api/v1/repos/acme/api/issues") {
          armed = false
          reached.resolve()
          await waits.promise
        }
        return undefined
      },
    )
    const { client, ok, order, seed } = all
    const s = await addSprint(ok)
    const u = await addSprint(ok)
    await seed(API, 5, "Zz")
    await order(["acme/api#2", "acme/api#3", "acme/api#4", "acme/api#1"])
    for (const [number, toSprint] of [
      [1, s.id],
      [2, u.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    const readAll = async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    }
    await readAll()
    return {
      client,
      u,
      readAll,
      loseHeld: () => {
        holding = true
        return client.timeOut(reached.promise)
      },
      land: async () => {
        waits.resolve()
        return (await Promise.all(client.lateAnswers)).map((answer) => answer.status)
      },
    }
  }

  /** How a row of `CLOSED_SINCE` goes. */
  type ClosedSince = {
    readonly first: "readOpen" | "unsent" | "closedBefore"
    readonly reorderFails: boolean
    readonly rests: boolean
  }

  /**
   * The member places api#1, open in `s`, at the bottom of `u`, and a gateway answers 502: once the worker read api#1 open and waits on Forgejo's listing for
   * `u`'s end, which goes on, and saves it, only once the member moved api#1 to the bottom of Done
   * and the page read it closed in `s` (`readOpen`); or before the request reached the worker, and
   * the member then moved api#1 so (`unsent`). Or the member moved api#1 so, and the page read it,
   * before the placement, whose request never reached the worker (`closedBefore`). The move keeps
   * api#1's rank, the plan's last. The member then moves api#1 to the top of Done, above api#5, which
   * ranks it before api#2, places api#3 at the bottom of `u`, and drops api#4 between api#2 and
   * api#3. A placement whose answer was lost may have read api#1 open at any moment since it was
   * sent, and put it last in `u` closed, where the reorder takes it out of the way of api#3's end,
   * so the drop rests on the reorder, unless the page knew api#1 closed, at the close it still has,
   * when the placement went (`rests`). The reorder answers 502 as Forgejo does not answer
   * (`reorderFails`), or the server saves it.
   */
  const CLOSED_SINCE: Record<string, ClosedSince> = {
    "the worker read api#1 open before the move closed it, and the reorder fails": {
      first: "readOpen",
      reorderFails: true,
      rests: true,
    },
    "the worker read api#1 open before the move closed it, and the reorder is saved": {
      first: "readOpen",
      reorderFails: false,
      rests: true,
    },
    "the placement never reached the server, and the reorder fails": {
      first: "unsent",
      reorderFails: true,
      rests: true,
    },
    "the move closed api#1 before the placement was sent, and the reorder fails": {
      first: "closedBefore",
      reorderFails: true,
      rests: false,
    },
  }

  it.each(Object.keys(CLOSED_SINCE))(
    "rests a drop beside an issue at the end of a sprint on a reorder of an issue a placement whose answer was lost may have put there before it closed, when %s",
    async (row) => {
      const how = CLOSED_SINCE[row] as ClosedSince
      const { client, u, readAll, loseHeld, land } = await closedSince()
      const gateway = { status: "rejected", reason: { status: 502 } }
      const toDone = async () => {
        client.move("default", { key: "acme/api#1", toColumn: "done", target: BOTTOM_END })
        expect(await client.step()).toMatchObject(fulfilled)
        await readAll()
      }
      if (how.first === "closedBefore") await toDone()
      client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
      if (how.first === "readOpen") expect(await loseHeld()).toMatchObject(gateway)
      else expect(await client.failAtGateway()).toMatchObject(gateway)
      await client.landAll()
      if (how.first !== "closedBefore") await toDone()
      if (how.first === "readOpen") expect(await land()).toEqual([200])
      const reorder = client.move("default", toTop("acme/api#1", "done"))
      const toEnd = client.place("default", {
        key: "acme/api#3",
        toSprint: u.id,
        target: BOTTOM_END,
      })
      client.place("default", {
        key: "acme/api#4",
        toSprint: u.id,
        target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
      })
      const shown = sprintItems(client.views().plans.get("default"), u.id)
      expect(shown.filter((key) => key !== "api#1")).toEqual(["api#2", "api#4", "api#3"])

      if (how.reorderFails) expect(await client.fail()).toMatchObject({ status: "rejected" })
      else expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = sprintItems(await client.fetchPlan("default"), u.id)
      expect(saved.includes("api#1")).toBe(how.first === "readOpen")
      if (how.rests && how.reorderFails) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: reorder, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved.filter((key) => key !== "api#1")).toEqual(["api#2", "api#4", "api#3"])
    },
  )

  /**
   * The default board's active sprint `a`, from 2 November, holds api#1, closed on 5 November
   * within the Done window (`closedWhenSent`) or open, and its planned sprint `r` holds api#2; api#3,
   * api#4, and api#5 are in the backlog. The plans rank api#1, api#3, api#4, api#2, and api#5, read
   * on the board and its plan (`readAll`). `reopen` opens api#1 in Forgejo, and `close` closes it
   * on 7 November. `intercept` and `vars` go to the session.
   */
  const closeOfClosed = async (
    closedWhenSent: boolean,
    intercept?: FakeForgejoFixtures["intercept"],
    vars: Partial<Env> = {},
  ) => {
    const { client, ok, order, forgejo } = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4, 5].map((n) => issue("api", n)),
        ),
      ],
      intercept,
      {},
      vars,
    )
    const a = await addSprint(ok, {
      name: "Sprint 1",
      startsOn: "2026-11-02",
      endsOn: "2026-11-20",
    })
    await ok("/api/sprints/start", { org: "acme", sprint: a.id, version: a.version })
    const r = await addSprint(ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    await order(["acme/api#1", "acme/api#3", "acme/api#4", "acme/api#2", "acme/api#5"])
    for (const [number, toSprint] of [
      [1, a.id],
      [2, r.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    const one = forgejo.issue("acme", "api", 1)
    if (one === undefined) throw new Error("acme/api#1 is not in the fake")
    if (closedWhenSent) Object.assign(one, { state: "closed", closed_at: "2026-11-05T00:00:00Z" })
    const readAll = async () => {
      await client.readBoard("default")
      await client.readPlan("default")
    }
    await readAll()
    return {
      client,
      a: a.id,
      r: r.id,
      readAll,
      reopen: () => Object.assign(one, { state: "open", closed_at: null }),
      close: () => Object.assign(one, { state: "closed", closed_at: "2026-11-07T08:00:00Z" }),
    }
  }

  it.each([
    ["closed, and the reorder fails", true, true],
    ["closed, and the reorder is saved", true, false],
    ["open, and the reorder fails", false, true],
  ] as const)(
    "rests a drop beside an issue at the top of the backlog on a reorder of an issue a close whose answer was lost may have finished there, when the reads had it %s",
    async (_row, closedWhenSent, reorderFails) => {
      // The member closes `a` into `r`, and a gateway loses the answer before the request reaches
      // the worker. Someone then opens api#1, which the page reads open in `a`. The close may still
      // come, and may have read api#1 closed as it went: it then finishes api#1 into the backlog,
      // first, where a reorder of it to the bottom of Todo takes it out of the way of api#4's place
      // at the backlog's top, which api#5's drop between api#4 and api#3 rests on.
      const { client, a, r, readAll, reopen } = await closeOfClosed(closedWhenSent)
      client.changeSprint("default", a, { rollover: r })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      reopen()
      await readAll()
      const reorder = client.move("default", {
        key: "acme/api#1",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      const toEnd = client.place("default", {
        key: "acme/api#4",
        toSprint: null,
        target: TOP_END,
      })
      client.place("default", {
        key: "acme/api#5",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#3" },
      })
      const backlog = backlogOf(client.views().plans.get("default"))
      expect(backlog.filter((key) => key !== "api#1")).toEqual(["api#4", "api#5", "api#3"])

      if (reorderFails) expect(await client.fail()).toMatchObject(REJECTED)
      else expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = backlogOf(await client.fetchPlan("default"))
      if (closedWhenSent && reorderFails) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: reorder, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#4", "api#3", "api#5"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved.filter((key) => key !== "api#1")).toEqual(["api#4", "api#5", "api#3"])
    },
  )

  it.each([
    ["closed and then open again, and the reorder fails", true],
    ["open throughout, and the reorder fails", false],
  ] as const)(
    "rests a drop beside an issue at the top of the backlog on a reorder of an issue a close whose answer was lost finished there, when a read sent since had it %s",
    async (_row, closedBetween) => {
      // The member closes `a` into `r` while api#1 is open, and a gateway gives up on the request
      // once the worker lists api's open issues. Someone closes api#1 there (`closedBetween`), which
      // the page reads, the worker confirms it closed by its own read, and waits on D1 to write.
      // Someone then opens api#1 again, which the page reads in `a`, and the worker writes: it
      // finishes api#1 into the backlog, first, when it read it closed, and rolls it over
      // otherwise. A reorder of api#1 to the bottom of Todo takes it out of the way of api#4's
      // place at the backlog's top, which api#5's drop between api#4 and api#3 rests on only when a
      // read sent since the close had api#1 closed.
      const listed = deferred()
      const goOn = deferred()
      const writing = deferred()
      const written = deferred()
      let holding = false
      const d1 = historyRaceD1(env.DB)
      const { client, a, r, readAll, reopen, close } = await closeOfClosed(
        false,
        async (method, path) => {
          if (holding && method === "GET" && path === "/api/v1/repos/acme/api/issues") {
            holding = false
            listed.resolve()
            await goOn.promise
          }
          return undefined
        },
        { DB: d1.db },
      )
      d1.race(
        "before",
        async () => {
          writing.resolve()
          await written.promise
        },
        "sprint-close-1",
      )
      holding = true
      client.changeSprint("default", a, { rollover: r })
      expect(await client.timeOut(listed.promise)).toMatchObject(REJECTED)
      if (closedBetween) close()
      await readAll()
      goOn.resolve()
      await writing.promise
      reopen()
      await readAll()
      written.resolve()
      expect((await Promise.all(client.lateAnswers)).map((each) => each.status)).toEqual([200])
      expect(d1.raced()).toBe(true)

      const reorder = client.move("default", {
        key: "acme/api#1",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      const toEnd = client.place("default", { key: "acme/api#4", toSprint: null, target: TOP_END })
      client.place("default", {
        key: "acme/api#5",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#3" },
      })
      const backlog = backlogOf(client.views().plans.get("default"))
      expect(backlog.filter((key) => key !== "api#1")).toEqual(["api#4", "api#5", "api#3"])

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = backlogOf(await client.fetchPlan("default"))
      if (closedBetween) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: reorder, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#4", "api#1", "api#3", "api#5"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(["api#4", "api#5", "api#3"])
    },
  )

  it.each([
    ["is lost, and someone moves api#1 to Review", "lost", true, true],
    ["is lost, and api#1 stays in Todo", "lost", false, true],
    ["is saved, and someone moves api#1 to Review", "saved", true, false],
  ] as const)(
    "rests a drop beside an issue at the bottom of a column on a placement of an issue a move whose answer was lost may have put there, when the move %s",
    async (_row, move, movedAway, rests) => {
      // api#2 and api#3 are in progress, and api#1, api#4, and api#5 in Todo; the plans rank api#2,
      // api#3, api#1, api#4, and api#5, all in the backlog. The member moves api#1 to the bottom of
      // In progress, keeping its rank. A move whose answer was lost may have read api#1 in Todo at
      // any moment since it was sent, and then put it in progress, last, whatever column it is in
      // now. The member then places api#1 at the top of the backlog, which ranks it first and takes
      // it out of the way of the end api#4 goes to, at the bottom of In progress, and drops api#5
      // between api#3 and api#4. The placement fails.
      const { client, order, forgejo } = await session([
        repo(
          "api",
          API,
          [1, 4, 5]
            .map((n) => issue("api", n))
            .concat([2, 3].map((n) => issue("api", n, inProgress.name))),
        ),
      ])
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      client.move("default", { key: "acme/api#1", toColumn: inProgress.name, target: BOTTOM_END })
      if (move === "lost") expect(await client.failAtGateway()).toMatchObject(REJECTED)
      else expect(await client.step()).toMatchObject(fulfilled)
      if (movedAway) {
        Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { labels: [review] })
        await client.readBoard("default")
      }
      await client.readPlan("default")
      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: inProgress.name,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: inProgress.name,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      const shown = column(client.views().boards.get("default"), inProgress.name)
      expect(shown.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3", "api#5", "api#4"])

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      if (rests) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        return
      }
      expect(dropped).toMatchObject(fulfilled)
    },
  )

  it.each([
    ["within In progress to its top", inProgress.name, inProgress.name, false],
    ["from Todo to the top of In progress", "todo", inProgress.name, true],
    ["from Done to the top of Todo", "done", "todo", true],
  ] as const)(
    "rests a drop beside an issue at the bottom of a column on a placement of an issue someone moved since a move of it %s was lost, only where the move may write its column",
    async (_row, fromColumn, toColumn, rests) => {
      // api#2 and api#3 are in `toColumn`, api#4 and api#5 in another column, and api#1 in
      // `fromColumn`, in Done closed with Review's label; the plans rank api#2, api#3, api#1, api#4,
      // and api#5, all in the backlog. The member moves api#1 to the top of `toColumn`, and a
      // gateway loses the request. Someone moves api#1 to Review, opening it, which the page reads.
      // A move within its column writes only the plan, so wherever it reads api#1, it leaves it in
      // Review. One from Todo may have read api#1 there before and given it In progress's label
      // since, and one from Done may have read it closed with Review's label, which it removes as
      // it opens it. The member then places api#1 at the top of the backlog, moves api#4 to the
      // bottom of `toColumn`, and drops api#5 between api#3 and api#4. The placement fails.
      const other = toColumn === "todo" ? inProgress.name : "todo"
      const { client, order, forgejo } = await session([
        repo("api", API, [
          ...[2, 3].map((n) => issue("api", n, toColumn)),
          issue("api", 1, fromColumn === "done" ? REVIEW : fromColumn),
          ...[4, 5].map((n) => issue("api", n, other)),
        ]),
      ])
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      const one = forgejo.issue("acme", "api", 1) ?? {}
      if (fromColumn === "done") {
        Object.assign(one, { state: "closed", closed_at: "2026-11-05T00:00:00Z" })
      }
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), toColumn)).toEqual(
        fromColumn === toColumn ? ["api#2", "api#3", "api#1"] : ["api#2", "api#3"],
      )
      client.move("default", { key: "acme/api#1", toColumn, target: TOP_END })
      expect(await client.failAtGateway()).toMatchObject(REJECTED)
      Object.assign(one, { state: "open", closed_at: null, labels: [review] })
      await client.readBoard("default")
      await client.readPlan("default")
      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", { key: "acme/api#4", toColumn, target: BOTTOM_END })
      client.drop("default", {
        key: "acme/api#5",
        toColumn,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      const shown = column(client.views().boards.get("default"), toColumn)
      expect(shown.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3", "api#5", "api#4"])

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"), toColumn)
      if (rests) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#2", "api#3", "api#4"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(["api#2", "api#3", "api#5", "api#4"])
    },
  )

  /** api's own label named Review, not exclusive, so adding Backlog's leaves it. */
  const ownReview = repoLabel("api", 40, review.name, "5319e7", false)

  /**
   * How a row of `PAUSED_MOVE` goes. api#2 and api#3 are in `column`, `to` unless named, and api#1,
   * api#4, and api#5 in In progress, api#1 with In progress's label followed by api's own Review,
   * or In progress's alone (`alone`). The lost move of api#1 goes to `to`. The worker waits before
   * it removes `waitsAt`'s label, so a read shows api#1 between the move's writes, or with none,
   * the move ends before the read; its removal of Review fails with `failsAt`. Someone gives api#1
   * the labels `meanwhile` before the read, which shows it in `shown`; the move then ends in `to`,
   * or not (`partly`). With `reorder`, the member first moves api#1 to the bottom of `shown`, which
   * the worker saves before the move goes on, writing only its plan. Then whether the placement
   * fails, and whether the drop rests on it.
   */
  type PausedMove = {
    readonly to: string
    readonly column?: string
    readonly alone?: true
    readonly waitsAt?: "review" | "inProgress"
    readonly failsAt?: "review"
    readonly meanwhile?: FakeIssue["labels"]
    readonly shown: string
    readonly partly?: true
    readonly reorder?: true
    readonly placementFails: boolean
    readonly rests: boolean
  }
  const PAUSED_MOVE: Record<string, PausedMove> = {
    "to Todo, paused after it removes In progress, and the placement fails": {
      to: "todo",
      waitsAt: "review",
      shown: REVIEW,
      placementFails: true,
      rests: true,
    },
    "to Todo, paused after it removes In progress, and the placement is saved": {
      to: "todo",
      waitsAt: "review",
      shown: REVIEW,
      placementFails: false,
      rests: false,
    },
    "to Todo, which ended before someone gave api#1 Review's label, and the placement fails": {
      to: "todo",
      alone: true,
      meanwhile: [review],
      shown: REVIEW,
      placementFails: true,
      rests: false,
    },
    "to Todo, paused after it removes In progress, with the drops in Backlog, and the placement fails":
      {
        to: "todo",
        column: backlogLabel.name,
        waitsAt: "review",
        shown: REVIEW,
        placementFails: true,
        rests: false,
      },
    "to Backlog, paused before it removes Review, and the placement fails": {
      to: backlogLabel.name,
      waitsAt: "review",
      shown: REVIEW,
      placementFails: true,
      rests: true,
    },
    "to Backlog, paused before it removes Review while someone removes Backlog, with the drops in Todo, and the placement fails":
      {
        to: backlogLabel.name,
        column: "todo",
        waitsAt: "review",
        meanwhile: [ownReview],
        shown: REVIEW,
        partly: true,
        placementFails: true,
        rests: true,
      },
    "to Backlog, paused before it removes Review while someone removes Backlog, with the drops in Todo, and the placement is saved":
      {
        to: backlogLabel.name,
        column: "todo",
        waitsAt: "review",
        meanwhile: [ownReview],
        shown: REVIEW,
        partly: true,
        placementFails: false,
        rests: false,
      },
    "to Backlog, which ended before someone moved api#1 to Review, with the drops in Todo, and the placement fails":
      {
        to: backlogLabel.name,
        column: "todo",
        meanwhile: [review],
        shown: REVIEW,
        placementFails: true,
        rests: false,
      },
    "to Todo, paused before it removes In progress, failing to remove Review, with the drops in Review, and the placement fails":
      {
        to: "todo",
        column: REVIEW,
        waitsAt: "inProgress",
        failsAt: "review",
        shown: inProgress.name,
        partly: true,
        placementFails: true,
        rests: true,
      },
    "to Todo, paused before it removes In progress, failing to remove Review, with the drops in Review, and the placement is saved":
      {
        to: "todo",
        column: REVIEW,
        waitsAt: "inProgress",
        failsAt: "review",
        shown: inProgress.name,
        partly: true,
        placementFails: false,
        rests: false,
      },
    "to Todo, paused before it removes In progress, failing to remove Review, after a reorder of api#1 in In progress, with the drops in Review, and the placement fails":
      {
        to: "todo",
        column: REVIEW,
        waitsAt: "inProgress",
        failsAt: "review",
        shown: inProgress.name,
        partly: true,
        reorder: true,
        placementFails: true,
        rests: true,
      },
    "to Todo, paused before it removes In progress, failing to remove Review, after a reorder of api#1 in In progress, with the drops in Review, and the placement is saved":
      {
        to: "todo",
        column: REVIEW,
        waitsAt: "inProgress",
        failsAt: "review",
        shown: inProgress.name,
        partly: true,
        reorder: true,
        placementFails: false,
        rests: false,
      },
    "to Todo, paused before it removes In progress, after a reorder of api#1 with In progress's label alone, with the drops in Review, and the placement fails":
      {
        to: "todo",
        column: REVIEW,
        alone: true,
        waitsAt: "inProgress",
        shown: inProgress.name,
        reorder: true,
        placementFails: true,
        rests: false,
      },
    "to Todo, which ended before the read, with the drops in Review, and the placement fails": {
      to: "todo",
      column: REVIEW,
      shown: "todo",
      placementFails: true,
      rests: false,
    },
  }

  it.each(Object.keys(PAUSED_MOVE))(
    "rests a drop beside an issue at the bottom of a column on a placement of an issue a lost move %s, where the move may still take it",
    async (row) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. The member moves
      // api#1 to the bottom of `to`, and a gateway loses the request. The worker removes the column
      // labels it read one at a time, or adds Backlog's, which drops In progress's, and then removes
      // the Review it found beside it, even once someone removed Backlog's; it may stop after any of
      // them. The member then places api#1 at the top of the backlog, moves api#4 to the bottom of
      // `column`, and drops api#5 between api#3 and api#4. The worker goes on, and the placement
      // fails, which leaves api#1 between api#3 and api#4 wherever the move took it.
      const paused = PAUSED_MOVE[row]
      if (paused === undefined) throw new Error(row)
      const { to, waitsAt, failsAt, meanwhile, shown, partly, placementFails, rests } = paused
      const dropsIn = paused.column ?? to
      const removal = (label: "review" | "inProgress") =>
        `/issues/1/labels/${label === "review" ? ownReview.id : inProgress.name}`
      const reached = deferred()
      const goOn = deferred()
      let holding = false
      const labelled = (n: number, labels: FakeIssue["labels"]) => boardIssue("api", n, { labels })
      const columnLabels = dropsIn === "todo" ? [] : dropsIn === REVIEW ? [review] : [backlogLabel]
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            labels: [ownReview],
            issues: [
              ...[2, 3].map((n) => labelled(n, columnLabels)),
              labelled(1, paused.alone ? [inProgress] : [inProgress, ownReview]),
              ...[4, 5].map((n) => labelled(n, [inProgress])),
            ],
          }),
        ],
        async (method, path) => {
          if (method !== "DELETE") return undefined
          const at = decodeURIComponent(path)
          if (holding && waitsAt !== undefined && at.endsWith(removal(waitsAt))) {
            holding = false
            reached.resolve()
            await goOn.promise
          }
          if (failsAt !== undefined && at.endsWith(removal(failsAt))) {
            return new Response(JSON.stringify({ message: "boom" }), { status: 500 })
          }
          return undefined
        },
      )
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), dropsIn)).toEqual(["api#2", "api#3"])
      holding = waitsAt !== undefined
      client.move("default", { key: "acme/api#1", toColumn: to, target: BOTTOM_END })
      if (waitsAt !== undefined)
        expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      else expect(await client.lose()).toMatchObject(REJECTED)
      if (meanwhile !== undefined) {
        Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { labels: meanwhile })
      }
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), shown)).toContain("api#1")
      if (paused.reorder) {
        client.move("default", { key: "acme/api#1", toColumn: shown, target: BOTTOM_END })
      }
      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: dropsIn,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: dropsIn,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      const before = column(client.views().boards.get("default"), dropsIn)
      expect(before.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3", "api#5", "api#4"])
      if (paused.reorder) expect(await client.step()).toMatchObject(fulfilled)
      goOn.resolve()
      const late = await Promise.all(client.lateAnswers)
      expect(late.map((each) => each.status)).toEqual(
        waitsAt === undefined ? [] : [partly ? 502 : 200],
      )

      expect(await (placementFails ? client.fail() : client.step())).toMatchObject(
        placementFails ? REJECTED : fulfilled,
      )
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"), dropsIn)
      if (rests) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#2", "api#3", "api#1", "api#4"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(
        placementFails
          ? ["api#2", "api#3", "api#5", "api#4"]
          : ["api#1", "api#2", "api#3", "api#5", "api#4"],
      )
    },
  )

  /** api's own exclusive label named Review, which the organization's Review displaces. */
  const ownExclusiveReview = repoLabel("api", 41, review.name, "5319e7", true)
  /** api's own label named Backlog, not exclusive, so adding Review's leaves it. */
  const ownBacklog = repoLabel("api", 42, backlogLabel.name, "c5def5", false)

  /**
   * How a row of `PAUSED_ADDITION` goes. api#2 and api#3 are in Backlog, and api#1, api#4, and
   * api#5 in In progress. The lost move of api#1 to Review waits before Forgejo adds Review's
   * label, while someone gives api#1 the labels `meanwhile`, a Review first, which a read shows
   * in Review. Forgejo then adds the organization's Review by its id, and the worker's removal of
   * api's Backlog fails. Before the move, edits' answers show api#6, which has api's own exclusive
   * Review, as `edited` says. Then whether the placement fails, and whether the drop rests on it.
   */
  type PausedAddition = {
    readonly meanwhile: FakeIssue["labels"]
    /**
     * The edits' answers of api#6 before the move: none; one that shows its Review a column's; or
     * one while the organization's Review is QA, which shows it a column's no more, and one once
     * it is Review again, which shows it a column's.
     */
    readonly edited: "none" | "column" | "no column, then column"
    readonly placementFails: boolean
    readonly rests: boolean
  }
  const PAUSED_ADDITION: Record<string, PausedAddition> = {
    "api's own exclusive Review, which the addition displaces, leaving api#1 in Backlog, and the placement fails":
      {
        meanwhile: [ownExclusiveReview, ownBacklog],
        edited: "none",
        placementFails: true,
        rests: true,
      },
    "api's own exclusive Review, which the addition displaces, leaving api#1 in Backlog, and the placement is saved":
      {
        meanwhile: [ownExclusiveReview, ownBacklog],
        edited: "none",
        placementFails: false,
        rests: false,
      },
    "the organization's Review, which the addition finds there, leaving api#1 in Review, and the placement fails":
      { meanwhile: [review, ownBacklog], edited: "none", placementFails: true, rests: false },
    "the organization's Review, which the addition finds there, after an edit's answer showed api#6's own Review a column's, which leaves the organization's Review the name's, and the placement fails":
      { meanwhile: [review, ownBacklog], edited: "column", placementFails: true, rests: false },
    "the organization's Review, which the addition finds there, after edits' answers showed api#6's own Review a column's no more and then again, so the page knows not which label had the name, and the placement fails":
      {
        meanwhile: [review, ownBacklog],
        edited: "no column, then column",
        placementFails: true,
        rests: true,
      },
  }

  it.each(Object.keys(PAUSED_ADDITION))(
    "rests a drop in Backlog on a placement of an issue a lost move to Review may leave there by its addition once someone gave it %s",
    async (row) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. The member moves
      // api#1 to the bottom of Review, and a gateway gives up while the worker waits to add
      // Review's label. Someone gives api#1 `meanwhile`, and the page reads it in Review. The member
      // places api#1 at the top of the backlog, moves api#4 to the bottom of Backlog, and drops
      // api#5 between api#3 and api#4. Forgejo adds Review's label by its id, dropping the other
      // labels of its exclusive scope only when api#1 lacks that very label. api#6 has api's own
      // exclusive Review, and before the move the member adds Bug to it as `edited` says.
      const paused = PAUSED_ADDITION[row]
      if (paused === undefined) throw new Error(row)
      const { meanwhile, edited, placementFails, rests } = paused
      const reached = deferred()
      const goOn = deferred()
      let holding = false
      const labelled = (n: number, labels: FakeIssue["labels"]) => boardIssue("api", n, { labels })
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            labels: [ownExclusiveReview, ownBacklog],
            issues: [
              ...[2, 3].map((n) => labelled(n, [backlogLabel])),
              ...[1, 4, 5].map((n) => labelled(n, [inProgress])),
              labelled(6, [ownExclusiveReview]),
            ],
          }),
        ],
        async (method, path) => {
          const at = decodeURIComponent(path)
          if (holding && method === "POST" && at.endsWith("/issues/1/labels")) {
            holding = false
            reached.resolve()
            await goOn.promise
          }
          if (method === "DELETE" && at.endsWith(`/issues/1/labels/${ownBacklog.id}`)) {
            return new Response(JSON.stringify({ message: "boom" }), { status: 500 })
          }
          return undefined
        },
      )
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      const backlog = backlogLabel.name
      expect(column(client.views().boards.get("default"), backlog)).toEqual(["api#2", "api#3"])
      const apiSix = { owner: "acme", repo: "api", repoId: API, number: 6 } as const
      if (edited === "no column, then column") {
        forgejo.renameLabel("acme", review.id, "Status/QA")
        await client.label(apiSix, bug.id, true)
        expect(column(client.views().boards.get("default"), REVIEW)).not.toContain("api#6")
        forgejo.renameLabel("acme", review.id, REVIEW)
      }
      if (edited !== "none") await client.label(apiSix, bug.id, edited === "column")
      expect(column(client.views().boards.get("default"), REVIEW)).toContain("api#6")
      holding = true
      client.move("default", { key: "acme/api#1", toColumn: REVIEW, target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { labels: meanwhile })
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), REVIEW)).toContain("api#1")
      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: backlog,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: backlog,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      const before = column(client.views().boards.get("default"), backlog)
      expect(before.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3", "api#5", "api#4"])
      goOn.resolve()
      const late = await Promise.all(client.lateAnswers)
      expect(late.map((each) => each.status)).toEqual([502])
      // Forgejo appends a label it adds, and keeps the order of the rest.
      const displaced = meanwhile.includes(ownExclusiveReview)
      expect(forgejo.issue("acme", "api", 1)?.labels.map((label) => label.id)).toEqual(
        displaced ? [ownBacklog.id, review.id] : [review.id, ownBacklog.id],
      )

      expect(await (placementFails ? client.fail() : client.step())).toMatchObject(
        placementFails ? REJECTED : fulfilled,
      )
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"), backlog)
      if (rests) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(
          displaced ? ["api#2", "api#3", "api#1", "api#4"] : ["api#2", "api#3", "api#4"],
        )
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(
        placementFails
          ? ["api#2", "api#3", "api#5", "api#4"]
          : ["api#1", "api#2", "api#3", "api#5", "api#4"],
      )
    },
  )

  /** Review's new name, which Forgejo gives its label in place, keeping its id. */
  const QA = "Status/QA"
  /** In progress's new name, which Forgejo gives its label in place, keeping its id. */
  const DOING = "Status/Doing"
  /** In progress's new name outside the status scope, so its label names no column any more. */
  const OTHER_DOING = "Other/Doing"

  /**
   * How a row of `RENAMED_LABEL` goes. api#2 and api#3 are in Review, and api#1, api#4, and api#5
   * in In progress. Someone renames `renamed`'s label to `to`, keeping its id: before the member
   * moves api#1 to `toColumn` (`before`), or while the lost move waits to add its label. The drops
   * go to `dropsIn`. The worker's answer is `late`: 502 when its layout, laid out before the
   * rename, no longer names the label it added, which leaves the plan as it was. Then whether the
   * placement fails, and whether the drop rests on it.
   */
  type RenamedLabel = {
    readonly renamed: FakeLabel
    readonly to: string
    readonly before: boolean
    readonly toColumn: string
    readonly dropsIn: string
    readonly late: number
    readonly placementFails: boolean
    readonly rests: boolean
  }
  const RENAMED_LABEL: Record<string, RenamedLabel> = {
    "Review to QA while the move waits, which leaves api#1 in QA unranked, and the placement fails":
      {
        renamed: review,
        to: QA,
        before: false,
        toColumn: REVIEW,
        dropsIn: QA,
        late: 502,
        placementFails: true,
        rests: true,
      },
    "Review to QA while the move waits, which leaves api#1 in QA unranked, and the placement is saved":
      {
        renamed: review,
        to: QA,
        before: false,
        toColumn: REVIEW,
        dropsIn: QA,
        late: 502,
        placementFails: false,
        rests: false,
      },
    "Review to QA before the move, which names QA, and the placement fails": {
      renamed: review,
      to: QA,
      before: true,
      toColumn: QA,
      dropsIn: QA,
      late: 200,
      placementFails: true,
      rests: true,
    },
    "In progress to Doing while the move waits, a label the move does not add, and the placement fails":
      {
        renamed: inProgress,
        to: DOING,
        before: false,
        toColumn: REVIEW,
        dropsIn: REVIEW,
        late: 200,
        placementFails: true,
        rests: true,
      },
  }

  it.each(Object.keys(RENAMED_LABEL))(
    "rests a drop on a placement of an issue a lost move may put beside it once someone renamed %s",
    async (row) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. The member moves
      // api#1 to the bottom of `toColumn`, and a gateway gives up while the worker waits to add its
      // label. The page reads the board and plan with the label renamed. The member places api#1
      // at the top of the backlog, moves api#4 to the bottom of `dropsIn`, and drops api#5 between
      // api#3 and api#4. Forgejo adds the label by its id, under the name it has now.
      const paused = RENAMED_LABEL[row]
      if (paused === undefined) throw new Error(row)
      const { renamed, to, before, toColumn, dropsIn, late, placementFails, rests } = paused
      const reached = deferred()
      const goOn = deferred()
      let holding = false
      const labelled = (n: number, labels: FakeIssue["labels"]) => boardIssue("api", n, { labels })
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            issues: [
              ...[2, 3].map((n) => labelled(n, [review])),
              ...[1, 4, 5].map((n) => labelled(n, [inProgress])),
            ],
          }),
        ],
        async (method, path) => {
          if (
            holding &&
            method === "POST" &&
            decodeURIComponent(path).endsWith("/issues/1/labels")
          ) {
            holding = false
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      const rename = async () => {
        forgejo.renameLabel("acme", renamed.id, to)
        await client.readBoard("default")
        await client.readPlan("default")
      }
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      if (before) await rename()
      else await client.readBoard("default")
      holding = true
      client.move("default", { key: "acme/api#1", toColumn, target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      if (!before) await rename()
      expect(column(client.views().boards.get("default"), dropsIn)).toEqual(["api#2", "api#3"])
      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: dropsIn,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: dropsIn,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      const shown = column(client.views().boards.get("default"), dropsIn)
      expect(shown.filter((key) => key !== "api#1")).toEqual(["api#2", "api#3", "api#5", "api#4"])
      goOn.resolve()
      const answers = await Promise.all(client.lateAnswers)
      expect(answers.map((each) => each.status)).toEqual([late])
      // The label added displaces In progress's, of its exclusive scope, whatever either's name.
      expect(forgejo.issue("acme", "api", 1)?.labels.map((label) => label.id)).toEqual([review.id])

      expect(await (placementFails ? client.fail() : client.step())).toMatchObject(
        placementFails ? REJECTED : fulfilled,
      )
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"), dropsIn)
      if (rests) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#2", "api#3", "api#1", "api#4"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(["api#1", "api#2", "api#3", "api#5", "api#4"])
    },
  )

  /**
   * How a row of `LOST_REMOVAL` goes. api#2 and api#3 are in Todo, api#4 and api#5 in Backlog, and
   * the closed api#1 has In progress's label. While the lost move of api#1 to Todo waits to remove
   * that label, someone renames it to `inProgressTo`, renames Review to `reviewTo`, and reopens
   * api#1 with Review's label alone. The worker removes the label by the name it read, In progress,
   * which Forgejo finds as the removal comes. Its answer is `late`; then whether the placement
   * fails, and whether the drop rests on it.
   */
  type LostRemoval = {
    readonly inProgressTo: string
    readonly reviewTo: string
    readonly late: number
    readonly placementFails: boolean
    readonly rests: boolean
  }
  const LOST_REMOVAL: Record<string, LostRemoval> = {
    "Review took In progress's name, so the removal takes Review's label and a failed reopen leaves api#1 in Todo, and the placement fails":
      {
        inProgressTo: DOING,
        reviewTo: inProgress.name,
        late: 502,
        placementFails: true,
        rests: true,
      },
    "Review took In progress's name, so the removal takes Review's label and a failed reopen leaves api#1 in Todo, and the placement is saved":
      {
        inProgressTo: DOING,
        reviewTo: inProgress.name,
        late: 502,
        placementFails: false,
        rests: false,
      },
    "no label took In progress's name, so the removal finds none and api#1 stays in Review, and the placement fails":
      { inProgressTo: DOING, reviewTo: REVIEW, late: 502, placementFails: true, rests: false },
    "In progress left the status scope and Review took its name, so the removal of the organization's label by name takes Review's and a failed reopen leaves api#1 in Todo, and the placement fails":
      {
        inProgressTo: OTHER_DOING,
        reviewTo: inProgress.name,
        late: 502,
        placementFails: true,
        rests: true,
      },
    "In progress left the status scope and Review took its name, so the removal of the organization's label by name takes Review's and a failed reopen leaves api#1 in Todo, and the placement is saved":
      {
        inProgressTo: OTHER_DOING,
        reviewTo: inProgress.name,
        late: 502,
        placementFails: false,
        rests: false,
      },
  }

  it.each(Object.keys(LOST_REMOVAL))(
    "rests a drop on a placement of an issue a lost move's removal by name may put beside it once %s",
    async (row) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. The member moves
      // the closed api#1 to the bottom of Todo, and a gateway gives up while the worker waits to
      // remove its label; Forgejo then refuses the reopen. The page reads the board and plan. The
      // member places api#1 at the top of the backlog, moves api#4 to the bottom of Todo, and drops
      // api#5 between api#3 and api#4.
      const lost = LOST_REMOVAL[row]
      if (lost === undefined) throw new Error(row)
      const { inProgressTo, reviewTo, late, placementFails, rests } = lost
      const reached = deferred()
      const goOn = deferred()
      let holding = false
      let refuseReopen = false
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            issues: [
              boardIssue("api", 1, { labels: [inProgress] }),
              ...[2, 3].map((n) => boardIssue("api", n)),
              ...[4, 5].map((n) => boardIssue("api", n, { labels: [backlogLabel] })),
            ],
          }),
        ],
        async (method, path) => {
          const at = decodeURIComponent(path)
          if (holding && method === "DELETE" && at.includes("/issues/1/labels/")) {
            holding = false
            refuseReopen = true
            reached.resolve()
            await goOn.promise
          }
          if (refuseReopen && method === "PATCH" && at.endsWith("/issues/1")) {
            return Response.json({ message: "unavailable" }, { status: 503 })
          }
          return undefined
        },
      )
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      const moved = forgejo.issue("acme", "api", 1)
      if (moved === undefined) throw new Error("acme/api#1 is not in the fake")
      Object.assign(moved, { state: "closed", closed_at: "2026-11-05T00:00:00Z" })
      await client.readBoard("default")
      holding = true
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      forgejo.renameLabel("acme", inProgress.id, inProgressTo)
      forgejo.renameLabel("acme", review.id, reviewTo)
      Object.assign(moved, {
        state: "open",
        closed_at: null,
        labels: [{ ...review, name: reviewTo }],
      })
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), reviewTo)).toEqual(["api#1"])

      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: "todo",
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      expect(column(client.views().boards.get("default"))).toEqual([
        "api#2",
        "api#3",
        "api#5",
        "api#4",
      ])
      goOn.resolve()
      const answers = await Promise.all(client.lateAnswers)
      expect(answers.map((each) => each.status)).toEqual([late])
      // Forgejo removed the label that had the name as the removal came, if any.
      expect(forgejo.issue("acme", "api", 1)?.labels.map((label) => label.id)).toEqual(
        reviewTo === inProgress.name ? [] : [review.id],
      )

      expect(await (placementFails ? client.fail() : client.step())).toMatchObject(
        placementFails ? REJECTED : fulfilled,
      )
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"))
      if (rests) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#2", "api#3", "api#1", "api#4"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(
        reviewTo === inProgress.name
          ? ["api#1", "api#2", "api#3", "api#5", "api#4"]
          : ["api#2", "api#3", "api#5", "api#4"],
      )
    },
  )

  it.each([
    [
      "Other/Ready, renamed into the status scope as a web-only board's read shows, remains for the worker to remove",
      true,
    ],
    ["Other/Ready, left out of the status scope, stays, and someone gives api#1 Review", false],
  ] as const)(
    "rests a drop on a placement of an issue a lost move to Todo may still take out of a column once %s",
    async (_, renamed) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. api#1 has In
      // progress's label and then the organization's Other/Ready, which `renamed` renames to
      // Status/Team/Ready, a status column of a scope of its own, before the page reads a board of
      // web alone. The member moves api#1 to Todo, and a gateway gives up once the worker removed
      // In progress; without `renamed`, someone then gives api#1 Review. The page reads the board
      // and plan. The member places api#1 at the top of the backlog, moves api#4 to the bottom of
      // Todo, and drops api#5 between api#3 and api#4.
      const ready = label(61, "Other/Ready", "0e8a16", true)
      const READY = "Status/Team/Ready"
      const reached = deferred()
      const goOn = deferred()
      let holding = false
      let removed = false
      const { client, order, forgejo, boardOver } = await session(
        [
          boardRepo("api", {
            id: API,
            issues: [
              boardIssue("api", 1, { labels: [inProgress, ready] }),
              ...[2, 3].map((n) => boardIssue("api", n)),
              ...[4, 5].map((n) => boardIssue("api", n, { labels: [backlogLabel] })),
            ],
          }),
          repo("web", WEB, []),
        ],
        async (method, path) => {
          const at = decodeURIComponent(path)
          if (holding && method === "DELETE" && at.includes("/issues/1/labels/")) removed = true
          else if (removed && method === "GET" && at.endsWith("/issues/1")) {
            holding = false
            removed = false
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      forgejo.addLabel("acme", ready)
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])
      if (renamed) forgejo.renameLabel("acme", ready.id, READY)
      const web = await boardOver("web", ["web"])
      await client.readBoard(web)
      expect(
        client
          .views()
          .boards.get(web)
          ?.columns.some((each) => each.key === READY),
      ).toBe(renamed)
      holding = true
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      const moved = forgejo.issue("acme", "api", 1)
      if (moved === undefined) throw new Error("acme/api#1 is not in the fake")
      if (!renamed) moved.labels = [...moved.labels, review]
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), renamed ? READY : REVIEW)).toEqual([
        "api#1",
      ])

      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: "todo",
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      expect(column(client.views().boards.get("default"))).toEqual([
        "api#2",
        "api#3",
        "api#5",
        "api#4",
      ])
      goOn.resolve()
      const answers = await Promise.all(client.lateAnswers)
      // Without `renamed`, the worker finds api#1 in Review after its writes, so not where it went.
      expect(answers.map((each) => each.status)).toEqual([renamed ? 200 : 502])
      // The worker removes Ready only when it read it a column's.
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        renamed ? [] : [ready.id, review.id],
      )

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"))
      if (renamed) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#2", "api#3", "api#1", "api#4"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(["api#2", "api#3", "api#5", "api#4"])
    },
  )

  it.each([
    [
      "the repository's own label of In progress's name, so the worker refuses the move before any write",
      true,
    ],
    ["no label of the repository of In progress's name, so the worker removes In progress", false],
  ] as const)(
    "rests a drop on a placement of an issue a lost move to Todo may take out of In progress only while api#1 has %s",
    async (_, shadowed) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. api#1 has In
      // progress's label and, with `shadowed`, the repository's own nonexclusive label of that
      // name. The member moves api#1 to Todo, and a gateway gives up while the worker reads the
      // repository's labels. The page reads the board and plan. The member places api#1 at the top
      // of the backlog, moves api#4 to the bottom of Todo, and drops api#5 between api#3 and api#4.
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const reached = deferred()
      const goOn = deferred()
      let holding = false
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            labels: shadowed ? [own] : [],
            issues: [
              boardIssue("api", 1, { labels: shadowed ? [inProgress, own] : [inProgress] }),
              ...[2, 3].map((n) => boardIssue("api", n)),
              ...[4, 5].map((n) => boardIssue("api", n, { labels: [backlogLabel] })),
            ],
          }),
        ],
        async (method, path) => {
          if (holding && method === "GET" && path.startsWith("/api/v1/repos/acme/api/labels")) {
            holding = false
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])
      holding = true
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])

      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: "todo",
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: "todo",
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      expect(column(client.views().boards.get("default"))).toEqual([
        "api#2",
        "api#3",
        "api#5",
        "api#4",
      ])
      goOn.resolve()
      const answers = await Promise.all(client.lateAnswers)
      expect(answers.map((each) => each.status)).toEqual([shadowed ? 403 : 200])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        shadowed ? [inProgress.id, own.id] : [],
      )

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = column(await client.fetchBoard("default"))
      if (!shadowed) {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(["api#2", "api#3", "api#1", "api#4"])
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(["api#2", "api#3", "api#5", "api#4"])
    },
  )

  it.each([
    ["a label named 40, so the worker removes nothing after the addition", true],
    ["no label named 40, so the worker removes In progress by its id", false],
  ] as const)(
    "rests a drop on a placement of an issue a lost move to Ready may leave in Ready, once another member gave it the repository's In progress before the addition, whether api has %s",
    async (_, named) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog; api#2 and api#3
      // are in Status/Team/Ready, and api#1, with `named` the repository's label named 40, in
      // Todo. The member moves api#1 to Ready. Another member gives api#1 the repository's own
      // nonexclusive Status/In Progress, of id 40, before the addition, which leaves it, and a
      // gateway gives up while the worker reads the issue back. The page reads the board and plan.
      // The member places api#1 at the top of the backlog, moves api#4 to the bottom of Ready, and
      // drops api#5 between api#3 and api#4.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const forty = repoLabel("api", 41, "40", "0075ca", false)
      const reached = deferred()
      const goOn = deferred()
      let moving = false
      let added = false
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            labels: named ? [own, forty] : [own],
            issues: [
              boardIssue("api", 1, { labels: named ? [forty] : [] }),
              ...[2, 3].map((n) => boardIssue("api", n, { labels: [ready] })),
              ...[4, 5].map((n) => boardIssue("api", n)),
            ],
          }),
        ],
        async (method, path) => {
          if (moving && method === "POST" && path === "/api/v1/repos/acme/api/issues/1/labels") {
            moving = false
            added = true
            forgejo.issue("acme", "api", 1)?.labels.push(own)
          } else if (added && method === "GET" && path === "/api/v1/repos/acme/api/issues/1") {
            added = false
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      forgejo.addLabel("acme", ready)
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"))).toEqual(["api#1", "api#4", "api#5"])
      moving = true
      client.move("default", { key: "acme/api#1", toColumn: ready.name, target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])

      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: ready.name,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: ready.name,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      expect(column(client.views().boards.get("default"), ready.name)).toEqual([
        "api#2",
        "api#3",
        "api#5",
        "api#4",
      ])
      goOn.resolve()
      const answers = await Promise.all(client.lateAnswers)
      expect(answers.map((each) => each.status)).toEqual([named ? 502 : 200])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        named ? [forty.id, own.id, ready.id] : [ready.id],
      )

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      expect(dropped).toMatchObject({
        status: "rejected",
        reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"), ready.name)).toEqual(
        named ? ["api#2", "api#3", "api#4"] : ["api#2", "api#3", "api#1", "api#4"],
      )
    },
  )

  it.each([
    ["then In progress after the addition, which only the issue read back has", true],
    ["and nothing after the addition", false],
  ] as const)(
    "rests a drop on a placement of an issue a lost move to Ready may leave in Ready, once another member gave it the repository's Review before the addition %s",
    async (_, late) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog; api#2 and api#3
      // are in Status/Team/Ready, and api#1, with the repository's label named 40, in Todo. The
      // member moves api#1 to Ready. Another member gives api#1 the repository's own nonexclusive
      // Status/Review before the addition, and with `late` its nonexclusive Status/In Progress, of
      // id 40, after the addition and before the worker reads the issue back, where a gateway gives
      // up. The page reads the board and plan. The worker removes Review, which both of its reads
      // have, and so leaves api#1 in Ready; In progress it never removes, as its answer to the
      // addition lacks it. The member places api#1 at the top of the backlog, moves api#4 to the
      // bottom of Ready, and drops api#5 between api#3 and api#4.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const forty = repoLabel("api", 41, "40", "0075ca", false)
      const ownReview = repoLabel("api", 42, REVIEW, "5319e7", false)
      const reached = deferred()
      const goOn = deferred()
      let moving = false
      let added = false
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            labels: [own, forty, ownReview],
            issues: [
              boardIssue("api", 1, { labels: [forty] }),
              ...[2, 3].map((n) => boardIssue("api", n, { labels: [ready] })),
              ...[4, 5].map((n) => boardIssue("api", n)),
            ],
          }),
        ],
        async (method, path) => {
          if (moving && method === "POST" && path === "/api/v1/repos/acme/api/issues/1/labels") {
            moving = false
            added = true
            forgejo.issue("acme", "api", 1)?.labels.push(ownReview)
          } else if (added && method === "GET" && path === "/api/v1/repos/acme/api/issues/1") {
            added = false
            if (late) forgejo.issue("acme", "api", 1)?.labels.push(own)
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      forgejo.addLabel("acme", ready)
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"))).toEqual(["api#1", "api#4", "api#5"])
      moving = true
      client.move("default", { key: "acme/api#1", toColumn: ready.name, target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1"])

      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: ready.name,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: ready.name,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      expect(column(client.views().boards.get("default"), ready.name)).toEqual([
        "api#2",
        "api#3",
        "api#5",
        "api#4",
      ])
      goOn.resolve()
      const answers = await Promise.all(client.lateAnswers)
      expect(answers.map((each) => each.status)).toEqual([200])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        late ? [forty.id, ready.id, own.id] : [forty.id, ready.id],
      )

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"), ready.name)).toEqual([
        "api#2",
        "api#3",
        "api#1",
        "api#4",
      ])
    },
  )

  it("rests a drop on a placement of an issue a lost move to Ready may leave in In progress, once another member took Ready off before the worker removed Review", async () => {
    // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog; api#2 and api#3
    // are in In progress, and api#1, with the repository's label named 40, in Todo. The member
    // moves api#1 to Ready. Another member gives api#1 Ready and then the repository's own
    // nonexclusive Status/Review before the addition, which so finds Ready there, and the
    // repository's nonexclusive Status/In Progress, of id 40, after it, before the worker reads
    // the issue back. A gateway gives up while the worker removes Review, which its answer to the
    // addition has. The page reads the board and plan, another member takes Ready off api#1, and
    // the page reads them again. The member places api#1 at the top of the backlog, moves api#4 to
    // the bottom of In progress, and drops api#5 between api#3 and api#4. The worker's removal of
    // Review leaves api#1 in In progress, between api#3 and api#4.
    const ready = label(61, "Status/Team/Ready", "0e8a16", true)
    const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
    const forty = repoLabel("api", 41, "40", "0075ca", false)
    const ownReview = repoLabel("api", 42, REVIEW, "5319e7", false)
    const reached = deferred()
    const goOn = deferred()
    let moving = false
    let added = false
    const { client, order, forgejo } = await session(
      [
        boardRepo("api", {
          id: API,
          labels: [own, forty, ownReview],
          issues: [
            boardIssue("api", 1, { labels: [forty] }),
            ...[2, 3].map((n) => boardIssue("api", n, { labels: [inProgress] })),
            ...[4, 5].map((n) => boardIssue("api", n)),
          ],
        }),
      ],
      async (method, path) => {
        if (moving && method === "POST" && path === "/api/v1/repos/acme/api/issues/1/labels") {
          moving = false
          added = true
          forgejo.issue("acme", "api", 1)?.labels.push(ready, ownReview)
        } else if (added && method === "GET" && path === "/api/v1/repos/acme/api/issues/1") {
          added = false
          forgejo.issue("acme", "api", 1)?.labels.push(own)
        } else if (method === "DELETE" && path === "/api/v1/repos/acme/api/issues/1/labels/42") {
          reached.resolve()
          await goOn.promise
        }
        return undefined
      },
    )
    forgejo.addLabel("acme", ready)
    await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
    await client.readBoard("default")
    expect(column(client.views().boards.get("default"))).toEqual(["api#1", "api#4", "api#5"])
    moving = true
    client.move("default", { key: "acme/api#1", toColumn: ready.name, target: BOTTOM_END })
    expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
    await client.readBoard("default")
    await client.readPlan("default")
    const taken = forgejo.issue("acme", "api", 1)
    if (taken !== undefined) taken.labels = taken.labels.filter((each) => each.id !== ready.id)
    await client.readBoard("default")
    await client.readPlan("default")

    const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const toEnd = client.move("default", {
      key: "acme/api#4",
      toColumn: inProgress.name,
      target: BOTTOM_END,
    })
    client.drop("default", {
      key: "acme/api#5",
      toColumn: inProgress.name,
      afterKey: "acme/api#3",
      beforeKey: "acme/api#4",
    })
    goOn.resolve()
    await Promise.all(client.lateAnswers)
    expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual([
      forty.id,
      own.id,
    ])

    expect(await client.fail()).toMatchObject(REJECTED)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
    })
    expect(column(await client.fetchBoard("default"), inProgress.name)).toEqual([
      "api#2",
      "api#3",
      "api#1",
      "api#4",
    ])
  })

  it.each([
    ["after the page read the issue with Ready", false],
    ["before the page read the issue again, as the timeout has it read", true],
  ] as const)(
    "rests a drop on a reorder in Done of a closed issue a lost move to Ready may reopen in In progress, once another member took Ready off, %s, before the worker removed Review",
    async (_, early) => {
      // As above, but someone closed api#1 once the plans ranked it, so it is in Done with no label,
      // and the move reopens it once it removed Review; the member then moves api#1 to the top of Done
      // in place of placing it. With `early`, Ready leaves while the worker removes Review, before the
      // page reads the board again once the move timed out, so no read the page has shows api#1 with
      // Ready.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const ownReview = repoLabel("api", 42, REVIEW, "5319e7", false)
      const reached = deferred()
      const goOn = deferred()
      let moving = false
      let added = false
      const takeReady = () => {
        const taken = forgejo.issue("acme", "api", 1)
        if (taken !== undefined) taken.labels = taken.labels.filter((each) => each.id !== ready.id)
      }
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            labels: [own, ownReview],
            issues: [
              ...[2, 3].map((n) => issue("api", n, inProgress.name)),
              ...[1, 4, 5].map((n) => issue("api", n)),
            ],
          }),
        ],
        async (method, path) => {
          if (moving && method === "POST" && path === "/api/v1/repos/acme/api/issues/1/labels") {
            moving = false
            added = true
            forgejo.issue("acme", "api", 1)?.labels.push(ready, ownReview)
          } else if (added && method === "GET" && path === "/api/v1/repos/acme/api/issues/1") {
            added = false
            forgejo.issue("acme", "api", 1)?.labels.push(own)
          } else if (method === "DELETE" && path === "/api/v1/repos/acme/api/issues/1/labels/42") {
            if (early) takeReady()
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      forgejo.addLabel("acme", ready)
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      const closed = forgejo.issue("acme", "api", 1)
      if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
      closed.state = "closed"
      closed.closed_at = "2026-11-07T08:00:00Z"
      closed.updated_at = "2026-11-07T08:00:00Z"
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), "done")).toEqual(["api#1"])
      moving = true
      client.move("default", { key: "acme/api#1", toColumn: ready.name, target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      await client.readBoard("default")
      await client.readPlan("default")
      if (!early) takeReady()
      await client.readBoard("default")
      await client.readPlan("default")

      const first = client.move("default", toTop("acme/api#1", "done"))
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: inProgress.name,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: inProgress.name,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      goOn.resolve()
      await Promise.all(client.lateAnswers)
      const moved = forgejo.issue("acme", "api", 1)
      expect([moved?.state, moved?.labels.map((each) => each.id)]).toEqual(["open", [own.id]])

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"), inProgress.name)).toEqual([
        "api#2",
        "api#3",
        "api#1",
        "api#4",
      ])
    },
  )

  it.each([18, 150])(
    "rests a drop on a placement of an issue with %i column labels of their own scopes that a lost move to one more may leave in it",
    async (count) => {
      // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. api#1 has `count`
      // labels from Status/Group0/Ready on, each exclusive in a scope of its own, so an addition
      // displaces none of them; api#2 and api#3 have the next group's. The member moves api#1 to that
      // group, and a gateway gives up before Forgejo adds it. The page reads the board and plan. The
      // member places api#1 at the top of the backlog, moves api#4 to the bottom of the group, and
      // drops api#5 between api#3 and api#4. The worker adds the group and removes the others.
      const groups = Array.from({ length: count + 1 }, (_, n) =>
        label(100 + n, `Status/Group${n}/Ready`, "0e8a16", true),
      )
      const target = groups[count]
      if (target === undefined) throw new Error("no target group")
      const reached = deferred()
      const goOn = deferred()
      let moving = false
      const { client, order, forgejo } = await session(
        [
          boardRepo("api", {
            id: API,
            issues: [
              boardIssue("api", 1, { labels: groups.slice(0, count) }),
              ...[2, 3].map((n) => boardIssue("api", n, { labels: [target] })),
              ...[4, 5].map((n) => boardIssue("api", n)),
            ],
          }),
        ],
        async (method, path) => {
          if (moving && method === "POST" && path === "/api/v1/repos/acme/api/issues/1/labels") {
            moving = false
            reached.resolve()
            await goOn.promise
          }
          return undefined
        },
      )
      for (const group of groups) forgejo.addLabel("acme", group)
      await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), target.name)).toEqual(["api#2", "api#3"])
      moving = true
      client.move("default", { key: "acme/api#1", toColumn: target.name, target: BOTTOM_END })
      expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
      await client.readBoard("default")
      await client.readPlan("default")

      const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const toEnd = client.move("default", {
        key: "acme/api#4",
        toColumn: target.name,
        target: BOTTOM_END,
      })
      client.drop("default", {
        key: "acme/api#5",
        toColumn: target.name,
        afterKey: "acme/api#3",
        beforeKey: "acme/api#4",
      })
      expect(column(client.views().boards.get("default"), target.name)).toEqual([
        "api#2",
        "api#3",
        "api#5",
        "api#4",
      ])
      goOn.resolve()
      await Promise.all(client.lateAnswers)
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual([target.id])

      expect(await client.fail()).toMatchObject(REJECTED)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
      })
      expect(column(await client.fetchBoard("default"), target.name)).toEqual([
        "api#2",
        "api#3",
        "api#1",
        "api#4",
      ])
    },
  )

  it("rests a drop on a placement of an issue with 150 column labels of their own scopes that a lost move to Todo may leave there", async () => {
    // The plans rank api#2, api#3, api#1, api#4, and api#5, all in the backlog. api#1 has 150
    // labels from Status/Group0/Ready on, each exclusive in a scope of its own, and api#5 In
    // progress; the others have none. The member moves api#1 to Todo, and a gateway gives up while the worker removes the
    // first. The page reads the board and plan. The member places api#1 at the top of the backlog,
    // moves api#4 to the bottom of Todo, and drops api#5 between api#3 and api#4. The worker
    // removes every label.
    const groups = Array.from({ length: 150 }, (_, n) =>
      label(100 + n, `Status/Group${n}/Ready`, "0e8a16", true),
    )
    const reached = deferred()
    const goOn = deferred()
    let moving = false
    const { client, order, forgejo } = await session(
      [
        boardRepo("api", {
          id: API,
          issues: [
            boardIssue("api", 1, { labels: groups }),
            ...[2, 3, 4].map((n) => boardIssue("api", n)),
            boardIssue("api", 5, { labels: [inProgress] }),
          ],
        }),
      ],
      async (method, path) => {
        if (moving && method === "DELETE" && path.startsWith("/api/v1/repos/acme/api/issues/1/")) {
          moving = false
          reached.resolve()
          await goOn.promise
        }
        return undefined
      },
    )
    for (const group of groups) forgejo.addLabel("acme", group)
    await order([2, 3, 1, 4, 5].map((n) => `acme/api#${n}`))
    await client.readBoard("default")
    expect(column(client.views().boards.get("default"))).toEqual(["api#2", "api#3", "api#4"])
    moving = true
    client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
    expect(await client.timeOut(reached.promise)).toMatchObject(REJECTED)
    await client.readBoard("default")
    await client.readPlan("default")

    const first = client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const toEnd = client.move("default", {
      key: "acme/api#4",
      toColumn: "todo",
      target: BOTTOM_END,
    })
    client.drop("default", {
      key: "acme/api#5",
      toColumn: "todo",
      afterKey: "acme/api#3",
      beforeKey: "acme/api#4",
    })
    goOn.resolve()
    await Promise.all(client.lateAnswers)
    expect(forgejo.issue("acme", "api", 1)?.labels).toEqual([])

    expect(await client.fail()).toMatchObject(REJECTED)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "unconfirmed", end: toEnd },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(["api#2", "api#3", "api#1", "api#4"])
  })

  /**
   * Labels someone renames in place before the member moves api#1 to Review on the default board,
   * whose read still has Review's label under that name, and the label the worker then takes for
   * Review by its key.
   */
  const TARGET_KEY: Record<string, { readonly renames: boolean; readonly takes: number }> = {
    "Review renamed to QA and Backlog to Review, which the worker takes": {
      renames: true,
      takes: backlogLabel.id,
    },
    "the key keeping its label": { renames: false, takes: review.id },
  }

  it.each(Object.keys(TARGET_KEY))(
    "shows a move on its way, and a drop beside it, in the column its key names once another board read %s",
    async (row) => {
      // The page reads the default board, then Other's after the renames, and the member moves
      // api#1 to the bottom of Review on the default board and drops api#2 below it.
      const target = TARGET_KEY[row]
      if (target === undefined) throw new Error(row)
      const { client, forgejo, boardOver } = await session([
        repo(
          "api",
          API,
          [1, 2].map((n) => issue("api", n)),
        ),
      ])
      const other = await boardOver("Other", ["api"])
      await client.readBoard("default")
      if (target.renames) {
        forgejo.renameLabel("acme", review.id, "Status/QA")
        forgejo.renameLabel("acme", backlogLabel.id, REVIEW)
      }
      await client.readBoard(other)
      client.move("default", { key: "acme/api#1", toColumn: REVIEW, target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1"])
      client.drop("default", {
        key: "acme/api#2",
        toColumn: REVIEW,
        afterKey: "acme/api#1",
        beforeKey: null,
      })
      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1", "api#2"])

      expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
      expect(column(await client.fetchBoard("default"), REVIEW)).toEqual(["api#1", "api#2"])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((label) => label.id)).toEqual([
        target.takes,
      ])
    },
  )

  /**
   * What someone does to Review's label between the page's read of the default board and its read
   * of Other's: renames it, in the status scope or out of it, archives it, or leaves it. Other's
   * layout lists every status label of the organization, so one it leaves out is no column now.
   */
  const REVIEW_CHANGE: Record<string, { readonly renameTo?: string; readonly archive?: boolean }> =
    {
      "Review renamed to QA": { renameTo: QA },
      "Review renamed out of the status scope": { renameTo: "Other/Review" },
      "Review archived": { archive: true },
      "the key keeping its label": {},
    }

  it.each(Object.keys(REVIEW_CHANGE))(
    "shows a new issue on its way into Review only while a label has that name, as the worker takes the column by its key, once another board read %s",
    async (row) => {
      // The page reads the default board, then Other's after the change, and the member makes a
      // new issue in Review on the default board, whose read still has Review's label.
      const change = REVIEW_CHANGE[row]
      if (change === undefined) throw new Error(row)
      const leaves = change.renameTo !== undefined || change.archive === true
      const { client, forgejo, boardOver } = await session([
        repo(
          "api",
          API,
          [1].map((n) => issue("api", n)),
        ),
      ])
      const other = await boardOver("Other", ["api"])
      await client.readBoard("default")
      if (change.renameTo !== undefined) forgejo.renameLabel("acme", review.id, change.renameTo)
      if (change.archive === true) forgejo.archiveLabel("acme", review.id)
      await client.readBoard(other)
      const created = client.create("default", { repo: "api", title: "Fresh", column: REVIEW })
      const shown = client.views().boards.get("default")?.cards ?? []
      expect(shown.some((card) => card.key === created.key)).toBe(!leaves)

      expect(await client.settle()).toMatchObject([leaves ? { status: "rejected" } : fulfilled])
      expect(forgejo.issue("acme", "api", 2) === undefined).toBe(leaves)
    },
  )

  it.each([
    ["Review renamed to QA, so the worker finds api#1 in QA", true],
    ["the key keeping its label", false],
  ] as const)(
    "shows a move from Review on its way only while the newest label names keep its card there, as the worker checks the column it reads the issue in, once another board read %s",
    async (_, renames) => {
      // The page reads the default board with api#1 in Review, then Other's, which reads web alone,
      // after the rename, and the member moves api#1 from Review to the bottom of Todo on the
      // default board, whose read still has it in Review.
      const { client, forgejo, boardOver } = await session([
        repo("api", API, [issue("api", 1, REVIEW), issue("api", 2)]),
        repo("web", WEB, [issue("web", 1)]),
      ])
      const other = await boardOver("Other", ["web"])
      await client.readBoard("default")
      if (renames) forgejo.renameLabel("acme", review.id, QA)
      await client.readBoard(other)
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      expect(column(client.views().boards.get("default")).includes("api#1")).toBe(!renames)

      expect(await client.settle()).toMatchObject([renames ? { status: "rejected" } : fulfilled])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((label) => label.id)).toEqual(
        renames ? [review.id] : [],
      )
    },
  )

  it.each([
    ["Status/Triage, into the status scope, so the worker finds api#1 in Triage", "Status/Triage"],
    ["Other/QA, within its old scope, so api#1 stays in Todo", "Other/QA"],
  ] as const)(
    "shows a move from Todo on its way only while the newest label names keep its card there, once another board read the label api#1 has renamed to %s",
    async (_, renameTo) => {
      // api#1 has the organization's exclusive Other/Review, which names no column. The page reads
      // the default board, then Other's, which reads web alone, after the rename, and the member
      // moves api#1 from Todo to Done on the default board, whose read still has it in Todo.
      const otherReview = label(50, "Other/Review", "00aabb", true)
      const refused = renameTo.startsWith("Status/")
      const { client, forgejo, boardOver } = await session([
        repo("api", API, [boardIssue("api", 1, { labels: [otherReview] }), issue("api", 2)]),
        repo("web", WEB, [issue("web", 1)]),
      ])
      forgejo.addLabel("acme", otherReview)
      const other = await boardOver("Other", ["web"])
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"))).toContain("api#1")
      forgejo.renameLabel("acme", otherReview.id, renameTo)
      await client.readBoard(other)
      client.move("default", { key: "acme/api#1", toColumn: "done", target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), "done").includes("api#1")).toBe(!refused)

      expect(await client.settle()).toMatchObject([refused ? { status: "rejected" } : fulfilled])
      expect(forgejo.issue("acme", "api", 1)?.state).toBe(refused ? "open" : "closed")
    },
  )

  it.each([
    ["another label of the repository", "repo"],
    ["a label of the organization", "org"],
    ["no label", undefined],
  ] as const)(
    "shows a move to Todo of api#1, in In progress by the repository's own label of id 40, only while %s is named 40",
    async (_, named) => {
      // api#1 has the repository's nonexclusive Status/In Progress, of id 40, and but for `named`
      // a label named 40, which Forgejo finds by that name first when the worker removes the
      // repository's label by its id. The member moves api#1 to the bottom of Todo.
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const forty =
        named === "org"
          ? label(41, "40", "0075ca", false)
          : repoLabel("api", 41, "40", "0075ca", false)
      const { client, forgejo, order } = await session([
        boardRepo("api", {
          id: API,
          labels: named === "repo" ? [own, forty] : [own],
          issues: [
            issue("api", 2),
            boardIssue("api", 1, { labels: named === undefined ? [own] : [own, forty] }),
          ],
        }),
      ])
      if (named === "org") forgejo.addLabel("acme", forty)
      await order(["acme/api#2", "acme/api#1"])
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      const after = named === undefined ? ["api#2", "api#1"] : ["api#2"]
      expect(column(client.views().boards.get("default"))).toEqual(after)

      expect(await client.settle()).toMatchObject([
        named === undefined ? fulfilled : { status: "rejected" },
      ])
      expect(column(await client.fetchBoard("default"))).toEqual(after)
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        named === undefined ? [] : [own.id, forty.id],
      )
    },
  )

  it.each([
    [
      "40, which Forgejo finds first when the worker removes the repository's label by its id",
      "40",
    ],
    ["Bug, which takes no removal", "Bug"],
  ] as const)(
    "shows a move to Todo of api#1, in In progress by the repository's own label of id 40, once a later board's layout leaves out the organization's label named %s",
    async (_, name) => {
      // api#1 has the repository's nonexclusive Status/In Progress, of id 40, and api#2, in Backlog,
      // the organization's label named `name`, of id 41, which is no column. The member reads the
      // default board, then a board of web alone, whose layout leaves label 41 out as a column, and
      // moves api#1 to the bottom of Todo.
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const orgs = label(41, name, "0075ca", false)
      const { client, forgejo, order, boardOver } = await session([
        boardRepo("api", {
          id: API,
          labels: [own],
          issues: [
            issue("api", 3),
            boardIssue("api", 1, { labels: [own] }),
            boardIssue("api", 2, { labels: [backlogLabel, orgs] }),
          ],
        }),
        boardRepo("web", { id: WEB, issues: [boardIssue("web", 7, { labels: [backlogLabel] })] }),
      ])
      forgejo.addLabel("acme", orgs)
      await order(["acme/api#3", "acme/api#1"])
      await client.readBoard("default")
      const web = await boardOver("Web", ["web"])
      await client.readBoard(web)
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      const refused = name === "40"
      const after = refused ? ["api#3"] : ["api#3", "api#1"]
      expect(column(client.views().boards.get("default"))).toEqual(after)

      expect(await client.settle()).toMatchObject([refused ? { status: "rejected" } : fulfilled])
      expect(column(await client.fetchBoard("default"))).toEqual(after)
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        refused ? [own.id] : [],
      )
    },
  )

  it.each([
    ["the repository's label named 40, which Forgejo finds first", "repo", "40"],
    ["the organization's label named 40, which Forgejo finds first", "org", "40"],
    ["the repository's label named Bug, which takes no removal", "repo", "Bug"],
  ] as const)(
    "shows a move to Todo of api#1, in In progress by the repository's own label of id 40, by the card panel's options, which list %s",
    async (_, owner, name) => {
      // api#1 has the repository's nonexclusive Status/In Progress, of id 40. A label named `name`,
      // of id 41, the repository's or the organization's, is on no issue, so only the card panel's
      // read of the repository's options lists it. The member moves api#1 to the bottom of Todo.
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const other =
        owner === "org"
          ? label(41, name, "0075ca", false)
          : repoLabel("api", 41, name, "0075ca", false)
      const { client, forgejo, order } = await session([
        boardRepo("api", {
          id: API,
          labels: owner === "repo" ? [own, other] : [own],
          issues: [issue("api", 2), boardIssue("api", 1, { labels: [own] })],
        }),
      ])
      if (owner === "org") forgejo.addLabel("acme", other)
      await order(["acme/api#2", "acme/api#1"])
      await client.readBoard("default")
      expect(await client.readIssueOptions("api", API)).toMatchObject({
        labels: expect.arrayContaining([
          expect.objectContaining({ id: other.id, name, org: owner === "org" }),
        ]),
      })
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#1"])
      client.move("default", { key: "acme/api#1", toColumn: "todo", target: BOTTOM_END })
      const refused = name === "40"
      const after = refused ? ["api#2"] : ["api#2", "api#1"]
      expect(column(client.views().boards.get("default"))).toEqual(after)

      expect(await client.settle()).toMatchObject([refused ? { status: "rejected" } : fulfilled])
      expect(column(await client.fetchBoard("default"))).toEqual(after)
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        refused ? [own.id] : [],
      )
    },
  )

  it.each([
    ["and the repository's own label of that name, which the worker refuses to move to Todo", true],
    ["alone, which the worker moves to Todo", false],
  ] as const)(
    "shows a move to Todo of an issue with the organization's In progress label %s, and a drop beside it",
    async (_, shadowed) => {
      // api#7 is in In progress by the organization's label; with `shadowed`, its repository has a
      // nonexclusive label of that name too, which api#7 carries and Forgejo would remove in the
      // organization's place. The member moves api#7 to the bottom of Todo, then drops api#3 from
      // Review directly below it.
      const own = repoLabel("api", 40, inProgress.name, "00aabb", false)
      const { client, forgejo, order } = await session([
        boardRepo("api", {
          id: API,
          labels: shadowed ? [own] : [],
          issues: [
            issue("api", 2),
            issue("api", 3, REVIEW),
            boardIssue("api", 7, { labels: shadowed ? [inProgress, own, bug] : [inProgress, bug] }),
          ],
        }),
      ])
      await order(["acme/api#2", "acme/api#7", "acme/api#3"])
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), inProgress.name)).toEqual(["api#7"])
      client.move("default", { key: "acme/api#7", toColumn: "todo", target: BOTTOM_END })
      client.move("default", {
        key: "acme/api#3",
        toColumn: "todo",
        target: { _tag: "Between", afterKey: "acme/api#7", beforeKey: null },
      })
      const after = shadowed ? ["api#2"] : ["api#2", "api#7", "api#3"]
      expect(column(client.views().boards.get("default"))).toEqual(after)

      expect(await client.settle()).toMatchObject(
        shadowed ? [{ status: "rejected" }, { status: "rejected" }] : [fulfilled, fulfilled],
      )
      expect(column(await client.fetchBoard("default"))).toEqual(after)
      expect(forgejo.issue("acme", "api", 7)?.labels.map((each) => each.id)).toEqual(
        shadowed ? [inProgress.id, own.id, bug.id] : [bug.id],
      )
    },
  )

  it.each([
    [
      "an edit's answer of api#2 shows the new label, so the page knows Review is a column again",
      true,
    ],
    ["no answer shows the new label, so the page knows no Review", false],
  ] as const)(
    "shows a new issue on its way into Review, once Review was renamed to QA and a new label took its name, only while %s",
    async (_, edits) => {
      // The page reads the default board with Review, then Other's after Review became QA. Someone
      // makes a new organization label Review and gives it to api#2. With `edits`, the member adds
      // Bug to api#2 and its answer waits on its way; the member makes a new issue in Review on the
      // default board, whose read still has Review's column.
      const fresh = label(60, REVIEW, "00aabb", true)
      const { client, forgejo, boardOver } = await session([
        repo("api", API, [issue("api", 1), issue("api", 2)]),
        repo("web", WEB, [issue("web", 1)]),
      ])
      const other = await boardOver("Other", ["web"])
      await client.readBoard("default")
      forgejo.renameLabel("acme", review.id, "Status/QA")
      await client.readBoard(other)
      forgejo.addLabel("acme", fresh)
      Object.assign(forgejo.issue("acme", "api", 2) ?? {}, { labels: [fresh] })
      const answer = deferred()
      const apiTwo = { owner: "acme", repo: "api", repoId: API, number: 2 } as const
      const edited = edits ? client.label(apiTwo, bug.id, true, () => answer.promise) : undefined
      const created = client.create("default", { repo: "api", title: "Fresh", column: REVIEW })
      const shows = () =>
        column(client.views().boards.get("default"), REVIEW).includes(short(created.key))
      expect(shows()).toBe(false)

      answer.resolve()
      await edited
      expect(shows()).toBe(edits)
      expect(await client.settle()).toMatchObject([fulfilled])
      expect(forgejo.issue("acme", "api", 3)?.labels.map((each) => each.id)).toEqual([fresh.id])
    },
  )

  it.each([
    ["Status/Review, which shadows the organization's, so the worker refuses the move", REVIEW],
    ["Status/Reviewed, which shadows none, so the worker removes Review", "Status/Reviewed"],
  ] as const)(
    "shows a move from Review into a column of another exclusive scope only while no known label of its repository shadows Review, once api#2 has the repository's own %s",
    async (_, ownName) => {
      // api#1 has the organization's Review, and api#2 the repository's own label `ownName`. Adding
      // Status/Team/Ready drops no label of the scope Status, so the move then removes Review by
      // its name, which Forgejo takes as the repository's label when it has one.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const own = repoLabel("api", 40, ownName, "00aabb", true)
      const shadowed = ownName === REVIEW
      const { client, forgejo } = await session([
        boardRepo("api", {
          id: API,
          labels: [own],
          issues: [issue("api", 1, REVIEW), boardIssue("api", 2, { labels: [own] })],
        }),
      ])
      forgejo.addLabel("acme", ready)
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), REVIEW)).toContain("api#1")
      client.move("default", { key: "acme/api#1", toColumn: ready.name, target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), ready.name)).toEqual(
        shadowed ? [] : ["api#1"],
      )

      expect(await client.settle()).toMatchObject([shadowed ? { status: "rejected" } : fulfilled])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        shadowed ? [review.id] : [ready.id],
      )
    },
  )

  it.each([
    ["no other label took Review, so the worker finds api#1 in Todo and refuses the move", false],
    ["Other/Thing, renamed to Review and shown in api#3's answer, keeps Review a column", true],
  ] as const)(
    "shows a move of api#1, with the repository's own Review, from Review to Done, once an edit's answer shows the organization's Review renamed to QA, only while %s",
    async (_, retaken) => {
      // api#1 has the repository's own Status/Review, api#2 the organization's, and api#3 the
      // organization's Other/Thing. The page reads the default board; then Review becomes QA, and
      // with `retaken` Other/Thing becomes Review. The member adds Bug to api#2, whose answer shows
      // QA, and with `retaken` to api#3, whose answer shows the new Review. No layout is read since.
      const own = repoLabel("api", 40, REVIEW, "00aabb", true)
      const thing = label(62, "Other/Thing", "00aabb", true)
      const { client, forgejo } = await session([
        boardRepo("api", {
          id: API,
          labels: [own],
          issues: [
            boardIssue("api", 1, { labels: [own] }),
            issue("api", 2, REVIEW),
            boardIssue("api", 3, { labels: [thing] }),
          ],
        }),
      ])
      forgejo.addLabel("acme", thing)
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1", "api#2"])
      forgejo.renameLabel("acme", review.id, "Status/QA")
      if (retaken) forgejo.renameLabel("acme", thing.id, REVIEW)
      const ref = (number: number) => ({ owner: "acme", repo: "api", repoId: API, number }) as const
      await client.label(ref(2), bug.id, true)
      if (retaken) await client.label(ref(3), bug.id, true)
      client.move("default", { key: "acme/api#1", toColumn: "done", target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), "done").includes("api#1")).toBe(retaken)

      expect(await client.settle()).toMatchObject([retaken ? fulfilled : { status: "rejected" }])
      expect(forgejo.issue("acme", "api", 1)?.state).toBe(retaken ? "closed" : "open")
    },
  )

  it.each([
    ["no other label took Review, so the worker reads api#1 in Todo", false],
    ["Other/Thing, renamed to Review and shown in api#3's answer, keeps api#1 in Review", true],
  ] as const)(
    "shows api#1, with the repository's own Review, where its own edit's answer puts it once the organization's Review is renamed to QA, and its move to Done, when %s",
    async (_, retaken) => {
      // api#1 has the repository's own Status/Review, and api#3 the organization's Other/Thing.
      // The page reads the default board; then Review becomes QA, and with `retaken` Other/Thing
      // becomes Review. The member adds Bug to api#1, whose answer says whether its Review keys a
      // column now, and with `retaken` to api#3, whose answer shows the new Review. No layout is
      // read since, and no answer shows the organization's QA.
      const own = repoLabel("api", 40, REVIEW, "00aabb", true)
      const thing = label(62, "Other/Thing", "00aabb", true)
      const { client, forgejo } = await session([
        boardRepo("api", {
          id: API,
          labels: [own],
          issues: [
            boardIssue("api", 1, { labels: [own] }),
            boardIssue("api", 3, { labels: [thing] }),
          ],
        }),
      ])
      forgejo.addLabel("acme", thing)
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1"])
      forgejo.renameLabel("acme", review.id, "Status/QA")
      if (retaken) forgejo.renameLabel("acme", thing.id, REVIEW)
      const ref = (number: number) => ({ owner: "acme", repo: "api", repoId: API, number }) as const
      await client.label(ref(1), bug.id, true)
      if (retaken) await client.label(ref(3), bug.id, true)
      expect(column(client.views().boards.get("default"), retaken ? REVIEW : "todo")).toContain(
        "api#1",
      )
      client.move("default", { key: "acme/api#1", toColumn: "done", target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), "done")).toContain("api#1")

      expect(await client.settle()).toMatchObject([fulfilled])
      expect(forgejo.issue("acme", "api", 1)?.state).toBe("closed")
    },
  )

  it("shows a move into Review once an answer shows the repository's own Review a column's after the organization's Review left the name for a label the page knows not", async () => {
    // api#1 has the repository's own Status/Review, api#2 the organization's, and api#4 none. The
    // page reads the default board; then Review becomes QA, and Other/Thing becomes Review. The
    // member adds Bug to api#2, whose answer shows QA, and then to api#1, whose answer shows its
    // Review still a column's, held by an organization label the page has seen under no name.
    const own = repoLabel("api", 40, REVIEW, "00aabb", true)
    const thing = label(62, "Other/Thing", "00aabb", true)
    const { client, forgejo } = await session([
      boardRepo("api", {
        id: API,
        labels: [own],
        issues: [
          boardIssue("api", 1, { labels: [own] }),
          issue("api", 2, REVIEW),
          boardIssue("api", 4),
        ],
      }),
    ])
    forgejo.addLabel("acme", thing)
    await client.readBoard("default")
    forgejo.renameLabel("acme", review.id, "Status/QA")
    forgejo.renameLabel("acme", thing.id, REVIEW)
    const ref = (number: number) => ({ owner: "acme", repo: "api", repoId: API, number }) as const
    await client.label(ref(2), bug.id, true)
    await client.label(ref(1), bug.id, true)
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual(["api#1"])
    client.move("default", { key: "acme/api#4", toColumn: REVIEW, target: BOTTOM_END })
    expect(column(client.views().boards.get("default"), REVIEW)).toContain("api#4")

    expect(await client.settle()).toMatchObject([fulfilled])
    expect(forgejo.issue("acme", "api", 4)?.labels.map((each) => each.id)).toEqual([thing.id])
  })

  it.each([
    ["made exclusive, so adding In Progress displaces it", true, inProgress.name, true],
    [
      "left nonexclusive, so it keys no column and nothing removes it",
      false,
      inProgress.name,
      true,
    ],
    [
      "made exclusive, but Status/Team/Ready is of another scope, so the move removes Review by the name the repository's own label has",
      true,
      "Status/Team/Ready",
      false,
    ],
  ] as const)(
    "shows a move of closed api#1, with the organization's once nonexclusive Review, from Done once a web-only board's read lays Review out, when Review is %s",
    async (_, exclusive, toColumn, taken) => {
      // api#1 is closed with the organization's Status/Review, which is not exclusive as the page
      // reads the default board, and api#2 has the repository's own Status/Review. Then, with
      // `exclusive`, Review becomes exclusive, and the page reads a board of web alone, whose
      // layout lists Review a column's or not. The member moves api#1 to `toColumn`.
      const ready = label(61, "Status/Team/Ready", "0e8a16", true)
      const own = repoLabel("api", 40, REVIEW, "00aabb", true)
      const { client, forgejo, boardOver } = await session([
        boardRepo("api", {
          id: API,
          labels: [own],
          issues: [
            boardIssue("api", 1, {
              state: "closed",
              closed_at: "2026-11-05T00:00:00Z",
              labels: [review],
            }),
            boardIssue("api", 2, { labels: [own] }),
          ],
        }),
        repo("web", WEB, []),
      ])
      forgejo.addLabel("acme", ready)
      forgejo.setLabelExclusive("acme", review.id, false)
      await client.readBoard("default")
      expect(column(client.views().boards.get("default"), "done")).toEqual(["api#1"])
      if (exclusive) forgejo.setLabelExclusive("acme", review.id, true)
      const web = await boardOver("web", ["web"])
      await client.readBoard(web)
      expect(
        client
          .views()
          .boards.get(web)
          ?.columns.some((each) => each.key === REVIEW),
      ).toBe(exclusive)
      client.move("default", { key: "acme/api#1", toColumn, target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), toColumn)).toEqual(taken ? ["api#1"] : [])

      expect(await client.settle()).toMatchObject([taken ? fulfilled : { status: "rejected" }])
      // Adding In Progress drops Review only while it is exclusive.
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual(
        !taken ? [review.id] : exclusive ? [inProgress.id] : [review.id, inProgress.id],
      )
    },
  )

  it.each([
    ["both Review and In progress, whose holders the page then knows not", true],
    ["In progress alone, so the page knows not its holder alone", false],
  ] as const)(
    "shows api#1's moves from Todo to Review and on to In progress once edits' answers show the repository's own labels of %s",
    async (_, both) => {
      // api has its own Status/Review, on api#2, and Status/In Progress, on api#3. The page reads
      // the default board, whose layout lays out the organization's Review and In progress. The
      // member adds Bug to api#3, and with `both` to api#2, whose answers show their repository
      // labels a column's, held by no organization label the same moment named so. The member then
      // moves api#1 from Todo to Review, and on to In progress.
      const ownReview = repoLabel("api", 40, REVIEW, "00aabb", true)
      const ownDoing = repoLabel("api", 41, inProgress.name, "00aabb", true)
      const { client, forgejo } = await session([
        boardRepo("api", {
          id: API,
          labels: [ownReview, ownDoing],
          issues: [
            boardIssue("api", 1),
            boardIssue("api", 2, { labels: [ownReview] }),
            boardIssue("api", 3, { labels: [ownDoing] }),
          ],
        }),
      ])
      await client.readBoard("default")
      const ref = (number: number) => ({ owner: "acme", repo: "api", repoId: API, number }) as const
      await client.label(ref(3), bug.id, true)
      if (both) await client.label(ref(2), bug.id, true)
      client.move("default", { key: "acme/api#1", toColumn: REVIEW, target: BOTTOM_END })
      expect(column(client.views().boards.get("default"), REVIEW)).toContain("api#1")
      client.move("default", { key: "acme/api#1", toColumn: inProgress.name, target: BOTTOM_END })
      // Adding In progress displaces Review, of its exclusive scope, so no removal by name follows
      // that the repository's own Review would shadow.
      expect(column(client.views().boards.get("default"), inProgress.name)).toContain("api#1")

      expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
      expect(forgejo.issue("acme", "api", 1)?.labels.map((each) => each.id)).toEqual([
        inProgress.id,
      ])
    },
  )

  /**
   * No read of a board, plan, history, or epics goes while a write's request is on its way
   * (`afterRequests`). Other's sprint `s` holds api#1, one list change on, and the default board's
   * planned `u` holds api#2, with api#3, api#4, api#2, and api#1 in that order; a third board,
   * Third, reads api too. The page reads the default board and both plans. `holdAnswer` lets the
   * member's next write go and holds the worker's answer on its way until `land`, and answers how
   * the write ended. The default board also reads each of `others`.
   */
  const readGate = async (others: ReadonlyArray<FakeRepo> = []) => {
    const waits = deferred()
    const reached = deferred()
    let holding = false
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2, 3, 4].map((n) => issue("api", n)),
        ),
        ...others,
      ],
      () => undefined,
      {
        answered: async () => {
          if (!holding) return
          holding = false
          reached.resolve()
          await waits.promise
        },
      },
    )
    const { client, ok, boardOver, order } = all
    const other = await boardOver("Other", ["api"])
    const third = await boardOver("Third", ["api"])
    const s = await addSprint(ok, FIELDS, other)
    const u = await addSprint(ok)
    await order(["acme/api#3", "acme/api#4", "acme/api#2", "acme/api#1"])
    for (const [number, board, toSprint] of [
      [1, other, s.id],
      [2, "default", u.id],
    ] as const) {
      await ok("/api/plan/place", {
        org: "acme",
        board,
        repo: "api",
        number,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint,
        place: BOTTOM_END,
      })
    }
    await client.readBoard("default")
    for (const board of ["default", other]) await client.readPlan(board)
    return {
      ...all,
      third,
      u,
      holdAnswer: async () => {
        holding = true
        const ended = client.step()
        await reached.promise
        return { ended }
      },
      land: waits.resolve,
    }
  }

  /** The plan the server answers `board` now, as the views name its issues. */
  const savedPlan = async (client: OrgClient, board: string) => {
    const plan = await client.fetchPlan(board)
    return { ...plan, items: plan.items } as ShownPlan
  }

  /** Where `plan`, a read's own answer, has api#1: its sprint and list changes. */
  const api1In = (plan: unknown) =>
    (plan as Plan | undefined)?.items.find((item) => item.key === "acme/api#1")?.plan

  it.each(["is saved", "fails"] as const)(
    "lands History the page opens while a placement into a sprint someone then deletes is on its way only once its answer came, and rests a drop on the move that decides the end the page then knows, when the move %s",
    async (how) => {
      const { client, ok, u, holdAnswer, land } = await readGate()
      client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
      const { ended } = await holdAnswer()
      await ok("/api/sprints/delete", { org: "acme", sprint: u.id, version: u.version })
      const history = { kind: "history", board: "default" } as const
      await client.open(history)
      // The read waits while the placement's answer is on its way.
      expect(client.reading()).toEqual([])
      expect(client.queryClient.getQueryData(historyQueryKey("acme", "default"))).toBeUndefined()
      expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(["api#2", "api#1"])
      land()
      expect(await ended).toMatchObject(fulfilled)
      expect(client.reading()).toEqual([history])
      await client.landAll()
      expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(3, 4, 2, 1))

      const move = client.move("default", toTop("acme/api#1", "todo"))
      const toEnd = client.place("default", {
        key: "acme/api#3",
        toSprint: null,
        target: BOTTOM_END,
      })
      client.place("default", {
        key: "acme/api#4",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
      })
      expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(1, 2, 4, 3))
      if (how === "fails") expect(await client.fail()).toMatchObject({ status: "rejected" })
      else expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = backlogOf(await savedPlan(client, "default"))
      if (how === "fails") {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: move, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(backlog(4, 2, 1, 3))
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(backlog(1, 2, 4, 3))
    },
  )

  it("reads a board's plan the page opens while a placement is on its way only after the writes made meanwhile, which go where the server puts them", async () => {
    const { client, u, third, holdAnswer, land } = await readGate()
    client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
    const { ended } = await holdAnswer()
    const view = { kind: "plan", board: third } as const
    await client.open(view)
    // The read waits while the placement's answer is on its way; the writes made meanwhile stop it.
    expect(client.reading()).toEqual([])
    client.place("default", { key: "acme/api#3", toSprint: u.id, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: u.id,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
    })
    expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
    land()
    expect(await ended).toMatchObject(fulfilled)
    expect(client.reading()).toEqual([])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)

    // The last write's end reads it.
    expect(client.reading()).toEqual([view])
    await client.landAll()
    expect(api1In(client.queryClient.getQueryData(planQueryKey("acme", third)))).toMatchObject({
      sprint: u.id,
      listChanges: 2,
    })
    expect(sprintItems(await savedPlan(client, "default"), u.id)).toEqual(backlog(2, 1, 4, 3))
    expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
  })

  it("shows a placement whose answer was lost where a board's plan read since has it, and the drops beside it where the server puts them", async () => {
    const { client, u, third } = await readGate()
    client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    const view = { kind: "plan", board: third } as const
    await client.open(view)
    await client.landAll()
    expect(api1In(client.queryClient.getQueryData(planQueryKey("acme", third)))).toMatchObject({
      sprint: u.id,
      listChanges: 2,
    })
    client.place("default", { key: "acme/api#3", toSprint: u.id, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: u.id,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
    })
    expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(await savedPlan(client, "default"), u.id)).toEqual(backlog(2, 1, 4, 3))
  })

  it.each(["is saved", "fails"] as const)(
    "rests a drop on the move that decides an end a placement whose answer was lost may have put its issue at, once History told the page someone deleted the sprint it went to, when the move %s",
    async (how) => {
      const { client, ok, u } = await readGate()
      client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
      expect(await client.lose()).toMatchObject({ status: "rejected" })
      await ok("/api/sprints/delete", { org: "acme", sprint: u.id, version: u.version })
      await client.open({ kind: "history", board: "default" })
      await client.landAll()

      const move = client.move("default", toTop("acme/api#1", "todo"))
      const toEnd = client.place("default", {
        key: "acme/api#3",
        toSprint: null,
        target: BOTTOM_END,
      })
      client.place("default", {
        key: "acme/api#4",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#3" },
      })
      expect(backlogOf(client.views().plans.get("default"))).toEqual(backlog(1, 2, 4, 3))
      if (how === "fails") expect(await client.fail()).toMatchObject({ status: "rejected" })
      else expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      const dropped = await client.step()

      const saved = backlogOf(await savedPlan(client, "default"))
      if (how === "fails") {
        expect(dropped).toMatchObject({
          status: "rejected",
          reason: { neighbour: move, outcome: "unconfirmed", end: toEnd },
        })
        expect(saved).toEqual(backlog(4, 2, 1, 3))
        return
      }
      expect(dropped).toMatchObject(fulfilled)
      expect(saved).toEqual(backlog(1, 2, 4, 3))
    },
  )

  /** api#1, as a panel of it names it. */
  const apiOne = { owner: "acme", repo: "api", repoId: API, number: 1 } as const

  /**
   * Lets the page go on until `write`, the mutation keyed `mutationKey`, ended, or waits its turn
   * in the organization's queue behind a write on its way, whichever comes first.
   */
  const endedOrWaiting = async (
    client: OrgClient,
    mutationKey: ReadonlyArray<unknown>,
    write: Promise<unknown>,
  ) => {
    let ended = false
    write.then(
      () => {
        ended = true
      },
      () => {
        ended = true
      },
    )
    const waits = () =>
      client.queryClient.getMutationCache().find({ mutationKey: [...mutationKey] })?.state
        .isPaused === true
    while (!ended && !waits()) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it.each([
    {
      write: "card edit",
      mutationKey: [...boardWriteKey("acme"), "update"],
      make: (client: OrgClient, answered: () => void) =>
        client.label(apiOne, bug.id, true, answered),
    },
    {
      write: "comment",
      mutationKey: [...boardWriteKey("acme"), "comment", API, 1],
      make: (client: OrgClient, answered: () => void) => client.comment(apiOne, "On it", answered),
    },
  ])(
    "sends a $write made while a placement's answer is on its way after it and the drops queued before it, and keeps the drops where the server puts them meanwhile",
    async ({ mutationKey, make }) => {
      const { client, u, holdAnswer, land } = await readGate()
      client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
      const { ended } = await holdAnswer()
      client.place("default", { key: "acme/api#3", toSprint: u.id, target: BOTTOM_END })
      client.place("default", {
        key: "acme/api#4",
        toSprint: u.id,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
      })
      const landed: Array<string> = []
      const written = make(client, () => {
        landed.push("write")
      })
      await endedOrWaiting(client, mutationKey, written)
      expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
      expect(landed).toEqual([])

      land()
      expect(await ended).toMatchObject(fulfilled)
      landed.push("placement")
      expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      await written
      expect(landed).toEqual(["placement", "write"])
      expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
      expect(sprintItems(await savedPlan(client, "default"), u.id)).toEqual(backlog(2, 1, 4, 3))
    },
  )

  it("takes a panel's word of a name that comes while a placement's request is on its way only once its answer came, and keeps the drops beside it where the server puts them", async () => {
    const { client, forgejo, u, holdAnswer, land } = await readGate([repo("service", SERVICE, [])])
    client.place("default", { key: "acme/api#1", toSprint: u.id, target: BOTTOM_END })
    const { ended } = await holdAnswer()
    client.place("default", { key: "acme/api#3", toSprint: u.id, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: u.id,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
    })
    // Service takes api's name meanwhile, a panel's read of api#1 is refused for it, and api gets
    // its name back.
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
    const panel = await client.openPanel(apiOne)
    expect(panel.shows()).toEqual({ refused: expect.any(String) })
    forgejo.renameRepo("acme", "api", "service")
    forgejo.renameRepo("acme", "legacy", "api")
    panel.close()
    expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))

    land()
    expect(await ended).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(client.views().plans.get("default"), u.id)).toEqual(backlog(2, 1, 4, 3))
    expect(sprintItems(await savedPlan(client, "default"), u.id)).toEqual(backlog(2, 1, 4, 3))
  })

  /**
   * The default board's planned sprint `t` holds api#1, one list change on, beside its planned
   * sprint `u` and api#2 in the backlog, and the page reads the board and its plan. `holdNext`
   * holds the worker's next read of api#1 from Forgejo, once it reached it (`reached`), until
   * `waits` settles. `deleteT` deletes `t`, and a gateway answers 502: once the worker waits on its
   * read of api#1 (`held`), or before the request reached the worker (`unsent`); the read that
   * follows lands, with `t` still open. What it answers lets a held deletion go on, and answers
   * the statuses the worker answered.
   */
  const lostDeletion = async () => {
    type Deferred = ReturnType<typeof deferred>
    const holds: Array<{ readonly reached: Deferred; readonly waits: Deferred }> = []
    const all = await session(
      [
        repo(
          "api",
          API,
          [1, 2].map((n) => issue("api", n)),
        ),
      ],
      async (method, path) => {
        if (method !== "GET" || path !== "/api/v1/repos/acme/api/issues/1") return undefined
        const hold = holds.shift()
        if (hold === undefined) return undefined
        hold.reached.resolve()
        await hold.waits.promise
        return undefined
      },
    )
    const t = await addSprint(all.ok)
    const u = await addSprint(all.ok, {
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    await all.order(["acme/api#1", "acme/api#2"])
    await all.ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: t.id,
      place: BOTTOM_END,
    })
    await all.client.readBoard("default")
    await all.client.readPlan("default")
    const holdNext = () => {
      const hold = { reached: deferred(), waits: deferred() }
      holds.push(hold)
      return hold
    }
    const deleteT = async (how: "held" | "unsent") => {
      all.client.changeSprint("default", t.id, "SprintDelete")
      const hold = how === "held" ? holdNext() : undefined
      const ended =
        hold === undefined ? all.client.failAtGateway() : all.client.timeOut(hold.reached.promise)
      expect(await ended).toMatchObject({ status: "rejected", reason: { status: 502 } })
      await all.client.landAll()
      return async () => {
        hold?.waits.resolve()
        return (await Promise.all(all.client.lateAnswers)).map((answer) => answer.status)
      }
    }
    return { ...all, t, u, holdNext, deleteT }
  }

  /** How a row of `RETIRED` goes. */
  type Retired = {
    readonly deletion: "held" | "unsent"
    readonly made: "beforeRead" | "afterRead"
    readonly movedAfter: boolean
    readonly from: ReadonlyArray<readonly [null | "t", number]>
    readonly taken: readonly ["u", number] | "plan_changed"
  }

  /**
   * The member deletes `t` (`lostDeletion`), and its answer is lost, then estimates api#2. The
   * deletion lands while the estimate waits, unless it never reached the server (`unsent`), and the
   * estimate's answer is lost too: the read that follows lists api#1 where the deletion left it,
   * which tells the page the deletion applies no more. The member places api#1 at the bottom of
   * `u`: queued behind the estimate, as the page knew the deletion may still land (`beforeRead`), or
   * once that read landed (`afterRead`). With `movedAfter`, another member placed api#1 into `u`
   * once that read landed. The placement names the lists `from` gives, each by its sprint and count
   * of list changes, and the server takes it at the bottom of `u` with the count `taken` gives, or
   * refuses it, as made on a picture another member changed since.
   */
  const RETIRED: Record<string, Retired> = {
    "a read before its turn shows the deletion landed": {
      deletion: "held",
      made: "beforeRead",
      movedAfter: false,
      from: [
        ["t", 1],
        [null, 2],
      ],
      taken: ["u", 3],
    },
    "the deletion never reached the server": {
      deletion: "unsent",
      made: "beforeRead",
      movedAfter: false,
      from: [
        ["t", 1],
        [null, 2],
      ],
      taken: ["u", 2],
    },
    "the member made it once a read showed the deletion landed": {
      deletion: "held",
      made: "afterRead",
      movedAfter: false,
      from: [[null, 2]],
      taken: ["u", 3],
    },
    "another member placed the issue into u once a read showed the deletion landed": {
      deletion: "held",
      made: "beforeRead",
      movedAfter: true,
      from: [
        ["t", 1],
        [null, 2],
      ],
      taken: "plan_changed",
    },
  }

  it.each(Object.keys(RETIRED))(
    "places an issue from each list a deletion whose answer was lost, as the page knew it when the member made the placement, may return it to, also once a read since tells the deletion applies no more, when %s",
    async (row) => {
      const how = RETIRED[row] as Retired
      const { client, ok, t, u, deleteT } = await lostDeletion()
      const key = "acme/api#1"
      const placeLast = () => client.place("default", { key, toSprint: u.id, target: BOTTOM_END })
      const land = await deleteT(how.deletion)
      client.estimate("default", "acme/api#2", 3)
      if (how.made === "beforeRead") placeLast()
      expect(await land()).toEqual(how.deletion === "held" ? [200] : [])
      expect(await client.failAtGateway()).toMatchObject({
        status: "rejected",
        reason: { status: 502 },
      })
      await client.landAll()
      if (how.movedAfter) {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number: 1,
          repoId: API,
          from: [{ sprint: null, listChanges: 2 }],
          toSprint: u.id,
          place: BOTTOM_END,
        })
      }
      if (how.made === "afterRead") placeLast()

      const placed = await client.step()

      const sprints = { t: t.id }
      expect(lastFrom(client)).toEqual(
        how.from.map(([sprint, listChanges]) => ({
          sprint: sprint === null ? null : sprints[sprint],
          listChanges,
        })),
      )
      if (how.taken === "plan_changed") {
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "plan_changed" },
        })
        return
      }
      expect(placed).toMatchObject(fulfilled)
      const saved = await client.fetchPlan("default")
      expect(sprintItems(saved, u.id)).toEqual(["api#1"])
      expect(saved.items.find((item) => item.key === key)?.plan?.listChanges).toBe(how.taken[1])
    },
  )

  /** How a row of `FULL_THEN` goes. */
  type FullThen = {
    readonly deletion: "held" | "unsent"
    readonly movedAfter: boolean
    readonly taken: readonly ["u", number] | "plan_changed"
  }

  /**
   * The member deletes `t` (`lostDeletion`), and its answer is lost, then places api#1 at the
   * bottom of `u`, which another member filled meanwhile. While the placement's request waits on
   * Forgejo's read of api#1, the deletion lands, unless it never reached the server (`unsent`), and
   * the page reads the plan, as a page that opens it does, which waits until the placement's answer
   * came and tells the page whether the deletion applies no more. The server refuses the placement
   * (400 `sprint_full`). Once `u` has
   * room, with `movedAfter` another member places api#1 into it, and the member presses Retry: the
   * server takes it at the bottom of `u` with the count `taken` gives, or refuses it.
   */
  const FULL_THEN: Record<string, FullThen> = {
    "a read while it was on its way tells the deletion landed": {
      deletion: "held",
      movedAfter: false,
      taken: ["u", 3],
    },
    "the deletion never reached the server": {
      deletion: "unsent",
      movedAfter: false,
      taken: ["u", 2],
    },
    "another member placed the issue into u before Retry": {
      deletion: "held",
      movedAfter: true,
      taken: "plan_changed",
    },
  }

  it.each(Object.keys(FULL_THEN))(
    "offers Retry of a placement the server refused, which sends the lists its request named, when %s",
    async (row) => {
      const how = FULL_THEN[row] as FullThen
      const { client, ok, t, u, deleteT, holdNext } = await lostDeletion()
      const key = "acme/api#1"
      const land = await deleteT(how.deletion)
      const ranks = generateNKeysBetween(null, "a0", MAX_SPRINT_ISSUES)
      await env.DB.batch(
        ranks.map((rank, index) =>
          env.DB.prepare(
            `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
             VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
          ).bind(index + 1, rank, u.id),
        ),
      )
      const write = client.place("default", { key, toSprint: u.id, target: BOTTOM_END })
      const hold = holdNext()
      const placing = client.step()
      await hold.reached.promise
      expect(await land()).toEqual(how.deletion === "held" ? [200] : [])
      // A read of the plan made while the placement's request is on its way waits, and goes once
      // its answer came (`requestsSettled`).
      const read = client.readPlan("default")
      hold.waits.resolve()
      expect(await placing).toMatchObject({
        status: "rejected",
        reason: { status: 400, code: "sprint_full" },
      })
      await read
      await client.landAll()
      const named = [
        { sprint: t.id, listChanges: 1 },
        { sprint: null, listChanges: 2 },
      ]
      expect(lastFrom(client)).toEqual(named)
      expect(client.notice(write)?.retry?.from).toEqual(named)
      await env.DB.prepare(
        "UPDATE issue_plans SET sprint_id = NULL WHERE org = 'acme' AND repo_id = 999999 AND number = 1",
      ).run()
      if (how.movedAfter) {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number: 1,
          repoId: API,
          from: [{ sprint: null, listChanges: 2 }],
          toSprint: u.id,
          place: BOTTOM_END,
        })
      }
      await client.readPlan("default")

      expect(client.retry(write)).toMatchObject({ _tag: "Place" })
      const placed = await client.step()

      expect(lastFrom(client)).toEqual(named)
      if (how.taken === "plan_changed") {
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "plan_changed" },
        })
        return
      }
      expect(placed).toMatchObject(fulfilled)
      const saved = await client.fetchPlan("default")
      expect(sprintItems(saved, u.id)).toEqual(["api#1"])
      expect(saved.items.find((item) => item.key === key)?.plan?.listChanges).toBe(how.taken[1])
    },
  )

  /**
   * The member renames the default board's planned sprint, then closes its active sprint, which
   * holds api#3 (`lostBefore`), into the backlog, or deletes it, and drops api#1 between api#4 and
   * api#3 in the backlog, where only that end put api#3. The server takes the end, and a History
   * read the page opens as the end's answer comes waits until it came; or another member renamed
   * the sprint first, which a History read sent once the rename's answer came, before the end was
   * sent, shows at the next version, which no close or deletion leaves: it lands before the end's
   * turn, so the page sends no end, and the server refuses the drop beside api#3 (`renamed`). The
   * member then places api#3 at the top of the backlog.
   */
  const OWN_VERSION = {
    "the server closed it, and History sent since shows it closed at the next version": {
      write: { rollover: null },
      renamed: false,
    },
    "another member renamed it before the close came, which History sent before shows": {
      write: { rollover: null },
      renamed: true,
    },
    "the server deleted it, and History sent since leaves it out": {
      write: "SprintDelete",
      renamed: false,
    },
    "another member renamed it before the deletion came, which History sent before shows": {
      write: "SprintDelete",
      renamed: true,
    },
  } as const

  it.each(Object.keys(OWN_VERSION) as ReadonlyArray<keyof typeof OWN_VERSION>)(
    "shows a drop beside an issue the member's sprint end on its way sent to the backlog where the server puts it, or nowhere once the server refuses that end, when %s",
    async (row) => {
      const { write, renamed } = OWN_VERSION[row]
      const { client, ok, active, planned, whileAnswered } = await lostBefore()
      const history = { kind: "history", board: "default" } as const
      if (renamed) {
        // `lostBefore` started the sprint, one version on.
        await ok("/api/sprints/update", {
          org: "acme",
          sprint: active.id,
          version: active.version + 1,
          name: "Renamed",
          startsOn: active.startsOn,
          endsOn: active.endsOn,
        })
      }
      let made: ReadonlyArray<string> = []
      const raise = () => {
        client.place("default", { key: "acme/api#3", toSprint: null, target: TOP_END })
        made = backlogOf(client.views().plans.get("default"))
      }
      // No read lands while a write's request is on its way, and a request stops the reads on
      // theirs: History sent as the write ahead of the end is answered goes once that answer came,
      // and lands before the end is sent; History sent as the end is answered goes once the end's
      // answer came.
      whileAnswered(async () => {
        if (renamed) await client.open(history)
        else {
          whileAnswered(async () => {
            await client.open(history)
            await client.landAll()
            raise()
          })
        }
      })
      const { startsOn, endsOn } = planned
      client.changeSprint("default", planned.id, { name: "Sprint 3", startsOn, endsOn })
      client.changeSprint("default", active.id, write)
      client.place("default", {
        key: "acme/api#1",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#3" },
      })

      expect(await client.step()).toMatchObject(fulfilled)
      if (renamed) {
        await client.landAll()
        raise()
      }
      const ended = await client.step()
      const placed = await client.step()
      const raised = await client.step()

      const backlog = backlogOf(await client.fetchPlan("default"))
      expect(raised).toMatchObject(fulfilled)
      if (renamed) {
        expect(ended).toMatchObject(NOT_SENT)
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "neighbour_moved" },
        })
        expect(made).toEqual(["api#3", "api#1", "api#4"])
      } else {
        expect(ended).toMatchObject(fulfilled)
        expect(placed).toMatchObject(fulfilled)
        expect(made).toEqual(["api#3", "api#4", "api#1"])
      }
      expect(backlog).toEqual(made)
    },
  )

  /**
   * The member ends the default board's active sprint (`lostBefore`), which holds api#3 one list
   * change on, and places api#3 at the top of the planned sprint, from that sprint. Another member
   * renamed the sprint and then closed it into the backlog, or closed it before the member's
   * deletion came, so it is closed at a version no write of the member's leaves
   * (`BoardFacts.followsFrom`). The server refuses the end, so the placement names the sprint
   * api#3 left, and the server refuses it too (409 `plan_changed`). History and a plan read the
   * page opens while the end's answer is on its way wait, and land once it came, before the
   * placement's turn: the page shows the placement nowhere, as it names no list api#3 is in.
   */
  const ENDED_BEFORE = {
    "renamed and then closed it before the member's close came": {
      write: { rollover: null },
      renamed: true,
    },
    "closed it before the member's deletion came": { write: "SprintDelete", renamed: false },
  } as const

  it.each(Object.keys(ENDED_BEFORE) as ReadonlyArray<keyof typeof ENDED_BEFORE>)(
    "shows nowhere a placement made after the member's sprint end on its way, which the server refused, once reads sent after it was sent show another member %s",
    async (row) => {
      const { write, renamed } = ENDED_BEFORE[row]
      const { client, ok, active, planned, whileAnswered } = await lostBefore()
      const shown = (plan: ShownPlan | undefined) => ({
        planned: sprintItems(plan, planned.id),
        backlog: backlogOf(plan),
      })
      let waited: ReturnType<OrgClient["reading"]> | undefined
      whileAnswered(async () => {
        await client.open({ kind: "history", board: "default" })
        await client.open({ kind: "plan", board: "default" })
        await client.landAll()
        waited = client.reading()
      })
      client.changeSprint("default", active.id, write)
      client.place("default", { key: "acme/api#3", toSprint: planned.id, target: TOP_END })
      expect(shown(client.views().plans.get("default"))).toEqual({
        planned: ["api#3"],
        backlog: ["api#1", "api#4"],
      })
      const sprint = { org: "acme", sprint: active.id, version: active.version + 1 }
      if (renamed) {
        const { name, startsOn, endsOn } = active
        await ok("/api/sprints/update", { ...sprint, name: `${name} again`, startsOn, endsOn })
      }
      await ok("/api/sprints/close", {
        ...sprint,
        version: sprint.version + (renamed ? 1 : 0),
        rollover: null,
      })

      const ended = await client.step()
      // The reads made while the end's answer was on its way waited, and land once it came.
      expect(waited).toEqual([])
      await client.landAll()
      const made = shown(client.views().plans.get("default"))
      const placed = await client.step()

      expect(ended).toMatchObject({ status: "rejected", reason: { status: 409 } })
      expect(placed).toMatchObject({
        status: "rejected",
        reason: { status: 409, code: "plan_changed" },
      })
      expect(lastFrom(client)).toEqual([{ sprint: active.id, listChanges: 1 }])
      expect(made).toEqual({ planned: [], backlog: ["api#1", "api#4", "api#3"] })
      expect(shown(await client.fetchPlan("default"))).toEqual(made)
    },
  )

  /**
   * The member closes the default board's active sprint (`lostBefore`), which holds api#3 one list
   * change on, into the backlog, and places api#3 at the top of the planned sprint. Another member
   * renamed the active sprint before the close came, so the server refuses the close; once its
   * answer came, a read (`read`) shows the sprint open at the version the rename gave it, which no
   * close leaves (`BoardFacts.followsFrom`): Other's plan, which names it by its version and state
   * alone (`Plan.otherSprints`), the default board's read, or its History. The other member then
   * closes the sprint into the backlog, and a plan read sent since shows api#3 there two list
   * changes on, as the member's close would. The page takes the member's close as refused, so
   * the placement names the sprint api#3 was in, which the server refuses too (409
   * `plan_changed`), and shows it nowhere. Or nobody renamed the sprint, so the member's close came
   * first, and History, or Other's plan, sent since shows the sprint closed at the version the close
   * gave it, or names it no more: the page shows the placement, which the server takes.
   */
  const OPEN_PAST = {
    "Other's plan names the sprint open at the rename's version among its other sprints": {
      renamed: true,
      read: { kind: "plan", board: "other" },
    },
    "the board's read names the sprint active at the rename's version": {
      renamed: true,
      read: { kind: "board", board: "default" },
    },
    "History names the sprint open at the rename's version": {
      renamed: true,
      read: { kind: "history", board: "default" },
    },
    "History shows the sprint closed at the version the member's close gave it": {
      renamed: false,
      read: { kind: "history", board: "default" },
    },
    "Other's plan, sent after the member's close came, names the sprint no more": {
      renamed: false,
      read: { kind: "plan", board: "other" },
    },
  } as const

  it.each(Object.keys(OPEN_PAST) as ReadonlyArray<keyof typeof OPEN_PAST>)(
    "shows a placement made after the member's close on its way where the server puts it when %s",
    async (row) => {
      const { renamed, read } = OPEN_PAST[row]
      const { client, ok, other, active, planned, whileAnswered } = await lostBefore()
      const shown = (plan: ShownPlan | undefined) => ({
        planned: sprintItems(plan, planned.id),
        backlog: backlogOf(plan),
      })
      const sprint = { org: "acme", sprint: active.id, version: active.version + 1 }
      const { name, startsOn, endsOn } = active
      let made: ReturnType<typeof shown> | undefined
      const readAndClose = async () => {
        await client.open({ ...read, board: read.board === "other" ? other : read.board })
        await client.landAll()
        if (renamed) {
          await ok("/api/sprints/close", { ...sprint, version: sprint.version + 1, rollover: null })
        }
        await client.open({ kind: "plan", board: "default" })
        await client.landAll()
        made = shown(client.views().plans.get("default"))
      }
      // No read lands while the close's answer is on its way: once another member renamed the
      // sprint, the page reads once the close's answer came, before the placement's turn.
      if (!renamed) whileAnswered(readAndClose)
      client.changeSprint("default", active.id, { rollover: null })
      client.place("default", { key: "acme/api#3", toSprint: planned.id, target: TOP_END })
      expect(shown(client.views().plans.get("default"))).toEqual({
        planned: ["api#3"],
        backlog: ["api#1", "api#4"],
      })
      if (renamed) {
        await ok("/api/sprints/update", { ...sprint, name: `${name} again`, startsOn, endsOn })
      }

      const closed = await client.step()
      if (renamed) await readAndClose()
      const placed = await client.step()

      if (renamed) {
        expect(closed).toMatchObject({ status: "rejected", reason: { status: 409 } })
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "plan_changed" },
        })
        expect(lastFrom(client)).toEqual([{ sprint: active.id, listChanges: 1 }])
        expect(made).toEqual({ planned: [], backlog: ["api#1", "api#4", "api#3"] })
      } else {
        expect(closed).toMatchObject(fulfilled)
        expect(placed).toMatchObject(fulfilled)
        expect(lastFrom(client)).toEqual([{ sprint: null, listChanges: 2 }])
        expect(made).toEqual({ planned: ["api#3"], backlog: ["api#1", "api#4"] })
      }
      expect(shown(await client.fetchPlan("default"))).toEqual(made)
    },
  )

  /**
   * The default board's planned sprint (`lostBefore`) holds api#4. The member renames Other's only
   * sprint, closes the active sprint, which holds api#3, into the planned one, and drops api#1 there
   * between api#4 and api#3, where only that close put api#3. Another member starts the rollover
   * once the close came, and a plan read or History the page opens meanwhile waits until the close's
   * answer came: the close may have come while it was planned, so the page shows the close
   * and the drop beside api#3 where the server puts them (`rolloverMayBePlanned`). Or another
   * member deleted the rollover before the close was sent, which a History read shows: sent before
   * the close, it lands before the close's turn, so the page sends no close
   * (`SprintRolloverLeft`); sent after, it lands once the close's answer came, beside the closed
   * sprint still active, and the server refuses the close. The page shows neither.
   */
  const ROLLOVER_LEFT = {
    "another member started the rollover after the close came, which a plan read sent since shows":
      { left: "started", read: "plan", sent: "after" },
    "another member started the rollover after the close came, which History sent since shows": {
      left: "started",
      read: "history",
      sent: "after",
    },
    "another member deleted the rollover before the close was sent, which History sent before shows":
      { left: "deleted", read: "history", sent: "before" },
    "another member deleted the rollover before the close was sent, which History sent since shows":
      { left: "deleted", read: "history", sent: "after" },
  } as const

  it.each(Object.keys(ROLLOVER_LEFT) as ReadonlyArray<keyof typeof ROLLOVER_LEFT>)(
    "shows the member's sent close into a planned sprint, and a drop beside an issue it rolled over, where the server puts them when %s",
    async (row) => {
      const { left, read, sent } = ROLLOVER_LEFT[row]
      const { client, ok, other, only, active, planned, whileAnswered } = await lostBefore()
      await ok("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number: 4,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: planned.id,
        place: BOTTOM_END,
      })
      await client.readPlan("default")
      const shown = (plan: ShownPlan | undefined) => ({
        rollover: sprintItems(plan, planned.id),
        backlog: backlogOf(plan),
      })
      const rollover = { org: "acme", sprint: planned.id, version: planned.version }
      const view = { kind: read, board: "default" } as const
      let made: ReturnType<typeof shown> | undefined
      const look = async () => {
        await client.landAll()
        made = shown(client.views().plans.get("default"))
      }
      // The rename's answer comes before the close is sent, and the close's before the drop is. No
      // read lands while a request is on its way, and a request stops the reads on theirs: History
      // sent once the rename's answer came lands before the close's turn, and History sent once the
      // close's answer came before the drop's.
      whileAnswered(async () => {
        if (left === "deleted") await ok("/api/sprints/delete", rollover)
        if (sent === "before") await client.open(view)
        whileAnswered(async () => {
          if (left === "started") await ok("/api/sprints/start", rollover)
          if (sent === "after") await client.open(view)
          if (left === "started") await look()
        })
      })
      const { startsOn, endsOn } = only
      client.changeSprint(other, only.id, { name: "Only", startsOn, endsOn })
      client.changeSprint("default", active.id, { rollover: planned.id })
      client.place("default", {
        key: "acme/api#1",
        toSprint: planned.id,
        target: { _tag: "Between", afterKey: "acme/api#4", beforeKey: "acme/api#3" },
      })
      expect(shown(client.views().plans.get("default"))).toEqual({
        rollover: ["api#4", "api#1", "api#3"],
        backlog: [],
      })

      expect(await client.step()).toMatchObject(fulfilled)
      if (sent === "before") await look()
      const closed = await client.step()
      if (left === "deleted" && sent === "after") await look()
      const placed = await client.step()

      if (left === "started") {
        expect(closed).toMatchObject(fulfilled)
        expect(placed).toMatchObject(fulfilled)
        expect(made).toEqual({ rollover: ["api#4", "api#1", "api#3"], backlog: [] })
      } else {
        // History sent before the close lands before its turn, so the page sends no close, which
        // the server would refuse.
        expect(closed).toMatchObject(
          sent === "before"
            ? { status: "rejected", reason: expect.any(SprintRolloverLeft) }
            : { status: "rejected", reason: { status: 409, code: "plan_changed" } },
        )
        expect(placed).toMatchObject({
          status: "rejected",
          reason: { status: 409, code: "sprint_not_found" },
        })
        expect(made).toEqual({ rollover: [], backlog: ["api#1", "api#4"] })
      }
      expect(shown(await client.fetchPlan("default"))).toEqual(made)
    },
  )

  /**
   * The member closes the default board's active sprint, which holds api#3 one list change on
   * (`lostBefore`), into its planned sprint, and places api#3 at the top of Other's sprint.
   * Another member deleted the rollover before the close came, so the server refuses the close
   * (409 `plan_changed`); a History read the page opens while its answer is on its way waits, and
   * once it came shows the closing sprint active beside the rollover deleted, so the rollover ended
   * first (`BoardFacts.endedBefore`), and another member then closes the sprint into the backlog,
   * which a plan read shows with api#3 there two list changes on. The placement names no list the
   * close would have put api#3 in, and the page shows it, which the server refuses too, nowhere. Or
   * the other member deleted the rollover only after the close came, which History and a plan read
   * show once the close's answer came, before the member makes the placement: it names where the
   * deletion then sent api#3, and the server takes both.
   */
  const ROLLOVER_GONE = {
    "another member deleted the rollover before the close came, and then closed the sprint": {
      deleted: "before",
    },
    "another member deleted the rollover after the close came": { deleted: "after" },
  } as const

  it.each(Object.keys(ROLLOVER_GONE) as ReadonlyArray<keyof typeof ROLLOVER_GONE>)(
    "shows a placement made after the member's sent close where the server puts it when %s",
    async (row) => {
      const { deleted } = ROLLOVER_GONE[row]
      const { client, ok, other, only, active, planned, whileAnswered } = await lostBefore()
      const shown = (plans: {
        readonly other: ShownPlan | undefined
        readonly own: ShownPlan | undefined
      }) => ({
        only: sprintItems(plans.other, only.id),
        backlog: backlogOf(plans.own),
      })
      const shownNow = () =>
        shown({
          other: client.views().plans.get(other),
          own: client.views().plans.get("default"),
        })
      const place = () =>
        client.place(other, { key: "acme/api#3", toSprint: only.id, target: TOP_END })
      const rollover = { org: "acme", sprint: planned.id, version: planned.version }
      let waited: ReturnType<OrgClient["reading"]> | undefined
      whileAnswered(async () => {
        if (deleted === "after") await ok("/api/sprints/delete", rollover)
        await client.open({ kind: "history", board: "default" })
        waited = client.reading()
      })
      client.changeSprint("default", active.id, { rollover: planned.id })
      if (deleted === "before") {
        place()
        expect(shownNow()).toEqual({ only: ["api#3", "api#2"], backlog: ["api#1", "api#4"] })
        await ok("/api/sprints/delete", rollover)
      }

      const closed = await client.step()
      // History, made while the close's answer was on its way, waited, and lands once it came.
      expect(waited).toEqual([])
      await client.landAll()
      if (deleted === "before") {
        await ok("/api/sprints/close", {
          org: "acme",
          sprint: active.id,
          version: active.version + 1,
          rollover: null,
        })
      }
      await client.open({ kind: "plan", board: "default" })
      await client.landAll()
      if (deleted === "after") place()
      const made = shownNow()
      const placed = await client.step()

      if (deleted === "after") {
        expect(closed).toMatchObject(fulfilled)
        expect(placed).toMatchObject(fulfilled)
        expect(lastFrom(client)).toContainEqual({ sprint: null, listChanges: 3 })
        expect(made).toEqual({ only: ["api#3", "api#2"], backlog: ["api#1", "api#4"] })
      } else {
        for (const refused of [closed, placed]) {
          expect(refused).toMatchObject({
            status: "rejected",
            reason: { status: 409, code: "plan_changed" },
          })
        }
        expect(lastFrom(client)).toEqual([{ sprint: active.id, listChanges: 1 }])
        expect(made).toEqual({ only: ["api#2"], backlog: ["api#1", "api#4", "api#3"] })
      }
      expect(
        shown({ other: await client.fetchPlan(other), own: await client.fetchPlan("default") }),
      ).toEqual(made)
    },
  )

  /**
   * The member closes the default board's active sprint (`lostBefore`), which holds api#3 one list
   * change on, into its planned sprint. While the close's answer is on its way, another member
   * ends the rollover, and a History read the page opens meanwhile waits; once the answer came, it
   * alone shows the rollover ended, beside the closed sprint, before the member places api#1 at the
   * bottom of the backlog. The close may have come while the
   * rollover was planned (`Projecting.selfEnded`), so the page sends api#3 into the rollover and on
   * where the rollover's end, as the page knows it (`BoardFacts.endOf`), sent it: a deletion to
   * the backlog, two list changes on, beside api#1 as the server puts them; and nowhere when it
   * cannot tell where a close of the rollover sent it, while the drop still lands where the server
   * puts it among the issues it shows. Or another member deleted the rollover before the close
   * came, so the server refuses it, and the page leaves api#3 in the closing sprint.
   */
  const ROLLOVER_ENDED = {
    "another member deleted the rollover after the close came, and the member drops api#1": {
      ended: "deleted",
      drop: 1,
      ahead: { active: [], backlog: ["api#1", "api#4", "api#3"], next: [] },
      made: { active: [], backlog: ["api#4", "api#3", "api#1"], next: [] },
    },
    "another member deleted the rollover after the close came, and the member drops api#3": {
      ended: "deleted",
      drop: 3,
      ahead: { active: [], backlog: ["api#1", "api#4", "api#3"], next: [] },
      made: { active: [], backlog: ["api#1", "api#4", "api#3"], next: [] },
    },
    "another member started the rollover after the close came and closed it into the backlog": {
      ended: "closed",
      drop: 1,
      ahead: { active: [], backlog: ["api#1", "api#4"], next: [] },
      made: { active: [], backlog: ["api#4", "api#1"], next: [] },
      saved: { active: [], backlog: ["api#4", "api#3", "api#1"], next: [] },
    },
    "another member started the rollover after the close came and closed it into a planned sprint":
      {
        ended: "closedInto",
        drop: 1,
        ahead: { active: [], backlog: ["api#1", "api#4"], next: [] },
        made: { active: [], backlog: ["api#4", "api#1"], next: [] },
        saved: { active: [], backlog: ["api#4", "api#1"], next: ["api#3"] },
      },
    "another member deleted the rollover before the close came": {
      ended: "before",
      drop: 1,
      ahead: { active: ["api#3"], backlog: ["api#1", "api#4"], next: [] },
      made: { active: ["api#3"], backlog: ["api#4", "api#1"], next: [] },
    },
  } as const satisfies Record<
    string,
    {
      readonly ended: "deleted" | "closed" | "closedInto" | "before"
      readonly drop: 1 | 3
      readonly ahead: unknown
      readonly made: unknown
      readonly saved?: unknown
    }
  >

  it.each(Object.keys(ROLLOVER_ENDED) as ReadonlyArray<keyof typeof ROLLOVER_ENDED>)(
    "shows a drop beside the issues of the member's sent close where the server puts them when %s",
    async (row) => {
      const { ended, drop, ahead, made: expected, ...rest } = ROLLOVER_ENDED[row]
      const { client, ok, active, planned, whileAnswered } = await lostBefore()
      const rollover = { org: "acme", sprint: planned.id, version: planned.version }
      let next: Sprint | undefined
      const shown = (plan: ShownPlan | undefined) => ({
        active: sprintItems(plan, active.id),
        backlog: backlogOf(plan),
        next: next === undefined ? [] : sprintItems(plan, next.id),
      })
      const endRollover = async () => {
        if (ended === "deleted" || ended === "before") return ok("/api/sprints/delete", rollover)
        if (ended === "closedInto") {
          next = await addSprint(ok, {
            name: "Sprint 3",
            startsOn: "2026-12-07",
            endsOn: "2026-12-18",
          })
        }
        await ok("/api/sprints/start", rollover)
        return ok("/api/sprints/close", {
          ...rollover,
          version: rollover.version + 1,
          rollover: next?.id ?? null,
        })
      }
      let waited: ReturnType<OrgClient["reading"]> | undefined
      whileAnswered(async () => {
        if (ended !== "before") await endRollover()
        await client.open({ kind: "history", board: "default" })
        waited = client.reading()
      })
      if (ended === "before") await endRollover()
      client.changeSprint("default", active.id, { rollover: planned.id })

      const closed = await client.step()
      // History, made while the close's answer was on its way, waited, and lands once it came.
      expect(waited).toEqual([])
      await client.landAll()
      const seen = shown(client.views().plans.get("default"))
      client.place("default", { key: `acme/api#${drop}`, toSprint: null, target: BOTTOM_END })
      const made = shown(client.views().plans.get("default"))
      const placed = await client.step()

      expect(closed).toMatchObject(
        ended === "before"
          ? { status: "rejected", reason: { status: 409, code: "plan_changed" } }
          : fulfilled,
      )
      expect(placed).toMatchObject(fulfilled)
      // The drop names where the server has its issue: api#3 rolled over and then returned to the
      // backlog by the rollover's deletion, three list changes on.
      expect(lastFrom(client)).toEqual([{ sprint: null, listChanges: drop === 3 ? 3 : 0 }])
      expect(seen).toEqual(ahead)
      expect(made).toEqual(expected)
      expect(shown(await client.fetchPlan("default"))).toEqual(
        "saved" in rest ? rest.saved : expected,
      )
    },
  )

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint and a second
   * planned one the page reads too (`sprintOnOther`). The member deletes the second, and then moves
   * the days of the first, whose answer, the first source since that names it, has it planned, so
   * the second had ended before the first did. Someone deletes the active sprint, which returns
   * api#1 to the backlog two list changes on, the first planned sprint, and Other; with `movedOn`,
   * another member then moves api#1 on twice (`moveOnTwice`), four list changes on. Either planned
   * sprint may have taken api#1 over from the active one, but none of them from the other: the
   * second ended by its deletion, and before the first did, so the page names the backlog at two
   * and three list changes, and the server refuses a placement made on the picture before the other
   * member's moves.
   */
  const MOVED_DAYS = {
    "deleted it": { movedOn: false },
    "deleted it, and another member moved api#1 on twice": { movedOn: true },
  } as const

  it.each(Object.keys(MOVED_DAYS) as ReadonlyArray<keyof typeof MOVED_DAYS>)(
    "places an issue of Other's active sprint, once the member deleted the second planned sprint and moved the first's days, and Other is gone after someone %s, from the backlog at the counts one rollover leaves",
    async (ended) => {
      const { movedOn } = MOVED_DAYS[ended]
      const { client, ok, other, planned, deleteSprint, deleteOther } = await sprintOnOther()
      const second = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      await client.readPlan(other)
      client.changeSprint(other, second.id, "SprintDelete")
      expect(await client.step()).toMatchObject(fulfilled)
      const days = { name: planned.name, startsOn: "2026-11-30", endsOn: "2026-12-11" }
      client.changeSprint(other, planned.id, days)
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { id: planned.id, state: "planned" },
      })
      await deleteSprint()
      await ok("/api/sprints/delete", {
        org: "acme",
        sprint: planned.id,
        version: planned.version + 1,
      })
      await deleteOther()
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual([2, 3].map((listChanges) => ({ sprint: null, listChanges })))
      expect(await firstAsSaved(client)).toMatchObject({
        sprint: null,
        listChanges: movedOn ? 4 : 2,
      })
    },
  )

  it("places an issue of Other's active sprint, which someone closed into the planned sprint and that into a second, once someone deleted the second and Other, from the backlog at the count both rollovers left", async () => {
    const { client, ok, other, sprint, planned, deleteOther } = await sprintOnOther()
    const second = await addSprint(
      ok,
      { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
      other,
    )
    await client.readPlan(other)
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: sprint.id,
      version: sprint.version + 1,
      rollover: planned.id,
    })
    const started = { org: "acme", sprint: planned.id, version: planned.version }
    await ok("/api/sprints/start", started)
    await ok("/api/sprints/close", {
      ...started,
      version: planned.version + 1,
      rollover: second.id,
    })
    await ok("/api/sprints/delete", { org: "acme", sprint: second.id, version: second.version })
    await deleteOther()
    await learnOtherGone(client, other)
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const placed = await client.step()

    expect(lastFrom(client)).toEqual(
      [2, 3, 4].map((listChanges) => ({ sprint: null, listChanges })),
    )
    expect(placed).toMatchObject(fulfilled)
    expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: 4 })
  })

  it("places an issue of Other's active sprint, which the member closed into the planned sprint with an answer a gateway lost, once someone deleted that sprint and Other, from the backlog at the count the rollover left", async () => {
    const { client, ok, other, sprint, planned, deleteOther } = await sprintOnOther()
    client.changeSprint(other, sprint.id, { rollover: planned.id })
    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    await ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version })
    await deleteOther()
    await learnOtherGone(client, other)
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const placed = await client.step()

    expect(lastFrom(client)).toContainEqual({ sprint: null, listChanges: 3 })
    expect(placed).toMatchObject(fulfilled)
    expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: 3 })
  })

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint and a second
   * planned one the page reads too (`sprintOnOther`). Someone deletes the active sprint, which
   * returns api#1 to the backlog two list changes on, and the page reads History of Other, which
   * leaves it out and lists both planned sprints open: History read Other's sprints while Other
   * stood, since the server deletes no board with an open sprint and adds none to a gone one, so
   * the sprint's own deletion ended it. Someone then deletes both planned sprints and Other; with
   * `movedOn`, another member then moves api#1 on twice (`moveOnTwice`), four list changes on. The
   * page knows Other is gone, but still names the backlog at two list changes alone, and the server
   * refuses a placement made on the picture before the other member's moves.
   */
  const LEFT_OUT_WHILE_OPEN = {
    "deleted it": { movedOn: false },
    "deleted it, and another member moved api#1 on twice": { movedOn: true },
  } as const

  it.each(Object.keys(LEFT_OUT_WHILE_OPEN) as ReadonlyArray<keyof typeof LEFT_OUT_WHILE_OPEN>)(
    "places an issue of a sprint History left out while it listed two planned sprints of Other open, once Other is gone after someone %s, from the backlog one list change on",
    async (ended) => {
      const { movedOn } = LEFT_OUT_WHILE_OPEN[ended]
      const { client, ok, other, planned, deleteSprint, deletePlanned, deleteOther } =
        await sprintOnOther()
      const second = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      await client.readPlan(other)
      await deleteSprint()
      expect(await client.readHistory(other)).toMatchObject({
        sprints: [{ id: planned.id }, { id: second.id }],
        closed: [],
      })
      await deletePlanned()
      await ok("/api/sprints/delete", { org: "acme", sprint: second.id, version: second.version })
      await deleteOther()
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual([{ sprint: null, listChanges: 2 }])
      expect(await firstAsSaved(client)).toMatchObject({
        sprint: null,
        listChanges: movedOn ? 4 : 2,
      })
    },
  )

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint, which holds
   * nothing (`sprintOnOther`), and a second planned sprint holding api#2, which the page reads. The
   * member deletes the second. The server names every issue the deletion's one statement returned
   * of a repository whose issues it read (`sprint-delete-1.sql`, `issueReadableRepos`): its answer
   * names api#2, so it names every issue of api it returned, and the second held no other, not even
   * one that joined it while the deletion read Forgejo. Then someone ends the active sprint as
   * `ended` says, and deletes Other:
   * - a deletion, which returns api#1 to the backlog two list changes on, and of the planned
   *   sprint; with `movedOn`, another member then moves api#1 on twice (`moveOnTwice`), four list
   *   changes on. Only the planned sprint may have taken api#1 over, never the second, so the page
   *   names the backlog at two and three list changes, and the server refuses a placement made on
   *   the picture before the other member's moves;
   * - a close into the planned sprint, whose close into a third planned sprint the page reads too,
   *   and the third's deletion, four list changes on, which the page names, as two rollovers leave
   *   it;
   * - a close into the second while the member's deletion of it was between its read of the
   *   sprint's issues and its write: the deletion returned api#1 too, three list changes on, and its
   *   answer names it, as it read api#2, of the same repository.
   */
  const DELETION_NAMED = {
    "deleted it": { how: "deleted", movedOn: false, from: [2, 3], at: 2 },
    "deleted it, and another member moved api#1 on twice": {
      how: "deleted",
      movedOn: true,
      from: [2, 3],
      at: 4,
    },
    "closed it into the planned sprint, and that into a third, which it deleted": {
      how: "rolled twice",
      movedOn: false,
      from: [2, 3, 4],
      at: 4,
    },
    "closed it into the second while the member's deletion of that read its issues": {
      how: "during",
      movedOn: false,
      from: [3],
      at: 3,
    },
  } as const

  it.each(Object.keys(DELETION_NAMED) as ReadonlyArray<keyof typeof DELETION_NAMED>)(
    "places an issue of Other's active sprint, once the member deleted a planned sprint whose answer named another issue of its repository alone, and Other is gone after someone %s, from the backlog at the counts no rollover into that sprint leaves",
    async (ended) => {
      const { how, movedOn, from, at } = DELETION_NAMED[ended]
      const { client, ok, d1, other, sprint, planned, deleteSprint, deletePlanned, deleteOther } =
        await sprintOnOther()
      const second = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      await ok("/api/plan/place", {
        org: "acme",
        board: other,
        repo: "api",
        number: 2,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: second.id,
        place: BOTTOM_END,
      })
      const third =
        how === "rolled twice"
          ? await addSprint(
              ok,
              { name: "Sprint 4", startsOn: "2026-12-21", endsOn: "2027-01-01" },
              other,
            )
          : undefined
      await client.readPlan(other)
      const active = { org: "acme", sprint: sprint.id, version: sprint.version + 1 }
      client.changeSprint(other, second.id, "SprintDelete")
      if (how === "during") {
        d1.race(
          "before",
          async () => {
            await ok("/api/sprints/close", { ...active, rollover: second.id })
          },
          "sprint-delete-1",
        )
      }
      const deletion = await client.step()
      expect(deletion).toMatchObject(fulfilled)
      expect(d1.raced()).toBe(how === "during")
      const returned =
        (deletion as { value?: { returned?: ReadonlyArray<{ key: string }> } }).value?.returned ??
        []
      expect(returned.map((each) => each.key).sort()).toEqual(
        how === "during" ? ["acme/api#1", "acme/api#2"] : ["acme/api#2"],
      )
      if (how === "deleted") await deleteSprint()
      if (how === "rolled twice" && third !== undefined) {
        await ok("/api/sprints/close", { ...active, rollover: planned.id })
        const started = { org: "acme", sprint: planned.id, version: planned.version }
        await ok("/api/sprints/start", started)
        await ok("/api/sprints/close", {
          ...started,
          version: planned.version + 1,
          rollover: third.id,
        })
        await ok("/api/sprints/delete", { org: "acme", sprint: third.id, version: third.version })
      } else await deletePlanned()
      await deleteOther()
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * Other's planned sprint holds api#1 one list change on, which the page reads at its first
   * version, on Other's plan and among the default board's plan's other sprints
   * (`Plan.otherSprints`). The member deletes the sprint. Then another member moves its days, to
   * its second version, or `changed` nothing, and the page reads the default board's plan again,
   * which names the sprint planned at the version the server has. The server refuses a write at any
   * older version, so once a source answers a later one the page shows the deletion change nothing,
   * does not send it, and reads Other's plan again for the sprint as the server has it
   * (`versionPassed`); at the version the plan named, it shows the deletion and sends it.
   */
  const NAMED_AT_VERSION = {
    "moved its days": { moved: true },
    "changed nothing": { moved: false },
  } as const

  it.each(Object.keys(NAMED_AT_VERSION) as ReadonlyArray<keyof typeof NAMED_AT_VERSION>)(
    "shows and sends the member's deletion of Other's planned sprint, which holds api#1, only at a version the server has, once another board's plan names the sprint after someone %s",
    async (changed) => {
      const { moved } = NAMED_AT_VERSION[changed]
      const { client, ok, seed, boardOver } = await session([
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
      ])
      const other = await boardOver("Other", ["api"])
      const sprint = await addSprint(ok, FIELDS, other)
      for (const [number, board, toSprint] of [
        [1, other, sprint.id],
        [2, "default", null],
      ] as const) {
        await ok("/api/plan/place", {
          org: "acme",
          board,
          repo: "api",
          number,
          repoId: API,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      await seed(API, 1, "a1")
      await seed(API, 2, "a2")
      await client.readPlan(other)
      expect((await client.readPlan("default")).otherSprints).toMatchObject([
        { id: sprint.id, board: other, state: "planned", version: sprint.version },
      ])
      client.changeSprint(other, sprint.id, "SprintDelete")
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
      if (moved) {
        await ok("/api/sprints/update", {
          org: "acme",
          sprint: sprint.id,
          version: sprint.version,
          name: sprint.name,
          startsOn: "2026-11-16",
          endsOn: "2026-11-27",
        })
      }
      expect((await client.readPlan("default")).otherSprints).toMatchObject([
        {
          id: sprint.id,
          board: other,
          state: "planned",
          version: sprint.version + (moved ? 1 : 0),
        },
      ])

      expect(backlogOf(client.views().plans.get("default"))).toEqual(
        moved ? ["api#2"] : ["api#1", "api#2"],
      )
      expect(client.queryClient.getQueryState(planQueryKey("acme", other))?.isInvalidated).toBe(
        moved,
      )
      expect(await client.step()).toMatchObject(
        moved ? { status: "rejected", reason: expect.any(SprintVersionPassed) } : fulfilled,
      )
      expect(client.sent.map(({ path }) => path)).toEqual(moved ? [] : ["/api/sprints/delete"])
      expect(await firstAsSaved(client)).toMatchObject(
        moved ? { sprint: sprint.id, listChanges: 1 } : { sprint: null, listChanges: 2 },
      )
    },
  )

  /** A sprint of the default board, which the tests below name by these names. */
  type Named = "T" | "U" | "V"

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint and a second
   * planned one the page reads too (`sprintOnOther`), and the default board has three planned
   * sprints, T, U, and V, which the page reads. Someone deletes the active sprint, which returns
   * api#1 to the backlog two list changes on, both planned sprints, and Other, so the page names
   * the backlog at two to four list changes, as a chain of rollovers through both planned sprints
   * would leave it. The member then makes `first`, a write of api#1 the server answers with its
   * plan, and places api#1 into U while it waits:
   * - a placement into T, which the server saves three list changes on; with `lost`, a placement
   *   into V after it, whose answer a gateway loses, four list changes on;
   * - an estimate, or a move to Review on the default board, which the server saves in the backlog
   *   two list changes on, as neither changes lists.
   * With `movedOn`, another member then moves api#1 on: back to the backlog from T, or into a
   * sprint and back (`moveOnTwice`), four list changes on either way. The saved answer says where
   * api#1 was at that write's turn, after the read and every end of a sprint the page knew of then,
   * so the placement into U names that alone, or with V, where the lost placement may have put it,
   * and the server refuses it once another member moved api#1 since.
   */
  const SAVED_BEFORE = {
    "its placement into T": {
      first: "placement",
      lost: false,
      movedOn: false,
      from: [["T", 3]],
      at: ["U", 4],
    },
    "its placement into T, from which another member then returned it to the backlog": {
      first: "placement",
      lost: false,
      movedOn: true,
      from: [["T", 3]],
      at: [null, 4],
    },
    "its placement into T, and then one into V whose answer a gateway lost": {
      first: "placement",
      lost: true,
      movedOn: false,
      from: [
        ["T", 3],
        ["V", 4],
      ],
      at: ["U", 5],
    },
    "its estimate": {
      first: "estimate",
      lost: false,
      movedOn: false,
      from: [[null, 2]],
      at: ["U", 3],
    },
    "its estimate, after which another member moved it on twice": {
      first: "estimate",
      lost: false,
      movedOn: true,
      from: [[null, 2]],
      at: [null, 4],
    },
    "its move, after which another member moved it on twice": {
      first: "move",
      lost: false,
      movedOn: true,
      from: [[null, 2]],
      at: [null, 4],
    },
  } as const satisfies Record<
    string,
    {
      readonly first: "placement" | "estimate" | "move"
      readonly lost: boolean
      readonly movedOn: boolean
      readonly from: ReadonlyArray<readonly [Named | null, number]>
      readonly at: readonly [Named | null, number]
    }
  >

  it.each(Object.keys(SAVED_BEFORE) as ReadonlyArray<keyof typeof SAVED_BEFORE>)(
    "places an issue a gone board's rollovers leave in the backlog at a count the page cannot tell, once the server saved %s made before, from where that answer has it",
    async (made) => {
      const { first, lost, movedOn, from, at } = SAVED_BEFORE[made]
      const { client, ok, other, deleteSprint, deletePlanned, deleteOther } = await sprintOnOther()
      const second = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      await client.readPlan(other)
      const sprints: Record<Named, Sprint> = {
        T: await addSprint(ok, { name: "T", startsOn: "2026-12-07", endsOn: "2026-12-18" }),
        U: await addSprint(ok, { name: "U", startsOn: "2026-12-21", endsOn: "2027-01-01" }),
        V: await addSprint(ok, { name: "V", startsOn: "2027-01-04", endsOn: "2027-01-15" }),
      }
      const listOf = (name: Named | null) => (name === null ? null : sprints[name].id)
      await client.readPlan("default")
      await deleteSprint()
      await deletePlanned()
      await ok("/api/sprints/delete", { org: "acme", sprint: second.id, version: second.version })
      await deleteOther()
      await learnOtherGone(client, other)
      expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#1", "api#2"])
      expect(
        client
          .views()
          .plans.get("default")
          ?.items.find((item) => item.key === "acme/api#1")?.plan,
      ).toMatchObject({ sprint: null, listChanges: 2, listChangesUpTo: 4 })

      const onT = { key: "acme/api#1", toSprint: listOf("T"), target: TOP_END }
      if (first === "placement") client.place("default", onT)
      else if (first === "estimate") client.estimate("default", "acme/api#1", 3)
      else client.move("default", toTop("acme/api#1", REVIEW))
      if (lost) client.place("default", { ...onT, toSprint: listOf("V") })
      client.place("default", { ...onT, toSprint: listOf("U") })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await firstAsSaved(client)).toMatchObject(
        first === "placement"
          ? { sprint: listOf("T"), listChanges: 3 }
          : { sprint: null, listChanges: 2 },
      )
      if (lost) {
        expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
      }
      if (movedOn && first === "placement") {
        await ok("/api/plan/place", {
          org: "acme",
          board: "default",
          repo: "api",
          number: 1,
          repoId: API,
          from: [{ sprint: listOf("T"), listChanges: 3 }],
          toSprint: null,
          place: BOTTOM_END,
        })
      } else if (movedOn) await moveOnTwice(ok, 2)
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual(
        from.map(([list, listChanges]) => ({ sprint: listOf(list), listChanges })),
      )
      expect(await firstAsSaved(client)).toMatchObject({
        sprint: listOf(at[0]),
        listChanges: at[1],
      })
    },
  )

  /**
   * History of Other and the default board's plan are read together, History first: it shows two
   * sprints of Other closed and a third active, which holds api#3. Before the plan's read, someone
   * adds a planned sprint to Other and places api#1 in it, one list change on; the plan names the
   * active sprint and the planned one among its other sprints (`Plan.otherSprints`), the only
   * source that names the planned one, and History's answer comes first, so the page learns that
   * the closed sprints ended only after the plan's read was sent. The closed sprints ended while
   * the active one was open, and it ended before the planned one could start, as a board has one
   * active sprint and only an active sprint closes: no close of the planned one rolled api#1 over
   * into them. Then someone ends the planned sprint as `ended` says, and Other:
   * - a deletion, which returns api#1 to the backlog two list changes on, of the active sprint, and
   *   of Other; with `movedOn`, another member then moves api#1 on twice (`moveOnTwice`), four list
   *   changes on. The page names the backlog at two list changes alone, and the server refuses a
   *   placement made on the picture before the other member's moves;
   * - a close of the active sprint into it, its start, its close into a third planned sprint, which
   *   the plan names too, as api#2 is in it, the third's deletion, three list changes on, and
   *   Other's: the page names the backlog at two and three list changes, as one rollover leaves it.
   */
  const ENDED_BEFORE_START = {
    "deleted it": { rolled: false, movedOn: false, from: [2], at: 2 },
    "deleted it, and another member moved api#1 on twice": {
      rolled: false,
      movedOn: true,
      from: [2],
      at: 4,
    },
    "closed the active sprint into it, and it into a third, which it deleted": {
      rolled: true,
      movedOn: false,
      from: [2, 3],
      at: 3,
    },
  } as const

  it.each(Object.keys(ENDED_BEFORE_START) as ReadonlyArray<keyof typeof ENDED_BEFORE_START>)(
    "places an issue of Other's planned sprint, which a plan read with History named beside the sprint History showed active after two closed ones, once Other is gone after someone %s, from the backlog at the counts no rollover into the closed sprints leaves",
    async (ended) => {
      const { rolled, movedOn, from, at } = ENDED_BEFORE_START[ended]
      const { client, ok, boardOver } = await session([
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
      ])
      const other = await boardOver("Other", ["api"])
      const placeOn = (number: number, toSprint: number, at = { sprint: null, listChanges: 0 }) =>
        ok("/api/plan/place", {
          org: "acme",
          board: other,
          repo: "api",
          number,
          repoId: API,
          from: [at],
          toSprint,
          place: BOTTOM_END,
        })
      await addClosedSprints(ok, other, 2)
      const active = await addSprint(ok, FIELDS, other)
      await placeOn(3, active.id)
      await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
      await client.readBoard("default")
      const history = { kind: "history", board: other } as const
      const plan = { kind: "plan", board: "default" } as const
      await client.open(history)
      const planned = await addSprint(
        ok,
        { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
        other,
      )
      await placeOn(1, planned.id)
      const third = rolled
        ? await addSprint(
            ok,
            { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
            other,
          )
        : undefined
      if (third !== undefined) await placeOn(2, third.id)
      await client.open(plan)
      await client.land(history)
      await client.land(plan)
      expect(client.queryClient.getQueryData(historyQueryKey("acme", other))).toMatchObject({
        sprints: [{ id: active.id, state: "active" }],
        closed: [{}, {}],
      })
      expect(
        client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.otherSprints,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: active.id, state: "active" }),
          expect.objectContaining({ id: planned.id, state: "planned" }),
          ...(third === undefined ? [] : [expect.objectContaining({ id: third.id })]),
        ]),
      )
      const version = (sprint: Sprint, more = 0) => ({
        org: "acme",
        sprint: sprint.id,
        version: sprint.version + more,
      })
      if (third === undefined) {
        await ok("/api/sprints/delete", version(planned))
        await ok("/api/sprints/delete", version(active, 1))
      } else {
        await ok("/api/sprints/close", { ...version(active, 1), rollover: planned.id })
        await ok("/api/sprints/start", version(planned))
        await ok("/api/sprints/close", { ...version(planned, 1), rollover: third.id })
        await ok("/api/sprints/delete", version(third))
      }
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint and a second
   * planned one, U (`sprintOnOther`). Another member deletes the active sprint, which returns api#1
   * to the backlog two list changes on, and starts the planned one. The page reads Other's plan
   * while the member cannot read api, so it learns that the planned sprint started and the active
   * one ended, but not where api#1 went. The member closes the started sprint into U, which the
   * server saves, and another member deletes U and Other. The page cannot tell how the active sprint
   * ended, so a close of it into the started sprint, whose close rolled it over into U, would have
   * left api#1 in the backlog four list changes on. What the started sprint held as the member's
   * close came (`held`):
   * - nothing: the answer rolls over none, keeps none, and names none, so it accounts for every
   *   issue the sprint held, and the sprint never held api#1, as an issue leaves a sprint only by
   *   its own placement or the sprint's end. The page names the backlog at two and three list
   *   changes, by U alone; with `movedOn`, another member then moves api#1 on twice
   *   (`moveOnTwice`), four list changes on, and the server refuses a placement made on the picture
   *   before;
   * - api#2, which the answer names: it rolled over one issue and named it, so the same;
   * - api#2 while the member could not read api: it rolled over one issue it does not name, which
   *   may have been api#1, so a chain through the started sprint stays, and the page names two to
   *   four list changes, of which the server has two.
   */
  const CLOSE_NAMED = {
    "held nothing": { held: "nothing", movedOn: false, from: [2, 3], at: 2 },
    "held nothing, after which another member moved api#1 on twice": {
      held: "nothing",
      movedOn: true,
      from: [2, 3],
      at: 4,
    },
    "held api#2, which its answer named": { held: "named", movedOn: false, from: [2, 3], at: 2 },
    "held api#2, while the member could not read api": {
      held: "unread",
      movedOn: false,
      from: [2, 3, 4],
      at: 2,
    },
  } as const

  it.each(Object.keys(CLOSE_NAMED) as ReadonlyArray<keyof typeof CLOSE_NAMED>)(
    "places an issue of Other's active sprint, once Other is gone after the member's saved close of the sprint started after it %s, from the backlog at the counts no rollover into a sprint the close accounted for without it leaves",
    async (closed) => {
      const { held, movedOn, from, at } = CLOSE_NAMED[closed]
      const { client, ok, forgejo, other, planned, deleteSprint } = await sprintOnOther()
      const next = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      if (held !== "nothing") {
        await ok("/api/plan/place", {
          org: "acme",
          board: other,
          repo: "api",
          number: 2,
          repoId: API,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint: planned.id,
          place: BOTTOM_END,
        })
      }
      await deleteSprint()
      await ok("/api/sprints/start", { org: "acme", sprint: planned.id, version: planned.version })
      const api = forgejo.repo("acme", "api")
      api.hiddenFrom = ["ada"]
      const read = await client.readPlan(other)
      expect(read.sprints.map(({ id, state }) => [id, state])).toEqual([
        [planned.id, "active"],
        [next.id, "planned"],
      ])
      expect(read.items.filter((item) => item.repoId === API)).toEqual([])
      if (held === "named") api.hiddenFrom = []
      client.changeSprint(other, planned.id, { rollover: next.id })
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: {
          rolledOver: held === "nothing" ? 0 : 1,
          kept: 0,
          moved: held === "named" ? [{ key: "acme/api#2" }] : [],
        },
      })
      api.hiddenFrom = []
      await ok("/api/sprints/delete", { org: "acme", sprint: next.id, version: next.version })
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint T
   * (`sprintOnOther`) and three more planned sprints, U, V, and W. Another member closes the active
   * sprint into T, two list changes on. The member estimates api#1, which the server saves in T,
   * and T ends as `ended` says while its answer is on its way; the page reads History of Other
   * meanwhile, which goes once the answer came, and learns that the active sprint closed, U, V,
   * and W are open, and T ended; another member deletes what is left of Other, and the member
   * places api#1 at the top of the backlog, after the estimate.
   * The read's own chain from the active sprint, a close into U and on through V and W, may have
   * left api#1 in the backlog two to five list changes on, but the estimate's answer has it in T
   * two list changes on, past every end the page knew of but T's, and the page knew T ended as
   * the member made the placement, so T's end moved api#1 on from there, as the page knew it:
   * - a deletion, which History shows as it leaves T out beside open sprints: the backlog at three
   *   list changes alone, where the server has it; with `movedOn`, another member then moves api#1
   *   on twice (`moveOnTwice`), five list changes on, and the server refuses a placement made on
   *   the picture before;
   * - T's start and close into U, whose deletion returned api#1 to the backlog four list changes
   *   on: History shows T closed but not into which sprint, so a chain through U, V, and W may have
   *   taken api#1 on from T, and the page names the backlog at three to six list changes.
   */
  const SAVED_IN_ENDED = {
    "deleted it": { closed: false, movedOn: false, from: [3], at: 3 },
    "deleted it, after which another member moved api#1 on twice": {
      closed: false,
      movedOn: true,
      from: [3],
      at: 5,
    },
    "closed it into U": { closed: true, movedOn: false, from: [3, 4, 5, 6], at: 4 },
  } as const

  it.each(Object.keys(SAVED_IN_ENDED) as ReadonlyArray<keyof typeof SAVED_IN_ENDED>)(
    "places an issue the member's saved estimate had in a sprint the page knew had ended as it made the placement, once someone %s and Other is gone, from where that sprint's end sent the issue on from the estimate's answer",
    async (ended) => {
      const { closed, movedOn, from, at } = SAVED_IN_ENDED[ended]
      let reached = deferred()
      let held: Promise<void> | undefined
      const answered = () => {
        reached.resolve()
        return held
      }
      const { client, ok, other, sprint, planned, deleteOther } = await sprintOnOther(
        undefined,
        0,
        { answered },
      )
      const later: Array<Sprint> = []
      for (const [name, startsOn, endsOn] of [
        ["U", "2026-12-07", "2026-12-18"],
        ["V", "2026-12-21", "2027-01-01"],
        ["W", "2027-01-04", "2027-01-15"],
      ] as const) {
        later.push(await addSprint(ok, { name, startsOn, endsOn }, other))
      }
      const active = { org: "acme", sprint: sprint.id, version: sprint.version + 1 }
      await ok("/api/sprints/close", { ...active, rollover: planned.id })
      client.estimate("default", "acme/api#1", 3)
      reached = deferred()
      const release = deferred()
      held = release.promise
      const estimated = client.step()
      await reached.promise
      held = undefined
      const t = { org: "acme", sprint: planned.id, version: planned.version }
      if (closed) {
        await ok("/api/sprints/start", t)
        await ok("/api/sprints/close", {
          ...t,
          version: planned.version + 1,
          rollover: later[0]?.id,
        })
      } else await ok("/api/sprints/delete", t)
      // History, read while the estimate's answer is on its way, waits, and goes once it came.
      const reading = client.readHistory(other)
      release.resolve()
      expect(await estimated).toMatchObject({
        status: "fulfilled",
        value: { plan: { sprint: planned.id, listChanges: 2 } },
      })
      const history = await reading
      expect(history.sprints.map(({ id }) => id)).toEqual(later.map(({ id }) => id))
      expect(history.closed.map(({ id }) => id).sort()).toEqual(
        (closed ? [sprint.id, planned.id] : [sprint.id]).sort(),
      )
      for (const each of later) {
        await ok("/api/sprints/delete", { org: "acme", sprint: each.id, version: each.version })
      }
      await deleteOther()
      await learnOtherGone(client, other)
      if (movedOn) await moveOnTwice(ok, 3)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placed = await client.step()

      expect(placed).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * The default board's active sprint holds api#1 one list change on, beside a planned sprint, and
   * the page reads it so. Another member then moves api#1 to the backlog, two list changes on, and
   * the member ends the active sprint as `ended` says, and while that waits places api#1 at the top
   * of the backlog, from where the read had it. The server saves the end, whose answer does not
   * name api#1:
   * - a close into the planned sprint, while the sprint held nothing: the answer rolls over none,
   *   keeps none, and names none, so it accounts for every issue the sprint held, and the close
   *   moved api#1 nowhere;
   * - a deletion, while the sprint held api#2, which the answer names: it names every issue it
   *   returned of api, so the deletion moved api#1 nowhere;
   * - a close into the planned sprint, while the sprint held api#2 and the member could not read
   *   api: the answer rolls over one issue it does not name, which may have been api#1.
   * The placement names where the read had api#1, and, where the end may have moved it, where it
   * may have sent it too. Another member's move left api#1 in the backlog two list changes on, so
   * the server refuses a placement made on the picture before it, unless the member's own end may
   * have put api#1 there, which the page cannot tell from the other member's move.
   */
  const ENDED_WITHOUT = {
    "closed it while it held nothing": {
      end: "close",
      held: false,
      hidden: false,
      from: [["T", 1]],
    },
    "deleted it while it held api#2, which its answer named": {
      end: "delete",
      held: true,
      hidden: false,
      from: [["T", 1]],
    },
    "closed it while it held api#2, which the member could not read": {
      end: "close",
      held: true,
      hidden: true,
      from: [
        ["T", 1],
        ["U", 2],
        [null, 2],
      ],
    },
  } as const satisfies Record<
    string,
    {
      readonly end: "close" | "delete"
      readonly held: boolean
      readonly hidden: boolean
      readonly from: ReadonlyArray<readonly ["T" | "U" | null, number]>
    }
  >

  it.each(Object.keys(ENDED_WITHOUT) as ReadonlyArray<keyof typeof ENDED_WITHOUT>)(
    "places an issue another member moved out of the sprint the member then %s, from where its answer leaves room for the end to have moved it",
    async (ended) => {
      const { end, held, hidden, from } = ENDED_WITHOUT[ended]
      const { client, ok, seed, forgejo } = await session([
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
      ])
      const sprints = {
        T: await addSprint(ok),
        U: await addSprint(ok, { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" }),
      }
      const listOf = (name: "T" | "U" | null) => (name === null ? null : sprints[name].id)
      const placed = { org: "acme", board: "default", repo: "api", repoId: API }
      for (const [number, toSprint] of [
        [1, sprints.T.id],
        [2, held ? sprints.T.id : null],
      ] as const) {
        await ok("/api/plan/place", {
          ...placed,
          number,
          from: [{ sprint: null, listChanges: 0 }],
          toSprint,
          place: BOTTOM_END,
        })
      }
      await seed(API, 1, "a1")
      await seed(API, 2, "a2")
      const T = sprints.T
      await ok("/api/sprints/start", { org: "acme", sprint: T.id, version: T.version })
      await client.readBoard("default")
      await client.readPlan("default")
      await ok("/api/plan/place", {
        ...placed,
        number: 1,
        from: [{ sprint: T.id, listChanges: 1 }],
        toSprint: null,
        place: BOTTOM_END,
      })
      client.changeSprint(
        "default",
        T.id,
        end === "close" ? { rollover: sprints.U.id } : "SprintDelete",
      )
      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      if (hidden) forgejo.repo("acme", "api").hiddenFrom = ["ada"]
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value:
          end === "close"
            ? { rolledOver: held ? 1 : 0, kept: 0, moved: [] }
            : { returned: [{ key: "acme/api#2" }] },
      })
      forgejo.repo("acme", "api").hiddenFrom = []
      const placement = await client.step()

      expect(lastFrom(client)).toEqual(
        from.map(([list, listChanges]) => ({ sprint: listOf(list), listChanges })),
      )
      expect(placement).toMatchObject(
        hidden ? fulfilled : { status: "rejected", reason: { status: 409, code: "plan_changed" } },
      )
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: 2 })
    },
  )

  /**
   * Another member closes each sprint of `sprints`, of Other, into the next, starting each before
   * its close, from the first, which is active at `version`.
   */
  const closeEachInto = async (
    ok: (path: string, body: unknown) => Promise<unknown>,
    sprints: ReadonlyArray<Sprint>,
    version: number,
  ) => {
    for (const [at, each] of sprints.entries()) {
      const next = sprints[at + 1]
      if (next === undefined) return
      const started = at === 0 ? version : each.version + 1
      if (at > 0)
        await ok("/api/sprints/start", { org: "acme", sprint: each.id, version: each.version })
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: each.id,
        version: started,
        rollover: next.id,
      })
    }
  }

  /**
   * Other's active sprint S holds api#1 one list change on, beside its planned sprint T, which holds
   * api#2, and a second planned one, U (`sprintOnOther`). With `away`, another member moves api#1 out
   * of S, through a sprint of the default board, to the backlog three list changes on. Someone
   * deletes S and starts T. The page reads Other's plan while the member cannot read api, so it
   * learns that T started and S ended, but not where api#1 went. The member closes T into U, whose
   * answer rolls over one issue it does not name, and deletes U, whose answer names api#2 alone,
   * or, while the member cannot read api then either (`unread`), nothing; someone deletes Other.
   * - U's answer names an issue of api but not api#1, so U never held api#1, and neither did T,
   *   whose close sent every issue it held to U: a chain through T has no end, so S's own end left
   *   api#1 in the backlog two list changes on, as far as the page can tell, and the server
   *   refuses a placement made on that picture once another member moved api#1 away;
   * - U's answer names no issue, so a close of S into T, or into U, may have taken api#1 on, and
   *   the page names the backlog at two to four list changes.
   */
  const INTO_NEVER = {
    "named api#2": { unread: false, away: false, from: [2], at: 2 },
    "named api#2, after another member moved api#1 away to the backlog": {
      unread: false,
      away: true,
      from: [2],
      at: 3,
    },
    "named no issue, as the member could not read api": {
      unread: true,
      away: false,
      from: [2, 3, 4],
      at: 2,
    },
  } as const

  it.each(Object.keys(INTO_NEVER) as ReadonlyArray<keyof typeof INTO_NEVER>)(
    "places an issue of Other's active sprint, once the member closed the sprint started after it into one whose deletion's answer %s and Other is gone, from the backlog at the counts only a chain that may end leaves",
    async (deleted) => {
      const { unread, away, from, at } = INTO_NEVER[deleted]
      const { client, ok, forgejo, other, sprint, planned, deleteSprint } = await sprintOnOther()
      const next = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      const placed = { org: "acme", repo: "api", repoId: API }
      await ok("/api/plan/place", {
        ...placed,
        board: other,
        number: 2,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: planned.id,
        place: BOTTOM_END,
      })
      if (away) {
        const elsewhere = await addSprint(
          ok,
          { name: "Elsewhere", startsOn: "2026-11-23", endsOn: "2026-12-04" },
          "default",
        )
        await ok("/api/plan/place", {
          ...placed,
          board: "default",
          number: 1,
          from: [{ sprint: sprint.id, listChanges: 1 }],
          toSprint: elsewhere.id,
          place: BOTTOM_END,
        })
        await ok("/api/plan/place", {
          ...placed,
          board: "default",
          number: 1,
          from: [{ sprint: elsewhere.id, listChanges: 2 }],
          toSprint: null,
          place: BOTTOM_END,
        })
      }
      await deleteSprint()
      await ok("/api/sprints/start", { org: "acme", sprint: planned.id, version: planned.version })
      const api = forgejo.repo("acme", "api")
      api.hiddenFrom = ["ada"]
      const read = await client.readPlan(other)
      expect(read.sprints.map(({ id, state }) => [id, state])).toEqual([
        [planned.id, "active"],
        [next.id, "planned"],
      ])
      client.changeSprint(other, planned.id, { rollover: next.id })
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { rolledOver: 1, kept: 0, moved: [] },
      })
      if (!unread) api.hiddenFrom = []
      client.changeSprint(other, next.id, "SprintDelete")
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { returned: unread ? [] : [{ key: "acme/api#2" }] },
      })
      api.hiddenFrom = []
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placement = await client.step()

      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(placement).toMatchObject(
        away ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * Other's active sprint holds api#1 one list change on, beside its planned sprint P, a second
   * planned one, Q, and six more, the page reads them all (`sprintOnOther`). The member deletes Q
   * and then P, and the server saves both, whose answers name no issue. Someone deletes the active
   * sprint, which returns api#1 to the backlog two list changes on, the six others, and Other, whose
   * sprints' ends the page learns only as Other is gone. A chain of rollovers may take api#1 through
   * the six, and on into P or Q, whose deletion ends it, but not into both: at most seven sprints,
   * so the page names the backlog at two to nine list changes. With `movedOn`, another member moves
   * api#1 on four times there and back (`moveOnTwice`), ten list changes on, and the server refuses
   * a placement made on the picture before.
   */
  const SIX_MORE = {
    "deleted it": { movedOn: false, at: 2 },
    "deleted it, and another member moved api#1 on eight times": { movedOn: true, at: 10 },
  } as const

  it.each(Object.keys(SIX_MORE) as ReadonlyArray<keyof typeof SIX_MORE>)(
    "places an issue of Other's active sprint, once the member deleted two of its eight planned sprints and Other is gone after someone %s, from the backlog at the counts a chain through at most one deleted sprint leaves",
    async (ended) => {
      const { movedOn, at } = SIX_MORE[ended]
      const { client, ok, other, planned, deleteSprint } = await sprintOnOther()
      const second = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      const more: Array<Sprint> = []
      for (let n = 4; n <= 9; n += 1) {
        more.push(
          await addSprint(
            ok,
            { name: `Sprint ${n}`, startsOn: "2026-12-21", endsOn: "2027-01-01" },
            other,
          ),
        )
      }
      await client.readPlan(other)
      client.changeSprint(other, second.id, "SprintDelete")
      client.changeSprint(other, planned.id, "SprintDelete")
      expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
      expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
      await deleteSprint()
      for (const each of more) {
        await ok("/api/sprints/delete", { org: "acme", sprint: each.id, version: each.version })
      }
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)
      if (movedOn) for (const from of [2, 4, 6, 8]) await moveOnTwice(ok, from)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placement = await client.step()

      expect(lastFrom(client)).toEqual(
        [2, 3, 4, 5, 6, 7, 8, 9].map((listChanges) => ({ sprint: null, listChanges })),
      )
      expect(placement).toMatchObject(
        movedOn ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * Other's active sprint S holds api#1 one list change on, beside its planned sprint T, which holds
   * api#2, and a second planned one, U (`sprintOnOther`). Someone ends S as `ended` says and starts
   * T. While the member cannot read api, the page reads Other's plan, and the member closes T into
   * U and deletes U, whose answers name no issue; someone deletes Other. The page cannot tell how S
   * ended: a deletion, a close into U, or a close into T, which the member's close rolled over into
   * U, left api#1 in the backlog two, three, or four list changes on, and the page names each, though
   * no chain ends at T, since its close sent every issue it held on into U.
   */
  const INTO_DELETED = {
    "deleted it": { into: null, at: 2 },
    "closed it into U": { into: "U", at: 3 },
    "closed it into T": { into: "T", at: 4 },
  } as const

  it.each(Object.keys(INTO_DELETED) as ReadonlyArray<keyof typeof INTO_DELETED>)(
    "places an issue of Other's active sprint, once the member closed the sprint started after it into one the member deleted and Other is gone after someone %s, from the backlog at every count a chain leaves, the one a close of the active sprint past the started one leaves among them",
    async (ended) => {
      const { into, at } = INTO_DELETED[ended]
      const { client, ok, forgejo, other, sprint, planned, deleteSprint } = await sprintOnOther()
      const next = await addSprint(
        ok,
        { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
        other,
      )
      await ok("/api/plan/place", {
        org: "acme",
        board: other,
        repo: "api",
        number: 2,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: planned.id,
        place: BOTTOM_END,
      })
      if (into === null) await deleteSprint()
      else {
        await ok("/api/sprints/close", {
          org: "acme",
          sprint: sprint.id,
          version: sprint.version + 1,
          rollover: into === "T" ? planned.id : next.id,
        })
      }
      await ok("/api/sprints/start", { org: "acme", sprint: planned.id, version: planned.version })
      const api = forgejo.repo("acme", "api")
      api.hiddenFrom = ["ada"]
      await client.readPlan(other)
      client.changeSprint(other, planned.id, { rollover: next.id })
      client.changeSprint(other, next.id, "SprintDelete")
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { rolledOver: into === "T" ? 2 : 1, kept: 0, moved: [] },
      })
      expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
      api.hiddenFrom = []
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placement = await client.step()

      expect(lastFrom(client)).toEqual(
        [2, 3, 4].map((listChanges) => ({ sprint: null, listChanges })),
      )
      expect(placement).toMatchObject(fulfilled)
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  it("places an issue of Other's active sprint, once Other is gone after someone closed the sprint between the member's two closes, from the backlog at the count the chain through all of them leaves", async () => {
    const { client, ok, forgejo, other, sprint, planned } = await sprintOnOther()
    const later: Array<Sprint> = []
    for (const [name, startsOn, endsOn] of [
      ["B", "2026-12-07", "2026-12-18"],
      ["C", "2026-12-21", "2027-01-01"],
      ["D", "2027-01-04", "2027-01-15"],
    ] as const) {
      later.push(await addSprint(ok, { name, startsOn, endsOn }, other))
    }
    const [b, c, d] = later as [Sprint, Sprint, Sprint]
    // Someone closes S into A, the planned sprint, and starts A.
    await closeEachInto(ok, [sprint, planned], sprint.version + 1)
    await ok("/api/sprints/start", { org: "acme", sprint: planned.id, version: planned.version })
    const api = forgejo.repo("acme", "api")
    api.hiddenFrom = ["ada"]
    await client.readPlan(other)
    client.changeSprint(other, planned.id, { rollover: b.id })
    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { rolledOver: 1, kept: 0, moved: [] },
    })
    // Someone starts B, closes it into C, and starts C, which the page learns of by a read.
    await ok("/api/sprints/start", { org: "acme", sprint: b.id, version: b.version })
    await closeEachInto(ok, [b, c], b.version + 1)
    await ok("/api/sprints/start", { org: "acme", sprint: c.id, version: c.version })
    await client.readPlan(other)
    client.changeSprint(other, c.id, { rollover: d.id })
    client.changeSprint(other, d.id, "SprintDelete")
    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { rolledOver: 1, kept: 0, moved: [] },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
    api.hiddenFrom = []
    await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    await learnOtherGone(client, other)

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const placement = await client.step()

    expect(lastFrom(client)).toEqual(
      [2, 3, 4, 5, 6].map((listChanges) => ({ sprint: null, listChanges })),
    )
    expect(placement).toMatchObject(fulfilled)
    expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: 6 })
  })

  it("places an issue of Other's active sprint, once Other is gone after someone rolled it over through every one of the most planned sprints a board may have, from the backlog at the count that chain leaves", async () => {
    const { client, ok, other, sprint, planned } = await sprintOnOther()
    const more: Array<Sprint> = []
    for (let n = 3; n <= MAX_OPEN_SPRINTS; n += 1) {
      more.push(
        await addSprint(
          ok,
          { name: `Sprint ${n}`, startsOn: "2026-12-07", endsOn: "2026-12-18" },
          other,
        ),
      )
    }
    await client.readPlan(other)
    const chain = [sprint, planned, ...more]
    await closeEachInto(ok, chain, sprint.version + 1)
    const last = chain.at(-1) as Sprint
    await ok("/api/sprints/start", { org: "acme", sprint: last.id, version: last.version })
    await ok("/api/sprints/delete", { org: "acme", sprint: last.id, version: last.version + 1 })
    await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    await learnOtherGone(client, other)

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const placement = await client.step()

    expect(lastFrom(client)).toEqual(
      Array.from({ length: MAX_OPEN_SPRINTS }, (_, more) => ({
        sprint: null,
        listChanges: 2 + more,
      })),
    )
    expect(placement).toMatchObject(fulfilled)
    expect(await firstAsSaved(client)).toMatchObject({
      sprint: null,
      listChanges: MAX_OPEN_SPRINTS + 1,
    })
  })

  /**
   * Other, after `closedBefore` sprints each added, started, and closed, has an active sprint A and,
   * with `planned`, a planned sprint S after it; api#1 is in S one list change on, or in A without
   * S. The page reads both boards and their plans as its pages do.
   */
  const activeOnOther = async (closedBefore: number, planned: boolean) => {
    const all = await session([
      repo(
        "api",
        API,
        [1, 2, 3].map((n) => issue("api", n)),
      ),
    ])
    const { client, ok, seed, boardOver } = all
    const other = await boardOver("Other", ["api"])
    await addClosedSprints(ok, other, closedBefore)
    const active = await addSprint(ok, FIELDS, other)
    const later = planned
      ? await addSprint(
          ok,
          { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" },
          other,
        )
      : null
    await ok("/api/plan/place", {
      org: "acme",
      board: other,
      repo: "api",
      number: 1,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: (later ?? active).id,
      place: BOTTOM_END,
    })
    await seed(API, 1, "a1")
    await ok("/api/sprints/start", { org: "acme", sprint: active.id, version: active.version })
    for (const board of ["default", other]) await readLanded(all.client, { kind: "board", board })
    for (const board of ["default", other]) await readLanded(all.client, { kind: "plan", board })
    return { ...all, client, other, active, later }
  }

  /** Reads `view` as its page does, lets the read land, and closes the page again. */
  const readLanded = async (
    client: OrgClient,
    view: { readonly kind: "board" | "plan" | "history"; readonly board: string },
  ) => {
    await client.open(view)
    await client.landAll()
    client.close(view)
  }

  /** History of `board` as the page last read it. */
  const historyOf = (client: OrgClient, board: string) =>
    client.queryClient.getQueryData<{
      readonly sprints: ReadonlyArray<Sprint>
      readonly closed: ReadonlyArray<Sprint>
    }>(historyQueryKey("acme", board))

  /**
   * Other's active sprint A sits beside its planned sprint S, which holds api#1 one list change on,
   * after `closedBefore` closed sprints. Someone deletes S, which returns api#1 to the backlog two
   * list changes on, and History, read since, lists A active and the closed sprints, but not S. With
   * fewer than `MAX_SPRINT_HISTORY` closed, History lists every closed sprint, so its leaving S out
   * says S was deleted; with that many, S may be an older closed one it left out, but the plan read
   * named S planned while A was active, so A ended after S did, should S have started; and History
   * named A open after S ended, so S ended before A did, should A have started, as it did: S never
   * started, so it ended by its deletion, and the page names the backlog two list changes on alone.
   * With `away`, another member then moves api#1 on twice (`moveOnTwice`), four list changes on, and
   * the server refuses a placement made on the picture before.
   */
  const NEVER_STARTED = {
    "MAX_SPRINT_HISTORY closed sprints": { closedBefore: MAX_SPRINT_HISTORY, away: false },
    "two closed sprints, every one the board has": { closedBefore: 2, away: false },
    "MAX_SPRINT_HISTORY closed sprints, after another member moved api#1 on twice": {
      closedBefore: MAX_SPRINT_HISTORY,
      away: true,
    },
  } as const

  it.each(Object.keys(NEVER_STARTED) as ReadonlyArray<keyof typeof NEVER_STARTED>)(
    "places an issue of Other's planned sprint, which someone deleted while the active sprint stayed open, once History lists the active sprint and %s, from the backlog two list changes on",
    async (listed) => {
      const { closedBefore, away } = NEVER_STARTED[listed]
      const { client, ok, other, active, later } = await activeOnOther(closedBefore, true)
      const planned = later as Sprint
      await ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version })
      await readLanded(client, { kind: "history", board: other })
      expect(historyOf(client, other)?.sprints.map(({ id }) => id)).toEqual([active.id])
      expect(historyOf(client, other)?.closed).toHaveLength(closedBefore)
      if (away) await moveOnTwice(ok, 2)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")
      expect(
        client
          .views()
          .plans.get("default")
          ?.items.find((item) => item.key === "acme/api#1")?.plan,
      ).toMatchObject({ sprint: null, listChanges: 2 })

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placement = await client.step()

      expect(lastFrom(client)).toEqual([{ sprint: null, listChanges: 2 }])
      expect(placement).toMatchObject(
        away ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(await firstAsSaved(client)).toMatchObject({
        sprint: null,
        listChanges: away ? 4 : 2,
      })
    },
  )

  /**
   * As above, but someone closes the active sprint A, adds a planned sprint T, deletes S, which
   * returns api#1 to the backlog two list changes on, and then starts and closes
   * `MAX_SPRINT_HISTORY` sprints whose first days come after S's, which History, ordered by first
   * day, lists before any S had it closed. History lists T and those sprints, but neither A nor S.
   * No read showed A open once S had ended, so S may have started once A closed, and closed into T
   * or into the backlog: its end stays one the page cannot tell, so the plan keeps api#1 in S, as
   * its read had it, and shows nowhere a placement from there, which the server refuses.
   */
  it("keeps an issue of Other's planned sprint where its read had it once someone closed the active sprint and deleted the planned one, which may have started and closed, and shows nowhere a placement from there, which the server refuses", async () => {
    const { client, ok, other, active, later } = await activeOnOther(0, true)
    const planned = later as Sprint
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version + 1,
      rollover: null,
    })
    const added = await addSprint(
      ok,
      { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
      other,
    )
    await ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version })
    for (let n = 1; n <= MAX_SPRINT_HISTORY; n += 1) {
      const day = `2027-01-${String(n).padStart(2, "0")}`
      const done = await addSprint(ok, { name: `Later ${n}`, startsOn: day, endsOn: day }, other)
      const started = { org: "acme", sprint: done.id, version: done.version }
      await ok("/api/sprints/start", started)
      await ok("/api/sprints/close", { ...started, version: done.version + 1, rollover: null })
    }
    await readLanded(client, { kind: "history", board: other })
    expect(historyOf(client, other)?.sprints.map(({ id }) => id)).toEqual([added.id])
    const closed = historyOf(client, other)?.closed.map(({ id }) => id)
    expect(closed).toHaveLength(MAX_SPRINT_HISTORY)
    expect(closed).not.toContain(active.id)
    const shownPlan = () =>
      client
        .views()
        .plans.get("default")
        ?.items.find((item) => item.key === "acme/api#1")?.plan
    expect(shownPlan()).toMatchObject({ sprint: planned.id, listChanges: 1 })

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    expect(client.views().placedBy.get("acme/api#1")).toBeUndefined()
    expect(backlogOf(client.views().plans.get("default"))).not.toContain("api#1")
    const placement = await client.step()

    expect(lastFrom(client)).toEqual([{ sprint: planned.id, listChanges: 1 }])
    expect(placement).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: 2 })
  })

  /**
   * As above, but someone closes the active sprint A, adds a planned sprint T, moves S's first day
   * before A's, starts S, and closes it into T, which moves api#1 into T two list changes on; then
   * starts and closes `MAX_SPRINT_HISTORY` sprints whose first days come between A's and the one the
   * page's read had for S. History, ordered by first day, lists T open and those sprints closed, the
   * oldest of them before the first day the page knows for S, but neither A nor S. A planned or
   * active sprint's first day may change, so S may have closed with any first day: its end stays one
   * the page cannot tell, and the plan keeps api#1 in S, as its read had it.
   */
  it("keeps an issue of Other's planned sprint where its read had it once a full History leaves the sprint out, though the first day the page knows sorts it among those History lists, since its first day may have changed before it closed", async () => {
    const { client, ok, other, active, later } = await activeOnOther(0, true)
    const planned = later as Sprint
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version + 1,
      rollover: null,
    })
    const rollover = await addSprint(
      ok,
      { name: "Sprint 3", startsOn: "2026-12-07", endsOn: "2026-12-18" },
      other,
    )
    const redated = { org: "acme", sprint: planned.id, version: planned.version }
    await ok("/api/sprints/update", {
      ...redated,
      name: planned.name,
      startsOn: "2026-01-05",
      endsOn: "2026-01-16",
    })
    await ok("/api/sprints/start", { ...redated, version: planned.version + 1 })
    await ok("/api/sprints/close", {
      ...redated,
      version: planned.version + 2,
      rollover: rollover.id,
    })
    for (let n = 1; n <= MAX_SPRINT_HISTORY; n += 1) {
      const day = `2026-11-${String(n + 9).padStart(2, "0")}`
      const done = await addSprint(ok, { name: `Later ${n}`, startsOn: day, endsOn: day }, other)
      const started = { org: "acme", sprint: done.id, version: done.version }
      await ok("/api/sprints/start", started)
      await ok("/api/sprints/close", { ...started, version: done.version + 1, rollover: null })
    }
    await readLanded(client, { kind: "history", board: other })
    expect(historyOf(client, other)?.sprints.map(({ id }) => id)).toEqual([rollover.id])
    const closed = historyOf(client, other)?.closed ?? []
    expect(closed).toHaveLength(MAX_SPRINT_HISTORY)
    expect(closed.map(({ id }) => id)).not.toContain(planned.id)
    expect(closed.map(({ id }) => id)).not.toContain(active.id)
    expect(closed.every(({ startsOn }) => startsOn < planned.startsOn)).toBe(true)
    expect(
      client
        .views()
        .plans.get("default")
        ?.items.find((item) => item.key === "acme/api#1")?.plan,
    ).toMatchObject({ sprint: planned.id, listChanges: 1 })

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    expect(backlogOf(client.views().plans.get("default"))).not.toContain("api#1")
    const placement = await client.step()

    expect(lastFrom(client)).toEqual([{ sprint: planned.id, listChanges: 1 }])
    expect(placement).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    expect(await firstAsSaved(client)).toMatchObject({ sprint: rollover.id, listChanges: 2 })
  })

  /**
   * Other's active sprint S holds api#1 one list change on. With `away`, another member moves api#1
   * out of S, through a sprint of the default board, to the backlog three list changes on. With
   * `before`, someone adds a planned sprint T. Someone closes S into `into`, T or the backlog, and
   * the page reads History, which lists S closed and every open sprint of Other: T, or none. Without
   * `before`, the member then adds T, and the page reads History again, which lists T planned. While
   * the member cannot read api, the member deletes T, whose answer names no issue, and someone
   * deletes Other.
   * - The first History, read after S closed, listed every open sprint of Other but not T, which
   *   the page saw planned since: T was not made yet, so S had ended before T was made, and no close
   *   of S rolled api#1 over into it. The page names the backlog two list changes on alone.
   * - History listed T open beside S closed, which says nothing of whether T was made before S
   *   closed, so S may have closed into T: the page names the backlog at two and three list changes.
   */
  const MADE_AFTER = {
    "made T after History showed S closed and no open sprint, after another member moved api#1 to the backlog":
      { before: false, into: null, away: true, from: [2], at: 3 },
    "made T after History showed S closed and no open sprint": {
      before: false,
      into: null,
      away: false,
      from: [2],
      at: 2,
    },
    "had made T before S closed into it": {
      before: true,
      into: "T",
      away: false,
      from: [2, 3],
      at: 3,
    },
    "had made T before S closed into the backlog": {
      before: true,
      into: null,
      away: false,
      from: [2, 3],
      at: 2,
    },
  } as const

  it.each(Object.keys(MADE_AFTER) as ReadonlyArray<keyof typeof MADE_AFTER>)(
    "places an issue of Other's active sprint, once Other is gone after the member deleted a sprint T and someone %s, from the backlog at the counts only a sprint there when S closed leaves",
    async (row) => {
      const { before, into, away, from, at } = MADE_AFTER[row]
      const { client, ok, forgejo, other, active } = await activeOnOther(0, false)
      const fields = { name: "T", startsOn: "2026-12-07", endsOn: "2026-12-18" }
      let made = before ? await addSprint(ok, fields, other) : null
      if (away) {
        const elsewhere = await addSprint(
          ok,
          { name: "Elsewhere", startsOn: "2026-11-23", endsOn: "2026-12-04" },
          "default",
        )
        const placed = { org: "acme", board: "default", repo: "api", number: 1, repoId: API }
        await ok("/api/plan/place", {
          ...placed,
          from: [{ sprint: active.id, listChanges: 1 }],
          toSprint: elsewhere.id,
          place: BOTTOM_END,
        })
        await ok("/api/plan/place", {
          ...placed,
          from: [{ sprint: elsewhere.id, listChanges: 2 }],
          toSprint: null,
          place: BOTTOM_END,
        })
      }
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: active.id,
        version: active.version + 1,
        rollover: into === "T" ? (made?.id ?? null) : null,
      })
      await readLanded(client, { kind: "history", board: other })
      expect(historyOf(client, other)).toMatchObject({
        sprints: made === null ? [] : [{ id: made.id, state: "planned" }],
        closed: [{ id: active.id }],
      })
      if (made === null) {
        client.addSprint(other, fields)
        const added = await client.step()
        expect(added).toMatchObject(fulfilled)
        made = (added as { readonly value: Sprint }).value
        await readLanded(client, { kind: "history", board: other })
        expect(historyOf(client, other)?.sprints.map(({ id }) => id)).toEqual([made.id])
      }
      const api = forgejo.repo("acme", "api")
      api.hiddenFrom = ["ada"]
      await readLanded(client, { kind: "plan", board: other })
      client.changeSprint(other, made.id, "SprintDelete")
      expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
      api.hiddenFrom = []
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)
      expect(backlogOf(client.views().plans.get("default"))).toContain("api#1")

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placement = await client.step()

      expect(lastFrom(client)).toEqual(from.map((listChanges) => ({ sprint: null, listChanges })))
      expect(placement).toMatchObject(
        away ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  it("places an issue of Other's active sprint, which someone closed into the planned sprint T that the page saw beside it, and T into the backlog, once Other is gone after History showed both closed and no open sprint and the member added a sprint U and deleted it, from the backlog at the counts a chain through T alone leaves", async () => {
    const { client, ok, forgejo, other, active } = await activeOnOther(0, false)
    const made = await addSprint(
      ok,
      { name: "T", startsOn: "2026-12-07", endsOn: "2026-12-18" },
      other,
    )
    await readLanded(client, { kind: "plan", board: other })
    // Someone closes S into T, which takes api#1 two list changes on, starts T, and closes it into
    // the backlog, three.
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version + 1,
      rollover: made.id,
    })
    await ok("/api/sprints/start", { org: "acme", sprint: made.id, version: made.version })
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: made.id,
      version: made.version + 1,
      rollover: null,
    })
    await readLanded(client, { kind: "history", board: other })
    expect(historyOf(client, other)).toMatchObject({
      sprints: [],
      closed: [{ id: made.id }, { id: active.id }],
    })
    client.addSprint(other, { name: "U", startsOn: "2026-12-21", endsOn: "2027-01-01" })
    const added = await client.step()
    const later = (added as { readonly value: Sprint }).value
    const api = forgejo.repo("acme", "api")
    api.hiddenFrom = ["ada"]
    client.changeSprint(other, later.id, "SprintDelete")
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
    api.hiddenFrom = []
    await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    await learnOtherGone(client, other)

    client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
    const placement = await client.step()

    // U was made after History, read once S and T had closed, so neither rolled api#1 over into
    // it; T, which the plan read listed planned while S was active, was made before S closed.
    expect(lastFrom(client)).toEqual([2, 3].map((listChanges) => ({ sprint: null, listChanges })))
    expect(placement).toMatchObject(fulfilled)
    expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: 3 })
  })

  /**
   * Other's active sprint S holds api#1 one list change on, and its planned sprint U api#2. With
   * `away`, another member moves api#1 out of S, through a sprint of the default board, to the
   * backlog three list changes on. Someone closes S into `into`, U or the backlog, and the page reads
   * History, which lists S closed and U planned. The member adds T, which History did not list, so
   * T was made after S closed. Someone starts U, and while the member cannot read api, the member
   * closes U into T, whose answer rolls over issues it does not name, and deletes T, whose answer
   * names none; someone deletes Other. S may have closed into the backlog, two list changes on, or
   * into U, which the member's close sent on into T, and T's deletion to the backlog, four on; but
   * never into T, three on: the page names two and four, and the server refuses a placement made on
   * the picture before another member's moves left api#1 at three.
   */
  const GAP = {
    "closed S into the backlog": { into: null, away: false, at: 2 },
    "closed S into U": { into: "U", away: false, at: 4 },
    "closed S into the backlog after another member moved api#1 there": {
      into: null,
      away: true,
      at: 3,
    },
  } as const

  it.each(Object.keys(GAP) as ReadonlyArray<keyof typeof GAP>)(
    "places an issue of Other's active sprint, once Other is gone after someone %s and the member closed U into a sprint made after that and deleted it, from the backlog at two and four list changes, never three",
    async (row) => {
      const { into, away, at } = GAP[row]
      const { client, ok, forgejo, other, active } = await activeOnOther(0, false)
      const planned = await addSprint(
        ok,
        { name: "U", startsOn: "2026-11-23", endsOn: "2026-12-04" },
        other,
      )
      await ok("/api/plan/place", {
        org: "acme",
        board: other,
        repo: "api",
        number: 2,
        repoId: API,
        from: [{ sprint: null, listChanges: 0 }],
        toSprint: planned.id,
        place: BOTTOM_END,
      })
      if (away) {
        const elsewhere = await addSprint(
          ok,
          { name: "Elsewhere", startsOn: "2026-11-23", endsOn: "2026-12-04" },
          "default",
        )
        const placed = { org: "acme", board: "default", repo: "api", number: 1, repoId: API }
        await ok("/api/plan/place", {
          ...placed,
          from: [{ sprint: active.id, listChanges: 1 }],
          toSprint: elsewhere.id,
          place: BOTTOM_END,
        })
        await ok("/api/plan/place", {
          ...placed,
          from: [{ sprint: elsewhere.id, listChanges: 2 }],
          toSprint: null,
          place: BOTTOM_END,
        })
      }
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: active.id,
        version: active.version + 1,
        rollover: into === "U" ? planned.id : null,
      })
      await readLanded(client, { kind: "history", board: other })
      expect(historyOf(client, other)).toMatchObject({
        sprints: [{ id: planned.id, state: "planned" }],
        closed: [{ id: active.id }],
      })
      client.addSprint(other, { name: "T", startsOn: "2026-12-07", endsOn: "2026-12-18" })
      const added = await client.step()
      const made = (added as { readonly value: Sprint }).value
      await ok("/api/sprints/start", { org: "acme", sprint: planned.id, version: planned.version })
      const api = forgejo.repo("acme", "api")
      api.hiddenFrom = ["ada"]
      await readLanded(client, { kind: "plan", board: other })
      client.changeSprint(other, planned.id, { rollover: made.id })
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { rolledOver: into === "U" ? 2 : 1, kept: 0, moved: [] },
      })
      client.changeSprint(other, made.id, "SprintDelete")
      expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
      api.hiddenFrom = []
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      await learnOtherGone(client, other)

      client.place("default", { key: "acme/api#1", toSprint: null, target: TOP_END })
      const placement = await client.step()

      expect(lastFrom(client)).toEqual([2, 4].map((listChanges) => ({ sprint: null, listChanges })))
      expect(placement).toMatchObject(
        away ? { status: "rejected", reason: { status: 409, code: "plan_changed" } } : fulfilled,
      )
      expect(await firstAsSaved(client)).toMatchObject({ sprint: null, listChanges: at })
    },
  )

  /**
   * A write on Other (`goneOther`) of the New api#3 whose answer was lost: a move from Todo to the
   * top of Review, or a placement to the top of the backlog, made before the page knew Other gone
   * and sent `sent` it knew, while a drag held the default board's `view` or none did (`held`).
   * Then the member estimates api#3, which gives it its first plan, moves api#1 to the top of
   * Review, and drops a card beside api#1 on `view`: api#2 below it in Review, or api#4 between it
   * and api#2 in the backlog. The estimate is refused. It decided the top of Review only should
   * api#3 be in Review, as only the move may have put it, and only once sent before the page knew
   * Other gone, since the server refuses every write on Other after; a write sent so that ended
   * while a drag held the view decides every end, as the held view may not show it.
   */
  const LOST_ON_GONE = (["move", "placement"] as const).flatMap((write) =>
    (["board", "plan"] as const).flatMap((view) =>
      (["after", "before"] as const).flatMap((sent) =>
        (["no drag", "a drag"] as const).map((held) => [write, view, sent, held] as const),
      ),
    ),
  )

  it.each(LOST_ON_GONE)(
    "takes a %s on Other whose answer was lost as one that may have applied only once sent before the page knew Other gone, so a drop on the default %s rests on a refused estimate only so, sent %s, with %s",
    async (write, view, sent, held) => {
      const { client, other, learnGone } = await goneOther()
      const key =
        view === "board" ? boardQueryKey("acme", "default") : planQueryKey("acme", "default")
      if (write === "move") client.move(other, toTop("acme/api#3", REVIEW))
      else client.place(other, { key: "acme/api#3", toSprint: null, target: TOP_END })
      if (sent === "after") await learnGone()
      const end = held === "a drag" ? holdForDrag(client.queryClient, "acme", key) : () => {}
      // A gateway loses the answer of the write sent after, which reaches the worker, and refuses
      // the one sent before before it reaches the worker, though the page cannot tell it apart.
      const lost = await (sent === "after" ? client.lose() : client.failAtGateway())
      expect(lost).toMatchObject({ status: "rejected" })
      if (sent === "after") {
        // The page knew Other gone, so it sent nothing and knows the server's answer.
        expect(lost).toMatchObject({ reason: { status: 404, code: "board_not_found" } })
        expect(client.lostAnswers).toEqual([])
      }
      await client.landAll()
      if (sent === "before") await learnGone()
      end()

      const estimate = client.estimate("default", "acme/api#3", 3)
      const top = client.move("default", toTop("acme/api#1", REVIEW))
      const shown = () =>
        view === "board"
          ? column(client.views().boards.get("default"), REVIEW)
          : backlogOf(client.views().plans.get("default"))
      if (view === "board") {
        client.drop("default", {
          key: "acme/api#2",
          toColumn: REVIEW,
          afterKey: "acme/api#1",
          beforeKey: null,
        })
      } else {
        client.place("default", {
          key: "acme/api#4",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
        })
      }
      // The drop shows where the server puts it until a write it rests on fails, as the write the
      // drag held the view through did, and the plan shows api#3 at the bottom of the backlog while
      // its estimate waits.
      const rests = sent === "before" && (write === "move" || held === "a drag")
      const stays = view === "board" ? ["api#1"] : ["api#1", "api#2"]
      const dropped = view === "board" ? ["api#1", "api#2"] : ["api#1", "api#4", "api#2"]
      const estimated = view === "board" ? [] : ["api#3"]
      const failedBeside = sent === "before" && held === "a drag"
      expect(shown()).toEqual([...(failedBeside ? stays : dropped), ...estimated])

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      const ended = await client.step()
      if (rests) {
        expect(ended).toMatchObject({ status: "rejected", reason: { end: top } })
        const { reason } = ended as { reason: NeighbourNotSaved }
        expect(reason).toBeInstanceOf(NeighbourNotSaved)
        // The estimate decided the end only should the move have put api#3 in Review.
        if (write === "move" && held === "no drag") expect(reason.neighbour).toBe(estimate)
      } else expect(ended).toMatchObject(fulfilled)
      const saved =
        view === "board"
          ? column(await client.fetchBoard("default"), REVIEW)
          : backlogOf(await client.fetchPlan("default"))
      expect(saved).toEqual(rests ? stays : dropped)
      expect(shown()).toEqual(saved)
      await client.landAll()
    },
  )

  it.each(["move", "new issue", "settings save"] as const)(
    "does not send a %s on Other made before the page knew Other gone whose turn comes after, whose answer a gateway would lose, and takes it as the server refuses it",
    async (kind) => {
      const { client, other, forgejo, learnGone } = await goneOther()
      const todo = () => column(client.views().boards.get("default"))
      const before = todo()
      // A move of api#3 on Other to Done, which the member moves back on the default board from
      // where the page showed it, so the later move rests on the first.
      if (kind === "move") {
        client.move(other, toTop("acme/api#3", "done"))
        client.move("default", toTop("acme/api#3", "todo"))
      } else if (kind === "new issue") {
        client.create(other, { repo: "api", title: "Fresh", column: "todo" })
      } else client.saveSettings(other, { hidden: [REVIEW] })
      await learnGone()
      const sentBefore = client.sent.length

      const gone = { status: "rejected", reason: { status: 404, code: "board_not_found" } }
      expect(await client.lose()).toMatchObject(gone)
      expect(client.lostAnswers).toEqual([])
      expect(client.sent.slice(sentBefore)).toEqual([])
      if (kind === "move") {
        // The later move is not sent, as after any earlier move of its card the server refused,
        // and its notice may offer Retry, as the server's answer is known.
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { reason: gone.reason },
        })
      }
      expect(todo()).toEqual(before)
      expect(column(await client.fetchBoard("default"))).toEqual(before)
      expect(forgejo.issue("acme", "api", 6)).toBeUndefined()
    },
  )

  /**
   * A move on Other (`goneOther`) of the New api#3 to the top of Review, sent before the page knew
   * Other gone, whose answer was lost (`lost`): a gateway answered 502 before the request reached
   * the worker; or the worker opened Other, then waited on Forgejo's write while a gateway gave up
   * on it, and makes that write once someone deleted Other and a read of the default board and
   * plan, sent since the page knew, listed api#3 in Todo, since the server opens a move's board
   * once, before its first Forgejo write. Then, as in `LOST_ON_GONE`, the member estimates api#3,
   * moves api#1 to the top of Review, and drops a card beside api#1 on the default `view`, and the
   * estimate is refused. The page cannot tell the two apart, and the move may apply after any
   * read, so the drop rests on the estimate, which decides the top of Review should the move put
   * api#3 there.
   */
  const READ_SINCE = (["board", "plan"] as const).flatMap((view) =>
    (["a gateway's 502", "a gateway that gave up while Forgejo's write waited"] as const).map(
      (lost) => [view, lost] as const,
    ),
  )

  it.each(READ_SINCE)(
    "keeps a move on Other sent before the page knew Other gone, whose answer was lost, as one that may apply after a read sent since lists its card, so a drop on the default %s beside an end a refused estimate decides should it apply is not sent, with %s",
    async (view, lost) => {
      const waits = deferred()
      const reached = deferred()
      let holding = lost !== "a gateway's 502"
      const { client, other, learnGone } = await goneOther({}, async (method, path) => {
        if (!holding || method === "GET" || !path.startsWith("/api/v1/repos/acme/api/issues/3")) {
          return undefined
        }
        holding = false
        reached.resolve()
        await waits.promise
        return undefined
      })
      client.move(other, toTop("acme/api#3", REVIEW))
      const answer = await (lost === "a gateway's 502"
        ? client.failAtGateway()
        : client.timeOut(reached.promise))
      expect(answer).toMatchObject({ status: "rejected", reason: { status: 502 } })
      await client.landAll()
      await learnGone()
      // A read sent since the page knew Other gone has api#3 in Todo.
      await client.readBoard("default")
      await client.readPlan("default")
      expect(column(client.views().boards.get("default"))).toContain("api#3")
      // The worker that opened Other before its deletion writes the move now, after those reads.
      waits.resolve()
      for (const late of client.lateAnswers) expect((await late).status).toBe(200)
      expect(column(await client.fetchBoard("default"), REVIEW)).toEqual(
        lost === "a gateway's 502" ? [] : ["api#3"],
      )

      const estimate = client.estimate("default", "acme/api#3", 3)
      const top = client.move("default", toTop("acme/api#1", REVIEW))
      if (view === "board") {
        client.drop("default", {
          key: "acme/api#2",
          toColumn: REVIEW,
          afterKey: "acme/api#1",
          beforeKey: null,
        })
      } else {
        client.place("default", {
          key: "acme/api#4",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
        })
      }
      const shown = () =>
        view === "board"
          ? column(client.views().boards.get("default"), REVIEW)
          : backlogOf(client.views().plans.get("default"))
      // The drop shows where the server puts it until the estimate fails, and the plan shows
      // api#3 at the bottom of the backlog while its estimate waits.
      const dropped = view === "board" ? ["api#1", "api#2"] : ["api#1", "api#4", "api#2"]
      expect(shown()).toEqual(view === "board" ? dropped : [...dropped, "api#3"])

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      const ended = await client.step()
      expect(ended).toMatchObject({ status: "rejected", reason: { end: top } })
      const { reason } = ended as { reason: NeighbourNotSaved }
      expect(reason).toBeInstanceOf(NeighbourNotSaved)
      expect(reason.neighbour).toBe(estimate)
      await client.landAll()
      await client.readBoard("default")
      await client.readPlan("default")
      const saved =
        view === "board"
          ? column(await client.fetchBoard("default"), REVIEW)
          : backlogOf(await client.fetchPlan("default"))
      expect(saved).not.toContain(view === "board" ? "api#2" : "api#4")
      expect(shown()).toEqual(saved)
    },
  )
})

describe("a drop beside an issue whose repository was renamed while the drop waits", () => {
  it("shows the drop where the server takes it once a sprint deletion on its way answers the neighbour under its new name, while the read the drop saw still lists the old", async () => {
    const { client, ok, order, forgejo } = await session([
      repo(
        "api",
        API,
        [1, 2, 3].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
    ])
    await order(["acme/api#2", "acme/web#9", "acme/api#1", "acme/api#3"])
    const added: unknown = await ok("/api/sprints", { org: "acme", board: "default", ...FIELDS })
    const { sprint } = added as { sprint: Sprint }
    // web#9 goes to the empty sprint, which keeps its rank.
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "web",
      number: 9,
      repoId: WEB,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint.id,
      place: BOTTOM_END,
    })
    const read = await client.readPlan("default")
    const rankOf = (plan: Plan | ShownPlan | undefined, key: string) =>
      plan?.items.find((item) => item.key === key)?.plan?.rank
    expect(backlogOf(read)).toEqual(["api#2", "api#1", "api#3"])
    // Offline, on the Plan page, ada deletes the sprint, which returns web#9 to the backlog at its
    // rank, and drops api#3 between web#9 and api#1.
    client.changeSprint("default", sprint.id, "SprintDelete")
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#2",
      "web#9",
      "api#1",
      "api#3",
    ])
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
    })
    expect(backlogOf(client.views().plans.get("default"))).toEqual([
      "api#2",
      "web#9",
      "api#3",
      "api#1",
    ])

    // web is renamed site before the deletion is saved, whose answer names the issue site#9.
    forgejo.renameRepo("acme", "web", "site")
    expect(await client.step()).toMatchObject(fulfilled)
    // The page keeps the read the drop was made on, which lists the issue under its old name.
    const kept = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(kept?.items.map((item) => item.key)).toContain("acme/web#9")
    // The server takes a neighbour under the name its repository had, which Forgejo redirects, so
    // it takes the drop: api#3 shows between them, where the placement on its way puts it.
    const shown = client.views()
    expect(shown.placedBy.get("acme/api#3")).toBeDefined()
    expect(backlogOf(shown.plans.get("default"))).toEqual(["api#2", "api#3", "api#1"])

    expect(await client.step()).toMatchObject(fulfilled)
    const server = await client.fetchPlan("default")
    const ranks = [
      rankOf(read, "acme/web#9"),
      rankOf(server, "acme/api#3"),
      rankOf(read, "acme/api#1"),
    ]
    expect(new Set(ranks).size).toBe(3)
    expect([...ranks].sort()).toEqual(ranks)
    expect(backlogOf(server)).toEqual(["api#2", "api#3", "api#1"])
  })

  it("shows the drop where the server takes it once a read names the neighbour's repository by its new name, though the drop kept the neighbour as it saw it and that read lists none of its issues", async () => {
    const { client, ok, order, forgejo, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2, 3].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
    ])
    await order(["acme/api#2", "acme/web#9", "acme/api#1", "acme/api#3"])
    const read = await client.readPlan("default")
    const rankOf = (plan: Plan | ShownPlan | undefined, key: string) =>
      plan?.items.find((item) => item.key === key)?.plan?.rank
    // Offline, on the Plan page, api#3 goes between web#9 and api#1; then someone takes web off the
    // board, and the page reads its plan again, so no read lists web#9: the drop keeps it as it saw
    // it, and the server reads it wherever its repository is.
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
    })
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: read.board.version,
      name: read.board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan("default")
    expect(backlogOf(client.views().plans.get("default"))).toEqual(["api#2", "api#3", "api#1"])

    // web is renamed site, and the page reads board B, over api and site with Todo hidden, which
    // lists no issue of site but reads the name.
    forgejo.renameRepo("acme", "web", "site")
    const b = await boardOver("B", ["api", "site"], ["todo"])
    const other = await client.readBoard(b)
    expect(other.readRepos).toContainEqual({ repo: "site", repoId: WEB })
    expect(other.cards.filter((card) => card.repoId === WEB)).toEqual([])
    // The server takes a neighbour under the name its repository had, which Forgejo redirects, so
    // it takes the drop: api#3 shows between them, where the placement on its way puts it.
    const shown = client.views()
    expect(shown.placedBy.get("acme/api#3")).toBeDefined()
    expect(backlogOf(shown.plans.get("default"))).toEqual(["api#2", "api#3", "api#1"])

    expect(await client.step()).toMatchObject(fulfilled)
    const server = await client.fetchPlan("default")
    const ranks = [
      rankOf(read, "acme/web#9"),
      rankOf(server, "acme/api#3"),
      rankOf(read, "acme/api#1"),
    ]
    expect(new Set(ranks).size).toBe(3)
    expect([...ranks].sort()).toEqual(ranks)
    expect(backlogOf(server)).toEqual(["api#2", "api#3", "api#1"])
  })
})

describe("a plan of an issue whose repository was renamed away while another took its name", () => {
  it.each([
    ["while a drop beside it waits", true],
    ["with no write beside it", false],
  ] as const)(
    "ranks an estimate of the replacement after it, as the server does, %s",
    async (_, dropped) => {
      const { client, seed, forgejo, boardOver } = await session([
        repo(
          "api",
          API,
          [1, 2, 3].map((n) => issue("api", n)),
        ),
        repo("web", WEB, [issue("web", 9)]),
        repo("site", NEXT, [issue("site", 9)]),
      ])
      await seed(API, 1, "a1")
      await seed(API, 3, "a3")
      await seed(WEB, 9, "a9")
      const rankOf = (plan: Plan | ShownPlan | undefined, key: string) =>
        plan?.items.find((item) => item.key === key)?.plan?.rank
      const shown = () => client.views().plans.get("default")
      expect(backlogOf(await client.readPlan("default"))).toEqual(["api#1", "api#3", "web#9"])
      // Offline, on the Plan page, ada drops api#2 between api#3 and web#9.
      if (dropped) {
        client.place("default", {
          key: "acme/api#2",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/web#9" },
        })
        expect(backlogOf(shown())).toEqual(["api#1", "api#3", "api#2", "web#9"])
      }

      // web is renamed legacy, which the board does not read, and site takes the name web; the plan's
      // next read says so, and lists site's issue as web#9, New.
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "site", "web")
      const newer = await client.readPlan("default")
      expect(newer.readRepos).toContainEqual({ repo: "web", repoId: NEXT })
      expect(newer.items.find((item) => item.key === "acme/web#9")).toMatchObject({
        repoId: NEXT,
        plan: null,
      })
      // The server takes no neighbour by a name its repository no longer has, so the drop shows
      // nowhere; the issue renamed away keeps its plan at a9 all the same.
      expect(backlogOf(shown())).toEqual(["api#1", "api#3"])
      // ada estimates the replacement, which the server plans after every plan of the organization.
      client.estimate("default", "acme/web#9", 3)
      expect(backlogOf(shown())).toEqual(["api#1", "api#3", "web#9"])
      const projected = rankOf(shown(), "acme/web#9")

      if (dropped) {
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { code: "neighbour_moved" },
        })
      }
      expect(await client.step()).toMatchObject(fulfilled)
      const server = await client.fetchPlan(await boardOver("All", ["api", "legacy", "web"]))
      const saved = rankOf(server, "acme/web#9")
      // The plans each rank sorts after, among every other plan the server has.
      const below = (rank: string | undefined) =>
        server.items
          .filter((item) => item.key !== "acme/web#9" && item.plan !== null)
          .filter((item) => rank !== undefined && (item.plan?.rank ?? "") < rank)
          .map((item) => short(item.key))
      expect(rankOf(server, "acme/legacy#9")).toBe("a9")
      expect(below(saved)).toEqual(["api#1", "api#3", "legacy#9"])
      expect(below(projected)).toEqual(below(saved))
    },
  )
})

describe("a write on its way that names its issue by a name its repository no longer has", () => {
  // web is renamed site, or renamed legacy while next takes the name web; board B reads the
  // repository by the name it has now, and its issue under it.
  const LOSSES = {
    renamed: { name: "site", over: ["api", "site"], code: "off_board", createCode: "off_board" },
    taken: {
      name: "legacy",
      over: ["api", "legacy", "web"],
      code: "issue_replaced",
      createCode: "repo_replaced",
    },
  } as const
  type Loss = keyof typeof LOSSES

  /** Before ada's writes: api#1 and api#3 planned, web#9 New, and an open epic. */
  const setUp = async () => {
    const all = await session([
      repo(
        "api",
        API,
        [1, 2, 3].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
      repo("next", NEXT, [issue("next", 9)]),
    ])
    await all.seed(API, 1, "a1")
    await all.seed(API, 3, "a3")
    const added = (await all.ok("/api/epics", { org: "acme", title: "Checkout" })) as unknown
    const { epic } = added as EpicResult
    await all.client.readBoard("default")
    await all.client.readPlan("default")
    /** Loses web the name, and reads board B, which reads the repository by its name now. */
    const lose = async (loss: Loss) => {
      if (loss === "renamed") all.forgejo.renameRepo("acme", "web", "site")
      else {
        all.forgejo.renameRepo("acme", "web", "legacy")
        all.forgejo.renameRepo("acme", "next", "web")
      }
      const { name, over } = LOSSES[loss]
      const b = await all.boardOver("B", over)
      await all.client.readBoard(b)
      expect((await all.client.readPlan(b)).readRepos).toContainEqual({ repo: name, repoId: WEB })
      return b
    }
    return { ...all, epic, lose }
  }

  /** The plan of an issue a plan shows, but its rank, which a projection only guesses. */
  const fieldsOf = (plan: Plan | ShownPlan | undefined, key: string) => {
    const planned = plan?.items.find((item) => item.key === key)?.plan
    return planned == null
      ? planned
      : { sprint: planned.sprint, points: planned.points, epic: planned.epic?.id ?? null }
  }

  it.each(
    (
      [
        ["an estimate", "estimate"],
        ["an epic choice", "epic"],
        ["a placement", "placement"],
        ["a move", "move"],
      ] as const
    ).flatMap(([label, kind]) =>
      (["renamed", "taken"] as const).map((loss) => [label, loss, kind] as const),
    ),
  )(
    "shows %s made by the old name nowhere and gives it no rank, as the server refuses it, once the repository was %s",
    async (_, loss, kind) => {
      const { client, epic, lose } = await setUp()
      // Offline, ada writes web#9, New, by its name.
      if (kind === "estimate") client.estimate("default", "acme/web#9", 3)
      else if (kind === "epic") {
        client.chooseEpic("default", "acme/web#9", { id: epic.id, title: epic.title })
      } else if (kind === "placement") {
        client.place("default", { key: "acme/web#9", toSprint: null, target: BOTTOM_END })
      } else client.move("default", toTop("acme/web#9", REVIEW))
      const made = client.views()
      if (kind === "move") expect(layout(made.boards.get("default"))[REVIEW]).toEqual(["web#9"])
      else expect(backlogOf(made.plans.get("default"))).toEqual(["api#1", "api#3", "web#9"])

      // The repository loses the name web before the write's turn comes, and stays so.
      const b = await lose(loss)
      const { name, code } = LOSSES[loss]
      const key = `acme/${name}#9`
      // The request names web#9, which the server refuses, so the issue stays New where it is, and
      // no write on its way gave it a rank.
      const views = client.views()
      expect(fieldsOf(views.plans.get(b), key)).toBeNull()
      expect(backlogOf(views.plans.get(b))).toEqual(["api#1", "api#3"])
      expect(layout(views.boards.get(b))[REVIEW]).toEqual([])
      expect(views.placedBy.get(key)).toBeUndefined()

      // ada estimates it by its name now, which the server takes, giving the issue its first plan.
      const estimate = client.estimate(b, key, 5)
      const shown = client.views()
      expect(shown.movesNone.has(estimate)).toBe(false)
      expect(shown.placedBy.get(key)?.rank).toBe(estimate)
      const projected = {
        backlog: backlogOf(shown.plans.get(b)),
        layout: layout(shown.boards.get(b)),
        fields: fieldsOf(shown.plans.get(b), key),
      }
      expect(projected.backlog).toEqual(["api#1", "api#3", `${name}#9`])

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 409, code },
      })
      expect(await client.step()).toMatchObject(fulfilled)
      const server = await client.fetchPlan(b)
      expect({
        backlog: backlogOf(server),
        layout: layout(await client.fetchBoard(b)),
        fields: fieldsOf(server, key),
      }).toEqual(projected)
      expect(projected.fields).toEqual({ sprint: null, points: 5, epic: null })
    },
  )

  it.each(["renamed", "taken"] as const)(
    "shows a new issue made in the repository by its old name on no board, as the server makes none, once the repository was %s",
    async (loss) => {
      const { client, forgejo, lose } = await setUp()
      // Offline, ada makes a new issue in web on the default board.
      client.create("default", { repo: "web", repoId: WEB, title: "Made on web", column: "todo" })
      const isNew = (card: ShownCard) => card.repoId === null
      expect(client.views().boards.get("default")?.cards.filter(isNew)).toHaveLength(1)

      const b = await lose(loss)
      // The request names web, which the server refuses, so the new issue shows on no board.
      const views = client.views()
      expect([...views.boards.values()].flatMap((board) => board.cards.filter(isNew))).toEqual([])
      const projected = column(views.boards.get(b))

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 409, code: LOSSES[loss].createCode },
      })
      expect(column(await client.fetchBoard(b))).toEqual(projected)
      const issues = (repoName: string) =>
        forgejo.repo("acme", repoName).issues.map((each) => each.number)
      expect(issues(LOSSES[loss].name)).toEqual([9])
      if (loss === "taken") expect(issues("web")).toEqual([9])
    },
  )
})

describe("a drop's copy of an issue older than the plan the page knows of it", () => {
  const rankOf = (plan: Plan | ShownPlan | undefined, key: string) =>
    plan?.items.find((item) => item.key === key)?.plan?.rank
  /** The keys of the plans of `server` that sort below `rank`, but `key`'s own. */
  const below = (server: Plan, key: string, rank: string | undefined) =>
    server.items
      .filter((item) => item.key !== key && item.plan !== null)
      .filter((item) => rank !== undefined && (item.plan?.rank ?? "") < rank)
      .map((item) => short(item.key))

  it("ranks an estimate of the issue that took its name after the newer plan, as the server does", async () => {
    const { client, seed, forgejo, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
      repo("next", NEXT, [issue("next", 9)]),
    ])
    await seed(API, 1, "a1")
    await seed(WEB, 9, "a3")
    const shown = () => client.views().plans.get("default")
    expect(backlogOf(await client.readPlan("default"))).toEqual(["api#1", "web#9"])
    // Offline, on the Plan page, ada drops api#2 between api#1 and web#9, which the drop keeps at
    // a3.
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
    })
    // Someone moves web#9 to a9, and the page reads the plan at that newer revision.
    await seed(WEB, 9, "a9")
    expect(rankOf(await client.readPlan("default"), "acme/web#9")).toBe("a9")
    // web is renamed legacy, which the board does not read, and next takes the name web; the
    // plan's next read replaces that one and lists next's issue as web#9, New, so only the drop's
    // copy at a3 and the session's newest plans, at a9, have web's issue.
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const replaced = await client.readPlan("default")
    expect(replaced.items.find((item) => item.key === "acme/web#9")).toMatchObject({
      repoId: NEXT,
      plan: null,
    })
    expect(replaced.items.filter((item) => item.repoId === WEB)).toEqual([])
    // ada estimates the replacement, which the server plans after every plan of the organization.
    client.estimate("default", "acme/web#9", 3)
    expect(backlogOf(shown())).toEqual(["api#1", "web#9"])
    const projected = rankOf(shown(), "acme/web#9")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "neighbour_moved" },
    })
    expect(await client.step()).toMatchObject(fulfilled)
    const server = await client.fetchPlan(await boardOver("All", ["api", "legacy", "web"]))
    expect(rankOf(server, "acme/legacy#9")).toBe("a9")
    const saved = rankOf(server, "acme/web#9")
    expect(below(server, "acme/web#9", saved)).toEqual(["api#1", "legacy#9"])
    expect(below(server, "acme/web#9", projected)).toEqual(below(server, "acme/web#9", saved))
  })

  it("puts a drop at the end of a list after an issue that took the copy's rank since, as the server does", async () => {
    const { client, seed, ok, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
    ])
    await seed(API, 1, "a1")
    await seed(WEB, 9, "a3")
    const shown = () => client.views().plans.get("default")
    const read = await client.readPlan("default")
    expect(backlogOf(read)).toEqual(["api#1", "web#9"])
    // Offline, on the Plan page, ada drops api#2 between api#1 and web#9, which the drop keeps at
    // a3.
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
    })
    // Someone moves web#9 to a9 and api#3 to a3, and the page reads the plan.
    await seed(WEB, 9, "a9")
    await seed(API, 3, "a3")
    expect(backlogOf(await client.readPlan("default"))).toEqual(["api#1", "api#3", "web#9"])
    expect(backlogOf(shown())).toEqual(["api#1", "api#2", "api#3", "web#9"])
    // Someone takes web off the board, and the page reads the plan again, which lists no issue of
    // web: the drop keeps web#9 as it saw it, at a3, though the page knows it at a9.
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: read.board.version,
      name: read.board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan("default")
    expect(backlogOf(shown())).toEqual(["api#1", "api#2", "api#3"])
    // ada drags the New api#4 to the bottom of the backlog: the server puts it after api#3, before
    // web#9 at a9, the next plan of the organization.
    client.place("default", { key: "acme/api#4", toSprint: null, target: BOTTOM_END })
    expect(backlogOf(shown())).toEqual(["api#1", "api#2", "api#3", "api#4"])
    const projected = rankOf(shown(), "acme/api#4")

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlogOf(shown()))
    const server = await client.fetchPlan(await boardOver("All", ["api", "web"]))
    const saved = rankOf(server, "acme/api#4")
    expect(below(server, "acme/api#4", saved)).toEqual(["api#1", "api#2", "api#3"])
    expect(below(server, "acme/api#4", projected)).toEqual(below(server, "acme/api#4", saved))
  })

  it("shows nowhere a drop into the backlog beside an issue an estimate on its way was to plan, once the page knows someone put the issue in a sprint, as the server refuses it", async () => {
    const { client, seed, ok, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
    ])
    await seed(API, 1, "a1")
    const { sprint } = (await ok("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
    })) as unknown as { sprint: Sprint }
    const shown = () => client.views().plans.get("default")
    const read = await client.readPlan("default")
    expect(backlogOf(read)).toEqual(["api#1"])
    // Offline, on the Plan page, ada estimates the New web#9, which the server plans after every
    // other, and drops api#2 between api#1 and web#9, which the drop keeps New, as the read had it.
    const estimate = client.estimate("default", "acme/web#9", 3)
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
    })
    expect(backlogOf(shown())).toEqual(["api#1", "api#2", "web#9"])
    // Someone puts web#9 in the sprint, and the page reads the plan; then someone takes web off the
    // board, and the page reads it again, which lists no issue of web.
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "web",
      number: 9,
      repoId: WEB,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint.id,
      place: BOTTOM_END,
    })
    const inSprint = await client.readPlan("default")
    expect(inSprint.items.find((item) => item.key === "acme/web#9")?.plan?.sprint).toBe(sprint.id)
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: read.board.version,
      name: read.board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan("default")
    // The server keeps web#9's one plan, in the sprint, and the estimate only sets its points, so
    // the drop into the backlog beside it shows nowhere.
    const views = client.views()
    expect(backlogOf(views.plans.get("default"))).toEqual(["api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
    expect(views.movesNone.has(estimate)).toBe(true)

    expect(await client.settle()).toMatchObject([
      fulfilled,
      { status: "rejected", reason: { code: "neighbour_moved" } },
    ])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlogOf(shown()))
    const server = await client.fetchPlan(await boardOver("All", ["api", "web"]))
    expect(server.items.find((item) => item.key === "acme/web#9")?.plan).toMatchObject({
      sprint: sprint.id,
      points: 3,
    })
  })

  it("shows nowhere a drop whose copy of a neighbour is older than the plan another drop kept of it, once that plan puts the neighbours out of order, as the server refuses it", async () => {
    const { client, seed, ok, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)),
      ),
      repo("web", WEB, [issue("web", 9)]),
    ])
    await seed(WEB, 9, "a3")
    await seed(API, 1, "a5")
    await seed(API, 4, "a9")
    const shown = () => client.views().plans.get("default")
    const read = await client.readPlan("default")
    expect(backlogOf(read)).toEqual(["web#9", "api#1", "api#4"])
    // Offline, on the Plan page, ada drops api#2 between web#9 and api#1, which the drop keeps at
    // a3.
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
    })
    expect(backlogOf(shown())).toEqual(["web#9", "api#2", "api#1", "api#4"])
    // Someone moves web#9 to a7, below api#1, and the page reads the plan at that newer revision,
    // so the drop shows nowhere.
    await seed(WEB, 9, "a7")
    expect(backlogOf(await client.readPlan("default"))).toEqual(["api#1", "web#9", "api#4"])
    expect(backlogOf(shown())).toEqual(["api#1", "web#9", "api#4"])
    // ada drops api#3 between web#9 and api#4, which this drop keeps at a7.
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#4" },
    })
    expect(backlogOf(shown())).toEqual(["api#1", "web#9", "api#3", "api#4"])
    // Someone takes web off the board, and the page reads the plan again, which lists no issue of
    // web: the first drop keeps web#9 at a3, and the second at a7.
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: read.board.version,
      name: read.board.name,
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await client.readPlan("default")
    // The server reads web#9's one plan, at a7, when each drop comes: the first drop's neighbours
    // are out of order, so it saves nothing, and the second goes between a7 and a9.
    const views = client.views()
    expect(backlogOf(views.plans.get("default"))).toEqual(["api#1", "api#3", "api#4"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
    const projected = rankOf(shown(), "acme/api#3")

    expect(await client.settle()).toMatchObject([
      { status: "rejected", reason: { code: "neighbour_moved" } },
      fulfilled,
    ])
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(backlogOf(shown()))
    const server = await client.fetchPlan(await boardOver("All", ["api", "web"]))
    expect(rankOf(server, "acme/api#2")).toBeUndefined()
    const saved = rankOf(server, "acme/api#3")
    expect(below(server, "acme/api#3", saved)).toEqual(["api#1", "web#9"])
    expect(below(server, "acme/api#3", projected)).toEqual(below(server, "acme/api#3", saved))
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

  it("is not sent beside a card whose move to an end of a column came after that move", async () => {
    const { client, order, refusePlacement } = await session([
      repo("api", API, [1, 2, 3, 4].map((n) => issue("api", n)).concat(issue("api", 8, REVIEW))),
    ])
    await order(["acme/api#1", "acme/api#2", "acme/api#3", "acme/api#4", "acme/api#8"])
    await client.readBoard("default")
    // Offline: api#1 goes below api#8 in Review, then api#3 to the top of Review, directly above
    // api#8, then api#4 between api#3 and api#8.
    const first = client.drop("default", {
      key: "acme/api#1",
      toColumn: REVIEW,
      afterKey: "acme/api#8",
      beforeKey: null,
    })
    const toEnd = client.move("default", toTop("acme/api#3", REVIEW))
    client.drop("default", {
      key: "acme/api#4",
      toColumn: REVIEW,
      afterKey: "acme/api#3",
      beforeKey: "acme/api#8",
    })
    expect(column(client.views().boards.get("default"), REVIEW)).toEqual([
      "api#3",
      "api#4",
      "api#8",
      "api#1",
    ])

    refusePlacement()
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { orderSaved: false } })
    // api#1 is in Review at the rank it had, the top, so api#3 goes directly above it, and api#4
    // would land between api#3 and api#1.
    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { orderSaved: true } })
    const skipped = await client.step()
    expect(skipped).toMatchObject({
      status: "rejected",
      reason: { neighbour: first, outcome: "unplaced", end: toEnd, own: false },
    })
    expect(notSavedBeside((skipped as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#3, whose place at the end of its column depended on the move of api#1, which was saved without its place in the column.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/board/move", "/api/board/move"])
    expect(layout(await client.fetchBoard("default"))).toEqual({
      todo: ["api#2", "api#4"],
      [REVIEW]: ["api#3", "api#1", "api#8"],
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

    // api#3's move goes, which stops the plan's read, whose answer predates it, and is stored.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.reading()).toEqual([])
    expect(column(client.views().boards.get("default"))).toEqual(seen)
    // The last write's end reads the plan again, which then lands.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.reading()).toEqual([{ kind: "plan", board: "default" }])
    await client.land({ kind: "plan", board: "default" })
    expect(column(client.views().boards.get("default"))).toEqual(seen)
    expect(backlogOf(client.views().plans.get("default"))).toEqual(seen)
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(seen)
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

describe("a move on its way whose card a newer read shows in another column", () => {
  /**
   * api#1, api#2, and api#4 in Todo and api#3 in Review, in the backlog in that order, read on the
   * board. Offline, on the board, api#4 goes to the top of Todo, which keeps the writes after it
   * waiting.
   */
  const queuedBehindAnother = async () => {
    const { client, order, forgejo } = await session([
      repo("api", API, [1, 2, 4].map((n) => issue("api", n)).concat(issue("api", 3, REVIEW))),
    ])
    await order([1, 2, 3, 4].map((n) => `acme/api#${n}`))
    await client.readBoard("default")
    client.move("default", toTop("acme/api#4", "todo"))
    return { client, forgejo }
  }

  it("shows nowhere, nor a drop beside its card, once a read after someone closed the card shows it in Done", async () => {
    const { client, forgejo } = await queuedBehindAnother()
    // Then api#1 goes to the top of Review, directly above api#3, and api#2 between them.
    const moved = client.move("default", toTop("acme/api#1", REVIEW))
    client.drop("default", {
      key: "acme/api#2",
      toColumn: REVIEW,
      afterKey: "acme/api#1",
      beforeKey: "acme/api#3",
    })
    expect(layout(client.views().boards.get("default"))).toEqual({
      todo: ["api#4"],
      [REVIEW]: ["api#1", "api#2", "api#3"],
    })
    // Someone closes api#1. The first move ends with Tabulo's 502, which may follow a save, so the
    // board is read again before the next write goes, and the read lists api#1 in Done.
    const closed = forgejo.issue("acme", "api", 1)
    if (closed === undefined) throw new Error("acme/api#1 is not in the fake")
    Object.assign(closed, {
      state: "closed",
      closed_at: "2026-11-07T08:00:00Z",
      updated_at: "2026-11-07T08:00:00Z",
    })
    expect(await client.fail()).toMatchObject({ status: "rejected" })

    // The move names Todo, where the server no longer finds the card, so it refuses it, and the
    // drop beside it waits on it.
    const shown = client.views().boards.get("default")
    const seen = { todo: ["api#2", "api#4"], [REVIEW]: ["api#3"] }
    expect(layout(shown)).toEqual(seen)
    expect(column(shown, "done")).toEqual(["api#1"])
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
    expect(client.sent[0]?.body).toMatchObject({ number: 1, fromColumn: "todo" })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: moved, outcome: "failed" },
    })
    expect(client.sent).toHaveLength(1)
    const saved = await client.fetchBoard("default")
    expect(layout(saved)).toEqual(seen)
    expect(column(saved, "done")).toEqual(["api#1"])
  })

  it("shows a second move of the card from the column the first puts it in, and a drop beside it, as the server takes them", async () => {
    const { client } = await queuedBehindAnother()
    // Then api#1 goes to the empty In progress, which keeps its rank, then to the top of Review,
    // directly above api#3, and api#2 between them.
    client.move("default", toTop("acme/api#1", inProgress.name))
    client.move("default", toTop("acme/api#1", REVIEW))
    client.drop("default", {
      key: "acme/api#2",
      toColumn: REVIEW,
      afterKey: "acme/api#1",
      beforeKey: "acme/api#3",
    })
    // The first move ends with Tabulo's 502, so the board is read again, and still lists api#1 in
    // Todo, where the server finds it when its first move comes.
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    const seen = { todo: ["api#4"], [REVIEW]: ["api#1", "api#2", "api#3"] }
    expect(layout(client.views().boards.get("default"))).toEqual(seen)
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 1, fromColumn: "todo", toColumn: inProgress.name },
      { number: 1, fromColumn: inProgress.name, toColumn: REVIEW },
      { number: 2, fromColumn: "todo", toColumn: REVIEW },
    ])
    expect(layout(await client.fetchBoard("default"))).toEqual(seen)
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

describe("a board whose board and plan reads were made at different times", () => {
  const DAY = 24 * 60 * 60 * 1000

  const addSprint = async (
    ok: (path: string, body: unknown) => Promise<unknown>,
    fields: typeof FIELDS,
    board = "default",
  ) => ((await ok("/api/sprints", { org: "acme", board, ...fields })) as { sprint: Sprint }).sprint

  /** The issues the plan lists in its open sprint `id`, in order. */
  const sprintItems = (plan: ShownPlan | undefined, id: number) =>
    plan === undefined
      ? []
      : (sprintLists(planLists(plan))
          .find((each) => each.sprint.id === id)
          ?.items.map((item) => short(item.key)) ?? [])

  /** Closes acme/api#`number` in Forgejo at `at`, as someone did outside Tabulo. */
  const closeAt = (forgejo: ReturnType<typeof createFakeForgejo>, number: number, at: string) => {
    const closed = forgejo.issue("acme", "api", number)
    if (closed === undefined) throw new Error(`acme/api#${number} is not in the fake`)
    Object.assign(closed, { state: "closed", closed_at: at, updated_at: at })
  }

  /** Puts api#`number`, New, at the bottom of `sprint` on `board`, as someone else did. */
  const putIn = (
    ok: (path: string, body: unknown) => Promise<unknown>,
    board: string,
    number: number,
    sprint: number,
  ) =>
    ok("/api/plan/place", {
      org: "acme",
      board,
      repo: "api",
      number,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: sprint,
      place: BOTTOM_END,
    })

  /**
   * On 7 November, with the 14-day Done window from 24 October at 9:00, api#1, api#2, and api#3
   * are in the backlog in that order, and api#4 is New. The Sprints board, over api too, has an
   * active sprint since 1 October that holds api#1. api#1 closed on 24 October at noon and api#3 on
   * 5 November; api#2 and api#4 are open in Todo. The member read both boards then, and the default
   * board's plan a day later, by whose clock the Done window starts after api#1 closed.
   */
  const agedOut = async () => {
    const { client, ok, forgejo, clock, order, boardOver } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4].map((n) => issue("api", n)),
      ),
    ])
    await order([1, 2, 3].map((n) => `acme/api#${n}`))
    const sprints = await boardOver("Sprints", ["api"])
    const sprint = await addSprint(
      ok,
      { name: "Sprint 1", startsOn: "2026-10-01", endsOn: "2026-11-20" },
      sprints,
    )
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    await putIn(ok, sprints, 1, sprint.id)
    closeAt(forgejo, 1, "2026-10-24T12:00:00Z")
    closeAt(forgejo, 3, "2026-11-05T09:00:00Z")
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#1", "api#3"])
    expect(column(await client.readBoard(sprints), "done")).toEqual(["api#1", "api#3"])
    clock.advance(DAY)
    expect((await client.readPlan("default")).doneSince).toBe("2026-10-25T09:00:00.000Z")
    return { client, sprints }
  }

  it("shows Done by the later window of its board's and its plan's reads, and a move to its top where the server ranks it", async () => {
    const { client, sprints } = await agedOut()
    const done = (board: string) => column(client.views().boards.get(board), "done")
    // The plan's read is newer: api#1 closed before the Done window, so the server's Done no longer
    // holds it, though the Sprints board's active sprint keeps it there.
    expect(done("default")).toEqual(["api#3"])
    // Offline, on the default board, api#2 goes to the top of Done: directly above api#3 when it
    // comes, so after api#1 in the one order.
    client.move("default", toTop("acme/api#2", "done"))
    expect(done("default")).toEqual(["api#2", "api#3"])
    expect(done(sprints)).toEqual(["api#1", "api#2", "api#3"])
    // On the Sprints board, api#4 goes between api#1 and api#2: it rests on the move, which the
    // server saves, so it goes, and lands there.
    client.drop(sprints, {
      key: "acme/api#4",
      toColumn: "done",
      afterKey: "acme/api#1",
      beforeKey: "acme/api#2",
    })
    const seen = ["api#1", "api#4", "api#2", "api#3"]
    expect(done(sprints)).toEqual(seen)
    expect(done("default")).toEqual(["api#4", "api#2", "api#3"])

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent[1]?.body).toMatchObject({
      number: 4,
      place: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    expect(column(await client.fetchBoard(sprints), "done")).toEqual(seen)
    expect(column(await client.fetchBoard("default"), "done")).toEqual(["api#4", "api#2", "api#3"])
  })

  /**
   * api#1, api#2, and api#5 are open in Todo, api#4 is New, and api#3 closed on 15 October, before
   * the Done window. The planned Sprint 1, from 1 October, holds api#1 and api#3, ranked a1 and a3,
   * with api#2 at a2 in the backlog. The member read the plan, which lists the sprint's closed
   * issues from the Done window's start, so not api#3; then someone started the sprint, and the
   * member read the board, which lists api#3 in Done since the sprint's first day.
   */
  const startedSince = async () => {
    const { client, ok, forgejo, seed } = await session([
      repo(
        "api",
        API,
        [1, 2, 3, 4, 5].map((n) => issue("api", n)),
      ),
    ])
    const sprint = await addSprint(ok, {
      name: "Sprint 1",
      startsOn: "2026-10-01",
      endsOn: "2026-11-20",
    })
    await putIn(ok, "default", 1, sprint.id)
    await putIn(ok, "default", 3, sprint.id)
    for (const n of [1, 2, 3]) await seed(API, n, `a${n}`)
    closeAt(forgejo, 3, "2026-10-15T09:00:00Z")
    const plan = await client.readPlan("default")
    expect(sprintItems(plan, sprint.id)).toEqual(["api#1"])
    expect(plan.unlisted[sprint.id]).toBe(1)
    await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: sprint.version })
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#3"])
    return { client, sprint: sprint.id }
  }

  it("lists a sprint that a newer board read shows started by its window, and a placement at its bottom where the server puts it", async () => {
    const { client, sprint } = await startedSince()
    const plan = () => client.views().plans.get("default")
    const todo = () => column(client.views().boards.get("default"))
    // The sprint is active, so the server lists its issues closed since its first day: api#3 too,
    // which only the board's read lists. The plan's read counted api#3 among the sprint's issues
    // it left out, so the page cannot count them.
    expect(sprintItems(plan(), sprint)).toEqual(["api#1", "api#3"])
    const shown = plan()
    expect(shown && sprintIssues(planLists(shown), sprint)).toBeNull()
    // Offline, on the Plan page, api#4 goes to the bottom of the sprint: after api#3, so after
    // api#2 in the one order.
    client.place("default", { key: "acme/api#4", toSprint: sprint, target: BOTTOM_END })
    expect(sprintItems(plan(), sprint)).toEqual(["api#1", "api#3", "api#4"])
    expect(todo()).toEqual(["api#1", "api#2", "api#4", "api#5"])
    // On the board, api#5 goes between api#2 and api#4: it rests on the placement, which the
    // server saves, so it goes, and lands there.
    client.drop("default", {
      key: "acme/api#5",
      toColumn: "todo",
      afterKey: "acme/api#2",
      beforeKey: "acme/api#4",
    })
    const seen = ["api#1", "api#2", "api#5", "api#4"]
    expect(todo()).toEqual(seen)

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    expect(client.sent[1]?.body).toMatchObject({
      number: 5,
      place: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#4" },
    })
    expect(column(await client.fetchBoard("default"))).toEqual(seen)
    expect(sprintItems(await client.fetchPlan("default"), sprint)).toEqual([
      "api#1",
      "api#3",
      "api#4",
    ])
  })

  /**
   * api#1 and api#2 in the backlog in that order, and the active Sprint 1, empty, read on the
   * plan. Offline, on the Plan page, api#2 goes to the bottom of the sprint.
   */
  const placedInActive = async () => {
    const { client, ok, order } = await session([
      repo(
        "api",
        API,
        [1, 2].map((n) => issue("api", n)),
      ),
    ])
    await order(["acme/api#1", "acme/api#2"])
    const added = await addSprint(ok, FIELDS)
    const sprint = (
      (await ok("/api/sprints/start", {
        org: "acme",
        sprint: added.id,
        version: added.version,
      })) as unknown as { sprint: Sprint }
    ).sprint
    await client.readPlan("default")
    client.place("default", { key: "acme/api#2", toSprint: sprint.id, target: BOTTOM_END })
    expect(sprintItems(client.views().plans.get("default"), sprint.id)).toEqual(["api#2"])
    return { client, ok, sprint }
  }

  it("shows nowhere a placement into the active sprint once a newer board read shows the sprint ended", async () => {
    const { client, ok, sprint } = await placedInActive()
    // Someone closes the sprint, and the member reads the board, which has no active sprint.
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: sprint.id,
      version: sprint.version,
      rollover: null,
    })
    expect((await client.readBoard("default")).sprint).toBeNull()
    const plan = client.views().plans.get("default")
    expect(plan?.sprints.map((each) => each.id)).toEqual([])
    expect(backlogOf(plan)).toEqual(["api#1", "api#2"])

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "sprint_closed" },
    })
    expect(backlogOf(await client.fetchPlan("default"))).toEqual(["api#1", "api#2"])
  })

  it("shows a placement into the active sprint that a newer board read shows changed since, and it lands there", async () => {
    const { client, ok, sprint } = await placedInActive()
    // Someone moves the sprint's last day, and the member reads the board, which has it active at
    // its next version.
    await ok("/api/sprints/update", {
      org: "acme",
      sprint: sprint.id,
      version: sprint.version,
      name: sprint.name,
      startsOn: sprint.startsOn,
      endsOn: "2026-11-27",
    })
    expect((await client.readBoard("default")).sprint).toMatchObject({
      id: sprint.id,
      version: sprint.version + 1,
      endsOn: "2026-11-27",
    })
    const plan = client.views().plans.get("default")
    expect(plan?.sprints).toMatchObject([{ id: sprint.id, endsOn: "2026-11-27" }])
    expect(sprintItems(plan, sprint.id)).toEqual(["api#2"])

    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(await client.fetchPlan("default"), sprint.id)).toEqual(["api#2"])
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
