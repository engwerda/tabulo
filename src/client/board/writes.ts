import type {
  Board,
  BoardCard,
  CreateCardRequest,
  MoveCardRequest,
  PlaceIssueRequest,
  Plan,
  PlanItem,
  UpdateBoardRequest,
} from "../../shared/api.ts"
import { type Placement, placeRequest } from "../plan/plan-view.ts"
import { type CardMove, isNewIssue, movePlace, NEW_ISSUE_PREFIX, plannedEnd } from "./board-view.ts"

// A write on its way, from when the member makes it to what it sends when its turn comes: card
// moves, new issues, and Plan page placements, which share one queue per organization.

/**
 * A write on its way that changes the organization's one order: a card move, a new issue, or a
 * Plan page placement. They go in one queue per organization, in the order the member made them.
 */
export type OrgWrite = MoveWrite | CreateWrite | PlaceWrite

/** A save of a board's settings on its way, which the member made after the first `after` writes. */
export type SettingsSave = { readonly request: UpdateBoardRequest; readonly after: number }

/** The organization's writes as the client holds them. */
export type OrgQueue = {
  /** The writes on their way, in the order the member made them. */
  readonly pending: ReadonlyArray<OrgWrite>
  /**
   * The saves of board settings on their way, in the order the member made them, each after the
   * writes of `pending` that the member made before it.
   */
  readonly saving: ReadonlyArray<SettingsSave>
  /** The writes that ended without being saved, with why. */
  readonly failed: ReadonlyMap<OrgWrite, Error>
  /** The moves and new issues that were saved without their place in the order. */
  readonly unplaced: ReadonlyArray<OrgWrite>
  /** The key each saved new issue got, by the key it showed under before. */
  readonly created: ReadonlyMap<string, string>
}

export const NO_WRITES: OrgQueue = {
  pending: [],
  saving: [],
  failed: new Map(),
  unplaced: [],
  created: new Map(),
}

/** `key`, or the key the new issue it names got once the server answered. */
const savedKey = (key: string | null, created: ReadonlyMap<string, string>) =>
  key === null ? key : (created.get(key) ?? key)

/** A drop's neighbours with the keys new issues got in place of the keys they showed under. */
const savedNeighbours = <
  T extends { readonly afterKey: string | null; readonly beforeKey: string | null },
>(
  drop: T,
  created: ReadonlyMap<string, string>,
): T => ({
  ...drop,
  afterKey: savedKey(drop.afterKey, created),
  beforeKey: savedKey(drop.beforeKey, created),
})

/**
 * The move that puts `card` back where it is. A planned card names its rank, which takes it back
 * among the plans of other columns and the backlog too. Nothing takes an issue back out of the
 * plan, so one without a plan lands directly after its column's last planned card, as a drop
 * among the column's cards without a plan does.
 */
export const undoMove = (card: BoardCard): CardMove => ({
  key: card.key,
  toColumn: card.column,
  target:
    card.plan === null ? { _tag: "End", end: "bottom" } : { _tag: "Rank", rank: card.plan.rank },
})

/**
 * A card move on its way to the server. `cardMove` is what the member chose; the neighbours it
 * names, the column it says the card is in, and the Undo it offers come from the board as the
 * server has it when the move's turn comes (`sentMove`).
 */
export type MoveWrite = {
  readonly _tag: "Move"
  /** The board it was made on. */
  readonly board: string
  readonly cardMove: CardMove
  /** When it was made, which a move to Done shows as the card's close until the server answers. */
  readonly madeAt: string
  /** Whether it is an Undo, which offers no Undo of its own. */
  readonly undoing: boolean
  /**
   * The organization's writes that were on their way when it was made, in the order they were
   * made. Where the board showed the card and its neighbours rests on them.
   */
  readonly ahead: ReadonlyArray<OrgWrite>
  /**
   * The request as the board showed it, with the column it showed the card in. Sent as it is when
   * the board has no card to send from.
   */
  readonly request: MoveCardRequest
}

/**
 * The move a member makes on `board`, which shows the writes on their way, of which `ahead` lists
 * the organization's. `shownColumn` is the column the member sees the card in, which a held board
 * may keep from before someone else moved it, so the server refuses a move made on a layout that
 * is out of date. Undefined when the board does not show the card, or shows a new issue that has
 * no number yet.
 */
