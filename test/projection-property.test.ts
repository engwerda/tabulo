import { env } from "cloudflare:workers"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type CardMove, columnCards } from "../src/client/board/board-view.ts"
import type { OrgViews } from "../src/client/board/projection.ts"
import {
  isNewIssue,
  MoveSkipped,
  NeighbourNotSaved,
  type OrgWrite,
  PlaceSkipped,
  writtenKey,
} from "../src/client/board/writes.ts"
import { planLists } from "../src/client/plan/plan-view.ts"
import type { Board, BoardCard, Plan } from "../src/shared/api.ts"
import { compareCardOrder } from "../src/shared/card-order.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, backlog, boardIssue, boardRepo, inProgress, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, refusingD1, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient, type Settled, type ViewId } from "./org-client.ts"

// Random boards over random repositories and hidden columns, and a member who makes every kind of
// write the pages make on them (drops, filtered drops, moves to a column's top, Plan placements,
// new issues, Undo, Retry) while the writes wait, reads land, and someone else re-ranks issues.
// The writes go one at a time, saved, failed, or with their place refused. Every step is checked
// against the server: what every board and plan shows, where each saved write lands, and what
// each board and plan holds once the writes are done.

beforeEach(async () => {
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
})

afterEach(() => {
  vi.restoreAllMocks()
})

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
const EVENTS = 56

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
  | "open"
  | "open while writing"
  | "refresh"
  | "land"
  | "land while writing"
  | "foreign"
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

  /** Issues someone else re-ranked that no read of the member's has brought. */
  const foreign = new Set<string>()
  let event = 0
  /** The issue of the member's last write, which the next drop is often made beside. */
  let lastWritten: string | null = null
  const seenAt = new Map<object, Seen>()
  const offered: Array<{ readonly board: string; readonly undo: CardMove }> = []
  /** The key each saved new issue got, by the key it showed under before. */
  const saved = new Map<string, string>()
  const failedWrites: Array<OrgWrite> = []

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

  /**
   * Checks a saved write against where the member saw it: after the issue they saw above it and
   * before the one they saw below it. A write dropped beside an issue whose own write was not
   * saved is not sent, so this holds after a failure too.
   */
  const expectWhereSeen = async (write: object, key: string) => {
    const where = seenAt.get(write)
    if (where === undefined) return
    const order = await savedOrder(client, where.view, key)
    const at = order.indexOf(key)
    const label = `event ${event}: ${key} on ${where.view.kind} ${where.view.board}`
    expect(at, label).not.toBe(-1)
    for (const [seen, side] of [
      [where.above, -1],
      [where.below, 1],
    ] as const) {
      const neighbour = seen === null ? null : (saved.get(seen) ?? seen)
      if (neighbour === null || foreign.has(neighbour) || !order.includes(neighbour)) continue
      expect(Math.sign(order.indexOf(neighbour) - at), `${label}, ${neighbour}`).toBe(side)
    }
  }

  const endTurn = async (how: "step" | "fail" | "refuse") => {
    const write = client.queued()[0] as OrgWrite | undefined
    if (how === "refuse") d1.arm()
    const settled = how === "fail" ? await client.fail() : await client.step()
    d1.disarm()
    const created = createdKey(settled)
    if (settled.status === "rejected") {
      if (skipped(settled.reason)) count("skipped")
      else count("failed")
      if (how === "fail" && write !== undefined && write._tag !== "Create") {
        failedWrites.push(write)
      }
      return { settled, except: null }
    }
    if (!fullySaved(settled)) {
      count("place refused")
      return { settled, except: null }
    }
    count("saved")
    if (write?._tag === "Create" && created !== undefined) saved.set(write.key, created)
    if (write !== undefined) await expectWhereSeen(write, created ?? writtenKey(write))
    const value = settled.value as {
      readonly request?: { readonly fromColumn: string; readonly toColumn: string }
      readonly undo?: CardMove | null
    }
    if (
      write !== undefined &&
      write._tag === "Move" &&
      value.undo != null &&
      value.request?.fromColumn !== value.request?.toColumn
    ) {
      offered.push({ board: write.board, undo: value.undo })
    }
    return { settled, except: new Set<string>() }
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
    return last !== -1 && random(2) === 0 ? last + random(2) : random(others.length + 1)
  }

  const dropOn = (board: string, filtered: boolean) => {
    const shown = client.views().boards.get(board)
    const hiddenRepo = pick(random, REPOS)
    const visible = (card: BoardCard) => !filtered || card.repo !== hiddenRepo
    const card = pick(random, movable(shown?.cards).filter(visible))
    const besideLast = shown?.cards.find((each) => each.key === lastWritten)?.column
    const column =
      besideLast !== undefined && random(2) === 0
        ? besideLast
        : pick(random, shown?.columns ?? [])?.key
    if (shown === undefined || card === undefined || column === undefined) return undefined
    const others = columnCards(shown.cards, column)
      .filter(visible)
      .filter((each) => each.key !== card.key)
    const at = dropAt(others)
    const write = client.drop(
      board,
      {
        key: card.key,
        toColumn: column,
        afterKey: others[at - 1]?.key ?? null,
        beforeKey: others[at]?.key ?? null,
      },
      visible,
    )
    madeOn(write, { kind: "board", board }, card.key, visible)
    return write === undefined ? undefined : card.key
  }

  const toTop = (board: string) => {
    const shown = client.views().boards.get(board)
    const card = pick(random, movable(shown?.cards))
    const column = pick(random, shown?.columns ?? [])?.key
    if (card === undefined || column === undefined || column === card.column) return undefined
    const write = client.move(board, {
      key: card.key,
      toColumn: column,
      target: { _tag: "End", end: "top" },
    })
    madeOn(write, { kind: "board", board }, card.key)
    return card.key
  }

  const placeOn = (board: string) => {
    const plan = client.views().plans.get(board)
    if (plan === undefined) return undefined
    const lists = planLists(plan)
    const item = pick(random, movable([...lists.backlog, ...lists.fresh]))
    if (item === undefined) return undefined
    const choice = random(3)
    const others = lists.backlog.filter((each) => each.key !== item.key)
    const at = dropAt(others)
    try {
      const write = client.place(board, {
        key: item.key,
        target:
          choice < 2
            ? { _tag: "End", end: choice === 0 ? "top" : "bottom" }
            : {
                _tag: "Between",
                afterKey: others[at - 1]?.key ?? null,
                beforeKey: others[at]?.key ?? null,
              },
      })
      madeOn(write, { kind: "plan", board }, item.key)
      return item.key
    } catch {
      // The page says the issue did not move, and sends nothing.
      return undefined
    }
  }

  const createOn = (board: string) => {
    const shown = client.views().boards.get(board)
    const column = pick(
      random,
      (shown?.columns ?? []).filter((each) => each.key !== "done"),
    )?.key
    const repo = pick(random, shown?.board.repos ?? [])
    if (column === undefined || repo === undefined) return false
    const write = client.create(board, { repo, title: `New ${event}`, column })
    lastWritten = write.key
    madeOn(write, { kind: "board", board }, write.key)
    return true
  }

  /** Makes one random event happen, and checks what every board and plan shows after it. */
  const happen = async () => {
    event += 1
    const before = sequences(client.views())
    const writing = client.waiting().length > 0
    const board = pick(random, boards) ?? "default"
    const roll = random(100)
    let except: ReadonlySet<string> | null = new Set()
    const moved = (key: string | undefined, kind: EventKind) => {
      if (key === undefined) return
      count(kind)
      lastWritten = key
      except = new Set([key])
    }
    if (roll < 16) moved(dropOn(board, false), "drop")
    else if (roll < 22) moved(dropOn(board, true), "filtered drop")
    else if (roll < 27) moved(toTop(board), "top")
    else if (roll < 37) moved(placeOn(board), "place")
    else if (roll < 42) {
      if (createOn(board)) count("create")
    } else if (roll < 48) {
      const offer = offered.splice(random(offered.length), 1)[0]
      if (offer !== undefined) {
        const queued = client.queued().length
        const outcome = client.undo(offer.board, offer.undo)
        if (outcome === "waited") {
          count("undo waited")
          expect(client.queued(), `event ${event}: Undo waits`).toHaveLength(queued)
          offered.push(offer)
        } else if (outcome === "made") {
          count("undo")
          const write = client.queued().at(-1)
          madeOn(write, { kind: "board", board: offer.board }, offer.undo.key)
          except = new Set([offer.undo.key])
        }
      }
    } else if (roll < 52) {
      const write = failedWrites.splice(random(failedWrites.length), 1)[0]
      if (write?._tag === "Move" && client.views().boards.get(write.board) !== undefined) {
        const shown = client.views().boards.get(write.board)
        if (shown?.cards.some((card) => card.key === write.cardMove.key)) {
          const retried = client.move(write.board, write.cardMove)
          madeOn(retried, { kind: "board", board: write.board }, write.cardMove.key)
          moved(write.cardMove.key, "retry")
        }
      }
    } else if (roll < 72) {
      if (client.queued().length > 0) except = (await endTurn("step")).except
    } else if (roll < 76) {
      if (client.queued().length > 0) except = (await endTurn("fail")).except
    } else if (roll < 80) {
      if (client.queued().length > 0) except = (await endTurn("refuse")).except
    } else if (roll < 84) {
      const view = pick(random, unopened)
      if (view !== undefined) {
        count(writing ? "open while writing" : "open")
        await openView(view)
      }
    } else if (roll < 87) {
      // A page that is closed long enough leaves the cache, which keeps an organization's boards
      // and plans while its writes are pending; opened again, it is read for the first time.
      const view = pick(
        random,
        views.filter((each) => each.board !== "default" && !unopened.some(sameView(each))),
      )
      if (view !== undefined && !writing) {
        count("close")
        // The reads in flight land, and the other pages read again meanwhile, as they do every
        // few seconds.
        while (client.reading().length > 0) await client.land(client.reading()[0] as ViewId)
        for (const other of views.filter((each) => !unopened.some(sameView(each)))) {
          if (sameView(view)(other)) continue
          await client.refresh(other)
          await client.land(other)
        }
        client.close(view)
        unopened.push(view)
      }
    } else if (roll < 89) {
      // A page reads again only while none of the organization's writes is pending.
      const view = pick(
        random,
        views.filter((each) => !unopened.some(sameView(each))),
      )
      if (view !== undefined && !writing) {
        count("refresh")
        await client.refresh(view)
      }
    } else if (roll < 94) {
      const view = pick(random, client.reading())
      if (view !== undefined) {
        count(writing ? "land while writing" : "land")
        await client.land(view)
      }
    } else if (!writing && client.reading().length === 0) {
      // Someone else re-ranks an issue, and one page of the member's reads it, so the caches
      // disagree on its rank.
      const backlogNow = planLists(await client.fetchPlan("default")).backlog
      const item = pick(random, backlogNow)
      const others = backlogNow.filter((each) => each.key !== item?.key)
      // Often to an end, where the member's moves to the top and new issues go.
      const at = [0, others.length, random(others.length + 1)][random(3)] ?? 0
      if (item !== undefined) {
        const response = await postJson(call, cookie, "/api/plan/place", {
          org: "acme",
          repo: item.repo,
          number: item.number,
          fromSprint: null,
          toSprint: null,
          afterKey: others[at - 1]?.key ?? null,
          beforeKey: others[at]?.key ?? null,
        })
        const listing = views.filter((view) => {
          const shown = client.views()
          const cards =
            view.kind === "board"
              ? shown.boards.get(view.board)?.cards
              : shown.plans.get(view.board)?.items
          return cards?.some((card) => card.key === item.key) === true
        })
        const view = pick(random, listing)
        if (response.status === 200) {
          count("foreign")
          except = new Set([item.key])
          if (view === undefined) foreign.add(item.key)
          else {
            await client.refresh(view)
            await client.land(view)
          }
        }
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
  // someone else re-ranked that no read has brought yet; and once the reads land, those too.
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
  await expectSaved(foreign, "after the last write")
  while (client.reading().length > 0) await client.land(client.reading()[0] as ViewId)
  await expectSaved(new Set(), "after the reads")
}

describe("the projection of an organization's writes on their way", () => {
  it.each(SEEDS)("matches the server at every step (seed %i)", async (seed) => {
    trace.length = 0
    try {
      await run(seed)
    } catch (error) {
      if (error instanceof Error) error.message += `\nEvents: ${trace.join(", ")}`
      throw error
    }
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
      "foreign",
      "close",
    ]
    for (const kind of kinds) expect(seen.get(kind) ?? 0, kind).toBeGreaterThan(0)
  })
})
