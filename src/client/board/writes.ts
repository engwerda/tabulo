import {
  type BacklogPlace,
  type BoardCard,
  type CardLabel,
  type CloseSprintResult,
  type CreateCardRequest,
  type InList,
  type IssueIdentity,
  type MoveCardRequest,
  type MoveCardResult,
  type MovedIssue,
  type MovePlace,
  type NamedBetween,
  type PlaceIssueRequest,
  type PlanItem,
  planList,
  planStays,
  type SavedBoard,
  type SetEpicRequest,
  type SetPointsRequest,
  type Sprint,
  type SprintDeleted,
  sameIssue,
  type UpdateBoardRequest,
} from "../../shared/api.ts"
import type { IssueStatus } from "../../shared/move-writes.ts"
import { mayHaveSaved, NotSent } from "../api.ts"
import {
  type BacklogEnd,
  isNewSprint,
  moveEnd,
  type PickedIssue,
  type Placement,
  resolvePlace,
  type ShownPlan,
} from "../plan/plan-view.ts"
import {
  type CardMove,
  cardMountKey,
  isAnswered,
  NEW_ISSUE_PREFIX,
  type ShownBoard,
  type ShownCard,
} from "./board-view.ts"
import { type Ended, namedLists, placedFrom } from "./placed-from.ts"

// A write on its way, from when the member makes it to what it sends when its turn comes: card
// moves, new issues, Plan page placements, estimates, and epic choices, which share one queue per
// organization.

/**
 * A write on its way that changes the organization's plans: a card move, a new issue, a Plan page
 * placement, an estimate, or an issue's epic. They go in one queue per organization, in the order
 * the member made them.
 */
export type OrgWrite = MoveWrite | CreateWrite | PlaceWrite | PointsWrite | EpicWrite

/**
 * A write of one issue the server answers with the issue's plan as it saved it: every write of an
 * organization but a new issue, which has no issue until the server answers.
 */
export type WriteOfIssue = Exclude<OrgWrite, CreateWrite>

/**
 * A write of one field of an issue's plan, set in its preview: its estimate or its epic. It names
 * no board and no neighbour, and gives an issue without a plan one after every other plan.
 */
export type FieldWrite = PointsWrite | EpicWrite

/** Whether `write` sets one field of its issue's plan, and so names no board (`FieldWrite`). */
export const isFieldWrite = (write: OrgWrite): write is FieldWrite =>
  write._tag === "Points" || write._tag === "Epic"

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
  /** The key and repository id each saved new issue got, by the key it showed under before. */
  readonly created: Created
  /** What the server answered each saved write it still keeps (`KEPT_WRITES`). */
  readonly answers: ReadonlyMap<OrgWrite, SavedAnswer>
  /**
   * How each deletion or close of a sprint that ended, and that the client still keeps, ended: the
   * server's answer, which names the issues it moved, once it saved it, or why it did not.
   */
  readonly endings: ReadonlyMap<SprintEnd, Error | SprintEnded>
  /**
   * The saves of board settings and the writes of sprints that ended without being saved, refused
   * below 500 or never sent, as one the page knows the server refuses (`knownSprintRefusal`),
   * which the client still keeps: each changed nothing.
   */
  readonly changedNothing: ReadonlySet<ListsChange>
  /**
   * The saves of board settings and the writes of sprints that were saved, which the client still
   * keeps: each did what it sent.
   */
  readonly changedAsSent: ReadonlySet<ListsChange>
  /** The member's writes this session whose outcome no read may tell yet (`UnsettledWrite`). */
  readonly unsettled: ReadonlyArray<UnsettledWrite>
  /**
   * What each close among them had of its issues as it was sent (`CloseAsSent`): with the reads
   * and answers since, what tells the issues the close may have read closed (`mayHaveRead`), as
   * `UnsettledPlacement.closedWhenSent` and `sentAt` tell a placement's.
   */
  readonly closedWhenSent: ReadonlyMap<UnsettledWrite, CloseAsSent>
  /**
   * What each move among them had of its card as it was sent (`MoveAsSent`): with the reads and
   * answers since, what tells the statuses the move may have read the issue at (`lostMoveLeaves`).
   */
  readonly movesAsSent: ReadonlyMap<UnsettledWrite, MoveAsSent>
  /**
   * When each write on its way that names a board was sent, on the clock that dates reads
   * (`sendTo`): a move, new issue, placement, settings save, or write of a sprint. One not sent
   * yet has none: it reaches the server after every time the page has now.
   */
  readonly sent: ReadonlyMap<OrgWrite | ListsChange, number>
  /**
   * The lists each placement's request named its issue in (`PlaceIssueRequest.from`), kept as it
   * went, of those the client still keeps: what a failed one's notice and Retry name
   * (`placementOutcome`), whatever the page learned since.
   */
  readonly sentFrom: ReadonlyMap<PlaceWrite, ReadonlyArray<InList>>
}

/**
 * A write of the member's this session whose outcome no read may tell yet, kept in the order it
 * ended: a move, a placement, or a start, change, deletion, or close of a sprint whose answer was
 * lost (`failedRequestAs`), whose request may still reach the server after any read, however late;
 * and a saved deletion or close whose answer left out an issue a cache has in its sprint, which it
 * may have moved where no read since shows (`leftOut`). Each may have put its issues in the lists
 * it sends them to while it may still apply (`mayStillApply`), whatever list a read shows them in.
 */
export type UnsettledWrite =
  | MoveWrite
  | UnsettledPlacement
  | Exclude<SprintWrite, { readonly _tag: "SprintCreate" }>

/**
 * What a close of the member's whose outcome no read may tell yet had of its issues as it was sent:
 * when Forgejo had last closed each issue as the reads and answers had it then, null for one they
 * had open, by its identity (`closed`), and, once its answer was lost, when its request was sent,
 * on the clock that dates reads (`sentAt`), since every read sent and answer that came after then
 * had its issues as they were at a moment it may have read them (`OrgReads.states`). A saved close
 * read them before its answer came, while no read went.
 */
export type CloseAsSent = {
  readonly closed: ReadonlyMap<string, string | null>
  readonly sentAt?: number
}

/**
 * What a move of the member's whose answer was lost had of its card as it was sent: the issue's
 * state and labels as the newest read or answer had them then, each named as the page knew the
 * labels then (`status`, `namedNow`), null when none had the issue, the organization's label of the column it goes to as the newest read that had
 * that column had it then (`label`), null for Todo, Done, or a column no read had, which Forgejo
 * adds by its id under whatever name it has since, and when its request was sent, on the clock
 * that dates reads (`sentAt`), since every read sent and answer that came after then had the issue
 * as it was at a moment the move may have read it (`OrgReads.states`).
 */
export type MoveAsSent = {
  readonly status: IssueStatus | null
  readonly label: CardLabel | null
  readonly sentAt: number
}

/**
 * A placement whose answer was lost, with the lists its request named its issue in (`sent`, as
 * `PlaceIssueRequest.from`), which the server places it from only while the issue is in one of them,
 * the placement as the member made it (`made`), as a later placement's `before` names it
 * (`placedFrom`), when its request was sent, on the clock that dates reads (`sentAt`,
 * `OrgQueue.sent`), which tells the sprint ends it may have come before (`foundIn`), and when
 * Forgejo had last closed the issue as the reads and answers had it then, null while they had it
 * open or had none of it (`closedWhenSent`), which with every read sent and answer that came since
 * (`OrgReads.states`) tells whether it may have read the issue open (`mayHaveRead`).
 */
export type UnsettledPlacement = PlaceWrite & {
  readonly sent: ReadonlyArray<InList>
  readonly made: PlaceWrite
  readonly sentAt: number
  readonly closedWhenSent: string | null
}

/**
 * The lists an issue may be in when a later write comes, by `listOn`, each with what the changes of
 * boards on their way must have done by then for the issue to be there (`Needs`): saved, for a save
 * that reads its repository, a deletion or close that sends it there, or a start or change that
 * widens a window to it; changed nothing, for one that takes it out; and nothing, as the empty
 * term, where the reads have it whatever they do.
 */
export type ListedIn = ReadonlyMap<string, Needs>

/** The key and repository id each saved new issue got, by the key it showed under before. */
export type Created = ReadonlyMap<string, Pick<BoardCard, "key" | "repoId">>

/** The server's answer to a saved write: the card of a move or new issue, or an issue's plan. */
export type SavedAnswer =
  | { readonly card: BoardCard }
  | { readonly key: string; readonly plan: BoardCard["plan"] }

/**
 * An issue as a read had it, when the page sent that read, and when its answer came (`landedAt`, by
 * default `readAt`), as `Read` dates them.
 */
export type SeenCard = {
  readonly data: BoardCard
  readonly readAt: number
  readonly landedAt?: number
}

