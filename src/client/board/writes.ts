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
  SavedBoard,
  SetPointsRequest,
  Sprint,
  UpdateBoardRequest,
} from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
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
  /** The moves and new issues that were saved without their place in the order. */
  readonly unplaced: ReadonlyArray<OrgWrite>
  /** The key each saved new issue got, by the key it showed under before. */
  readonly created: ReadonlyMap<string, string>
  /** What the server answered each saved write it still keeps (`KEPT_WRITES`). */
  readonly answers: ReadonlyMap<OrgWrite, SavedAnswer>
  /**
   * How each deletion of a sprint that ended, and that the client still keeps, ended: null once the
   * server saved it, or why it did not.
   */
  readonly deletions: ReadonlyMap<SprintDelete, Error | null>
}

/** The server's answer to a saved write: the card of a move or new issue, or an issue's plan. */
export type SavedAnswer =
  | { readonly card: BoardCard }
  | { readonly key: string; readonly plan: BoardCard["plan"] }

/** An issue as a read had it, and when the server answered that read. */
export type SeenCard = { readonly data: BoardCard; readonly readAt: number }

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
 * them put each issue where the pages show it then, and each issue as the newest read that lists
 * it has it then, by key.
 */
export type Ahead = {
  readonly writes: ReadonlyArray<OrgWrite>
  readonly placedBy: ReadonlyMap<string, PlacedBy>
  readonly read: ReadonlyMap<string, SeenCard>
  /** Each board's settings as the pages show them, by board id. */
  readonly settings: ReadonlyMap<string, SeenSettings>
  /** The saves of board settings and the writes of sprints on their way (`OrgQueue.changing`). */
  readonly changing: ReadonlyArray<BoardChange>
}

/**
 * A board's settings as the page showed them when the member made a write on it: the version and
 * the repositories they named. A newer read of the board under that version that no longer names
 * one of them says the member can no longer read it.
 */
export type SeenSettings = Pick<SavedBoard, "version" | "repos">

/** No write on its way, as when Undo and the Retries that wait make theirs. */
export const NOTHING_AHEAD: Ahead = {
  writes: [],
  placedBy: new Map(),
  read: new Map(),
  settings: new Map(),
  changing: [],
}

/** The settings of `board` as `ahead` saw them, which a move or placement made on it keeps. */
const seenSettings = (ahead: Ahead, board: string): SeenSettings | undefined => {
  const seen = ahead.settings.get(board)
  return seen && { version: seen.version, repos: seen.repos }
}

/**
 * The issues a drop names (`target`) as the newest read of each had them when the member made the
 * drop, which the page keeps while the write is on its way (`project`): a read stored meanwhile may
 * no longer list them, as under settings without their repository, which the server does not ask.
 */
const besideAs = (ahead: Ahead, target: MovePlace | BacklogPlace): ReadonlyArray<SeenCard> =>
  target._tag !== "Between"
    ? []
    : [target.afterKey, target.beforeKey].flatMap((key) => {
        const seen = key === null ? undefined : ahead.read.get(key)
        return seen === undefined ? [] : [seen]
      })

/**
 * The writes among `ahead` that put the issues a drop names (`target`) where the page showed them,
 * in the order made: what of each the drop rests on, `parts`. An end names no issue, since the
 * server finds it when the write comes, and neither does a rank.
 */
