import { env } from "cloudflare:workers"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  type CardMove,
  columnCards,
  isNewIssue,
  readsRepo,
} from "../src/client/board/board-view.ts"
import type { OrgViews } from "../src/client/board/projection.ts"
import {
  MoveSkipped,
  type MoveWrite,
  NeighbourNotSaved,
  type OrgWrite,
  PlaceSkipped,
  type PlaceWrite,
  writtenKey,
} from "../src/client/board/writes.ts"
import { planLists } from "../src/client/plan/plan-view.ts"
import type { Board, BoardCard, Plan } from "../src/shared/api.ts"
import { compareCardOrder, compareRanks } from "../src/shared/card-order.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, backlog, boardIssue, boardRepo, inProgress, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, refusingD1, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient, type Settled, type ViewId } from "./org-client.ts"

// Random boards over random repositories and hidden columns, and a member who makes every kind of
// write the pages make on them (drops, filtered drops, moves to a column's top, Plan placements,
// new issues, Undo, Retry) while the writes wait, reads land, pages close, time passes, and
// someone else re-ranks, moves, and closes issues. The writes go one at a time, saved, failed at the request,
// or with their place refused. Every step is checked against the server: what every board and
// plan shows, which writes are sent, what the server answers them, where each saved write and
// Undo lands, and what each board and plan holds once the writes are done.

/** Starts a run on an empty database, with each read answered at a time of its own. */
const startRun = async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM boards"),
  ])
  // Each read's answer time says which read is newest, so no two may share one.
  let now = Date.UTC(2026, 10, 9, 12)
  vi.spyOn(Date, "now").mockImplementation(() => {
    now += 1
    return now
  })
}

