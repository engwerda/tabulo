import { env } from "cloudflare:workers"
import type { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { failedRequestAs, RequestFailed } from "../src/client/api.ts"
import { orgQueue, orgReads } from "../src/client/board/board-sync.ts"
import {
  ALL_ISSUES,
  type BoardFilters,
  boardQueryKey,
  columnCards,
  everyBoardQueryKey,
  isNewIssue,
  matchesFilters,
  readsRepo,
  type ShownBoard,
  type ShownCard,
} from "../src/client/board/board-view.ts"
import { namedLists, placedFrom } from "../src/client/board/placed-from.ts"
import {
  NO_NAME_CLAIMS,
  newestCards,
  type OrgViews,
  project,
  shownIssue,
} from "../src/client/board/projection.ts"
import {
  endedAs,
  endsSprint,
  type FieldWrite,
  type IssueMove,
  isFieldWrite,
  issueMove,
  MoveSkipped,
  NeighbourNotSaved,
  type OrgWrite,
  type PlaceWrite,
  type SprintWrite,
  sentPlacement,
  sprintWait,
  undoMove,
  writtenKey,
} from "../src/client/board/writes.ts"
import { type EpicRecordWrite, isEpicRecordWrite } from "../src/client/epics/epic-writes.ts"
import {
  dropPlace,
  isNewSprint,
  planLists,
  planQueryKey,
  type ShownPlan,
  sprintLists,
  takesPlacement,
} from "../src/client/plan/plan-view.ts"
import {
  type Board,
  type BoardCard,
  type CloseSprintResult,
  type DeleteBoardRequest,
  type IssueIdentity,
  type MoveCardResult,
  type MovePlace,
  type Plan,
  type PlanResult,
  type SavedBoard,
  type Sprint,
  sameIssue,
  planList as stayOf,
  type UpdateBoardRequest,
} from "../src/shared/api.ts"
import { compareCardOrder, compareRanks } from "../src/shared/card-order.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, backlog, boardIssue, boardRepo, inProgress, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, refusingD1, signIn, tabulo } from "./harness.ts"
import {
  type OrgClient,
  orgClient,
  type QueuedWrite,
  type Settled,
  type TurnHooks,
  type ViewId,
} from "./org-client.ts"
import { NO_WRITES } from "./org-queue.ts"

// Random boards over random repositories and hidden columns, and a member who makes every kind of
// write the pages make on them (drops, filtered drops, moves to a column's top, Plan placements,
// estimates, new issues, Undo, Retry, settings saves, board deletes, and the sprint writes and
// placements into sprints of the Plan page) while the writes wait, reads land, pages
// close, time passes, and someone else re-ranks, moves, and closes issues, changes and deletes
// boards, a repository's listing fails, and the member gains access to a repository. The writes go
// one at a time, saved, failed at the request, refused by the server, or with their place refused.
// Every step is checked against the server: what every board and plan shows, which writes are
// sent, what the server answers them, where each saved write and Undo lands, that a write to an
// end lands at that end of a fresh read, that a refused write changed nothing, and what each board
// and plan holds once the writes are done. Each seed runs twice, the second time with the caches
// evicted or corrupted at random while each write builds its request: the requests sent, how each
// write ended, and the server's boards and plans must not change.

/**
 * Starts a run on an empty database, with each read answered at a time of its own, and the keys of
 * new issues on their way the same in every run.
 */
const startRun = async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM epics"),
    env.DB.prepare("DELETE FROM sprints"),
    env.DB.prepare("DELETE FROM boards"),
  ])
  // Each read's answer time says which read is newest, so no two may share one.
  let now = Date.UTC(2026, 10, 9, 12)
  vi.spyOn(Date, "now").mockImplementation(() => {
    now += 1
    return now
  })
  let made = 0
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
    made += 1
    return `00000000-0000-4000-8000-${String(made).padStart(12, "0")}`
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

/** The estimates a member mostly picks, one press each in the preview. */
const COMMON = [1, 2, 3, 5, 8, 13] as const

/** The board's own view: every card of its active sprint, with no other filter. */
const SPRINT_VIEW: BoardFilters = {
  assignee: [],
  milestone: null,
  label: [],
  text: "",
  sprint: null,
}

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
    for (const list of sprintLists(lists)) {
      shown.set(
        `plan ${id} sprint ${list.sprint.id}`,
        list.items.map((item) => item.key),
      )
    }
  }
  return shown
}

type Sequences = ReturnType<typeof sequences>

/**
 * That every column and list shows the same keys in the same order as before, leaving out
 * `except` and keys that no list showed before, with each new issue that `saved` names under the
 * key the server gave it. The keys `reordered` may take another place in a list, but stay in the
 * same lists. An issue that `arriving` passes, of a repository the member gained access to, may
 * join a list that did not show it, once a read of that list brings it.
 */