/**
 * The writes on their way that put an issue where the pages show it (`project`): the last that set
 * its column, a move or new issue, and the last that gave it its rank, which also a placement does,
 * and an estimate that gave the issue its plan. A write gives a rank when the server ranks the
 * issue by it: beside a neighbour, at the rank an Undo names, or after every plan for an issue
 * without one. One to an end of a list where no other issue is planned keeps the issue's rank, so
 * the write before it that gave that rank stays the one that ranked it, and every move or placement
 * since that kept it so is in `kept`, in the order made: the server keeps the rank only when it
 * finds each of those ends empty as well, which the writes before each decide, and otherwise ranks
 * the issue at that end, which every later one that kept its rank keeps. The rank goes by the issue's identity (`Projecting.rankedBy`), so a
 * write that ranks nothing leaves it to the one that did under another name, or that gave the issue
 * its first plan where no page could show it. A plan lists only open issues, and the move that took
 * the issue out of a closed column, which put it on the plans, set its column too. None when a read
 * put it there.
 */
export type PlacedBy = {
  readonly column?: OrgWrite
  readonly rank?: OrgWrite
  readonly kept?: ReadonlyArray<OrgWrite>
}

/**
 * The organization's writes on their way as the member makes a write, in the order made, which of
 * them put each issue where the pages show it then, and each issue as the newest read that lists
 * it has it then, by key.
 */
export type Ahead = {
  readonly writes: ReadonlyArray<OrgWrite>
  /**
   * How many of `writes`, the first, ended and may have been saved, while a view a drag held may
   * not show them (`writesAhead`); the rest are on their way.
   */
  readonly unconfirmed: number
  readonly placedBy: ReadonlyMap<string, PlacedBy>
  /**
   * The writes among `writes` that move no issue: those on their way that the projection found
   * move none (`OrgViews.movesNone`), and those that ended that clear their field or whose issue
   * the server answered with a plan (`fieldMovesNone`). Any other that ended may have moved one.
   */
  readonly movesNone: ReadonlySet<OrgWrite>
  /**
   * The lists each write among `writes` on its way may have had its issue in just before or just
   * after it, as the projection showed it (`OrgViews.listedIn`); none for one it could not show, or
   * that ended, which may have had its issue in any list.
   */
  readonly listedIn: ReadonlyMap<OrgWrite, ListedIn>
  /**
   * The member's writes whose answer was lost that may still apply, as the page knows now
   * (`OrgQueue.unsettled` as `stillUnsettled` keeps it), which a placement made now names the lists
   * of (`PlaceWrite.lost`).
   */
  readonly lost: ReadonlyArray<UnsettledWrite>
  readonly read: ReadonlyMap<string, SeenCard>
  /**
   * Each issue as the newest read that lists it has it, whether or not it shows under a key, with
   * its newest plan, as `read` has it, by its identity (`Listings.byIssue`).
   */
  readonly byIssue: ReadonlyMap<string, SeenCard>
  /** Each board's settings as the pages show them, by board id. */
  readonly settings: ReadonlyMap<string, SeenSettings>
  /** The saves of board settings and the writes of sprints on their way (`OrgQueue.changing`). */
  readonly changing: ReadonlyArray<BoardChange>
  /**
   * The lists the ends of sprints the boards' facts tell send an issue on to from a list it was in,
   * as they moved each plan `read` has on (`resolveListings`, `pastEndings`): the list itself when
   * its sprint did not end so.
   */
  readonly pastEnds: (issue: PlanItem, list: InList) => ReadonlyArray<InList>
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
  unconfirmed: 0,
  placedBy: new Map(),
  movesNone: new Set(),
  listedIn: new Map(),
  lost: [],
  read: new Map(),
  byIssue: new Map(),
  settings: new Map(),
  changing: [],
  pastEnds: (_, list) => [list],
}

/** The settings of `board` as `ahead` saw them, which a move or placement made on it keeps. */
const seenSettings = (ahead: Ahead, board: string): SeenSettings | undefined => {
  const seen = ahead.settings.get(board)
  return seen && { version: seen.version, repos: seen.repos }
}

/** An issue a drop names, under the key it names it by (`key`), as a read had it (`besideAs`). */
export type SeenBeside = SeenCard & { readonly key: string }

/**
 * The issues a drop names (`target`) as the newest read of each had them when the member made the
 * drop, which the page keeps while the write is on its way (`project`): a read stored meanwhile may
 * no longer list them, as under settings without their repository, which the server does not ask.
 * One that shows under its key no more, or whose key shows another repository's issue than the
 * one the drop names, is the issue of the repository id the drop names for it and the key's number
 * as the newest read that lists it has it, with the newest plan the page knows, as one under its
 * key has, under the name its repository has now or under no key (`Ahead.byIssue`), or none, as a
 * Retry made after a read or answer said its repository was renamed finds it: the server reads the
 * key's old name, which Forgejo redirects.
 */
const besideAs = (ahead: Ahead, target: MovePlace | BacklogPlace): ReadonlyArray<SeenBeside> => {
  if (target._tag !== "Between") return []
  const named = [
    [target.afterKey, target.afterRepoId],
    [target.beforeKey, target.beforeRepoId],
  ] as const
  return named.flatMap(([key, repoId]) => {
    if (key === null) return []
    const number = Number(key.slice(key.lastIndexOf("#") + 1))
    const keyed = ahead.read.get(key)
    const seen =
      keyed !== undefined &&
      (repoId === undefined || !isAnswered(keyed.data) || keyed.data.repoId === repoId)
        ? keyed
        : [...ahead.byIssue.values()].find(
            ({ data }) => isAnswered(data) && data.repoId === repoId && data.number === number,
          )
    return seen === undefined ? [] : [{ ...seen, key }]
  })
}

/**
 * The writes among `ahead` that put the issues a drop names (`target`) where the page showed them,
 * in the order made: the last that set each one's column and the last that ranked it. An end names
 * no issue, since the server finds it when the write comes, and neither does a rank.
 */
const restsOn = (ahead: Ahead, target: MovePlace | BacklogPlace): ReadonlyArray<OrgWrite> => {
  if (target._tag !== "Between") return []
  const placers = new Set(
    [target.afterKey, target.beforeKey].flatMap((key) => {
      const by = key === null ? undefined : ahead.placedBy.get(key)
      return [by?.column, by?.rank]
    }),
  )
  return ahead.writes.filter((write) => placers.has(write))
}

/**
 * A change of a board on its way that may put issues in a list or take them out with no write of
 * theirs: a save of a board's settings, which may read a repository or no longer read one, a
 * deletion or close of a sprint, which sends its issues to the backlog or its rollover and may end
 * the board's active sprint, and a start or change of a sprint, which may widen the window a list
 * shows closed issues by.
 */
export type ListsChange = UpdateBoardRequest | SprintWrite

/**
 * What a change of a board on its way must have done for something to hold: been saved, and so
 * done what it sends (`saved`), or changed nothing. The projection also names a write whose
 * outcome no read may tell yet (`C`, `UnsettledWrite`): applied (`saved`) or not.
 */
export type ChangeOutcome<C = ListsChange> = { readonly change: C; readonly saved: boolean }

/**
 * What the changes of boards on their way (`ListsChange`) must have done for something to hold:
 * any one of its terms, each of which holds once every change it names did what the term says
 * (`ChangeOutcome`), so the empty term always holds (`ALWAYS`) and no term never does (`NEVER`).
 * What a change brings holds once it was saved, what it takes away once it changed nothing, and
 * what holds whatever it did names it not. `either` and `both` drop every term that holds only
 * when another term does, or never, and join two that differ only in what one change did, so a
 * condition names few changes. `C` is what a term may name: the projection's conditions also name
 * the writes whose outcome no read may tell yet, which it drops before any `ListedIn` (`settled`).
 */
export type Needs<C = ListsChange> = ReadonlyArray<ReadonlyArray<ChangeOutcome<C>>>

/** What holds whatever the changes of boards do. */
export const ALWAYS: Needs = [[]]

/** What never holds. */
export const NEVER: Needs = []

/** What holds once `change` was saved, or, when `saved` is false, once it changed nothing. */
export const onceChange = <C>(change: C, saved: boolean): Needs<C> => [[{ change, saved }]]

const sameOutcome = <C>(a: ChangeOutcome<C>, b: ChangeOutcome<C>) =>
  a.change === b.change && a.saved === b.saved

/** Whether every outcome `a` names is one `b` names. */
const within = <C>(a: ReadonlyArray<ChangeOutcome<C>>, b: ReadonlyArray<ChangeOutcome<C>>) =>
  a.every((outcome) => b.some((other) => sameOutcome(outcome, other)))

/**
 * The one term that holds when `a` or `b` does, two terms that name the same outcomes but for what
 * one change did, which holds whatever it did; undefined for any other two.
 */
