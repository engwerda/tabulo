import type {
  BacklogPlace,
  Board,
  BoardCard,
  CreateCardRequest,
  MoveCardRequest,
  MoveCardResult,
  MovePlace,
  PlaceIssueRequest,
  Plan,
  PlanItem,
  SetPointsRequest,
  Sprint,
  UpdateBoardRequest,
} from "../../shared/api.ts"
import { failedRequestAs } from "../api.ts"
import { type Placement, resolvePlace } from "../plan/plan-view.ts"
import { type CardMove, isNewIssue, NEW_ISSUE_PREFIX } from "./board-view.ts"

// A write on its way, from when the member makes it to what it sends when its turn comes: card
// moves, new issues, Plan page placements, and estimates, which share one queue per organization.

/**
 * A write on its way that changes the organization's plans: a card move, a new issue, a Plan page
 * placement, or an estimate. They go in one queue per organization, in the order the member made
 * them.
 */
export type OrgWrite = MoveWrite | CreateWrite | PlaceWrite | PointsWrite

/**
 * A change of a board on its way, which the member made after the first `after` writes: a save of
 * its settings, or a write of one of its sprints.
 */
export type BoardChange = { readonly after: number } & (
  | { readonly _tag: "Settings"; readonly request: UpdateBoardRequest }
  | { readonly _tag: "Sprint"; readonly write: SprintWrite }
)

/** The organization's writes as the client holds them. */
export type OrgQueue = {
  /** The writes on their way, in the order the member made them. */
  readonly pending: ReadonlyArray<OrgWrite>
  /**
   * The saves of board settings and the writes of sprints on their way, in the order the member
   * made them, each after the writes of `pending` that the member made before it.
   */
  readonly changing: ReadonlyArray<BoardChange>
  /** The writes that ended without being saved, with why. */
  readonly failed: ReadonlyMap<OrgWrite, Error>
  /** The placements and deletions of sprints on their way, in the order the member made them. */
  readonly listChanges: ReadonlyArray<ListChange>
  /**
   * The placements and deletions of sprints that ended, and how as far as the client knows, which a
   * placement's turn replays.
   */
  readonly ended: ReadonlyMap<ListChange, Outcome>
  /** The moves and new issues that were saved without their place in the order. */
  readonly unplaced: ReadonlyArray<OrgWrite>
  /** The key each saved new issue got, by the key it showed under before. */
  readonly created: ReadonlyMap<string, string>
}

/**
 * The writes on their way that put an issue where the pages show it (`project`): the last that set
 * its column, a move or new issue, and the last that gave it its rank, which also a placement does,
 * and an estimate that gave the issue its plan. A write gives a rank when the server ranks the
 * issue by it: beside a neighbour, at the rank an Undo names, or after every plan for an issue
 * without one. One to an end of a list where no other issue is planned keeps the issue's rank, so
 * the write before it that gave that rank stays the one that ranked it. A plan lists only open
 * issues, and the move that took the issue out of a closed column, which put it on the plans, set
 * its column too. None when a read put it there.
 */
export type PlacedBy = {
  readonly column?: OrgWrite
  readonly rank?: OrgWrite
}

/**
 * The organization's writes on their way as the member makes a write, in the order made, which of
 * them put each issue where the pages show it then, by key, and where the reads show each issue.
 */
export type Ahead = {
  readonly writes: ReadonlyArray<OrgWrite>
  /** The saves of board settings and writes of sprints on their way, among `writes`. */
  readonly changing: ReadonlyArray<BoardChange>
  /** The placements and deletions of sprints on their way, in the order made. */
  readonly listChanges: ReadonlyArray<ListChange>
  readonly placedBy: ReadonlyMap<string, PlacedBy>
  /**
   * Each issue's list as the reads show it, before the writes on their way, by key: a sprint's id,
   * or null for the backlog and New. An issue that no read lists, or that a newer read leaves out,
   * has none.
   */
  readonly listed: ReadonlyMap<string, number | null>
}

/** No write on its way, as when Undo and the Retries that wait make theirs. */
export const NOTHING_AHEAD: Ahead = {
  writes: [],
  changing: [],
  listChanges: [],
  placedBy: new Map(),
  listed: new Map(),
}