const expectUnchanged = (
  before: Sequences,
  after: Sequences,
  {
    except,
    reordered,
  }: { readonly except: ReadonlySet<string>; readonly reordered: ReadonlySet<string> },
  saved: ReadonlyMap<string, string>,
  step: string,
  settingsChanged: ReadonlySet<string>,
  arriving: (key: string) => boolean,
) => {
  const known = new Set([...before.values()].flat().map((key) => saved.get(key) ?? key))
  const kept = (keys: ReadonlyArray<string>) =>
    keys.map((key) => saved.get(key) ?? key).filter((key) => !except.has(key) && known.has(key))
  const inOrder = (keys: ReadonlyArray<string>) => keys.filter((key) => !reordered.has(key))
  const moving = (keys: ReadonlyArray<string>) => keys.filter((key) => reordered.has(key)).sort()
  // A board whose settings changed lists by other settings once a read or save brings them.
  const changed = (name: string) =>
    [...settingsChanged].some(
      (id) => name.startsWith(`board ${id} `) || name.startsWith(`plan ${id} `),
    )
  for (const [name, keys] of before) {
    const now = after.get(name)
    if (now !== undefined && !changed(name)) {
      const was = kept(keys)
      const joined = (key: string) => arriving(key) && !was.includes(key)
      const is = kept(now).filter((key) => !joined(key))
      expect(inOrder(is), `${step}: ${name}`).toEqual(inOrder(was))
      expect(moving(is), `${step}: ${name}, the issues that may take another place`).toEqual(
        moving(was),
      )
    }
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
  const order = (cards: ReadonlyArray<ShownCard>) =>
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

/** An issue as a layout lists it: its key, rank, points, and the title of its epic. */
const laidOut = (card: ShownCard) =>
  `${card.key} ${card.plan?.rank ?? "-"} ${card.plan?.points ?? "-"} ${card.plan?.epic?.title ?? "-"}`

/**
 * A board's cards by column, in order, with their ranks, points, and epics, its active sprint, and
 * the cards its own view shows, judged by that sprint (`SPRINT_VIEW`).
 */
const boardLayout = (board: ShownBoard, except: ReadonlySet<string>) => ({
  ...Object.fromEntries(
    board.columns.map((column) => [
      column.key,
      columnCards(board.cards, column.key)
        .filter((card) => !except.has(card.key))
        .map(laidOut),
    ]),
  ),
  "active sprint": board.sprint?.name ?? null,
  "sprint view": board.columns.flatMap((column) =>
    columnCards(board.cards, column.key)
      .filter(
        (card) =>
          !except.has(card.key) && matchesFilters(card, SPRINT_VIEW, "", board.sprint?.id ?? null),
      )
      .map((card) => card.key),
  ),
})

/**
 * A plan's lists, in order, with their ranks, points, and epics, and how many issues each sprint holds
 * that it does not list, unless an issue is left out of the comparison, which a sprint may count.
 */
const planLayout = (plan: ShownPlan, except: ReadonlySet<string>) => {
  const lists = planLists(plan)
  const keys = (items: ReadonlyArray<ShownCard>) =>
    items.filter((item) => !except.has(item.key)).map(laidOut)
  return {
    backlog: keys(lists.backlog),
    fresh: keys(lists.fresh),
    sprints: sprintLists(lists).map((list) => [
      `${list.sprint.name} ${list.sprint.state} ${list.sprint.endsOn}`,
      keys(list.items),
      ...(except.size === 0 ? [`${list.unlisted} unlisted`] : []),
    ]),
  }
}

/** The keys of a plan's list in order: a sprint's, or the backlog's for null. */
const planList = (plan: ShownPlan, sprint: number | null): ReadonlyArray<string> => {
  const lists = planLists(plan)
  const items =
    sprint === null
      ? lists.backlog
      : (sprintLists(lists).find((list) => list.sprint.id === sprint)?.items ?? [])
  return items.map((item) => item.key)
}

/** The list of a plan that holds `key`: a sprint's or the backlog, as its issues in order. */
const listHolding = (plan: ShownPlan, key: string): ReadonlyArray<ShownCard> => {
  const lists = planLists(plan)
  return (
    [...sprintLists(lists).map((list) => list.items), lists.backlog].find((items) =>
      items.some((item) => item.key === key),
    ) ?? []
  )
}

/**
 * Where the member saw a write put its issue: the planned issues they saw above it and below it,
 * nearest first.
 */
type Seen = {
  readonly view: ViewId
  readonly key: string
  readonly above: ReadonlyArray<string>
  readonly below: ReadonlyArray<string>
}

/** The planned issues `visible` shows around `key` on the board or plan `view`. */
const seenAround = (
  views: OrgViews,
  view: ViewId,
  key: string,
  visible: (card: ShownCard) => boolean,
): Seen | undefined => {
  let shown: ReadonlyArray<ShownCard>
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
    shown = listHolding(plan, key)
  }
  const index = shown.findIndex((each) => each.key === key)
  if (index === -1) return undefined
  return {
    view,
    key,
    above: shown
      .slice(0, index)
      .reverse()
      .map((each) => each.key),
    below: shown.slice(index + 1).map((each) => each.key),
  }
}

/**
 * The planned issues of `key`'s column on a board, or of its list on a plan, as the server has
 * them.
 */
const savedOrder = async (client: OrgClient, view: ViewId, key: string) => {
  if (view.kind === "plan") {
    return listHolding(await client.fetchPlan(view.board), key).map((item) => item.key)
  }
  const board = await client.fetchBoard(view.board)
  const column = board.cards.find((card) => card.key === key)?.column
  return column === undefined
    ? []
    : columnCards(board.cards, column)
        .filter((card) => card.plan !== null)
        .map((card) => card.key)
}

/**
 * The list a write puts its issue in or ranks it in: a move's or new issue's column of its board,
 * or a placement's sprint or backlog; none for an estimate or epic choice, which names no board.
 */
const targetList = (write: OrgWrite): ReadonlyArray<string> =>
  write._tag === "Move"
    ? [`${write.board} column ${write.cardMove.toColumn}`]
    : write._tag === "Create"
      ? [`${write.board} column ${write.column}`]
      : write._tag === "Place"
        ? [`${write.board} plan ${write.placement.toSprint}`]
        : []

/** The end of its list a write goes to: a new issue's top, or an end it names. */
const endOf = (write: OrgWrite): "top" | "bottom" | undefined => {
  if (write._tag === "Create") return "top"
  const target =
    write._tag === "Move"
      ? write.cardMove.target
      : write._tag === "Place"
        ? write.placement.target
        : undefined
  return target?._tag === "End" ? target.end : undefined
}

/**
 * The planned issue next to `write`, a write to the `side` end of its list, on the board or plan
 * it was made on as `views` show it, when they show its issue at that end: below it at the top,
 * above it at the bottom. Null when no other planned issue is there, and undefined when they show
 * its issue elsewhere or nowhere.
 */
const besideEnd = (
  views: OrgViews,
  write: BoardWrite,
  side: "top" | "bottom",
): string | null | undefined => {
  let keys: ReadonlyArray<string>
  if (write._tag === "Place") {
    const plan = views.plans.get(write.board)
    if (plan === undefined) return undefined
    keys = planList(plan, write.placement.toSprint)
  } else {
    const board = views.boards.get(write.board)
    if (board === undefined) return undefined
    const column = write._tag === "Move" ? write.cardMove.toColumn : write.column
    keys = columnCards(board.cards, column)
      .filter((card) => card.plan !== null)
      .map((card) => card.key)
  }
  const ordered = side === "top" ? keys : [...keys].reverse()
  if (ordered[0] !== writtenKey(write)) return undefined
  return ordered[1] ?? null
}

const SEEDS = [
  ...Array.from({ length: 16 }, (_, index) => index * 7919 + 17),
  // Round 16: a newer rank only a deleted board's read held; a new issue ranked above an issue that
  // someone closed while a later write on its way moved it.
  2608541,
  2738809,
  // Round 17: a newer rank only a read since replaced held; a move from a column its board hid
  // since; a card from a repository the member gained access to, moved to Done.
  4406554,
  4454068,
  4558797,
  // A saved card stays on a read whose own settings show it, though the board's newest settings
  // hide it, so no page takes it for one someone moved since.
  6355028,
  6637539,
  // Round 18: the pages let go of the only read that held someone else's move of an issue, and the
  // server refused the member's move from where an older read had it.
  12502363,
  // A page that opened while writes waited showed the read the cache kept, which predates someone
  // else's close, and a later read took the closed issue off every page.
  15055454,
  // A board deleted by someone else let go of the only read that showed an issue closed, which
  // showed again where an older read had it until a read showed it in Done.
  15812314,
  // A read that first lists, on a board whose column a new issue on its way goes to the top of,
  // issues of the repository the member gained access to.
  84411544,
  // Undo of a move of a card that a read showed gone after someone else closed it.
  58313542,
  // A read that lands once the pages let go of an issue's last change by someone else, which then
  // shows elsewhere.
  3895694,
  // A drop on the Plan page beside an issue that a move on its way took out of Done.
  32110196,
  // Retry of an Undo whose card the member moved twice after the move it takes back was saved.
  525736168,
  // A board deleted while the run held a read of its plan, which the deletion's wait landed.
  1804824524,
  // A drop beside an issue whose copy another write on its way kept from a read that predates the
  // member's own saved move of it.
  1300110242,
]
/**
 * Seeds whose member also estimates issues, which they draw for with rolls of their own, so the
 * seeds above keep the events that found what they were added for.
 */
const ESTIMATE_SEEDS = [
  6108, 24129,
  // A drop beside an issue that an estimate put in the backlog, whose estimate then failed.
  216353, 408577,
  // An estimate made on a plan whose board, someone else's settings save showed later, no longer
  // reads the issue's repository: the server stores it all the same.
  114234,
  // An estimate saved after someone else moved its issue, which only a read the pages let go of
  // had brought: its answer brings the plan, and the pages keep the column an older read had.
  240381,
  // A read that brings settings someone else saved, which no longer take a placement on its way,
  // which then shows nowhere.
  276423,
  // Placements on their way on a board someone else deleted, which stop showing once a read of it
  // answers 404, and the writes after them.
  31695965,
  // A drop beside an issue moved to a column's top beside one whose own move there landed
  // elsewhere.
  48040275,
  // A drop beside an issue that a move on its way put after one someone else moved unread.
  61581819,
  // An estimate of an issue that the member's move to Done, which the page showed nowhere, closed.
  80664818,
  // A drop beside an issue whose placement failed and whose later estimate, which leaves a planned
  // issue where it is, was saved.
  59054638, 5785711,
  // A read that brings a board's new settings, which change the end of a column that a move to its
  // top on its way goes to.
  26361937,
  // A page opened again after a board deletion, which brings back an issue's last change that only
  // the deleted board's read held.
  40742873,
  // A saved move that lands where the page could not know, beside which a move on its way was
  // dropped.
  45651820,
  // A read that brings settings someone else saved, so whether the board takes a move on its way
  // depends on the settings at its turn.
  65737816,
  // A drop placed by a neighbour another write on its way kept (#44).
  552246262,
]

/**
 * Seeds whose member also writes the issue they wrote last again, on the board or the Plan page,
 * and then drops another beside it, with rolls of their own above the estimates', so a drop often
 * rests on the later of two writes of its neighbour.
 */
const AGAIN_SEEDS = [
  // A drop beside a card whose first move was saved and whose second, which put it where the page
  // showed it, failed.
  27812031,
  // A drop beside an issue whose later placement failed after an earlier write of it was saved.
  11333430,
  // A move dropped beside an issue whose last change by someone else the pages let go of while it
  // waited, which then showed nowhere until the server took it; and a placement beside an issue
  // whose place the page could not know, which lands directly after it all the same.
  18872185,
  // A Retry made while earlier writes of its card wait, which the page shows nowhere, so it is
  // judged by the neighbours it names.
  33356751,
  // An Undo to a rank, saved across an issue someone else moved unread, while a later move of its
  // card waits, beside which drops wait too.
  98299571,
  // Drops placed by a neighbour another write on its way kept: a new issue and api#2 swapped places
  // in Todo after three such events (#44).
  1705205594, 923456492,
]

/**
 * Seeds whose member also moves the issue they wrote last, often while that write waits, to the top
 * of a column where the board shows no other planned card, which keeps its rank, and then places
 * another beside it on the Plan page, so a drop rests on the write before the move.
 */
const ENDS_SEEDS = [
  // A drop beside an issue whose move to a lone end kept the rank its failed write had given it:
  // sent, it would land across an issue the page showed above it, or answer 409.
  86843581, 60120033,
]

/**
 * Seeds whose boards start with sprints, one of them often active, and whose member also places
 * issues into and out of sprints, adds, renames, redates, starts, and deletes sprints on the Plan
 * page, with rolls of their own above the lone ends'.
 */
const SPRINT_SEEDS = [
  ...Array.from({ length: 8 }, (_, index) => index * 104729 + 31),
  // A Retry into a sprint that the member's deletion on its way since removed, which the server
  // refuses.
  2538426,
  // An estimate of an issue the page showed New while the member's deletion of a sprint, on its
  // way, hid their Retry into it; the deletion failed, so the Retry put the issue in that sprint.
  3259333,
  // A placement from the backlog of an issue that the member's deletion of its sprint returned
  // there, after their placement into that sprint failed.
  3324870,
  // A Retry from the backlog, made while the member's placement of its issue into a sprint was on
  // its way, after that placement failed.
  11262157,
  // A placement from the backlog of an issue that the member's deletion of its sprint returned
  // there, after the placement that took it to the backlog before that sprint failed.
  7434442,
  // A placement from the backlog, where a read showed the issue, while a Retry that took it there
  // from a sprint showed nowhere, and failed.
  12131081,
  // A Retry from a sprint that the member's deletion on its way since removed, which the server
  // refuses.
  13638432,
  // A settings save that puts back a repository whose issues in a sprint the plan read counted
  // without naming them, so the page cannot count them until the plan reads itself again.
  36001051,
  // Someone else deletes the only board whose read holds their change of a sprint's last issue, so
  // the member's placement on its way to the bottom of that sprint ranks after the issue's older
  // rank once that read answers 404.
  25390990,
  // A Retry into a sprint that the member's deletion, saved after the failed placement and before
  // the Retry, removed, which the page no longer offers.
  74420986,
  // A plan read lands while the member writes and is the first to list the issues of a repository
  // that a board's settings took on since its own read, so a move on its way to the top of a column
  // there finds the end the server will, and its issue takes another place in its sprint.
  1572762068,
  // A board deletion whose 404 refetch, unawaited, landed in the next event's projection.
  760699936,
  // A placement to the top of the backlog whose rank rests on an earlier one that someone else's
  // unread change put elsewhere, and a move on another board, made after it, of an issue into the
  // backlog by ranks, so the page showed that issue above it where the server has it below.
  477620897,
  // A move dropped beside an issue that another write on its way kept as a read had it before the
  // member's own saved move of it took it to Done.
  528661538,
  // More drops placed by a neighbour another write on its way kept (#44).
  1321807236,
  766762326,
  2070833633,
]

/**
 * Seeds that plan sprints as the sprint seeds do, and whose placements and sprint writes often end
 * at a gateway: before they reach the server, or after it saved or refused them, with an answer of
 * the gateway's own in place of the server's.
 */
const LOST_SEEDS = [
  ...Array.from({ length: 8 }, (_, index) => index * 7919 + 4099),
  // The read after a lost placement brings someone else's settings, which take the repository of
  // an issue that a board move on its way was dropped beside off that board; the server takes the
  // move all the same.
  1201029128,
  // A board whose settings someone else saved unread puts a move at the top of a column elsewhere
  // than the page showed, and with it a placement to the top of a sprint that a deletion on its
  // way since returns to the backlog, which was ranked beside it.
  373787489,
  // Someone else takes the repository of the issues a placement on its way was dropped beside off
  // the default board, and the reads after a lost answer list them nowhere: the placement keeps
  // them (`keptNeighbours`).
  948131150,
  587897460,
  // A move of an issue the member saw above a drop, on its way, went into a column the page's
  // settings of its board hid, so the page showed it nowhere; the server, under newer settings
  // someone saved, took it and ranked that issue below the drop (`movedUnderOtherSettings`).
  234298319,
  // A placement whose answer was lost moves an issue that a cached plan no page shows lists as New,
  // and someone else then takes its repository off the board it was made on: the plan no page
  // shows is read again after the lost answer, since it lists the issue (`readBoardsAgain`).
  985386857,
  // A new issue on its way and mobile#1 swapped backlog places right after a neighbour another
  // write on its way kept (#44).
  568143921,
]

/**
 * Seeds that plan sprints as the lost seeds do, with rolls of their own above the sprints', in
 * which someone else moves an issue to another list of the default board's plan while the member's
 * writes wait, sometimes after the server saved the member's placement of it and before the
 * member's page has the answer, which then waits while the member drops the issue on from where a
 * read shows it.
 */
const LIST_SEEDS = [
  // 6218, 24239, and 30246 among these drop an issue on from the list a read shows, where someone
  // moved it after the server saved the member's placement of it whose answer then waited.
  ...Array.from({ length: 8 }, (_, index) => index * 6007 + 211),
  // A placement that the client names by its best guess, since the placement saved before it, on
  // its way when it was made, named its list by one whose request ended at a gateway, and the
  // client cannot tell whether its read came before that end, so the server refuses it.
  216463,
]

/**
 * Seeds that plan sprints as the list seeds do, with rolls of their own above the lists', in which
 * the member closes the active sprint of a board, into a planned sprint or the backlog, while
 * placements and other writes wait before and after it, and its answer is sometimes lost.
 */
const CLOSE_SEEDS = [
  ...Array.from({ length: 16 }, (_, index) => index * 5003 + 97),
  // A move of an issue of the active sprint into Done waits before its close, which finishes it.
  2139899098,
  // Someone else moves an issue, and the close's answer brings its plan while a new issue waits
  // that the server ranks next to it in the organization's one order, on another board.
  198425782,
  // Someone else moves an issue to another sprint; the member's close of the sprint the pages show
  // it in reads the boards again, which brings it, and a move on its way beside it is refused.
  336004811,
  // The member's start of a sprint is refused, and a new issue made while the board showed it
  // active goes to it all the same, since the server puts a new issue in a sprint not closed.
  1408101303,
]

/**
 * Seeds whose member also chooses issues' epics in their previews, and renames, deletes, and adds
 * epics on the Epics page, which change the chips of the epics' issues.
 */
const EPIC_SEEDS = Array.from({ length: 16 }, (_, index) => index * 4001 + 53)

/**
 * Seeds whose member also moves the issue they placed last, often while that placement waits, to a
 * lone end, then another issue to the bottom of that column, directly below it, and then places a
 * third beside that one on the Plan page, with rolls of their own above the epics', so a drop rests
 * on the placement that gave the first issue the rank that decided where the bottom of the column
 * was. They start with epics, as the epic seeds do.
 */
const DECIDED_SEEDS = [
  ...Array.from({ length: 8 }, (_, index) => index * 3001 + 71),
  // Someone else closes the card at the top of the column a new issue on its way goes to, after
  // the member placed an issue beside two others below it; the server then ranks the new issue
  // after every plan, between the two, and the placement lands above it.
  103624663,
  // A placement whose rank decided the bottom of a column fails, so the issue the member then moved
  // to that bottom goes elsewhere, past a drop on the Plan page beside two issues no write placed.
  104363735,
]

/**
 * How many rolls a seed draws each event from: the moves, placements, reads, and changes, then the
 * estimates, then writing an issue again, then moving it to a lone end, then planning sprints, then
 * someone else moving an issue to another list of a plan, then closing sprints, then epics, then
 * deciding an end. Each adds rolls of its own at the top, so the seeds of a narrower range keep
 * their events.
 */
const ROLLS = {
  moves: 112,
  estimates: 128,
  again: 144,
  ends: 152,
  sprints: 200,
  lost: 200,
  lists: 208,
  closes: 256,
  epics: 272,
  decided: 280,
} as const
type Rolls = keyof typeof ROLLS

/**
 * How a write's turn ends: as the server answers it, failed with Tabulo's 502, refused by the
 * server's plan store, failed at a gateway before the server, or saved or refused by the server
 * with its answer lost at a gateway.
 */
type Ending = "step" | "fail" | "refuse" | "gateway" | "lose"

/** The rolls that make an event of a kind happen, for the events that follow another. */
const ROLL = {
  drop: 5,
  top: 20,
  place: 25,
  create: 33,
  undo: 38,
  retry: 42,
  step: 55,
  close: 78,
  land: 85,
  gap: 90,
  foreignSettings: 105,
  again: 136,
  alone: 148,
  decided: 272,
  bottom: 276,
} as const
const EVENTS = 56
/** Longer than TanStack Query keeps a write that ended, or a read, once no page observes it. */
const LONG_GAP = 10 * 60 * 1000

type EventKind =
  | "drop"
  | "filtered drop"
  | "top"
  | "place"
  | "estimate"
  | "again"
  | "lone end"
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
  | "settings"
  | "settings saved"
  | "settings refused"
  | "foreign settings"
  | "member delete"
  | "delete"
  | "access"
  | "off board"
  | "board gone"
  | "closed"
  | "read failed"
  | "end checked"
  | "unlisted checked"
  | "corrupted"
  | "sprint place"
  | "sprint add"
  | "sprint change"
  | "sprint delete"
  | "sprint close"
  | "sprint closed"
  | "sprint saved"
  | "sprint refused"
  | "retry offers none"
  | "lost"
  | "kept neighbour"
  | "list unknown"
  | "foreign list"
  | "held answer"
  | "read after close"
  | "sprint drop"
  | "sprint create"
  | "epic"
  | "epic rename"
  | "epic delete"
  | "epic add"
  | "epic saved"
  | "epic refused"
  | "epic gone"
  | "end after two lists"
  | "decided end"
  | "bottom"

/** How often each kind of event happened across the suite's seeds. */
const seen = new Map<EventKind, number>()
/** The kinds of the current seed's events, in order, which a failure reports. */
const trace: Array<EventKind> = []
const count = (kind: EventKind) => {
  trace.push(kind)
  seen.set(kind, (seen.get(kind) ?? 0) + 1)
}

const skipped = (reason: unknown) =>
  reason instanceof NeighbourNotSaved || reason instanceof MoveSkipped

/**
 * The key of the issue an ended write made, when it made one: a move's answer says where it was.
 */
const createdKey = (settled: Settled) => {
  if (settled.status !== "fulfilled") return undefined
  const value = settled.value as { readonly card?: BoardCard; readonly was?: unknown }
  return value.card !== undefined && !("was" in value) ? value.card.key : undefined
}

/** Whether an ended write saved everything it asked for. */
const fullySaved = (settled: Settled) =>
  settled.status === "fulfilled" &&
  (settled.value as { readonly orderSaved?: boolean }).orderSaved !== false

/** The neighbours a request's place names, when it is between two cards. */
const neighboursOf = (body: unknown) => {
  const place = (body as { readonly place?: MovePlace }).place
  return place?._tag === "Between" ? [place.afterKey, place.beforeKey] : []
}

/** The issues a request names: the one it writes, and the neighbours it names. */
const namedIssues = (body: unknown) => {
  const request = body as { readonly repo?: string; readonly number?: number }
  return [
    request.number === undefined ? null : `acme/${request.repo}#${request.number}`.toLowerCase(),
    ...neighboursOf(body),
  ].filter((key) => key !== null)
}

/**
 * An issue a place names as its neighbour, by its key and its repository's id, which every issue
 * the server answered has.
 */
type Neighbour = { readonly key: string; readonly repoId: number | null }

/**
 * A place between two cards, each named with its repository's id, or the bottom of the list when
 * there is neither.
 */
const placeBetween = (after: Neighbour | undefined, before: Neighbour | undefined): MovePlace =>
  after === undefined && before === undefined
    ? { _tag: "End", end: "bottom" }
    : {
        _tag: "Between",
        afterKey: after?.key ?? null,
        beforeKey: before?.key ?? null,
        ...(after?.repoId == null ? {} : { afterRepoId: after.repoId }),
        ...(before?.repoId == null ? {} : { beforeRepoId: before.repoId }),
      }

/** What a read says of where an issue is: its column, rank, and sprint. */
const factsOf = (card: ShownCard) =>
  `${card.column} ${card.plan?.rank ?? "-"} ${card.plan?.sprint ?? "-"}`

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

/** A write that names the board or plan it was made on: every one but an estimate. */
type BoardWrite = Exclude<OrgWrite, FieldWrite>

/**
 * Whether the board or plan `write` was made on, as `views` show it by its newest settings, takes
 * the write: it reads the issue's repository, and a board shows the column a move or new issue
 * goes to. The projection shows a write it no longer takes nowhere, as the server refuses it.
 * Undefined when no page holds that board or plan.
 */
const takes = (views: OrgViews, write: BoardWrite) => {
  const repo = (write._tag === "Place" ? write.shown.repo : write.repo).toLowerCase()
  const shown =
    write._tag === "Place" ? views.plans.get(write.board) : views.boards.get(write.board)
  if (shown === undefined) return undefined
  const reads = shown.board.repos.some((each) => each.toLowerCase() === repo)
  if (write._tag === "Place") return reads
  const column = write._tag === "Move" ? write.cardMove.toColumn : write.column
  const board = views.boards.get(write.board)
  return reads && (board?.columns.some((each) => each.key === column) ?? false)
}

/** Where a card was on the server before a move: Undo takes it back there. */
type Was = { readonly column: string; readonly rank: string | null }

/** A cached board, plan, or saved settings, corrupted as `kind` says: 0 evicts it. */
const corrupted = (data: unknown, kind: number): unknown => {
  if (kind === 0 || data === undefined) return undefined
  const reversed = (cards: ReadonlyArray<BoardCard>) => {
    const ranks = cards.flatMap((card) => (card.plan === null ? [] : [card.plan.rank])).reverse()
    let next = 0
    return cards.map((card) => {
      if (card.plan === null) return card
      const rank = ranks[next] ?? card.plan.rank
      next += 1
      return { ...card, plan: { ...card.plan, rank } }
    })
  }
  const halved = <A>(items: ReadonlyArray<A>) => items.filter((_, index) => index % 2 === 0)
  if (typeof data === "object" && data !== null && "cards" in data) {
    const board = data as Board
    if (kind === 1) return { ...board, cards: reversed(board.cards) }
    if (kind === 2) return { ...board, cards: halved(board.cards) }
    if (kind === 3) return { ...board, board: { ...board.board, repos: [] }, columns: [] }
    return board
  }
  if (typeof data === "object" && data !== null && "items" in data) {
    const plan = data as Plan
    if (kind === 1) return { ...plan, items: reversed(plan.items) }
    if (kind === 2) return { ...plan, items: halved(plan.items) }
    if (kind === 3) return { ...plan, board: { ...plan.board, repos: ["docs"] } }
    return plan
  }
  const saved = data as SavedBoard
  return kind === 3 ? { ...saved, repos: [], hidden: COLUMNS, version: saved.version + 9 } : saved
}

/**
 * Evicts or corrupts the organization's cached boards, plans, and saved settings in place, at
 * random, and answers what puts every one's data back as it was. It puts back only what it
 * corrupted: the write's request stops the reads on their way meanwhile (`onItsWay`), and a read
 * it stopped stays stopped.
 */
const corruptCaches = (queryClient: QueryClient, random: Random) => {
  count("corrupted")
  const states = queryClient
    .getQueryCache()
    .findAll({ queryKey: everyBoardQueryKey("acme") })
    .map((query) => [query, query.state] as const)
  for (const [query, state] of states) {
    query.setState({
      ...state,
      data: corrupted(state.data, random(5)),
      dataUpdatedAt: random(2) === 0 ? 0 : state.dataUpdatedAt + 1_000_000_000,
    })
  }
  return () => {
    for (const [query, { data, dataUpdatedAt }] of states) {
      query.setState({ ...query.state, data, dataUpdatedAt })
    }
  }
}

/** What a run did that a run with corrupted caches must do alike. */
type Transcript = {
  /** Every request a write sent, in order. */
  readonly sent: ReadonlyArray<string>
  /** How each write ended, in order. */
  readonly ended: ReadonlyArray<string>
  /** Every board and plan the server has at the end. */
  readonly server: ReadonlyArray<string>
}

const run = async (seed: number, corrupt: boolean, rolls: Rolls): Promise<Transcript> => {
  const random = randomFrom(seed)
  const shapes = boardShapes(random)
  /** A repository the member cannot read until an "access" event lets them. */
  let blocked: string | null = null
  /**
   * A repository whose listing fails while the server answers the write whose turn it is, once its
   * request goes (`listingFor`); a write that sends none leaves the reads after it alone.
   */
  let failingListing: string | null = null
  let listingFor: string | null = null
  /**
   * What happens while the answer to the request of the write whose turn it is waits, once the
   * server saved it (`TurnHooks.answered`); that write is still on its way meanwhile (`turning`).
   */
  let holdAnswer: (() => Promise<void>) | null = null
  let turning: OrgWrite | undefined
  /**
   * What happens once that answer came: a page that opened while it waited sends its read only
   * then (`afterRequests`), which lands, and what the member does after it (`afterHeldAnswer`).
   */
  let afterAnswer: (() => Promise<void>) | null = null
  /** The issue someone else moved on while the answer to the member's placement of it waited. */
  let movedWhileHeld: string | null = null
  /** The repository the member gained access to, whose issues show once a page reads them. */
  let gained: string | null = null
  /** Whether `key` is an issue of the repository the member gained access to. */
  const arriving = (key: string) => gained !== null && key.startsWith(`acme/${gained}#`)
  const under = (path: string, repo: string | null) =>
    repo !== null &&
    (path === `/api/v1/repos/acme/${repo}` || path.startsWith(`/api/v1/repos/acme/${repo}/`))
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
    intercept: (method, path) => {
      if (under(path, blocked)) return Response.json({ message: "Not Found" }, { status: 404 })
      if (method === "GET" && path === `/api/v1/repos/acme/${failingListing}/issues`) {
        return Response.json({ message: "Temporarily unavailable" }, { status: 503 })
      }
      return undefined
    },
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
  // The first epic's id, from which a transcript counts the epics, whose ids differ by run.
  let firstEpic = 0
  if (rolls === "epics" || rolls === "decided") {
    for (const title of ["Checkout", "Search", "Onboarding"]) {
      const { epic } = (await ok("/api/epics", { org: "acme", title })) as unknown as {
        epic: { id: number }
      }
      if (firstEpic === 0) firstEpic = epic.id
    }
  }
  // The epics the member deleted, whose choices on their way the server then refuses.
  const epicsDeleted = new Set<number>()
  const readJson = async <A>(path: string) =>
    (await (await call(path, { headers: { cookie } })).json()) as A
  // The corruptions draw from a stream of their own, so both runs make the same events.
  const corruptRandom = randomFrom(seed ^ 0x2545f491)
  const hooks: TurnHooks = {
    sending: () => {
      failingListing = listingFor
    },
    answered: async (status) => {
      failingListing = null
      const hold = holdAnswer
      holdAnswer = null
      if (status === 200) await hold?.()
    },
    ...(corrupt
      ? {
          turn: () => corruptCaches(client.queryClient, corruptRandom),
        }
      : {}),
  }
  const client = orgClient(call, cookie, "acme", hooks)
  /** The column and rank of each issue as each board and plan read the pages hold has it. */
  const heldFacts = () => {
    const reads = orgReads(client.queryClient, "acme")
    const held = new Map<string, Set<string>>()
    for (const card of [
      ...[...reads.boards.values()].flatMap(({ data }) => data.cards),
      ...[...reads.plans.values()].flatMap(({ data }) => data.items),
    ]) {
      held.set(card.key, (held.get(card.key) ?? new Set()).add(factsOf(card)))
    }
    return held
  }
  // Some issues start with a plan, in a random order; the rest are New.
  for (const card of (await client.fetchBoard("default")).cards) {
    if (random(3) === 0) continue
    await ok("/api/board/move", {
      org: "acme",
      board: "default",
      repo: card.repo,
      repoId: card.repoId,
      number: card.number,
      fromColumn: card.column,
      toColumn: card.column,
      place: { _tag: "End", end: "bottom" },
    })
  }
  /** The name of each sprint by its id, which differs from run to run of a seed. */
  const sprintNames = new Map<number, string>()
  let sprintCount = 0
  /** Notes the name of every sprint the pages show. */
  const noteSprints = () => {
    for (const plan of client.views().plans.values()) {
      for (const sprint of plan.sprints) {
        if (!isNewSprint(sprint.id)) sprintNames.set(sprint.id, sprint.name)
      }
    }
  }
  if (rolls === "sprints" || rolls === "lost" || rolls === "lists" || rolls === "closes") {
    // The default board and the first other one start with sprints, the first often active, each
    // with some of the board's planned issues.
    for (const board of boards.slice(0, 2)) {
      for (let index = 0; index < 1 + random(2); index += 1) {
        sprintCount += 1
        const name = `Sprint ${sprintCount}`
        const { sprint } = (await ok("/api/sprints", {
          org: "acme",
          board,
          name,
          startsOn: "2026-12-01",
          endsOn: "2026-12-14",
        })) as unknown as { sprint: Sprint }
        sprintNames.set(sprint.id, name)
        if (index === 0 && random(2) === 0) {
          await ok("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 })
        }
        const { backlog } = planLists(await client.fetchPlan(board))
        for (const item of backlog.filter(() => random(3) === 0)) {
          await ok("/api/plan/place", {
            org: "acme",
            board,
            repo: item.repo,
            number: item.number,
            repoId: item.repoId,
            from: [stayOf(item.plan)],
            toSprint: sprint.id,
            place: { _tag: "End", end: "bottom" },
          })
        }
      }
    }
  }
  // Often the member cannot read one repository yet.
  if (random(2) === 0) blocked = pick(random, REPOS.slice(1)) ?? null
  const views: ReadonlyArray<ViewId> = boards.flatMap((board) => [
    { kind: "board" as const, board },
    { kind: "plan" as const, board },
  ])
  const sameView = (a: ViewId) => (b: ViewId) => a.kind === b.kind && a.board === b.board
  const unopened = [...views]
  /**
   * In the list seeds, the default board, which shows every issue, stays unread until the answer to
   * a placement waits (`holdsAnswer`): a page reads only as it opens while writes wait, so its
   * first read is the one that brings where someone else moved the issue meanwhile.
   */
  const reserved: ViewId | undefined =
    rolls === "lists" ? { kind: "board", board: "default" } : undefined
  let reservedRead = false
  /** Whether a page may open `view` now. */
  const openable = (view: ViewId) =>
    reserved === undefined || reservedRead || !sameView(reserved)(view)
  const openView = async (view: ViewId) => {
    unopened.splice(unopened.findIndex(sameView(view)), 1)
    if (reserved !== undefined && sameView(reserved)(view)) reservedRead = true
    await client.open(view)
  }
  // The default board and plan are open and read; the others open now or later.
  for (const view of views) {
    if (!openable(view)) continue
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
  /** The column, rank, and sprint each issue had once someone else last changed it (`factsOf`). */
  const changedFacts = new Map<string, string>()
  /**
   * The issues whose last change by someone else no read the pages held had when each write was
   * made: a read brought the change, and the pages let go of it since, as with a deleted board, so
   * the member saw the issue as an older read has it.
   */
  const forgottenWhenMade = new Map<OrgWrite, ReadonlySet<string>>()
  /**
   * The last event after which no read the pages held had an issue's last change by someone else,
   * so they showed it as an older read has it, and a write dropped beside it showed nowhere.
   */
  const forgottenAt = new Map<string, number>()
  /**
   * Whether someone else changed `key` without a read of the member's bringing it, or with one the
   * pages no longer held when the member made `write` or since, or after the member made `write`,
   * which then rests on where the member saw the issue.
   */
  const changedFor = (write: OrgWrite, key: string) =>
    foreign.has(key) ||
    forgottenWhenMade.get(write)?.has(key) === true ||
    (changedAt.get(key) ?? -1) >= (madeAt.get(write) ?? event) ||
    (forgottenAt.get(key) ?? -1) >= (madeAt.get(write) ?? event)
  /**
   * The writes to an end that the server put beside another issue than the page showed there, so
   * a write dropped beside their issue while they waited rests on a place the server did not give.
   */
  const endedElsewhere = new Set<OrgWrite>()
  /**
   * For each write, the issue that each write to an end on its way when it was made was ranked
   * beside on its own list as the page ranked it then: null when no other planned issue was at
   * that end, and undefined when the page did not show the write's issue at that end.
   */
  const endsWhenMade = new Map<OrgWrite, ReadonlyMap<OrgWrite, string | null | undefined>>()
  /**
   * The issue the server put each saved write to an end beside on its own list, as a fresh read
   * after it has it: null when no other planned issue was at that end, so the issue kept its rank.
   */
  const endFound = new Map<OrgWrite, string | null | undefined>()
  /** The failed write each Retry sends again, with the neighbours the member saw then. */
  const retryOf = new Map<OrgWrite, OrgWrite>()
  /** The last event at which a write of the member's saved each issue, with its place or not. */
  const savedAt = new Map<string, number>()
  /**
   * The last event at which the answer to a write of the member's brought each issue's card, which
   * the pages then show as the server has it: a move's or a new issue's. A placement's or an
   * estimate's answer brings its plan only, so the pages keep the column a read had.
   */
  const cardSavedAt = new Map<string, number>()
  /** The writes that ended without being saved, and those saved without their place. */
  const rejected = new Set<OrgWrite>()
  /** The writes whose turn came once the page knew their board gone, which the server refuses. */
  const sentOnGone = new Set<OrgWrite>()
  /**
   * The writes on their way when each write was made that the page then knew move no issue
   * (`OrgViews.movesNone`): each that will not be sent, as one dropped beside an issue whose write
   * already failed, and each the server refuses as its board is gone, not sent yet or sent once the
   * page knew.
   */
  const noneWhenMade = new Map<OrgWrite, ReadonlyArray<OrgWrite>>()
  const unplaced = new Set<OrgWrite>()
  /**
   * The sprint deletions and closes on their way when each write was made, and those that were not
   * saved.
   */
  const sprintDeletesAhead = new Map<OrgWrite, ReadonlyArray<SprintWrite>>()
  const sprintDeletesRejected = new Set<SprintWrite>()
  /**
   * The placements of the member's whose request ended at a gateway, so the client could not tell
   * whether they were saved, each with the time its turn came, by issue; and the time the turn of
   * the last placement of each issue came that the client knows was saved. `Date.now()` ticks at
   * every call, so these order against the time each read landed (`readAt`).
   */
  const listUnknown = new Map<string, Array<{ readonly write: PlaceWrite; readonly at: number }>>()
  const placeSavedAt = new Map<string, number>()
  /**
   * The list the server had the issue of each placement the client knows was saved in as its turn
   * came (`from`), and the event of that turn (`at`).
   */
  const placedOut = new Map<PlaceWrite, { readonly from: number | null; readonly at: number }>()
  type Offer = {
    readonly board: string
    readonly undo: IssueMove
    /** Where the server had the card before the move, unless someone else had changed it. */
    readonly was: Was | undefined
    /** The event the move was saved at. */
    readonly at: number
  }
  const offered: Array<Offer> = []
  const undoOf = new Map<OrgWrite, Offer>()
  /** The key each saved new issue got, by the key it showed under before. */
  const saved = new Map<string, string>()
  const failedWrites: Array<Exclude<OrgWrite, { _tag: "Create" }>> = []
  /** Why each write the member may click Retry on failed, as the client saw it. */
  const failedAs = new Map<OrgWrite, Error>()
  /** The last event at which each board's stored settings changed, or a save of them ended. */
  const settingsAt = new Map<string, number>()
  /** The boards whose settings changed, which list by other settings from then on. */
  const settingsChanged = new Set<string>()
  /** The boards whose settings someone else changed, or that someone else deleted. */
  const changedElsewhere = new Set<string>()
  const deleted = new Set<string>()
  /** How each write ended, which a run with corrupted caches must match. */
  const ended: Array<string> = []
  const planRows = async () =>
    (await env.DB.prepare("SELECT * FROM issue_plans ORDER BY repo_id, number").all()).results
  /** The writes Tabulo made to Forgejo's API. */
  const forgejoWrites = () =>
    forgejo.requests.filter(
      (request) => request.method !== "GET" && request.path.startsWith("/api/v1/"),
    ).length

  /**
   * The issues someone else changed whose column and rank, as a read the pages held them `before`
   * an event, no read the pages hold has since: the read that had them was replaced by one that no
   * longer lists the issue, as after its repository left that board, or let go of with a deleted
   * board. The pages then show the issue as an older read has it, until a read brings it again.
   */
  const forgottenSince = (before: ReadonlyMap<string, ReadonlySet<string>>) => {
    const after = heldFacts()
    return [...changedAt.keys()].filter((key) =>
      [...(before.get(key) ?? [])].some((facts) => !after.get(key)?.has(facts)),
    )
  }

  /**
   * The issues of the writes on their way from the first one made on a board deleted since: the
   * pages show that write until a read of its board answers 404, whenever that comes, and then its
   * issue shows where the writes before it leave it, as the server refuses it, and every later
   * write ranks its issue among that place.
   */
  const onDeletedBoards = () => {
    const queued = queuedWrites()
    const first = queued.findIndex((write) => !isFieldWrite(write) && deleted.has(write.board))
    return first === -1
      ? []
      : queued.slice(first).map((write) => saved.get(writtenKey(write)) ?? writtenKey(write))
  }

  /**
   * The issues of the writes on their way that rank their issue at an end of a list, and of those
   * dropped beside one of them, once an event let the pages go of the newer facts of the issues
   * `forgotten`: the pages find each end among the issues as they hold them now, so it may be
   * another issue, or the same issue at an older rank. Only the writes whose list holds such an
   * issue, as the pages showed it `before` the event or show it `after`, count: a move or new issue
   * the column it goes to, a placement the list it goes to, and an estimate that gives its issue a
   * plan after every plan the lists it shows in. An estimate of an issue that has a plan ranks
   * nothing. These issues may take another place in their lists, but stay in the same ones.
   */
  const rankedAtEnds = (forgotten: ReadonlyArray<string>, before: Sequences, after: Sequences) => {
    const keys = new Set<string>()
    if (forgotten.length === 0) return keys
    const holdsForgotten = (name: string) =>
      [before.get(name) ?? [], after.get(name) ?? []].some((keys) =>
        keys.some((key) => forgotten.includes(saved.get(key) ?? key)),
      )
    const listsOf = (key: string) =>
      [...new Set([...before.keys(), ...after.keys()])].filter((name) =>
        [before.get(name) ?? [], after.get(name) ?? []].some((keys) =>
          keys.some((each) => (saved.get(each) ?? each) === key),
        ),
      )
    for (const write of queuedWrites()) {
      const key = saved.get(writtenKey(write)) ?? writtenKey(write)
      const target =
        write._tag === "Move"
          ? write.cardMove.target
          : write._tag === "Place"
            ? write.placement.target
            : null
      const beside =
        target?._tag === "Between" ? [target.afterKey, target.beforeKey] : ([] as const)
      const endOf = isFieldWrite(write)
        ? write.fromNew
          ? listsOf(key)
          : []
        : write._tag === "Create"
          ? [`board ${write.board} ${write.column}`]
          : target?._tag !== "End"
            ? []
            : write._tag === "Move"
              ? [`board ${write.board} ${write.cardMove.toColumn}`]
              : write._tag === "Place"
                ? [
                    `plan ${write.board} ${write.placement.toSprint === null ? "backlog" : `sprint ${write.placement.toSprint}`}`,
                  ]
                : []
      if (
        endOf.some(holdsForgotten) ||
        beside.some((each) => each !== null && keys.has(saved.get(each) ?? each))
      ) {
        keys.add(key)
      }
    }
    return keys
  }

  /**
   * The issues of the writes on their way whose place rests on the issues `brought`, which someone
   * else changed and the answer of a write of the member's brought as the server has them: a write
   * dropped beside one of them, or beside such a write; a move or new issue to an end of the column
   * that holds one of them on its board, by the board's cards or its plan's, and a placement to an
   * end of the list of its plan that holds one, as the pages showed them before the event (`was`)
   * or show them now (`now`); and an estimate that gives its issue a plan in a list that holds
   * one; and a write that ranks its issue next to one of them, or next to such a write, in the
   * organization's one order of plans. The server finds each such place among those issues as it
   * has them, so these issues may take another place in their lists, but stay in the same ones.
   */
  const restOnBrought = (brought: ReadonlyArray<string>, was: OrgViews, now: OrgViews) => {
    const keys = new Set<string>()
    if (brought.length === 0) return keys
    const isBrought = (key: string) => brought.includes(key)
    const inColumn = (board: string, column: string) =>
      [was, now].some((views) =>
        [...(views.boards.get(board)?.cards ?? []), ...(views.plans.get(board)?.items ?? [])].some(
          (card) => isBrought(card.key) && card.column === column,
        ),
      )
    const inPlanList = (board: string, sprint: number | null) =>
      [was, now].some((views) => {
        const plan = views.plans.get(board)
        return plan !== undefined && planList(plan, sprint).some(isBrought)
      })
    const sharesList = (key: string) =>
      [was, now].some((views) =>
        [...sequences(views).values()].some((list) => list.includes(key) && list.some(isBrought)),
      )
    for (const write of queuedWrites()) {
      const key = saved.get(writtenKey(write)) ?? writtenKey(write)
      const target =
        write._tag === "Move"
          ? write.cardMove.target
          : write._tag === "Place"
            ? write.placement.target
            : null
      const beside =
        target?._tag === "Between" ? [target.afterKey, target.beforeKey] : ([] as const)
      const atEnd = isFieldWrite(write)
        ? write.fromNew && sharesList(key)
        : endOf(write) === undefined
          ? false
          : write._tag === "Create"
            ? inColumn(write.board, write.column)
            : write._tag === "Move"
              ? inColumn(write.board, write.cardMove.toColumn)
              : inPlanList(write.board, write.placement.toSprint)
      const besideOne = beside.some((each) => {
        const neighbour = each === null ? null : (saved.get(each) ?? each)
        return neighbour !== null && (isBrought(neighbour) || keys.has(neighbour))
      })
      if (atEnd || besideOne) keys.add(key)
    }
    // The server ranks a write between the plans next to its place in the organization's one
    // order, whatever their lists (`placementRank`), so the writes next to a brought issue there,
    // or next to such a write, rest on it too.
    const ranking = queuedWrites()
      .filter((write) => !isFieldWrite(write) || write.fromNew)
      .map((write) => saved.get(writtenKey(write)) ?? writtenKey(write))
    const orders = [was, now].map((views) =>
      [...views.boards.values()]
        .flatMap((board) => board.cards)
        .concat([...views.plans.values()].flatMap((plan) => plan.items))
        .flatMap((card) =>
          card.plan === null
            ? []
            : [{ key: saved.get(card.key) ?? card.key, rank: card.plan.rank }],
        )
        .sort(compareRanks),
    )
    const nextTo = (key: string, marked: (other: string) => boolean) =>
      orders.some((order) =>
        order.some((each, at) => {
          if (each.key !== key) return false
          const below = order.slice(0, at).findLast((other) => other.key !== key)
          const above = order.slice(at + 1).find((other) => other.key !== key)
          return [below, above].some((other) => other !== undefined && marked(other.key))
        }),
      )
    for (let grew = true; grew; ) {
      grew = false
      for (const key of ranking) {
        if (keys.has(key) || !nextTo(key, (other) => isBrought(other) || keys.has(other))) continue
        keys.add(key)
        grew = true
      }
    }
    return keys
  }

  /**
   * The issues an event may move besides `except`: those someone else changed that no read has
   * brought; those a read showed gone, which show again as an older read has them once the pages
   * let go of that read, as with a deleted board, until a read shows where they went; those whose
   * facts the pages let go of (`forgottenSince`), and those whose last change by someone else no
   * read held as the event began, which the pages show as an older read has them until a read
   * brings that change again (`forgottenIn`); and those of writes on a deleted board. The writes
   * ranked at an end among the issues whose facts the pages let go of may take another place in
   * their lists, but stay in them (`reordered`, `rankedAtEnds`), and so may those in `resting`,
   * the writes whose place rests on what the answer of the event's write brought (`restOnBrought`).
   */
  const mayMove = (
    except: ReadonlySet<string>,
    factsBefore: ReadonlyMap<string, ReadonlySet<string>>,
    before: Sequences,
    after: Sequences,
    resting: ReadonlySet<string> = new Set(),
  ) => {
    const forgotten = forgottenSince(factsBefore)
    return {
      except: new Set([
        ...except,
        ...foreign,
        ...missing,
        ...forgotten,
        ...forgottenIn(factsBefore),
        ...onDeletedBoards(),
      ]),
      reordered: new Set([...rankedAtEnds(forgotten, before, after), ...resting]),
    }
  }

  /** The key of the issue a write writes, under the one the server gave a new issue. */
  const keyOf = (write: OrgWrite) => saved.get(writtenKey(write)) ?? writtenKey(write)

  /**
   * Whether `key` is the issue of a write, on its way when `write` was made, that ended without
   * being saved or was saved without its place, so `write` saw it where it is not. A drop that
   * names it is not sent, but Retry shows where it lands among issues it does not name.
   */
  const notSavedAhead = (write: OrgWrite, key: string) =>
    (aheadOf.get(write) ?? []).some(
      (earlier) =>
        (rejected.has(earlier) || unplaced.has(earlier)) &&
        (saved.get(writtenKey(earlier)) ?? writtenKey(earlier)) === key,
    )

  /**
   * Whether `key` is the issue of a write to an end, on its way when `write` was made, that the
   * server put beside another issue than the page showed, so `write` saw it where it is not.
   */
  const landedElsewhere = (write: OrgWrite, key: string) =>
    (aheadOf.get(write) ?? []).some(
      (earlier) =>
        endedElsewhere.has(earlier) &&
        (saved.get(writtenKey(earlier)) ?? writtenKey(earlier)) === key,
    )

  /**
   * Whether `end`, a write to an end on its way when `write` was made, got a rank the page `write`
   * was made on could not know: the server ranks it beside the end of its own list as it has it, a
   * column of its board or the backlog of its plan, and a write made before it, still on its way
   * then, was a write to an end that landed elsewhere, so that end had another rank. A write of the
   * member's that ended without being saved or was saved without its place may have made that end
   * another issue than the page showed, which the client knows: a drop beside the issue rests on
   * each that may have, so one the client sent never had such a write, but a Retry and a drop that
   * does not name the issue, which rest on none (`restsOnNone`). Someone else may have changed the
   * issue the page showed at that end then, or the one the server found there, as by closing the
   * card at the top of the column a new issue goes to, which the page could not know either
   * (`changedFor`). A write to an end where neither the page nor the server had another planned
   * issue kept its issue's rank, so where the page showed the issue rests on the writes before it,
   * not on an end.
   */
  const endRankUnknown = (write: OrgWrite, end: OrgWrite, restsOnNone = retryOf.has(write)) => {
    if (isFieldWrite(end)) return false
    // A new issue goes to the top of its column.
    const target =
      end._tag === "Move" ? end.cardMove.target : end._tag === "Place" ? end.placement.target : null
    if (target !== null && target._tag !== "End") return false
    const seen = endsWhenMade.get(write)?.get(end)
    const found = endFound.get(end)
    if ([seen, found].some((key) => key != null && changedFor(write, saved.get(key) ?? key))) {
      return true
    }
    // With no other planned issue at that end on the page or on the server, the issue kept the
    // rank the writes before it gave it, which the checks of those writes cover.
    if (seen === null && found === null) return false
    const ahead = aheadOf.get(write) ?? []
    return (aheadOf.get(end) ?? []).some(
      (earlier) =>
        ahead.includes(earlier) &&
        (endedElsewhere.has(earlier) ||
          (restsOnNone && (rejected.has(earlier) || unplaced.has(earlier)))),
    )
  }

  /**
   * Whether `key` is the issue of a write to an end, on its way when `write` was made, whose rank
   * the page `write` was made on could not know (`endRankUnknown`), for a write that rests on none
   * of the writes that decided that end when `restsOnNone`. The end of its own list holds it alike;
   * every other list, as a plan for a new issue or a move to a column's top, shows it among other
   * lists' issues by that rank.
   */
  const endUnknown = (write: OrgWrite, key: string, restsOnNone?: boolean) => {
    const view = seenAt.get(write)?.view
    return (aheadOf.get(write) ?? []).some((end) => {
      if (isFieldWrite(end) || keyOf(end) !== key) return false
      const own = end._tag === "Place" ? "plan" : "board"
      if (view?.kind === own && view.board === end.board) return false
      return endRankUnknown(write, end, restsOnNone)
    })
  }

  /**
   * Whether the page could not know on which side of `named`, an issue `write` was dropped beside,
   * it showed `seen`: a write to an end of one of them, on its way when `write` was made, got a
   * rank the page could not know (`endRankUnknown`), and a write of the other, made after that one
   * and also on its way then, ranked it among issues by their ranks, as a move on another board
   * does. The end of its own list holds the first alike, but not at the rank the second was ranked
   * against.
   */
  const rankedAgainstUnknownEnd = (write: OrgWrite, seen: string, named: string) => {
    const ahead = aheadOf.get(write) ?? []
    return ahead.some((end) => {
      const key = keyOf(end)
      const other = key === seen ? named : key === named ? seen : undefined
      return (
        other !== undefined &&
        endRankUnknown(write, end) &&
        ahead.some((later) => keyOf(later) === other && (aheadOf.get(later) ?? []).includes(end))
      )
    })
  }

  /**
   * Whether the page may have shown `key` where the server has it not, for a reason the client
   * cannot know when it sends `write`: someone else changed it, its write to an end landed beside
   * another issue than the page showed (`landedElsewhere`, `endUnknown`), or a write of it on its
   * way when `write` was made was dropped beside an issue whose place the client could not know
   * either.
   */
  const placeUnknown = (write: OrgWrite, key: string): boolean =>
    changedFor(write, key) ||
    landedElsewhere(write, key) ||
    endUnknown(write, key) ||
    (aheadOf.get(write) ?? []).some(
      (earlier) =>
        keyOf(earlier) === key &&
        besideOf(earlier).some(
          (each) => each !== null && placeUnknown(earlier, saved.get(each) ?? each),
        ),
    )

  /**
   * Whether a move or new issue of `key` on its way when `write` was made went on a board whose
   * settings changed, or a save of them ended, since that write was made: the server judged it by
   * settings the page may not have had, as one into a column the page's settings hide, which the
   * page then showed nowhere, so the page may have shown `key` where the server has it not.
   */
  const movedUnderOtherSettings = (write: OrgWrite, key: string) =>
    (aheadOf.get(write) ?? []).some(
      (earlier) =>
        (saved.get(writtenKey(earlier)) ?? writtenKey(earlier)) === key &&
        !isFieldWrite(earlier) &&
        earlier._tag !== "Place" &&
        (settingsAt.get(earlier.board) ?? -1) >= (madeAt.get(earlier) ?? event),
    )

  /**
   * Whether `write` is a Retry and an issue among `named` moved after the member made the drop it
   * sends again, by a write of the member's or of someone else's.
   */
  const movedSinceDrop = (write: OrgWrite, named: ReadonlyArray<string>) => {
    const origin = retryOf.get(write)
    if (origin === undefined) return false
    const since = madeAt.get(origin) ?? event
    return named.some(
      (key) => (savedAt.get(key) ?? -1) >= since || (changedAt.get(key) ?? -1) >= since,
    )
  }

  /**
   * Whether `write` is a Retry of a placement into or out of a sprint that a deletion of the
   * member's, on its way when the member clicked Retry, removed: Retry goes from and to the lists
   * the failed write named, so the server refuses it once that sprint is gone.
   */
  const sprintGoneSinceDrop = (write: OrgWrite) =>
    retryOf.has(write) &&
    write._tag === "Place" &&
    (sprintDeletesAhead.get(write) ?? []).some(
      (each) =>
        !sprintDeletesRejected.has(each) &&
        (each.sprint === write.placement.toSprint ||
          write.from.every((list) => list.sprint === each.sprint)),
    )

  /**
   * Whether `write` is an Undo, or a Retry of one, and its card moved after the move it takes back
   * was saved, by a write of the member's or of someone else's: Undo and its Retry go from the
   * column the server put the card in, so the server refuses them.
   */
  const movedSinceUndone = (write: OrgWrite) => {
    const offer = undoOf.get(retryOf.get(write) ?? write)
    if (offer === undefined) return false
    const key = offer.undo.cardMove.key
    return (savedAt.get(key) ?? -1) > offer.at || (changedAt.get(key) ?? -1) >= offer.at
  }

  /** The writes that wait for their turn, without the settings saves and board deletions. */
  const isSprintWrite = (each: object): each is SprintWrite =>
    "_tag" in each && String(each._tag).startsWith("Sprint")
  const queuedWrites = () =>
    client
      .queued()
      .filter(
        (each): each is OrgWrite =>
          "_tag" in each && !isSprintWrite(each) && !isEpicRecordWrite(each),
      )

  /**
   * Records that the member made `write` now, while `ahead` were on their way, and the changes of
   * someone else's that the pages no longer held then. A write of the member's saved since a change
   * holds the issue as the server has it.
   */
  const noteMade = (
    write: OrgWrite,
    ahead: ReadonlyArray<OrgWrite>,
    movesNone: ReadonlySet<OrgWrite> = new Set(),
  ) => {
    aheadOf.set(write, ahead)
    // The page takes every write on a board it knows is gone, not sent yet or sent once it knew, as
    // one that moves no issue, since the server refuses it.
    for (const each of ahead) {
      if (
        !isFieldWrite(each) &&
        knownGone(each.board) &&
        (each !== turning || sentOnGone.has(each))
      ) {
        expect(movesNone.has(each), `${each._tag} of ${writtenKey(each)} on a gone board`).toBe(
          true,
        )
      }
    }
    noneWhenMade.set(
      write,
      ahead.filter((each) => movesNone.has(each)),
    )
    sprintDeletesAhead.set(
      write,
      client
        .queued()
        .filter((each): each is SprintWrite => isSprintWrite(each) && endsSprint(each)),
    )
    madeAt.set(write, event)
    forgottenWhenMade.set(write, new Set(forgottenNow()))
    endsWhenMade.set(write, endsRanked(ahead))
    // A drop beside the issue of a write to an end, made after writes on their way to two lists.
    const named = besideOf(write)
    const acrossLists = ahead.some((end) => {
      if (endOf(end) === undefined || !named.includes(writtenKey(end))) return false
      const before = (aheadOf.get(end) ?? []).filter((each) => ahead.includes(each))
      return new Set(before.flatMap(targetList)).size >= 2
    })
    if (acrossLists) count("end after two lists")
  }

  /**
   * The issue each write to an end among `ahead` was ranked beside on its own list, as the page
   * ranks it now: on the board or plan it was made on, with the writes up to it (`besideEnd`), and
   * the settings saves and sprint writes made before it, so a sprint deleted after it holds it.
   */
  const endsRanked = (ahead: ReadonlyArray<OrgWrite>) => {
    const reads = orgReads(client.queryClient, "acme")
    const queue = orgQueue(client.queryClient, "acme")
    const ends = new Map<OrgWrite, string | null | undefined>()
    for (const end of ahead) {
      const side = endOf(end)
      const index = queue.pending.indexOf(end)
      if (isFieldWrite(end) || side === undefined || index === -1) continue
      const upTo = {
        ...queue,
        pending: queue.pending.slice(0, index + 1),
        changing: queue.changing.filter((change) => change.after <= index),
      }
      ends.set(end, besideEnd(project(reads, upTo), end, side))
    }
    return ends
  }

  /** The issues whose last change by someone else no read among `held` has. */
  const forgottenIn = (held: ReadonlyMap<string, ReadonlySet<string>>) =>
    [...changedFacts]
      .filter(
        ([key, facts]) =>
          (changedAt.get(key) ?? -1) > (cardSavedAt.get(key) ?? -1) && !held.get(key)?.has(facts),
      )
      .map(([key]) => key)

  /** The issues whose last change by someone else no read the pages hold has now. */
  const forgottenNow = () => forgottenIn(heldFacts())

  /** Notes the issues the pages hold no read of the last change of after an event. */
  const noteForgotten = () => {
    for (const key of forgottenNow()) forgottenAt.set(key, event)
  }

  /** Records the writes on their way as `make` makes a write. */
  const made = <W extends OrgWrite | undefined>(make: () => W): W => {
    const ahead = [...(turning === undefined ? [] : [turning]), ...queuedWrites()]
    const { movesNone } = client.views()
    const write = make()
    if (write !== undefined) noteMade(write, ahead, movesNone)
    return write
  }

  const madeOn = (
    write: object | undefined,
    view: ViewId,
    key: string,
    show: (card: ShownCard) => boolean = () => true,
  ) => {
    if (write === undefined) return
    const where = seenAround(client.views(), view, key, show)
    if (where !== undefined) seenAt.set(write, where)
  }

  /**
   * Records where the member saw a Retry or Undo put its issue as they made it on `view`. One made
   * while an earlier write of its card waits may show nowhere, as it goes from the column its
   * notice names, and the page then shows the card where the earlier writes put it: such a one is
   * judged by the neighbours it names alone (`expectWhereSeen`).
   */
  const madeAgainOn = (write: OrgWrite, view: ViewId, key: string) => {
    const reads = orgReads(client.queryClient, "acme")
    const queue = orgQueue(client.queryClient, "acme")
    const without = { ...queue, pending: queue.pending.filter((each) => each !== write) }
    const shows = (views: OrgViews) => JSON.stringify([...sequences(views)])
    if (shows(project(reads, queue)) === shows(project(reads, without))) {
      seenAt.set(write, { view, key, above: [], below: [] })
    } else {
      madeOn(write, view, key)
    }
  }

  /**
   * That each move or placement on its way that shows between the issues it names shows beside
   * issues the page knows, never at a place it guessed: as the pages show them, in the column or
   * list it goes to, or as the write kept them where that is newer than every read that lists them
   * (`keptNeighbours`).
   */
  const expectKnownNeighbours = (step: string) => {
    const reads = orgReads(client.queryClient, "acme")
    const queue = orgQueue(client.queryClient, "acme")
    const newest = newestCards(reads)
    for (const [index, write] of queue.pending.entries()) {
      if (write._tag !== "Move" && write._tag !== "Place") continue
      const named = besideOf(write)
      if (named.length === 0) continue
      const views = project(reads, {
        ...queue,
        pending: queue.pending.slice(0, index + 1),
        changing: queue.changing.filter((change) => change.after <= index),
      })
      if (views.placedBy.get(writtenKey(write))?.rank !== write) continue
      const kept = new Set([
        ...write.beside.map((seen) => seen.data.key),
        ...write.rests.flatMap((rest) => {
          const answer = queue.answers.get(rest)
          return answer === undefined ? [] : ["card" in answer ? answer.card.key : answer.key]
        }),
      ])
      for (const madeKey of named) {
        if (madeKey === null) continue
        const key = queue.created.get(madeKey)?.key ?? madeKey
        const shown = shownIssue(views, key)
        const where = `${step}: ${writtenKey(write)} beside ${key}`
        const keptNewer = write.beside.some(
          (seen) => seen.data.key === key && seen.readAt > (newest.get(key)?.readAt ?? -1),
        )
        if (shown === undefined || keptNewer) {
          expect(kept.has(key), where).toBe(true)
          count("kept neighbour")
        } else if (write._tag === "Place") {
          expect(shown.plan?.sprint ?? null, where).toBe(write.placement.toSprint)
        } else {
          expect(shown.column, where).toBe(write.cardMove.toColumn)
        }
      }
    }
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

  /** Whether the page knows `board` is gone (`KnownBoard.gone`). */
  const knownGone = (board: string) =>
    (orgReads(client.queryClient, "acme").knownSprints.get(board)?.gone ?? null) !== null

  /**
   * Whether the spec says `write` is not sent because an earlier move of its card failed: a move
   * made on the board after an earlier move of its card, made before it, was not saved, since Undo
   * and Retry go from the column their notice names. One the page then knew moves no issue, as one
   * that will not be sent or that the server refuses as its board is gone, put the card nowhere the
   * board showed it, so the later move does not rest on it.
   */
  const skipsMove = (write: OrgWrite) =>
    write._tag === "Move" &&
    !retryOf.has(write) &&
    !undoOf.has(write) &&
    (aheadOf.get(write) ?? []).some(
      (earlier) =>
        earlier._tag === "Move" &&
        earlier.cardMove.key === write.cardMove.key &&
        rejected.has(earlier) &&
        !(noneWhenMade.get(write) ?? []).includes(earlier),
    )

  /** The list the server has `key` in: a sprint's id, or null for the backlog and New. */
  const serverList = async (key: string) => {
    const [, repo = "", number = ""] = /^acme\/(.+)#(\d+)$/.exec(key) ?? []
    const row = await env.DB.prepare(
      "SELECT sprint_id FROM issue_plans WHERE org = 'acme' AND repo_id = ? AND number = ?",
    )
      .bind(forgejo.issue("acme", repo, Number(number))?.repository.id ?? 0, Number(number))
      .first<{ readonly sprint_id: number | null }>()
    return row?.sprint_id ?? null
  }

  /** The list the server has `key` in, with its count of list changes (`InList`). */
  const serverInList = async (key: string) => {
    const [, repo = "", number = ""] = /^acme\/(.+)#(\d+)$/.exec(key) ?? []
    const row = await env.DB.prepare(
      "SELECT sprint_id, list_changes FROM issue_plans WHERE org = 'acme' AND repo_id = ? AND number = ?",
    )
      .bind(forgejo.issue("acme", repo, Number(number))?.repository.id ?? 0, Number(number))
      .first<{ readonly sprint_id: number | null; readonly list_changes: number }>()
    return { sprint: row?.sprint_id ?? null, listChanges: row?.list_changes ?? 0 }
  }

  /**
   * Whether the server has a placement's issue in one of the lists it names as its turn comes, at
   * that count, as `sentPlacement` names them, whether or not it is sent.
   */
  const namesServerList = async (write: PlaceWrite) => {
    const at = await serverInList(write.placement.key)
    return namedLists(placedFrom(write, endedAs(orgQueue(client.queryClient, "acme")))).some(
      (list) => list.sprint === at.sprint && list.listChanges === at.listChanges,
    )
  }

  /**
   * Whether the server has a placement's issue at none of the stays it names as its turn comes, as
   * after someone else moved it, or an issue it was dropped beside in another list than the one it
   * goes to, as after the member's earlier placement of that one, or deletion of a sprint, was not
   * saved. The client sends it all the same, and the server refuses it and changes nothing.
   */
  const listsDiffer = async (write: OrgWrite) => {
    if (write._tag !== "Place") return false
    const { toSprint, target } = write.placement
    if (!(await namesServerList(write))) return true
    if (target._tag !== "Between") return false
    for (const each of [target.afterKey, target.beforeKey]) {
      if (each !== null && (await serverList(saved.get(each) ?? each)) !== toSprint) return true
    }
    return false
  }

  /**
   * Whether the server has a placement's own issue at none of the stays it names as its turn comes.
   */
  const ownListElsewhere = async (write: OrgWrite) =>
    write._tag === "Place" && !(await namesServerList(write))

  /**
   * Whether someone else moved a placement's issue where its request could not name it: after the
   * newest read the pages held when the member made the placement, or after they made it. A
   * placement names every list the member's own writes can have left its issue in, each at its
   * count of list changes, so none of those writes excuses a refusal, however it ended. A Retry
   * names the stays the failed request named, so a write that moved the issue since, or a deletion
   * of the sprint it was dropped in, excuses one too.
   */
  const ownListUnknown = (write: PlaceWrite) =>
    changedFor(write, write.placement.key) ||
    (retryOf.has(write) &&
      (movedSinceDrop(write, [write.placement.key]) || sprintGoneSinceDrop(write)))

  /**
   * Checks a write the client did not send for a neighbour's sake: it was dropped beside an issue
   * whose own write, made before it, ended without being saved or was saved without its place, or
   * whose write to an end came after such a write (`end`), and it names that write. One of the
   * issue itself, by its identity under whatever name, came before a write of another issue made
   * before the end, and the refusal says whether it was the issue's own (`own`). A clear of an
   * estimate or epic moves no issue whether the server saves it or not, and neither does one of an
   * issue that a write on its way when it was made gave a plan, once the server saved that one with
   * its place: a placement or move of the issue, or an estimate or epic choice of it with a value,
   * whatever page showed the issue since, so it is never that write. Which of those it may still
   * send is judged by where a sent one lands (`expectWhereSeen`), not by a copy of the rule.
   */
  const expectRefusedBeside = (write: OrgWrite, reason: NeighbourNotSaved, label: string) => {
    const { neighbour, end } = reason
    const ahead = aheadOf.get(write) ?? []
    expect(ahead, `${label}: its neighbour's write`).toContain(neighbour)
    expect(besideOf(write), `${label}: its neighbour`).toContain(writtenKey(end ?? neighbour))
    expect(rejected.has(neighbour) || unplaced.has(neighbour), `${label}: not saved`).toBe(true)
    const value = (field: FieldWrite) => (field._tag === "Points" ? field.points : field.epic)
    const clears = isFieldWrite(neighbour) && value(neighbour) === null
    expect(clears, `${label}: a clear decided its place`).toBe(false)
    // No repository is renamed here, so a move plans the issue it was made of.
    const plans = (each: OrgWrite, issue: FieldWrite) =>
      !rejected.has(each) &&
      !unplaced.has(each) &&
      (each._tag === "Place"
        ? sameIssue(each.shown, issue)
        : (each._tag === "Move" || (isFieldWrite(each) && value(each) !== null)) &&
          sameIssue(each, issue))
    const planned =
      isFieldWrite(neighbour) &&
      (aheadOf.get(neighbour) ?? []).some((each) => plans(each, neighbour))
    expect(planned, `${label}: a write of an issue with a plan decided its place`).toBe(false)
    if (end === undefined) return
    expect(ahead, `${label}: its neighbour's write to an end`).toContain(end)
    const beforeEnd = aheadOf.get(end) ?? []
    expect(beforeEnd, `${label}: made before the end`).toContain(neighbour)
    // The issue each writes, by its identity: a move's the card it was made of, as above. A new
    // issue on its way has none, so its key tells it.
    const issueOf = (each: OrgWrite): IssueIdentity | undefined =>
      each._tag === "Place" ? each.shown : each._tag === "Create" ? undefined : each
    const sameWrites = (a: OrgWrite, b: OrgWrite) => {
      const [issueA, issueB] = [issueOf(a), issueOf(b)]
      return issueA !== undefined && issueB !== undefined
        ? sameIssue(issueA, issueB)
        : writtenKey(a) === writtenKey(b)
    }
    const own = sameWrites(neighbour, end)
    expect(reason.own, `${label}: its issue's own write`).toBe(own)
    if (!own) return
    const between = beforeEnd.filter(
      (each) => !sameWrites(each, end) && (aheadOf.get(each) ?? []).includes(neighbour),
    )
    expect(between, `${label}: before another issue's write`).not.toEqual([])
  }

  /**
   * Checks a saved write against where the member saw it, on a fresh read. A drop lands directly
   * beside the issues it names, so it stays on the side the member saw of every issue they saw
   * around it, unless the run explains why the page showed that issue where the server does not
   * have it: the client could not know its place (`placeUnknown`), or its own write made before the
   * drop failed or was saved without its place, or, of an issue the drop does not name, a write
   * that decided the end its own write went to did (`endUnknown`), or the page could not know on
   * which side of an issue the drop names it was (`rankedAgainstUnknownEnd`). A drop the client
   * sent beside such an issue lands where the member saw it only when a later write of the issue
   * put it back there, so this judges which drops the client may send. Where the client could not
   * know where a neighbour the drop names is, or the page showed a Retry nowhere, only
   * `expectBesideNamed` judges it. A write to an end, or an estimate, is checked against the issues
   * directly around it.
   */
  /**
   * Whether the server has `key` in a sprint whose deletion by the member was on its way when they
   * made `write` and was not saved: the page showed that sprint gone, with its issues, and a Retry
   * into it, as the deletion would leave them.
   */
  const inSprintKept = async (write: OrgWrite, key: string) => {
    for (const each of sprintDeletesAhead.get(write) ?? []) {
      if (!sprintDeletesRejected.has(each)) continue
      const plan = await client.fetchPlan(each.board).catch(() => undefined)
      const kept = plan?.items.some((item) => item.key === key && item.plan?.sprint === each.sprint)
      if (kept === true) return true
    }
    return false
  }

  const expectWhereSeen = async (write: OrgWrite, key: string) => {
    const where = seenAt.get(write)
    // Someone else may have closed the issue, or moved it to a column the board hides.
    if (where === undefined || foreign.has(key) || missing.has(key)) return
    // An estimate names no board, so the server stores it also once the board of the plan the
    // member saw it on is gone or no longer reads its repository, and that plan no longer lists it.
    if (isFieldWrite(write) && deleted.has(where.view.board)) return
    const order = await savedOrder(client, where.view, key)
    const at = order.indexOf(key)
    if (isFieldWrite(write) && at === -1) {
      const { board } = await client.fetchPlan(where.view.board)
      if (!board.repos.includes(write.repo.toLowerCase())) return
      // A plan lists open issues, and the server stores an estimate of a closed one all the same,
      // as of one that a move of the member's to Done, on its way, closed: the page showed that
      // move nowhere, since a read had moved the issue it was dropped beside out of Done, and the
      // server took it once someone closed that issue again.
      if (forgejo.issue("acme", write.repo, write.number)?.state === "closed") return
    }
    if (at === -1 && (await inSprintKept(write, key))) return
    const label = `event ${event}: ${key} on ${where.view.kind} ${where.view.board}`
    expect(at, label).not.toBe(-1)
    const named = besideOf(write).flatMap((each) =>
      each === null ? [] : [saved.get(each) ?? each],
    )
    if (named.some((each) => placeUnknown(write, each))) return
    for (const [seen, side] of [
      [where.above, -1],
      [where.below, 1],
    ] as const) {
      for (const each of named.length > 0 ? seen : seen.slice(0, 1)) {
        const neighbour = saved.get(each) ?? each
        if (
          placeUnknown(write, neighbour) ||
          notSavedAhead(write, neighbour) ||
          // Only an issue the write does not name: the server ranks it beside the ones it names.
          (!named.includes(neighbour) && movedUnderOtherSettings(write, neighbour)) ||
          // A drop rests on the writes that decided an end only for the issues it names.
          (!named.includes(neighbour) && endUnknown(write, neighbour, true)) ||
          named.some((each) => rankedAgainstUnknownEnd(write, neighbour, each)) ||
          !order.includes(neighbour)
        ) {
          continue
        }
        expect(Math.sign(order.indexOf(neighbour) - at), `${label}, ${neighbour}`).toBe(side)
      }
    }
  }

  /**
   * Checks that a saved drop landed directly after the issue it names above it, or with none,
   * directly before the one below, on a fresh read of the board or plan it was made on that lists
   * both. The server ranks it there wherever it has that issue, so this holds also where the page
   * could not know that issue's place.
   */
  const expectBesideNamed = async (write: OrgWrite, key: string) => {
    const [after, before] = besideOf(write).map((each) =>
      each === null ? null : (saved.get(each) ?? each),
    )
    if (after === undefined || isFieldWrite(write)) return
    const view: ViewId = { kind: write._tag === "Place" ? "plan" : "board", board: write.board }
    const order = await savedOrder(client, view, key)
    const at = order.indexOf(key)
    if (at === -1) return
    const label = `event ${event}: ${key} on ${view.kind} ${view.board}`
    if (after !== null && order.includes(after)) {
      expect(order[at - 1], `${label}, directly after ${after}`).toBe(after)
    } else if (after === null && before != null && order.includes(before)) {
      expect(order[at + 1], `${label}, directly before ${before}`).toBe(before)
    }
  }

  /**
   * Checks a saved Undo against where the server had the card before the move it undoes: in its
   * column, where its rank then sorts among the planned cards there now, or after every planned
   * card there for a card that had no plan.
   */
  const expectUndone = async (offer: Offer, key: string) => {
    const was = offer.was
    // Someone else may have moved or closed the card, and a read showed it gone from where it was.
    if (was === undefined || foreign.has(key) || missing.has(key)) return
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

  /** The column Forgejo has an issue in, whichever boards read its repository. */
  const columnOf = (key: string) => {
    const [, repo = "", number = ""] = /^acme\/(.+)#(\d+)$/.exec(key) ?? []
    const issue = forgejo.issue("acme", repo, Number(number))
    if (issue === undefined) return undefined
    if (issue.state === "closed") return "done"
    const names = new Set(issue.labels.map((label) => label.name))
    return [backlog, inProgress, review].find((label) => names.has(label.name))?.name ?? "todo"
  }

  /**
   * Checks that the server saved a move or new issue beside planned cards of its column only, as
   * it refuses one beside a card that left the column, whoever moved it.
   */
  const expectBesideInColumn = async (write: OrgWrite, body: unknown) => {
    if (write._tag === "Place" || isFieldWrite(write) || body === undefined) return
    const request = body as { readonly toColumn?: string; readonly column?: string }
    for (const key of neighboursOf(body)) {
      if (key == null) continue
      expect(columnOf(key), `event ${event}: ${writtenKey(write)} saved beside ${key}`).toBe(
        request.toColumn ?? request.column,
      )
    }
  }

  /** Where the server has `key` on `board`, unless someone else changed it unread. */
  const serverPlace = async (board: string, key: string): Promise<Was | undefined> => {
    if (foreign.has(key) || deleted.has(board)) return undefined
    const card = (await client.fetchBoard(board)).cards.find((each) => each.key === key)
    return card === undefined ? undefined : { column: card.column, rank: card.plan?.rank ?? null }
  }

  /**
   * Checks that a fresh read of the board or plan a saved write to an end was made on has its
   * issue at that end: first or last among the planned cards of its column, or of the backlog.
   */
  const expectAtEnd = async (write: BoardWrite, key: string, end: "top" | "bottom") => {
    // Someone else may have closed the issue, which a plan then leaves out.
    if (foreign.has(key) || missing.has(key) || changedFor(write, key)) return
    count("end checked")
    const label = `event ${event}: ${key} at the ${end} on ${write.board}`
    let keys: ReadonlyArray<string>
    if (write._tag === "Place") {
      keys = planList(await client.fetchPlan(write.board), write.placement.toSprint)
    } else {
      const board = await client.fetchBoard(write.board)
      const column = board.cards.find((card) => card.key === key)?.column ?? ""
      keys = columnCards(board.cards, column)
        .filter((card) => card.plan !== null)
        .map((card) => card.key)
    }
    expect(end === "top" ? keys[0] : keys.at(-1), label).toBe(key)
  }

  /**
   * The planned issue next to `key` at a write's end of its list, on the board or plan it was made
   * on as `views` show it: below it at the top, above it at the bottom. Null when there is none,
   * and undefined when the list does not show `key`.
   */
  const endNeighbour = (
    views: OrgViews,
    write: BoardWrite,
    key: string,
    end: "top" | "bottom",
  ): string | null | undefined => {
    let keys: ReadonlyArray<string>
    if (write._tag === "Place") {
      const plan = views.plans.get(write.board)
      if (plan === undefined) return undefined
      keys = planList(plan, write.placement.toSprint)
    } else {
      const board = views.boards.get(write.board)
      const column = board?.cards.find((card) => card.key === key)?.column
      if (board === undefined || column === undefined) return undefined
      keys = columnCards(board.cards, column)
        .filter((card) => card.plan !== null)
        .map((card) => card.key)
    }
    const at = keys.indexOf(key)
    if (at === -1) return undefined
    const next = end === "top" ? keys[at + 1] : keys[at - 1]
    return next === undefined ? null : (saved.get(next) ?? next)
  }

  /**
   * The issue next to a saved write to an end as the page showed it (`shown`) and as a fresh read
   * has it. They differ when the board holds issues the page has not read, as after someone else
   * changed it or the member gained access to a repository: the server finds the end on the board
   * as it is.
   */
  const endNeighbours = async (
    write: BoardWrite,
    shown: OrgViews,
    key: string,
    end: "top" | "bottom",
  ) => {
    const fresh =
      write._tag === "Place"
        ? {
            boards: new Map<string, Board>(),
            plans: new Map([[write.board, await client.fetchPlan(write.board)]]),
            placedBy: new Map(),
            movesNone: new Set<OrgWrite>(),
            listedIn: new Map(),
            owners: NO_NAME_CLAIMS,
            behind: new Set<number>(),
          }
        : {
            boards: new Map([[write.board, await client.fetchBoard(write.board)]]),
            plans: new Map<string, Plan>(),
            placedBy: new Map(),
            movesNone: new Set<OrgWrite>(),
            listedIn: new Map(),
            owners: NO_NAME_CLAIMS,
            behind: new Set<number>(),
          }
    return {
      shown: endNeighbour(shown, write, writtenKey(write), end),
      fresh: endNeighbour(fresh, write, key, end),
    }
  }

  /** Lets the next write go, ending as `how` says. */
  const endAs = (how: Ending) =>
    how === "fail"
      ? client.fail()
      : how === "gateway"
        ? client.failAtGateway()
        : how === "lose"
          ? client.lose()
          : client.step()

  /** What the server answered the request of the write that just ended, when a gateway lost it. */
  const lostAnswerOf = (how: Ending) => (how === "lose" ? client.lostAnswers.at(-1) : undefined)

  /**
   * The turn of a sprint write. A delete moves issues back to the backlog, and a close moves its
   * open issues to its rollover and its closed ones to the backlog; a write the server refuses
   * changes nothing.
   */
  const sprintTurn = async (write: SprintWrite, how: Ending) => {
    const landedBefore = readsLanded()
    const factsBefore = heldFacts()
    const settled = await endAs(how)
    const outcome =
      settled.status === "fulfilled"
        ? "saved"
        : ((settled.reason as RequestFailed).code ?? "failed")
    ended.push(`${write._tag} ${outcome}`)
    // The server saved it, whatever answer reached the client.
    const savedThere = settled.status === "fulfilled" || lostAnswerOf(how)?.status === 200
    count(savedThere ? "sprint saved" : "sprint refused")
    if (how === "lose") count("lost")
    if (!savedThere && endsSprint(write)) sprintDeletesRejected.add(write)
    noteSprints()
    // A write whose answer says nothing of whether it was saved reads every plan again, which
    // brings what someone else changed too.
    const unknown = settled.status === "rejected" && failedRequestAs(settled.reason) === "unknown"
    // A close the server answered shows its issues where the page showed them while it waited, but
    // for issues someone else changed (`mayMove`); a deletion's are judged by the writes after it.
    const judged =
      write._tag === "SprintClose" ? settled.status === "fulfilled" : !endsSprint(write)
    if (write._tag === "SprintClose" && judged && !unknown) count("sprint closed")
    // A close's answer brings the plans of the issues it moved as the server has them, so, as a
    // read does, it may bring what someone else changed; a write on its way beside such an issue,
    // or at an end of a list that holds it, then shows where the server will put it (`mayMove`).
    const brought =
      settled.status === "fulfilled" && write._tag === "SprintClose"
        ? (settled.value as CloseSprintResult).moved.flatMap((issue) =>
            foreign.has(issue.key) ? [issue.key] : [],
          )
        : []
    if (!judged || unknown) return { settled, except: null }
    // A saved close whose answer leaves out an issue a cache has in its sprint reads the boards and
    // plans again (`leftOut`), so, as any read does (`brought` in `happen`), it may bring what
    // someone else changed besides the issues its answer brought; every write on its way then
    // shows where the server will put it.
    const factsNow = heldFacts()
    const readBrought =
      readsLanded() !== landedBefore &&
      [...foreign].some(
        (key) =>
          !brought.includes(key) &&
          JSON.stringify([...(factsBefore.get(key) ?? [])].sort()) !==
            JSON.stringify([...(factsNow.get(key) ?? [])].sort()),
      )
    if (readBrought) count("read after close")
    const except = readBrought ? new Set(queuedWrites().map(writtenKey)) : new Set<string>()
    return { settled, except, brought }
  }

  /** When each cached board and plan read landed, which changes only when one is read again. */
  const readsLanded = () => {
    const reads = orgReads(client.queryClient, "acme")
    return JSON.stringify(
      [...reads.boards, ...reads.plans].map(([id, read]) => [id, read.landedAt ?? read.readAt]),
    )
  }

  /**
   * Waits for the reads of a board the member deleted to answer 404, which they do at once. The
   * sync starts them once TanStack Query, in a task of its own, tells it the deletion ended, so
   * without the wait they land in the next event, which then shows what the deletion changed. A
   * read of the board that the run holds, as one a page opened before the deletion, lands first,
   * since nothing else would let it.
   */
  const deletedBoardAnswered = async (board: string) => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const view of client.reading()) if (view.board === board) await client.land(view)
    const cache = client.queryClient.getQueryCache()
    const inFlight = () =>
      [boardQueryKey("acme", board), planQueryKey("acme", board)].flatMap(
        (queryKey) => cache.find({ queryKey, exact: true, fetchStatus: "fetching" }) ?? [],
      )
    for (let reads = inFlight(); reads.length > 0; reads = inFlight()) {
      await Promise.allSettled(reads.map((read) => read.promise))
    }
  }

  /** The turn of a settings save or a board deletion, which changes what the board shows. */
  const settingsTurn = async (request: UpdateBoardRequest | DeleteBoardRequest, how: Ending) => {
    const settled = await endAs(how)
    settingsAt.set(request.board, event)
    settingsChanged.add(request.board)
    const outcome =
      settled.status === "fulfilled"
        ? "saved"
        : ((settled.reason as RequestFailed).code ?? "failed")
    ended.push(`${"repos" in request ? "settings" : "delete"} ${outcome}`)
    if (!("repos" in request) && settled.status === "fulfilled") {
      await deletedBoardAnswered(request.board)
      deleted.add(request.board)
      count("delete")
    } else if ("repos" in request) {
      count(settled.status === "fulfilled" ? "settings saved" : "settings refused")
    }
    return { settled, except: null }
  }

  const endTurn = async (how: Ending) => {
    const next = client.queued()[0] as
      | OrgWrite
      | UpdateBoardRequest
      | DeleteBoardRequest
      | SprintWrite
      | EpicRecordWrite
      | undefined
    if (next === undefined) return { settled: undefined, except: null }
    if (!("_tag" in next)) return settingsTurn(next, how)
    if (isSprintWrite(next)) return sprintTurn(next, how)
    if (isEpicRecordWrite(next)) return epicTurn(next, how)
    const write = next
    const label = `event ${event}: ${write._tag} of ${writtenKey(write)}`
    const afterFailedMove = skipsMove(write)
    const differ = await listsDiffer(write)
    const ownElsewhere = await ownListElsewhere(write)
    const was =
      write._tag === "Move" && write.origin !== "undo"
        ? await serverPlace(write.board, write.cardMove.key)
        : undefined
    const sentBefore = client.sent.length
    const failedBefore = client.failedRequests.length
    const shown = client.views()
    // What the write was ranked among as its turn comes, the reads, since every write made before
    // it has ended, and where it ranked its issue among them. A later write on its way may show
    // either elsewhere.
    const reads = orgReads(client.queryClient, "acme")
    const now = orgQueue(client.queryClient, "acme")
    const queue = {
      ...now,
      changing: now.changing.filter((change) => change._tag !== "Settings"),
    }
    const known = project(reads, { ...queue, pending: [] })
    const ranked = project(reads, { ...queue, pending: [write] })
    // Whether the pages know the settings of the write's board as the server has them. Otherwise
    // the pages may have shown the write nowhere, by settings that do not take it, or where the
    // server's do not put it, as after someone else saved them unread or the member's save failed.
    const settingsOf = (board: ShownBoard | undefined) =>
      board === undefined ? null : JSON.stringify([board.board.repos, board.board.hidden])
    // An estimate names no board, so no board's settings change where the server puts it.
    const settingsKnown =
      isFieldWrite(write) ||
      (!deleted.has(write.board) &&
        settingsOf(known.boards.get(write.board)) ===
          settingsOf(await client.fetchBoard(write.board).catch(() => undefined)))
    const endsWas = endsRanked(queuedWrites())
    const rowsBefore = await planRows()
    const writesBefore = forgejoWrites()
    // Sometimes a repository's listing fails while the server answers this write.
    const listing = how === "step" && random(6) === 0 ? (pick(random, REPOS) ?? null) : null
    listingFor = listing
    // The server stores an estimate whatever the plan holds, so only a placement's or move's plan
    // can be refused.
    if (how === "refuse" && !isFieldWrite(write)) d1.arm()
    const listBefore = write._tag === "Place" ? await serverList(write.placement.key) : null
    const turnEvent = event
    const turnAt = Date.now()
    if (!isFieldWrite(write) && knownGone(write.board)) sentOnGone.add(write)
    turning = write
    const settled = await endAs(how).finally(() => {
      turning = undefined
    })
    d1.disarm()
    listingFor = null
    failingListing = null
    ended.push(
      settled.status === "fulfilled"
        ? `${write._tag} ${fullySaved(settled) ? "saved" : "unplaced"}`
        : `${write._tag} ${(settled.reason as Partial<RequestFailed>).code ?? (settled.reason as Error).name}`,
    )
    // The server saved or refused a write whose answer a gateway lost as its own answer says, which
    // the checks below judge. The client took it as failed: it read the plans again, and its notice
    // may offer Retry.
    const lostAnswer = client.sent.length > sentBefore ? lostAnswerOf(how) : undefined
    const judged: Settled =
      lostAnswer === undefined
        ? settled
        : lostAnswer.status === 200
          ? { status: "fulfilled", value: lostAnswer.json }
          : {
              status: "rejected",
              reason: new RequestFailed(
                lostAnswer.json.error ?? "",
                lostAnswer.status,
                lostAnswer.json.code,
              ),
            }
    if (lostAnswer !== undefined) {
      count("lost")
      rejected.add(write)
      if (write._tag !== "Create") failedWrites.push(write)
      if (settled.status === "rejected") failedAs.set(write, settled.reason as Error)
      if (random(2) === 0) followUps.push(ROLL.retry)
    }
    const reason = settled.status === "rejected" ? settled.reason : undefined
    if (write._tag === "Place" && reason !== undefined && failedRequestAs(reason) === "unknown") {
      const { key } = write.placement
      listUnknown.set(key, [...(listUnknown.get(key) ?? []), { write, at: turnAt }])
    }
    expect(reason instanceof MoveSkipped, `${label}: skipped`).toBe(afterFailedMove)
    if (reason instanceof NeighbourNotSaved) expectRefusedBeside(write, reason, label)
    // The client sends a placement whatever list the member's writes before it left its issue in,
    // and the server refuses one whose issue or neighbour is in another list than it names.
    if (differ && !(reason instanceof NeighbourNotSaved)) {
      expect(
        client.sent.length + client.failedRequests.length,
        `${label}: sent although its lists differ`,
      ).toBe(sentBefore + failedBefore + 1)
      expect(judged.status, `${label}: refused, its lists differ`).toBe("rejected")
    }
    const created = createdKey(judged)
    if (judged.status === "rejected") {
      rejected.add(write)
      if (skipped(judged.reason)) {
        count("skipped")
        return { settled, except: null }
      }
      const { reason } = judged
      expect(reason, label).toBeInstanceOf(RequestFailed)
      const failure = reason as RequestFailed
      if (client.failedRequests.length > failedBefore) {
        count("failed")
        expect(failure.status, label).toBe(502)
        if (write._tag !== "Create") failedWrites.push(write)
        failedAs.set(write, failure)
        // Often the member clicks Retry on its notice.
        if (random(2) === 0) followUps.push(ROLL.retry)
        return { settled, except: null }
      }
      // The server refused it before writing anything, in Forgejo or in D1.
      const request = client.sent.slice(sentBefore).at(-1)?.body
      const refused = `${label}: ${failure.code} for ${JSON.stringify(request)}`
      expect(await planRows(), refused).toEqual(rowsBefore)
      expect(forgejoWrites(), refused).toBe(writesBefore)
      if (how === "refuse" && write._tag === "Place" && failure.code === "plan_changed") {
        // The server answers a placement whose plan it did not store 409, and a move 200.
        count("place refused")
      } else if (failure.code === "off_board" || failure.code === "column_hidden") {
        // The board as the server has it when the write comes no longer takes it, whenever a
        // settings save, the member's or someone else's, changed it: it does not read the
        // repository, or it hides the column. The refusal changed nothing, so the board as the
        // server has it now is the board it had then.
        count("off board")
        // No repository is renamed here, so an estimate, which names no board, is never off one.
        if (isFieldWrite(write)) throw new Error(`${refused}: an estimate was off the board`)
        const named = request as { readonly repo: string; readonly toColumn?: string }
        const column = named.toColumn ?? (request as { readonly column?: string }).column
        const { board, allColumns } = await client.fetchBoard(write.board)
        const reads = board.repos.some((name) => name.toLowerCase() === named.repo.toLowerCase())
        const hidden = allColumns.find(
          (each) => each.key === column && board.hidden.includes(each.key),
        )
        expect(!reads || hidden !== undefined, refused).toBe(true)
        expect([failure.code, failure.message], refused).toEqual(
          reads
            ? ["column_hidden", `The board no longer shows the ${hidden?.title} column`]
            : ["off_board", `The board no longer shows ${named.repo}`],
        )
      } else if (failure.code === "epic_not_found") {
        // The member deleted the epic after the picker listed it, and the deletion came first.
        count("epic gone")
        expect(write._tag === "Epic" && epicsDeleted.has(write.epic?.id ?? -1), refused).toBe(true)
      } else if (failure.code === "issue_closed") {
        // The issue was closed when the placement came, by someone else or because the member's
        // own write that would have opened it failed. The refusal changed nothing.
        count("closed")
        const named = request as { readonly repo: string; readonly number: number }
        expect(write._tag, refused).toBe("Place")
        expect(forgejo.issue("acme", named.repo, named.number)?.state, refused).toBe("closed")
        expect(failure.message, refused).toBe(`${named.repo}#${named.number} is closed`)
      } else if (failure.code === "board_not_found") {
        count("board gone")
        expect(!isFieldWrite(write) && deleted.has(write.board), refused).toBe(true)
      } else if (failure.code === "board_read_failed") {
        // The server finds an end only from a listing of every repository of the board.
        count("read failed")
        expect(listing, refused).not.toBeNull()
      } else {
        // A request names what the member saw, so the server refuses one only when it names an
        // issue whose place the page could not know (`placeUnknown`), as one that someone else
        // changed and no read of the member's brought, or one placed beside such an issue or at an
        // end of a list where the server found another issue than the page showed, or one whose
        // own write the page showed by settings that changed after it was made. A Retry names the
        // neighbours of the drop it sends again, which may have moved since, and an Undo the
        // column the move it takes back left the card in, and a Retry into a sprint the list its
        // drop named, which the member's deletion on its way since removed. A placement goes
        // whatever list its issue or a neighbour is in, and the server refuses one that names
        // another list than it has them in (`listsDiffer`).
        count("conflict")
        // A placement into a sprint that is gone answers 409, as every other conflict does.
        expect(failure.status, refused).toBe(409)
        // A placement names every stay the member's own writes can have left its issue at
        // (`placedFrom`), so the server finds the issue at none of them only when someone else
        // moved it.
        if (ownElsewhere && write._tag === "Place") {
          count("list unknown")
          expect(
            ownListUnknown(write),
            `${refused}: its issue was in another list than it named, which the client could tell`,
          ).toBe(true)
        }
        const named = namedIssues(request)
        expect(
          named.some((key) => placeUnknown(write, key)) ||
            movedSinceDrop(write, named) ||
            movedSinceUndone(write) ||
            sprintGoneSinceDrop(write) ||
            differ ||
            (aheadOf.get(write) ?? []).some(
              (earlier) =>
                named.includes(saved.get(writtenKey(earlier)) ?? writtenKey(earlier)) &&
                !isFieldWrite(earlier) &&
                (settingsAt.get(earlier.board) ?? -1) >= (madeAt.get(earlier) ?? event),
            ),
          refused,
        ).toBe(true)
      }
      return { settled, except: null }
    }
    if (!fullySaved(judged)) {
      unplaced.add(write)
      count("place refused")
      // It moved its issue all the same, in Forgejo.
      savedAt.set(created ?? writtenKey(write), event)
      cardSavedAt.set(created ?? writtenKey(write), event)
      return { settled, except: null }
    }
    count("saved")
    savedAt.set(created ?? writtenKey(write), event)
    if (write._tag === "Place" && lostAnswer === undefined) {
      placeSavedAt.set(write.placement.key, turnAt)
      placedOut.set(write, { from: listBefore, at: turnEvent })
    }
    // Someone else moved the issue on while the answer waited, so the server has it where they put
    // it, and the member's next placement of it is judged instead.
    if (movedWhileHeld !== null && movedWhileHeld === keyOf(write)) {
      movedWhileHeld = null
      return { settled, except: null }
    }
    if (write._tag === "Move" || write._tag === "Create") {
      cardSavedAt.set(created ?? writtenKey(write), event)
    }
    if (write._tag === "Create" && created !== undefined) saved.set(write.key, created)
    const request = client.sent.slice(sentBefore).at(-1)?.body
    const place = (request as { readonly place?: MovePlace } | undefined)?.place
    // An estimate names no place: one of a New issue goes after every plan of the organization,
    // which `expectWhereSeen` checks against the issue the member saw above it.
    const placing = isFieldWrite(write) ? null : write
    const end =
      placing === null
        ? null
        : placing._tag === "Create"
          ? "top"
          : place?._tag === "End"
            ? place.end
            : null
    // Where the page showed it, as the write ranked it and as the page shows it with the writes
    // made after it, which the member saw when they made those.
    const neighbours =
      end === null || placing === null
        ? []
        : await Promise.all(
            [ranked, shown].map((view) =>
              endNeighbours(placing, view, created ?? writtenKey(placing), end),
            ),
          )
    if (placing !== null && end !== null) endFound.set(placing, neighbours[0]?.fresh)
    // The server put it beside another issue than the page showed, or beside one that someone
    // else changed, whose rank the page did not know.
    const elsewhere = neighbours.some(
      (each) =>
        each.shown !== each.fresh ||
        [each.shown, each.fresh].some((key) => key != null && changedFor(write, key)),
    )
    if (elsewhere) endedElsewhere.add(write)
    const besideChanged =
      namedIssues(request).some((key) => changedFor(write, key)) ||
      elsewhere ||
      crossesChanged(
        ranked,
        // Where the server put it, which the reads hold once it answered: later writes on their
        // way may move the issue again.
        project(orgReads(client.queryClient, "acme"), {
          ...orgQueue(client.queryClient, "acme"),
          pending: [],
          changing: orgQueue(client.queryClient, "acme").changing.filter(
            (change) => change._tag !== "Settings",
          ),
        }),
        known,
        writtenKey(write),
        created ?? writtenKey(write),
        new Set([...foreign, ...[...changedAt.keys()].filter((key) => changedFor(write, key))]),
      )
    await expectBesideNamed(write, created ?? writtenKey(write))
    if (!besideChanged) await expectWhereSeen(write, created ?? writtenKey(write))
    await expectBesideInColumn(write, request)
    // A write to an end lands there on the board as the server has it.
    if (end !== null && placing !== null) {
      await expectAtEnd(placing, created ?? writtenKey(placing), end)
    }
    const undone = undoOf.get(write)
    if (undone !== undefined && !besideChanged) await expectUndone(undone, writtenKey(write))
    const value = judged.value as Partial<MoveCardResult> & {
      readonly request?: { readonly fromColumn: string; readonly toColumn: string }
    }
    if (write._tag === "Move" && was !== undefined && value.was !== undefined) {
      // The answer says where the server had the card, which Undo puts it back to.
      expect(value.was, `${label}: was`).toEqual(was)
    }
    if (
      write._tag === "Move" &&
      write.origin !== "undo" &&
      value.card !== undefined &&
      value.was !== undefined &&
      value.request?.fromColumn !== value.request?.toColumn
    ) {
      const undo = issueMove(write, value.card, undoMove(value.card.key, value.was))
      offered.push({ board: write.board, undo, was, at: event })
      // Often the member clicks Undo on its notice, and the Undo goes.
      if (random(2) === 0) followUps.push(ROLL.undo, ROLL.step)
    }
    // It lands beside that issue as the server has it, and so do the writes on their way beside it.
    // So does a write whose board's settings the pages did not know: they may have shown it
    // nowhere, as by settings that do not take it, and so every write on its way beside it.
    // The client read the boards and plans again after a lost answer, which brings what someone
    // else changed too.
    if (lostAnswer !== undefined) return { settled, except: null }
    return {
      settled,
      except: new Set(
        besideChanged || !settingsKnown
          ? [
              writtenKey(write),
              ...rankedBeside(created ?? writtenKey(write), [endsWas, endsRanked(queuedWrites())]),
            ]
          : [],
      ),
    }
  }

  /**
   * `key` and the issues of the writes on their way that the pages rank beside it wherever it goes:
   * dropped beside it, or at an end of a list where it is the next planned issue by one of `ends`
   * (`endsRanked`), and in turn beside one of those.
   */
  const rankedBeside = (
    key: string,
    ends: ReadonlyArray<ReadonlyMap<OrgWrite, string | null | undefined>>,
  ) => {
    const keys = new Set([key])
    for (const queued of queuedWrites()) {
      const beside = [...besideOf(queued), ...ends.map((each) => each.get(queued))]
      if (beside.some((each) => each != null && keys.has(saved.get(each) ?? each))) {
        keys.add(saved.get(writtenKey(queued)) ?? writtenKey(queued))
      }
    }
    return keys
  }

  /** The cards of a board that a member can pick up: not new issues, which have no number yet. */
  const movable = (cards: ReadonlyArray<ShownCard> = []) =>
    cards.filter((card) => !isNewIssue(card.key))

  /**
   * Where a drop goes among `others`: often directly beside the issue the member wrote last, as a
   * member drags one card below another they just placed, and anywhere otherwise.
   */
  const dropAt = (others: ReadonlyArray<ShownCard>) => {
    const last = others.findIndex((each) => each.key === lastWritten)
    return last !== -1 && random(3) !== 0 ? last + random(2) : random(others.length + 1)
  }

  /**
   * A drop on `board` of `again`, the issue written last, or of any card. A filtered drop hides a
   * repository's cards, or, on a board with an active sprint, every card outside it, as the board
   * does unless the address shows all issues.
   */
  const dropOn = (board: string, filtered: boolean, again?: string) => {
    const shown = client.views().boards.get(board)
    const hiddenRepo = pick(random, REPOS)
    const sprint = hiddenRepo === "docs" ? (shown?.sprint?.id ?? null) : null
    const visible = (card: ShownCard) =>
      !filtered ||
      (sprint === null ? card.repo !== hiddenRepo : matchesFilters(card, SPRINT_VIEW, "", sprint))
    const cards = movable(shown?.cards).filter(visible)
    const card =
      again === undefined ? pick(random, cards) : cards.find((each) => each.key === again)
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
    if (write !== undefined && filtered && sprint !== null) count("sprint drop")
    return write === undefined ? undefined : card.key
  }

  const toTop = (board: string) => toColumnEnd(board, "top")

  /** A move on `board` of a card from another column to `end` of a column, often `followColumn`. */
  const toColumnEnd = (board: string, end: "top" | "bottom") => {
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
        target: { _tag: "End", end },
      }),
    )
    madeOn(write, { kind: "board", board }, card.key)
    return card.key
  }

  /**
   * A move on `board` of `key` to the top of a column where the board shows no other planned card,
   * which keeps its rank, as the server keeps it.
   */
  const toLoneEnd = (board: string, key: string) => {
    const shown = client.views().boards.get(board)
    if (shown?.cards.some((each) => each.key === key) !== true) return undefined
    const lone = shown.columns.filter((column) =>
      columnCards(shown.cards, column.key).every((each) => each.plan === null || each.key === key),
    )
    const column = pick(random, lone)?.key
    if (column === undefined) return undefined
    const write = made(() =>
      client.move(board, { key, toColumn: column, target: { _tag: "End", end: "top" } }),
    )
    madeOn(write, { kind: "board", board }, key)
    return key
  }

  /** A placement on the plan of `board` of `again`, the issue written last, or of any issue. */
  const placeOn = (board: string, again?: string) => {
    const plan = client.views().plans.get(board)
    if (plan === undefined) return undefined
    const lists = planLists(plan)
    const items = movable([...lists.backlog, ...lists.fresh])
    const item =
      again === undefined ? pick(random, items) : items.find((each) => each.key === again)
    if (item === undefined) return undefined
    const choice = random(4)
    const others = lists.backlog.filter((each) => each.key !== item.key)
    const at = dropAt(others)
    try {
      const write = made(() =>
        client.place(board, {
          key: item.key,
          // A drop names its neighbours as the Plan page does, or the end it was dropped at.
          toSprint: null,
          target:
            choice < 2
              ? { _tag: "End", end: choice === 0 ? "top" : "bottom" }
              : dropPlace({
                  afterKey: others[at - 1]?.key ?? null,
                  beforeKey: others[at]?.key ?? null,
                }),
        }),
      )
      madeOn(write, { kind: "plan", board }, item.key)
      return item.key
    } catch {
      // The page says the issue did not move, and sends nothing.
      return undefined
    }
  }

  /**
   * The member drops an open issue of the plan of `board` (`wanted`, or any) into one of its
   * sprints, or one of a sprint's into another list: beside the issues the list shows, closed ones
   * too, or at an end.
   */
  const sprintPlaceOn = (board: string, wanted?: string) => {
    const plan = client.views().plans.get(board)
    if (plan === undefined) return undefined
    const lists = planLists(plan)
    const sprints = sprintLists(lists)
      .filter((list) => takesPlacement(plan, list.sprint.id))
      .map((list) => ({ sprint: list.sprint.id as number | null, items: list.items }))
    const inSprints = sprints.flatMap((list) => list.items)
    const open = movable([...lists.backlog, ...lists.fresh, ...inSprints]).filter(
      (each) => each.state === "open",
    )
    const item =
      wanted === undefined ? pick(random, open) : open.find((each) => each.key === wanted)
    if (item === undefined) return undefined
    const targets =
      item.plan?.sprint == null ? sprints : [...sprints, { sprint: null, items: lists.backlog }]
    const target = pick(random, targets)
    if (target === undefined) return undefined
    const choice = random(4)
    const others = target.items.filter((each) => each.key !== item.key)
    const at = dropAt(others)
    try {
      const write = made(() =>
        client.place(board, {
          key: item.key,
          toSprint: target.sprint,
          target:
            choice < 2
              ? { _tag: "End", end: choice === 0 ? "top" : "bottom" }
              : dropPlace({
                  afterKey: others[at - 1]?.key ?? null,
                  beforeKey: others[at]?.key ?? null,
                }),
        }),
      )
      madeOn(write, { kind: "plan", board }, item.key)
      return item.key
    } catch {
      return undefined
    }
  }

  /**
   * The member adds a sprint to the plan of `board`, or changes one the server has saved whose menu
   * waits on nothing (`sprintWait`): redates or starts it, or deletes it. Answers what it did.
   */
  const sprintWriteOn = (board: string, roll: number) => {
    const views = client.views()
    const plan = views.plans.get(board)
    if (plan === undefined || deleted.has(board)) return undefined
    const { changing } = orgQueue(client.queryClient, "acme")
    const free = plan.sprints.filter(
      (sprint) => sprintWait(sprint.id, changing, views.behind) === undefined,
    )
    const sprint = pick(random, free)
    if (roll < 189 || sprint === undefined) {
      if (plan.sprints.length >= 4) return undefined
      sprintCount += 1
      client.addSprint(board, {
        name: `Sprint ${sprintCount}`,
        startsOn: "2026-12-01",
        endsOn: "2026-12-14",
      })
      return "sprint add" as const
    }
    if (roll < 195) {
      client.changeSprint(
        board,
        sprint.id,
        sprint.state === "planned" && random(2) === 0
          ? "SprintStart"
          : { name: sprint.name, startsOn: sprint.startsOn, endsOn: `2026-12-${20 + random(9)}` },
      )
      return "sprint change" as const
    }
    client.changeSprint(board, sprint.id, "SprintDelete")
    return "sprint delete" as const
  }

  /**
   * The member closes the active sprint of the plan of `wanted`, or of the default board when the
   * pages hold no sprint of it, into one of the board's planned sprints or the backlog; without an active
   * sprint whose menu waits on nothing (`sprintWait`), they start a planned one. Answers what they
   * did.
   */
  const sprintCloseOn = (wanted: string) => {
    const views = client.views()
    const { plans } = views
    const board = [wanted, "default"].find(
      (each) => !deleted.has(each) && (plans.get(each)?.sprints.length ?? 0) > 0,
    )
    const plan = board === undefined ? undefined : plans.get(board)
    if (board === undefined || plan === undefined) return undefined
    const { changing } = orgQueue(client.queryClient, "acme")
    const free = plan.sprints.filter(
      (sprint) => sprintWait(sprint.id, changing, views.behind) === undefined,
    )
    const active = free.find((sprint) => sprint.state === "active")
    if (active === undefined) {
      const planned = pick(
        random,
        free.filter((sprint) => sprint.state === "planned"),
      )
      if (planned === undefined || plan.sprints.some((sprint) => sprint.state === "active")) {
        return undefined
      }
      client.changeSprint(board, planned.id, "SprintStart")
      return "sprint change" as const
    }
    const into = pick(
      random,
      plan.sprints.filter((sprint) => sprint.state === "planned" && !isNewSprint(sprint.id)),
    )
    client.changeSprint(board, active.id, { rollover: random(3) === 0 ? null : (into?.id ?? null) })
    return "sprint close" as const
  }

  /**
   * The member sets an issue's estimate in its preview on the plan of `board`: mostly a common
   * one, sometimes another number, and sometimes none. An estimate of a New issue puts it after
   * every plan, where the member then sees it.
   */
  const estimateOn = (wanted: string) => {
    // The plan of `wanted`, or another the pages hold when its page has not read it.
    const plans = client.views().plans
    const board = plans.has(wanted) ? wanted : pick(random, [...plans.keys()])
    const plan = board === undefined ? undefined : plans.get(board)
    if (board === undefined || plan === undefined) return undefined
    const lists = planLists(plan)
    const item = pick(random, movable([...lists.backlog, ...lists.fresh]))
    if (item === undefined) return undefined
    const choice = random(6)
    const points = choice === 0 ? null : choice === 1 ? random(101) : (pick(random, COMMON) ?? 3)
    const write = made(() => client.estimate(board, item.key, points))
    if (write.fromNew && write.points !== null) madeOn(write, { kind: "plan", board }, item.key)
    return { key: item.key, board }
  }

  /**
   * The member chooses an issue's epic in its preview on the plan of `board`: one of the open epics
   * the picker lists as it opens, or none. A choice for a New issue puts it after every plan, where
   * the member then sees it.
   */
  const chooseEpicOn = async (wanted: string) => {
    const plans = client.views().plans
    const board = plans.has(wanted) ? wanted : pick(random, [...plans.keys()])
    const plan = board === undefined ? undefined : plans.get(board)
    if (board === undefined || plan === undefined) return undefined
    const lists = planLists(plan)
    const item = pick(random, movable([...lists.backlog, ...lists.fresh]))
    if (item === undefined) return undefined
    const open = await readJson<{ epics: ReadonlyArray<{ id: number; title: string }> }>(
      "/api/epics/open?org=acme",
    )
    const epic = random(4) === 0 ? null : (pick(random, open.epics) ?? null)
    const write = made(() => client.chooseEpic(board, item.key, epic))
    if (write.fromNew && write.epic !== null) madeOn(write, { kind: "plan", board }, item.key)
    return { key: item.key, board }
  }

  /**
   * The member renames or deletes an epic on the Epics page, as its read shows it now, which changes
   * the chips of the epic's issues once the server saved it, or adds one, as also when none shows.
   */
  const epicRecordOn = async (kind: "rename" | "delete" | "add") => {
    const { epics } = await readJson<{
      epics: ReadonlyArray<{ id: number; title: string; version: number; state: "open" | "closed" }>
    }>("/api/epics?org=acme")
    const epic = kind === "add" ? undefined : pick(random, epics)
    if (epic === undefined) {
      client.writeEpic({ _tag: "EpicCreate", org: "acme", title: `Epic ${event}` })
      return "epic add" as const
    }
    const named = { org: "acme", epic: epic.id, version: epic.version } as const
    if (kind === "delete") {
      client.writeEpic({ ...named, _tag: "EpicDelete", title: epic.title })
      return "epic delete" as const
    }
    client.writeEpic({
      ...named,
      _tag: "EpicUpdate",
      title: `${epic.title.split(" ")[0]} ${event}`,
      state: epic.state,
      was: { title: epic.title, state: epic.state },
    })
    return "epic rename" as const
  }

  /**
   * The turn of an epic record write: a rename or deletion the server saved changes the chips of
   * the epic's issues, which every board and plan shows once the writes are done; one it refused,
   * as for a version an earlier rename of the member's changed, changes nothing.
   */
  const epicTurn = async (write: EpicRecordWrite, how: Ending) => {
    const settled = await endAs(how)
    const outcome =
      settled.status === "fulfilled"
        ? "saved"
        : ((settled.reason as RequestFailed).code ?? "failed")
    ended.push(`${write._tag} ${outcome}`)
    const savedThere = settled.status === "fulfilled" || lostAnswerOf(how)?.status === 200
    count(savedThere ? "epic saved" : "epic refused")
    if (how === "lose") count("lost")
    if (savedThere && write._tag === "EpicDelete") epicsDeleted.add(write.epic)
    return { settled, except: null }
  }

  const createOn = (board: string) => {
    const shown = client.views().boards.get(board)
    const column = columnFor((shown?.columns ?? []).filter((each) => each.key !== "done"))
    const repo = pick(random, shown?.board.repos ?? [])
    if (column === undefined || repo === undefined) return undefined
    // The composer puts it in the board's active sprint, unless the address shows all issues.
    const all = event % 3 === 0 ? ALL_ISSUES : null
    // The repository that has the name now, as the organization's listing the composer takes the
    // id from names it.
    const repoId = forgejo.repoId("acme", repo)
    const write = made(() =>
      client.create(board, { repo, repoId, title: `New ${event}`, column }, all),
    )
    if (write.sprint !== null) count("sprint create")
    lastWritten = write.key
    madeOn(write, { kind: "board", board }, write.key)
    return column
  }

  /** Whether a later write on its way was dropped beside the issue `write` writes. */
  const restsOn = (write: OrgWrite) =>
    queuedWrites().some((later) => later !== write && besideOf(later).includes(writtenKey(write)))

  /**
   * Someone else re-ranks an issue, moves it to another column or, on the plan of the default
   * board, to another list (`wanted`, or often one a placement of the member's on its way places),
   * or closes it. Then one page of the member's often reads it (`reads`, or any), when no write or
   * read is on its way, or opens and reads it, once the answer to the request on its way came.
   */
  const changeElsewhere = async (
    kind: "foreign" | "foreign move" | "foreign close" | "foreign list",
    wanted?: string,
    reads?: ViewId,
  ) => {
    let key: string | undefined
    let repoName = ""
    /** The column the issue was in, where the member's next write often goes. */
    let from: string | null = null
    if (kind === "foreign list") {
      const plan = await client.fetchPlan("default")
      const lists = planLists(plan)
      const sprints = plan.sprints.filter((sprint) => sprint.state !== "closed")
      const items = [...lists.backlog, ...sprintLists(lists).flatMap((list) => list.items)].filter(
        (item) => item.state === "open",
      )
      const placing = new Set(
        queuedWrites().flatMap((write) => (write._tag === "Place" ? [write.placement.key] : [])),
      )
      const placed = items.filter((item) => placing.has(item.key))
      const item =
        wanted !== undefined
          ? items.find((each) => each.key === wanted)
          : pick(random, placed.length > 0 && random(2) === 0 ? placed : items)
      const at = item?.plan?.sprint ?? null
      const to = pick(
        random,
        [null, ...sprints.map((sprint) => sprint.id)].filter((list) => list !== at),
      )
      if (item === undefined || to === undefined) return undefined
      const response = await postJson(call, cookie, "/api/plan/place", {
        org: "acme",
        board: "default",
        repo: item.repo,
        number: item.number,
        repoId: item.repoId,
        from: [stayOf(item.plan)],
        toSprint: to,
        place: { _tag: "End", end: random(2) === 0 ? "top" : "bottom" },
      })
      if (response.status === 200) {
        key = item.key
        repoName = item.repo
        from = item.column
        const { plan: placedPlan } = (await response.json()) as PlanResult
        changedFacts.set(item.key, factsOf({ ...item, plan: placedPlan }))
      }
    } else if (kind === "foreign") {
      const backlogNow = planLists(await client.fetchPlan("default")).backlog
      const item = pick(random, backlogNow)
      const others = backlogNow.filter((each) => each.key !== item?.key)
      // Often to an end, where the member's moves to the top and new issues go.
      const at = [0, 0, others.length, random(others.length + 1)][random(4)] ?? 0
      if (item === undefined) return undefined
      const response = await postJson(call, cookie, "/api/plan/place", {
        org: "acme",
        board: "default",
        repo: item.repo,
        number: item.number,
        repoId: item.repoId,
        from: [stayOf(item.plan)],
        toSprint: null,
        place: placeBetween(others[at - 1], others[at]),
      })
      if (response.status === 200) {
        key = item.key
        repoName = item.repo
        from = item.column
        const { plan } = (await response.json()) as PlanResult
        changedFacts.set(item.key, factsOf({ ...item, plan }))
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
        board: "default",
        repo: card.repo,
        repoId: card.repoId,
        number: card.number,
        fromColumn: card.column,
        toColumn: column,
        place: placeBetween(planned[at - 1], planned[at]),
      })
      if (response.status === 200) {
        key = card.key
        repoName = card.repo
        from = card.column
        changedFacts.set(card.key, factsOf(((await response.json()) as MoveCardResult).card))
      }
    }
    if (key === undefined) return undefined
    count(kind)
    changedAt.set(key, event)
    // A read in flight took its answer before the change. While writes wait, a page reads only as
    // it opens.
    const writing = client.waiting().length > 0
    const readable = writing
      ? unopened.filter(openable)
      : views.filter((each) => !unopened.some(sameView(each)))
    // A plan lists every open issue of its repositories, so its read shows a close as one leaves
    // out.
    const plans = readable.filter((each) => each.kind === "plan")
    const view =
      reads ??
      (client.reading().length > 0 || random(4) === 0
        ? undefined
        : pick(random, kind === "foreign close" && plans.length > 0 ? plans : readable))
    if (view === undefined) {
      foreign.add(key)
      if (random(2) === 0) {
        followUps.push(random(2) === 0 ? ROLL.top : ROLL.create)
        followColumn = from
      }
      return key
    }
    const queryKey =
      view.kind === "board" ? boardQueryKey("acme", view.board) : planQueryKey("acme", view.board)
    const readBefore = client.queryClient.getQueryState(queryKey)?.dataUpdatedAt
    if (writing) {
      count("open while writing")
      await openView(view)
    } else {
      await client.refresh(view)
    }
    const lands = async () => {
      await client.land(view)
      // A read that lists the issue shows it as it is on every page. One that leaves it out,
      // though it would show it in the column it was in, takes it off every page until a read
      // lists it; one that would not show it there brings nothing, though a write on its way may
      // show it there. A page that opens while writes wait, with a read the cache kept, shows that
      // read and reads nothing, so it brings nothing either.
      const shown = client.views()
      const read =
        view.kind === "board" ? shown.boards.get(view.board) : shown.plans.get(view.board)
      const answer = client.queryClient.getQueryData<Board | Plan>(queryKey)
      const listed = answer === undefined ? [] : "cards" in answer ? answer.cards : answer.items
      const wouldShow =
        read !== undefined &&
        readsRepo(read, repoName) &&
        ("cards" in read ? read.columns.some((column) => column.key === from) : from !== "done")
      if (client.queryClient.getQueryState(queryKey)?.dataUpdatedAt === readBefore) {
        foreign.add(key)
      } else if (!listed.some((card) => card.key === key)) {
        ;(wouldShow ? missing : foreign).add(key)
      }
      // Often the member then leaves that page for longer than TanStack Query keeps a read that
      // no page shows, while the other pages show what they read before it.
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
    }
    // While the request of the write whose turn it is waits for its answer (`turning`), a page
    // sends no read (`afterRequests`): the page's read goes once the answer came, and lands then.
    if (turning === undefined) await lands()
    else afterAnswer = lands
    return key
  }

  /**
   * New repositories or hidden columns for a board, at random, among `repos`: the member's
   * settings dialog offers only the repositories they can read.
   */
  const newSettings = (
    repos: ReadonlyArray<string> = REPOS,
  ): { readonly repos?: Array<string>; readonly hidden?: Array<string> } => {
    if (random(2) === 0) {
      const chosen = repos.filter(() => random(2) === 0)
      return { repos: chosen.length === 0 ? [pick(random, repos) ?? "web"] : chosen }
    }
    return { hidden: COLUMNS.filter(() => random(4) === 0).slice(0, 2) }
  }

  /** Whether a board other than the default one is there to change, as far as anyone knows. */
  const changeable = (board: string) => board !== "default" && !deleted.has(board)

  const settingsOn = (board: string) => {
    if (!changeable(board) || client.views().boards.get(board) === undefined) return false
    client.saveSettings(board, newSettings(REPOS.filter((repo) => repo !== blocked)))
    settingsChanged.add(board)
    return true
  }

  /**
   * `repos` without the repository of an issue that a move or placement on its way was dropped
   * beside, when one is and another repository stays; otherwise without one at random.
   */
  const withoutNeighbour = (repos: ReadonlyArray<string>) => {
    const named = queuedWrites().flatMap((write) => besideOf(write))
    const repoOf = (key: string | null) => /^acme\/(.+)#\d+$/.exec(key ?? "")?.[1]
    const neighbour = pick(
      random,
      repos.filter((repo) => named.some((key) => repoOf(key) === repo)),
    )
    const off = neighbour ?? pick(random, repos)
    const kept = repos.filter((repo) => repo !== off)
    return kept.length > 0 ? kept : [...repos]
  }

  /**
   * Someone else saves new settings of a board. In the lost seeds that board may be the default
   * one, which then stops reading the repository of an issue a drop on its way names: the reads
   * after a lost answer can leave the drop beside issues that no read lists.
   */
  const settingsElsewhere = async (board: string) => {
    if (!changeable(board) && !(board === "default" && rolls === "lost")) return false
    const current = (await client.fetchBoard(board)).board
    const change = board === "default" ? { repos: withoutNeighbour(current.repos) } : newSettings()
    const response = await postJson(call, cookie, "/api/boards/update", {
      org: "acme",
      board,
      version: current.version,
      name: current.name,
      repos: change.repos ?? current.repos,
      columns: current.columns,
      hidden: change.hidden ?? current.hidden,
      dropUnreadable: false,
    })
    if (response.status !== 200) return false
    settingsAt.set(board, event)
    settingsChanged.add(board)
    changedElsewhere.add(board)
    return true
  }

  /** The member deletes a board from its settings dialog, or someone else deletes it. */
  const deleteOne = async (board: string) => {
    if (!changeable(board)) return false
    if (random(2) === 0) {
      if (client.views().boards.get(board) === undefined) return false
      client.deleteBoard(board)
      settingsChanged.add(board)
      count("member delete")
      return true
    }
    const current = (await client.fetchBoard(board)).board
    const response = await postJson(call, cookie, "/api/boards/delete", {
      org: "acme",
      board,
      version: current.version,
    })
    if (response.status !== 200) return false
    deleted.add(board)
    settingsAt.set(board, event)
    settingsChanged.add(board)
    changedElsewhere.add(board)
    count("delete")
    return true
  }

  /**
   * In the list seeds, the answer to a placement the server saves often waits, while someone else
   * moves its issue on to another list and a page of the member's often opens, whose read goes
   * once the answer came and brings that, and the member then drops the issue on from where the
   * page shows it: at once when no page opened. Answers whether the answer waits.
   */
  const holdsAnswer = (write: QueuedWrite | undefined) => {
    if (rolls !== "lists" || write === undefined || !("_tag" in write) || write._tag !== "Place") {
      return false
    }
    if (random(2) !== 0) return false
    holdAnswer = async () => {
      const key = await changeElsewhere(
        "foreign list",
        write.placement.key,
        reservedRead ? undefined : reserved,
      )
      if (key === undefined) return
      count("held answer")
      movedWhileHeld = key
      // The member drops it after the change, which a read may have brought.
      const drop = () => {
        event += 1
        if (sprintPlaceOn("default", key) !== undefined) count("sprint place")
      }
      const read = afterAnswer
      if (read === null) drop()
      else {
        afterAnswer = async () => {
          await read()
          drop()
        }
      }
    }
    return true
  }

  /**
   * Once the answer `holdsAnswer` held came, the read a page sent then lands, and the member does
   * what follows it. The sync's reads start in a task of their own once the write ended
   * (`deletedBoardAnswered`), so this waits for that task first.
   */
  const afterHeldAnswer = async () => {
    const next = afterAnswer
    afterAnswer = null
    if (next === null) return
    await new Promise((resolve) => setTimeout(resolve, 0))
    await next()
  }

  /** Makes one random event happen, and checks what every board and plan shows after it. */
  const happen = async () => {
    event += 1
    const shownBefore = client.views()
    const readsBefore = orgReads(client.queryClient, "acme")
    const before = sequences(shownBefore)
    const factsBefore = heldFacts()
    const writing = client.waiting().length > 0
    const forced = followUps.shift()
    const board = (forced === undefined ? null : followBoard) ?? pick(random, boards) ?? "default"
    if (forced !== undefined) followBoard = null
    const roll = forced ?? random(ROLLS[rolls])
    let except: ReadonlySet<string> | null = new Set()
    /** The issues someone else changed that the answer of the write that ended brought. */
    let answerBrought: ReadonlyArray<string> = []
    const moved = (key: string | undefined, kind: EventKind) => {
      if (key === undefined) return
      count(kind)
      lastWritten = key
      except = new Set([key])
      // A member who writes issues again often does so at once, while the first write waits.
      const placing = kind === "drop" || kind === "top" || kind === "place"
      if (rolls === "again" && placing && random(2) === 0) {
        followUps.push(ROLL.again)
        followBoard = board
      } else if (rolls === "ends" && placing && random(2) === 0) {
        followUps.push(ROLL.alone)
        followBoard = board
      } else if (rolls === "decided" && kind === "place" && random(2) === 0) {
        followUps.push(ROLL.decided)
        followBoard = board
      } else if (rolls === "lost" && writing && random(4) === 0) {
        // Someone else then takes the repository of an issue the drop names off the default board,
        // and the reads after a lost answer of a write ahead of it no longer list that issue.
        followUps.push(ROLL.foreignSettings, ROLL.step)
        followBoard = "default"
      }
    }
    /** A read landed or a page opened, which may bring what someone else changed. */
    const brought = () => {
      // A write on its way beside an issue someone else changed shows where the server will put
      // it once a read brings the change. So does a write to an end of a list, and every write
      // after it, once a read lists there issues no list showed there before, one of which may be
      // that end now: of the repository the member gained access to, of one whose listing failed,
      // or of one the board's settings took on since its own read listed its cards. So does one
      // once a read brings settings of its board that someone else saved, since the server finds
      // the end among the issues the board shows by those.
      const shownNow = client.views()
      const listedBefore = sequences(shownBefore)
      const joined = [...sequences(shownNow)].some(([name, keys]) =>
        keys.some((key) => !listedBefore.get(name)?.includes(key)),
      )
      const queued = queuedWrites()
      if (foreign.size > 0) {
        except = new Set(queued.map(writtenKey))
        return
      }
      const settingsOf = (views: OrgViews, write: BoardWrite) => {
        const shown =
          write._tag === "Place" ? views.plans.get(write.board) : views.boards.get(write.board)
        return JSON.stringify([shown?.board.repos, shown?.board.hidden])
      }
      const firstEnd = queued.findIndex(
        (write) =>
          endOf(write) !== undefined &&
          (joined ||
            (!isFieldWrite(write) &&
              settingsOf(shownBefore, write) !== settingsOf(shownNow, write))),
      )
      // One whose board the read brought settings of that take it no longer, or take it again,
      // shows nowhere, or shows again, by the settings its board has at its turn, which a save on
      // its way after it does not change, or by those it has after every save.
      const readsNow = orgReads(client.queryClient, "acme")
      const queue = orgQueue(client.queryClient, "acme")
      const takenAtTurn = (reads: typeof readsNow, write: BoardWrite) => {
        const index = queue.pending.indexOf(write)
        const upTo = {
          ...queue,
          pending: queue.pending.slice(0, index),
          changing: queue.changing.filter(
            (change) => change._tag !== "Settings" || change.after <= index,
          ),
        }
        return takes(project(reads, upTo), write)
      }
      except = new Set(
        queued
          .filter(
            (write, index) =>
              (firstEnd !== -1 && index >= firstEnd) ||
              (!isFieldWrite(write) &&
                (takes(shownBefore, write) !== takes(shownNow, write) ||
                  takenAtTurn(readsBefore, write) !== takenAtTurn(readsNow, write))),
          )
          .map(writtenKey),
      )
    }
    /** The member clicks Undo on a move's notice, often as soon as the move is saved. */
    const undoOne = () => {
      const offer = offered.splice(random(offered.length), 1)[0]
      if (offer === undefined) return
      const queued = client.queued().length
      const write = client.undo(offer.undo)
      if (write === undefined) {
        count("undo waited")
        expect(client.queued(), `event ${event}: Undo waits`).toHaveLength(queued)
        offered.push(offer)
      } else {
        count("undo")
        noteMade(write, [])
        undoOf.set(write, offer)
        madeAgainOn(write, { kind: "board", board: offer.board }, offer.undo.cardMove.key)
        except = new Set([offer.undo.cardMove.key])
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
      // The member clicks Retry on the notice of a move or placement that failed. It goes whether
      // or not its board or plan shows the issue, as after its repository failed to list.
      const write = failedWrites.splice(random(failedWrites.length), 1)[0]
      if (write !== undefined) {
        const key = writtenKey(write)
        // An estimate's notice and a placement's may offer no Retry, and a placement's into or out
        // of a sprint gone since sends nothing.
        let offersNone = false
        const retried = made(() => {
          const again = client.retry(write)
          if (again !== null) return again
          offersNone = true
          return undefined
        })
        if (retried !== undefined) retryOf.set(retried, retryOf.get(write) ?? write)
        // A placement's Retry sends the request the failed placement sent, never another, and only
        // once Tabulo said that one was not saved, since the server may take it twice otherwise.
        if (retried?._tag === "Place") {
          expect(
            failedRequestAs(failedAs.get(write)),
            `event ${event}: Retry of a placement that may have been saved`,
          ).toBe("notSaved")
          expect(
            [...client.sent, ...client.failedRequests].flatMap(({ path, body }) =>
              path === "/api/plan/place" ? [body] : [],
            ),
            `event ${event}: Retry of a placement`,
          ).toContainEqual(expect.objectContaining(sentPlacement(retried, NO_WRITES)))
        }
        if (offersNone) {
          count("retry offers none")
        } else if (retried === undefined) {
          // Retry of an Undo waits, as Undo does, and its notice offers it again.
          failedWrites.push(write)
        } else {
          if (!isFieldWrite(write)) {
            const view = write._tag === "Move" ? "board" : "plan"
            madeAgainOn(retried, { kind: view, board: write.board }, key)
          }
          moved(key, "retry")
        }
      }
    } else if (roll < 74) {
      // The next write goes. One that a later write was dropped beside often fails or has its
      // place refused, since what the later write does then rests on it.
      const next = client.queued()[0]
      if (next !== undefined) {
        const write =
          "_tag" in next && !isSprintWrite(next) && !isEpicRecordWrite(next) ? next : undefined
        const rested = write !== undefined && restsOn(write)
        // One dropped beside a new issue often fails too: its Retry names the number it got.
        const besideNew =
          write !== undefined && besideOf(write).some((key) => key !== null && isNewIssue(key))
        // A sprint's write fails now and then, as a sprint deletion that writes made after it
        // showed the sprint's issues out of.
        const sprint = "_tag" in next && isSprintWrite(next)
        const how = rested
          ? (["step", "fail", "refuse"] as const)[random(3)]
          : sprint
            ? (["step", "step", "fail"] as const)[random(3)]
            : besideNew && random(2) === 0
              ? "fail"
              : roll < 64
                ? "step"
                : roll < 69
                  ? "fail"
                  : "refuse"
        // In the lost seeds, a placement's or sprint write's request often ends at a gateway:
        // before the server, or after it, with the server's answer lost.
        const lostHow =
          rolls === "lost" && (sprint || write?._tag === "Place")
            ? ([undefined, "gateway", "lose", "lose"] as const)[random(4)]
            : (rolls === "lists" || rolls === "closes") && (sprint || write?._tag === "Place")
              ? ([undefined, undefined, undefined, "gateway", "lose", "lose"] as const)[random(6)]
              : undefined
        const held = lostHow === undefined && (how ?? "step") === "step" && holdsAnswer(write)
        const turn = await endTurn(lostHow ?? how ?? "step")
        except = turn.except
        answerBrought = "brought" in turn ? turn.brought : []
        holdAnswer = null
        await afterHeldAnswer()
        if (held) except = null
        // The member then waits, offline, longer than TanStack Query keeps a write that ended.
        if (rested && random(3) !== 0) followUps.push(ROLL.gap)
      }
    } else if (roll < 78) {
      const view = pick(random, unopened.filter(openable))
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
    } else if (roll < 100) {
      const kind = roll < 95 ? "foreign" : roll < 98 ? "foreign move" : "foreign close"
      const key = await changeElsewhere(kind)
      // A write on its way beside the issue shows where the server will put it once a read
      // brings the change.
      if (key !== undefined) {
        except = new Set([key, ...queuedWrites().map(writtenKey)])
      }
    } else if (roll < 104) {
      // The member saves new settings of a board from its dialog, as the board shows now.
      if (settingsOn(board)) {
        count("settings")
        except = null
      }
    } else if (roll < 107) {
      if (await settingsElsewhere(board)) {
        count("foreign settings")
        except = null
      }
    } else if (roll < 109) {
      if (await deleteOne(board)) except = null
    } else if (roll >= ROLL.bottom) {
      // A card goes to the bottom of a column, as the card menu does not offer.
      moved(toColumnEnd(board, "bottom"), "bottom")
    } else if (roll >= ROLLS.epics) {
      // The member moves the issue they wrote last to a lone end, then another issue to the bottom
      // of that column, directly below it, whose place there the first one's rank decides, and then
      // places a third beside that one on the Plan page.
      const key =
        lastWritten === null || isNewIssue(lastWritten) ? undefined : toLoneEnd(board, lastWritten)
      moved(key, "lone end")
      const column = client
        .views()
        .boards.get(board)
        ?.cards.find((each) => each.key === key)?.column
      if (key !== undefined && column !== undefined) {
        count("decided end")
        followUps.push(ROLL.bottom, ROLL.place)
        followColumn = column
        followBoard = board
      }
    } else if (roll >= ROLLS.closes) {
      // The member chooses an issue's epic in its preview, or renames, deletes, or adds an epic.
      if (roll < 265) {
        const chosen = await chooseEpicOn(board)
        moved(chosen?.key, "epic")
        // Often an issue is then placed beside it, as after a choice put a New issue last.
        if (chosen !== undefined && random(2) === 0) {
          followUps.push(ROLL.place)
          followBoard = chosen.board
        }
      } else {
        count(await epicRecordOn(roll < 268 ? "rename" : roll < 271 ? "delete" : "add"))
      }
    } else if (roll >= ROLLS.lists) {
      // The member closes a board's active sprint, which moves its issues to the sprint they pick
      // or the backlog, and takes the closed ones off the plan.
      const kind = sprintCloseOn(board)
      if (kind !== undefined) {
        count(kind)
        except = null
      }
    } else if (roll >= ROLLS.sprints) {
      // Someone else moves an issue to another list of the default board's plan while the member's
      // writes wait, often one a placement of the member's on its way places.
      const key = await changeElsewhere("foreign list")
      if (key !== undefined) except = new Set([key, ...queuedWrites().map(writtenKey)])
    } else if (roll >= ROLLS.ends) {
      // The member plans sprints on the Plan page: places an issue into or out of a sprint, or
      // adds, changes, or deletes a sprint. Of these only a delete moves issues, back to the
      // backlog; a close, which `sprintCloseOn` makes, moves them too.
      if (roll < 184) {
        // On the plan of a board with sprints, mostly the default board's.
        const withSprints = client.views().plans.get(board)?.sprints.length ?? 0
        moved(sprintPlaceOn(withSprints > 0 ? board : "default"), "sprint place")
      } else {
        const kind = sprintWriteOn(board, roll)
        if (kind !== undefined) {
          count(kind)
          if (kind === "sprint delete") except = null
        }
      }
    } else if (roll >= ROLLS.again) {
      // The member moves the issue they wrote last to a lone end, and then places another beside
      // it on the Plan page, which rests on the write that gave it its rank.
      const key =
        lastWritten === null || isNewIssue(lastWritten) ? undefined : toLoneEnd(board, lastWritten)
      moved(key, "lone end")
      if (key !== undefined) {
        followUps.push(ROLL.place)
        followBoard = board
      }
    } else if (roll >= ROLLS.estimates) {
      // The member writes the issue they wrote last again, on the board or the Plan page, and then
      // drops another beside it, on the board or the Plan page, which rests on the later write.
      const again = lastWritten === null || isNewIssue(lastWritten) ? undefined : lastWritten
      // On the Plan page of the board, or of another the pages hold when they do not hold it.
      const plans = client.views().plans
      const onPlan =
        random(2) === 0 ? null : plans.has(board) ? board : pick(random, [...plans.keys()])
      const on = onPlan ?? board
      const key =
        again === undefined
          ? undefined
          : onPlan === null
            ? dropOn(on, false, again)
            : placeOn(on, again)
      moved(key, "again")
      if (key !== undefined) {
        followUps.push(random(2) === 0 ? ROLL.drop : ROLL.place)
        followBoard = board
      }
    } else if (roll >= ROLLS.moves) {
      const estimated = estimateOn(board)
      moved(estimated?.key, "estimate")
      // Often an issue is then placed beside it, as after an estimate put a New issue last.
      if (estimated !== undefined && random(2) === 0) {
        followUps.push(ROLL.place)
        followBoard = estimated.board
      }
    } else if (blocked !== null) {
      // The member can read the repository from now on, at the same board versions.
      gained = blocked
      blocked = null
      count("access")
    }
    const after = client.views()
    noteSprints()
    expectAgreement(after, `event ${event}`)
    expectKnownNeighbours(`event ${event}`)
    noteForgotten()
    if (except !== null) {
      const shown = sequences(after)
      expectUnchanged(
        before,
        shown,
        mayMove(
          except,
          factsBefore,
          before,
          shown,
          restOnBrought(answerBrought, shownBefore, after),
        ),
        saved,
        `event ${event}`,
        settingsChanged,
        arriving,
      )
    }
  }

  for (let index = 0; index < EVENTS; index += 1) await happen()

  // The member goes online for good: every write goes in turn.
  while (client.queued().length > 0) {
    event += 1
    const shownBefore = client.views()
    const before = sequences(shownBefore)
    const factsBefore = heldFacts()
    const next = client.queued()[0]
    const held = holdsAnswer(next !== undefined && "_tag" in next ? next : undefined)
    const turn = await endTurn("step")
    const { except } = turn
    holdAnswer = null
    await afterHeldAnswer()
    expectAgreement(client.views(), `event ${event}`)
    expectKnownNeighbours(`event ${event}`)
    noteForgotten()
    if (except !== null && !held) {
      const after = client.views()
      const shown = sequences(after)
      const resting = restOnBrought("brought" in turn ? turn.brought : [], shownBefore, after)
      expectUnchanged(
        before,
        shown,
        mayMove(except, factsBefore, before, shown, resting),
        saved,
        `event ${event}`,
        settingsChanged,
        arriving,
      )
    }
  }

  /**
   * The issues someone else changed last whose column and rank as the server has them now no read
   * the pages hold has: the reads that brought them were let go of with a deleted board, or
   * replaced by reads that no longer list the issue (`forgottenSince`).
   */
  const forgottenChanges = async () => {
    const now = new Map<string, string>()
    for (const id of boards.filter((each) => !deleted.has(each))) {
      const read = [...(await client.fetchBoard(id)).cards, ...(await client.fetchPlan(id)).items]
      for (const card of read) now.set(card.key, factsOf(card))
    }
    const held = heldFacts()
    return [...changedAt]
      .filter(([key, at]) => {
        const facts = now.get(key)
        return (
          facts !== undefined && !held.get(key)?.has(facts) && at > (cardSavedAt.get(key) ?? -1)
        )
      })
      .map(([key]) => key)
  }

  // Once the last write ends, every board and plan holds what the server has, but for issues
  // someone else changed that no read has shown yet; and once the reads land, those too.
  const expectSaved = async (
    except: ReadonlySet<string>,
    step: string,
    unread: (view: ViewId) => boolean,
  ) => {
    const shown = client.views()
    for (const [id, board] of shown.boards) {
      if (deleted.has(id) || unread({ kind: "board", board: id })) continue
      expect(boardLayout(board, except), `${step}: board ${id}`).toEqual(
        boardLayout(await client.fetchBoard(id), except),
      )
    }
    for (const [id, plan] of shown.plans) {
      if (deleted.has(id) || unread({ kind: "plan", board: id })) continue
      expect(planLayout(plan, except), `${step}: plan ${id}`).toEqual(
        planLayout(await client.fetchPlan(id), except),
      )
    }
  }
  // The issues of a repository the member gained access to show once the pages read again.
  const unread =
    gained === null
      ? []
      : forgejo.repo("acme", gained).issues.map((issue) => `acme/${gained}#${issue.number}`)
  // A change of someone else's that only reads the pages no longer hold had brought shows nowhere
  // until a page reads again: the pages drop a gone board's reads, a newer read may no longer list
  // the issue, and the others show the issue as their older reads have it.
  const forgotten = await forgottenChanges()
  const except = new Set([...foreign, ...missing, ...unread, ...forgotten])
  // A board whose settings someone else changed shows them once a page reads it.
  await expectSaved(except, "after the last write", (view) => settingsChanged.has(view.board))
  // A plan whose repositories only the member changed counts its sprints' issues as the server
  // does once it shows every issue the server lists, which a read of another board may bring.
  for (const [id, plan] of client.views().plans) {
    if (except.size > 0 || deleted.has(id) || changedElsewhere.has(id)) continue
    if (!settingsChanged.has(id)) continue
    const fresh = await client.fetchPlan(id)
    const keys = new Set(plan.items.map((item) => item.key))
    if (fresh.items.some((item) => !keys.has(item.key))) continue
    count("unlisted checked")
    // A sprint the plan read counted issues of a repository that comes back to the board for has
    // no count until the plan reads itself again.
    const counted = Object.entries(fresh.unlisted).filter(([sprint]) =>
      Object.hasOwn(plan.unlisted, sprint),
    )
    expect(plan.unlisted, `after the last write: plan ${id} unlisted`).toEqual(
      Object.fromEntries(counted),
    )
  }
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
  // A page the member closed reads again when it opens, so it may still miss a repository the
  // member gained access to, settings someone else saved, or a change to an issue that only its
  // read lists once the default board no longer reads the issue's repository.
  await expectSaved(
    new Set(),
    "after the reads",
    (view) =>
      unopened.some(sameView(view)) &&
      (gained !== null || settingsChanged.has(view.board) || settingsChanged.has("default")),
  )
  // A deleted board that a page shows reads 404, so the page shows it gone.
  const open = views.filter((each) => !unopened.some(sameView(each)))
  for (const view of open.filter((each) => deleted.has(each.board))) {
    const shown = client.views()
    const held = view.kind === "board" ? shown.boards : shown.plans
    expect(held.has(view.board), `${view.kind} ${view.board} after its deletion`).toBe(false)
  }

  /** `text` with the ids of the boards and sprints a run made named alike in every run. */
  const named = (text: string) =>
    boards
      .reduce((out, id, index) => (index === 0 ? out : out.replaceAll(id, `board-${index}`)), text)
      .replace(/"epic":(\d+)/g, (_, id: string) => `"epic":"epic ${Number(id) - firstEpic}"`)
      .replace(
        /"(toSprint|sprint|rollover)":(\d+)/g,
        (whole, field: string, id: string) =>
          `"${field}":${JSON.stringify(sprintNames.get(Number(id)) ?? whole)}`,
      )
  const server: Array<string> = []
  for (const id of boards.filter((each) => !deleted.has(each))) {
    server.push(named(JSON.stringify(boardLayout(await client.fetchBoard(id), new Set()))))
    server.push(named(JSON.stringify(planLayout(await client.fetchPlan(id), new Set()))))
  }
  return {
    sent: client.sent.map(({ path, body }) => named(`${path} ${JSON.stringify(body)}`)),
    ended,
    server,
  }
}