export const madeMove = (
  board: Board,
  cardMove: CardMove,
  made: {
    readonly ahead: ReadonlyArray<OrgWrite>
    readonly undoing: boolean
    readonly madeAt: string
    readonly shownColumn?: string | undefined
  },
): MoveWrite | undefined => {
  const card = board.cards.find((each) => each.key === cardMove.key)
  if (card === undefined || isNewIssue(card.key)) return undefined
  return {
    _tag: "Move",
    board: board.board.id,
    cardMove,
    madeAt: made.madeAt,
    undoing: made.undoing,
    ahead: made.ahead,
    request: {
      org: board.org,
      repo: card.repo,
      number: card.number,
      fromColumn: made.shownColumn ?? card.column,
      toColumn: cardMove.toColumn,
      ...movePlace(board.cards, cardMove),
    },
  }
}

/** The member's moves of the same card that were on their way when `write` was made. */
const earlierMoves = (write: MoveWrite) =>
  write.ahead.filter(
    (earlier): earlier is MoveWrite =>
      earlier._tag === "Move" && earlier.cardMove.key === write.cardMove.key,
  )

/**
 * Whether a later move of the same card, made on top of `write`, is among `pending`. It is not
 * sent when `write` fails, and its notice tells how both went.
 */
export const movedAgain = (write: MoveWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some((later) => later._tag === "Move" && earlierMoves(later).includes(write))

/** `write` naming the keys new issues got, where it was dropped beside one before it had one. */
const savedMove = (write: MoveWrite, created: ReadonlyMap<string, string>): MoveWrite => {
  const { target } = write.cardMove
  if (target._tag !== "Between") return write
  return {
    ...write,
    cardMove: { ...write.cardMove, target: savedNeighbours(target, created) },
    request: savedNeighbours(write.request, created),
  }
}

/**
 * What a move sends when its turn comes, and the Undo it then offers, from `stored`: the board it
 * was made on as the server has it once the writes made before it are stored, which `created`
 * names the new issues of. An end of a column names its card there, also when a settings save
 * since changed the board's repositories or columns, and Undo takes the card back to the column
 * and rank the server has. A move made on top of the member's own earlier moves of the card, which
 * the server saved since, names the column the server has. Any other move names the column the
 * board showed, so the server refuses a move made on a layout that someone else has changed.
 * Without the card, as when the board has left the cache, the move goes as the board showed it,
 * without an Undo.
 */
export const sentMove = (
  stored: Board | undefined,
  made: MoveWrite,
  created: ReadonlyMap<string, string>,
): { readonly request: MoveCardRequest; readonly undo: CardMove | null } => {
  const write = savedMove(made, created)
  const card = stored?.cards.find((each) => each.key === write.cardMove.key)
  if (stored === undefined || card === undefined) return { request: write.request, undo: null }
  return {
    request: {
      ...write.request,
      fromColumn: earlierMoves(write).length === 0 ? write.request.fromColumn : card.column,
      ...movePlace(stored.cards, write.cardMove),
    },
    undo: write.undoing ? null : undoMove(card),
  }
}

/**
 * A new issue on its way to the server, made on `board` to go first in its column. It shows under
 * `key` until the server answers with its number.
 */
export type CreateWrite = {
  readonly _tag: "Create"
  readonly key: string
  readonly board: string
  /** The request as the board showed it. */
  readonly request: CreateCardRequest
  /** When it was made, which shows as the issue's creation until the server answers. */
  readonly madeAt: string
}

/** The new issue a member makes in a column of `board`, first among the cards the board shows. */
export const madeCreate = (
  board: Board,
  issue: { readonly repo: string; readonly title: string; readonly column: string },
  madeAt: string,
): CreateWrite => ({
  _tag: "Create",
  key: `${NEW_ISSUE_PREFIX}${crypto.randomUUID()}`,
  board: board.board.id,
  request: {
    org: board.org,
    ...issue,
    beforeKey: plannedEnd(board.cards, issue.column, "top"),
  },
  madeAt,
})

/**
 * What a new issue sends when its turn comes: before the first planned card of its column on
 * `stored`, the board it was made on as the server has it once the writes made before it are
 * stored. Without that board, the request as the board showed it.
 */
export const sentCreate = (
  stored: Board | undefined,
  { request }: CreateWrite,
  created: ReadonlyMap<string, string>,
): CreateCardRequest => ({
  ...request,
  beforeKey:
    stored === undefined
      ? unlessNew(savedKey(request.beforeKey, created))
      : plannedEnd(stored.cards, request.column, "top"),
})

/** `key`, or null for a new issue that the server did not answer with a number. */
const unlessNew = (key: string | null) => (key !== null && isNewIssue(key) ? null : key)

/**
 * A placement on its way to the server, made on the plan of `board`. Its neighbours come from that
 * plan as the server has it when its turn comes (`sentPlacement`).
 */
export type PlaceWrite = {
  readonly _tag: "Place"
  readonly board: string
  readonly placement: Placement
  /** The issue as the member saw it. */
  readonly shown: PlanItem
  /** The request as the page showed the plan, for when that plan has left the cache. */
  readonly request: PlaceIssueRequest
  /**
   * The organization's writes that were on their way when the member made this one, among which
   * the page showed the issues it was placed beside.
   */
  readonly ahead: ReadonlyArray<OrgWrite>
}

/**
 * Whether a later placement of the same issue is on its way, so that one decides where the issue
 * ends and a failure of `write` needs no notice. An organization's writes go one at a time, so
 * every other placement of the issue in `pending` was made after `write`.
 */
export const placedAgain = (write: PlaceWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some(
    (other) =>
      other !== write && other._tag === "Place" && other.placement.key === write.placement.key,
  )

/**
 * The placement a member makes on `plan`, which shows the writes on their way, of which `ahead`
 * lists the organization's. Undefined when the plan does not list the issue, the issue is new and
 * has no number yet, or the placement does not fit the plan.
 */
export const madePlacement = (
  plan: Plan,
  placement: Placement,
  ahead: ReadonlyArray<OrgWrite>,
): PlaceWrite | undefined => {
  const shown = plan.items.find((item) => item.key === placement.key)
  const request = placeRequest(plan, placement)
  if (shown === undefined || isNewIssue(shown.key) || request === undefined) return undefined
  return { _tag: "Place", board: plan.board.id, placement, shown, request, ahead }
}

/** `write` naming the keys new issues got, where it was dropped beside one before it had one. */
const savedPlacement = (write: PlaceWrite, created: ReadonlyMap<string, string>): PlaceWrite => {
  const { target } = write.placement
  if (target._tag !== "Between") return write
  return {
    ...write,
    placement: { ...write.placement, target: savedNeighbours(target, created) },
    request: savedNeighbours(write.request, created),
  }
}

/**
 * What a placement sends when its turn comes: resolved against `stored`, the plan of the board it
 * was made on as the server has it once the writes made before it are stored, which `created`
 * names the new issues of, or undefined when it no longer fits there. Without that plan, the
 * request as the page showed it.
 */
export const sentPlacement = (
  stored: Plan | undefined,
  made: PlaceWrite,
  created: ReadonlyMap<string, string>,
): PlaceIssueRequest | undefined => {
  const { placement, request } = savedPlacement(made, created)
  return stored === undefined ? request : placeRequest(stored, placement)
}

/**
 * What Retry of a failed move makes again: the member's move, beside the issues it was sent beside,
 * a new issue under the key the server gave it (`created`). Made as the move fails, since the queue
 * lets go of those keys once no write is pending.
 */
export const retryMove = (write: MoveWrite, created: ReadonlyMap<string, string>): CardMove =>
  savedMove(write, created).cardMove

/** What Retry of a failed placement makes again, as `retryMove` does for a move. */
export const retryPlacement = (
  write: PlaceWrite,
  created: ReadonlyMap<string, string>,
): Placement => savedPlacement(write, created).placement

/**
 * `write` as it shows once the new issues it was dropped beside have their keys: the projection
 * places it among the cards the server answered with those keys.
 */
export const withSavedKeys = (write: OrgWrite, created: ReadonlyMap<string, string>): OrgWrite =>
  write._tag === "Move"
    ? savedMove(write, created)
    : write._tag === "Place"
      ? savedPlacement(write, created)
      : write

/** The issue a write moves, places, or creates, under the key it shows with until it is saved. */
export const writtenKey = (write: OrgWrite) =>
  write._tag === "Move"
    ? write.cardMove.key
    : write._tag === "Place"
      ? write.placement.key
      : write.key

/** What a notice says about a write that was not sent because its neighbour's was not saved. */
export const notSavedBeside = ({ neighbour, outcome }: NeighbourNotSaved) => {
  const issue =
    neighbour._tag === "Move"
      ? `${neighbour.request.repo}#${neighbour.request.number}`
      : neighbour._tag === "Place"
        ? `${neighbour.shown.repo}#${neighbour.shown.number}`
        : `the new issue “${neighbour.request.title}”`
  return outcome === "failed"
    ? `It was placed next to ${issue}, which could not be saved.`
    : `It was placed next to ${issue}, whose place in the column was not saved.`
}

/**
 * The write that a drop no longer fits beside: the last of the organization's writes that were on
 * their way when `write` was made, among those `unsaved` holds for, that moved, placed, or created
 * an issue `write` was dropped beside. The page showed that issue where its write would have put
 * it, so `write` is not sent. Undefined for a write to an end, which takes its neighbours when it
 * is sent, or when no neighbour's write went unsaved.
 */
const unsavedNeighbour = (
  write: MoveWrite | PlaceWrite,
  unsaved: (earlier: OrgWrite) => boolean,
): OrgWrite | undefined => {
  const target = write._tag === "Move" ? write.cardMove.target : write.placement.target
  if (target._tag !== "Between") return undefined
  const beside = [target.afterKey, target.beforeKey]
  return write.ahead.findLast((earlier) => unsaved(earlier) && beside.includes(writtenKey(earlier)))
}

/**
 * Why `board`, the board a move or new issue was made on as its newest settings show it, no longer
 * takes a write in `repo` to `column`: it does not read the repository, or does not show the
 * column. Undefined when it takes it, or is not cached.
 */
const offBoard = (board: Board | undefined, repo: string, column: string) => {
  if (board === undefined) return undefined
  const name = repo.toLowerCase()
  if (!board.board.repos.some((each) => each.toLowerCase() === name)) return new OffBoard(repo)
  if (board.columns.some((each) => each.key === column)) return undefined
  const title = board.allColumns.find((each) => each.key === column)?.title ?? column
  return new OffBoard(`the ${title} column`)
}

/**
 * Why `write` is not sent when its turn comes, or undefined when it is sent. `boards` are the
 * organization's boards as the server has them. A move or new issue is not sent when the board it
 * was made on no longer reads its repository or shows the column it goes to, since a settings save
 * changed the board after the member made it (`OffBoard`). A move is not sent after an earlier
 * move of its card failed, since the board showed the card where that move put it
 * (`MoveSkipped`). A move or placement is not sent when it was dropped beside an issue whose own
 * write, made before it, failed or was saved without its place, since the page showed that issue
 * where it is not (`NeighbourNotSaved`). The projection leaves out what this refuses, so a refused
 * write shows where it stays as soon as the write it rests on ends.
 */
export const refusal = (
  write: OrgWrite,
  { failed, unplaced }: OrgQueue,
  boards: ReadonlyMap<string, Board>,
): Error | undefined => {
  if (write._tag !== "Place") {
    const column = write._tag === "Move" ? write.cardMove.toColumn : write.request.column
    const off = offBoard(boards.get(write.board), write.request.repo, column)
    if (off !== undefined) return off
  }
  if (write._tag === "Create") return undefined
  if (write._tag === "Move") {
    const after = earlierMoves(write).find((earlier) => failed.has(earlier))
    const reason = after === undefined ? undefined : failed.get(after)
    if (after !== undefined && reason !== undefined) return new MoveSkipped(after, reason)
  }
  const neighbour = unsavedNeighbour(
    write,
    (earlier) => failed.has(earlier) || unplaced.includes(earlier),
  )
  if (neighbour === undefined) return undefined
  return new NeighbourNotSaved(neighbour, failed.has(neighbour) ? "failed" : "unplaced")
}

/**
 * A move or placement that was not sent because it was dropped beside an issue whose own write,
 * made before it, was not saved, so the page showed that issue where it is not.
 */
export class NeighbourNotSaved extends Error {
  /** The neighbour's write that was not saved. */
  readonly neighbour: OrgWrite
  /** Whether the neighbour's write failed, or was saved without its place in the order. */
  readonly outcome: "failed" | "unplaced"

  constructor(neighbour: OrgWrite, outcome: "failed" | "unplaced") {
    super("A neighbour's move was not saved")
    this.neighbour = neighbour
    this.outcome = outcome
  }
}

/**
 * A move or new issue that was not sent because the board it was made on no longer showed `what`,
 * its repository or the column it goes to, when its turn came.
 */
export class OffBoard extends Error {
  /** The repository, or "the … column", that the board no longer shows. */
  readonly what: string

  constructor(what: string) {
    super(`The board no longer shows ${what}`)
    this.what = what
  }
}

/** A placement that no longer fit the plan when its turn came, so it was not sent. */
export class PlaceSkipped extends Error {
  constructor() {
    super("The placement no longer fits the plan")
  }
}

/**
 * A move that was not sent because an earlier move of the same card, which the board showed it
 * after, was not saved. A move skipped in turn names the move that failed first.
 */
export class MoveSkipped extends Error {
  /** The earlier move that failed. */
  readonly after: MoveWrite
  /** Why the server did not save it. */
  readonly reason: Error

  constructor(after: MoveWrite, reason: Error) {
    super("An earlier move of the card was not saved")
    this.after = reason instanceof MoveSkipped ? reason.after : after
    this.reason = reason instanceof MoveSkipped ? reason.reason : reason
  }
}