const restsOn = (
  ahead: Ahead,
  target: MovePlace | BacklogPlace,
  parts: ReadonlyArray<keyof PlacedBy>,
): ReadonlyArray<OrgWrite> => {
  if (target._tag !== "Between") return []
  const placers = new Set(
    [target.afterKey, target.beforeKey].flatMap((key) =>
      key === null ? [] : parts.map((part) => ahead.placedBy.get(key)?.[part]),
    ),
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
  /** The cards it was dropped beside, as the newest read of each had them then (`besideAs`). */
  readonly beside: ReadonlyArray<SeenCard>
  /** The settings of its board as the page showed them then (`SeenSettings`). */
  readonly seenOn: SeenSettings | undefined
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
  rests: restsOn(made.ahead, move.cardMove.target, ["column", "rank"]),
  beside: besideAs(made.ahead, move.cardMove.target),
  seenOn: seenSettings(made.ahead, move.board),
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
   * The sprints of the plan it was made on as the page showed them then, by which its notices name
   * a sprint deleted since.
   */
  readonly sprints: ReadonlyArray<Pick<Sprint, "id" | "name">>
  /**
   * The list the page showed the issue in, a sprint's id or null for the backlog and New, or for a
   * Retry the list the failed placement named. It names this list as the one the issue is in
   * unless the member's writes before it say another (`placedFrom`).
   */
  readonly fromSprint: number | null
  /**
   * The list the newest read had the issue in when the member made it, before the writes on their
   * way then (`before`), or with none of those, the list the page showed it in (`fromSprint`).
   */
  readonly readIn: number | null
  /**
   * When the server answered the newest read that listed the issue as the member made it, which
   * says whether a later placement of the issue was made from a newer read (`placedFrom`).
   */
  readonly readAt: number | undefined
  /**
   * The member's writes on their way when they made it that may move its issue to another list, in
   * the order made: their placements of the issue, and their deletions of sprints. The page showed
   * the issue as it took them to end; the placement names the list they left it in as they did end
   * (`placedFrom`). None for a Retry, which names the list the failed placement named.
   */
  readonly before: ReadonlyArray<PlaceWrite | SprintDelete>
  /**
   * The organization's writes on their way when the member made it that put the issues it was
   * placed beside on the plan, by opening them, and at the rank the page showed them (`PlacedBy`),
   * in the order made.
   */
  readonly rests: ReadonlyArray<OrgWrite>
  /** The issues it was dropped beside, as the newest read of each had them then (`besideAs`). */
  readonly beside: ReadonlyArray<SeenCard>
  /** The settings of its board as the page showed them then (`SeenSettings`). */
  readonly seenOn: SeenSettings | undefined
  /**
   * The member's last placement of the same issue on its way when the member made this one. A
   * later placement of an issue silences the notice of the one before it (`placedAgain`), so when
   * that one failed, this one's notice says so too (`placementOutcome`), whether or not the page
   * showed it. Nothing this one sends comes from it.
   */
  readonly earlier: PlaceWrite | undefined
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
 * What a placement names: the board whose plan it is made on, the issue and the sprints as the
 * member saw them, the list it names as the one the issue is in, and where it goes. Retry makes its
 * own from the failed placement, never from what the plan shows, so it goes whether or not the plan
 * lists the issue.
 */
export type IssuePlacement = Pick<
  PlaceWrite,
  "org" | "board" | "shown" | "sprints" | "fromSprint" | "placement"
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
    sprints: plan.sprints,
    fromSprint: shown.plan?.sprint ?? null,
    placement,
  }
}

/**
 * The member's writes among `ahead` that may move the issue `key` to another list, in the order
 * made: their placements of it, and their deletions of sprints, each of which the member made
 * after the first `after` writes on their way.
 */
const listChanges = (ahead: Ahead, key: string): ReadonlyArray<PlaceWrite | SprintDelete> => {
  const deletionsAfter = (count: number) =>
    ahead.changing.flatMap((change) =>
      change._tag === "Sprint" && change.after === count && isSprintDelete(change.write)
        ? [change.write]
        : [],
    )
  return [
    ...ahead.writes.flatMap((write, index) => [
      ...deletionsAfter(index),
      ...(write._tag === "Place" && write.placement.key === key ? [write] : []),
    ]),
    ...deletionsAfter(ahead.writes.length),
  ]
}

/** How a placement was made: by the member on the plan, or by Retry on a notice. */
export type PlaceOrigin = "plan" | "retry"

/**
 * The placement a member makes while the organization's writes `ahead` are on their way: on the
 * plan, or with a Retry, which names the list the failed placement named and rests on none of the
 * writes that wait before it, whatever they are.
 */