/** One run of `seed`, with its caches corrupted as each write builds its request or not. */
const once = async (seed: number, corrupt: boolean, rolls: Rolls) => {
  trace.length = 0
  await startRun()
  try {
    return await run(seed, corrupt, rolls)
  } catch (error) {
    if (error instanceof Error) {
      error.message += `\n${corrupt ? "Corrupted run" : "Run"}, events: ${trace.join(", ")}`
    }
    throw error
  } finally {
    vi.restoreAllMocks()
  }
}

/** How each seed's run ends, by `runName`: undefined when every check held. */
const outcomes = new Map<string, Promise<unknown>>()

const runName = (seed: number, rolls: Rolls) => `${seed} ${rolls}`

/**
 * How the run of `seed` ended, clean and with corrupted caches. Each seed runs once, in its own
 * test, and the coverage test, which needs every run, takes their outcomes.
 */
const ranSeed = (seed: number, rolls: Rolls) => {
  const name = runName(seed, rolls)
  const known = outcomes.get(name)
  if (known !== undefined) return known
  const outcome = (async () => {
    try {
      const clean = await once(seed, false, rolls)
      const corrupted = await once(seed, true, rolls)
      // What a write sends comes from the write and the writes before it, never from a cache.
      expect(corrupted, "the run with corrupted caches").toEqual(clean)
      return undefined
    } catch (error) {
      return error
    }
  })()
  outcomes.set(name, outcome)
  return outcome
}