const joined = <C>(a: ReadonlyArray<ChangeOutcome<C>>, b: ReadonlyArray<ChangeOutcome<C>>) => {
  if (a.length !== b.length) return undefined
  const apart = a.filter((outcome) => !b.some((other) => sameOutcome(outcome, other)))
  const [only] = apart
  if (apart.length !== 1 || only === undefined) return undefined
  const flipped = { change: only.change, saved: !only.saved }
  return b.some((other) => sameOutcome(other, flipped))
    ? a.filter((outcome) => outcome !== only)
    : undefined
}

/** What holds when `a` or `b` does, with no term that holds only when another does. */
export const either = <C>(a: Needs<C>, b: Needs<C>): Needs<C> => {
  let terms = [...a, ...b]
  for (let at = 0; at < terms.length; at += 1) {
    const term = terms[at] as ReadonlyArray<ChangeOutcome<C>>
    const other = terms.findIndex((each, i) => i !== at && joined(term, each) !== undefined)
    if (other === -1) continue
    const one = joined(term, terms[other] as ReadonlyArray<ChangeOutcome<C>>) ?? term
    terms = [...terms.filter((_, i) => i !== at && i !== other), one]
    at = -1
  }
  return terms.filter((term, at) =>
    terms.every((other, i) => i === at || !within(other, term) || (within(term, other) && at < i)),
  )
}

/** What holds when `a` and `b` both do: no term that names a change as saved and as not. */
export const both = <C>(a: Needs<C>, b: Needs<C>): Needs<C> =>
  a
    .flatMap((x) =>
      b.flatMap((y) => {
        const term = [...x, ...y.filter((outcome) => !x.some((one) => sameOutcome(one, outcome)))]
        return term.some((one) =>
          term.some((other) => one.change === other.change && one !== other),
        )
          ? []
          : [term]
      }),
    )
    .reduce<Needs<C>>((sum, term) => either(sum, [term]), [])

/**
 * `needs` at the turn of a write that the changes `made` came before: every other change comes
 * after it, so has changed nothing by then.
 */
const atTurn = (needs: Needs, made: ReadonlyArray<ListsChange>): Needs =>
  needs
    .flatMap((term) =>
      term.some(({ change, saved }) => saved && !made.includes(change))
        ? []
        : [term.filter(({ change }) => made.includes(change))],
    )
    .reduce<Needs>((sum, term) => either(sum, [term]), NEVER)

/**
 * Whether `needs` may hold, by how the changes ended: one that ended without being saved changed
 * nothing (`OrgQueue.changedNothing`), one that was saved did what it sent
 * (`OrgQueue.changedAsSent`), and one on its way, or whose answer was lost, may have done either.
 */
const holds = (
  needs: Needs,
  { changedNothing, changedAsSent }: Pick<OrgQueue, "changedNothing" | "changedAsSent">,
) =>
  needs.some((term) =>
    term.every(({ change, saved }) =>
      saved ? !changedNothing.has(change) : !changedAsSent.has(change),
    ),
  )

/**
 * A write on its way that put an issue a drop names at an end of a list, which the server finds
 * when that write comes, and the writes on their way before it that may have decided where that
 * end was, in the order made, each with whether it writes that issue too (`own`, `sameWritten`), as
 * one that decided the end of another issue's write that decided this one's, and what the changes
 * of boards must have done for it to decide it (`needs`).
 */
export type AtEnd = {
  readonly write: OrgWrite
  readonly after: ReadonlyArray<{
    readonly write: OrgWrite
    readonly own: boolean
    readonly needs: Needs
  }>
}

/** Whether `write` goes to an end of a list: a move or placement to an end, or a new issue. */
const toEnd = (write: OrgWrite) =>
  write._tag === "Create" ||
  (write._tag === "Move" && write.cardMove.target._tag === "End") ||
  (write._tag === "Place" && write.placement.target._tag === "End")

/**
 * A list of `board` that the server finds an end of (`endList`): one of its columns, or a sprint
 * or the backlog of its plan, where an issue without a plan counts as the backlog's.
 */
export const listOn = (
  board: string,
  list: { readonly column: string } | { readonly sprint: number | null },
) => JSON.stringify([board, list])

/**
 * The list whose end `write`, a write to an end (`toEnd`), goes to, by `listOn`: a move's or new
 * issue's column of its board, or a placement's sprint or backlog of its board's plan. Undefined
 * for a write that names no board, or one on a board the pages do not show (`shown`).
 */
const endList = (write: OrgWrite, shown: ReadonlyMap<string, unknown>) => {
  if (isFieldWrite(write) || !shown.has(write.board)) return undefined
  return write._tag === "Place"
    ? listOn(write.board, { sprint: write.placement.toSprint })
    : listOn(write.board, {
        column: write._tag === "Move" ? write.cardMove.toColumn : write.column,
      })
}

/**
 * The issue `write` writes by its identity, where it has one: a placement's, estimate's, or epic
 * choice's, which name it so, and a move's, which names its repository's id as the member moved
 * the card (`MoveWrite.repoId`), so the server moves that issue or, once another repository took
 * the name, none. A new issue on its way has none.
 */
export const writtenIssue = (write: OrgWrite): IssueIdentity | undefined =>
  write._tag === "Place" ? write.shown : write._tag === "Create" ? undefined : write

/**
 * Whether `a` and `b` write the same issue: by its identity where both have one (`writtenIssue`),
 * whatever name its repository had for each, and by the key each shows it under otherwise.
 */
const sameWritten = (a: OrgWrite, b: OrgWrite) => {
  const [issueA, issueB] = [writtenIssue(a), writtenIssue(b)]
  return issueA !== undefined && issueB !== undefined
    ? sameIssue(issueA, issueB)
    : writtenKey(a) === writtenKey(b)
}

/**
 * The writes among `before`, made before `end`, a write to an end of a list, that may have decided
 * where that end was, in the order made, each with what the changes of boards must have done for it
 * to decide it (`AtEnd`). The server finds the end among the other planned issues of
 * the list when the write comes, by their ranks, which every list shares, so a write may have
 * decided it only when its issue may be in that list then: the projection had its issue there just
 * before or just after it (`Ahead.listedIn`), or could not tell, as for a write it could not show.
 * The issue's own writes decide none of it (`sameWritten`), and neither does a write that moves no
 * issue (`movesNone`): one that will not be sent, since a write it rests on already ended without
 * being saved, and an estimate or epic choice that moves none as the writes before it leave it,
 * however the page showed its issue when the member made it: one made for an issue an earlier write
 * gave a plan gives it its first once that one failed.
 * Every earlier write of an issue whose write may have decided it may have too: its issue may have
 * been elsewhere had that one failed, and a later write that kept its rank keeps the rank it gave.
 * A write to an end among those had its own end found the same way, by the writes before it, the
 * issue's of `end` among them, as one that put that issue at the end the other went to, so a write
 * that decided `end` through it did only should both conditions hold.
 * Each end is found at its own write's turn, so only the changes of boards the member made before
 * that write may have changed its list (`endOf`), and every one made after it changed nothing by
 * then (`atTurn`), from what the projection names each must have done for the issue to be there
 * (`ListedIn`). A write whose list is on a board the pages do not show may have decided it whatever
 * they do. The page may learn only after the drop how those changes ended, so `refusal` judges each
 * condition when the drop's turn comes.
 */
const decidedEnd = (
  before: ReadonlyArray<OrgWrite>,
  end: OrgWrite,
  { movesNone, listedIn, settings, changing }: Ahead,
): AtEnd["after"] => {
  // A write to an end, its list, or undefined when any write may be in it, and the changes of
  // boards made before it.
  type End = {
    readonly write: OrgWrite
    readonly list: string | undefined
    readonly made: ReadonlyArray<ListsChange>
  }
  // The write to an end that `at` of `before` come before, by the changes made before it.
  const endOf = (write: OrgWrite, at: number): End => ({
    write,
    list: endList(write, settings),
    made: changing.flatMap((change) =>
      change.after > at ? [] : [change._tag === "Settings" ? change.request : change.write],
    ),
  })
  // What must hold for `write`'s issue to be in the list of `each` when that end is found.
  const inList = (write: OrgWrite, each: End): Needs => {
    const listed = listedIn.get(write)
    if (each.list === undefined || listed === undefined) return ALWAYS
    return atTurn(listed.get(each.list) ?? NEVER, each.made)
  }
  // `end` and the writes to an end found to decide it so far, each with what it needs to: a write
  // may have decided the end of every one of their issues but its own.
  const ends = [{ end: endOf(end, before.length), needs: ALWAYS }]
  const decided: Array<{ readonly write: OrgWrite; readonly needs: Needs }> = []
  for (const [at, earlier] of [...before.entries()].toReversed()) {
    if (movesNone.has(earlier)) continue
    const needs = [
      ...ends.map(({ end: each, needs }) =>
        sameWritten(each.write, earlier) ? [] : both(needs, inList(earlier, each)),
      ),
      ...decided.map((later) => (sameWritten(later.write, earlier) ? later.needs : [])),
    ].reduce(either, NEVER)
    if (needs.length === 0) continue
    decided.push({ write: earlier, needs })
    if (toEnd(earlier)) ends.push({ end: endOf(earlier, at), needs })
  }
  return decided.toReversed().map(({ write, needs }) => ({
    write,
    own: sameWritten(end, write),
    needs,
  }))
}