export const madePlacement = (
  placement: IssuePlacement,
  ahead: Ahead,
  origin: PlaceOrigin = "plan",
): PlaceWrite => {
  const { key } = placement.placement
  const last = ahead.writes.findLast(
    (write): write is PlaceWrite => write._tag === "Place" && write.placement.key === key,
  )
  const read = ahead.read.get(key)
  const before = origin === "retry" || read === undefined ? [] : listChanges(ahead, key)
  return {
    _tag: "Place",
    ...placement,
    // With no such write on its way, the page showed the issue where the newest read has it.
    readIn:
      read === undefined || before.length === 0
        ? placement.fromSprint
        : (read.data.plan?.sprint ?? null),
    readAt: read?.readAt,
    before,
    // A Retry sends the request that failed again, which the member made before these writes.
    rests: origin === "retry" ? [] : restsOn(ahead, placement.placement.target, ["column", "rank"]),
    beside: besideAs(ahead, placement.placement.target),
    seenOn: seenSettings(ahead, placement.board),
    earlier: last,
  }
}

/**
 * How a write ended, as far as the client can tell whether the server saved it. A placement the
 * server refused because its issue or a neighbour was not where it said ended `planChanged`, which
 * was not saved either.
 */
export type Ended = "saved" | "notSaved" | "planChanged" | "unknown"

/**
 * How the member's write `earlier`, a placement or a deletion of a sprint, ended as `queue` has it.
 * A deletion the server refused because the sprint is gone counts as saved: its issues are in the
 * backlog either way. Only the worker's 404 says so (`failedRequestAs`): a gateway's 502 may carry
 * any code. A write the client keeps no end of may have been saved.
 */
export const endedAs =
  ({ answers, failed, deletions }: Pick<OrgQueue, "answers" | "failed" | "deletions">) =>
  (earlier: PlaceWrite | SprintDelete): Ended => {
    if (earlier._tag === "Place") {
      if (answers.has(earlier)) return "saved"
      const error = failed.get(earlier)
      if (error === undefined || !notSaved(error)) return "unknown"
      return error instanceof RequestFailed && error.code === "plan_changed"
        ? "planChanged"
        : "notSaved"
    }
    const error = deletions.get(earlier)
    if (error === undefined) return "unknown"
    if (error === null) return "saved"
    if (failedRequestAs(error) === "unknown") return "unknown"
    return error instanceof RequestFailed && error.code === "sprint_not_found"
      ? "saved"
      : "notSaved"
  }

/** Whether one of the member's writes that may move an issue is a placement. */
const isPlace = (write: PlaceWrite | SprintDelete): write is PlaceWrite => write._tag === "Place"

/**
 * Whether the member made `write` from a newer read of its issue than `earlier`, so the read may
 * show where the issue went after `earlier` was saved.
 */
const readSince = (write: PlaceWrite, earlier: PlaceWrite) =>
  write.readAt !== undefined && (earlier.readAt === undefined || write.readAt > earlier.readAt)

/**
 * The list a placement names as the one its issue is in (`placedFrom`), and the member's writes
 * before it that left the client unable to tell where the issue is, in the order made (`unsure`):
 * a placement of the issue or a deletion of a sprint it may be in whose end the client cannot
 * tell, and such a deletion that was not saved. With any, the list is the one the page showed, and
 * they say why the server refused it when the issue is in another (`placementOutcome`).
 */
export type PlacedList = {
  readonly list: number | null
  readonly unsure: ReadonlyArray<PlaceWrite | SprintDelete>
}