/** Runs `seed` as `rolls` roll its events, unless it ran already, and fails as its run did. */
const checkSeed = (rolls: Rolls) => async (seed: number) => {
  const outcome = await ranSeed(seed, rolls)
  if (outcome !== undefined) throw outcome
}

/** The longest a seed's two runs may take, with room for a machine under load. */
const SEED_TIMEOUT = 60_000

const SEED_GROUPS = [
  [SEEDS, "moves"],
  [ESTIMATE_SEEDS, "estimates"],
  [AGAIN_SEEDS, "again"],
  [ENDS_SEEDS, "ends"],
  [SPRINT_SEEDS, "sprints"],
  [LOST_SEEDS, "lost"],
  [LIST_SEEDS, "lists"],
  [CLOSE_SEEDS, "closes"],
  [EPIC_SEEDS, "epics"],
  [DECIDED_SEEDS, "decided"],
] as const

describe("the projection of an organization's writes on their way", () => {
  it.each(SEEDS)(
    "matches the server at every step, whatever the caches hold (seed %i)",
    checkSeed("moves"),
    SEED_TIMEOUT,
  )

  it.each(ESTIMATE_SEEDS)(
    "matches the server at every step with estimates, whatever the caches hold (seed %i)",
    checkSeed("estimates"),
    SEED_TIMEOUT,
  )

  it.each(AGAIN_SEEDS)(
    "matches the server at every step when issues are written again, whatever the caches hold (seed %i)",
    checkSeed("again"),
    SEED_TIMEOUT,
  )

  it.each(ENDS_SEEDS)(
    "matches the server at every step when issues are moved to a lone end, whatever the caches hold (seed %i)",
    checkSeed("ends"),
    SEED_TIMEOUT,
  )

  it.each(SPRINT_SEEDS)(
    "matches the server at every step when sprints are planned, whatever the caches hold (seed %i)",
    checkSeed("sprints"),
    SEED_TIMEOUT,
  )

  it.each(LOST_SEEDS)(
    "matches the server at every step when a gateway loses answers, whatever the caches hold (seed %i)",
    checkSeed("lost"),
    SEED_TIMEOUT,
  )

  it.each(LIST_SEEDS)(
    "matches the server at every step when someone else moves issues between lists, whatever the caches hold (seed %i)",
    checkSeed("lists"),
    SEED_TIMEOUT,
  )

  it.each(CLOSE_SEEDS)(
    "matches the server at every step when sprints close, whatever the caches hold (seed %i)",
    checkSeed("closes"),
    SEED_TIMEOUT,
  )

  it.each(EPIC_SEEDS)(
    "matches the server at every step when epics are chosen, renamed, and deleted, whatever the caches hold (seed %i)",
    checkSeed("epics"),
    SEED_TIMEOUT,
  )

  it.each(DECIDED_SEEDS)(
    "matches the server at every step when another issue goes to an end beside one moved to a lone end, whatever the caches hold (seed %i)",
    checkSeed("decided"),
    SEED_TIMEOUT,
  )

  // The seeds' tests ran every seed already, so this test waits only when it runs alone.
  it("covers different boards and every kind of event across its seeds", async () => {
    for (const [seeds, rolls] of SEED_GROUPS) {
      for (const seed of seeds) await ranSeed(seed, rolls)
    }
    const shapes = [
      ...SEEDS,
      ...ESTIMATE_SEEDS,
      ...AGAIN_SEEDS,
      ...ENDS_SEEDS,
      ...SPRINT_SEEDS,
      ...LOST_SEEDS,
      ...LIST_SEEDS,
    ].flatMap((seed) => boardShapes(randomFrom(seed)))
    expect(new Set(shapes.map((shape) => shape.repos.join())).size).toBeGreaterThanOrEqual(8)
    expect(new Set(shapes.map((shape) => shape.hidden.join())).size).toBeGreaterThanOrEqual(6)
    const kinds: ReadonlyArray<EventKind> = [
      "drop",
      "filtered drop",
      "top",
      "place",
      "estimate",
      "again",
      "lone end",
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
      "settings",
      "settings saved",
      "foreign settings",
      "member delete",
      "delete",
      "access",
      "off board",
      "board gone",
      "read failed",
      "end checked",
      "unlisted checked",
      "corrupted",
      "sprint place",
      "sprint add",
      "sprint change",
      "sprint delete",
      "sprint close",
      "sprint closed",
      "sprint saved",
      "sprint refused",
      "lost",
      "kept neighbour",
      "list unknown",
      "foreign list",
      "held answer",
      "read after close",
      "sprint drop",
      "sprint create",
      "epic",
      "epic rename",
      "epic delete",
      "epic add",
      "epic saved",
      "epic refused",
      "epic gone",
      "end after two lists",
      "decided end",
      "bottom",
    ]
    for (const kind of kinds) expect(seen.get(kind) ?? 0, kind).toBeGreaterThan(0)
  }, 320_000)
})