/**
 * For each issue a drop names (`target`), the writes among `ahead` that decided its rank where the
 * page showed it and went to an end of a list (`toEnd`): the one that ranked it, and each one since
 * that kept that rank (`PlacedBy`), each with the writes made before it that may have decided where
 * its end was (`decidedEnd`). The server finds each end when its write comes, so when one of those
 * is not saved, it may find another and put the issue elsewhere in the order than the page showed
 * it, which every later write that kept its rank keeps. A write that ranked the issue beside a
 * neighbour after its last write to an end decides its place alone.
 */
const atEndOf = (ahead: Ahead, target: MovePlace | BacklogPlace): ReadonlyArray<AtEnd> =>
  target._tag !== "Between"
    ? []
    : [target.afterKey, target.beforeKey].flatMap((key) => {
        const by = key === null ? undefined : ahead.placedBy.get(key)
        return [by?.rank, ...(by?.kept ?? [])].flatMap((write) => {
          const at = write === undefined ? -1 : ahead.writes.indexOf(write)
          if (write === undefined || at === -1 || !toEnd(write)) return []
          const after = decidedEnd(ahead.writes.slice(0, at), write, ahead)
          return after.length === 0 ? [] : [{ write, after }]
        })
      })

/**
 * `target` naming the repository id of each issue it is dropped beside as `shown`, the cards the
 * member saw, show it, so the server refuses another repository's issue that took its key since. A
 * new issue on its way has none until the server answers it (`savedNeighbours`), and a neighbour
 * `shown` does not list keeps the id `target` names.
 */
const seenBeside = <T extends MovePlace>(target: T, shown: ReadonlyArray<ShownCard>): T => {
  if (target._tag !== "Between") return target
  const idOf = (key: string | null) => {
    const card = key === null ? undefined : shown.find((each) => each.key === key)
    return card !== undefined && isAnswered(card) ? card.repoId : undefined
  }
  const [after, before] = [idOf(target.afterKey), idOf(target.beforeKey)]
  return {
    ...target,
    ...(after === undefined ? {} : { afterRepoId: after }),
    ...(before === undefined ? {} : { beforeRepoId: before }),
  }
}

/**
 * A drop's neighbours with the keys and repository ids new issues got in place of the keys they
 * showed under; every other neighbour keeps the id the drop named as the member saw it
 * (`seenBeside`).
 */
const savedNeighbours = <T extends Extract<MovePlace, { readonly _tag: "Between" }>>(
  drop: T,
  created: Created,
): T => {
  const [after, before] = [drop.afterKey, drop.beforeKey].map((key) =>
    key === null ? undefined : created.get(key),
  )
  return {
    ...drop,
    ...(after === undefined ? {} : { afterKey: after.key, afterRepoId: after.repoId }),
    ...(before === undefined ? {} : { beforeKey: before.key, beforeRepoId: before.repoId }),
  }
}

/**
 * A drop's neighbours as its request names them, each with the repository id the member saw it
 * with (`seenBeside`) or a new issue's answer gave it (`savedNeighbours`). A drop names only issues
 * the page showed, each answered with its id but a new issue on its way, which goes ahead of the
 * write and whose answer gives the id or whose failure keeps the write from going (`refusal`). Only
 * a Retry, which rests on no write, can name one whose creation failed: it fails unsent
 * (`NeighbourUnknown`), since a request names every neighbour's id. The projection, which shows
 * what `refusal` refuses, shows it until then.
 */
const namedBetween = (drop: Extract<MovePlace, { readonly _tag: "Between" }>): NamedBetween => {
  const { afterKey, beforeKey } = drop
  const id = (key: string, repoId: number | undefined) => {
    if (repoId === undefined) throw new NeighbourUnknown(key)
    return repoId
  }
  if (afterKey === null) {
    if (beforeKey === null) throw new Error("A drop between cards names at least one")
    return { _tag: "Between", afterKey, beforeKey, beforeRepoId: id(beforeKey, drop.beforeRepoId) }
  }
  const afterRepoId = id(afterKey, drop.afterRepoId)
  return beforeKey === null
    ? { _tag: "Between", afterKey, afterRepoId, beforeKey }
    : {
        _tag: "Between",
        afterKey,
        afterRepoId,
        beforeKey,
        beforeRepoId: id(beforeKey, drop.beforeRepoId),
      }
}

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
  /** The Forgejo id of the card's repository, which the server checks `repo` still names. */
  readonly repoId: number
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
   * made, but those the page then knew move no issue (`Ahead.movesNone`), as one that will not be
   * sent or that the server refuses as its board is gone, which put the card nowhere the board
   * showed it. Where the board showed the card rests on the member's earlier moves of it among
   * them.
   */
  readonly ahead: ReadonlyArray<OrgWrite>
  /**
   * The writes among `ahead` that put the cards it was dropped beside in the column and at the
   * place the board showed them (`PlacedBy`), in the order made.
   */
  readonly rests: ReadonlyArray<OrgWrite>
  /**
   * For each card it was dropped beside whose last write that put it where the board showed it
   * went to an end of a list, that write and the writes before it that may have decided where that
   * end was (`atEndOf`).
   */
  readonly atEnd: ReadonlyArray<AtEnd>
  /** The cards it was dropped beside, as the newest read of each had them then (`besideAs`). */
  readonly beside: ReadonlyArray<SeenBeside>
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
  "org" | "board" | "repo" | "repoId" | "number" | "fromColumn" | "cardMove"
>

/** The move `cardMove` of `card` on the board `on`, from the column `card` is in. */
export const issueMove = (
  on: { readonly org: string; readonly board: string },
  card: Pick<BoardCard, "repo" | "repoId" | "number" | "column">,
  cardMove: CardMove,
): IssueMove => ({
  org: on.org,
  board: on.board,
  repo: card.repo,
  repoId: card.repoId,
  number: card.number,
  fromColumn: card.column,
  cardMove,
})

/**
 * The move a member makes of a card `board` shows, which shows the writes on their way. Undefined
 * when the board does not show the card, or shows a new issue that has no number yet.
 */
export const boardMove = (board: ShownBoard, cardMove: CardMove): IssueMove | undefined => {
  const card = board.cards.find((each) => each.key === cardMove.key)
  if (card === undefined || !isAnswered(card)) return undefined
  return issueMove({ org: board.org, board: board.board.id }, card, cardMove)
}

/**
 * A move the member makes on the board, of the issue `shown`, the board as the member sees it,
 * shows, from the column it has the card in, or of the card `picked` when the member picked it up
 * at a drag's start: of its repository, and from its column when `shown` has another repository's
 * issue under its key, or none. A hold may keep that board from before someone else moved the card,
 * and a read may put another repository's issue under its key, during the drag or after someone
 * renamed the repository and another took its name, so the server refuses a move made on a layout
 * that is out of date, or of an issue that is now another. Undo and Retry never go through it: they
 * go from the column their notice names (`undoMove`, `retryMove`), so the server refuses them when
 * someone moved or closed the card since.
 */
export const seenFrom = (
  move: IssueMove,
  shown: ShownBoard | undefined,
  picked?: Pick<BoardCard, "repoId" | "column">,
): IssueMove => {
  const seen =
    shown === undefined
      ? move
      : {
          ...move,
          cardMove: { ...move.cardMove, target: seenBeside(move.cardMove.target, shown.cards) },
        }
  const card = shown?.cards.find((each) => each.key === move.cardMove.key)
  if (picked !== undefined && (card === undefined || card.repoId !== picked.repoId)) {
    return { ...seen, repoId: picked.repoId, fromColumn: picked.column }
  }
  if (card === undefined) return seen
  return isAnswered(card)
    ? { ...seen, repoId: card.repoId, fromColumn: card.column }
    : { ...seen, fromColumn: card.column }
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
  ahead: made.ahead.writes.filter((write) => !made.ahead.movesNone.has(write)),
  // Undo and Retry send their notice's request again, which the server decides.
  rests: made.origin === "board" ? restsOn(made.ahead, move.cardMove.target) : [],
  atEnd: made.origin === "board" ? atEndOf(made.ahead, move.cardMove.target) : [],
  beside: besideAs(made.ahead, move.cardMove.target),
  seenOn: seenSettings(made.ahead, move.board),
})