/** Deterministic integers below `n`, from `seed` (mulberry32). */
const randomFrom = (seed: number) => {
  let state = seed >>> 0
  return (n: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}

type Random = ReturnType<typeof randomFrom>

const pick = <A>(random: Random, items: ReadonlyArray<A>): A | undefined =>
  items[random(items.length)]

const REPOS = ["api", "mobile", "web", "docs"] as const
const COLUMNS = ["todo", backlog.name, inProgress.name, review.name, "done"] as const
const STATUS = { [backlog.name]: backlog, [inProgress.name]: inProgress, [review.name]: review }

type Shape = { readonly repos: ReadonlyArray<string>; readonly hidden: ReadonlyArray<string> }

/** The two boards besides the default one: some repositories, and up to two hidden columns. */
const boardShapes = (random: Random): ReadonlyArray<Shape> =>
  ["One", "Two"].map(() => {
    const repos = REPOS.filter(() => random(2) === 0)
    return {
      repos: repos.length === 0 ? [pick(random, REPOS) ?? "web"] : repos,
      hidden: COLUMNS.filter(() => random(4) === 0).slice(0, 2),
    }
  })

const issueIn = (repo: string, number: number, column: string): FakeIssue => {
  const label = STATUS[column]
  return column === "done"
    ? boardIssue(repo, number, { state: "closed", closed_at: "2026-11-05T00:00:00Z" })
    : boardIssue(repo, number, { labels: label === undefined ? [] : [label] })
}

/** Every column of every board, and the backlog and New of every plan, as keys in order. */
const sequences = (views: OrgViews) => {
  const shown = new Map<string, ReadonlyArray<string>>()
  for (const [id, board] of views.boards) {
    for (const column of board.columns) {
      shown.set(
        `board ${id} ${column.key}`,
        columnCards(board.cards, column.key).map((card) => card.key),
      )
    }
  }
  for (const [id, plan] of views.plans) {
    const lists = planLists(plan)
    shown.set(
      `plan ${id} backlog`,
      lists.backlog.map((item) => item.key),
    )
    shown.set(
      `plan ${id} new`,
      lists.fresh.map((item) => item.key),
    )
  }
  return shown
}

type Sequences = ReturnType<typeof sequences>

/**
 * That every column and list shows the same keys in the same order as before, leaving out
 * `except` and keys that no list showed before, with each new issue that `saved` names under the
 * key the server gave it.
 */
const expectUnchanged = (
  before: Sequences,
  after: Sequences,
  except: ReadonlySet<string>,
  saved: ReadonlyMap<string, string>,
  step: string,
) => {
  const known = new Set([...before.values()].flat().map((key) => saved.get(key) ?? key))
  const kept = (keys: ReadonlyArray<string>) =>
    keys.map((key) => saved.get(key) ?? key).filter((key) => !except.has(key) && known.has(key))
  for (const [name, keys] of before) {
    const now = after.get(name)
    if (now !== undefined) expect(kept(now), `${step}: ${name}`).toEqual(kept(keys))
  }
}

/**
 * That every board and plan shows the cards it shares with another in the same order and column.
 */
const expectAgreement = (views: OrgViews, step: string) => {
  const shown = [
    ...[...views.boards].map(([id, board]) => [`board ${id}`, board.cards] as const),
    ...[...views.plans].map(([id, plan]) => [`plan ${id}`, plan.items] as const),
  ]
  const order = (cards: ReadonlyArray<BoardCard>) =>
    cards
      .filter((card) => card.plan !== null)
      .sort(compareCardOrder)
      .map((card) => `${card.key} in ${card.column}`)
  for (const [name, cards] of shown) {
    for (const [otherName, others] of shown) {
      const keys = new Set(others.map((card) => card.key))
      const otherKeys = new Set(cards.map((card) => card.key))
      const mine = order(cards.filter((card) => keys.has(card.key)))
      const theirs = order(others.filter((card) => otherKeys.has(card.key)))
      expect(mine, `${step}: ${name} and ${otherName}`).toEqual(theirs)
    }
  }
}

/** A board's cards by column, in order, with their ranks. */
const boardLayout = (board: Board, except: ReadonlySet<string>) =>
  Object.fromEntries(
    board.columns.map((column) => [
      column.key,
      columnCards(board.cards, column.key)
        .filter((card) => !except.has(card.key))
        .map((card) => `${card.key} ${card.plan?.rank ?? "-"}`),
    ]),
  )

/** A plan's lists, in order, with their ranks. */
const planLayout = (plan: Plan, except: ReadonlySet<string>) => {
  const lists = planLists(plan)
  const keys = (items: ReadonlyArray<BoardCard>) =>
    items
      .filter((item) => !except.has(item.key))
      .map((item) => `${item.key} ${item.plan?.rank ?? "-"}`)
  return { backlog: keys(lists.backlog), fresh: keys(lists.fresh) }
}

/** Where the member saw a write put its issue: the planned issues they saw directly around it. */
type Seen = {
  readonly view: ViewId
  readonly key: string
  readonly above: string | null
  readonly below: string | null
}

/** The planned issues `visible` shows directly around `key` on the board or plan `view`. */
const seenAround = (
  views: OrgViews,
  view: ViewId,
  key: string,
  visible: (card: BoardCard) => boolean,
): Seen | undefined => {
  let shown: ReadonlyArray<BoardCard>
  if (view.kind === "board") {
    const board = views.boards.get(view.board)
    const card = board?.cards.find((each) => each.key === key)
    if (board === undefined || card === undefined) return undefined
    shown = columnCards(board.cards, card.column).filter(
      (each) => each.plan !== null && visible(each),
    )
  } else {
    const plan = views.plans.get(view.board)
    if (plan === undefined) return undefined
    shown = planLists(plan).backlog
  }
  const index = shown.findIndex((each) => each.key === key)
  if (index === -1) return undefined
  return {
    view,
    key,
    above: shown[index - 1]?.key ?? null,
    below: shown[index + 1]?.key ?? null,
  }
}

/** The planned issues of `key`'s column on a board, or the backlog of a plan, as the server has them. */
const savedOrder = async (client: OrgClient, view: ViewId, key: string) => {
  if (view.kind === "plan") {
    return planLists(await client.fetchPlan(view.board)).backlog.map((item) => item.key)
  }
  const board = await client.fetchBoard(view.board)
  const column = board.cards.find((card) => card.key === key)?.column
  return column === undefined
    ? []
    : columnCards(board.cards, column)
        .filter((card) => card.plan !== null)
        .map((card) => card.key)
}

const SEEDS = Array.from({ length: 16 }, (_, index) => index * 7919 + 17)
/** The rolls that make an event of a kind happen, for the events that follow another. */
const ROLL = {
  drop: 5,
  top: 20,
  create: 33,
  undo: 38,
  retry: 42,
  step: 55,
  close: 78,
  land: 85,
  gap: 90,
} as const
const EVENTS = 56
/** Longer than TanStack Query keeps a write that ended, or a read, once no page observes it. */
const LONG_GAP = 10 * 60 * 1000

type EventKind =
  | "drop"
  | "filtered drop"
  | "top"
  | "place"
  | "create"
  | "undo"
  | "undo waited"
  | "retry"
  | "saved"
  | "failed"
  | "place refused"
  | "skipped"
  | "conflict"
  | "open"
  | "open while writing"
  | "refresh"
  | "land"
  | "land while writing"
  | "gap"
  | "foreign"
  | "foreign move"
  | "foreign close"
  | "close"

/** How often each kind of event happened across the suite's seeds. */
const seen = new Map<EventKind, number>()
/** The kinds of the current seed's events, in order, which a failure reports. */
const trace: Array<EventKind> = []
const count = (kind: EventKind) => {
  trace.push(kind)
  seen.set(kind, (seen.get(kind) ?? 0) + 1)
}

const skipped = (reason: unknown) =>
  reason instanceof NeighbourNotSaved ||
  reason instanceof MoveSkipped ||
  reason instanceof PlaceSkipped

/** The key of the issue an ended write made, when it made one. */
const createdKey = (settled: Settled) => {
  if (settled.status !== "fulfilled") return undefined
  const value = settled.value as { readonly card?: BoardCard; readonly undo?: unknown }
  return value.card !== undefined && !("undo" in value) ? value.card.key : undefined
}

/** Whether an ended write saved everything it asked for. */
const fullySaved = (settled: Settled) =>
  settled.status === "fulfilled" &&
  (settled.value as { readonly orderSaved?: boolean }).orderSaved !== false

/** The issues a request names: the one it writes, and the neighbours it names. */
const namedIssues = (body: unknown) => {
  const request = body as {
    readonly org?: string
    readonly repo?: string
    readonly number?: number
    readonly afterKey?: string | null
    readonly beforeKey?: string | null
  }
  return [
    request.number === undefined ? null : `acme/${request.repo}#${request.number}`.toLowerCase(),
    request.afterKey ?? null,
    request.beforeKey ?? null,
  ].filter((key) => key !== null)
}

/**
 * Whether the neighbours a request names fit where it names them in `base`, the boards and plans
 * the write resolved its place from when it was sent: planned, in its column or the backlog, and
 * in order. One that does not fit showed where its card stays, and the server refuses it.
 */
const fitsBase = (write: OrgWrite, body: unknown, base: OrgViews) => {
  const request = body as {
    readonly toColumn?: string
    readonly column?: string
    readonly afterKey?: string | null
    readonly beforeKey?: string | null
  }
  const plan = base.plans.get(write.board)
  const cards =
    write._tag === "Place"
      ? plan === undefined
        ? undefined
        : planLists(plan).backlog
      : base.boards.get(write.board)?.cards
  if (cards === undefined) return true
  const column = request.toColumn ?? request.column
  const find = (key: string | null | undefined) =>
    key == null
      ? null
      : cards.find(
          (card) =>
            card.key === key &&
            card.plan !== null &&
            (column === undefined || card.column === column),
        )
  const after = find(request.afterKey)
  const before = find(request.beforeKey)
  if (after === undefined || before === undefined) return false
  return after === null || before === null || compareCardOrder(after, before) < 0
}

/** The rank a board or plan of `views` shows `key` at, if one shows it with a plan. */
const rankIn = (views: OrgViews, key: string) =>
  [
    ...[...views.boards.values()].flatMap((board) => board.cards),
    ...[...views.plans.values()].flatMap((plan) => plan.items),
  ].find((card) => card.key === key && card.plan !== null)?.plan?.rank

/**
 * Whether `key`, shown at one rank before its write was confirmed (`was`, under `shownKey`) and at
 * another after (`now`), sorts on the other side of an issue of `changed`, at its rank in `base`,
 * the reads the write was ranked among. Someone else changed those issues, and the server ranks
 * the write among where they really are.
 */
const crossesChanged = (
  was: OrgViews,
  now: OrgViews,
  base: OrgViews,
  shownKey: string,
  key: string,
  changed: ReadonlySet<string>,
) => {
  const before = rankIn(was, shownKey)
  const after = rankIn(now, key)
  if (before === undefined || after === undefined) return false
  return [...changed].some((other) => {
    const rank = rankIn(base, other)
    if (rank === undefined) return false
    const side = (mine: string, as: string) =>
      Math.sign(compareRanks({ key: as, rank: mine }, { key: other, rank }))
    return side(before, shownKey) !== side(after, key)
  })
}

/** Where a card was on the server before a move: Undo takes it back there. */
type Was = { readonly column: string; readonly rank: string | null }

const run = async (seed: number) => {
  const random = randomFrom(seed)
  const shapes = boardShapes(random)
  const forgejo = createFakeForgejo({
    orgs: [
      acme(
        REPOS.map((repo) =>
          boardRepo(repo, {
            issues: Array.from({ length: 3 + random(3) }, (_, index) =>
              issueIn(repo, index + 1, pick(random, COLUMNS) ?? "todo"),
            ),
          }),
        ),
      ),
    ],
  })
  const d1 = refusingD1(env.DB)
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock, vars: { DB: d1.db } })
  const cookie = await signIn(call, forgejo)
  const ok = async (path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as { board: { id: string; version: number } }
  }
  await defaultBoardRepos(call, "acme")(cookie, [...REPOS])
  const boards = ["default"]
  for (const [index, shape] of shapes.entries()) {
    const name = `Board ${index + 1}`
    const created = await ok("/api/boards", { org: "acme", name, repos: shape.repos })
    if (shape.hidden.length > 0) {
      await ok("/api/boards/update", {
        org: "acme",
        board: created.board.id,
        version: created.board.version,
        name,
        repos: shape.repos,
        columns: [],
        hidden: shape.hidden,
        dropUnreadable: false,
      })
    }
    boards.push(created.board.id)
  }
  const client = orgClient(call, cookie)
  // Some issues start with a plan, in a random order; the rest are New.
  for (const card of (await client.fetchBoard("default")).cards) {
    if (random(3) === 0) continue
    await ok("/api/board/move", {
      org: "acme",
      repo: card.repo,
      number: card.number,
      fromColumn: card.column,
      toColumn: card.column,
      afterKey: null,
      beforeKey: null,
    })
  }
  const views: ReadonlyArray<ViewId> = boards.flatMap((board) => [
    { kind: "board" as const, board },
    { kind: "plan" as const, board },
  ])
  const sameView = (a: ViewId) => (b: ViewId) => a.kind === b.kind && a.board === b.board
  const unopened = [...views]
  const openView = async (view: ViewId) => {
    unopened.splice(unopened.findIndex(sameView(view)), 1)
    await client.open(view)
  }
  // The default board and plan are open and read; the others open now or later.
  for (const view of views) {
    if (view.board === "default" || random(2) === 0) await openView(view)
  }
  while (client.reading().length > 0) await client.land(client.reading()[0] as ViewId)

  /** Issues someone else changed that no read of the member's has brought. */
  const foreign = new Set<string>()
  /**
   * Issues someone else changed that a read showed gone from where the member's pages had them,
   * so they show nowhere until a read shows where they went.
   */
  const missing = new Set<string>()
  let event = 0
  /** The issue of the member's last write, which the next drop is often made beside. */
  let lastWritten: string | null = null
  /**
   * The rolls of the next events, which often follow an event with one that can go wrong after
   * it: a write's turn and a read landing after a page opened while writes wait, and a move to a
   * column's top or a new issue after a page read what someone else changed.
   */
  const followUps: Array<number> = []
  /** The column a follow-up writes at the top of: where someone else's change took a card from. */
  let followColumn: string | null = null
  /** The board a follow-up writes on, when it matters which. */
  let followBoard: string | null = null
  /** The page a follow-up closes: one whose read brought what someone else changed. */
  let followView: ViewId | null = null
  /** `followColumn` when `columns` has it, once; otherwise a random one of `columns`. */
  const columnFor = (columns: ReadonlyArray<{ readonly key: string }>) => {
    const wanted = followColumn
    followColumn = null
    return wanted !== null && columns.some((each) => each.key === wanted)
      ? wanted
      : pick(random, columns)?.key
  }
  const seenAt = new Map<object, Seen>()
  /** The writes on their way when each write was made, in order. */
  const aheadOf = new Map<OrgWrite, ReadonlyArray<OrgWrite>>()
  /** The event each write was made at, and the last event someone else changed each issue at. */
  const madeAt = new Map<OrgWrite, number>()
  const changedAt = new Map<string, number>()
  /**
   * Whether someone else changed `key` without a read of the member's bringing it, or after the
   * member made `write`, which then rests on where the member saw the issue.
   */
  const changedFor = (write: OrgWrite, key: string) =>
    foreign.has(key) || (changedAt.get(key) ?? -1) >= (madeAt.get(write) ?? event)
  /** The writes that ended without being saved, and those saved without their place. */
  const rejected = new Set<OrgWrite>()
  const unplaced = new Set<OrgWrite>()
  type Offer = {
    readonly board: string
    readonly undo: CardMove
    /** Where the server had the card before the move, unless someone else had changed it. */
    readonly was: Was | undefined
  }
  const offered: Array<Offer> = []
  const undoOf = new Map<OrgWrite, Offer>()
  /** The key each saved new issue got, by the key it showed under before. */
  const saved = new Map<string, string>()
  const failedWrites: Array<MoveWrite | PlaceWrite> = []

  /** Records the writes on their way as `make` makes a write. */
  const made = <W extends OrgWrite | undefined>(make: () => W): W => {
    const ahead = client.queued() as ReadonlyArray<OrgWrite>
    const write = make()
    if (write !== undefined) {
      aheadOf.set(write, ahead)
      madeAt.set(write, event)
    }
    return write
  }

  const madeOn = (
    write: object | undefined,
    view: ViewId,
    key: string,
    show: (card: BoardCard) => boolean = () => true,
  ) => {
    if (write === undefined) return
    const where = seenAround(client.views(), view, key, show)
    if (where !== undefined) seenAt.set(write, where)
  }

  /** The issues a write was dropped beside, which name its place. */
  const besideOf = (write: OrgWrite) => {
    const target =
      write._tag === "Move"
        ? write.cardMove.target
        : write._tag === "Place"
          ? write.placement.target
          : undefined
    return target?._tag === "Between" ? [target.afterKey, target.beforeKey] : []
  }

  /**
   * Why the spec says `write` is not sent: a move after an earlier move of its card, made before
   * it, was not saved; a write dropped beside an issue whose own write, made before it, was not
   * saved or was saved without its place. Undefined when it is sent.
   */
  const notSent = (write: OrgWrite) => {
    const ahead = aheadOf.get(write) ?? []
    if (
      write._tag === "Move" &&
      ahead.some(
        (earlier) =>
          earlier._tag === "Move" &&
          earlier.cardMove.key === write.cardMove.key &&
          rejected.has(earlier),
      )
    ) {
      return MoveSkipped
    }
    const beside = besideOf(write)
    const unsaved = ahead.some(
      (earlier) =>
        (rejected.has(earlier) || unplaced.has(earlier)) && beside.includes(writtenKey(earlier)),
    )
    return unsaved ? NeighbourNotSaved : undefined
  }

  /**
   * Checks a saved write against where the member saw it: after the issue they saw above it and
   * before the one they saw below it. A write dropped beside an issue whose own write was not
   * saved is not sent, so this holds after a failure too.
   */
  const expectWhereSeen = async (write: OrgWrite, key: string) => {
    const where = seenAt.get(write)
    // Someone else may have closed the issue, or moved it to a column the board hides.
    if (where === undefined || foreign.has(key) || missing.has(key)) return
    const order = await savedOrder(client, where.view, key)
    const at = order.indexOf(key)
    const label = `event ${event}: ${key} on ${where.view.kind} ${where.view.board}`
    expect(at, label).not.toBe(-1)
    for (const [seen, side] of [
      [where.above, -1],
      [where.below, 1],
    ] as const) {
      const neighbour = seen === null ? null : (saved.get(seen) ?? seen)
      if (neighbour === null || changedFor(write, neighbour) || !order.includes(neighbour)) {
        continue
      }
      expect(Math.sign(order.indexOf(neighbour) - at), `${label}, ${neighbour}`).toBe(side)
    }
  }

  /**
   * Checks a saved Undo against where the server had the card before the move it undoes: in its
   * column, where its rank then sorts among the planned cards there now, or after every planned
   * card there for a card that had no plan.
   */
  const expectUndone = async (offer: Offer, key: string) => {
    const was = offer.was
    if (was === undefined || foreign.has(key)) return
    const label = `event ${event}: Undo of ${key} on board ${offer.board}`
    const board = await client.fetchBoard(offer.board)
    const planned = columnCards(board.cards, was.column).filter(
      (card) => card.plan !== null && !foreign.has(card.key) && !missing.has(card.key),
    )
    const at = planned.findIndex((card) => card.key === key)
    expect(at, label).not.toBe(-1)
    const rank = was.rank
    const expected =
      rank === null
        ? planned.length - 1
        : planned.filter(
            (card) =>
              card.key !== key &&
              card.plan !== null &&
              compareRanks({ key: card.key, rank: card.plan.rank }, { key, rank }) < 0,
          ).length
    expect(at, label).toBe(expected)
  }

  /**
   * Checks that the server saved a move or new issue beside planned cards of its column only, as
   * it refuses one beside a card that left the column, whoever moved it.
   */
  const expectBesideInColumn = async (write: OrgWrite, body: unknown) => {
    if (write._tag === "Place" || body === undefined) return
    const request = body as {
      readonly toColumn?: string
      readonly column?: string
      readonly afterKey?: string | null
      readonly beforeKey?: string | null
    }
    const cards = (await client.fetchBoard("default")).cards
    for (const key of [request.afterKey, request.beforeKey]) {
      if (key == null) continue
      const card = cards.find((each) => each.key === key)
      expect(card?.column, `event ${event}: ${writtenKey(write)} saved beside ${key}`).toBe(
        request.toColumn ?? request.column,
      )
    }
  }

  /** Where the server has `key` on `board`, unless someone else changed it unread. */
  const serverPlace = async (board: string, key: string): Promise<Was | undefined> => {
    if (foreign.has(key)) return undefined
    const card = (await client.fetchBoard(board)).cards.find((each) => each.key === key)
    return card === undefined ? undefined : { column: card.column, rank: card.plan?.rank ?? null }
  }

  const endTurn = async (how: "step" | "fail" | "refuse") => {
    const write = client.queued()[0] as OrgWrite | undefined
    if (write === undefined) return { settled: undefined, except: null }
    const label = `event ${event}: ${write._tag} of ${writtenKey(write)}`
    const refusal = notSent(write)
    const was =
      write._tag === "Move" && !write.undoing
        ? await serverPlace(write.board, write.cardMove.key)
        : undefined
    const sentBefore = client.sent.length
    const failedBefore = client.failedRequests.length
    const base = client.base()
    const shown = client.views()
    if (how === "refuse") d1.arm()
    const settled = how === "fail" ? await client.fail() : await client.step()
    d1.disarm()
    if (refusal === undefined) {
      const reason = settled.status === "rejected" ? settled.reason : undefined
      expect(reason instanceof NeighbourNotSaved || reason instanceof MoveSkipped, label).toBe(
        false,
      )
    } else {
      expect(settled, label).toMatchObject({ status: "rejected", reason: expect.any(refusal) })
    }
    const created = createdKey(settled)
    if (settled.status === "rejected") {
      rejected.add(write)
      if (skipped(settled.reason)) {
        count("skipped")
        return { settled, except: null }
      }
      // A request goes as the client resolved it from its reads, so the server refuses one only
      // when it names an issue that someone else changed and no read of the member's brought.
      const { reason } = settled
      expect(reason, label).toBeInstanceOf(RequestFailed)
      if (client.failedRequests.length > failedBefore) {
        count("failed")
        expect((reason as RequestFailed).status, label).toBe(502)
        if (write._tag !== "Create") failedWrites.push(write)
        // Often the member clicks Retry on its notice.
        if (random(2) === 0) followUps.push(ROLL.retry)
      } else if (how === "refuse" && write._tag === "Place") {
        // The server answers a placement whose plan it did not store 409, and a move 200.
        count("place refused")
        expect(reason, label).toMatchObject({ status: 409, code: "plan_changed" })
      } else {
        count("conflict")
        const request = client.sent.slice(sentBefore).at(-1)?.body
        expect((reason as RequestFailed).status, `${label}: ${JSON.stringify(request)}`).toBe(409)
        expect(
          namedIssues(request).some((key) => changedFor(write, key)) ||
            !fitsBase(write, request, base),
          `${label}: ${JSON.stringify(request)}`,
        ).toBe(true)
      }
      return { settled, except: null }
    }
    if (!fullySaved(settled)) {
      unplaced.add(write)
      count("place refused")
      return { settled, except: null }
    }
    count("saved")
    if (write._tag === "Create" && created !== undefined) saved.set(write.key, created)
    const request = client.sent.slice(sentBefore).at(-1)?.body
    const besideChanged =
      namedIssues(request).some((key) => changedFor(write, key)) ||
      crossesChanged(
        shown,
        client.views(),
        base,
        writtenKey(write),
        created ?? writtenKey(write),
        new Set([...foreign, ...[...changedAt.keys()].filter((key) => changedFor(write, key))]),
      )
    if (!besideChanged) await expectWhereSeen(write, created ?? writtenKey(write))
    await expectBesideInColumn(write, request)
    const undone = undoOf.get(write)
    if (undone !== undefined && !besideChanged) await expectUndone(undone, writtenKey(write))
    const value = settled.value as {
      readonly request?: { readonly fromColumn: string; readonly toColumn: string }
      readonly undo?: CardMove | null
    }
    if (
      write._tag === "Move" &&
      value.undo != null &&
      value.request?.fromColumn !== value.request?.toColumn
    ) {
      offered.push({ board: write.board, undo: value.undo, was })
      // Often the member clicks Undo on its notice, and the Undo goes.
      if (random(2) === 0) followUps.push(ROLL.undo, ROLL.step)
    }
    // It lands beside that issue as the server has it, and so do the writes on their way beside it.
    return {
      settled,
      except: new Set(
        besideChanged
          ? [
              writtenKey(write),
              created ?? writtenKey(write),
              ...(client.queued() as ReadonlyArray<OrgWrite>).map(writtenKey),
            ]
          : [],
      ),
    }
  }

  /** The cards of a board that a member can pick up: not new issues, which have no number yet. */
  const movable = (cards: ReadonlyArray<BoardCard> = []) =>
    cards.filter((card) => !isNewIssue(card.key))

  /**
   * Where a drop goes among `others`: often directly beside the issue the member wrote last, as a
   * member drags one card below another they just placed, and anywhere otherwise.
   */
  const dropAt = (others: ReadonlyArray<BoardCard>) => {
    const last = others.findIndex((each) => each.key === lastWritten)
    return last !== -1 && random(3) !== 0 ? last + random(2) : random(others.length + 1)
  }

  const dropOn = (board: string, filtered: boolean) => {
    const shown = client.views().boards.get(board)
    const hiddenRepo = pick(random, REPOS)
    const visible = (card: BoardCard) => !filtered || card.repo !== hiddenRepo
    const card = pick(random, movable(shown?.cards).filter(visible))
    const besideLast = shown?.cards.find((each) => each.key === lastWritten)?.column
    const column =
      besideLast !== undefined && random(3) !== 0
        ? besideLast
        : pick(random, shown?.columns ?? [])?.key
    if (shown === undefined || card === undefined || column === undefined) return undefined
    const others = columnCards(shown.cards, column)
      .filter(visible)
      .filter((each) => each.key !== card.key)
    const at = dropAt(others)
    const write = made(() =>
      client.drop(
        board,
        {
          key: card.key,
          toColumn: column,
          afterKey: others[at - 1]?.key ?? null,
          beforeKey: others[at]?.key ?? null,
        },
        visible,
      ),
    )
    madeOn(write, { kind: "board", board }, card.key, visible)
    return write === undefined ? undefined : card.key
  }

  const toTop = (board: string) => {
    const shown = client.views().boards.get(board)
    const column = columnFor(shown?.columns ?? [])
    const card = pick(
      random,
      movable(shown?.cards).filter((each) => each.column !== column),
    )
    if (card === undefined || column === undefined) return undefined
    const write = made(() =>
      client.move(board, {
        key: card.key,
        toColumn: column,
        target: { _tag: "End", end: "top" },
      }),
    )
    madeOn(write, { kind: "board", board }, card.key)
    return card.key
  }

  const placeOn = (board: string) => {
    const plan = client.views().plans.get(board)
    if (plan === undefined) return undefined
    const lists = planLists(plan)
    const item = pick(random, movable([...lists.backlog, ...lists.fresh]))
    if (item === undefined) return undefined
    const choice = random(4)
    const others = lists.backlog.filter((each) => each.key !== item.key)
    const at = dropAt(others)
    try {
      const write = made(() =>
        client.place(board, {
          key: item.key,
          target:
            choice < 2
              ? { _tag: "End", end: choice === 0 ? "top" : "bottom" }
              : {
                  _tag: "Between",
                  afterKey: others[at - 1]?.key ?? null,
                  beforeKey: others[at]?.key ?? null,
                },
        }),
      )
      madeOn(write, { kind: "plan", board }, item.key)
      return item.key
    } catch {
      // The page says the issue did not move, and sends nothing.
      return undefined
    }
  }

  const createOn = (board: string) => {
    const shown = client.views().boards.get(board)
    const column = columnFor((shown?.columns ?? []).filter((each) => each.key !== "done"))
    const repo = pick(random, shown?.board.repos ?? [])
    if (column === undefined || repo === undefined) return undefined
    const write = made(() => client.create(board, { repo, title: `New ${event}`, column }))
    lastWritten = write.key
    madeOn(write, { kind: "board", board }, write.key)
    return column
  }

  /** Whether a later write on its way was dropped beside the issue `write` writes. */
  const restsOn = (write: OrgWrite) =>
    (client.queued() as ReadonlyArray<OrgWrite>).some(
      (later) => later !== write && besideOf(later).includes(writtenKey(write)),
    )

  /**
   * Someone else re-ranks an issue, moves it to another column, or closes it. Then one page of the
   * member's often reads it, when no write or read is on its way.
   */
  const changeElsewhere = async (kind: "foreign" | "foreign move" | "foreign close") => {
    let key: string | undefined
    let repoName = ""
    /** The column the issue was in, where the member's next write often goes. */
    let from: string | null = null
    if (kind === "foreign") {
      const backlogNow = planLists(await client.fetchPlan("default")).backlog
      const item = pick(random, backlogNow)
      const others = backlogNow.filter((each) => each.key !== item?.key)
      // Often to an end, where the member's moves to the top and new issues go.
      const at = [0, 0, others.length, random(others.length + 1)][random(4)] ?? 0
      if (item === undefined) return undefined
      const response = await postJson(call, cookie, "/api/plan/place", {
        org: "acme",
        repo: item.repo,
        number: item.number,
        fromSprint: null,
        toSprint: null,
        afterKey: others[at - 1]?.key ?? null,
        beforeKey: others[at]?.key ?? null,
      })
      if (response.status === 200) {
        key = item.key
        repoName = item.repo
        from = item.column
      }
    } else {
      const board = await client.fetchBoard("default")
      const close = kind === "foreign close"
      const candidates = board.cards.filter((each) => !close || each.column !== "done")
      // Often the first planned card of its column, which the member's next write there names.
      const tops = candidates.filter(
        (each) =>
          each.plan !== null &&
          columnCards(board.cards, each.column).find((other) => other.plan !== null) === each,
      )
      const card = pick(random, random(2) === 0 && tops.length > 0 ? tops : candidates)
      const column = pick(
        random,
        board.columns.filter(
          (each) => each.key !== card?.column && (each.key === "done") === close,
        ),
      )?.key
      if (card === undefined || column === undefined) return undefined
      const planned = columnCards(board.cards, column).filter((each) => each.plan !== null)
      const at = random(planned.length + 1)
      const response = await postJson(call, cookie, "/api/board/move", {
        org: "acme",
        repo: card.repo,
        number: card.number,
        fromColumn: card.column,
        toColumn: column,
        afterKey: planned[at - 1]?.key ?? null,
        beforeKey: planned[at]?.key ?? null,
      })
      if (response.status === 200) {
        key = card.key
        repoName = card.repo
        from = card.column
      }
    }
    if (key === undefined) return undefined
    count(kind)
    changedAt.set(key, event)
    // A read in flight took its answer before the change. While writes wait, a page reads only as
    // it opens.
    const writing = client.waiting().length > 0
    const readable = writing ? unopened : views.filter((each) => !unopened.some(sameView(each)))
    // A plan lists every open issue of its repositories, so its read shows a close as one leaves out.
    const plans = readable.filter((each) => each.kind === "plan")
    const view =
      client.reading().length > 0 || random(4) === 0
        ? undefined
        : pick(random, kind === "foreign close" && plans.length > 0 ? plans : readable)
    if (view === undefined) {
      foreign.add(key)
      if (random(2) === 0) {
        followUps.push(random(2) === 0 ? ROLL.top : ROLL.create)
        followColumn = from
      }
      return key
    }
    if (writing) {
      count("open while writing")
      await openView(view)
    } else {
      await client.refresh(view)
    }
    await client.land(view)
    // A read that lists the issue shows it as it is on every page. One that leaves it out, though
    // it would show it in the column it was in, takes it off every page until a read lists it; one
    // that would not show it there brings nothing.
    const shown = client.views()
    const read = view.kind === "board" ? shown.boards.get(view.board) : shown.plans.get(view.board)
    const cards = read === undefined ? [] : "cards" in read ? read.cards : read.items
    const wouldShow =
      read !== undefined &&
      readsRepo(read, repoName) &&
      ("cards" in read ? read.columns.some((column) => column.key === from) : from !== "done")
    if (!cards.some((card) => card.key === key)) (wouldShow ? missing : foreign).add(key)
    // Often the member then leaves that page for longer than TanStack Query keeps a read that no
    // page shows, while the other pages show what they read before it.
    if (view.board !== "default" && random(2) === 0) {
      followUps.push(ROLL.close, ROLL.gap)
      followView = view
    }
    if (random(4) !== 0) {
      followUps.push(random(2) === 0 ? ROLL.top : ROLL.create)
      followColumn = from
      // The default board shows every column and repository, so it showed the issue there.
      if (missing.has(key)) followBoard = "default"
    }
    return key
  }

  /** Makes one random event happen, and checks what every board and plan shows after it. */
  const happen = async () => {
    event += 1
    const before = sequences(client.views())
    const writing = client.waiting().length > 0
    const forced = followUps.shift()
    const board = (forced === undefined ? null : followBoard) ?? pick(random, boards) ?? "default"
    if (forced !== undefined) followBoard = null
    const roll = forced ?? random(100)
    let except: ReadonlySet<string> | null = new Set()
    const moved = (key: string | undefined, kind: EventKind) => {
      if (key === undefined) return
      count(kind)
      lastWritten = key
      except = new Set([key])
    }
    /** A read landed or a page opened, which may bring what someone else changed. */
    const brought = () => {
      // A write on its way beside an issue someone else changed shows where the server will put
      // it once a read brings the change.
      if (foreign.size === 0) return
      except = new Set((client.queued() as ReadonlyArray<OrgWrite>).map(writtenKey))
    }
    /** The member clicks Undo on a move's notice, often as soon as the move is saved. */
    const undoOne = () => {
      const offer = offered.splice(random(offered.length), 1)[0]
      if (offer === undefined) return
      const queued = client.queued().length
      const outcome = client.undo(offer.board, offer.undo)
      if (outcome === "waited") {
        count("undo waited")
        expect(client.queued(), `event ${event}: Undo waits`).toHaveLength(queued)
        offered.push(offer)
      } else if (outcome === "made") {
        count("undo")
        const write = client.queued().at(-1) as OrgWrite
        aheadOf.set(write, [])
        madeAt.set(write, event)
        undoOf.set(write, offer)
        madeOn(write, { kind: "board", board: offer.board }, offer.undo.key)
        except = new Set([offer.undo.key])
      }
    }
    if (forced === undefined && offered.length > 0 && !writing && random(3) === 0) undoOne()
    else if (roll < 12) moved(dropOn(board, false), "drop")
    else if (roll < 17) moved(dropOn(board, true), "filtered drop")
    else if (roll < 22) {
      moved(toTop(board), "top")
      // Often a card is then dropped beside it.
      if (random(2) === 0) followUps.push(ROLL.drop)
    } else if (roll < 30) moved(placeOn(board), "place")
    else if (roll < 35) {
      const column = createOn(board)
      if (column !== undefined) {
        count("create")
        // Often a card then goes to the top of that column on another board.
        if (random(2) === 0) {
          followUps.push(ROLL.top)
          followColumn = column
        }
      }
    } else if (roll < 41) {
      undoOne()
    } else if (roll < 44) {
      // The member clicks Retry on the notice of a move or placement that failed.
      const write = failedWrites.splice(random(failedWrites.length), 1)[0]
      const key = write === undefined ? undefined : writtenKey(write)
      const view = write?._tag === "Move" ? "board" : "plan"
      const shown =
        write === undefined
          ? undefined
          : view === "board"
            ? client.views().boards.get(write.board)?.cards
            : client.views().plans.get(write.board)?.items
      if (write !== undefined && shown?.some((card) => card.key === key)) {
        try {
          const retried = made(() => client.retry(write))
          madeOn(retried, { kind: view, board: write.board }, writtenKey(write))
          moved(writtenKey(write), "retry")
        } catch {
          // A placement that no longer fits the plan is not made, and the page says so.
        }
      }
    } else if (roll < 74) {
      // The next write goes. One that a later write was dropped beside often fails or has its
      // place refused, since what the later write does then rests on it.
      const next = client.queued()[0] as OrgWrite | undefined
      if (next !== undefined) {
        const rested = restsOn(next)
        // One dropped beside a new issue often fails too: its Retry names the number it got.
        const besideNew = besideOf(next).some((key) => key !== null && isNewIssue(key))
        const how = rested
          ? (["step", "fail", "refuse"] as const)[random(3)]
          : besideNew && random(2) === 0
            ? "fail"
            : roll < 64
              ? "step"
              : roll < 69
                ? "fail"
                : "refuse"
        except = (await endTurn(how ?? "step")).except
        // The member then waits, offline, longer than TanStack Query keeps a write that ended.
        if (rested && random(3) !== 0) followUps.push(ROLL.gap)
      }
    } else if (roll < 78) {
      const view = pick(random, unopened)
      if (view !== undefined) {
        count(writing ? "open while writing" : "open")
        await openView(view)
        brought()
        if (writing && random(2) === 0) followUps.push(ROLL.step, ROLL.land)
      }
    } else if (roll < 80) {
      // The member leaves a page, whose read the others may not have caught up with; opened again,
      // it reads again.
      const wanted = followView
      followView = null
      const open = views.filter(
        (each) => each.board !== "default" && !unopened.some(sameView(each)),
      )
      const view = wanted !== null && open.some(sameView(wanted)) ? wanted : pick(random, open)
      if (view !== undefined) {
        count("close")
        client.close(view)
        unopened.push(view)
      }
    } else if (roll < 84) {
      // A page reads again only while none of the organization's writes is pending.
      const view = pick(
        random,
        views.filter((each) => !unopened.some(sameView(each))),
      )
      if (view !== undefined && !writing) {
        count("refresh")
        await client.refresh(view)
      }
    } else if (roll < 89) {
      const view = pick(random, client.reading())
      if (view !== undefined) {
        count(writing ? "land while writing" : "land")
        await client.land(view)
        brought()
      }
    } else if (roll < 92) {
      // The member waits long enough, offline, for TanStack Query to let go of the writes that
      // ended and that no page observes.
      count("gap")
      client.passTime(LONG_GAP)
    } else {
      const kind = roll < 95 ? "foreign" : roll < 98 ? "foreign move" : "foreign close"
      const key = await changeElsewhere(kind)
      // A write on its way beside the issue shows where the server will put it once a read
      // brings the change.
      if (key !== undefined) {
        except = new Set([key, ...(client.queued() as ReadonlyArray<OrgWrite>).map(writtenKey)])
      }
    }
    const after = client.views()
    expectAgreement(after, `event ${event}`)
    if (except !== null) {
      const exempt = new Set([...except, ...foreign])
      expectUnchanged(before, sequences(after), exempt, saved, `event ${event}`)
    }
  }

  for (let index = 0; index < EVENTS; index += 1) await happen()

  // The member goes online for good: every write goes in turn.
  while (client.queued().length > 0) {
    event += 1
    const before = sequences(client.views())
    const { except } = await endTurn("step")
    expectAgreement(client.views(), `event ${event}`)
    if (except !== null) {
      const exempt = new Set([...except, ...foreign])
      expectUnchanged(before, sequences(client.views()), exempt, saved, `event ${event}`)
    }
  }

  // Once the last write ends, every board and plan holds what the server has, but for issues
  // someone else changed that no read has shown yet; and once the reads land, those too.
  const expectSaved = async (except: ReadonlySet<string>, step: string) => {
    const shown = client.views()
    for (const [id, board] of shown.boards) {
      expect(boardLayout(board, except), `${step}: board ${id}`).toEqual(
        boardLayout(await client.fetchBoard(id), except),
      )
    }
    for (const [id, plan] of shown.plans) {
      expect(planLayout(plan, except), `${step}: plan ${id}`).toEqual(
        planLayout(await client.fetchPlan(id), except),
      )
    }
  }
  await expectSaved(new Set([...foreign, ...missing]), "after the last write")
  // The reads in flight land, and every page reads again within seconds. A page's first read is
  // not started again, so it may have answered before someone else's change.
  const landAll = async () => {
    while (client.reading().length > 0) await client.land(client.reading()[0] as ViewId)
  }
  await landAll()
  for (const view of views.filter((each) => !unopened.some(sameView(each)))) {
    await client.refresh(view)
  }
  await landAll()
  await expectSaved(new Set(), "after the reads")
}