/**
 * The writes among `ahead` that put the issues a drop names (`target`) where the page showed them,
 * in the order made: what of each the drop rests on, `parts`. An end names no issue, since the
 * server finds it when the write comes, and neither does a rank.
 */
const restsOn = (
  ahead: Ahead,
  target: MovePlace | BacklogPlace,
  parts: (placed: PlacedBy | undefined) => ReadonlyArray<OrgWrite | undefined>,
): ReadonlyArray<OrgWrite> => {
  const named = target._tag === "Between" ? [target.afterKey, target.beforeKey] : []
  const placers = new Set(
    named.flatMap((key) => (key === null ? [] : parts(ahead.placedBy.get(key)))),
  )
  return ahead.writes.filter((write) => placers.has(write))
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
 * The move that puts a card back where a move's answer says it was (`was`): a planned card at its
 * rank, which takes it back among the plans of other columns and the backlog too. Nothing takes an
 * issue back out of the plan, so one that had no plan lands at the bottom of its column, as a drop
 * among the column's cards without a plan does.
 */
export const undoMove = (key: string, was: MoveCardResult["was"]): CardMove => ({
  key,
  toColumn: was.column,
  target: was.rank === null ? { _tag: "End", end: "bottom" } : { _tag: "Rank", rank: was.rank },
})

/**
 * How a move was made: by the member on the board, or by Undo or Retry on a notice, which go from
 * the column their notice names. Retry of an Undo is an Undo.
 */
export type MoveOrigin = "board" | "undo" | "retry"

/**
 * A card move on its way to the server, as the member made it on `board`: the card, the column the
 * member saw it in, and where they put it. What it sends comes from it and the writes made before
 * it, never from a cache (`sentMove`), so the server finds an end of a column on the board as it
 * is when the move comes, and refuses a move the board no longer takes.
 */
export type MoveWrite = {
  readonly _tag: "Move"
  readonly org: string
  /** The board it was made on. */
  readonly board: string
  readonly repo: string
  readonly number: number
  /** The column the member saw the card in, which the server checks Forgejo still has. */
  readonly fromColumn: string
  readonly cardMove: CardMove
  /** When it was made, which a move to Done shows as the card's close until the server answers. */
  readonly madeAt: string
  /** How it was made. An Undo offers no Undo of its own. */
  readonly origin: MoveOrigin
  /**
   * The organization's writes that were on their way when it was made, in the order they were
   * made. Where the board showed the card rests on the member's earlier moves of it among them.
   */
  readonly ahead: ReadonlyArray<OrgWrite>
  /**
   * The writes among `ahead` that put the cards it was dropped beside in the column and at the
   * place the board showed them (`PlacedBy`), in the order made.
   */
  readonly rests: ReadonlyArray<OrgWrite>
}

/**
 * What a move names: the board it is made on, the issue, the column the member saw the card in,
 * and where it goes. Undo and Retry make theirs from what their notice names, never from what the
 * board shows: Undo from the column the server put the card in, Retry from the column the failed
 * move went from. So they go whether or not the board shows the card, and the server refuses them
 * when someone moved or closed the card since.
 */
export type IssueMove = Pick<
  MoveWrite,
  "org" | "board" | "repo" | "number" | "fromColumn" | "cardMove"
>

/** The move `cardMove` of `card` on the board `on`, from the column `card` is in. */
export const issueMove = (
  on: { readonly org: string; readonly board: string },
  card: Pick<BoardCard, "repo" | "number" | "column">,
  cardMove: CardMove,
): IssueMove => ({
  org: on.org,
  board: on.board,
  repo: card.repo,
  number: card.number,
  fromColumn: card.column,
  cardMove,
})

/**
 * The move a member makes of a card `board` shows, which shows the writes on their way. Undefined
 * when the board does not show the card, or shows a new issue that has no number yet.
 */
export const boardMove = (board: Board, cardMove: CardMove): IssueMove | undefined => {
  const card = board.cards.find((each) => each.key === cardMove.key)
  if (card === undefined || isNewIssue(card.key)) return undefined
  return issueMove({ org: board.org, board: board.board.id }, card, cardMove)
}

/**
 * A move the member makes on the board, from the column `shown`, the board as the member sees it,
 * has the card in. A hold may keep that board from before someone else moved the card, so the
 * server refuses a move made on a layout that is out of date. Undo and Retry never go through it:
 * they go from the column their notice names (`undoMove`, `retryMove`), so the server refuses them
 * when someone moved or closed the card since.
 */
export const seenFrom = (move: IssueMove, shown: Board | undefined): IssueMove => {
  const card = shown?.cards.find((each) => each.key === move.cardMove.key)
  return card === undefined ? move : { ...move, fromColumn: card.column }
}

/** The move a member makes while the organization's writes `ahead` are on their way. */
export const madeMove = (
  move: IssueMove,
  made: {
    readonly ahead: Ahead
    readonly origin: MoveOrigin
    readonly madeAt: string
  },
): MoveWrite => ({
  _tag: "Move",
  ...move,
  madeAt: made.madeAt,
  origin: made.origin,
  ahead: made.ahead.writes,
  rests: restsOn(made.ahead, move.cardMove.target, (placed) => [placed?.column, placed?.rank]),
})

/**
 * The member's moves of the same card that were on their way when `write` was made on the board,
 * which showed the card where they put it. Undo and Retry rest on none: they go from the column
 * their notice names, whatever moves of the card wait before them.
 */
const earlierMoves = (write: MoveWrite) =>
  write.origin !== "board"
    ? []
    : write.ahead.filter(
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
  return { ...write, cardMove: { ...write.cardMove, target: savedNeighbours(target, created) } }
}

/**
 * What a move sends when its turn comes: the member's move, naming the keys new issues got
 * (`created`), from the column the member's last earlier move of the card put it in, or else the
 * column it names: the one the member saw the card in, or for Undo and Retry the one their notice
 * names. An end of a column goes as an end, which the server finds on the board as it is then.
 */
export const sentMove = (
  write: MoveWrite,
  created: ReadonlyMap<string, string>,
): MoveCardRequest => {
  const { cardMove } = savedMove(write, created)
  return {
    org: write.org,
    board: write.board,
    repo: write.repo,
    number: write.number,
    fromColumn: earlierMoves(write).at(-1)?.cardMove.toColumn ?? write.fromColumn,
    toColumn: cardMove.toColumn,
    place: cardMove.target,
  }
}

/**
 * A new issue on its way to the server, made on `board` to go first in its column. It shows under
 * `key` until the server answers with its number.
 */
export type CreateWrite = {
  readonly _tag: "Create"
  readonly key: string
  readonly org: string
  readonly board: string
  readonly repo: string
  readonly title: string
  readonly column: string
  /** When it was made, which shows as the issue's creation until the server answers. */
  readonly madeAt: string
}

/** The new issue a member makes in a column of `on`, a board, which goes first in the column. */
export const madeCreate = (
  on: { readonly org: string; readonly board: string },
  issue: { readonly repo: string; readonly title: string; readonly column: string },
  madeAt: string,
): CreateWrite => ({
  _tag: "Create",
  key: `${NEW_ISSUE_PREFIX}${crypto.randomUUID()}`,
  org: on.org,
  board: on.board,
  repo: issue.repo,
  title: issue.title,
  column: issue.column,
  madeAt,
})

/**
 * What a new issue sends when its turn comes: its board, repository, title, and column. The server
 * puts it at the top of the column on the board as it is then.
 */
export const sentCreate = ({
  org,
  board,
  repo,
  title,
  column,
}: CreateWrite): CreateCardRequest => ({
  org,
  board,
  repo,
  title,
  column,
})

/**
 * Whether a new issue made with the composer of `column` on `board` is on its way among `pending`.
 * The composer then waits for the server's answer and sends nothing more, so its title goes once.
 */
export const sendingFrom = (pending: ReadonlyArray<OrgWrite>, board: string, column: string) =>
  pending.some(
    (write) => write._tag === "Create" && write.board === board && write.column === column,
  )

/**
 * What a composer holds once the server created the new issue `title` it sent: nothing while it
 * still holds that title, and the member's newer text otherwise. A new issue that failed leaves
 * its title in the composer, the one place the member makes it again from.
 */
export const draftAfterCreate = (draft: string, title: string) =>
  draft.trim() === title ? "" : draft

/** A Plan page placement on its way to the server, as the member made it on the plan of `board`. */
export type PlaceWrite = {
  readonly _tag: "Place"
  readonly org: string
  readonly board: string
  readonly placement: Placement
  /** The issue as the member saw it. */
  readonly shown: PlanItem
  /**
   * The list it names as the one the issue is in, a sprint's id or null for the backlog and New:
   * the one the page showed the issue in, or for a Retry the one its notice names. The server
   * refuses it once the issue is in another.
   */
  readonly fromSprint: number | null
  /** Where the issue was as the member made it, which its turn replays (`replayedList`). */
  readonly source: ListSource
  /**
   * Where each issue it was placed beside was as the member made it, which its turn replays too:
   * the drop rests on each being in the list it goes to.
   */
  readonly beside: ReadonlyArray<ListSource>
  /**
   * The organization's writes on their way when the member made it that put the issues it was
   * placed beside on the plan, by opening them, in the column and at the rank the page showed
   * them, in the order made.
   */
  readonly rests: ReadonlyArray<OrgWrite>
}

/**
 * A write on its way that can take an issue to another list of its plan: a placement of it, or a
 * deletion of a sprint, which returns the sprint's issues to the backlog.
 */
export type ListChange = PlaceWrite | SprintDelete

/**
 * Where an issue was as the member made a placement: its list as the reads showed it before the
 * writes on their way, and those of them that can take it to another list.
 */
export type ListSource = {
  /** The issue, by the key the page showed it under. */
  readonly key: string
  /**
   * The issue's list as the reads showed it (`Ahead.listed`), a sprint's id or null for the backlog
   * and New; undefined when no read listed it.
   */
  readonly listed: number | null | undefined
  /** The member's placements of the issue and deletions of sprints on their way, in the order made. */
  readonly changes: ReadonlyArray<ListChange>
}

/** Where the issue `key` is as the member makes a placement while the writes `ahead` are on their way. */
const listSource = (ahead: Ahead, key: string): ListSource => ({
  key,
  listed: ahead.listed.get(key),
  changes: ahead.listChanges.filter(
    (change) => change._tag !== "Place" || change.placement.key === key,
  ),
})

/**
 * How a write that ended went, as far as the client knows: saved; or, for one that failed, as its
 * request's answer says (`failedRequestAs`), or not saved when the client did not send it
 * (`refusal`). Stale means not saved because the plan changed since the reads the member made it
 * on, so what those reads showed of its issue no longer holds; unknown, that the server may have
 * saved it.
 */
export type Outcome = "saved" | ReturnType<typeof failedRequestAs>

/** How a write that ended with `error` went, as far as the client knows (`Outcome`). */
export const failedAs = (error: Error): Exclude<Outcome, "saved"> =>
  error instanceof MoveSkipped ||
  error instanceof PlacementSkipped ||
  error instanceof NeighbourNotSaved
    ? "notSaved"
    : failedRequestAs(error)

/**
 * The list `source` leaves its issue in once the changes that ended are replayed from where the
 * reads showed it, in the order made, by how each went (`ended`). A saved placement takes the
 * issue to the list it names, and a saved deletion of the sprint it is in then returns it to the
 * backlog. A change that was not saved changes nothing; so does one not in `ended`, which has not
 * ended. Undefined, unknown, when no read listed the issue, once the server refused a placement of
 * it because the plan changed since the reads (`stale`), and once a change that would take it to
 * another list may have been saved: an unknown outcome, or a deletion of its sprint that the
 * server refused as stale. A saved placement makes it known again.
 */
export const replayedList = (
  source: ListSource,
  ended: ReadonlyMap<ListChange, Outcome>,
): number | null | undefined => {
  let list = source.listed
  for (const change of source.changes) {
    const outcome = ended.get(change)
    if (outcome === undefined || outcome === "notSaved") continue
    const saved =
      change._tag === "Place" ? change.placement.toSprint : change.sprint === list ? null : list
    if (outcome === "saved") list = saved
    else if ((outcome === "stale" && change._tag === "Place") || saved !== list) list = undefined
  }
  return list
}

/**
 * Whether `change`, one of `source`'s, was not saved and, had it been, would have left its issue in
 * `list`.
 */
const wouldLeave = (
  source: ListSource,
  ended: ReadonlyMap<ListChange, Outcome>,
  change: ListChange,
  list: number | null,
) =>
  ended.get(change) !== "saved" &&
  replayedList(source, new Map([...ended, [change, "saved"]])) === list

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
 * What a placement names: the board whose plan it is made on, the issue as the member saw it, the
 * list it names as the one the issue is in, and where it goes. Retry makes its own from the failed
 * placement, never from what the plan shows, so it goes whether or not the plan lists the issue.
 */
export type IssuePlacement = Pick<
  PlaceWrite,
  "org" | "board" | "shown" | "fromSprint" | "placement"
>

/**
 * The placement a member makes on `plan`, which shows the writes on their way. Undefined when the
 * plan does not list the issue, the issue is new and has no number yet, or the placement does not
 * fit the plan as the member sees it.
 */
export const planPlacement = (plan: Plan, placement: Placement): IssuePlacement | undefined => {
  const shown = plan.items.find((item) => item.key === placement.key)
  if (shown === undefined || isNewIssue(shown.key) || resolvePlace(plan, placement) === undefined) {
    return undefined
  }
  return {
    org: plan.org,
    board: plan.board.id,
    shown,
    fromSprint: shown.plan?.sprint ?? null,
    placement,
  }
}

/**
 * The placement a member makes while the organization's writes `ahead` are on their way. It rests
 * on what put each issue it was placed beside in its column and at its rank. Where its own issue
 * and each of those is, it keeps as the reads showed them and the member's writes on their way that
 * can take them to another list (`ListSource`), which its turn replays (`refusal`).
 */
export const madePlacement = (placement: IssuePlacement, ahead: Ahead): PlaceWrite => {
  const { key, target } = placement.placement
  const named = target._tag === "Between" ? [target.afterKey, target.beforeKey] : []
  return {
    _tag: "Place",
    ...placement,
    source: listSource(ahead, key),
    beside: named.flatMap((each) => (each === null ? [] : [listSource(ahead, each)])),
    rests: restsOn(ahead, target, (placed) => [placed?.column, placed?.rank]),
  }
}

/** `write` naming the keys new issues got, where it was dropped beside one before it had one. */
const savedPlacement = (write: PlaceWrite, created: ReadonlyMap<string, string>): PlaceWrite => {
  const { target } = write.placement
  if (target._tag !== "Between") return write
  return { ...write, placement: { ...write.placement, target: savedNeighbours(target, created) } }
}

/**
 * What a placement sends when its turn comes: the member's placement, naming the keys new issues
 * got (`created`). An end of the backlog goes as an end, which the server finds on the board's plan
 * as it is then.
 */
export const sentPlacement = (
  write: PlaceWrite,
  created: ReadonlyMap<string, string>,
): PlaceIssueRequest => {
  const { placement, shown } = savedPlacement(write, created)
  return {
    org: write.org,
    board: write.board,
    repo: shown.repo,
    number: shown.number,
    fromSprint: write.fromSprint,
    toSprint: placement.toSprint,
    place: placement.target,
  }
}

/**
 * What Retry of a failed move makes again: the member's move, beside the issues it was sent beside,
 * a new issue under the key the server gave it (`created`), from the column it went from. A move
 * that was not sent after an earlier move of its card failed goes from where that move found the
 * card. Made as the move fails, since the queue lets go of those keys once no write is pending.
 */
export const retryMove = (
  write: MoveWrite,
  error: Error,
  created: ReadonlyMap<string, string>,
): IssueMove => {
  const { org, board, repo, number, cardMove } = savedMove(write, created)
  const from = sentMove(error instanceof MoveSkipped ? error.after : write, created).fromColumn
  return { org, board, repo, number, fromColumn: from, cardMove }
}

/**
 * What Retry of a failed placement makes again, as `retryMove` does for a move: one that was not
 * sent because its issue was in another list at its turn goes from that list.
 */
export const retryPlacement = (
  write: PlaceWrite,
  error: Error,
  created: ReadonlyMap<string, string>,
): IssuePlacement => {
  const { org, board, shown, placement } = savedPlacement(write, created)
  const fromSprint = error instanceof PlacementSkipped ? error.from : write.fromSprint
  return { org, board, shown, fromSprint, placement }
}

/** A sprint's name and days. */
export type SprintFields = Pick<Sprint, "name" | "startsOn" | "endsOn">

/**
 * A write of a sprint on its way to the server: an add, a rename or redate, a start, or a delete.
 * Each names the board of the sprint, whose plan shows it, and a change names the version the
 * member saw, which the server compares: the page makes no write of a sprint while another of it
 * is on its way (`sprintSaving`), so the version is the one the server last answered. A new sprint
 * shows under an id below 0 (`isNewSprint`) until the server gives it one, and takes no write
 * until then. The server answers a stale version, a second active sprint of a board, or a sprint
 * that is gone with 409, which the page shows and never sends again.
 */
export type SprintWrite =
  | {
      readonly _tag: "SprintCreate"
      readonly org: string
      readonly board: string
      /** The id below 0 it shows under until the server answers. */
      readonly sprint: number
      readonly fields: SprintFields
    }
  | {
      readonly _tag: "SprintUpdate"
      readonly org: string
      readonly board: string
      readonly sprint: number
      readonly version: number
      readonly fields: SprintFields
    }
  | {
      readonly _tag: "SprintStart"
      readonly org: string
      readonly board: string
      readonly sprint: number
      readonly version: number
    }
  | {
      readonly _tag: "SprintDelete"
      readonly org: string
      readonly board: string
      readonly sprint: number
      readonly version: number
      /**
       * How many issues the sprint held as the page showed it when the member deleted it, or null
       * when the page could not count them (`sprintIssues`), which its notice says.
       */
      readonly issues: number | null
    }

/** A deletion of a sprint on its way, which returns the sprint's issues to the backlog. */
export type SprintDelete = SprintWrite & { readonly _tag: "SprintDelete" }

export const isSprintDelete = (write: SprintWrite): write is SprintDelete =>
  write._tag === "SprintDelete"

let lastNewSprint = 0

/** The sprint a member adds to `board`, under an id of its own until the server answers. */
export const madeSprint = (org: string, board: string, fields: SprintFields): SprintWrite => {
  lastNewSprint -= 1
  return { _tag: "SprintCreate", org, board, sprint: lastNewSprint, fields }
}

/** Whether a write of the sprint `id` is on its way, so the page offers no other until it ends. */
export const sprintSaving = (changing: ReadonlyArray<BoardChange>, id: number) =>
  changing.some((change) => change._tag === "Sprint" && change.write.sprint === id)

/**
 * An estimate on its way to the server, as the member set it in an issue's preview. It names no
 * board and no neighbour: the server stores it on the issue's plan, and gives an issue without a
 * plan one after every other plan of the organization.
 */
export type PointsWrite = {
  readonly _tag: "Points"
  readonly org: string
  /** The issue's card key. */
  readonly key: string
  readonly repo: string
  readonly number: number
  /** A whole number of points from 0 to `MAX_POINTS`, or null to clear the estimate. */
  readonly points: number | null
  /** Whether the member saw the issue without a plan, so the estimate puts it in the backlog. */
  readonly fromNew: boolean
}

/**
 * What an estimate names: the issue as the member saw it, and its points. Retry makes its own from
 * the failed estimate's issue and points, so it goes whether or not a page lists the issue, and the
 * server decides; only whether it puts the issue in the backlog comes from how the pages show the
 * issue when it goes (`retryEstimate`).
 */
export type IssueEstimate = Omit<PointsWrite, "_tag">

/**
 * The estimate a member sets for `item`, an issue a plan of `org` shows, which shows the writes on
 * their way.
 */
export const itemEstimate = (
  org: string,
  item: Pick<PlanItem, "key" | "repo" | "number" | "plan">,
  points: number | null,
): IssueEstimate => ({
  org,
  key: item.key,
  repo: item.repo,
  number: item.number,
  points,
  fromNew: item.plan === null,
})

/** The estimate a member makes, which goes in the organization's queue. */
export const madeEstimate = (estimate: IssueEstimate): PointsWrite => ({
  _tag: "Points",
  ...estimate,
})

/** What an estimate sends when its turn comes: the issue and its points. */
export const sentEstimate = ({ org, repo, number, points }: PointsWrite): SetPointsRequest => ({
  org,
  repo,
  number,
  points,
})

/**
 * What Retry of a failed estimate makes again: the same estimate of the same issue. It goes once no
 * write is pending, and puts the issue in the backlog (`fromNew`) as the boards and plans show the
 * issue then (`shown`), since a placement or move saved after the failure may have planned it; as
 * the failed estimate saw it when none shows it. It makes nothing when the server saved a later
 * estimate of the issue since the failed one failed (`savedSince`, the estimates saved since then),
 * which the same points sent again would undo (`EstimateOvertaken`).
 */
export const retryEstimate = (
  { _tag, ...estimate }: PointsWrite,
  shown: Pick<BoardCard, "plan"> | undefined,
  savedSince: ReadonlyArray<PointsWrite>,
): IssueEstimate | EstimateOvertaken => {
  const later = savedSince.findLast((saved) => saved.key === estimate.key)
  if (later !== undefined) return new EstimateOvertaken(later)
  return { ...estimate, fromNew: shown === undefined ? estimate.fromNew : shown.plan === null }
}

/**
 * Why Retry of a failed estimate sent nothing: the server saved a later estimate of the issue since
 * it failed, which the member set last.
 */
export class EstimateOvertaken extends Error {
  /** The later estimate the server saved. */
  readonly later: PointsWrite

  constructor(later: PointsWrite) {
    super("A later estimate of the issue was saved")
    this.later = later
  }
}

/**
 * Whether a later estimate of the same issue is on its way, so that one decides its points and a
 * failure of `write` needs no notice. An organization's writes go one at a time, so every other
 * estimate of the issue in `pending` was made after `write`.
 */
export const estimatedAgain = (write: PointsWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some((other) => other !== write && other._tag === "Points" && other.key === write.key)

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

/**
 * The issue a write moves, places, creates, or estimates, under the key it shows with until it is
 * saved.
 */
export const writtenKey = (write: OrgWrite) =>
  write._tag === "Move"
    ? write.cardMove.key
    : write._tag === "Place"
      ? write.placement.key
      : write.key

/** What a notice says about a write that was not sent because its neighbour's was not saved. */
export const notSavedBeside = ({ neighbour, outcome, key }: NeighbourNotSaved) => {
  if (neighbour === undefined || neighbour._tag === "SprintDelete") {
    const issue = key.slice(key.indexOf("/") + 1)
    return neighbour === undefined
      ? `It was placed next to ${issue}, which is in another list.`
      : `It was placed next to ${issue}, whose sprint could not be deleted.`
  }
  const issue =
    neighbour._tag === "Create"
      ? `the new issue “${neighbour.title}”`
      : neighbour._tag === "Place"
        ? `${neighbour.shown.repo}#${neighbour.shown.number}`
        : `${neighbour.repo}#${neighbour.number}`
  if (neighbour._tag === "Points") {
    return `It was placed next to ${issue}, whose estimate could not be saved.`
  }
  return outcome === "failed"
    ? `It was placed next to ${issue}, which could not be saved.`
    : `It was placed next to ${issue}, whose place in the column was not saved.`
}

/**
 * Why `write` is not sent when its turn comes, or undefined when it is sent, from how the writes
 * made before it ended. A move made on the board is not sent after an earlier move of its card
 * failed, since the board showed the card where that move put it (`MoveSkipped`); Undo and Retry
 * rest on no earlier move.
 *
 * A placement replays where its issue is (`replayedList`): from where the reads showed it as the
 * member made it, through the member's placements of it and deletions of sprints on their way then,
 * by how each ended. When the replay knows the issue is in another list than the one the placement
 * names, the server would refuse it, so it is not sent (`PlacementSkipped`). When the replay does
 * not know, it goes, and the server decides by where the issue is.
 *
 * A move or placement dropped beside an issue is not sent when a write that put the issue where the
 * page showed it as the member made the drop (`rests`) failed or was saved without its place, since
 * the issue may not be there (`NeighbourNotSaved`): the last move or new issue that put it in its
 * column, and the last write that ranked it there. When an earlier write of the issue failed before
 * the drop, the page showed the issue where the writes after it put it, so the drop rests on those.
 * A placement rests also on each issue it names being in the list it goes to, which the same replay
 * judges from where that issue was: a replay that knows the issue is in another list refuses it, and
 * one that does not know sends it. A write to an end, a new issue, and an estimate name no
 * neighbour, so they always go. The projection leaves out what this refuses, so a refused write
 * shows where it stays as soon as the write it rests on ends.
 */
export const refusal = (
  write: OrgWrite,
  { failed, unplaced, ended }: OrgQueue,
): Error | undefined => {
  if (write._tag === "Create" || write._tag === "Points") return undefined
  if (write._tag === "Move") {
    const after = earlierMoves(write).find((earlier) => failed.has(earlier))
    const reason = after === undefined ? undefined : failed.get(after)
    if (after !== undefined && reason !== undefined) return new MoveSkipped(after, reason)
  }
  if (write._tag === "Place") {
    const from = replayedList(write.source, ended)
    if (from !== undefined && from !== write.fromSprint) {
      // The member's last placement of the issue that was not saved and would have left it in the
      // list this one names.
      const after = write.source.changes.findLast(
        (change): change is PlaceWrite =>
          change._tag === "Place" && wouldLeave(write.source, ended, change, write.fromSprint),
      )
      return new PlacementSkipped(from, after, after === undefined ? undefined : failed.get(after))
    }
  }
  const neighbour = write.rests.findLast(
    (earlier) => failed.has(earlier) || unplaced.includes(earlier),
  )
  if (neighbour !== undefined) {
    const outcome = failed.has(neighbour) ? "failed" : "unplaced"
    return new NeighbourNotSaved(writtenKey(neighbour), neighbour, outcome)
  }
  if (write._tag !== "Place") return undefined
  const { toSprint } = write.placement
  for (const source of write.beside) {
    const list = replayedList(source, ended)
    if (list === undefined || list === toSprint) continue
    // The neighbour's last placement or deletion of its sprint that would have left it there.
    const kept = source.changes.findLast((change) => wouldLeave(source, ended, change, toSprint))
    return new NeighbourNotSaved(source.key, kept, "failed")
  }
  return undefined
}

/**
 * A move or placement that was not sent because it was dropped beside an issue whose own write,
 * made before it, was not saved, so the page showed that issue where it is not.
 */
export class NeighbourNotSaved extends Error {
  /** The issue it was dropped beside, by the key the page showed it under. */
  readonly key: string
  /**
   * The neighbour's write that was not saved: its move, new issue, placement, or estimate, or the
   * deletion of the sprint it was in, which would have returned it to the backlog. Undefined when
   * the neighbour is in another list than the drop's, and no single write of the member's that was
   * not saved would have left it there.
   */
  readonly neighbour: OrgWrite | SprintDelete | undefined
  /** Whether the neighbour's write failed, or was saved without its place in the order. */
  readonly outcome: "failed" | "unplaced"

  constructor(
    key: string,
    neighbour: OrgWrite | SprintDelete | undefined,
    outcome: "failed" | "unplaced",
  ) {
    super("A neighbour's move was not saved")
    this.key = key
    this.neighbour = neighbour
    this.outcome = outcome
  }
}

/**
 * A placement that was not sent because its issue was in another list than the one it names when
 * its turn came, as the member's saved writes left it: most often their earlier placement of the
 * issue to the list this one names, which the plan showed it after, was not saved.
 */
export class PlacementSkipped extends Error {
  /** The list the issue is in, a sprint's id or null for the backlog, which its Retry goes from. */
  readonly from: number | null
  /**
   * The member's last placement of the issue that was not saved and would have left it in the list
   * this one names; undefined when none would have, as when a write saved since took the issue
   * elsewhere. One skipped in turn names the placement that failed first.
   */
  readonly after: PlaceWrite | undefined
  /** Why the server did not save `after`, when it was sent. */
  readonly reason: Error | undefined

  constructor(from: number | null, after: PlaceWrite | undefined, reason: Error | undefined) {
    super("The issue is in another list")
    this.from = from
    const earlier = reason instanceof PlacementSkipped && reason.after !== undefined
    this.after = earlier ? reason.after : after
    this.reason = reason instanceof PlacementSkipped ? reason.reason : reason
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