/**
 * The list a placement names as the one its issue is in, when its turn comes: the list the newest
 * read had the issue in when the member made it (`readIn`), as the member's writes on their way
 * then (`before`) left it, by how each `ended`. A placement of the issue that was saved moved it
 * from the list it named to its own, and one that was not saved left it where it was, so the
 * placement goes from where the issue is whether or not the page showed those placements as they
 * ended. A read newer than the one an earlier placement was made with that has the issue in
 * another list than those two shows where someone moved it since that placement was saved, as the
 * server refuses a placement of an issue that is not in the list it names, so the issue stays
 * there, unless writes of the member's before that placement that the client cannot place the
 * issue by may have moved it first. A deletion that was saved returned the issue of its sprint to
 * the backlog. Once the client cannot tell where the issue is, and no placement saved since says
 * so, the placement names the list the page showed the issue in (`fromSprint`), and the server
 * refuses it when the issue is in another: after a placement that may have been saved, and after a
 * deletion of the issue's sprint that was not saved, since the member dragged the issue out of the
 * backlog only that deletion would have returned it to, and the server refused the deletion for a
 * change this placement does not name. A placement after one that may have been saved that Tabulo
 * said was not saved names the list that one named, where the member saw the issue with the one
 * before it taken as saved, and which it left the issue in, unless the server refused it because
 * the issue was elsewhere: the page showed it taken as saved too. It answers the writes that left
 * it unable to tell (`PlacedList`).
 */
export const placedFrom = (
  write: PlaceWrite,
  ended: (earlier: PlaceWrite | SprintDelete) => Ended,
): PlacedList => {
  // Undefined once the client cannot tell, and then the lists the issue may be in.
  let list: number | null | undefined = write.readIn
  let maybe = new Set<number | null>()
  let unsure: ReadonlyArray<PlaceWrite | SprintDelete> = []
  /** The client cannot tell where the issue is since `writes`, which may have put it in `lists`. */
  const lost = (
    writes: ReadonlyArray<PlaceWrite | SprintDelete>,
    lists: ReadonlyArray<number | null>,
  ) => {
    if (list !== undefined) maybe.add(list)
    list = undefined
    for (const each of lists) maybe.add(each)
    unsure = [...unsure, ...writes]
  }
  for (const earlier of write.before) {
    const how = ended(earlier)
    if (earlier._tag === "Place") {
      if (how === "planChanged") {
        // The server did not have the issue where `earlier` said, which was a guess once the
        // client could not tell where it was.
        if (unsure.length > 0) list = undefined
        continue
      }
      if (how === "notSaved") {
        // The issue stayed in the list `earlier` named. Once the client could not tell where it
        // was, that is where the member saw it as they made `earlier`, with the placements before
        // it whose end the client cannot tell taken as saved, and no longer the list the page
        // shows, which took `earlier` as saved too. After a deletion whose end the client cannot
        // tell, or that was not saved, the page's list stays.
        const from = list === undefined ? placedFrom(earlier, ended) : undefined
        if (from !== undefined && [...unsure, ...from.unsure].every(isPlace)) {
          list = from.list
          maybe.add(from.list)
          unsure = [...unsure, ...from.unsure.filter((each) => !unsure.includes(each))]
        }
        continue
      }
      const to = earlier.placement.toSprint
      // A newer read shows where the issue is only beside the writes the client can tell.
      if (list !== undefined && unsure.length === 0 && readSince(write, earlier)) {
        // A newer read has the issue where `earlier` put it.
        if (list === to) continue
        const from = placedFrom(earlier, ended)
        // Or where someone moved it since `earlier` was saved, unless the member's writes before
        // `earlier` moved it from there first.
        if (list !== from.list) {
          if (from.unsure.length > 0) lost(from.unsure, [from.list, to])
          continue
        }
      }
      if (how === "unknown") lost([earlier], [to])
      else {
        list = to
        maybe = new Set()
        unsure = []
      }
    } else if (list === earlier.sprint || (list === undefined && maybe.has(earlier.sprint))) {
      if (how !== "saved") lost([earlier], how === "unknown" ? [null] : [])
      else if (list !== undefined) list = null
      else {
        maybe.delete(earlier.sprint)
        maybe.add(null)
      }
    }
  }
  return { list: list === undefined ? write.fromSprint : list, unsure }
}