/** How each seed's run ended: undefined when every check held. */
const outcomes = new Map<number, unknown>()

describe("the projection of an organization's writes on their way", () => {
  // The seeds run once, before the tests that report them, so the coverage test needs no other.
  beforeAll(async () => {
    for (const seed of SEEDS) {
      trace.length = 0
      await startRun()
      try {
        await run(seed)
        outcomes.set(seed, undefined)
      } catch (error) {
        if (error instanceof Error) error.message += `\nEvents: ${trace.join(", ")}`
        outcomes.set(seed, error)
      } finally {
        vi.restoreAllMocks()
      }
    }
  }, 120_000)

  it.each(SEEDS)("matches the server at every step (seed %i)", (seed) => {
    const outcome = outcomes.get(seed)
    if (outcome !== undefined) throw outcome
  })

  it("covers different boards and every kind of event across its seeds", () => {
    const shapes = SEEDS.flatMap((seed) => boardShapes(randomFrom(seed)))
    expect(new Set(shapes.map((shape) => shape.repos.join())).size).toBeGreaterThanOrEqual(8)
    expect(new Set(shapes.map((shape) => shape.hidden.join())).size).toBeGreaterThanOrEqual(6)
    const kinds: ReadonlyArray<EventKind> = [
      "drop",
      "filtered drop",
      "top",
      "place",
      "create",
      "undo",
      "undo waited",
      "retry",
      "saved",
      "failed",
      "place refused",
      "skipped",
      "open",
      "open while writing",
      "refresh",
      "land",
      "land while writing",
      "gap",
      "foreign",
      "foreign move",
      "foreign close",
      "close",
    ]
    for (const kind of kinds) expect(seen.get(kind) ?? 0, kind).toBeGreaterThan(0)
  })
})