/**
 * The member's moves of the same issue that were on their way when `write` was made on the board,
 * which showed the card where they put it: of its repository's id and number (`sameIssue`),
 * whatever name each move named it by, since a rename gives the issue another key and an issue of
 * another repository that took the name since shows under the first. Undo and Retry rest on none:
 * they go from the column their notice names, whatever moves of the card wait before them.
 */
const earlierMoves = (write: MoveWrite) =>
  write.origin !== "board"
    ? []
    : write.ahead.filter(
        (earlier): earlier is MoveWrite => earlier._tag === "Move" && sameIssue(earlier, write),
      )

/**
 * Whether a later move of the same card, made on top of `write`, is among `pending`. It is not
 * sent when `write` fails, and its notice tells how both went.
 */
export const movedAgain = (write: MoveWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some((later) => later._tag === "Move" && earlierMoves(later).includes(write))

/**
 * `write` naming the keys and repository ids new issues got, where it was dropped beside one
 * before it had one (`savedNeighbours`).
 */
const savedMove = (write: MoveWrite, created: Created): MoveWrite => {
  const { target } = write.cardMove
  if (target._tag !== "Between") return write
  return { ...write, cardMove: { ...write.cardMove, target: savedNeighbours(target, created) } }
}

/**
 * The column a move goes from when its turn comes, which the server refuses it unless the card is
 * in (409 board_changed): the one the member's last earlier move of the card put it in, or else the
 * one it names. The request (`sentMove`), its Retry (`retryMove`), and where the projection shows it
 * (`projectMove`) all go by it.
 */
export const sentFrom = (write: MoveWrite) =>
  earlierMoves(write).at(-1)?.cardMove.toColumn ?? write.fromColumn

/**
 * What a move sends when its turn comes: the member's move, naming the keys new issues got
 * (`created`), from the column the member's last earlier move of the card put it in, or else the
 * column it names: the one the member saw the card in, or for Undo and Retry the one their notice
 * names. An end of a column goes as an end, which the server finds on the board as it is then.
 */
export const sentMove = (write: MoveWrite, created: Created): MoveCardRequest => {
  const { cardMove } = savedMove(write, created)
  return {
    org: write.org,
    board: write.board,
    repo: write.repo,
    repoId: write.repoId,
    number: write.number,
    fromColumn: sentFrom(write),
    toColumn: cardMove.toColumn,
    place: cardMove.target._tag === "Between" ? namedBetween(cardMove.target) : cardMove.target,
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
  /**
   * The Forgejo id of the repository the member chose, as the organization's listing named it
   * (`OrgRepo.repoId`), which the server checks `repo` still names.
   */
  readonly repoId: number
  readonly title: string
  readonly column: string
  /**
   * The sprint it joins: the board's active sprint while the board showed only that sprint's issues
   * when the member made it, and null otherwise, for the backlog.
   */
  readonly sprint: number | null
  /** When it was made, which shows as the issue's creation until the server answers. */
  readonly madeAt: string
}

/** The new issue a member makes in a column of `on`, a board, which goes first in the column. */
export const madeCreate = (
  on: { readonly org: string; readonly board: string },
  issue: {
    readonly repo: string
    readonly repoId: number
    readonly title: string
    readonly column: string
    readonly sprint?: number | null
  },
  madeAt: string,
): CreateWrite => ({
  _tag: "Create",
  key: `${NEW_ISSUE_PREFIX}${crypto.randomUUID()}`,
  org: on.org,
  board: on.board,
  repo: issue.repo,
  repoId: issue.repoId,
  title: issue.title,
  column: issue.column,
  sprint: issue.sprint ?? null,
  madeAt,
})

/**
 * What a new issue sends when its turn comes: its board, the repository the member chose and its
 * id, title, column, and the sprint the board showed when the member made it, never one a cache
 * has then. The server puts it at the top of the column on the board as it is then, in that sprint
 * while it takes issues, and creates nothing once another repository took the name.
 */
export const sentCreate = ({
  org,
  board,
  repo,
  repoId,
  title,
  column,
  sprint,
}: CreateWrite): CreateCardRequest => ({
  org,
  board,
  repo,
  repoId,
  title,
  column,
  ...(sprint === null ? {} : { sprint }),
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
  /**
   * The issue as the member saw it, by whose identity (`sameIssue`) the client matches the
   * member's other writes of it and their answers, never by its key.
   */
  readonly shown: PlanItem
  /**
   * The sprints of the plan it was made on as the page showed them then, by which its notices name
   * a sprint deleted since.
   */
  readonly sprints: ReadonlyArray<Pick<Sprint, "id" | "name">>
  /**
   * The lists the issue may be in as the member made it, each with the count of list changes the
   * issue had there (`InList`): the one the newest read had it in then, before the writes on their
   * way then (`before`), or for a Retry the ones the failed placement named. It names the lists
   * those writes leave it in as they end (`placedFrom`).
   */
  readonly from: ReadonlyArray<InList>
  /**
   * The member's writes on their way when they made it that may move its issue to another list or
   * that the server answers with its plan, in the order made: their placements, moves, estimates,
   * and epic choices of the issue, and their deletions and closes of sprints. The page showed the
   * issue as it took them to end; the placement names the lists they left it in as they did end
   * (`placedFrom`). None for a Retry, which names the lists the failed placement named.
   */
  readonly before: ReadonlyArray<WriteOfIssue | SprintEnd>
  /**
   * The lists the ends of sprints the page knew of when the member made it send the issue on to
   * from a list it was in (`Ahead.pastEnds`): from where a write of `before` the server answered
   * had it, each end the page knew of then moved it on (`placedFrom`).
   */
  readonly pastEnds: (list: InList) => ReadonlyArray<InList>
  /**
   * The member's writes whose answer was lost that the page knew may still apply when the member
   * made it (`Ahead.lost`), which may land after the read it was made on and after every answer:
   * it names the lists they may move its issue to (`placedFrom`), also once a read since tells one
   * applies no more, as `pastEnds` keeps the ends the page knew of then.
   */
  readonly lost: ReadonlyArray<UnsettledWrite>
  /**
   * The organization's writes on their way when the member made it that put the issues it was
   * placed beside on the plan, by opening them, and at the rank the page showed them (`PlacedBy`),
   * in the order made.
   */
  readonly rests: ReadonlyArray<OrgWrite>
  /**
   * For each issue it was dropped beside whose last write that put it where the page showed it
   * went to an end of a list, that write and the writes before it that may have decided where that
   * end was (`atEndOf`). None for a Retry.
   */
  readonly atEnd: ReadonlyArray<AtEnd>
  /** The issues it was dropped beside, as the newest read of each had them then (`besideAs`). */
  readonly beside: ReadonlyArray<SeenBeside>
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
 * Whether a later placement of the same issue (`sameIssue`) is on its way, so that one decides
 * where the issue ends and a failure of `write` needs no notice. An organization's writes go one at
 * a time, so every other placement of the issue in `pending` was made after `write`.
 */
export const placedAgain = (write: PlaceWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some(
    (other) => other !== write && other._tag === "Place" && sameIssue(other.shown, write.shown),
  )

/**
 * What a placement names: the board whose plan it is made on, the issue and the sprints as the
 * member saw them, the list it names as the one the issue is in, and where it goes. Retry makes its
 * own from the failed placement, never from what the plan shows, so it goes whether or not the plan
 * lists the issue.
 */
export type IssuePlacement = Pick<
  PlaceWrite,
  "org" | "board" | "shown" | "sprints" | "from" | "placement"
>

/**
 * The placement a member makes on `plan`, which shows the writes on their way, of `picked`, the
 * issue they picked up, whose key `placement` names. Undefined when the plan does not list that
 * issue under the key it had then (`pickedAs`), or the placement does not fit the plan as the
 * member sees it.
 */
export const planPlacement = (
  plan: ShownPlan,
  placement: Placement,
  picked: PickedIssue,
): IssuePlacement | undefined => {
  const shown = placement.key === picked.key ? pickedAs(plan, picked) : undefined
  if (shown === undefined || resolvePlace(plan, placement) === undefined) return undefined
  return {
    org: plan.org,
    board: plan.board.id,
    shown,
    sprints: plan.sprints,
    from: planStays(shown.plan),
    placement: { ...placement, target: seenBeside(placement.target, plan.items) },
  }
}

/**
 * The issue `plan` lists under the key of `picked`, the issue the member picked up to place or
 * estimate, when it is that issue; undefined when it lists none there, or another issue, as one
 * whose repository took the name of the picked one's while the member dragged it or had its
 * preview's picker open. The one check that a placement or an estimate goes to the issue the
 * member acted on.
 */
export const pickedAs = (plan: ShownPlan, picked: PickedIssue) => {
  const shown = plan.items.find((item) => item.key === picked.key)
  return shown !== undefined && isAnswered(shown) && sameIssue(shown, picked) ? shown : undefined
}

/**
 * The end of a list the preview's Sprint picker puts `picked`, the issue it was opened on, at in
 * `sprint`, or the backlog for null: by the issue as `plan` shows it now (`pickedAs`), as the
 * picker marks its choice, never as it was when the picker opened, since a refresh while it was
 * open may have planned the issue. A New issue goes to the bottom, as Add to backlog puts it, and
 * a planned one where a move to another list goes (`moveEnd`).
 */
export const pickerEnd = (
  plan: ShownPlan,
  picked: PickedIssue,
  sprint: number | null,
): BacklogEnd => (pickedAs(plan, picked)?.plan === null ? "bottom" : moveEnd(sprint))

/**
 * The member's writes among `ahead` that may move `issue` to another list or that the server answers
 * with its plan, in the order made: their writes of it but a new issue (`WriteOfIssue`, `sameIssue`),
 * and their deletions and closes of sprints, each of which the member made after the first `after`
 * writes on their way.
 */
const writesBefore = (
  ahead: Ahead,
  issue: IssueIdentity,
): ReadonlyArray<WriteOfIssue | SprintEnd> => {
  const endingsAfter = (count: number) =>
    ahead.changing.flatMap((change) =>
      change._tag === "Sprint" && change.after === count && endsSprint(change.write)
        ? [change.write]
        : [],
    )
  return [
    ...ahead.writes.flatMap((write, index) => {
      const written = writtenIssue(write)
      return [
        ...endingsAfter(index),
        ...(write._tag !== "Create" && written !== undefined && sameIssue(written, issue)
          ? [write]
          : []),
      ]
    }),
    ...endingsAfter(ahead.writes.length),
  ]
}

/** How a placement was made: by the member on the plan, or by Retry on a notice. */
export type PlaceOrigin = "plan" | "retry"

/**
 * The placement a member makes while the organization's writes `ahead` are on their way: on the
 * plan, or with a Retry, which names the lists the failed placement named and rests on none of the
 * writes that wait before it or were lost, whatever they are.
 */
export const madePlacement = (
  placement: IssuePlacement,
  ahead: Ahead,
  origin: PlaceOrigin = "plan",
): PlaceWrite => {
  const { shown } = placement
  const last = ahead.writes
    .slice(ahead.unconfirmed)
    .findLast(
      (write): write is PlaceWrite => write._tag === "Place" && sameIssue(write.shown, shown),
    )
  // The newest read of the key, when it is the issue the member placed.
  const newest = ahead.read.get(placement.placement.key)
  const read = newest !== undefined && sameIssue(newest.data, shown) ? newest : undefined
  const before = origin === "retry" || read === undefined ? [] : writesBefore(ahead, shown)
  return {
    _tag: "Place",
    ...placement,
    // With no such write on its way, the page showed the issue where the newest read has it.
    from: read === undefined || before.length === 0 ? placement.from : planStays(read.data.plan),
    before,
    pastEnds: (list) => ahead.pastEnds(shown, list),
    // A Retry sends the request that failed again, which the member made before these writes,
    // from the lists it named, so none of the writes lost since adds a list to it.
    lost: origin === "retry" ? [] : ahead.lost,
    rests: origin === "retry" ? [] : restsOn(ahead, placement.placement.target),
    atEnd: origin === "retry" ? [] : atEndOf(ahead, placement.placement.target),
    beside: besideAs(ahead, placement.placement.target),
    seenOn: seenSettings(ahead, placement.board),
    earlier: last,
  }
}

const NOT_SAVED: Ended = { _tag: "notSaved" }
const UNKNOWN: Ended = { _tag: "unknown" }

/**
 * How the member's write `earlier`, a write of the issue or a deletion or close of a sprint, ended
 * for `issue` as `queue` has it. A saved placement, move, estimate, or epic choice answered the
 * issue's plan, a move on its card, and a saved deletion or close each issue it moved that the
 * member can read and the server checked, by its identity (`sameIssue`). So a saved deletion or
 * close may have moved an issue it does not name, as one added to the sprint after the server's
 * reads, one the member could read only since, or one of a repository past the deletion's budget
 * or off the close's board: its end for that issue is unknown, as one's that may have been saved,
 * unless the answer leaves no room for the issue (`heldNever`), which it then moved nowhere, as one
 * not saved.
 * A deletion or close the server refused because someone else changed the sprint moved nothing. A
 * write the client keeps no end of may have been saved, and so may one that failed and
 * `mayHaveSaved` says may have been.
 */
export const endedAs =
  ({ answers, failed, endings }: Pick<OrgQueue, "answers" | "failed" | "endings">) =>
  (earlier: WriteOfIssue | SprintEnd, issue: IssueIdentity): Ended => {
    if (earlier._tag !== "SprintDelete" && earlier._tag !== "SprintClose") {
      const answer = answers.get(earlier)
      if (answer !== undefined) {
        const plan = "plan" in answer ? answer.plan : answer.card.plan
        return { _tag: "saved", list: planList(plan) }
      }
      const error = failed.get(earlier)
      return error !== undefined && !mayHaveSaved(error) ? NOT_SAVED : UNKNOWN
    }
    const ended = endings.get(earlier)
    if (ended === undefined) return UNKNOWN
    if (!(ended instanceof Error)) {
      const moved = movedBy(ended).find((each) => sameIssue(each, issue))
      if (moved !== undefined) return { _tag: "saved", list: planList(moved.plan) }
      return heldNever(ended, issue) ? NOT_SAVED : UNKNOWN
    }
    return mayHaveSaved(ended) ? UNKNOWN : NOT_SAVED
  }

/**
 * The member's writes this session whose answer was lost (`OrgQueue.unsettled`), whose request
 * may reach the server after any later answer: not a saved deletion or close that left out an
 * issue (`endings`), which applied at its turn.
 */
export const answerLost = (queue: Pick<OrgQueue, "unsettled" | "endings">) =>
  queue.unsettled.filter((write) => {
    const ending =
      write._tag === "SprintDelete" || write._tag === "SprintClose"
        ? queue.endings.get(write)
        : undefined
    return ending === undefined || ending instanceof Error
  })

/**
 * `write` naming the keys and repository ids new issues got, where it was dropped beside one
 * before it had one (`savedNeighbours`).
 */
export const savedPlacement = (write: PlaceWrite, created: Created): PlaceWrite => {
  const { target } = write.placement
  if (target._tag !== "Between") return write
  return { ...write, placement: { ...write.placement, target: savedNeighbours(target, created) } }
}

/**
 * What a placement sends when its turn comes: the member's placement, naming the keys new issues
 * got (`created`), from the list the member's writes before it left its issue in as they ended
 * (`placedFrom`, by `queue`), and those its lost writes may move it to (`PlaceWrite.lost`, with
 * each write of `before` whose answer was lost, `answerLost`). An end of the backlog goes as an
 * end, which the server finds on the board's plan as it is then.
 */
export const sentPlacement = (
  write: PlaceWrite,
  queue: Pick<OrgQueue, "created" | "answers" | "failed" | "endings" | "unsettled">,
): PlaceIssueRequest => {
  const { placement, shown } = savedPlacement(write, queue.created)
  return {
    org: write.org,
    board: write.board,
    repo: shown.repo,
    number: shown.number,
    repoId: shown.repoId,
    from: namedLists(placedFrom(write, endedAs(queue), answerLost(queue))),
    toSprint: placement.toSprint,
    place: placement.target._tag === "Between" ? namedBetween(placement.target) : placement.target,
  }
}

/**
 * What Retry of a failed move makes again: the member's move, beside the issues it was sent beside,
 * a new issue under the key the server gave it (`created`), from the column it went from. A move
 * that was not sent after an earlier move of its card failed goes from where that move found the
 * card. Made as the move fails, since the queue lets go of those keys once no write is pending.
 */
export const retryMove = (write: MoveWrite, error: Error, created: Created): IssueMove => {
  const { org, board, repo, repoId, number, cardMove } = savedMove(write, created)
  const from = sentFrom(error instanceof MoveSkipped ? error.after : write)
  return { org, board, repo, repoId, number, fromColumn: from, cardMove }
}

/** A sprint's name and days. */
export type SprintFields = Pick<Sprint, "name" | "startsOn" | "endsOn">

/**
 * A write of a sprint on its way to the server: an add, a rename or redate, a start, a delete, or a
 * close.
 * Each names the board of the sprint, whose plan shows it, and a change names the version the
 * member saw, which the server compares: the page makes no write of a sprint while another of it
 * is on its way, nor while its record is behind the server's (`sprintWait`), so the version is the
 * one the server last answered, and sends none at a version it knows the server passed
 * (`SprintVersionPassed`). A new sprint shows under an id below 0 (`isNewSprint`) until the server
 * gives it one, and takes no write until then. The server answers a stale version, a second active
 * sprint of a board, or a sprint that is gone with 409, which the page shows and never sends
 * again.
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
    }
  | {
      readonly _tag: "SprintClose"
      readonly org: string
      readonly board: string
      readonly sprint: number
      readonly version: number
      /** The planned sprint of the board its unfinished issues roll over to, or null: the backlog. */
      readonly rollover: number | null
    }

/** An add of a sprint on its way. */
export type SprintCreate = SprintWrite & { readonly _tag: "SprintCreate" }

/** A deletion of a sprint on its way, which returns the sprint's issues to the backlog. */
export type SprintDelete = SprintWrite & { readonly _tag: "SprintDelete" }

export const isSprintDelete = (write: SprintWrite): write is SprintDelete =>
  write._tag === "SprintDelete"

/**
 * A close of the active sprint on its way: its unfinished issues roll over to `rollover`, and its
 * finished ones return to the backlog.
 */
export type SprintClose = SprintWrite & { readonly _tag: "SprintClose" }

/** A write that ends a sprint and moves its issues: a deletion or a close. */
export type SprintEnd = SprintDelete | SprintClose

export const endsSprint = (write: SprintWrite): write is SprintEnd =>
  write._tag === "SprintDelete" || write._tag === "SprintClose"

/** The server's answer to a saved deletion or close. */
export type SprintEnded = SprintDeleted | CloseSprintResult

/** The issues a saved deletion or close names among those it moved, each with its plan. */
export const movedBy = (answer: SprintEnded): ReadonlyArray<MovedIssue> =>
  "returned" in answer ? answer.returned : answer.moved

/**
 * Whether `answer`, the server's to a saved deletion or close of a sprint, shows that the sprint did
 * not hold `issue` at its end, which it does not name. The write moved every issue the sprint held
 * then, and the answer accounts for each, by name or count, so it leaves no room for this one:
 * - A deletion's one statement returns every issue of the sprint to the backlog and answers each
 *   (`sprint-delete-1.sql`, `RETURNING`), and the server names each of those of a repository whose
 *   issues it read before it (`issueReadableRepos`): every one of a repository it names an issue
 *   of, also one that joined the sprint while the deletion read Forgejo. It says nothing of how
 *   many it returned of any other repository, which the server may not have read, as none of its
 *   issues was in the sprint at its read.
 * - A close's one batch rolls over every issue of the sprint its read did not find finished
 *   (`sprint-close-1.sql`) and returns every other to the backlog (`sprint-close-3.sql`), and
 *   answers how many of each (`rolledOver`, `kept`). It names each of a repository the closer read
 *   but one its own read could not confirm (`confirmIssue`), so of no repository every one, but
 *   when it names as many as it moved, every one.
 * An issue leaves a sprint only by its own change or the sprint's end, so the sprint was never a
 * place of the issue's on the way to where the server has it (`chainLinks`), and the write moved
 * it nowhere (`endedAs`).
 */
export const heldNever = (answer: SprintEnded, issue: IssueIdentity) => {
  const named = movedBy(answer)
  if (named.some((each) => sameIssue(each, issue))) return false
  return "returned" in answer
    ? named.some((each) => each.repoId === issue.repoId)
    : named.length === answer.rolledOver + answer.kept
}

/**
 * The lists an issue in the sprint `ended` ends leaves for: the backlog, and for a close with a
 * rollover also that sprint, since the server tells a finished issue from an unfinished one by its
 * read of Forgejo.
 */
export const endingLists = (ended: SprintEnd): ReadonlyArray<number | null> =>
  ended._tag === "SprintClose" && ended.rollover !== null ? [ended.rollover, null] : [null]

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

/**
 * Why a sprint takes no write the member makes now: one of it is on its way (`saving`), or the page
 * reads it again (`reading`).
 */
export type SprintWait = "saving" | "reading"

/**
 * Why the page offers no write of the sprint `id` now (`SprintWait`), or undefined when it offers
 * them: a new sprint until the server answers its add, and one with a write on its way among
 * `changing`, wait for that write, so a change names the version the server last answered; one
 * whose record the views show is behind the server's (`OrgViews.behind`) waits for a read that
 * answers it as the server has it, since the server refuses a write at the version it shows.
 */
export const sprintWait = (
  id: number,
  changing: ReadonlyArray<BoardChange>,
  behind: ReadonlySet<number>,
): SprintWait | undefined =>
  isNewSprint(id) ||
  changing.some((change) => change._tag === "Sprint" && change.write.sprint === id)
    ? "saving"
    : behind.has(id)
      ? "reading"
      : undefined

/**
 * A change of a sprint that was not sent because the page knew, when its turn came, that the
 * server had passed the version it names (`versionPassed`), as after someone changed, started, or
 * ended the sprint, so the server would refuse it.
 */
export class SprintVersionPassed extends NotSent {
  constructor() {
    super("Someone changed it meanwhile. The plan shows it as it is now.")
  }
}

/**
 * A close of a sprint that was not sent because the page knew, when its turn came, that the sprint
 * it rolls over to was no planned sprint of its board when the close would come
 * (`rolloverMayBePlanned`), as after someone started or deleted it, so the server would refuse it.
 */
export class SprintRolloverLeft extends NotSent {
  constructor() {
    super(
      "Someone started or deleted the sprint its issues were to roll over to meanwhile. The plan shows them as they are now.",
    )
  }
}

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
  /** Its repository's Forgejo id as the member saw it, which the server compares. */
  readonly repoId: number
  /** A whole number of points from 0 to `MAX_POINTS`, or null to clear the estimate. */
  readonly points: number | null
  /** Whether the member saw the issue without a plan, so the estimate puts it in the backlog. */
  readonly fromNew: boolean
}

/** What an estimate names: the issue as the member saw it, and its points. */
export type IssueEstimate = Omit<PointsWrite, "_tag">

/**
 * The estimate a member sets for `item`, an issue a plan of `org` shows, which shows the writes on
 * their way.
 */
export const itemEstimate = (
  org: string,
  item: Pick<PlanItem, "key" | "repo" | "repoId" | "number" | "plan">,
  points: number | null,
): IssueEstimate => ({
  org,
  key: item.key,
  repo: item.repo,
  number: item.number,
  repoId: item.repoId,
  points,
  fromNew: item.plan === null,
})

/** The estimate a member makes, which goes in the organization's queue. */
export const madeEstimate = (estimate: IssueEstimate): PointsWrite => ({
  _tag: "Points",
  ...estimate,
})

/** What an estimate sends when its turn comes: the issue and its points. */
export const sentEstimate = ({
  org,
  repo,
  number,
  repoId,
  points,
}: PointsWrite): SetPointsRequest => ({ org, repo, number, repoId, points })

/**
 * Whether a later estimate of the same issue (`sameIssue`) is on its way, so that one decides its
 * points and a failure of `write` needs no notice. An organization's writes go one at a time, so
 * every other estimate of the issue in `pending` was made after `write`.
 */
export const estimatedAgain = (write: PointsWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some((other) => other !== write && other._tag === "Points" && sameIssue(other, write))

/** An epic as an issue's plan names it, and as the picker lists it: its id and its title. */
export type ChosenEpic = { readonly id: number; readonly title: string }

/**
 * An issue's epic on its way to the server, as the member chose it in the issue's preview. Like an
 * estimate it names no board and no neighbour: the server stores it on the issue's plan, and gives
 * an issue without a plan one after every other plan of the organization.
 */
export type EpicWrite = {
  readonly _tag: "Epic"
  readonly org: string
  /** The issue's card key. */
  readonly key: string
  readonly repo: string
  readonly number: number
  /** Its repository's Forgejo id as the member saw it, which the server compares. */
  readonly repoId: number
  /**
   * The epic as the picker listed it, whose title the issue shows until the server answers, or
   * null to take the issue out of its epic.
   */
  readonly epic: ChosenEpic | null
  /** Whether the member saw the issue without a plan, so the epic puts it in the backlog. */
  readonly fromNew: boolean
}

/** What an epic choice names: the issue as the member saw it, and the epic. */
export type IssueEpic = Omit<EpicWrite, "_tag">

/** The epic a member chooses for `item`, an issue a plan of `org` shows. */
export const itemEpic = (
  org: string,
  item: Pick<PlanItem, "key" | "repo" | "repoId" | "number" | "plan">,
  epic: ChosenEpic | null,
): IssueEpic => ({
  org,
  key: item.key,
  repo: item.repo,
  number: item.number,
  repoId: item.repoId,
  epic,
  fromNew: item.plan === null,
})

/** The epic choice a member makes, which goes in the organization's queue. */
export const madeEpic = (choice: IssueEpic): EpicWrite => ({ _tag: "Epic", ...choice })

/** What an epic choice sends when its turn comes: the issue and the epic's id. */
export const sentEpic = ({ org, repo, number, repoId, epic }: EpicWrite): SetEpicRequest => ({
  org,
  repo,
  number,
  repoId,
  epic: epic?.id ?? null,
})

/**
 * Whether a later epic choice for the same issue (`sameIssue`) is on its way, so that one decides
 * its epic and a failure of `write` needs no notice.
 */
export const epicChosenAgain = (write: EpicWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some((other) => other !== write && other._tag === "Epic" && sameIssue(other, write))

/**
 * `write` as it shows once the new issues it was dropped beside have their keys: the projection
 * places it among the cards the server answered with those keys.
 */
export const withSavedKeys = (write: OrgWrite, created: Created): OrgWrite =>
  write._tag === "Move"
    ? savedMove(write, created)
    : write._tag === "Place"
      ? savedPlacement(write, created)
      : write

/**
 * The issue a write moves, places, creates, estimates, or adds to an epic, under the key it shows
 * with until it is saved.
 */
export const writtenKey = (write: OrgWrite) =>
  write._tag === "Move"
    ? write.cardMove.key
    : write._tag === "Place"
      ? write.placement.key
      : write.key

/** The issue `write` writes, as a notice names it. */
const noticeIssue = (write: OrgWrite) =>
  write._tag === "Create"
    ? `the new issue “${write.title}”`
    : write._tag === "Place"
      ? `${write.shown.repo}#${write.shown.number}`
      : `${write.repo}#${write.number}`
/**
 * The card `write` is of, as `cardMountKey` names it: by its repository's id, so another
 * repository's issue under its key is not, and a new issue on its way by its own key.
 */
export const writtenCard = (write: OrgWrite) =>
  cardMountKey({
    key: writtenKey(write),
    repoId:
      write._tag === "Create" ? null : write._tag === "Place" ? write.shown.repoId : write.repoId,
  })

/** What a notice says about a write that was not sent because its neighbour's was not saved. */
export const notSavedBeside = ({ neighbour, outcome, end, own }: NeighbourNotSaved) => {
  const issue = noticeIssue(neighbour)
  const what =
    neighbour._tag === "Points"
      ? "estimate"
      : neighbour._tag === "Epic"
        ? "epic"
        : neighbour._tag === "Create"
          ? "creation"
          : "move"
  if (end !== undefined) {
    const ended =
      outcome === "unconfirmed"
        ? "could not be confirmed"
        : outcome === "failed"
          ? "could not be saved"
          : "was saved without its place in the column"
    const list = end._tag === "Place" ? "list" : "column"
    const endIssue = noticeIssue(end)
    // Another issue named as the end's is one whose name its issue's repository took since, or
    // another new issue of the same title, which the notice says so it is not read as the same.
    const other =
      issue !== endIssue
        ? issue
        : neighbour._tag === "Create"
          ? `another new issue “${neighbour.title}”`
          : `another issue previously named ${issue}`
    const cause = own ? `its earlier ${what}` : `the ${what} of ${other}`
    return `It was placed next to ${endIssue}, whose place at the end of its ${list} depended on ${cause}, which ${ended}.`
  }
  if (outcome === "unconfirmed") {
    return `It was placed next to ${issue}, whose ${what} could not be confirmed.`
  }
  if (neighbour._tag === "Points" || neighbour._tag === "Epic") {
    return `It was placed next to ${issue}, whose ${what} could not be saved.`
  }
  return outcome === "failed"
    ? `It was placed next to ${issue}, which could not be saved.`
    : `It was placed next to ${issue}, whose place in the column was not saved.`
}

/**
 * Why `write` is not sent when its turn comes, or undefined when it is sent, from how the writes
 * made before it ended. A move made on the board is not sent after an earlier move of its card
 * failed, since the board showed the card where that move put it (`MoveSkipped`), naming one that
 * may have been saved before one the server refused; Undo and Retry rest on no earlier write, so
 * the server decides them. A move or placement dropped beside an issue is not sent when a write that put the issue where the
 * page showed it as the member made the drop (`rests`) failed or was saved without its place,
 * since the issue may not be there (`NeighbourNotSaved`): the last move or new issue that put it
 * in its column, and the last write that ranked it there, on a board and a plan alike. When the
 * latest of those, or a later placement that kept its rank, went to an end of a list, the drop also
 * rests on the writes made before that one that may have decided that end (`atEnd`), since the
 * server finds it when the write comes, each only while the changes of boards did what it needed
 * to decide that end (`AtEnd`'s `needs`), as they ended by the drop's turn (`holds`). When an
 * earlier write of the issue failed before the drop,
 * the page showed the issue where the writes after it put it, so the drop rests on those. A write
 * to an end, a new issue, an estimate, and an epic choice name no neighbour, so they always go. The
 * projection leaves out what this refuses, so a refused write shows where it stays as soon as the
 * write it rests on ends.
 */
export const refusal = (write: OrgWrite, queue: OrgQueue): Error | undefined => {
  const { failed, unplaced } = queue
  if (write._tag === "Create" || isFieldWrite(write)) return undefined
  if (write._tag === "Move") {
    // An earlier move that may have been saved, itself or the one it was skipped behind, comes
    // before one the server refused, whose notice would offer a Retry that could undo it.
    const failures = earlierMoves(write).flatMap((earlier) => {
      const reason = failed.get(earlier)
      return reason === undefined ? [] : [new MoveSkipped(earlier, reason)]
    })
    const skipped = failures.find((each) => mayHaveSaved(each.reason)) ?? failures[0]
    if (skipped !== undefined) return skipped
  }
  const notSaved = (earlier: OrgWrite) => failed.has(earlier) || unplaced.includes(earlier)
  const outcome = (earlier: OrgWrite) => {
    const reason = failed.get(earlier)
    return reason === undefined ? "unplaced" : mayHaveSaved(reason) ? "unconfirmed" : "failed"
  }
  const neighbour = write.rests.findLast(notSaved)
  if (neighbour !== undefined) return new NeighbourNotSaved(neighbour, outcome(neighbour))
  const decided = write.atEnd.flatMap((end) =>
    end.after.flatMap(({ write: earlier, own, needs }) =>
      notSaved(earlier) && holds(needs, queue) ? [{ end: end.write, earlier, own }] : [],
    ),
  )
  // A write of another issue than the end's decided that end directly, which its notice says best.
  const named = decided.findLast(({ own }) => !own) ?? decided.at(-1)
  return named && new NeighbourNotSaved(named.earlier, outcome(named.earlier), named.end, named.own)
}

/**
 * A move or placement that was not sent because it names a neighbour the page knows no repository
 * id of: a new issue whose creation failed, which only a Retry of a write made beside it names
 * (`namedBetween`).
 */
export class NeighbourUnknown extends NotSent {
  /** The key the neighbour showed under. */
  readonly key: string

  constructor(key: string) {
    super("It was placed next to a new issue that was not created.")
    this.key = key
  }
}

/**
 * A move or placement that was not sent because it was dropped beside an issue whose own write,
 * made before it, was not saved or could not be confirmed, or whose write to an end of a list came
 * after such a write, so the page may have shown that issue where it is not.
 */
export class NeighbourNotSaved extends NotSent {
  /**
   * The write that failed, could not be confirmed, or was saved without its place: the
   * neighbour's own, or with `end` one made before the neighbour's write to an end, which may be
   * the neighbour's own when it decided another issue's end that decided the neighbour's.
   */
  readonly neighbour: OrgWrite
  /**
   * Whether that write failed, may have been saved though its answer was lost (`mayHaveSaved`), or
   * was saved without its place in the order.
   */
  readonly outcome: "failed" | "unconfirmed" | "unplaced"
  /** The neighbour's write to an end of a list, whose end `neighbour` may have decided (`atEnd`). */
  readonly end: OrgWrite | undefined
  /**
   * Whether `neighbour` writes the issue `end` writes, by its identity where both have one, as
   * `atEnd` found it (`AtEnd.after`).
   */
  readonly own: boolean

  constructor(
    neighbour: OrgWrite,
    outcome: "failed" | "unconfirmed" | "unplaced",
    end?: OrgWrite,
    own = false,
  ) {
    super("It was dropped beside an issue whose write failed or could not be confirmed")
    this.neighbour = neighbour
    this.outcome = outcome
    this.end = end
    this.own = own
  }
}

/**
 * A move that was not sent because an earlier move of the same card, which the board showed it
 * after, was not saved or could not be confirmed. A move skipped in turn names the move that
 * failed first.
 */
export class MoveSkipped extends NotSent {
  /** The earlier move that failed or could not be confirmed. */
  readonly after: MoveWrite
  /** How it failed: a refusal, a failure that leaves it unconfirmed, or why it was not sent. */
  readonly reason: Error

  constructor(after: MoveWrite, reason: Error) {
    super("An earlier move of the card failed or could not be confirmed")
    this.after = reason instanceof MoveSkipped ? reason.after : after
    this.reason = reason instanceof MoveSkipped ? reason.reason : reason
  }
}