/** `write` naming the keys new issues got, where it was dropped beside one before it had one. */
const savedPlacement = (write: PlaceWrite, created: ReadonlyMap<string, string>): PlaceWrite => {
  const { target } = write.placement
  if (target._tag !== "Between") return write
  return { ...write, placement: { ...write.placement, target: savedNeighbours(target, created) } }
}

/**
 * What a placement sends when its turn comes: the member's placement, naming the keys new issues
 * got (`created`), from the list the member's writes before it left its issue in as they ended
 * (`placedFrom`, by `queue`). An end of the backlog goes as an end, which the server finds on the
 * board's plan as it is then.
 */
export const sentPlacement = (
  write: PlaceWrite,
  queue: Pick<OrgQueue, "created" | "answers" | "failed" | "deletions">,
): PlaceIssueRequest => {
  const { placement, shown } = savedPlacement(write, queue.created)
  return {
    org: write.org,
    board: write.board,
    repo: shown.repo,
    number: shown.number,
    fromSprint: placedFrom(write, endedAs(queue)).list,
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

/** A placement that was not saved, and why. */
export type FailedPlacement = { readonly write: PlaceWrite; readonly error: Error }

/**
 * Whether `error` says a placement was not saved: it was never sent, as beside a write that was not
 * saved, or Tabulo said so (`failedRequestAs`). Any other failure may follow a saved placement.
 */
const notSaved = (error: Error) =>
  error instanceof NeighbourNotSaved || failedRequestAs(error) === "notSaved"

/**
 * The member's last placement of the issue on its way when they made a failed placement
 * (`earlier`), when it failed too, and whether its failure says it was not saved (`notSaved`) or
 * it may have been.
 */
export type EarlierFailure = FailedPlacement & { readonly notSaved: boolean }

/**
 * A write of the member's that left the client unable to tell where a placement's issue was
 * (`PlacedList.unsure`), whether Tabulo said it was not saved (`notSaved`), and why it failed, when
 * the client still keeps that.
 */
export type UnsureWrite = {
  readonly write: PlaceWrite | SprintDelete
  readonly notSaved: boolean
  readonly error: Error | undefined
}

/**
 * Refusals that a placement's Retry would earn again: the server found the issue or a neighbour in
 * another list (`plan_changed`), or the board, the repository, the issue, or the sprint changed.
 */
const FINAL_REFUSALS: ReadonlySet<string | undefined> = new Set([
  "plan_changed",
  "off_board",
  "board_not_found",
  "issue_closed",
  "sprint_not_found",
])

/**
 * What became of a placement that was not saved: why, the member's last placement of its issue
 * before it when that one failed too (`earlier`), whose notice it silenced and so tells as well,
 * the member's writes before it that left the client unable to tell where the issue was
 * (`unsure`), which say why the server refused the list it named, and what Retry makes again, as
 * `retryMove` does for a move, or undefined when its notice offers none. This is the one rule for
 * whether it offers Retry.
 */
export type PlacementOutcome = FailedPlacement & {
  readonly earlier: EarlierFailure | undefined
  readonly unsure: ReadonlyArray<UnsureWrite>
  readonly retry: IssuePlacement | undefined
}

/**
 * How `failure` ended, with the organization's writes as `queue` has them then. Retry sends the
 * request that failed again: from the list it named (`placedFrom`), to the same place. No other
 * list is safe, since the server takes a placement only from the list the issue is in, and only it
 * knows where that is once another member may have moved the issue. It goes only once Tabulo said
 * the placement was not saved (`failedRequestAs`): one that may have been saved goes nowhere again,
 * since another member may have moved the issue back to the list it names since, which the server
 * would take it from twice. So the plan reads itself again and shows where the issue is. A
 * placement the server refused for a reason it would give again offers none, and neither does a
 * drop beside a write that was not saved. Made as the placement fails, since the queue lets go of
 * the writes that ended and the keys new issues got (`created`) once no write is pending.
 */
export const placementOutcome = (
  { write, error }: FailedPlacement,
  queue: Pick<OrgQueue, "created" | "answers" | "failed" | "deletions">,
): PlacementOutcome => {
  const earlierError = write.earlier === undefined ? undefined : queue.failed.get(write.earlier)
  const earlier =
    write.earlier === undefined || earlierError === undefined
      ? undefined
      : { write: write.earlier, error: earlierError, notSaved: notSaved(earlierError) }
  const code = error instanceof RequestFailed ? error.code : undefined
  const { org, board, shown, sprints, placement } = savedPlacement(write, queue.created)
  const ended = endedAs(queue)
  const named = placedFrom(write, ended)
  return {
    write,
    error,
    earlier,
    unsure: named.unsure.map((each) => ({
      write: each,
      notSaved: ended(each) === "notSaved",
      error:
        (each._tag === "Place" ? queue.failed.get(each) : queue.deletions.get(each)) ?? undefined,
    })),
    retry:
      failedRequestAs(error) === "notSaved" && !FINAL_REFUSALS.has(code)
        ? { org, board, shown, sprints, fromSprint: named.list, placement }
        : undefined,
  }
}

/**
 * Whether Retry of `retry` would go into or out of a sprint that the plans no longer list
 * (`listed`), as once someone deleted it: the server would refuse it.
 */
export const retryIntoGoneSprint = (retry: IssuePlacement, listed: (sprint: number) => boolean) =>
  [retry.fromSprint, retry.placement.toSprint].some((sprint) => sprint !== null && !listed(sprint))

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
      /**
       * The ids of the board's sprints the page knew when the member made it, so a read that lists
       * one of them with the same name and days does not show it saved (`addedAs`).
       */
      readonly known: ReadonlyArray<number>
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

/** An add of a sprint on its way. */
export type SprintCreate = SprintWrite & { readonly _tag: "SprintCreate" }

/** A deletion of a sprint on its way, which returns the sprint's issues to the backlog. */
export type SprintDelete = SprintWrite & { readonly _tag: "SprintDelete" }

export const isSprintDelete = (write: SprintWrite): write is SprintDelete =>
  write._tag === "SprintDelete"

let lastNewSprint = 0

/**
 * The sprint a member adds to `board`, under an id of its own until the server answers, while the
 * page knows the board's sprints `known`.
 */
export const madeSprint = (
  org: string,
  board: string,
  fields: SprintFields,
  known: ReadonlyArray<Pick<Sprint, "id">>,
): SprintCreate => {
  lastNewSprint -= 1
  return {
    _tag: "SprintCreate",
    org,
    board,
    sprint: lastNewSprint,
    fields,
    known: known.map((sprint) => sprint.id),
  }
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
export const notSavedBeside = ({ neighbour, outcome }: NeighbourNotSaved) => {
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
 * rest on no earlier move. A move or placement dropped beside an issue is not sent when a write
 * that put the issue where the page showed it as the member made the drop (`rests`) failed or was
 * saved without its place, since the issue may not be there (`NeighbourNotSaved`): the last move
 * or new issue that put it in its column, and the last write that ranked it there, on a board and a
 * plan alike. When an earlier write of the issue failed before the drop, the page
 * showed the issue where the writes after it put it, so the drop rests on those. A write to an end,
 * a new issue, and an estimate name no neighbour, so they always go. The projection leaves out what
 * this refuses, so a refused write shows where it stays as soon as the write it rests on ends.
 */
export const refusal = (write: OrgWrite, { failed, unplaced }: OrgQueue): Error | undefined => {
  if (write._tag === "Create" || write._tag === "Points") return undefined
  if (write._tag === "Move") {
    const after = earlierMoves(write).find((earlier) => failed.has(earlier))
    const reason = after === undefined ? undefined : failed.get(after)
    if (after !== undefined && reason !== undefined) return new MoveSkipped(after, reason)
  }
  const neighbour = write.rests.findLast(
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
