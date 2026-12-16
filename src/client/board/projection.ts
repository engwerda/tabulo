import {
  type Board,
  type BoardCard,
  type BoardColumn,
  type CardLabel,
  type CardPlan,
  type CountedPlan,
  chipLabels,
  DEFAULT_BOARD_ID,
  type InList,
  type IssueIdentity,
  laterPlan,
  listMoved,
  type MovePlace,
  type OptionLabel,
  planList,
  planStays,
  type SavedBoard,
  type Sprint,
  sameIssue,
  sameList,
  type UpdateBoardRequest,
} from "../../shared/api.ts"
import { optimisticRank, type RankedKey, rankOrder } from "../../shared/card-order.ts"
import {
  boardWindowAt,
  inBoardWindow,
  listedSince,
  planWindowStart,
  type WindowClock,
} from "../../shared/closed-window.ts"
import {
  columnLabelsOf,
  type IssueStatus,
  type MoveTarget,
  misdirectedRemoval,
  sameLabel,
  statusColumn,
} from "../../shared/move-writes.ts"
import { RequestFailed } from "../api.ts"
import { nameRefused } from "../issue/panel-issue.ts"
import {
  type CachedPlan,
  compareSprints,
  knownFull,
  listsCard,
  listsInWindow,
  placedPlan,
  planLists,
  type RolledUnnamed,
  resolvePlace,
  type ShownPlan,
  withBoardCard,
  withBoardCards,
  withLeftCounted,
} from "../plan/plan-view.ts"
import { columnsInOrder } from "./board-settings.ts"
import {
  isAnswered,
  type MovePlacement,
  movedCard,
  moveNeighbours,
  type NewIssueCard,
  namesRepo,
  orgKey,
  plannedEnd,
  readsRepo,
  type ShownBoard,
  type ShownCard,
  showsCard,
  withCard,
  withCardPlan,
  withCards,
  withStatus,
} from "./board-view.ts"
import {
  columnNow,
  knownLabels,
  type LabelFacts,
  type LayoutsSeen,
  labelFactsOf,
  layoutOf,
  namedNow,
  namesSince,
  withLayoutSeen,
} from "./label-facts.ts"
import {
  columnLabelsMaybe,
  columnTarget,
  createdStatus,
  lostMoveStatuses,
  moveTargets,
} from "./move-replay.ts"
import { type Ended, namedLists, placedFrom } from "./placed-from.ts"
import {
  ALWAYS,
  answerLost,
  type BoardChange,
  both,
  type ChangeOutcome,
  type CreateWrite,
  either,
  endedAs,
  endsSprint,
  type FieldWrite,
  heldNever,
  isFieldWrite,
  type ListedIn,
  type ListsChange,
  listOn,
  type MoveWrite,
  movedBy,
  NEVER,
  type Needs,
  type OrgQueue,
  type OrgWrite,
  onceChange,
  type PlacedBy,
  type PlaceWrite,
  refusal,
  type SavedAnswer,
  type SeenCard,
  type SprintClose,
  type SprintEnd,
  type SprintEnded,
  SprintRolloverLeft,
  SprintVersionPassed,
  type SprintWrite,
  sentFrom,
  type UnsettledPlacement,
  type UnsettledWrite,
  type WriteOfIssue,
  withSavedKeys,
  writtenIssue,
  writtenKey,
} from "./writes.ts"

/**
 * A board or plan as the server last answered it, when the page sent the read (`readAt`), and when
 * its answer came (`landedAt`, by default `readAt`), on one clock (`ReadTimes`).
 */
export type Read<A> = { readonly data: A; readonly readAt: number; readonly landedAt?: number }

/** Which read of a board an issue's newest facts come from: the board's own or its plan's. */
export type ReadRef = { readonly kind: "board" | "plan"; readonly board: string }

/**
 * An issue as a read or answer had it (`OrgReads.seen`): a read's names the view it read
 * (`from`), and an answer's none.
 */
export type Sighting = SeenCard & { readonly from?: ReadRef }

/**
 * When a listing of an issue was read: when its read was sent and its answer came, or when the
 * answer to a write came.
 */
export type ListedAt = { readonly readAt: number; readonly landedAt: number }

/** Whether a listing read at `a` says no more than one read at `b`: sent and answered no later. */
export const noNewerThan = (a: ListedAt, b: ListedAt) =>
  a.readAt <= b.readAt && a.landedAt <= b.landedAt

/**
 * A listing of an issue that a read sent after its answer came left out where it would show it:
 * when that listing's read was sent (`readAt`), when the read that left it out was (`leftAt`), and
 * the sprints the issue's newest plan must have it in for that read to show it, or null when it
 * would show it in any list (`ifIn`, `leftOutWith`), since a read lists a closed issue by its
 * sprint (`OrgReads.dead`).
 */
export type LeftOut = {
  readonly readAt: number
  readonly leftAt: number
  readonly ifIn: ReadonlyArray<number> | null
}

/** Whether the read that left out a listing, as `death` has it, would show its issue with `plan`. */
export const leftOutWith = (death: LeftOut, plan: CardPlan | null) =>
  death.ifIn === null || (plan?.sprint != null && death.ifIn.includes(plan.sprint))

/**
 * Whether `listing` says no more of where its issue is once `death` was read: sent no later than
 * the listing that read left out, and answered before that read was sent, so that read is newer.
 */
export const refutedBy = (listing: ListedAt, death: LeftOut) =>
  listing.readAt <= death.readAt && listing.landedAt < death.leftAt

/**
 * Whether a repository is archived, as a read or answer that had an issue of it had it, with when
 * that read was sent or that answer came (`OrgReads.archived`).
 */
export type ArchivedAsSeen = { readonly archived: boolean; readonly readAt: number }

/**
 * Each status a read this session had an issue at, or an answer had it at, once, with when the
 * last such read was sent or the last such answer came (`at`) (`OrgReads.states`). A write's
 * request sent before then may have read the issue so (`mayHaveRead`, `lostMoveLeaves`): a read
 * has it as it was after it was sent, and an answer as it was after its own request was sent,
 * which the member's writes send one at a time.
 */
export type StatesSeen = ReadonlyArray<IssueStatus & { readonly at: number }>

/**
 * Two reads on their way together that disagree, either of which may have reached the server last:
 * about the issue `key` (`goneIssues`), the newest read that lists it, by when it was sent, whose
 * facts the views show (`newest`), and another that leaves it out although it would show it as that
 * one has it, or lists it with other facts of Forgejo's, under another name among them, or lists
 * another repository's issue under `key` (`other`); or about which repository has the name `name`,
 * or which name the repository `repoId` has, as each read it (`readRepos`, `nameOverlaps`), the read
 * sent later, whose claim the views take (`newest`), and the other.
 */
export type Overlap = { readonly other: ReadRef; readonly newest: ReadRef } & (
  | { readonly key: string }
  | { readonly name: string }
  | { readonly repoId: number }
)

/**
 * A plan the server answered of an issue, or none (null), and when it last said so: the latest a
 * read that listed it so was sent, or an answer that named it so came, on the clock that dates reads
 * (`at`). Besides, when the first source that had it came, a read's own answer or a write's (`came`),
 * and when the last read that had it, by its own answer, was sent (`sent`): the issue had that
 * revision at every moment of the server's between them, since every write of a plan raises it.
 */
export type PlanSeen = {
  readonly plan: CardPlan | null
  readonly at: number
  readonly came?: number
  readonly sent?: number
}

/**
 * What a board or plan read's own answer found of sprints at one moment of the server's, between
 * when it was sent and when it came (`sentAt`, `landedAt`, on the clock that dates reads): the
 * sprints open then, as its plans named them or as a board's active one (`open`); each board whose
 * active sprint it found, none null (`active`): a board read's own, a plan read's own board's by its
 * `sprints`, and each other board's sprint a plan read's items are in that it found active
 * (`Plan.otherSprints`); and each sprint it found planned, with its board (`planned`): a plan read's
 * own board's by its `sprints`, which it read at another moment than its items, and each other
 * board's of `Plan.otherSprints`; the version it found of each sprint it read whole (`versions`), a
 * board read's active sprint, a plan read's own `sprints`, and its `otherSprints`, which every change
 * of the sprint raises; the revision it found of each issue it lists, by identity, 0 for one without
 * a plan (`revisions`), which every write of a plan raises, none of a plan read's own `sprints`; and
 * the board whose every open sprint it found (`openOf`), a plan read's own by its `sprints` and a
 * History read's, so each other sprint of that board was not made yet or had ended; and the
 * sprints it found ended, with their board (`ended`), a History read's closed ones.
 */
export type SprintsSeen = {
  readonly sentAt: number
  readonly landedAt: number
  readonly open: ReadonlyArray<number>
  readonly active: ReadonlyArray<{ readonly board: string; readonly sprint: number | null }>
  readonly planned: ReadonlyArray<{ readonly board: string; readonly sprint: number }>
  readonly versions: ReadonlyArray<{ readonly sprint: number; readonly version: number }>
  readonly revisions: ReadonlyMap<string, number>
  readonly openOf?: string
  /** The sprints it found closed, as History lists them. */
  readonly ended?: ReadonlyArray<{ readonly board: string; readonly sprint: number }>
  /** The board every closed sprint of which it found (`ended`), as History lists fewer than 12. */
  readonly closedOf?: string
  /**
   * The board of each sprint it found that no other fact of it names the board of, as a plan read's
   * item in a sprint its `otherSprints` leaves out, which is the plan's own board's.
   */
  readonly boards?: ReadonlyArray<{ readonly board: string; readonly sprint: number }>
  /**
   * What the same read found of sprints at an earlier moment of the server's, as a plan read's own
   * board's open sprints, which `loadPlan` reads before its items' plans.
   */
  readonly earlier?: SprintsSeen
}

/**
 * A board or plan read's own answer, which the server read in one batch, at one moment, on its way
 * with a close of the member's: what it found of sprints and each issue's revision (`SprintsSeen`).
 */
export type ReadBatch = SprintsSeen

/**
 * What the client holds of an organization, by board id: its cached boards and plans, each listed
 * under the settings it holds, and the settings the server answered the member's saves with; the
 * newest plan the server answered of each issue this session, by its identity (`identityOf`),
 * also once no cached read lists it so, and when the latest read that listed it this session was
 * sent (`listed`), also once the cache no longer holds that read (`keepNewestPlans`); which
 * repository has each name, by
 * the newest word of it the server answered this session, also once no cached read says so
 * (`keepNameOwners`); and what the session knows of each board's sprints, and whether it is gone,
 * by board id, also once no cached read says so (`KnownBoard`, `keepKnownSprints`).
 */
export type OrgReads = {
  readonly boards: ReadonlyMap<string, Read<Board>>
  readonly plans: ReadonlyMap<string, Read<CachedPlan>>
  readonly saved: ReadonlyMap<string, Read<SavedBoard>>
  readonly known: ReadonlyMap<string, CardPlan>
  readonly listed: ReadonlyMap<string, number>
  /**
   * Every plan the server answered of each issue this session, by identity, one of each revision,
   * and none for one it answered without a plan, each with when it last said so (`keepNewestPlans`).
   */
  readonly history: ReadonlyMap<string, ReadonlyArray<PlanSeen>>
  /**
   * Each board and plan read's own answer this session that was on its way with a close of the
   * member's, in the order they came (`keepNewestPlans`), by which the views tell which side of the
   * close the server read it on (`closeOrder`).
   */
  readonly batches: ReadonlyArray<ReadBatch>
  /**
   * What the board and plan reads' own answers this session found of sprints (`keepNewestPlans`):
   * of each set of facts, the read whose answer came first and the one sent last, of the newest
   * sets, by which the views order the reads on their way with a close (`closeOrder`).
   */
  readonly sprintsSeen: ReadonlyArray<SprintsSeen>
  /**
   * Each issue's listings this session that may still be its newest, by identity (`keepLastSeen`):
   * each read's or answer's that no other was both sent and answered after, and that no read left
   * out since, also once a newer read of its view replaced it.
   */
  readonly seen: ReadonlyMap<string, ReadonlyArray<Sighting>>
  /**
   * Each listing of an issue that a read sent after its answer came left out where it would show
   * it with some plan, by the issue's identity (`keepLastSeen`): while the issue's newest plan is
   * one with which that read would show it (`leftOutWith`), every listing of the issue sent no
   * later and answered before that read was sent says no more of where it is now (`refutedBy`),
   * also once that read was replaced.
   */
  readonly dead: ReadonlyMap<string, ReadonlyArray<LeftOut>>
  /**
   * Whether each repository is archived, by its id, as the newest read or answer this session that
   * had any issue of it had it (`keepLastSeen`), which no read that leaves that issue out takes away.
   */
  readonly archived: ReadonlyMap<number, ArchivedAsSeen>
  /** Each status a read or answer this session had each issue at, by identity (`StatesSeen`). */
  readonly states: ReadonlyMap<string, StatesSeen>
  /**
   * The layout of each board's and plan's read this session (`LayoutsSeen`, `keepLastSeen`),
   * besides those of `boards` and `plans`.
   */
  readonly layouts?: LayoutsSeen
  /**
   * The labels the newest read of each repository's options this session listed, each with its
   * owner, by the repository's id (`IssueOptions`, `keepLastSeen`).
   */
  readonly options?: ReadonlyMap<number, ReadonlyArray<OptionLabel>>
  readonly owners: NameOwners
  /**
   * The names the server answered are another repository's than the one a write or panel read
   * named, with when, as long as the session keeps each refusal (`learnHeld`, `nameRefused`).
   */
  readonly replaced: ReadonlyMap<string, number>
  /**
   * The lowest id of a sprint the page knows was made this session, of any organization: one the
   * member's saved add made (`keepMadeFrom`), or one that a read this session found not made yet by
   * every order the page knows of the reads (`madeAmong` of each organization's `sprintsSeen`).
   * Every sprint of it or a higher id was made since list changes are counted, since sprints' ids
   * grow table-wide as they are made (`AUTOINCREMENT`).
   */
  readonly madeFrom?: number
  readonly knownSprints: ReadonlyMap<string, KnownBoard>
}

/**
 * What the session knows of a board by every source it has, also once no cached read says so
 * (`keepKnownSprints`): each sprint of it (`KnownSprint`), and when the page first learned that the
 * board is gone (`gone`), null until it did, as a 404 `board_not_found` to a read or write of it, or
 * the server's answer to the member's deletion of it, said. The server deletes a board only once it
 * has no planned or active sprint (`board-delete.sql`, `BoardHasSprints`), deletes its closed ones
 * with it (`board-delete-sprints.sql`), and gives its id to no other board, so every sprint of a
 * gone board ended, and every issue it held went to the backlog, which no sprint of it holds.
 */
export type KnownBoard = {
  readonly sprints: ReadonlyMap<number, KnownSprint>
  readonly gone: number | null
}

/** A board the session knows nothing of. */
export const UNKNOWN_BOARD: KnownBoard = { sprints: new Map(), gone: null }

/**
 * What the session knows of a sprint of a board, by every source it has, also once no cached read
 * says so (`keepKnownSprints`), each on the clock that dates reads: when the page first knew of it
 * (`since`) and when it first knew it started (`started`), null until it did, as the read or answer
 * that said so was stored; whether it ended, closed or deleted (`ended`), which the server never
 * undoes, and when the page first knew it did (`endedAt`), null until it did, so every read sent
 * since reached the server after it ended; its newest version a source answered whole (`sprint`),
 * null until one did; the highest version the page knows the server passed (`passed`, 0 until it
 * did): one the server refused a change, deletion, or close into the backlog of it at as changed,
 * or the one below a version a source answered of it, whole or alone, so it had the sprint at a
 * later one; what every source named of it at each version (`said`, `SprintAt`); the
 * sprints of its board a source named planned while it named this one active (`plannedBeside`); and
 * those of its board that had ended when a source named this one open (`openPast`): each the page
 * knew ended before the source was sent, and each the source itself shows ended, so this one had
 * not closed by the time that one ended; and the issues a read listed that itself shows this one
 * ended, sent before the page knew it did (`listedEnded`), so that read had them where they were
 * after the end, as every read sent since does. It ended once the server said so, as History
 * listing it closed, a refusal of a placement into it as closed or gone, or a saved deletion or
 * close of it, and once a source says otherwise of it than one the server answered before
 * (`withSprintsSaid`). One that closed started, since only an active sprint closes; one that is
 * gone may never have. When the page first learned that the server had no such sprint (`gone`),
 * as a refusal of a write of it or a placement into it as `sprint_not_found` came, null until it
 * did. How it ended, once a source the server answered tells (`endedBy`), null until one does.
 * The answer to the member's saved deletion or close of it (`answer`), null without one, and when the
 * page stored it (`savedAt`), so the member's saved ends of a board's sprints are in the order the
 * server ended them, since the member's writes reach it one at a time, each once the answer to the
 * one before came.
 */
export type KnownSprint = {
  readonly since: number
  readonly started: number | null
  readonly ended: boolean
  readonly endedAt: number | null
  readonly sprint: Sprint | null
  readonly passed: number
  readonly said: ReadonlyMap<number, SprintAt>
  readonly plannedBeside: ReadonlyArray<number>
  readonly openPast: ReadonlyArray<number>
  readonly listedEnded: ReadonlySet<string>
  readonly gone: number | null
  readonly endedBy: SprintEndedBy | null
  readonly answer: SprintEnded | null
  readonly savedAt: number | null
}

/**
 * A sprint as a source named it at one of its versions (`KnownSprint.said`, by version): its state
 * and name, and its days when the source answered it whole, which a plan read's other sprints do
 * not (`Plan.otherSprints`). The server has one record of a sprint at each version, so every source
 * that names a version names it alike.
 */
export type SprintAt = Pick<Sprint, "version" | "state" | "name"> &
  Partial<Pick<Sprint, "startsOn" | "endsOn">>

const SAID_NONE: ReadonlyMap<number, SprintAt> = new Map()

/**
 * How a sprint ended, as a source the server answered tells, which decides where its issues went
 * (`endingSends`): deleted, which sent every issue to the backlog, as a saved deletion's answer
 * says, a refusal as gone once the page knows the board outlived it (`goneEnded`), or History that
 * leaves it out as below while it lists an open sprint of the board, since the server deletes no
 * board with an open sprint and adds none to a gone one, so History read them while the board
 * stood; left out of History (`notInHistory`), which lists every closed sprint of the board when it
 * lists fewer than `MAX_SPRINT_HISTORY`, once it does not list one that ended before it was sent,
 * since the server deletes no closed sprint but with its board, and answers History only of a board
 * there after it read the board's sprints (`listSprints`), so deleted, while the page does not know
 * the board gone (`BoardFacts.endOf`); or closed into `rollover`, null for the backlog, as a saved close's answer
 * says, which names every issue it finished, so it sent every other to the rollover.
 */
export type SprintEndedBy =
  | { readonly _tag: "deleted" }
  | { readonly _tag: "notInHistory" }
  | { readonly _tag: "closed"; readonly rollover: number | null }

const ENDED_DELETED: SprintEndedBy = { _tag: "deleted" }
const NOT_IN_HISTORY: SprintEndedBy = { _tag: "notInHistory" }

/**
 * How a sprint of a board ended, as its facts decide it (`BoardFacts.endOf`), the one rule every
 * reader of a sprint's end takes (`knownEndings`, `chainLinks`, `sprintEndNow`): closed into
 * `rollover`, null for the backlog, as a saved close's answer says; or deleted, which sent every
 * issue to the backlog, as a source says (`SprintEndedBy`), as a sprint that never started ended
 * (`neverStartedOf`), since only an active sprint closes, and a sprint becomes active only by its
 * start, or as History's leaving it out (`notInHistory`) says while the page does not know the
 * board gone. A History read the server answered by reading the board apart from its sprints, as
 * it did before it read them at one moment, may have read them after the board's deletion took a
 * closed one with it, so once the page knows the board gone, History's leaving a sprint out tells
 * nothing more than the board's deletion does, unless History itself listed an open sprint of the
 * board, so read them while the board stood, or a source sent since shows the board outlived it
 * (`goneEnded`). Null while the facts cannot tell.
 */
export type KnownEnd = Exclude<SprintEndedBy, { readonly _tag: "notInHistory" }>

/**
 * How a sprint of `board` ended that the server answered it has none of, as the page learned at
 * `gone` (`KnownSprint.gone`), once a source sent at `shows` shows the board as the server had it
 * after then (`SprintsSaid.shows`): deleted, once the page knows the board outlived that answer,
 * since the server deletes a planned or active sprint only by its own deletion, which returns
 * every issue it held to the backlog (`sprint-delete-1.sql`), and a closed one only with its
 * board, which it deletes only once the board has no planned or active sprint
 * (`board-delete-sprints.sql`, `BoardHasSprints`), and gives a deleted board's id to no other. The
 * default board is never deleted, so it outlives every answer; any other did once a source sent
 * after the answer came shows it. Null otherwise, as the page then cannot tell a deletion from a
 * close followed by the board's deletion, which sent the sprint's issues to its rollover first.
 * A refusal itself shows nothing of the board after it: a placement opens its board before it
 * reads the sprint, and a sprint write names no board.
 */
const goneEnded = (board: string, gone: number, shows: number | undefined): SprintEndedBy | null =>
  board === DEFAULT_BOARD_ID || (shows !== undefined && shows > gone) ? ENDED_DELETED : null

/**
 * What a read of a board's sprints, or an answer about one, says of them (`withSprintsSaid`): the
 * ids of the sprints it names open, those of them it names active (`started`) and planned
 * (`planned`), each as the server had them at one time, those it says closed (`closed`), which
 * started before, those it says ended without saying how, as deleted or gone
 * (`ended`), and those it answers whole (`whole`); and when it was sent, of a read of every open
 * sprint of the board, its plan's or its History's (`listedAll`), and of a read or write that names
 * the board's active sprint (`namedActive`): its board's, its plan's, or its History's read, which
 * also say when it has none, and a plan read's other sprints (`Plan.otherSprints`), a sprint
 * write's answer, or a new issue's that names one active, or says the board has none once the
 * write of its plan was saved (`CreateCardResult.orderSaved`), as that write's batch read the
 * board's active sprint. The other sprints name only the sprints the plan's issues are in, so of
 * their boards never every open sprint, nor that one has none active. A refusal of a change or
 * deletion of a sprint as changed (409 `plan_changed`) names the version the write named, which the
 * server had passed (`passed`). A board or plan read also names the issues it lists, by identity
 * (`listing`, `identityOf`), each with its plan as the server had it after the read's sprints: a
 * board read reads them in one batch, and a plan read its plans after its sprints. A source that
 * answers a sprint's version, state, and name without its days says them (`versions`), as a plan
 * read's other sprints do. A saved deletion or close says how its sprint ended (`endedBy`) with its
 * answer (`answers`), and a History read that lists fewer closed sprints
 * than `MAX_SPRINT_HISTORY` lists them all (`closedWhole`). A refusal of a write of a sprint or a
 * placement into it as `sprint_not_found` says the server had no such sprint (`gone`). A source
 * that shows the board as the server had it after it was sent says when it was sent (`shows`):
 * every read of the board, every write the server saved on it, and every source that names a
 * sprint of it open, which a board keeps while it has one, since the server deletes no board with
 * an open sprint (`BoardHasSprints`); so a source that names one open always says when, and each
 * it names open was open after then (`KnownSprint.openPast`). A 404 `board_not_found` to a read or
 * write of the board, and the server's answer to the member's deletion of it, say it is gone
 * (`boardGone`, `KnownBoard.gone`).
 */
export type SprintsSaid = {
  readonly started: ReadonlyArray<number>
  readonly planned?: ReadonlyArray<number> | undefined
  readonly closed?: ReadonlyArray<number> | undefined
  readonly ended: ReadonlyArray<number>
  readonly whole?: ReadonlyArray<Sprint> | undefined
  readonly versions?: ReadonlyArray<Pick<Sprint, "id" | "version" | "state" | "name">> | undefined
  readonly passed?: ReadonlyArray<Pick<Sprint, "id" | "version">> | undefined
  readonly listedAll?: number | undefined
  readonly namedActive?: number | undefined
  readonly listing?: ReadonlyArray<string> | undefined
  readonly endedBy?: ReadonlyArray<{ readonly id: number; readonly by: SprintEndedBy }> | undefined
  readonly answers?:
    | ReadonlyArray<{ readonly id: number; readonly answer: SprintEnded }>
    | undefined
  readonly closedWhole?: boolean | undefined
  readonly gone?: ReadonlyArray<number> | undefined
  readonly boardGone?: boolean | undefined
} & (
  | { readonly open: readonly []; readonly shows?: number | undefined }
  | { readonly open: ReadonlyArray<number>; readonly shows: number }
)

/**
 * Whether a record of a sprint (`sprint`, as `KnownSprint.sprint`) is older than the server's by
 * what the session knows of the sprint: its start while the record has it planned, its end while
 * the record has it open, or a refusal of a write at the record's version or a later one as changed
 * (`passed`). A sprint only moves forward, planned, active, then ended, and each step moved it to a
 * later version, whatever version the record has, so the server refuses every write of it at that
 * version. A record at a later version than the refusal named is not behind by it.
 */
export const recordBehind = ({
  started,
  ended,
  sprint,
  passed,
}: Pick<KnownSprint, "started" | "ended" | "sprint" | "passed">) =>
  sprint != null &&
  sprint.state !== "closed" &&
  (ended || (started !== null && sprint.state === "planned") || sprint.version <= passed)

/**
 * `known`, what the session knows of a board's sprints (`KnownSprint`), with what `seen` says of
 * them as the page learns it at `at`; `known` itself when it says nothing new. A sprint only moves
 * forward, planned, active, then ended, and only an active one closes, so a source that says it
 * closed says it started; and its board has at most one active, so two facts order the sources
 * that state them,
 * whenever each was sent or came, and a source that says otherwise of a sprint than one the server
 * answered before was answered after the sprint ended:
 * - A read or write sent after the page learned a fact of a sprint was answered after the server
 *   stored it: a read of every open sprint of the board that does not list a sprint the page knew
 *   of before it was sent, and one that names its active sprint, another or none, once the page
 *   knew before it was sent that the sprint started. One sent before tells nothing of it, however
 *   late it comes.
 * - A source that names a sprint planned was answered before it started, so every sprint it names
 *   active beside it, of one read of the board (`plannedBeside`), had ended once the page knows by
 *   any source that the planned one started, since the board had none active then.
 * - A source that names a sprint open, sent when `shows` says, had it open after every sprint of
 *   the board that ended before then (`openPast`): each the page knew ended before the source was
 *   sent, and each the source itself shows ended, as History's closed ones, and those it leaves out
 *   or names another active beside by the two rules above. The `plannedBeside` rule ends a sprint
 *   by a source answered before the end, so not those.
 * - A read that shows a sprint ended by those two rules, sent before the page knew it ended, read
 *   the issues it lists after the end (`listedEnded`), as one sent since does.
 * - How a sprint ended is the first a source tells (`endedBy`), but any other says more than
 *   History's leaving it out: a saved deletion's or close's answer; a History read that lists every
 *   closed sprint of the board (`closedWhole`) and shows one ended by the first rule that it does
 *   not list closed (`notInHistory`), which also says the server had no such sprint (`gone`), and
 *   deleted when it lists an open sprint of the board, as it read them while the board stood; or,
 *   of a sprint the server had none of, the board `board` it is of, once the page knows that board
 *   outlived that answer (`goneEnded`): the default board, or one a source sent since shows
 *   (`shows`), which then was deleted.
 * - Every sprint of a board the page knows is gone ended (`KnownBoard.gone`), also one a source
 *   names only since, as a read sent before the board's deletion and answered after.
 */
export const withSprintsSaid = (
  knownBoard: KnownBoard,
  board: string,
  at: number,
  seen: SprintsSaid,
): KnownBoard => {
  const {
    started,
    planned = [],
    closed = [],
    ended,
    whole = [],
    versions = [],
    passed = [],
    listedAll,
    namedActive,
    listing = [],
    endedBy = [],
    answers = [],
    closedWhole = false,
    gone = [],
    shows,
    boardGone = false,
  } = seen
  // None unless the source says when it was sent (`shows`).
  const open: ReadonlyArray<number> = seen.open
  const known = knownBoard.sprints
  const next = new Map(known)
  const boardGoneAt = knownBoard.gone ?? (boardGone ? at : null)
  let changed = boardGoneAt !== knownBoard.gone
  const learn = (
    id: number,
    fact: {
      readonly started?: boolean
      readonly ended?: boolean
      readonly sprint?: Sprint
      readonly passed?: number
      readonly said?: SprintAt
      readonly plannedBeside?: ReadonlyArray<number>
      readonly openPast?: ReadonlyArray<number>
      readonly listedEnded?: ReadonlyArray<string>
      readonly gone?: number
      readonly endedBy?: SprintEndedBy
      readonly answer?: SprintEnded
    },
  ) => {
    const was = next.get(id)
    const startedAt = was?.started ?? null
    const kept = was?.sprint ?? null
    const beside = was?.plannedBeside ?? []
    const added = (fact.plannedBeside ?? []).filter((each) => !beside.includes(each))
    const past = was?.openPast ?? []
    const outlives = (fact.openPast ?? []).filter((each) => !past.includes(each))
    const listedAfter = was?.listedEnded ?? NO_ISSUES
    const listedNow = (fact.listedEnded ?? []).filter((each) => !listedAfter.has(each))
    const endedAt = was?.endedAt ?? null
    const goneAt = was?.gone ?? null
    const saidBefore = was?.said ?? SAID_NONE
    const saidThen = fact.said && saidBefore.get(fact.said.version)
    // A source that names a version whole says more of it than one that names its days not.
    const said =
      fact.said === undefined ||
      (saidThen !== undefined &&
        (saidThen.startsOn !== undefined || fact.said.startsOn === undefined))
        ? saidBefore
        : new Map(saidBefore).set(fact.said.version, fact.said)
    const now = {
      since: Math.min(was?.since ?? at, at),
      started: fact.started === true ? Math.min(startedAt ?? at, at) : startedAt,
      ended: was?.ended === true || fact.ended === true,
      endedAt: fact.ended === true ? Math.min(endedAt ?? at, at) : endedAt,
      sprint:
        fact.sprint !== undefined && (kept === null || fact.sprint.version > kept.version)
          ? fact.sprint
          : kept,
      passed: Math.max(was?.passed ?? 0, fact.passed ?? 0),
      said,
      plannedBeside: added.length === 0 ? beside : [...beside, ...added],
      openPast: outlives.length === 0 ? past : [...past, ...outlives],
      listedEnded: listedNow.length === 0 ? listedAfter : new Set([...listedAfter, ...listedNow]),
      gone: fact.gone === undefined ? goneAt : Math.min(goneAt ?? fact.gone, fact.gone),
      // Any other source that tells how it ended says more than History's leaving it out.
      endedBy:
        was?.endedBy?._tag === "notInHistory"
          ? (fact.endedBy ?? was.endedBy)
          : (was?.endedBy ?? fact.endedBy ?? null),
      answer: was?.answer ?? fact.answer ?? null,
      savedAt: was?.savedAt ?? (fact.answer === undefined ? null : at),
    }
    if (
      was !== undefined &&
      now.since === was.since &&
      now.started === was.started &&
      now.ended === was.ended &&
      now.endedAt === was.endedAt &&
      now.sprint === was.sprint &&
      now.passed === was.passed &&
      now.said === was.said &&
      now.plannedBeside === was.plannedBeside &&
      now.openPast === was.openPast &&
      now.listedEnded === was.listedEnded &&
      now.gone === was.gone &&
      now.endedBy === was.endedBy &&
      now.answer === was.answer &&
      now.savedAt === was.savedAt
    ) {
      return
    }
    next.set(id, now)
    changed = true
  }
  for (const sprint of whole) learn(sprint.id, { sprint })
  // A version a source answers, of a whole record or not, is past every older one.
  for (const each of [...whole, ...versions]) {
    learn(each.id, { passed: each.version - 1, said: each })
  }
  for (const { id, version } of passed) learn(id, { passed: version })
  for (const id of open) learn(id, {})
  for (const id of started) learn(id, { started: true, plannedBeside: planned })
  for (const id of closed) learn(id, { started: true, ended: true })
  for (const id of ended) learn(id, { ended: true })
  for (const id of gone) learn(id, { ended: true, gone: at })
  for (const { id, by } of endedBy) learn(id, { ended: true, endedBy: by })
  for (const { id, answer } of answers) learn(id, { answer })
  const shownEnded = new Set(closed)
  for (const [id, sprint] of next) {
    const unlisted = listedAll !== undefined && sprint.since < listedAll && !open.includes(id)
    const replaced =
      namedActive !== undefined &&
      sprint.started !== null &&
      sprint.started < namedActive &&
      !started.includes(id)
    const outlived = sprint.plannedBeside.some((each) => (next.get(each)?.started ?? null) !== null)
    if (unlisted || replaced) shownEnded.add(id)
    if (unlisted || replaced || outlived) {
      // History that lists every closed sprint and leaves this one out says the server had no
      // such sprint, as a refusal as gone does (`goneEnded`); one that lists an open sprint of the
      // board read them while the board stood, so this one's own deletion ended it.
      learn(
        id,
        unlisted && closedWhole && !closed.includes(id)
          ? { ended: true, gone: at, endedBy: open.length > 0 ? ENDED_DELETED : NOT_IN_HISTORY }
          : { ended: true },
      )
    }
  }
  // A source that names a sprint open says when it was sent, after which it had it open.
  if (shows !== undefined) {
    for (const id of open) {
      const openPast = [...next.keys()].filter(
        (other) =>
          other !== id &&
          (shownEnded.has(other) ||
            (known.get(other)?.endedAt ?? Number.POSITIVE_INFINITY) < shows),
      )
      if (openPast.length > 0) learn(id, { openPast })
    }
  }
  const sentAt = Math.max(
    listedAll ?? Number.NEGATIVE_INFINITY,
    namedActive ?? Number.NEGATIVE_INFINITY,
  )
  for (const id of listing.length === 0 ? [] : shownEnded) {
    const endedAt = next.get(id)?.endedAt ?? Number.NEGATIVE_INFINITY
    if (endedAt > sentAt) learn(id, { listedEnded: listing })
  }
  for (const [id, sprint] of next) {
    if (sprint.gone === null || (sprint.endedBy ?? NOT_IN_HISTORY)._tag !== "notInHistory") continue
    const by = goneEnded(board, sprint.gone, shows)
    if (by !== null) learn(id, { endedBy: by })
  }
  if (boardGoneAt !== null) for (const id of next.keys()) learn(id, { ended: true })
  return changed ? { sprints: next, gone: boardGoneAt } : knownBoard
}

const NO_ISSUES: ReadonlySet<string> = new Set()

/**
 * The organization's cached boards and plans as they show, by board id, which writes on their way
 * put each issue where they show it, by the key it shows under, its rank by the issue's identity
 * (`Projecting.rankedBy`), which of them move no issue, and which repository has each name
 * (`OrgReads.owners`).
 */
export type OrgViews = {
  readonly boards: ReadonlyMap<string, ShownBoard>
  readonly plans: ReadonlyMap<string, ShownPlan>
  readonly placedBy: ReadonlyMap<string, PlacedBy>
  /**
   * The writes on their way that move no issue: each that will not be sent (`refusal`), since a
   * write it rests on already ended without being saved, or that the server refuses as its board is
   * gone (`refusedAsGone`), so a move made now does not start where one of them puts its card
   * (`MoveWrite.ahead`), and each estimate and epic choice that
   * moves none as the writes before it leave its issue (`projectField`): one of an issue with a
   * plan, which keeps its place, whether a read lists it so, the server answered it so this session
   * (`OrgReads.known`), or a write before it that will be sent gives it one, by its identity,
   * whether or not any board or plan shows it (`Projecting.rankedBy`), and one that clears a field,
   * which gives no issue a plan. Any other estimate or epic choice may give its issue its first
   * plan.
   */
  readonly movesNone: ReadonlySet<OrgWrite>
  /**
   * The lists each write on its way that shows may have had its issue in just before or just after
   * it when a later write comes, by `listOn`: its column and each sprint or backlog it may be in on
   * every board whose settings may read its repository, whether or not a read of the board lists
   * it, the backlog only while it is open, and Done and a sprint while it is open or closed within
   * any window the server may then have, each with what the member's changes of boards on their way
   * must do, each once made before that later write, for it to be there, by the places it may be in
   * then (`Places`, `listedOn`, `ListedIn`), never as the projection shows them so far. A write that the views show
   * nowhere, or whose issue they show nowhere, has none, as its issue may be in any list.
   */
  readonly listedIn: ReadonlyMap<OrgWrite, ListedIn>
  readonly owners: NameOwners
  /**
   * Each sprint whose record the views show is behind the server's (`BoardFacts.behind`), as one
   * the session knows started while the plan's read lists it planned: it shows as the session knows
   * it, at a version the server has passed, so the Plan page offers no write of it (`sprintWait`)
   * until a read answers it as the server has it.
   */
  readonly behind: ReadonlySet<number>
}

/** The issue `key` as the boards and plans show it, which agree on it; undefined when none does. */
export const shownIssue = (views: OrgViews, key: string): ShownCard | undefined => {
  for (const plan of views.plans.values()) {
    const item = plan.items.find((each) => each.key === key)
    if (item !== undefined) return item
  }
  for (const board of views.boards.values()) {
    const card = board.cards.find((each) => each.key === key)
    if (card !== undefined) return card
  }
  return undefined
}

/** An issue of an organization by its identity (`sameIssue`), as a map's key. */
export const identityOf = ({ repoId, number }: IssueIdentity) => `${repoId}#${number}`

/** The repository id of the issue `identityOf` names `identity`. */
const repoIdOf = (identity: string) => Number(identity.slice(0, identity.indexOf("#")))

/** The issue `identityOf` names `identity`. */
const issueOf = (identity: string): IssueIdentity => ({
  repoId: repoIdOf(identity),
  number: Number(identity.slice(identity.indexOf("#") + 1)),
})

/**
 * A repository's name in the organization as a read or an answer said it, as its cards' `repo` has
 * it: `repo` null for none, as a write's answer that named the repository under another
 * organization's name, as after a transfer, said (`learnHeard`).
 */
export type RepoName = { readonly repo: string | null; readonly repoId: number }

/**
 * The server's word that the repository `repoId` had the name `name` in the organization,
 * lowercased, or none (`name` null) as it was another organization's (`RepoName`), and when it said
 * so (`at`), on the clock that dates reads (`ReadTimes`): when the read that said it was sent, or
 * when the answer to the write that said it came (`NameOwners`).
 */
export type RepoClaim = {
  readonly name: string | null
  readonly repoId: number
  readonly at: number
}

/** The server's word that the repository `repoId` had the name `name` (`RepoClaim`). */
export type NameClaim = RepoClaim & { readonly name: string }

/**
 * The server's word, said `at`, that one answer or read named the name `name` of the organization,
 * lowercased, under the repositories `repoIds`, and under two of them or more, or one of them under
 * another name too, or none: it read the name, or a repository's names, before and after a change,
 * and does not tell which of them has the name now, only that each of `repoIds` had it at some
 * moment of the answer (`saidAtOnce`).
 */
export type NameContest = {
  readonly name: string
  readonly repoIds: ReadonlyArray<number>
  readonly at: number
}

/**
 * Which repository has each name of the organization, lowercased, and which name each repository
 * has, or that it has none: the newest claim of each name (`byName`) and of each repository
 * (`byRepo`) (`withNameClaims`). A repository has a name only while both say so (`hasName`): a
 * claim of a newer name of the repository, or that it has none, takes the older one from it,
 * whatever repository the server said nothing of since has the older one now. A claim that a
 * repository has no name gives no name to any repository. A name the newest word of it names
 * ambiguously (`NameContest`) is contested (`contested`) until a newer claim of it: only the
 * repositories that word named under it may have it for a Forgejo link (`ownerIds`), while the
 * views keep showing issues by the claims (`hasName`).
 */
export type NameOwners = {
  readonly byName: ReadonlyMap<string, NameClaim>
  readonly byRepo: ReadonlyMap<number, RepoClaim>
  readonly contested: ReadonlyMap<string, NameContest>
}

/** No claim of any name. */
export const NO_NAME_CLAIMS: NameOwners = {
  byName: new Map(),
  byRepo: new Map(),
  contested: new Map(),
}

/**
 * The ids of the repositories that may have the name `repo`, an `owner/name` of the organization
 * `org` in any case, by the newest word of the name: the one its newest claim gives it to
 * (`NameOwners.byName`), or every one a newer answer that named it ambiguously named under it
 * (`NameOwners.contested`); none for a name the server said nothing of this session. A Forgejo
 * address of a repository by a name any other of them may have would open that one's page
 * (`claimedTaken`), as on a board held still that shows a card a newer read or answer displaced.
 */
export const ownerIds = (org: string, owners: NameOwners, repo: string): ReadonlyArray<number> => {
  const owner = `${orgKey(org)}/`
  const name = repo.toLowerCase()
  if (!name.startsWith(owner)) return []
  const bare = name.slice(owner.length)
  const contest = owners.contested.get(bare)
  if (contest !== undefined) return contest.repoIds
  const claim = owners.byName.get(bare)
  return claim === undefined ? [] : [claim.repoId]
}

/**
 * Whether the repository `repoId` has the name `repo` by the newest claims (`NameOwners`): no
 * claim since the one that gave it the name gave the name to another repository, nor the
 * repository another name or none. A name or repository the server said nothing of this session agrees;
 * a new issue on its way, of no repository id yet, has a name no repository has.
 */
export const hasName = (owners: NameOwners, repo: string, repoId: number | null) => {
  const name = repo.toLowerCase()
  const owner = owners.byName.get(name)
  const named = repoId === null ? undefined : owners.byRepo.get(repoId)
  return (
    (owner === undefined || owner.repoId === repoId) && (named === undefined || named.name === name)
  )
}

/**
 * Whether the repository `repoId` has the name `fullName`, an `owner/name` of the organization, by
 * the newest word the page has: the claims (`hasName`) and no refusal the session keeps
 * (`nameRefused`), which only an answer to a request sent after it came takes away (`learnHeld`).
 */
export const holdsName = (
  owners: NameOwners,
  replaced: ReadonlyMap<string, number>,
  fullName: string,
  repoId: number,
) =>
  hasName(owners, fullName.slice(fullName.indexOf("/") + 1), repoId) &&
  !nameRefused(replaced, fullName, repoId)

/** The `owner/name` of the repository an issue's key `owner/name#number` names. */
const fullNameOf = (key: string) => key.slice(0, key.lastIndexOf("#"))

/** Whether `claim` replaces `known`, the claim kept of its name or of its repository. */
const replaces = (known: RepoClaim | undefined, claim: RepoClaim) =>
  known === undefined ||
  known.at < claim.at ||
  (known.at === claim.at && (known.repoId !== claim.repoId || known.name !== claim.name))

/**
 * What `named`, the repositories' names and ids one answer or read said at once, says of each name
 * and repository: the claims it makes (`claims`), each of a name it names one repository under
 * and of a repository it names under that name alone, and the names it contests as of `at`
 * (`contests`, `NameContest`), each name it names otherwise, under two repositories or more or of a
 * repository it names under another name too, or none (`RepoName`), with the repositories it names
 * under it. The server read those at different times, as a rename between its reads of two
 * repositories or of one gave a name to another repository, so the answer does not tell which of
 * them is the newer; each repository it names under a name had the name at some moment of it,
 * which every older claim of the name by another repository no longer outweighs.
 */
export const saidAtOnce = (named: Iterable<RepoName>, at: number) => {
  const said = [...named]
  const ids = new Map<string, Set<number>>()
  const names = new Map<number, Set<string | null>>()
  for (const { repo, repoId } of said) {
    const name = repo?.toLowerCase() ?? null
    if (name !== null) ids.set(name, (ids.get(name) ?? new Set()).add(repoId))
    names.set(repoId, (names.get(repoId) ?? new Set()).add(name))
  }
  const plain = ({ repo, repoId }: RepoName) =>
    (repo === null || ids.get(repo.toLowerCase())?.size === 1) && names.get(repoId)?.size === 1
  const contested = new Set(
    said.flatMap((each) => (each.repo === null || plain(each) ? [] : [each.repo.toLowerCase()])),
  )
  return {
    claims: said.filter(plain),
    contests: [...contested].map(
      (name): NameContest => ({
        name,
        repoIds: [...(ids.get(name) ?? [])].sort((a, b) => a - b),
        at,
      }),
    ),
  }
}

/** Whether `contest` replaces `known`, the contest kept of its name. */
const contests = (known: NameContest | undefined, contest: NameContest) =>
  known === undefined ||
  known.at < contest.at ||
  (known.at === contest.at && known.repoIds.join() !== contest.repoIds.join())

/**
 * `owners` with each of `named`, a repository's name and id the server answered, said `at`, in
 * place of the claim of its name and of the claim of its repository that is older (`RepoClaim`);
 * of a repository it names in no name of the organization (`RepoName`), only of the repository's;
 * `owners` itself when none is. A claim keeps its name and repository until a newer one, whatever
 * reads the cache holds since: a read sent later says what the server had later, though a read
 * sent before another's answer came may still reach the server after it, so this is the page's best
 * guess, as it is of Forgejo's facts (`goneIssues`). Of `named`, it takes only what it says
 * unambiguously (`saidAtOnce`): two repositories under one name, or one repository under two
 * names, claim nothing, and the claims kept stand until another answer or read says which. Each
 * name it names so is contested as of `at` (`NameContest`), unless a claim or contest of the name
 * is newer, until a claim of it newer than that (`NameOwners.contested`), which the views do not
 * read: only Forgejo links do (`ownerIds`).
 */
export const withNameClaims = (
  owners: NameOwners,
  named: Iterable<RepoName>,
  at: number,
): NameOwners => {
  const said = saidAtOnce(named, at)
  let byName: Map<string, NameClaim> | undefined
  let byRepo: Map<number, RepoClaim> | undefined
  let contested: Map<string, NameContest> | undefined
  for (const { repo, repoId } of said.claims) {
    const name = repo?.toLowerCase() ?? null
    const claim = { name, repoId, at }
    if (name !== null && replaces((byName ?? owners.byName).get(name), claim)) {
      byName ??= new Map(owners.byName)
      byName.set(name, { name, repoId, at })
      const contest = (contested ?? owners.contested).get(name)
      if (contest !== undefined && contest.at < at) {
        contested ??= new Map(owners.contested)
        contested.delete(name)
      }
    }
    if (replaces((byRepo ?? owners.byRepo).get(repoId), claim)) {
      byRepo ??= new Map(owners.byRepo)
      byRepo.set(repoId, claim)
    }
  }
  for (const contest of said.contests) {
    const claim = (byName ?? owners.byName).get(contest.name)
    if (claim !== undefined && claim.at > at) continue
    if (!contests((contested ?? owners.contested).get(contest.name), contest)) continue
    contested ??= new Map(owners.contested)
    contested.set(contest.name, contest)
  }
  return byName === undefined && byRepo === undefined && contested === undefined
    ? owners
    : {
        byName: byName ?? owners.byName,
        byRepo: byRepo ?? owners.byRepo,
        contested: contested ?? owners.contested,
      }
}

/**
 * Every listing of an issue that the cached reads have, and that a read the cache replaced since
 * had as the session keeps it (`OrgReads.seen`), resolved once: each issue as the newest
 * read that lists it has it, and when, by its identity and by its key (`newestListings`), and which
 * read it is; a tie keeps the read met first. A read sent later may still reach the server first,
 * so that order decides only Forgejo's facts of the issue, the name it is under among them, and
 * which reads leave it out (`goneIssues`). An issue shows under one key at most (`shown`), and only
 * while its repository has the name the key names (`OrgReads.owners`) and the session keeps no
 * refusal that says another repository has it (`nameRefused`), never the name a read from
 * before a rename or transfer of its repository lists it under (`renamedIn`). Its plan is its
 * newest by its identity (`newestPlans`, of `known`), whatever order the reads reached the server
 * in, once each sprint end the boards' facts tell sent it on (`afterEndings`, of `endings`), which
 * every reader of a plan takes (`plans`), and where those ends send an issue on from a list it was
 * in (`pastEnds`), which a placement made now keeps for a write's answer (`PlaceWrite.pastEnds`).
 * Plans are compared by the issue's identity, never by its key, which names another issue once a
 * repository takes the name of one renamed away.
 */
export const resolveListings = (
  reads: OrgReads,
  known = newestPlans(reads),
  endings = knownEndings(everyBoardFacts(reads)),
) => {
  const listings: Array<NewestCard> = []
  const take = (cards: ReadonlyArray<BoardCard>, from: ReadRef, read: Read<unknown>) => {
    const { readAt, landedAt = readAt } = read
    for (const card of cards) listings.push({ data: card, readAt, landedAt, from })
  }
  for (const [board, read] of reads.boards) take(read.data.cards, { kind: "board", board }, read)
  for (const [board, read] of reads.plans) take(read.data.items, { kind: "plan", board }, read)
  // A read the cache replaced since, as once its repository's listing failed, still lists the
  // issue as it did, and an answer to a write as it came (`OrgReads.seen`); a cached read of the
  // same time is met first.
  for (const sightings of reads.seen.values()) {
    for (const { data, readAt, landedAt = readAt, from } of sightings) {
      listings.push(
        from === undefined ? { data, readAt, landedAt } : { data, readAt, landedAt, from },
      )
    }
  }
  // A read's omission is judged by the newest plan the server answered (`deadIn`); the sprint ends
  // the page knows then send each plan on from the listings that are left (`afterEndings`).
  const {
    byIssue: sighted,
    byKey,
    shown,
  } = newestListings(listings, reads.owners, reads.replaced, deadIn(reads, known))
  const plans = afterEndings(known, endings, sighted)
  // Each issue's newest listing with its newest plan; a listing that shows is its issue's newest.
  const byIssue = new Map(sighted)
  for (const [id, seen] of sighted) {
    const plan = plans.get(id) ?? null
    if (plan !== seen.data.plan) byIssue.set(id, { ...seen, data: { ...seen.data, plan } })
  }
  for (const [key, seen] of shown) shown.set(key, byIssue.get(identityOf(seen.data)) ?? seen)
  const pastEnds = (issue: EndingIssue, list: InList) =>
    pastEndings(endings, identityOf(issue), issue, [list]).lists
  return { byIssue, sighted, byKey, shown, plans, pastEnds }
}

/** Each issue as `resolveListings` shows it, by the one key it shows under. */
export const newestCards = (reads: OrgReads) => resolveListings(reads).shown

/**
 * `plans`, each issue's newest plan by its identity (`newestPlans`), as the server has it once each
 * sprint the boards' facts show ended, and tell where to, sent its issues on (`endings`,
 * `knownEndings`): a plan in such a sprint, whose ending sends the issue to one list
 * (`endingSends`) by its card as its newest listing has it (`cards`), is in that list, at its rank,
 * with its points and epic, as the server's statements left it, and on again should that list's
 * sprint have ended so too, as a rollover deleted since: at each count of list changes the endings
 * may have taken, from one more for each, but none no chain gives (`Ending.changes`,
 * `CountedPlan.listChangesUpTo`, `CountedPlan.listChangesSkipped`), and
 * one revision more for each, the fewest it may be at, which is later than every plan the page
 * knows of the issue, since each is this one or older. Every reader of an issue's plan takes it
 * from here, never from a read, so none sees the issue in a sprint whose end the page knows, and
 * every reader of its count of list changes takes each it may have (`planStays`). A plan the
 * newest read or answer has elsewhere, at a later revision, is past the ending already, so no
 * ending applies twice or past it. An ending whose kind or rollover the page cannot tell leaves the
 * plan as the reads have it, even with one list it may have sent the issue to, since the open
 * sprints the facts know may leave out one added since, which it may have rolled the issue over to:
 * the readers that move an issue out of an ended sprint take every list it may be in
 * (`Projecting.ended`). An issue no read lists has no card, and counts as open, since an ending the
 * page can tell sends a closed issue nowhere it does not send an open one: a saved close's answer
 * named each issue it finished (`READS_NONE`).
 */
const afterEndings = (
  plans: ReadonlyMap<string, CardPlan | null>,
  endings: ReadonlyMap<number, Ending>,
  cards: ReadonlyMap<string, SeenCard>,
): ReadonlyMap<string, (CardPlan & CountedPlan) | null> => {
  let moved: Map<string, (CardPlan & CountedPlan) | null> | undefined
  for (const [id, plan] of plans) {
    if (plan === null) continue
    const past = pastEndedPlan(endings, id, cards.get(id)?.data ?? OPEN_ISSUE, plan)
    if (past === plan) continue
    moved ??= new Map(plans)
    moved.set(id, past)
  }
  return moved ?? plans
}

/**
 * `plan`, of the issue `id`, null for a new issue on its way, as the server has it once each sprint
 * end of `endings` sent it on from its list (`pastEndings`), by its card (`card`), at each count
 * of list changes they may have taken (`CountedPlan.listChangesUpTo`,
 * `CountedPlan.listChangesSkipped`) and one revision more for each; `plan` itself when none did.
 * The one rule by which a plan goes past the sprint ends the page knows: a read's (`afterEndings`)
 * and one a deletion or close of the member's on its way gives (`projectSprint`, `project`'s
 * `planOf`).
 */
const pastEndedPlan = (
  endings: ReadonlyMap<number, Ending>,
  id: string | null,
  card: Pick<ShownCard, "state" | "repo">,
  plan: CardPlan & CountedPlan,
): CardPlan & CountedPlan => {
  const { lists, ends } = pastEndings(endings, id, card, planStays(plan))
  const [first, last] = [lists[0], lists.at(-1)]
  if (ends === 0 || first === undefined || last === undefined) return plan
  const { listChangesUpTo: _, listChangesSkipped: __, ...known } = plan
  const skipped = Array.from(
    { length: last.listChanges - first.listChanges },
    (_, more) => first.listChanges + more,
  ).filter((count) => !lists.some((list) => list.listChanges === count))
  return {
    ...known,
    sprint: first.sprint,
    listChanges: first.listChanges,
    ...(last.listChanges > first.listChanges ? { listChangesUpTo: last.listChanges } : {}),
    ...(skipped.length > 0 ? { listChangesSkipped: skipped } : {}),
    revision: plan.revision + ends,
  }
}

/** An issue as an ending finds it: by its identity, and its card's state and repository. */
type EndingIssue = IssueIdentity & Pick<ShownCard, "state" | "repo">

/**
 * The lists the ends of sprints `endings` send an issue on to from `stays`, the lists of one sprint
 * or the backlog it was in at each count of list changes it may have there (`planStays`), by its
 * identity (`id`) and its card (`card`), how many ends sent it on (`ends`), and the lists it was in
 * from `stays` on, one for each end, `stays` first and those it sends it to last (`chain`), which
 * the views land a placement by (`foundIn`): the one rule by which a plan (`afterEndings`), a
 * write's answer (`pastEnds`), and a placement of the member's (`foundIn`) go past them: while its sprint
 * ended and its ending sends the issue to one list (`endingSends`), there, at each count of list
 * changes the ending may have taken (`endedIn`); `stays` itself when its sprint did not end, or
 * ended so that the page cannot tell one list it sent the issue to.
 */
const pastEndings = (
  endings: ReadonlyMap<number, Ending>,
  id: string | null,
  card: Pick<ShownCard, "state" | "repo">,
  stays: ReadonlyArray<InList>,
) => {
  let lists = stays
  let ends = 0
  const chain = [stays]
  // Each end goes to another sprint, which ended later, so the ends stop; at most one per end.
  for (let sprint = lists[0]?.sprint ?? null; sprint !== null && ends < endings.size; ends += 1) {
    const ending = endings.get(sprint)
    if (ending === undefined || ending.to._tag === "Unknown") break
    const [only, ...more] = endingSends(ending, card)
    if (only === undefined || more.length > 0 || !only.needs.some((term) => term.length === 0)) {
      break
    }
    const counts = lists.flatMap((stay) =>
      endedIn(ending, id, stay, only.to).map((each) => each.listChanges),
    )
    lists = [...new Set(counts)]
      .sort((one, other) => one - other)
      .map((listChanges) => ({ sprint: only.to, listChanges }))
    chain.push(lists)
    sprint = only.to
  }
  return { lists, ends, chain }
}

/**
 * Each issue's plan of the highest revision that any read that lists it has (`laterPlan`), or a
 * cached plan keeps of it as taken off (`CachedPlan.takenOff`), or the server answered this session
 * (`OrgReads.known`) when that is later still, by its identity (`identityOf`), whatever order the
 * reads reached the server in, also of an issue no read lists under a key any more
 * (`newestListings`).
 */
export const newestPlans = (reads: OrgReads): ReadonlyMap<string, CardPlan | null> => {
  const plans = new Map<string, CardPlan | null>()
  const take = (cards: ReadonlyArray<BoardCard>) => {
    for (const card of cards) {
      const planned = plans.get(identityOf(card))
      if (planned === undefined || laterPlan(card.plan, planned)) {
        plans.set(identityOf(card), card.plan)
      }
    }
  }
  for (const { data } of reads.boards.values()) take(data.cards)
  for (const { data } of reads.plans.values()) {
    take(data.items)
    take(data.takenOff ?? [])
  }
  for (const [id, known] of reads.known) {
    if (laterPlan(known, plans.get(id) ?? null)) plans.set(id, known)
  }
  return plans
}

/**
 * `listings` resolved: each issue's newest listing by its identity, whatever key it has, one that
 * says no more of where it is (`leftOut`) only when every listing of it is so (`byIssue`); each
 * key's newest listing, whichever issue it lists (`byKey`); and, by key, each
 * issue's newest listing under a name its repository has (`hasName`), which are the issues the
 * views show (`shown`). An issue whose newest listing is under a name another repository has, or
 * under a name its repository had before a newer one, shows under no key: the server said since
 * that the name is the other repository's, whatever issues it listed of it, since a repository took
 * the name of another renamed away, or that its repository has another name, also once no read
 * the cache holds lists it under that one, and no read lists the issue under the name its
 * repository has now. A tie keeps the listing met first.
 */
export const newestListings = <
  L extends {
    readonly data: IssueIdentity & { readonly key: string; readonly repo: string }
    readonly readAt: number
  },
>(
  listings: ReadonlyArray<L>,
  owners: NameOwners,
  replaced: ReadonlyMap<string, number>,
  leftOut: (listing: L) => boolean = () => false,
) => {
  const byIssue = new Map<string, L>()
  const byKey = new Map<string, L>()
  for (const listing of listings) {
    const id = identityOf(listing.data)
    const issue = byIssue.get(id)
    const later =
      issue === undefined ||
      (leftOut(issue) === leftOut(listing) ? listing.readAt > issue.readAt : leftOut(issue))
    if (later) byIssue.set(id, listing)
    const atKey = byKey.get(listing.data.key)
    if (atKey === undefined || listing.readAt > atKey.readAt) byKey.set(listing.data.key, listing)
  }
  const shown = new Map<string, L>()
  for (const listing of byIssue.values()) {
    const { repo, repoId, key } = listing.data
    const refused = repoId !== null && nameRefused(replaced, fullNameOf(key), repoId)
    if (hasName(owners, repo, repoId) && !refused) shown.set(key, listing)
  }
  return { byIssue, byKey, shown }
}

/** The listings of `reads` resolved (`resolveListings`). */
type Listings = ReturnType<typeof resolveListings>

/**
 * Whether each repository is archived, by its id, as the newest read that lists any issue of it
 * has it (`readOnlyReason`): a read gives every issue it lists of a repository that repository's
 * state, so a newer read of another issue of it says more than an older one of the issue itself.
 * A read or answer this session still says it once no read lists that issue (`OrgReads.archived`).
 */
const archivedRepos = (listings: Iterable<SeenCard>, seen: ReadonlyMap<number, ArchivedAsSeen>) => {
  const newest = new Map(seen)
  for (const { data, readAt } of listings) {
    const known = newest.get(data.repoId)
    if (known === undefined || readAt > known.readAt) {
      newest.set(data.repoId, { archived: data.readOnlyReason !== null, readAt })
    }
  }
  return newest
}

/**
 * `card` with its repository archived or open as the newest read or answer of any of its issues
 * has it (`archivedRepos`), which the server goes by.
 */
const withRepoState = (
  card: BoardCard,
  archived: ReadonlyMap<number, ArchivedAsSeen>,
): BoardCard => {
  const now = archived.get(card.repoId)?.archived
  if (now === undefined || now === (card.readOnlyReason !== null)) return card
  return { ...card, readOnlyReason: now ? "archived" : null }
}

/**
 * An issue as the newest read that lists it has it, when that read landed, and which read it is.
 */
type NewestCard = SeenCard & { readonly landedAt: number; readonly from?: ReadRef }

/**
 * Whether a read that left the issue out where it would show it with its newest plan, `plans`',
 * sent after the answer of a listing of it sent no earlier than `listing` came, was sent after
 * `listing`'s answer came too, so `listing` says no more of where it is now (`OrgReads.dead`,
 * `leftOutWith`, `refutedBy`).
 */
const deadIn = (reads: OrgReads, plans: ReadonlyMap<string, CardPlan | null>) => {
  const at = deadAt(reads, plans)
  return (listing: SeenCard) => at(listing) !== undefined
}

/** When the last read that `deadIn` says left out `listing` was sent, or undefined if none. */
const deadAt =
  (reads: OrgReads, plans: ReadonlyMap<string, CardPlan | null>) =>
  ({ data, readAt, landedAt = readAt }: SeenCard) => {
    const id = identityOf(data)
    const plan = plans.get(id) ?? null
    return latest(
      (reads.dead.get(id) ?? []).flatMap((death) =>
        leftOutWith(death, plan) && refutedBy({ readAt, landedAt }, death) ? [death.leftAt] : [],
      ),
    )
  }

/** The latest of `times`, or undefined if none. */
const latest = (times: ReadonlyArray<number>) =>
  times.length === 0 ? undefined : Math.max(...times)

/**
 * The key each issue shows under (`Listings.shown`), by its identity, for a card a read lists:
 * another key than the card's once a newer read lists the issue under its repository's new name;
 * undefined once it is under none, as when a newer read read the name the newest read that lists
 * it has as another repository's (`newestListings`).
 */
const renamedIn = (shown: ReadonlyMap<string, SeenCard>) => {
  const keys = new Map([...shown.values()].map(({ data }) => [identityOf(data), data.key]))
  return (card: IssueIdentity) => keys.get(identityOf(card))
}

/**
 * The issues each move and placement on its way was dropped beside (`beside`) as the member saw
 * them, where that is newer than every read that lists them now, as once a read under settings
 * without their repository replaced the newest one that did: each as the newest read had it when
 * the member made the drop, with the server's answers to the writes the drop rests on that were
 * saved since, which that read lost too, and to every other saved write of the issue whose plan is
 * later than the copy's (`answeredLater`), a saved deletion or close of a sprint among them
 * (`movedBy`). The server reads a neighbour itself, wherever its
 * repository is, so the drop still finds its place beside them. They show on no board or plan, and
 * each write's copies place that write alone: a copy from a read older than another write's own
 * knowledge of the issue never moves that write. A copy stays under the key the drop names, and an
 * answer, which names the issue as it is now, updates it by the issue's identity. A read is newer
 * by the issue's identity too (`Listings.sighted`): one that lists it under the name its repository
 * took since, or under the name a newer read of the key lists another repository's issue under
 * (`Listings.byKey`), or under a name the newest claims show it under no key by (`Listings.shown`),
 * gives the copy as it has it,
 * which an answer to a write the drop rests on changes only when its plan is later than that read's,
 * whatever plan the session learnt since, which the copy takes only then (`planOf`),
 * and never its name (`sightedAs`), and one that lists only another repository's issue under the
 * name does not. A read a newer read of its view replaced still gives the copy when it is newer
 * than every read that lists the issue now, as the session keeps it (`OrgReads.seen`), as once
 * its repository's listing failed. A neighbour the drop kept no copy of, as when no read listed it
 * when the drop was made, is found so too, by the repository id and number the drop names for it
 * (`namedBeside`). A copy a read left out since, by the issue's newest plan
 * (`goneAt`, `keptGone`), is older than a listing none left out, whenever each was sent, unless
 * that listing was sent no later than the copy and answered before that read was sent, which
 * that read says no more of too (`newerCopy`, `refuted`); so the drop finds the issue as a read on
 * its way with that one lists it. A drop beside a new issue
 * on its way finds the saved issue so too, under the key the server answered.
 */
const keptNeighbours = (
  { pending, answers, endings }: OrgQueue,
  { byKey, shown, sighted }: Listings,
  planOf: (issue: IssueIdentity) => CardPlan | null,
  goneAt: (copy: SeenCard) => number | undefined,
) => {
  const keptBy = new Map<OrgWrite, Map<string, KeptCard>>()
  /** The newest sighting of the issue `id`, a read or answer the session keeps among them. */
  const sightingOf = (id: string): SeenCard | undefined => sighted.get(id)
  /**
   * Whether `card` says no more of where its issue is, beside `other`: a read left it out since
   * (`goneAt`), or left out `other`, sent no earlier, after `card`'s answer came (`refutedBy`).
   */
  const refuted = (card: SeenCard, other: SeenCard) => {
    if (goneAt(card) !== undefined) return true
    const leftAt = goneAt(other)
    const { readAt, landedAt = readAt } = card
    return leftAt !== undefined && readAt <= other.readAt && landedAt < leftAt
  }
  /** Whether `copy` is newer than `than`: one that says no more of the issue is older (`refuted`). */
  const newerCopy = (copy: SeenCard, than: SeenCard) => {
    const gone = refuted(copy, than)
    return gone === refuted(than, copy) ? than.readAt < copy.readAt : !gone
  }
  /** Whether the newest claims put a listing under no key (`Listings.shown`). */
  const hidden = ({ data }: SeenCard) => {
    const showsAs = shown.get(data.key)
    return showsAs === undefined || !sameIssue(showsAs.data, data)
  }
  /**
   * Whether the views do not show `sighting` under `key`, the key a drop names it by: a newer read
   * lists the issue under the name its repository took since, or a read newer still lists another
   * repository's issue under its name, or the newest claims put the listing under no key, as once
   * an answer said the repository took a name no read lists it under yet. The drop then finds the
   * issue as the newest read has it, which is gone once a read sent after it came leaves it out.
   */
  const unshownAt = (key: string, sighting: SeenCard) => {
    const listed = byKey.get(key)
    return (
      sighting.data.key !== key ||
      hidden(sighting) ||
      (listed !== undefined && !sameIssue(listed.data, sighting.data))
    )
  }
  for (const by of pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    const kept = new Map<string, KeptCard>()
    for (const { key, ...seen } of by.beside) {
      const sighting = sightingOf(identityOf(seen.data))
      const known = kept.get(key) ?? sighting
      if (known === undefined || newerCopy(seen, known)) kept.set(key, { ...seen, by })
      else if (sighting !== undefined && !kept.has(key) && unshownAt(key, sighting)) {
        kept.set(key, { ...sighting, by, sighted: true })
      }
    }
    // A neighbour the drop kept no copy of, as when no read listed it then, is the issue of the
    // repository id and the key's number it names, as the newest read has it, under the key.
    for (const { key, repoId } of namedBeside(by)) {
      if (kept.has(key) || by.beside.some((seen) => seen.key === key)) continue
      const number = Number(key.slice(key.lastIndexOf("#") + 1))
      const sighting = sightingOf(identityOf({ repoId, number }))
      if (sighting !== undefined && unshownAt(key, sighting)) {
        kept.set(key, { ...sighting, by, sighted: true })
      }
    }
    const answered = (known: KeptCard, answer: SavedAnswer): BoardCard =>
      "card" in answer
        ? known.sighted === true
          ? sightedAs(answer.card, known.data)
          : answer.card
        : { ...known.data, plan: answer.plan }
    for (const rest of by.rests) {
      const answer = answers.get(rest)
      const issue = answer === undefined ? undefined : answeredIssue(rest, answer)
      if (answer === undefined || issue === undefined) continue
      const copies = [...kept].filter(([, known]) => sameIssue(known.data, issue))
      const plan = "card" in answer ? answer.card.plan : answer.plan
      for (const [at, known] of copies) {
        // A copy a read since the drop gives stays as that read has it unless the answer's plan is
        // later; the drop's own copy takes the answer unless its plan is later.
        const takes =
          known.sighted === true
            ? laterPlan(plan, known.data.plan)
            : !laterPlan(known.data.plan, plan)
        if (takes) kept.set(at, { ...known, data: answered(known, answer) })
      }
      const key = "card" in answer ? answer.card.key : answer.key
      const listed = byKey.get(key)
      const sighting = "card" in answer ? sightingOf(identityOf(answer.card)) : undefined
      if (
        copies.length === 0 &&
        "card" in answer &&
        !kept.has(key) &&
        (listed === undefined ||
          !sameIssue(listed.data, answer.card) ||
          (sighting !== undefined && (sighting.data.key !== key || hidden(sighting))))
      ) {
        kept.set(
          key,
          sighting === undefined
            ? { data: answer.card, readAt: 0, by }
            : {
                ...sighting,
                by,
                sighted: true,
                ...(laterPlan(answer.card.plan, sighting.data.plan)
                  ? { data: sightedAs(answer.card, sighting.data) }
                  : {}),
              },
        )
      }
    }
    for (const [write, answer] of answers) {
      for (const [at, known] of kept) {
        if (answeredLater(write, answer, known.data)) {
          kept.set(at, { ...known, data: answered(known, answer) })
        }
      }
    }
    for (const ended of endings.values()) {
      if (ended instanceof Error) continue
      for (const moved of movedBy(ended)) {
        for (const [at, known] of kept) {
          if (!sameIssue(moved, known.data) || !laterPlan(moved.plan, known.data.plan)) continue
          kept.set(at, { ...known, data: { ...known.data, plan: moved.plan } })
        }
      }
    }
    // A read since the drop gives its copy as that read has it, plan and all, for the answers to
    // decide by; only then does each copy take the newest plan any read or answer has, which the
    // server finds the issue at, whatever plan the drop saw it with.
    for (const [at, known] of kept) {
      const plan = planOf(known.data)
      if (laterPlan(plan, known.data.plan)) {
        kept.set(at, { ...known, data: { ...known.data, plan } })
      }
    }
    if (kept.size > 0) keptBy.set(by, kept)
  }
  return keptBy
}

/** The neighbours a move or placement names by key and repository id (`Between`). */
const namedBeside = (write: MoveWrite | PlaceWrite) => {
  const target = write._tag === "Move" ? write.cardMove.target : write.placement.target
  if (target._tag !== "Between") return []
  return [
    { key: target.afterKey, repoId: target.afterRepoId },
    { key: target.beforeKey, repoId: target.beforeRepoId },
  ].flatMap(({ key, repoId }) => (key === null || repoId === undefined ? [] : [{ key, repoId }]))
}

/**
 * `card`, an answer's facts of an issue, under the name `sighting`, a read since the drop, lists it
 * under: a read may list the issue after a rename the answer predates, and a read since lists it or
 * another repository's issue under that name (`keptGone`).
 */
const sightedAs = (card: BoardCard, sighting: BoardCard): BoardCard => ({
  ...card,
  key: sighting.key,
  repo: sighting.repo,
  url: sighting.url,
})

/** Of every write's copies (`keptNeighbours`), the newest of each issue; the first of a tie. */
const newestKept = (keptBy: ReadonlyMap<OrgWrite, ReadonlyMap<string, KeptCard>>) => {
  const newest = new Map<string, KeptCard>()
  for (const kept of keptBy.values()) {
    for (const [key, card] of kept) {
      const known = newest.get(key)
      if (known === undefined || known.readAt < card.readAt) newest.set(key, card)
    }
  }
  return newest
}

/**
 * Whether `answer`, the server's answer to the saved `write`, is of the issue `card` and later than
 * it, by its plan's revision: a copy a write kept from a read that predates the member's own saved
 * write of the issue would put it where it was before that write, and so misplace every write
 * dropped beside it.
 */
const answeredLater = (write: OrgWrite, answer: SavedAnswer, card: BoardCard) => {
  const issue = answeredIssue(write, answer)
  const plan = "card" in answer ? answer.card.plan : answer.plan
  return issue !== undefined && sameIssue(issue, card) && laterPlan(plan, card.plan)
}

/** The issue `answer`, the server's answer to the saved `write`, is of. */
const answeredIssue = (write: OrgWrite, answer: SavedAnswer): IssueIdentity | undefined =>
  "card" in answer
    ? answer.card
    : write._tag === "Place"
      ? write.shown
      : isFieldWrite(write)
        ? write
        : undefined

/** An issue a move or placement kept (`keptNeighbours`), and the write that kept it (`by`). */
type KeptCard = SeenCard & {
  readonly by: MoveWrite | PlaceWrite
  /**
   * Whether a read since the drop gives the copy, whose Forgejo facts an answer of the same plan
   * revision to a write the drop rests on does not replace.
   */
  readonly sighted?: true
}

/**
 * Whether the member lost read access to the repository of the issue `kept` since its write kept
 * it under `key`: a read of the board the write was made on, or of its plan, sent after the issue's
 * read came, under the settings version the page showed then (`seenOn`), no longer names the
 * repository, which those settings named, by the name they named, the one `key` names, or the one
 * it took since, nor read it (`readRepos`). A save that took the repository off the board changes the version, and the server
 * still reads the issue then. This decides only whether the drop shows while it waits: the server
 * may still take a drop beside an issue of a repository a board whose settings were never saved no
 * longer names, as an archived one, and no write names a list by whether its drop showed.
 */
const accessLost = (
  reads: OrgReads,
  { data, readAt, landedAt = readAt, by }: KeptCard,
  key: string,
) => {
  const seen = by.seenOn
  const names = (repos: ReadonlyArray<string>, repo: string | null | undefined) =>
    repo != null && repos.some((each) => each.toLowerCase() === repo.toLowerCase())
  // The drop names the issue by `key`, which may be the name its repository had before a rename.
  const named = key.slice(key.indexOf("/") + 1, key.lastIndexOf("#"))
  if (seen === undefined || (!names(seen.repos, data.repo) && !names(seen.repos, named))) {
    return false
  }
  // A repository the organization renamed since is still the board's under its new name, as the
  // read that lists its issues or the newest claim says, whose old name Forgejo redirects.
  const renamed = data.repoId === null ? undefined : reads.owners.byRepo.get(data.repoId)?.name
  return [reads.boards.get(by.board), reads.plans.get(by.board)].some(
    (read) =>
      read !== undefined &&
      read.readAt > landedAt &&
      read.data.board.version === seen.version &&
      ![data.repo, renamed, named].some((repo) => names(read.data.board.repos, repo)) &&
      !read.data.readRepos.some((each) => each.repoId === data.repoId),
  )
}

/** Whether `a` and `b` are reads of one view. */
const sameRead = (a: ReadRef, b: ReadRef) => a.kind === b.kind && a.board === b.board

/**
 * Whether two reads list the same labels, each by what Forgejo decides of it: which label it is, of
 * the organization or the repository, and its name, color, and exclusivity. Whether it names a
 * column is the board's (`sameFacts`' `columns`), and a move removes a label by its id.
 */
const sameLabels = (a: BoardCard["labels"], b: BoardCard["labels"]) =>
  a.length === b.length &&
  a.every((label, index) => {
    const other = b[index]
    return (
      other !== undefined &&
      label.id === other.id &&
      label.org === other.org &&
      label.name === other.name &&
      label.color === other.color &&
      label.exclusive === other.exclusive
    )
  })

const sameAssignees = (a: BoardCard["assignees"], b: BoardCard["assignees"]) =>
  a.length === b.length && a.every((person, index) => person.login === b[index]?.login)

/**
 * Whether two reads' cards of an issue say the same of what Forgejo decides: which issue has the
 * name, its state, title, labels, assignees, milestone, and comments, and when it was updated and
 * closed; and its column when both are reads of one board, its own and its plan's (`columns`),
 * since a board lays out its columns by its own settings.
 */
const sameFacts = (a: BoardCard, b: BoardCard, columns: boolean) =>
  sameIssue(a, b) &&
  a.state === b.state &&
  a.title === b.title &&
  a.milestone === b.milestone &&
  a.comments === b.comments &&
  a.updatedAt === b.updatedAt &&
  a.closedAt === b.closedAt &&
  sameLabels(a.labels, b.labels) &&
  sameAssignees(a.assignees, b.assignees) &&
  (!columns || a.column === b.column)

/**
 * Of `newest`, each an issue's newest listing (`Listings.byIssue`) or one a write kept
 * (`keptNeighbours`), those that a read leaves out although it would show them as that listing has
 * them, and that was sent after that listing's answer came, so the server answered it later:
 * someone moved or closed them since, and no read has shown where they went (`gone`). Two reads
 * that were on their way together, neither sent after the other's answer came, may have reached the
 * server in either order, so when one leaves out an issue the other lists, or both list it and say
 * otherwise of what Forgejo decides (`sameFacts`), the issue shows as the newest read that lists it
 * has it, and the two overlap (`overlaps`) until the views of both are read again
 * (`settleOverlappingReads`). A read lists an issue by its identity, whatever name it lists it
 * under, so two reads on either side of a rename of its repository disagree about its name, though
 * neither reads the other's; and one that lists another repository's issue under the key disagrees
 * about which issue has the name. Each issue is compared by its own newest listing, also one that
 * shows under no key since a newer read gave its name to another repository's issue, so the reads
 * on either side of its rename still overlap.
 */
// A read a newer read of its view replaced that left the issue out so still says it is gone
// (`OrgReads.dead`).
const goneIssues = <L extends SeenCard & { readonly landedAt?: number; readonly from?: ReadRef }>(
  reads: OrgReads,
  listings: Iterable<L>,
  plans: ReadonlyMap<string, CardPlan | null>,
) => {
  const newest = [...listings]
  const gone = new Set<L>()
  const overlaps: Array<Overlap> = []
  // Each disagreement once, as the first issue compared finds it: two issues under one key in two
  // reads both find that pair.
  const found = new Set<string>()
  const overlap = (key: string, other: ReadRef, from: ReadRef) => {
    const pair = [other, from].map((ref) => `${ref.kind}:${ref.board}`).sort()
    if (found.has(`${key} ${pair.join(" ")}`)) return
    found.add(`${key} ${pair.join(" ")}`)
    overlaps.push({ key, other, newest: from })
  }
  // A read that left the issue out where it would show it, sent after the answers of the listing
  // and of one sent no earlier came, stays said once a newer read of its view replaced it
  // (`OrgReads.dead`).
  const dead = deadIn(reads, plans)
  for (const card of newest) {
    if (dead(card)) gone.add(card)
  }
  const compare = <A>(
    other: ReadRef,
    { data, readAt, landedAt = readAt }: Read<A>,
    cards: ReadonlyArray<BoardCard>,
    shows: (data: A, card: BoardCard) => boolean,
  ) => {
    const listed = new Map(cards.map((card) => [card.key, card]))
    const byIssue = new Map(cards.map((card) => [identityOf(card), card]))
    for (const card of newest) {
      const { key } = card.data
      const atKey = listed.get(key)
      const own = byIssue.get(identityOf(card.data))
      if (readAt > (card.landedAt ?? card.readAt)) {
        // Sent after the listing's answer came, as a newer read of the view a write kept it from
        // is: the server answered it later, so it leaves the issue out unless it lists it.
        if (own === undefined && shows(data, card.data)) gone.add(card)
        continue
      }
      // An answer to a write, the listing's own read, one sent after this one's answer came, or a
      // copy a write kept.
      const { from } = card
      if (from === undefined || sameRead(from, other) || card.readAt > landedAt) continue
      // Under another name, or another issue under its key, it differs whatever else it says.
      const differs =
        own === undefined
          ? atKey !== undefined || shows(data, card.data)
          : own !== atKey || !sameFacts(own, card.data, from.board === other.board)
      if (differs) overlap(key, other, from)
    }
  }
  for (const [board, read] of reads.boards) {
    compare({ kind: "board", board }, read, read.data.cards, showsCard)
  }
  for (const [board, read] of reads.plans) {
    compare({ kind: "plan", board }, read, read.data.items, listsCard)
  }
  return { gone, overlaps }
}

/**
 * Whether the repository of `write`'s issue, or of a new issue, still has the name its request
 * names it by, the one the member saw, whenever its turn comes (`sentMove`, `sentPlacement`,
 * `sentEstimate`, `sentEpic`, `sentCreate`), by the newest claims (`hasName`, `OrgReads.owners`).
 * The server follows no rename of the issue a write writes: once the repository was
 * renamed or transferred it refuses the write (409 `off_board`), and once another took the name,
 * `issue_replaced`, or for a new issue `repo_replaced`, saving nothing.
 */
const namesItsRepo = (owners: NameOwners, write: OrgWrite) => {
  const { repo, repoId } = write._tag === "Place" ? write.shown : write
  return hasName(owners, repo, repoId)
}

/**
 * When the last read was sent, or undefined if none, that was sent after the answer of the read
 * that a copy of an issue came from came, or after the answer that gave it, and leaves out its
 * issue although it would show it as the copy has it, with the issue's newest plan (`plans`), or
 * lists another repository's issue under its name, as once its repository was renamed and another
 * took the name: someone moved or closed it since, and no read has shown where it went
 * (`goneIssues`), also once a newer read of its view replaced it (`OrgReads.dead`). One on its
 * way with that read may have reached the server first. A read lists the issue by its identity,
 * under whatever name the copy has it. Each read is indexed once.
 */
const keptGone = (reads: OrgReads, plans: ReadonlyMap<string, CardPlan | null>) => {
  const omits = <A>(
    read: Read<A>,
    cards: ReadonlyArray<BoardCard>,
    shows: (data: A, card: BoardCard) => boolean,
  ) => {
    const issues = new Set(cards.map(identityOf))
    const keys = new Set(cards.map((card) => card.key))
    return ({ data, readAt, landedAt = readAt }: SeenCard) =>
      read.readAt > landedAt &&
      !issues.has(identityOf(data)) &&
      (shows(read.data, withNewestPlan(data)) || keys.has(data.key))
        ? [read.readAt]
        : []
  }
  /** `data` with the issue's newest plan, when that is later than its own (`plans`). */
  const withNewestPlan = (data: BoardCard) => {
    const plan = plans.get(identityOf(data)) ?? null
    return laterPlan(plan, data.plan) ? { ...data, plan } : data
  }
  const each = [
    ...[...reads.boards.values()].map((read) => omits(read, read.data.cards, showsCard)),
    ...[...reads.plans.values()].map((read) => omits(read, read.data.items, listsCard)),
  ]
  // A read that left it out so stays said, though a newer read of its view replaced it.
  const dead = deadAt(reads, plans)
  return (copy: SeenCard) => {
    const at = dead(copy)
    return latest([...(at === undefined ? [] : [at]), ...each.flatMap((omitted) => omitted(copy))])
  }
}

/**
 * Of the reads of `reads` that were on their way together, neither sent after the other's answer
 * came, the pairs that read one name as two repositories, or one repository under two names
 * (`readRepos`), whatever issues either lists or columns either shows: which read reached the server
 * last decides which repository has the name, and so which issues show under it, but the views take
 * the claim of the one sent later (`withNameClaims`) until reads of both views that overlap neither
 * land. Each disagreement of a pair once, the read sent later as the newest; of two sent at once,
 * the one met last.
 */
const nameOverlaps = (reads: OrgReads): ReadonlyArray<Overlap> => {
  const all: Array<{
    readonly ref: ReadRef
    readonly read: Read<{ readRepos: Board["readRepos"] }>
  }> = [
    ...[...reads.boards].map(([board, read]) => ({ ref: { kind: "board", board } as const, read })),
    ...[...reads.plans].map(([board, read]) => ({ ref: { kind: "plan", board } as const, read })),
  ]
  const overlaps: Array<Overlap> = []
  for (const [index, one] of all.entries()) {
    for (const two of all.slice(index + 1)) {
      const [older, newer] = two.read.readAt < one.read.readAt ? [two, one] : [one, two]
      const { readAt: sentAt, landedAt = sentAt, data } = older.read
      if (newer.read.readAt > landedAt) continue
      const ids = new Map(data.readRepos.map(({ repo, repoId }) => [repo.toLowerCase(), repoId]))
      const names = new Map(data.readRepos.map(({ repo, repoId }) => [repoId, repo.toLowerCase()]))
      const pair = { other: older.ref, newest: newer.ref }
      for (const { repo, repoId } of newer.read.data.readRepos) {
        const name = repo.toLowerCase()
        const id = ids.get(name)
        const named = names.get(repoId)
        if (id !== undefined && id !== repoId) overlaps.push({ name, ...pair })
        if (named !== undefined && named !== name) overlaps.push({ repoId, ...pair })
      }
    }
  }
  return overlaps
}

/**
 * The reads of `reads` that were on their way together and disagree about an issue, one leaving it
 * out or saying otherwise of it than the newest read that lists it (`Overlap`), by each issue's
 * newest listing (`Listings.byIssue`): the views show it as that read has it until reads of both
 * views that overlap neither land. The issues the views show come first, so an overlap that two
 * issues under one key both find names the read the views show the key from as the newest. Then
 * those that read a name or a repository otherwise (`nameOverlaps`), whatever issues they list.
 */
export const overlappingReads = (reads: OrgReads): ReadonlyArray<Overlap> => {
  const plans = newestPlans(reads)
  const { shown, byIssue } = resolveListings(reads, plans)
  return [
    ...goneIssues(reads, new Set([...shown.values(), ...byIssue.values()]), plans).overlaps,
    ...nameOverlaps(reads),
  ]
}

/** A board's settings as a read of the board or its plan, or a save of them, has them. */
type Settings = {
  readonly saved: SavedBoard
  /** Every column in the board's order, hidden ones included. */
  readonly allColumns: ReadonlyArray<BoardColumn>
  /** The repositories of these settings that the read could not read. */
  readonly failedRepos: Board["failedRepos"]
  /** When the server answered with them. */
  readonly readAt: number
}

/**
 * `saved` in place of `known`: the columns `known` lays out in the order `saved` stores, and the
 * failed repositories of `known` that `saved` still names.
 */
const savedAs = (known: Settings, saved: SavedBoard, readAt: number): Settings => {
  const repos = new Set(saved.repos.map((name) => name.toLowerCase()))
  return {
    saved,
    allColumns: columnsInOrder(known.allColumns, saved.columns),
    failedRepos: known.failedRepos.filter((failure) => repos.has(failure.repo.toLowerCase())),
    readAt,
  }
}

/**
 * Each board's newest settings, by board id: those with the highest version that a read of the
 * board or its plan, or the answer to a save of them, has, and of those the latest answer, since
 * the repositories an answer names are those the member could read then. A tie keeps the board's
 * read. Saved settings lay out the columns of the newest read (`savedAs`).
 */
const newestSettings = (reads: OrgReads) => {
  const newest = new Map<string, Settings>()
  const take = (id: string, settings: Settings) => {
    const known = newest.get(id)
    const { version } = settings.saved
    if (
      known === undefined ||
      version > known.saved.version ||
      (version === known.saved.version && settings.readAt > known.readAt)
    ) {
      newest.set(id, settings)
    }
  }
  for (const [id, { data, readAt }] of reads.boards) {
    take(id, {
      saved: data.board,
      allColumns: data.allColumns,
      failedRepos: data.failedRepos,
      readAt,
    })
  }
  for (const [id, { data, readAt }] of reads.plans) {
    take(id, { saved: data.board, allColumns: data.columns, failedRepos: data.failedRepos, readAt })
  }
  for (const [id, { data: saved, readAt }] of reads.saved) {
    const read = newest.get(id)
    if (read !== undefined) take(id, savedAs(read, saved, readAt))
  }
  return newest
}

/** `board` with `settings` in place of its own when they are others, which decide what it shows. */
const boardWith = <B extends ShownBoard>(board: B, settings: Settings | undefined): B => {
  if (settings === undefined || settings.saved === board.board) return board
  const hidden = new Set(settings.saved.hidden)
  return {
    ...board,
    board: settings.saved,
    allColumns: settings.allColumns,
    columns: settings.allColumns.filter((column) => !hidden.has(column.key)),
    failedRepos: settings.failedRepos,
  }
}

/** `plan` with `settings` in place of its own when they are others, which decide what it lists. */
const planWith = <P extends ShownPlan>(plan: P, settings: Settings | undefined): P =>
  settings === undefined || settings.saved === plan.board
    ? plan
    : {
        ...plan,
        board: settings.saved,
        columns: settings.allColumns,
        failedRepos: settings.failedRepos,
      }

/**
 * Each cached board with its newest settings in place of those it was listed under, which decide
 * where it shows an issue (`newestSettings`, `withCards`). A confirmed write also goes on a board's
 * read where they show it (`storeBoardCard`), as every view shows the board.
 */
export const newestBoardSettings = (reads: OrgReads) => {
  const settings = newestSettings(reads)
  return <B extends ShownBoard>(board: B): B => boardWith(board, settings.get(board.board.id))
}

/** `cards` with only those `shown` has a card under; `cards` itself when it has every one. */
const onlyShown = (cards: ReadonlyArray<BoardCard>, shown: ReadonlyMap<string, BoardCard>) =>
  cards.every((card) => shown.has(card.key)) ? cards : cards.filter((card) => shown.has(card.key))

/**
 * The rank the server gives `moving` once a write names `place` for it, worked out as
 * `placementRank` does among every plan the client knows: the plans so far, one per issue by its
 * identity, whatever name it is under, whether a drop may name it, or whether any read shows it,
 * as a write put it or the newest plan of an issue a read left out since (`everyPlan`): the server
 * ranks among every plan of the organization, whatever shows. A drop's own
 * copy of an issue (`kept`) names a neighbour and never ranks here, since the server keeps one plan
 * per issue, whatever plan a drop saw it with. Each issue counts under the name `place` gives it,
 * though its plan so far has it under the name it had before its repository was renamed. Undefined
 * when the server answers 409 instead, as when a neighbour or the named rank shares its rank with
 * another plan.
 */
const projectedRank = (
  { plans, cards, identities }: Pick<Projecting, "plans" | "cards" | "identities">,
  moving: { readonly key: string } & Partial<IssueIdentity>,
  place: MovePlacement,
  current: string | null = plans.get(movingRef(moving))?.plan?.rank ?? null,
) => {
  // The issues `place` names, under the names it gives them.
  const named = new Map<string, string>()
  for (const key of [place.after?.key, place.before?.key]) {
    const issue = key === undefined ? undefined : (cards.get(key) ?? identities.get(key))
    if (key !== undefined && issue !== undefined) named.set(rankRef(issue), key)
  }
  const ref = movingRef(moving)
  const ranked = [...plans].flatMap(
    ([at, { key, plan }]): Array<RankedKey> =>
      plan === null || at === ref ? [] : [{ key: named.get(at) ?? key, rank: plan.rank }],
  )
  return optimisticRank(rankOrder(ranked), { ...place, current })
}

/**
 * An issue's plan as the projection has it so far (`Projecting.plans`), with the key it last
 * showed under, which names it in the order of plans (`projectedRank`).
 */
type PlannedAs = { readonly key: string; readonly plan: CardPlan | null }

/**
 * Every plan the client knows, one per issue by its identity (`rankRef`): of all its sources, the
 * plan of the highest revision (`laterPlan`), as `keepNewestPlans` keeps it, the first source's
 * of one revision, since the server keeps one plan per issue and no statement lowers its revision.
 * The sources are an issue the views show (`shown`); a write's copy of an issue it was dropped
 * beside, the newest of each key first (`kept`, `keptBy`), whether or not the drop may still name
 * it (`keptGone`, `accessLost`); and a plan a read lists or the server answered this
 * session (`newestPlans`), also of an issue under no key now. The issue keeps the key of its first
 * source, which names it in the order of plans: the key it shows under, else a copy's, else its
 * identity, which names no card. A drop's copy names its neighbours (`Projecting.kept`), each by
 * its one plan here (`neighbourOf`). The server ranks among every plan of the organization,
 * whatever name its issue has and whether a drop may name it, so an issue that loses its name, as
 * once another repository took it, keeps its rank (`projectedRank`).
 */
const everyPlan = (
  shown: ReadonlyMap<string, SeenCard>,
  kept: ReadonlyMap<string, SeenCard>,
  keptBy: ReadonlyMap<OrgWrite, ReadonlyMap<string, KeptCard>>,
  newestPlanned: ReadonlyMap<string, CardPlan | null>,
) => {
  const plans = new Map<string, PlannedAs>()
  const take = (ref: string, key: string, plan: CardPlan | null) => {
    const known = plans.get(ref)
    if (known === undefined) plans.set(ref, { key, plan })
    else if (laterPlan(plan, known.plan)) plans.set(ref, { key: known.key, plan })
  }
  const takeCard = (key: string, { data }: SeenCard) => take(rankRef(data), key, data.plan)
  for (const [key, seen] of shown) takeCard(key, seen)
  for (const [key, seen] of kept) takeCard(key, seen)
  for (const copies of keptBy.values()) for (const [key, seen] of copies) takeCard(key, seen)
  for (const [id, plan] of newestPlanned) take(id, id, plan)
  return plans
}

type Projecting = {
  /**
   * Each issue's plan as the writes so far leave it, by `rankRef`, whatever name a read, a write, or
   * a drop's copy has it under, or whether any page shows it or a drop may still name it: the
   * highest revision the client knows (`everyPlan`), then each write's. A write that plans the
   * issue under one name, as before its repository was renamed, gives the plan a write under
   * another name ranks around and keeps, as the server keeps one plan per issue, and an issue that
   * lost its name to another repository keeps its rank.
   */
  readonly plans: Map<string, PlannedAs>
  /** Every issue that shows, as the writes so far leave it. */
  readonly cards: Map<string, ShownCard>
  /**
   * The issues each write was dropped beside as it kept them (`keptNeighbours`), as the writes so
   * far leave their Forgejo facts, which show nowhere: which issue the drop names under each key
   * (`neighbourOf`), never its plan or list, which are the issue's one plan so far (`plans`).
   */
  readonly kept: ReadonlyMap<OrgWrite, Map<string, BoardCard>>
  /**
   * The issues each write was dropped beside that it shows beside nowhere: the member lost access to
   * their repository since the drop saw them, or a newer read left out the issue as the write kept it
   * (`keptGone`).
   */
  readonly lost: ReadonlyMap<OrgWrite, ReadonlySet<string>>
  /** Each board's settings, as the saves so far leave them. */
  readonly settings: Map<string, Settings>
  readonly boards: Map<string, ShownBoard>
  readonly lists: Map<string, ShownPlan>
  /**
   * The plan `view` of board `id` with its sprints' counts as the server counts them so far
   * (`withUnlistedOff`, `withUnnamedMoved`), by the issues' plans as the writes so far leave them;
   * with `saved`, each new issue the server puts in the backlog (`backlogged`) in the backlog, as
   * the server will have saved the writes so far, though it shows in its sprint until it answers.
   */
  readonly counted: (id: string, view: ShownPlan, saved?: boolean) => ShownPlan
  /** The new issues on their way so far that the server puts in the backlog, as their sprint is full. */
  readonly backlogged: Set<string>
  /**
   * `card` with its plan as the server will have saved the writes so far: a new issue it puts in
   * the backlog (`backlogged`) there, as a new plan out of a sprint, though it shows in its sprint
   * until the server answers.
   */
  readonly asSaved: <C extends { readonly key: string; readonly plan: CardPlan | null }>(
    card: C,
  ) => C
  /**
   * Whether the server takes the repository of `card` as archived, and so refuses every write of
   * its issues and every new issue in it (403): as the newest read that lists any issue of it has
   * it (`archivedRepos`), else as `card` says.
   */
  readonly archived: (
    card: Pick<ShownCard, "readOnlyReason"> & { readonly repoId: number | null },
  ) => boolean
  /**
   * The writes so far that put each issue where it shows, under the key it shows under: its column
   * and the placement that kept its rank as each write that shows left them, and its rank as
   * `rankedBy` had it then.
   */
  readonly placedBy: Map<string, PlacedBy>
  /** The writes so far that move no issue (`OrgViews.movesNone`). */
  readonly movesNone: Set<OrgWrite>
  /** The lists each write so far that shows may have had its issue in (`OrgViews.listedIn`). */
  readonly listedIn: Map<OrgWrite, ListedIn>
  /** The member's changes of boards on their way, in the order made (`OrgQueue.changing`). */
  readonly changing: ReadonlyArray<BoardChange>
  /**
   * Whether each board reads a repository when a later write comes, with what the saves of its
   * settings on their way must do for it (`repoReads`), never as `settings` shows them so far.
   */
  readonly reposRead: ReadonlyMap<string, (repo: string) => Needs>
  /**
   * The places each issue may be in as the writes and changes of boards so far leave them, by
   * `rankRef` (`Places`), from where the reads have it (`start`).
   */
  readonly places: Map<string, Places>
  /** Each issue a read shows, as the reads have it, before any write or change, by `rankRef`. */
  readonly start: ReadonlyMap<string, ReadonlyArray<Place>>
  /**
   * Each board's windows of closed issues as the page can tell them when a later write comes, by
   * id (`boardWindows`): whatever the member's sprint writes on their way, each once made before
   * that write, or whose outcome no read may tell yet, do meanwhile.
   */
  readonly windows: ReadonlyMap<string, BoardWindows>
  /**
   * What each of the member's writes of sprints on their way needs to have been taken, as the
   * server's checks of its board take it (`boardWindows`), which its changes of lists keep
   * (`afterChange`).
   */
  readonly taken: ReadonlyMap<UnsettledWrite | SprintWrite, Maybe>
  /** The member's writes that may apply after any read, by what they write (`Elsewhere`). */
  readonly elsewhere: Elsewhere
  /**
   * The member's writes this session whose answer was lost (`answerLost`), among which each
   * placement finds those of its `before` (`placedFrom`).
   */
  readonly answerLost: ReadonlyArray<UnsettledWrite>
  /**
   * The latest start of a window of closed issues any board's clock gives (`BoardFacts.clock`),
   * Done's or the limit of a sprint's, in epoch milliseconds, no later than the server's clock when
   * a later write comes: the server closes a card that a move of the member's closes no earlier
   * (`closesAt`). Without a clock, no time.
   */
  readonly closesFrom: number
  /**
   * How each sprint the boards' facts show ended sent its issues, as they tell (`knownEndings`).
   * Every plan is past each deletion or saved close already (`afterEndings`), so the readers that
   * move an issue out of an ended sprint take from here the lists of an ending the facts do not
   * tell, and of a place a write that may have been saved put in such a sprint.
   */
  readonly ended: ReadonlyMap<number, Ending>
  /**
   * Whether the board of each close of a sprint on its way reads a repository at the close's turn,
   * with what the saves of its settings on their way made before it must do for it (`repoReads`).
   */
  readonly closingReads: ReadonlyMap<SprintEnd, (repo: string) => Maybe>
  /**
   * Each sprint whose record the boards' facts know is behind the server's (`BoardFacts.behind`),
   * which no write of it on its way changes, as the server refuses each at the version it names.
   */
  readonly behind: ReadonlySet<number>
  /**
   * Each deletion or close on its way, sent, that the page does not know the server refuses
   * (`knownSprintRefusal`), of a sprint the boards' facts show ended in a way that may follow from
   * that write itself (`BoardFacts.followsFrom`): it still sends the sprint's issues where its
   * answer will have them (`projectSprint`).
   */
  readonly selfEnded: ReadonlySet<SprintWrite>
  /**
   * The placements on their way so far that the server takes, each saved in the list it puts its
   * issue in, whether or not a read shows the issue.
   */
  readonly showing: Map<PlaceWrite, Ended>
  /**
   * The deletions and closes of sprints on their way so far that show, each with the issues it
   * moves as the server will answer them, by identity (`identityOf`): those the projection has in
   * the sprint so far.
   */
  readonly ending: Map<SprintEnd, ReadonlyMap<string, InList>>
  /**
   * The issue under each key as the newest read has it, or else as the newest of the writes' kept
   * neighbours does: whose a neighbour is that no page shows (`projectedRank`), and whose a plan
   * under that key is (`projectSprint`), never which issue a write names (`writtenIssue`).
   */
  readonly identities: ReadonlyMap<string, BoardCard>
  /**
   * Each issue with a plan so far, by `rankRef`, whatever name a board, plan, or write's kept
   * neighbour shows it under, or whether any does, with the write so far that gave it the rank it
   * has, or null when a read or an answer of the server's did: each issue with a plan in `plans`
   * (`everyPlan`), which has any write's kept neighbour with one too, whether or not the drop may
   * still name it, and each the server answered with one this session, also once no read lists it
   * (`OrgReads.known`). A write that shows and ranks the issue gives it its rank (`givesRank`),
   * and so does each that will be sent and gives an issue without one its first plan
   * (`plannedBy`), whether or not the projection could show it; any other leaves the rank to the
   * write here, which `placedBy` names under every key a write shows the issue under. No statement
   * deletes a plan.
   */
  readonly rankedBy: Map<string, OrgWrite | null>
  /**
   * Each issue no read shows that a write so far put somewhere or gave a plan, by identity
   * (`identityOf`), where the server will have it, by which the counts take it (`planOf`).
   */
  readonly unseen: Map<string, BoardCard>
  /**
   * The issue `issue` names when no read shows it, as the page knows it: as a write so far put it
   * (`unseen`), else as the newest of the drops' copies of it (`kept`) and the newest read or answer
   * this session that had it (`OrgReads.seen`) has it, unless a read since left it out where it
   * would show it (`keptGone`), else as `otherwise`, the placement that names it, showed it to the
   * member, with its plan as the writes so far leave it (`planOf`). The server finds it where it
   * is, so a write of it is checked by it, and each end of its column or list counts it
   * (`unshownCards`, `unshownItems`), though it shows nowhere.
   */
  readonly hidden: (issue: IssueIdentity, otherwise?: BoardCard) => BoardCard | undefined
  /**
   * The issues the server finds on `board` as it shows that it does not show: those no read shows
   * (`hidden`), and those other reads show of a repository whose read on the board failed; of a
   * repository its settings name, under a name it has, planned, in a column it shows, within its
   * window, and under no key the board shows. The server finds an end of a column among them too.
   */
  readonly unshownCards: (board: ShownBoard) => ReadonlyArray<ShownCard>
  /** The issues the server lists on `plan` as it shows that it does not show, alike. */
  readonly unshownItems: (plan: ShownPlan) => ReadonlyArray<ShownCard>
  /**
   * How the member's write `earlier` ends for `issue` as the projection has it so far: as it did
   * once it ended, and for one still on its way, saved as it shows, or unknown when it does not
   * show: a read may have it saved already, or the server refuses it.
   */
  readonly endsAs: (earlier: WriteOfIssue | SprintEnd, issue: IssueIdentity) => Ended
  /** The lists each placement so far names (`placedFrom`). */
  readonly named: Map<PlaceWrite, ReadonlyArray<InList>>
  /** When each of the member's writes on its way was sent (`OrgQueue.sent`). */
  readonly sent: OrgQueue["sent"]
  /** What each close whose outcome no read may tell yet may have read of its issues (`mayHaveRead`). */
  readonly closedWhenSent: OrgQueue["closedWhenSent"]
  /** What each move whose answer was lost had of its card as it went (`lostMoveLeaves`). */
  readonly movesAsSent: OrgQueue["movesAsSent"]
  /** Each status a read or answer had each issue at (`OrgReads.states`, `statusesSince`). */
  readonly states: OrgReads["states"]
  /** What the page knows of each label, by its id (`LabelFacts`, `labelFactsFrom`). */
  readonly labels: LabelFacts
  /**
   * The lists a placement of the member's sent at `sentAt`, none while not sent, may find `card`'s
   * issue in when its request comes, should the views have the issue in `list` (`foundIn`).
   */
  readonly foundIn: (
    card: ShownCard,
    list: InList,
    sentAt: number | undefined,
  ) => ReadonlyArray<InList>
  /** Which repository has each name of the organization, and which name each repository has. */
  readonly owners: NameOwners
  /** The names the server answered are another repository's (`OrgReads.replaced`). */
  readonly replaced: ReadonlyMap<string, number>
}

/**
 * An issue `by` names as a neighbour in `target`: as `by` kept it (`keptNeighbours`), which is
 * newer than any read that lists it, or else as it shows, as the writes so far leave it; none once
 * `by` lost it (`lost`), whatever older read lists it. None when it is of another repository than
 * the one the drop showed under `key` (`seenAt`), which took the key since or which `by` may have
 * kept under it: the server refuses a drop beside that issue (`readShownIssue`). Its plan is the
 * issue's one plan so far (`Projecting.plans`), whatever plan the drop's copy saw it with, since
 * the server checks a neighbour's list and order, and ranks beside it, by the plan it has when the
 * drop comes.
 */
const neighbourOf = (
  { cards, kept, lost, plans }: Projecting,
  by: OrgWrite,
  target: MovePlace,
  key: string,
): ShownCard | undefined => {
  if (lost.get(by)?.has(key) === true) return undefined
  const card = kept.get(by)?.get(key) ?? cards.get(key)
  if (card === undefined) return undefined
  const seen = isAnswered(card) ? seenAt(target, key) : undefined
  if (seen !== undefined && seen !== card.repoId) return undefined
  const plan = plans.get(rankRef(card))?.plan ?? null
  return plan === card.plan ? card : { ...card, plan }
}

/**
 * `card` in the column the worker finds its issue in now, by its labels as the newest facts have
 * them (`namedNow`), as every check of a column the worker makes as it reads the issue: the column a
 * move goes from, a neighbour's, and an end's.
 */
const inColumnNow = <C extends ShownCard>({ labels }: Pick<Projecting, "labels">, card: C): C => {
  const status = namedNow(card, labels)
  return status === card ? card : { ...card, labels: status.labels, column: statusColumn(status) }
}

/** The repository id `target` names for its neighbour `key`, when it names one. */
const seenAt = (target: MovePlace, key: string) =>
  target._tag !== "Between"
    ? undefined
    : key === target.afterKey
      ? target.afterRepoId
      : key === target.beforeKey
        ? target.beforeRepoId
        : undefined

/**
 * Whether the server, which reads each issue a drop (`write`) names beside it by its key, reads
 * there another repository's issue than the one the drop showed, or one of a repository another
 * organization holds now (`readShownIssue`), by the newest word the page has: another repository's
 * issue under the key so far, the newest claims (`owners`) of the key's name or of the issue's
 * repository, or a refusal the session keeps that said another repository has the name
 * (`replaced`). The server refuses the drop (409 `neighbour_moved`), and every write that rests on
 * it is not sent (`refusal`).
 */
const replacedBeside = ({ cards, owners, replaced }: Projecting, write: OrgWrite) => {
  const target =
    write._tag === "Move"
      ? write.cardMove.target
      : write._tag === "Place"
        ? write.placement.target
        : undefined
  if (target?._tag !== "Between") return false
  return [target.afterKey, target.beforeKey].some((key) => {
    const seen = key === null ? undefined : seenAt(target, key)
    if (key === null || seen === undefined) return false
    const listed = cards.get(key)
    const owner = owners.byName.get(key.slice(key.indexOf("/") + 1, key.lastIndexOf("#")))
    return (
      (listed !== undefined && isAnswered(listed) && listed.repoId !== seen) ||
      (owner !== undefined && owner.repoId !== seen) ||
      owners.byRepo.get(seen)?.name === null ||
      nameRefused(replaced, fullNameOf(key), seen)
    )
  })
}

/** What an estimate names: no neighbour and no rank. */
const NOWHERE: MovePlacement = { after: null, before: null, at: null }

/** An issue a write writes or a page shows, under its key. */
type KeyedIssue = { readonly key: string } & IssueIdentity

/**
 * An issue as `Projecting.rankedBy` names it: by its identity (`identityOf`), or a new issue on its
 * way, which has none until the server answers it with its plan, by its key.
 */
const rankRef = (issue: KeyedIssue) =>
  issue.repoId === null ? `new ${issue.key}` : identityOf(issue)

/** `rankRef` of an issue a write moves or ranks, which has no identity while it is a new issue. */
const movingRef = ({ key, repoId, number }: { readonly key: string } & Partial<IssueIdentity>) =>
  repoId != null && number !== undefined ? identityOf({ repoId, number }) : `new ${key}`

/**
 * Whether the server gives `issue` a rank by a write that names `place`, as `placementRank` does:
 * beside a neighbour, at the rank it names, or after every plan for an issue without one so far,
 * by its identity (`rankedBy`), whatever key shows its plan. Without either, as at an end of a list
 * where no other issue is planned, the issue keeps the rank it has, which the write that gave it
 * that rank decided.
 */
const givesRank = (
  { rankedBy }: Pick<Projecting, "rankedBy">,
  issue: KeyedIssue,
  place: MovePlacement,
) =>
  place.after !== null ||
  place.before !== null ||
  place.at !== null ||
  !rankedBy.has(rankRef(issue))

/**
 * Records that `write` put `card` where it shows, under its key (`placedBy`): its column, when `by`
 * names it, and the rank, `write`'s when it `ranks`, and otherwise that of the write that gave the
 * issue the rank it keeps, by its identity (`rankedBy`), under whatever name that write showed it,
 * or whether it showed it at all. A write that ranks starts `kept` again; one that `keeps` the
 * rank at an end joins it.
 */
const placedAt = (
  { placedBy, rankedBy }: Projecting,
  card: ShownCard,
  write: OrgWrite,
  ranks: boolean,
  by: { readonly column?: OrgWrite; readonly keeps?: boolean },
) => {
  const ref = rankRef(card)
  if (ranks) rankedBy.set(ref, write)
  const rank = rankedBy.get(ref)
  const known = placedBy.get(card.key)
  const column = by.column ?? known?.column
  const kept = ranks ? [] : [...(known?.kept ?? []), ...(by.keeps === true ? [write] : [])]
  placedBy.set(card.key, {
    ...(column === undefined ? {} : { column }),
    ...(kept.length === 0 ? {} : { kept }),
    ...(rank == null ? {} : { rank }),
  })
}

/**
 * The plan of the issue that shows under `key`, with its rank, as the projection has it so far;
 * undefined without one.
 */
const rankedIn = ({ plans, cards }: Projecting, key: string | null) => {
  if (key === null) return null
  const card = cards.get(key)
  const plan = card === undefined ? undefined : plans.get(rankRef(card))?.plan
  return plan == null ? undefined : { key, rank: plan.rank }
}

/**
 * How the projection shows a write: where it puts its issue (`shows`); nowhere, as one on a board or
 * plan no read shows, or of an issue no read shows, which the server may still take (`nowhere`); or
 * nowhere since the server refuses it, by what the page knows (`refused`): then the page sends no
 * write that rests on it (`refusal`), so none of those shows either.
 */
type Shown = "shows" | "nowhere" | "refused"

/**
 * Puts `card` on every board and plan as the server's answer to `write`, a move or new issue, will
 * (`withCard`, `withBoardCard`): in its column, at its rank, which `write` gave it when `ranks`,
 * and an earlier write or a read otherwise (`placedAt`). Each drop's copy of the issue takes its
 * column and state (`moveCopies`); its plan is the issue's one plan (`neighbourOf`).
 */
const placeCard = (projecting: Projecting, card: ShownCard, write: OrgWrite, ranks: boolean) => {
  const { plans, cards, kept, boards, lists } = projecting
  plans.set(rankRef(card), { key: card.key, plan: card.plan })
  cards.set(card.key, card)
  moveCopies(kept, card)
  placedAt(projecting, card, write, ranks, { column: write, keeps: !ranks })
  for (const [id, board] of boards) boards.set(id, withCard(board, card))
  for (const [id, plan] of lists) lists.set(id, withBoardCard(plan, card))
}

/**
 * Every write's copies of `card`'s issue (`Projecting.kept`), at `card`'s status, in its column,
 * but not another repository's issue a copy has under its key. A copy's plan is the issue's one plan
 * (`neighbourOf`).
 */
const moveCopies = (
  kept: Projecting["kept"],
  card: Pick<ShownCard, "column" | "state" | "labels" | "closedAt"> & IssueIdentity,
) => {
  for (const each of kept.values()) {
    for (const [at, copy] of each) {
      if (!sameIssue(copy, card)) continue
      const { column, state, labels, closedAt } = card
      each.set(at, { ...copy, column, state, labels, closedAt })
    }
  }
}

/**
 * Whether `board` shows `column`. The server refuses a move or new issue to a column that the board
 * it names hides (409 column_hidden), so one that its board's settings no longer take shows nowhere
 * until the server answers, as one in a repository the board no longer reads does.
 */
const shownColumn = (board: ShownBoard, column: string) =>
  board.columns.find((each) => each.key === column)

const showsColumn = (board: ShownBoard, column: string) => shownColumn(board, column) !== undefined

/**
 * When the server closes an open card that a move of the member's to Done closes, as the projection
 * has it: when the move comes, after every read the page has, so no earlier than the start of any
 * window of closed issues a read's clock gives (`Projecting.closesFrom`), whatever earlier time the
 * page's clock gave the move (`madeAt`).
 */
const closesAt = ({ closesFrom }: Pick<Projecting, "closesFrom">, madeAt: string) =>
  new Date(Math.max(Date.parse(madeAt), closesFrom)).toISOString()

/**
 * A move, with its neighbours as the pages show them so far, ranked among every plan, and its
 * card placed on every board and plan: its column and plan from the move, the rest as the newest
 * read of it has it, and a card it closes closed when the server takes the move (`closesAt`).
 * The server checks only that the board's settings name the card's repository and show the column
 * it goes to, that the repository is not archived as the newest read of the card says, that the
 * card is in the column the request names, that Forgejo would remove each label the move removes
 * by its identifier, no other label (`removalRefuses`), and that each neighbour is in the column it
 * goes to, so
 * a move from a column the board hides since it was made goes too, and so does one beside an issue
 * of a repository the board no longer reads, which the move keeps when no read lists it
 * (`neighbourOf`), and one of a repository whose read on the page failed, which shows on every
 * other board that reads it (`withCard`). A move goes from the column its request names
 * (`sentFrom`): the one the member's last earlier move of the card puts it in, else the one the
 * member saw it in, or an Undo's or Retry's notice names. One whose card is in another column so
 * far shows nowhere: the server refuses it, as when someone moved or closed the card since and a
 * newer read shows it. `made` is the move as the member made it, which put the card there. Answers
 * how it shows (`Shown`): refused, so that no write that rests on it shows either, or nowhere, as
 * on a board no read shows. A card no read shows, as when its repository's listing failed, shows
 * nowhere, but the server finds it where it is, so the move is checked by the issue as the page
 * knows it (`Projecting.hidden`), and by the neighbours and the column the page shows, and puts
 * the issue where it goes for the writes after it (`Projecting.unseen`), in its plan
 * (`Projecting.plans`), in the drops' copies of it, and in the counts, so a drop beside it or at an
 * end of its column rests on it.
 */
const projectMove = (projecting: Projecting, write: MoveWrite, made: OrgWrite): Shown => {
  const { plans, boards, cards } = projecting
  const madeOn = boards.get(write.board)
  const { key, toColumn, target } = write.cardMove
  const card = cards.get(key)
  if (madeOn === undefined) return "nowhere"
  if (!namesRepo(madeOn.board, write.repo)) return "refused"
  const into = shownColumn(madeOn, toColumn)
  if (into === undefined) return "refused"
  // The server moves no issue of an archived repository (403), also one no read shows.
  const readOnlyReason = card?.readOnlyReason ?? null
  if (projecting.archived({ repoId: write.repoId, readOnlyReason })) return "refused"
  // An issue of another repository that took the name since: the server refuses the move.
  if (card !== undefined && isAnswered(card) && card.repoId !== write.repoId) return "refused"
  const unseen = card === undefined ? projecting.hidden(write) : undefined
  const moving = card ?? unseen
  // The worker finds the issue's column by its labels' names as it reads it, after every read the
  // views have (`columnNow`), whichever column the read the card came from had it in.
  if (moving !== undefined && sentFrom(write) !== columnNow(moving, projecting.labels)) {
    return "refused"
  }
  // The server finds an end of the column among every issue it lists there, one the board does not
  // show too.
  const hidden = projecting.unshownCards(madeOn)
  const place = moveNeighbours(
    [...madeOn.cards, ...hidden].map((each) => inColumnNow(projecting, each)),
    write.cardMove,
    (neighbour) => {
      const found =
        neighbourOf(projecting, made, target, neighbour) ??
        (target._tag === "End" ? hidden.find((each) => each.key === neighbour) : undefined)
      return found === undefined ? undefined : inColumnNow(projecting, found)
    },
  )
  const rank =
    place === undefined
      ? undefined
      : projectedRank(
          projecting,
          moving ?? { key, repoId: write.repoId, number: write.number },
          place,
        )
  if (place === undefined || rank === undefined) return "refused"
  // The worker takes the column's label by its key as it reads the board's layout, after every
  // read the views have, whichever label the board's read had under it (`labelsNamed`).
  const moveTarget = columnTarget(toColumn, projecting.labels)
  if (moveTarget === undefined) return "refused"
  if (moving !== undefined && removalRefuses(projecting, write, moving)) return "refused"
  const closing = closesAt(projecting, write.madeAt)
  if (card === undefined) {
    if (unseen === undefined) return "nowhere"
    const { column, labels, plan, state, closedAt } = movedCard(
      unseen,
      moveTarget,
      rank,
      closing,
      projecting.labels,
    )
    const moved = { ...unseen, column, labels, plan, state, closedAt }
    plans.set(rankRef(moved), { key, plan })
    projecting.unseen.set(identityOf(unseen), moved)
    moveCopies(projecting.kept, moved)
    return "nowhere"
  }
  const fields = { ...card, plan: plans.get(rankRef(card))?.plan ?? null }
  const moved = movedCard(fields, moveTarget, rank, closing, projecting.labels)
  placeCard(projecting, moved, made, givesRank(projecting, card, place))
  return "shows"
}

/**
 * A new issue, first in its column on the board it was made on as that board shows it so far,
 * ranked among every plan, or without a plan when no rank fits above the column's first planned
 * issue, as the server creates it then (`orderSaved: false`); in the sprint it was made in while
 * the board shows that sprint active so far or its plan lists it planned, as when the member's
 * start of it was refused, since the server puts it in a sprint that is not closed; and placed on
 * every board and plan under the key it shows with until the server answers. Answers how it
 * shows (`Shown`): refused in a repository the board's settings do not name or a column they hide
 * (409), or in a repository archived as the newest read says (403); nowhere on a board no read
 * shows.
 */
const projectCreate = (projecting: Projecting, write: CreateWrite): Shown => {
  const madeOn = projecting.boards.get(write.board)
  const { column, repo, title } = write
  if (madeOn === undefined) return "nowhere"
  const into = shownColumn(madeOn, column)
  if (!namesRepo(madeOn.board, repo) || into === undefined) return "refused"
  // The worker takes the column by its key as it reads the board's layout, after every read the
  // views have, and refuses one no label has the name of then (409 board_changed), as for a move
  // (`columnTarget`).
  if (columnTarget(column, projecting.labels) === undefined) return "refused"
  if (projecting.archived({ repoId: write.repoId, readOnlyReason: null })) return "refused"
  // The server puts it in the sprint the board showed while that sprint is not closed, and in the
  // backlog once it was closed or deleted. The board showed it active when the member made it, so
  // once the board no longer does, a read shows it ended, unless the member's start of it was
  // refused, which leaves it planned in its plan.
  const open =
    madeOn.sprint?.id === write.sprint ||
    projecting.lists.get(write.board)?.sprints.find((each) => each.id === write.sprint)?.state ===
      "planned"
  const sprint = write.sprint !== null && open ? write.sprint : null
  // A sprint the page knows is full so far gives it a backlog plan (`planSaved`), though it shows
  // in the sprint until the server answers.
  const list = projecting.lists.get(write.board)
  const saved = list && planLists(projecting.counted(write.board, list, true))
  if (sprint !== null && saved !== undefined && knownFull(saved, sprint)) {
    projecting.backlogged.add(write.key)
  }
  // The server finds the top of the column among every issue it lists there, one the board does not
  // show too.
  const hidden = projecting.unshownCards(madeOn)
  const top = plannedEnd(
    [...madeOn.cards, ...hidden].map((each) => inColumnNow(projecting, each)),
    column,
    "top",
  )
  const hiddenTop = hidden.find((each) => each.key === top)
  const before =
    hiddenTop?.plan == null
      ? rankedIn(projecting, top)
      : { key: hiddenTop.key, rank: hiddenTop.plan.rank }
  const rank =
    before === undefined
      ? undefined
      : projectedRank(projecting, { key: write.key }, { after: null, before, at: null })
  // With no rank above the column's first planned issue, the server still creates the issue, with
  // no plan (`orderSaved: false`).
  const plan: CardPlan | null =
    rank === undefined
      ? null
      : {
          rank,
          sprint,
          points: null,
          epic: null,
          listChanges: sprint === null ? 0 : 1,
          revision: 1,
        }
  const card: NewIssueCard = {
    key: write.key,
    repo,
    repoId: null,
    number: 0,
    title,
    url: "",
    state: "open",
    labels: createdStatus(column, projecting.labels).labels,
    assignees: [],
    milestone: null,
    author: { login: "", avatarUrl: "" },
    comments: 0,
    createdAt: write.madeAt,
    updatedAt: write.madeAt,
    closedAt: null,
    column,
    plan,
    readOnlyReason: null,
  }
  placeCard(projecting, card, write, plan !== null)
  return "shows"
}

/**
 * Puts the plan of `card` on every plan and board as the server's answer to `write` will
 * (`placedPlan`, `withCardPlan`), which `write` ranked when it `ranks`, and an earlier write or a
 * read otherwise (`placedAt`), which `write` kept at an end of a list when `keeps`.
 */
const placePlan = (
  projecting: Projecting,
  card: ShownCard,
  plan: CardPlan | null,
  write: OrgWrite,
  ranks: boolean,
  keeps: boolean,
) => {
  const { plans, cards, boards, lists } = projecting
  placedAt(projecting, card, write, ranks, { keeps })
  plans.set(rankRef(card), { key: card.key, plan })
  cards.set(card.key, { ...card, plan })
  for (const [id, list] of lists) lists.set(id, placedPlan(list, { key: card.key, plan }))
  for (const [id, board] of boards) boards.set(id, withCardPlan(board, card.key, plan))
}

/**
 * A placement, with an end of its list as the plan it was made on shows it so far and the
 * neighbours it names as the pages show them, ranked among every plan, and its plan placed on every
 * plan and board as the server's answer will be (`placePlan`). The server checks only that each
 * neighbour is in the list the issue goes to, whatever board reads its repository, so a drop beside
 * an issue of a repository the board no longer reads goes too, beside the issue as the placement
 * kept it when no read lists it (`neighbourOf`); one beside an issue shown in another list, or that
 * a newer read leaves out, shows nowhere, as the server refuses it. `made` is the placement as the
 * member made it, which ranked the issue there. It names the lists the member's writes before it
 * may leave the issue in (`placedFrom`), each as it ends so far (`endsAs`), as many as its request
 * names (`namedLists`), so one from another list than the issue is in so far on the plan it was
 * made on shows nowhere: the server refuses it, as it refuses one of an issue that is closed so
 * far, which a Retry may still name, one of an archived repository, one of a repository the plan's
 * settings no longer name, and one from another list into a sprint the page counts full by its
 * counts so far (`knownFull`, `Projecting.counted`). An issue its plan so far has in a sprint the
 * boards' facts show ended is in one of the lists that ending sends it to (`Projecting.ended`,
 * `endingSends`), a list change later, so one that names none of those, as one that names that
 * sprint alone, is refused too. A plan whose read of the issue's repository failed lists none of
 * its issues, so the issue as the other reads show it stands in there. Answers how it shows
 * (`Shown`); nowhere on a plan no read shows. An issue no read shows shows nowhere, but the server
 * finds it where it is, so the placement is checked by the issue as the page knows it
 * (`Projecting.hidden`), else as the member placed it, as for a move (`projectMove`), and an end of
 * its list counts every issue the server lists there, one the plan does not show too
 * (`Projecting.unshownItems`).
 */
const projectPlacement = (projecting: Projecting, write: PlaceWrite, made: PlaceWrite): Shown => {
  const { plans, cards, lists } = projecting
  const madeOn = lists.get(write.board)
  if (madeOn === undefined) return "nowhere"
  const { key, toSprint, target } = write.placement
  // The server refuses an issue of a repository the plan's settings no longer name (409 off_board).
  if (!namesRepo(madeOn.board, write.shown.repo)) return "refused"
  // The issue the member placed, which the key may no longer name, as once another repository took
  // the name of its own, which the claims say (`namedBy`). A plan whose read of its repository
  // failed lists none of its issues, which the server still places, so the issue as the other reads
  // show it stands in, though that plan still shows none of them.
  const shown = cards.get(key)
  const item =
    madeOn.items.find((each) => each.key === key && sameIssue(each, write.shown)) ??
    (shown !== undefined && sameIssue(shown, write.shown) && !readsRepo(madeOn, write.shown.repo)
      ? shown
      : undefined)
  // The server places no issue of an archived repository (403), also one no read shows.
  const readOnlyReason = item?.readOnlyReason ?? null
  if (projecting.archived({ repoId: write.shown.repoId, readOnlyReason })) return "refused"
  // An issue no read shows, as the page knows it, else as the member placed it.
  if (item === undefined && shown !== undefined) return "nowhere"
  const unseen = item === undefined ? projecting.hidden(write.shown, write.shown) : undefined
  const issue = item ?? unseen ?? write.shown
  // The server finds the neighbours and ends of the lists as it saved the writes so far, so a new
  // issue it puts in the backlog is there, though it shows in its sprint (`asSaved`), and among
  // every issue it lists, one the plan does not show too.
  const saved = projecting.counted(write.board, madeOn, true)
  const hidden = projecting.unshownItems(saved).map(projecting.asSaved)
  const beside = (neighbour: string) => {
    const card =
      neighbourOf(projecting, made, target, neighbour) ??
      (target._tag === "End" ? hidden.find((each) => each.key === neighbour) : undefined)
    return card === undefined ? undefined : projecting.asSaved(card)
  }
  const place = resolvePlace(
    hidden.length === 0 ? saved : { ...saved, items: [...saved.items, ...hidden] },
    write.placement,
    beside,
    issue,
  )
  // The server places no issue it read closed (409 issue_closed).
  const sentAt = projecting.sent.get(made)
  if (place === undefined || !mayHaveRead(issue, undefined).open) return "refused"
  // The request must name a list the issue may be in so far, as it finds it by when it was sent
  // (`foundIn`): where it is now first, past an end the page cannot tell one list of.
  const stays = planStays(issue.plan).flatMap((planned) => {
    const ended = planned.sprint === null ? undefined : projecting.ended.get(planned.sprint)
    const past =
      ended === undefined
        ? []
        : endingSends(ended, issue).flatMap(({ to }) =>
            endedIn(ended, issue.repoId === null ? null : identityOf(issue), planned, to),
          )
    return [...past, ...projecting.foundIn(issue, planned, sentAt)]
  })
  const named = namedLists(
    placedFrom(made, projecting.endsAs, projecting.answerLost, projecting.named),
  )
  const from = stays.find((stay) => named.some((list) => sameList(list, stay)))
  if (from === undefined) return "refused"
  // A sprint the page knows is full so far takes no issue from another list (400 sprint_full), by
  // its counts as the server counts them so far.
  const counted = planLists(saved)
  if (toSprint !== null && from.sprint !== toSprint && knownFull(counted, toSprint)) {
    return "refused"
  }
  const ranked = (neighbour: string | null) => {
    if (neighbour === null) return null
    const plan = beside(neighbour)?.plan
    return plan == null ? undefined : { key: neighbour, rank: plan.rank }
  }
  const after = ranked(place.afterKey)
  const before = ranked(place.beforeKey)
  if (after === undefined || before === undefined) return "refused"
  const between = { after, before, at: null }
  const rank = projectedRank(projecting, issue, between)
  if (rank === undefined) return "refused"
  const to = listMoved(from, toSprint)
  const plan = {
    rank,
    ...to,
    points: issue.plan?.points ?? null,
    epic: issue.plan?.epic ?? null,
    revision: (issue.plan?.revision ?? 0) + 1,
  }
  projecting.showing.set(made, { _tag: "saved", list: to })
  if (item === undefined) {
    plans.set(rankRef(issue), { key, plan })
    projecting.unseen.set(identityOf(issue), { ...(unseen ?? write.shown), plan })
    return "nowhere"
  }
  const ranks = givesRank(projecting, item, between)
  placePlan(projecting, cards.get(item.key) ?? item, plan, made, ranks, !ranks)
  return "shows"
}

/** The points an estimate sets, or the epic an epic choice sets; null for a clear. */
const fieldValue = (write: FieldWrite) => (write._tag === "Points" ? write.points : write.epic)

/**
 * Whether the estimate or epic choice `write` moves no issue, with `planned` whether its issue has
 * a plan as the writes before it leave it. Only a value for an issue without a plan moves it: the
 * server gives it its first, after every other.
 */
export const fieldMovesNone = (write: FieldWrite, planned: boolean) =>
  fieldValue(write) === null || planned

/**
 * The issue `write` gives a plan once the server saves it with its place, by its identity
 * (`identityOf`, as `rankRef` names it), whether or not any board or plan shows it: the issue it
 * writes (`writtenIssue`, as `sameWritten` finds it), which a placement and a
 * move, which the server ranks in its column, give one, and so does an estimate or epic choice of
 * a value. None for a clear, which gives no issue a plan, or a new issue on its way, which has no
 * identity until the server answers it with its plan (`OrgReads.known`).
 */
const plannedBy = (write: OrgWrite) => {
  if (isFieldWrite(write) && fieldValue(write) === null) return undefined
  const issue = writtenIssue(write)
  return issue === undefined ? undefined : identityOf(issue)
}

/**
 * An estimate or an epic choice, on every plan and board as the server's answer will be: the
 * issue's plan as the writes before it leave it, by its identity, with the estimate's points or the
 * chosen epic, or for an issue without a plan, a plan in the backlog ranked after every plan the
 * client knows, as the server ranks it after every plan of the organization. It shows where a page
 * shows the issue (`writtenShown`); one that no page shows still keeps that plan, which later writes
 * rank around and keep, and a drop beside the issue finds it by, whatever plan the drop's copy saw
 * it with (`neighbourOf`), and one no read shows takes the field where the page knows it to be
 * (`Projecting.hidden`), for the writes after it (`Projecting.unseen`), so one that gives it its
 * first plan puts it at the bottom of the backlog for them. Clearing the field of an issue without
 * a plan changes nothing. Answers how it shows (`Shown`): refused for an issue the newest read shows
 * archived.
 */
const projectField = (projecting: Projecting, write: FieldWrite): Shown => {
  const { plans } = projecting
  const ref = rankRef(write)
  // Another repository's issue under its key keeps its plan.
  const card = writtenShown(projecting, write)
  // The server plans no issue of an archived repository (403), also one no read shows.
  const copy = projecting.identities.get(write.key)
  const known = card ?? (copy !== undefined && sameIssue(copy, write) ? copy : undefined)
  const readOnlyReason = known?.readOnlyReason ?? null
  if (projecting.archived({ repoId: write.repoId, readOnlyReason })) return "refused"
  // An issue no read shows, as the page knows it, with its plan as the writes so far leave it.
  const unseen = card === undefined ? projecting.hidden(write) : undefined
  const plan = unseen === undefined ? (plans.get(ref)?.plan ?? null) : unseen.plan
  const value = fieldValue(write)
  if (plan === null && value === null) return "nowhere"
  // The issue keeps its rank, or without a plan gets its first, after every plan the client knows.
  const rank = projectedRank(projecting, write, NOWHERE)
  if (rank === undefined) return "nowhere"
  // The issue keeps its list at whatever count of list changes it may have there (`planStays`).
  const fields: CardPlan = {
    ...(plan ?? planList(null)),
    rank,
    points: write._tag === "Points" ? write.points : (plan?.points ?? null),
    epic: write._tag === "Epic" ? write.epic : (plan?.epic ?? null),
    revision: (plan?.revision ?? 0) + 1,
  }
  if (card !== undefined) {
    placePlan(projecting, card, fields, write, givesRank(projecting, write, NOWHERE), false)
    return "shows"
  }
  // It shows nowhere still; later writes, and drops beside it, rank around its plan, and find it
  // where it is.
  plans.set(ref, { key: write.key, plan: fields })
  if (unseen !== undefined) projecting.unseen.set(identityOf(unseen), { ...unseen, plan: fields })
  return "nowhere"
}

/**
 * A save of a board's settings, where the member made it among the writes: from then on the board
 * and its plan show by the settings it sends, as its answer will have them, and every issue as the
 * writes before it leave it goes where they place it. A save that names another version than the
 * board's settings so far changes nothing, since the server refuses it.
 */
const projectSave = (projecting: Projecting, request: UpdateBoardRequest) => {
  const { settings, cards, boards, lists } = projecting
  const known = settings.get(request.board)
  if (known === undefined || known.saved.version !== request.version) return
  const saved = {
    ...known.saved,
    name: request.name,
    repos: request.repos,
    unreadableRepos: request.dropUnreadable ? 0 : known.saved.unreadableRepos,
    columns: request.columns,
    hidden: request.hidden,
    version: request.version + 1,
  }
  const next = savedAs(known, saved, known.readAt)
  settings.set(request.board, next)
  const board = boards.get(request.board)
  if (board !== undefined) boards.set(request.board, withCards(boardWith(board, next), cards))
  const plan = lists.get(request.board)
  if (plan !== undefined) lists.set(request.board, withBoardCards(planWith(plan, next), cards))
}

/** `plan` with `sprints` as the sprints it counts only at least (`ShownPlan.undercounted`). */
const undercountedAs = (plan: ShownPlan, sprints: ReadonlyArray<number>): ShownPlan => {
  const { undercounted: _, ...counted } = plan
  return sprints.length === 0 ? counted : { ...counted, undercounted: sprints }
}

/** `plan` with `sprints` in place of its own, in the order the server answers them. */
const withSprints = (plan: ShownPlan, sprints: ReadonlyArray<Sprint>): ShownPlan => ({
  ...plan,
  sprints: [...sprints].sort(compareSprints),
})

/**
 * A write of a sprint, where the member made it among the writes, on the plan of its board as the
 * server's answer will be: a new sprint, planned at version 1 under its id below 0; a rename or
 * redate; a start, unless the plan shows another active sprint; a delete, which returns the
 * sprint's issues to the backlog on every plan and board, at their ranks, so a plan lists its
 * closed ones no more; or a close of the active sprint, which takes it off the plan and moves its
 * open issues to its rollover, a planned sprint the plan shows, or the backlog, and its closed ones
 * to the backlog, each at its rank. An issue is closed as the writes so far leave its card, so a
 * move into or out of Done before the close counts, and otherwise as the newest read has it, as the
 * server reads Forgejo after the writes before the close; its answer shows where each went. The
 * board and the plan then show by the active sprint it leaves the plan with (`showActiveOf`).
 * `project` shows no write the page knows the server refuses (`knownSprintRefusal`). A change that
 * names another version than the sprint's so far, as the member's writes before it leave it, of a
 * sprint whose record is behind the server's (`Projecting.behind`), or of a sprint that is not
 * there, changes nothing, as the server refuses it; but a deletion or close sent that may itself
 * have ended its sprint, which the facts show ended (`Projecting.selfEnded`), still sends its
 * issues where its answer will have them, a close into a rollover the plan shows open, as it may
 * have been planned when the close came, whichever read since shows it started, or into one that
 * ended since in a way the facts tell (`BoardFacts.endOf`), and none whose end they cannot tell.
 * Each issue it moves then goes on past each sprint end the facts tell, as that end sent it
 * (`pastEndedPlan`): a rollover deleted since returned it to the backlog, one list change on.
 */
const projectSprint = (projecting: Projecting, write: SprintWrite) => {
  const { lists, cards, plans } = projecting
  const plan = lists.get(write.board)
  if (plan === undefined) return
  if (write._tag === "SprintCreate") {
    const sprint: Sprint = {
      id: write.sprint,
      board: write.board,
      ...write.fields,
      state: "planned",
      version: 1,
      done: null,
    }
    lists.set(write.board, {
      ...withSprints(plan, [...plan.sprints, sprint]),
      unlisted: { ...plan.unlisted, [sprint.id]: 0 },
    })
    return
  }
  const known = plan.sprints.find(
    (sprint) =>
      sprint.id === write.sprint && sprint.version === write.version && sprint.state !== "closed",
  )
  const selfEnded = projecting.selfEnded.has(write)
  if (!selfEnded && (known === undefined || projecting.behind.has(known.id))) return
  const others = plan.sprints.filter((sprint) => sprint !== known)
  if (write._tag === "SprintUpdate") {
    if (known === undefined) return
    const changed = { ...known, ...write.fields, version: known.version + 1 }
    lists.set(write.board, withSprints(plan, [...others, changed]))
    return
  }
  if (write._tag === "SprintStart") {
    if (
      known === undefined ||
      known.state !== "planned" ||
      others.some((sprint) => sprint.state === "active")
    ) {
      return
    }
    const started = { ...known, state: "active" as const, version: known.version + 1 }
    lists.set(write.board, withSprints(plan, [...others, started]))
    return
  }
  if (write._tag === "SprintClose") {
    if (known !== undefined && known.state !== "active") return
    const into = others.find(
      (sprint) => sprint.id === write.rollover && (sprint.state === "planned" || selfEnded),
    )
    // A rollover that ended since sent the issues on where its end, as the facts tell it, sends
    // them (`pastEndedPlan`).
    const passed =
      selfEnded &&
      write.rollover !== null &&
      pastEndings(projecting.ended, null, OPEN_ISSUE, [{ sprint: write.rollover, listChanges: 0 }])
        .ends > 0
    if (write.rollover !== null && into === undefined && !passed) return
  }
  const rollover = write._tag === "SprintClose" ? write.rollover : null
  const { [write.sprint]: closedUnlisted, ...unlisted } = plan.unlisted
  // The sprint's issues the plan leaves out may roll over too, so the rollover holds at least the
  // issues it held.
  const kept = (plan.undercounted ?? []).filter((id) => id !== write.sprint)
  const unsure =
    rollover !== null &&
    Object.hasOwn(unlisted, rollover) &&
    (closedUnlisted !== 0 || plan.undercounted?.includes(write.sprint) === true)
      ? rollover
      : null
  const undercounted = unsure === null || kept.includes(unsure) ? kept : [...kept, unsure]
  lists.set(write.board, undercountedAs({ ...withSprints(plan, others), unlisted }, undercounted))
  const moves = new Map<string, InList>()
  projecting.ending.set(write, moves)
  /**
   * Where the write moves an issue of the sprint as its answer will have it (`endingSends`), with
   * its board reading the repositories the plan's settings name so far (`namesRepo`), under the
   * board's names: to the backlog wherever it may, as the server finishes a closed issue of one of
   * them, and else to its rollover, as an open issue, one the pages show nowhere among them. It
   * reads each of them again, so one whose read the plan failed is finished too, or the server
   * changes nothing.
   */
  const ending = endingOf(write, (repo) => (namesRepo(plan.board, repo) ? ALWAYS : NEVER))
  const movedTo = (issue: Pick<ShownCard, "state" | "repo"> | undefined) => {
    const sends = endingSends(ending, issue ?? OPEN_ISSUE)
    return sends.some(({ to }) => to === null) ? null : (sends[0]?.to ?? null)
  }
  // The card the pages show of each issue, by `rankRef`, under the one key it shows under, and the
  // last write's copy of each issue a drop kept, which is newer than every read that lists it and
  // takes each move of it (`placeCard`).
  const shownAs = new Map([...cards.values()].map((card) => [rankRef(card), card] as const))
  const keptAs = new Map(
    [...projecting.kept.values()].flatMap((copies) =>
      [...copies.values()].map((copy) => [rankRef(copy), copy] as const),
    ),
  )
  // The plans move as a drop's copy has the issue, else as the writes so far leave the card the
  // pages show, so a move into or out of Done before the close counts, else as the newest read has
  // it, never as another repository's issue that a read lists under its key.
  for (const [ref, { key, plan: itemPlan }] of plans) {
    if (itemPlan?.sprint !== write.sprint) continue
    const card = shownAs.get(ref)
    const read = projecting.identities.get(key)
    const issue =
      keptAs.get(ref) ?? card ?? (read !== undefined && rankRef(read) === ref ? read : undefined)
    const sent = { ...itemPlan, ...listMoved(itemPlan, movedTo(issue)) }
    // A new issue on its way has no identity the server's answer could name it by.
    const id = ref.startsWith("new ") ? null : ref
    if (id !== null) moves.set(id, planList(sent))
    // The answer has the issue where the write sent it, and the server then where each sprint end
    // the facts tell since sent it on.
    const moved = pastEndedPlan(projecting.ended, id, issue ?? OPEN_ISSUE, sent)
    plans.set(ref, { key, plan: moved })
    if (card === undefined) continue
    const returned = { ...card, plan: moved }
    cards.set(card.key, returned)
    for (const [id, list] of lists) lists.set(id, withBoardCard(list, returned))
    for (const [id, board] of projecting.boards) {
      projecting.boards.set(id, withCardPlan(board, card.key, moved))
    }
  }
}

/**
 * Shows the board `id` and its plan by the active sprint a write of a sprint on its way leaves the
 * plan with (`projectSprint`), by the board's clock (`showByFacts`), each issue so far where they
 * then show it.
 */
const showActiveOf = (projecting: Projecting, id: string) => {
  const plan = projecting.lists.get(id)
  if (plan === undefined) return
  const active = plan.sprints.find((sprint) => sprint.state === "active") ?? null
  const clock = projecting.windows.get(id)?.clock
  showByFacts(projecting, id, { clock, active }, projecting.cards)
}

/**
 * The issue `write` writes as the projection has it so far: under the key it names, or by its
 * identity under another (`writtenIssue`); undefined where none shows it, as before a new issue.
 */
const writtenShown = ({ cards }: Projecting, write: OrgWrite) => {
  const card = cards.get(writtenKey(write))
  const issue = writtenIssue(write)
  if (issue === undefined || (card?.repoId != null && sameIssue(card, issue))) return card
  for (const each of cards.values()) {
    if (each.repoId !== null && sameIssue(each, issue)) return each
  }
  return undefined
}

/**
 * What a term of the projection's conditions may name (`Needs`): a change of a board on its way,
 * saved or not, and a write of the member's whose outcome no read may tell yet (`UnsettledWrite`),
 * applied or not by the time a later write comes. That write applied or did not, once, only where
 * the server's check of it passed, and that one outcome decides both where its issues are and the
 * windows its sprint gives: each alternative it makes names it (`unsettledFrom`, `boardWindows`),
 * so two of opposite outcomes never hold together (`both`). No read or answer tells it later, so
 * `listedOn` drops it once it combined them (`settled`).
 */
type Outcome = ListsChange | UnsettledWrite

/** What the changes of boards on their way and the writes whose outcome no read may tell yet must do. */
type Maybe = Needs<Outcome>

/**
 * A sprint that may be a board's active one when a later write comes, or null for none, with what
 * the member's writes of sprints on their way must do for it to be so, each made before that write,
 * and those whose outcome no read may tell yet (`Outcome`): none when it may be so whatever they do.
 */
type MayBeActive = {
  readonly sprint: Sprint | null
  readonly by: ReadonlyArray<ChangeOutcome<Outcome>>
}

/**
 * No active sprint: the narrowest windows, which those of every sprint that may be active hold, so
 * no write needs to do anything for a list they give.
 */
const NO_ACTIVE: MayBeActive = { sprint: null, by: [] }

/**
 * What the page can tell, of a board, of the windows of closed issues the server will find an end
 * by when a later write comes, each no later than the server's, since the server's windows only
 * shrink as time passes: the clock of its facts (`BoardFacts`), and every sprint that may then be
 * its active one (`actives`), none among them, which the narrowest windows give whatever comes.
 * Those are the one its facts have active, and each a write of the member's on its way, or whose
 * outcome no read may tell yet and that may still apply (`OrgQueue.unsettled`, `mayStillApply`),
 * makes active or moves (`boardWindows`).
 */
type BoardWindows = {
  readonly clock: WindowClock | undefined
  readonly actives: ReadonlyArray<MayBeActive>
}

/** A board the page holds no read of, whose windows it cannot tell. */
const UNREAD: BoardWindows = { clock: undefined, actives: [NO_ACTIVE] }

/**
 * The later of two clocks, by each of its starts: every window by it starts no earlier than by
 * either (`planWindowStart`, `boardWindowAt`), and no later than by the server's clock when a later
 * write comes, since both reads were answered before.
 */
const laterClock = (a: WindowClock | undefined, b: WindowClock | undefined) =>
  a === undefined || b === undefined
    ? (a ?? b)
    : {
        doneSince: Math.max(a.doneSince, b.doneSince),
        sprintLimit: Math.max(a.sprintLimit, b.sprintLimit),
      }

/**
 * No later than the start of the window the server lists a board's sprints' closed issues by
 * (`planWindowStart`), should `active` be the board's active sprint when a later write comes, by
 * the board's clock; with no read of the board or its plan, any time.
 */
const planSinceIf = ({ clock }: BoardWindows, active: Sprint | null) =>
  clock === undefined ? Number.NEGATIVE_INFINITY : planWindowStart(clock, active)

/**
 * Whether Done may show `card`, a closed issue whose plan may have it in `sprint`, when a later
 * write comes, should `active` then be the board's active sprint (`boardWindowAt`,
 * `inBoardWindow`), by the board's clock (`BoardWindows`): always without a read of the board or
 * its plan, either of which tells the Done window.
 */
const doneMayShow = (
  clock: WindowClock | undefined,
  card: ShownCard,
  sprint: number | null,
  active: Sprint | null,
) =>
  clock === undefined || inBoardWindow({ ...card, plan: { sprint } }, boardWindowAt(clock, active))

/**
 * Whether `write`, a write of the member's whose outcome no read may tell yet, may still apply, as
 * the server decides it when it comes, by what the page knows now. A write of an existing sprint
 * applies only while the sprint is open at the version it names, so not once its board's facts
 * (`facts`) show it ended, whichever read says so, or the page knows the server passed that
 * version (`versionPassed`), by it or another write, since one it took shows in what the facts
 * learned of it and applies no more; and not once the page knows the server refuses it
 * (`knownSprintRefusal`), as a close whose rollover ended before its sprint did. A placement
 * applies only into an open sprint, so
 * not once the page knows its sprint ended (`BoardFacts.endedAt`) and a read since the end listed
 * the issue: one sent since, by when the latest read that listed it this session was sent
 * (`OrgReads.listed`), whether or not the cache still holds it, or one that itself shows the end
 * (`BoardFacts.listedEnded`). That read has the issue where every request of the placement left
 * it, and no later request moves it. Which lists and counts it takes the issue from is each place's
 * (`unsettledFrom`). A move may apply whatever column the card is in now, since it may have read
 * the card in the column it names before someone moved it, and writes its plan wherever it is; what
 * it writes of the card's column is `lostMoveLeaves`'. A move or placement on a board the page now knows is gone, sent before it knew
 * (`refusedAsGone`), may still apply after any read: the server opens its board once, before its
 * Forgejo writes and its plan's, and checks it no more, so one that opened the board before the
 * deletion writes whenever it comes.
 */
const mayStillApply = (
  facts: ReadonlyMap<string, BoardFacts>,
  listed: OrgReads["listed"],
  write: UnsettledWrite,
) => {
  if (write._tag === "Move") return true
  if (write._tag === "Place") {
    const target = write.placement.toSprint
    if (target === null) return true
    const board = [...facts.values()].find((each) => each.endedAt.has(target))
    const endedAt = board?.endedAt.get(target)
    if (endedAt === undefined) return true
    const issue = identityOf(write.shown)
    return !(
      (listed.get(issue) ?? 0) > endedAt || board?.listedEnded.get(target)?.has(issue) === true
    )
  }
  return !(
    facts.get(write.board)?.ended.has(write.sprint) === true ||
    versionPassed(facts, write, false) ||
    knownSprintRefusal(facts, write, ANSWER_LOST) !== undefined
  )
}

/**
 * `queue` with only those of the member's writes whose outcome no read may tell yet that may still
 * apply, by what `reads` tell now (`mayStillApply`, by the boards' `facts`): the writes the
 * projection takes to apply after any read (`Elsewhere`), and a placement made now takes to move
 * its issue after any read or answer (`Ahead.lost`, `PlaceWrite.lost`), whenever its request goes.
 */
export const stillUnsettled = <Q extends Pick<OrgQueue, "unsettled">>(
  reads: OrgReads,
  queue: Q,
  facts = everyBoardFacts(reads),
): Q => ({
  ...queue,
  unsettled: queue.unsettled.filter((write) => mayStillApply(facts, reads.listed, write)),
})

/**
 * Whether the page knows now that the server has passed the version `write`, a write of an existing
 * sprint, names, by the facts of its board (`facts`): their record of the sprint
 * (`BoardFacts.records`) is at a later version, or at that version or a later one and behind the
 * server's (`BoardFacts.behind`). The server refuses every write that names that version
 * (`knownSprintRefusal`, `SprintVersionPassed`). A write already `sent` passed that check on every
 * fact the page had when it
 * sent it, and the server may have taken it before any source the page learned of since, so it
 * changed nothing only where those facts cannot follow from the write itself, at the version it
 * names, and the server's writes after it (`BoardFacts.followsFrom`). A new sprint names no
 * version, so none has passed.
 */
const versionPassed = (
  facts: ReadonlyMap<string, BoardFacts>,
  write: SprintWrite,
  sent: boolean,
) => {
  if (write._tag === "SprintCreate") return false
  const board = facts.get(write.board)
  const record = board?.records.get(write.sprint)
  return (
    board !== undefined &&
    record !== undefined &&
    (record.version > write.version ||
      (board.behind.has(write.sprint) && record.version >= write.version)) &&
    !(sent && board.followsFrom(write))
  )
}

/** Why a write of a sprint on its way that names a version the server passed is never sent. */
const VERSION_PASSED = new SprintVersionPassed()

/**
 * Whether the server refuses a write that names a board, a move, new issue, placement, settings
 * save, write of a sprint, or deletion of the board, since the page knew that board gone (`goneAt`,
 * `KnownBoard.gone`) before it sent it (`sentAt`), or has not sent it yet (undefined): the server
 * deletes a board for good and gives its id to no other, so it answers every write on it that comes
 * after 404 `board_not_found`, and a write of a sprint of it `sprint_not_found`, since its sprints
 * went first or with it, which tells the page no more than that the board is gone. So the page
 * sends none of them, and takes 404 `board_not_found` as the server's answer to each (`sendTo`,
 * `BOARD_GONE`): no write sent after the page knew its board gone has an answer that may be lost, and
 * none is kept past the queue (`keepUnsettled`, `writesAhead`). One sent before the page knew may
 * have opened the board before the deletion, so its answer tells, and once lost it may still apply,
 * as any write whose answer was lost (`mayStillApply`). An estimate or epic choice names no board.
 */
export const refusedAsGone = (goneAt: number | null, sentAt: number | undefined) =>
  goneAt !== null && (sentAt ?? Number.POSITIVE_INFINITY) > goneAt

/** The server's answer to a write on a board the page knows is gone (`refusedAsGone`). */
export const boardGoneAnswer = () =>
  new RequestFailed("There is no such board", 404, "board_not_found")

const BOARD_GONE = boardGoneAnswer()

/** Whether the server refuses `write`, a write on its way, as its board is gone (`refusedAsGone`). */
const onBoardGone = (
  facts: ReadonlyMap<string, BoardFacts>,
  sent: OrgQueue["sent"],
  write: { readonly board: string } & (OrgWrite | ListsChange),
) => refusedAsGone(facts.get(write.board)?.goneAt ?? null, sent.get(write))

/** Why a close on its way whose rollover the page knows was not planned when it came is refused. */
const ROLLOVER_LEFT = new SprintRolloverLeft()

/**
 * When a write whose answer was lost was sent, as `knownSprintRefusal` takes it: before the page
 * knew its board gone, since the page sends no write after (`sendTo`), and before every other
 * source the page learned of since.
 */
const ANSWER_LOST = Number.NEGATIVE_INFINITY

/**
 * Why the page knows the server refuses `write`, a write of a sprint of the member's, by what it
 * knows now of the boards (`facts`), or undefined while the server may take it. `sentAt` says when
 * it was sent (`OrgQueue.sent`): undefined for one not sent yet, which comes after every source the
 * facts have, and `ANSWER_LOST` for one whose answer was lost. It decides by each check of the
 * server's that fails for good once it fails, whoever writes after: the board is gone
 * (`refusedAsGone`, `BOARD_GONE`); the server passed the version the write names
 * (`versionPassed`, `VERSION_PASSED`), as after a change, start, deletion, or close, which also
 * refuses a write of a sprint that ended; and a close's rollover was no planned sprint of its
 * board when the close came (`rolloverMayBePlanned`, `ROLLOVER_LEFT`). The server's other checks
 * of a sprint write may pass again before the write comes: a start finds another sprint of its
 * board active, which someone may end first, and a close finds its rollover full, which issues may
 * leave, so no fact tells that the server refuses a write by them, and `boardChecks` shows where a
 * start may be taken. Every reader takes it from here: the page never sends a write this refuses
 * (`sprintWrites`); one on its way changes nothing at its turn, no list, window, or sprint end
 * (`project`, `projectSprint`, `boardChecks`, `endedAs`), and no sprint a Retry would go into or
 * out of (`refusal`, `sprintNow`), and a write that rests on it is refused as on any write not
 * saved; and none whose answer was lost may still apply (`mayStillApply`).
 */
export const knownSprintRefusal = (
  facts: ReadonlyMap<string, BoardFacts>,
  write: SprintWrite,
  sentAt: number | undefined,
): Error | undefined => {
  const board = facts.get(write.board)
  if (refusedAsGone(board?.goneAt ?? null, sentAt)) return BOARD_GONE
  if (write._tag === "SprintCreate") return undefined
  const sent = sentAt !== undefined
  if (versionPassed(facts, write, sent)) return VERSION_PASSED
  return write._tag === "SprintClose" && !rolloverMayBePlanned(board, write, sent)
    ? ROLLOVER_LEFT
    : undefined
}

/**
 * An open sprint of a board as it may be when a later write comes (`boardWindows`): its name, days,
 * and the version the server would then have it at (`sprint`), whether it is active, and what the
 * member's writes of sprints on their way, and those whose outcome no read may tell yet, must do
 * for it to be so (`by`).
 */
type SprintRecord = {
  readonly sprint: Sprint
  readonly active: boolean
  readonly by: ReadonlyArray<ChangeOutcome<Outcome>>
}

/** A write of a sprint the server has, which names the version the member saw it at. */
type VersionedWrite = Exclude<SprintWrite, { readonly _tag: "SprintCreate" }>

/**
 * `record` as `write`, a write of the member's of its sprint, leaves it should the server take it,
 * which it does only while the sprint is at the version it names (`version`), and then at
 * the version after it, as every write it takes leaves the sprint: a start makes it active, a change
 * gives it its name and days, and a deletion or close leaves it active no more. Undefined at any
 * other version, which the server refuses.
 */
const written = (record: SprintRecord, write: VersionedWrite): SprintRecord | undefined => {
  if (record.sprint.id !== write.sprint || record.sprint.version !== write.version) return undefined
  const sprint = { ...record.sprint, version: write.version + 1 }
  return write._tag === "SprintStart"
    ? { ...record, sprint, active: true }
    : write._tag === "SprintUpdate"
      ? { ...record, sprint: { ...sprint, ...write.fields } }
      : { ...record, sprint, active: false }
}

/**
 * Whether the rollover `close` names may be a planned sprint of its board when the server's check
 * of it comes (`sprint-close-*.sql`), by what the page knows of the board (`facts`): a close into
 * the backlog names none, and a board the page knows nothing of says nothing. A rollover only
 * leaves planned, as it starts or ends. A close not sent yet comes after every source the facts
 * have, so not once they have it ended or active. One `sent`, on its way or whose answer was lost,
 * may have come before every source the page learned of since, while it was planned, but not once
 * the page knows the rollover ended before the close's own sprint did, should that one have
 * started, as it had to for the close (`BoardFacts.endedBefore`): no close into the rollover is
 * taken after it ended. `knownSprintRefusal` alone asks it: so one whose answer was lost may still
 * apply (`mayStillApply`), and one on its way whose sprint may have ended by it rolls over into a
 * rollover the plan shows open, which may have started since (`Projecting.selfEnded`).
 */
const rolloverMayBePlanned = (facts: BoardFacts | undefined, close: SprintClose, sent: boolean) => {
  const { rollover } = close
  if (rollover === null || facts === undefined) return true
  const record = facts.records.get(rollover)
  if (!facts.ended.has(rollover) && (record === undefined || record.state === "planned")) {
    return true
  }
  return sent && !facts.endedBefore(close.sprint).has(rollover)
}

/**
 * `records`, a board's (`boardWindows`), each that a write of the member's left kept only where the
 * server's check of the board's other sprints passes when it comes, one rule for each write, lost
 * or on its way: the page does not know the server refuses it (`refused`, by `knownSprintRefusal`,
 * as a close whose rollover is not planned), and a start finds no other sprint of the board active
 * (`sprint-start.sql`). The first drops every record such a write left. The second keeps each record a start made active once for each way the
 * other sprints' records leave them all not active, with what that takes, and not at all where none
 * does. A sprint's records part every way the writes of it may end, so it is not active exactly
 * where one of its records that is not active holds. Each is so once all the writes have come, and
 * a write made before one of them finds it as at its own turn (`atTurn`), so as once its deletion
 * or close ended another sprint first, should it come first.
 */
const boardChecks = (
  records: ReadonlyArray<SprintRecord>,
  refused: (write: SprintWrite) => boolean,
): ReadonlyArray<SprintRecord> => {
  // Every write a record took is a write of its sprint (`written`).
  const rolled = records.filter(({ by }) =>
    by.every(({ change, saved }) => !saved || !refused(change as SprintWrite)),
  )
  const notActive = new Map<number, Maybe>()
  for (const { sprint, active, by } of rolled) {
    const known = notActive.get(sprint.id) ?? NEVER
    notActive.set(sprint.id, active ? known : either<Outcome>(known, [by]))
  }
  return rolled.flatMap((record) => {
    const { sprint, active, by } = record
    const started = by.some(
      ({ change, saved }) =>
        saved && "_tag" in change && change._tag === "SprintStart" && change.sprint === sprint.id,
    )
    if (!active || !started) return [record]
    const others = [...notActive]
      .filter(([id]) => id !== sprint.id)
      .reduce<Maybe>((all, [, each]) => both(all, each), ALWAYS)
    return both<Outcome>([by], others).map((term) => ({ ...record, by: term }))
  })
}

/**
 * A key of `term` by each write it names, by its index in `ids`, the same for the same outcomes in
 * any order.
 */
const termKey = (ids: ReadonlyMap<Outcome, number>, term: ReadonlyArray<ChangeOutcome<Outcome>>) =>
  term
    .map(({ change, saved }) => `${ids.get(change)}${saved ? "+" : "-"}`)
    .sort()
    .join(" ")

/**
 * Each board's windows (`BoardWindows`) by its facts (`BoardFacts`) and the member's writes of
 * sprints, in the order made: each open sprint as its facts have it, and then as each on its way
 * (`onTheirWay`) leaves it should it be saved (`written`), or as before should it change nothing,
 * which it did should the sprint then be at another version than it names. Before and after each,
 * every write whose outcome no read may tell yet and that may still apply (`lost`) may apply to a
 * record at the version it names, once: where some do, each record has each of them not applied,
 * and, beside it, the record the one that applied leaves, at the next version, where none of the
 * others applies. Every record a write left holds only where the server's check of the board's
 * other sprints passes when it comes (`boardChecks`): a close's rollover is planned, and a start
 * finds no other sprint active. Each sprint that may be active is one of its board's actives, with
 * what those writes must do for it to be so, each once made before a later write. Also what each of
 * `lost`, and each on its way, needs to have been taken (`taken`): one of the records it left, with
 * what it took, none where the board's check failed in every one it left, or, where no record
 * reaches the version it names, which the page may not have seen, itself alone. A write the page
 * knows the server refuses (`refused`, `knownSprintRefusal`) leaves no record. Every reader of a
 * write of a sprint takes it from here: the windows, and where its issues go (`afterChange`,
 * `unsettledFrom`).
 */
const boardWindows = (
  facts: ReadonlyMap<string, BoardFacts>,
  onTheirWay: ReadonlyArray<SprintWrite>,
  lost: ReadonlyArray<UnsettledWrite>,
  refused: (write: SprintWrite) => boolean,
) => {
  const windows = new Map<string, BoardWindows>()
  const taken = new Map<UnsettledWrite | SprintWrite, Maybe>()
  const ids = new Map<Outcome, number>([...onTheirWay, ...lost].map((write, at) => [write, at]))
  const keyOf = (record: SprintRecord) =>
    JSON.stringify([record.sprint, record.active, termKey(ids, record.by)])
  for (const [id, board] of facts) {
    const { clock, active, sprints } = board
    const ofBoard = (write: UnsettledWrite | SprintWrite): write is VersionedWrite =>
      write._tag !== "Move" &&
      write._tag !== "Place" &&
      write._tag !== "SprintCreate" &&
      write.board === id
    const lostHere = lost.filter(ofBoard)
    const withLost = (records: ReadonlyArray<SprintRecord>) => {
      const known = new Map<string, SprintRecord>()
      const queue = [...records]
      for (const record of queue) {
        const taking = lostHere.flatMap((write) => {
          const after = written(record, write)
          return after === undefined ? [] : [{ write, after }]
        })
        const by = [
          ...record.by.filter(({ change }) => !taking.some(({ write }) => write === change)),
          ...taking.map(({ write }) => ({ change: write, saved: false })),
        ]
        const each = { ...record, by }
        if (known.has(keyOf(each))) continue
        known.set(keyOf(each), each)
        for (const { write, after } of taking) {
          queue.push({
            ...after,
            by: by.map((outcome) =>
              outcome.change === write ? { change: write, saved: true } : outcome,
            ),
          })
        }
      }
      return [...known.values()]
    }
    let records = withLost(
      sprints.map((sprint) => ({ sprint, active: sprint.id === active?.id, by: [] })),
    )
    for (const write of onTheirWay.filter(ofBoard)) {
      records = withLost(
        records.flatMap((each) => {
          if (each.sprint.id !== write.sprint) return [each]
          const saved = written(each, write)
          return [
            { ...each, by: [...each.by, { change: write, saved: false }] },
            ...(saved === undefined
              ? []
              : [{ ...saved, by: [...each.by, { change: write, saved: true }] }]),
          ]
        }),
      )
    }
    const kept = boardChecks(records, refused)
    const left = (write: VersionedWrite, among: ReadonlyArray<SprintRecord>) =>
      among.flatMap(({ by }) =>
        by.some(({ change, saved }) => change === write && saved) ? [by] : [],
      )
    for (const write of [...lostHere, ...onTheirWay.filter(ofBoard)]) {
      taken.set(
        write,
        left(write, records).length === 0
          ? onceChange(write, true)
          : left(write, kept).reduce<Maybe>((sum, term) => either(sum, [term]), NEVER),
      )
    }
    const actives = kept.flatMap(({ sprint, active: is, by }) => (is ? [{ sprint, by }] : []))
    windows.set(id, { clock, actives: [NO_ACTIVE, ...actives] })
  }
  return { windows, taken }
}

/**
 * The member's writes whose outcome no read may tell yet that may still apply (`mayStillApply`),
 * and so may apply after any read, whatever list a read shows their issues in: by issue identity
 * (`identityOf`), each move and placement of it, and by sprint, each deletion or close of it; and
 * what each needs to have applied (`applies`): for a write of a sprint, as the server's checks of
 * its board take it (`boardWindows`' `taken`), and for a move, itself alone. A placement names no
 * outcome (`unsettledFrom`).
 */
type Elsewhere = {
  readonly moves: ReadonlyMap<string, ReadonlyArray<MoveWrite>>
  readonly placements: ReadonlyMap<string, ReadonlyArray<UnsettledPlacement>>
  readonly endings: ReadonlyMap<number, ReadonlyArray<SprintEnd>>
  readonly applies: ReadonlyMap<Outcome, Maybe>
}

const elsewhereBy = (
  lost: ReadonlyArray<UnsettledWrite>,
  taken: ReadonlyMap<UnsettledWrite | SprintWrite, Maybe>,
): Elsewhere => {
  const moves = new Map<string, ReadonlyArray<MoveWrite>>()
  const placements = new Map<string, ReadonlyArray<UnsettledPlacement>>()
  const endings = new Map<number, ReadonlyArray<SprintEnd>>()
  const applies = new Map<Outcome, Maybe>()
  const add = <K, V>(by: Map<K, ReadonlyArray<V>>, key: K, write: V) => {
    by.set(key, [...(by.get(key) ?? []), write])
  }
  for (const write of lost) {
    if (write._tag === "Place") {
      add(placements, identityOf(write.shown), write)
      continue
    }
    applies.set(write, taken.get(write) ?? onceChange(write, true))
    if (write._tag === "Move") add(moves, identityOf(write), write)
    else if (endsSprint(write)) add(endings, write.sprint, write)
  }
  return { moves, placements, endings, applies }
}

/**
 * A place an issue may be in when a later write comes: its card there, by its column and whether
 * it is open or closed and since when, the list its plan has it in, the sprint or null for the
 * backlog, with the count of list changes the server has it at there (`InList`), which every write
 * that moves it to another list raises by one (`listMoved`), and what the member's changes of
 * boards on their way, and writes whose outcome no read may tell yet, must do for it to be there
 * (`Maybe`).
 */
type Place = { readonly card: ShownCard; readonly list: InList; readonly needs: Maybe }

/**
 * Where an issue may be as the writes and changes of boards so far leave it, a fold in the order
 * made: from where the reads have it, each change of a board maps each of its places by the card
 * it has there at that change's turn (`afterChange`), each write of it that shows by what the write
 * does (`project`), and after each, each unsettled write may apply (`withUnsettled`). `at` is how
 * many of the changes on their way (`OrgQueue.changing`) it has come through.
 */
type Places = { readonly places: ReadonlyArray<Place>; readonly at: number }

/** Where `place` is: its card's column, state, close, and column labels, and its list with its count. */
const whereOf = ({ card, list }: Place) =>
  JSON.stringify([
    card.column,
    card.state,
    card.closedAt,
    columnLabelsOf(card).map(({ id }) => id),
    list.sprint,
    list.listChanges,
  ])

/**
 * Whether the worker refuses a move into `target` of an issue of the repository `repoId` that it
 * reads at `read` before any write, since Forgejo would remove another label than one the move
 * removes, the one its identifier finds first among the labels the page knows now
 * (`misdirectedRemoval` of `knownLabels`; 403, `moveCard`). Labels the page knows not may take a
 * removal too, so the worker may refuse a move this takes.
 */
const misdirects = (
  facts: LabelFacts,
  repoId: number,
  read: IssueStatus,
  target: MoveTarget<CardLabel>,
) => misdirectedRemoval(read, target, knownLabels(read, repoId, facts)) !== undefined

/**
 * Whether the worker refuses `write`, a move, before any write, should it read `card`'s issue as
 * the page knows its labels now (`namedNow`, `columnTarget`, `misdirects`).
 */
const removalRefuses = (
  { labels }: Pick<Projecting, "labels">,
  write: MoveWrite,
  card: IssueStatus,
) => {
  const target = columnTarget(write.cardMove.toColumn, labels)
  return target !== undefined && misdirects(labels, write.repoId, namedNow(card, labels), target)
}

/**
 * Whether the server's check of the issue passes for `write`, a move or a deletion or close of a
 * sprint, should the issue be as `place` has it when the write comes, the one rule every reader
 * that applies such a write to a place keeps, lost or on its way (`unsettledFrom`, `writtenPlaces`,
 * `afterChange`): a move's card is in the column its request names (`sentFrom`) by its labels as
 * the newest facts have them (`columnNow`), and Forgejo would remove no other label than one it
 * removes (`removalRefuses`), and a deletion's
 * or close's issue is in its sprint, which it no longer is once an end of that sprint the page
 * knows moved it on, since a sprint ends once: a deletion takes no closed sprint
 * (`sprint-delete-1.sql`), and a close no ended one. A placement takes an issue where `landsIn`
 * says, and a move whose answer was lost one where `lostMoveLeaves` says. Where the check fails, the server leaves the issue there, which the write's own
 * lists hold should it be refused, so no later write takes the issue from a place the write left it
 * in only by applying where its check failed. What the write checks of the board's sprints is
 * `boardChecks`'.
 */
const takesIssue = (
  { labels }: Pick<Projecting, "labels">,
  write: MoveWrite | SprintEnd,
  { card, list }: Place,
) =>
  write._tag === "Move"
    ? columnNow(card, labels) === sentFrom(write) && !removalRefuses({ labels }, write, card)
    : list.sprint === write.sprint

/**
 * The lists a placement of the member's sent at `sentAt`, none while not sent, may find `card`'s
 * issue in when its request comes, should the views have the issue in `list`: the one rule by which
 * the views land a placement, lost or on its way (`landsIn`). An issue's places are its newest
 * read's or answer's own (`newestPlans`), a fact, and each one a sprint end the boards' facts know
 * moved it on to from the one before (`ends`, `pastEndings`' `chain`), the last of which the views
 * start it at (`afterEndings`). A request comes before an end only when it was sent while no source
 * the page learnt the end from had answered (`endedAt`, `BoardFacts.endedAt`): one sent since came
 * after it, and so did one not sent yet. One no source dated may follow any request sent. So the
 * request finds the issue in `list` while it came before every end that moved the issue on from
 * there, none when `list`'s sprint did not end, and, when `list` is one of its places, in each
 * earlier one on the same terms, never before the read's own, which no end moved it to: one the
 * request came before left it where the request put it, and one it came after where the end sent
 * it, a place the views hold too.
 */
const foundInBy =
  (
    ends: ReadonlyMap<number, Ending>,
    endedAt: ReadonlyMap<number, number>,
    own: (id: string) => ReadonlyArray<ReadonlyArray<InList>>,
  ) =>
  (card: ShownCard, list: InList, sentAt: number | undefined): ReadonlyArray<InList> => {
    const id = isAnswered(card) ? identityOf(card) : null
    const read = id === null ? [] : own(id)
    const at = read.findIndex((lists) => lists.some((each) => sameList(each, list)))
    const chain = at === -1 ? pastEndings(ends, id, card, [list]).chain : read
    const found: Array<InList> = []
    for (let step = chain.length - 1; step >= 0; step -= 1) {
      const sprint = chain[step]?.[0]?.sprint ?? null
      if (sprint !== null && ends.has(sprint)) {
        const learnt = endedAt.get(sprint) ?? Number.POSITIVE_INFINITY
        if (sentAt === undefined || learnt <= sentAt) break
      }
      if (step === Math.max(at, 0)) found.push(list)
      else if (step < at) found.push(...(chain[step] ?? []))
    }
    return found
  }

/**
 * When a placement of the member's was sent (`sentAt`), none while not sent, and, once its answer
 * was lost, when Forgejo had last closed its issue as the reads had it then
 * (`UnsettledPlacement.closedWhenSent`).
 */
type PlacementSent = {
  readonly sentAt: number | undefined
  readonly closedWhenSent?: string | null
}

/**
 * What a request of the member's whose outcome no read may tell yet had of its issue, besides how
 * the views have it now: when Forgejo had last closed it as the reads had it as the request was
 * sent, null for open or for an issue they had none of (`closedWhenSent`), and whether a read or
 * answer since had it closed (`closedSince`) or open (`openSince`) (`readSince`).
 */
type ReadSince = {
  readonly closedWhenSent: string | null
  readonly closedSince: boolean
  readonly openSince: boolean
}

/**
 * The statuses a read sent, or an answer that came, after `sentAt` had the issue `id` at
 * (`OrgReads.states`): each one a request sent then may have read it at, besides the one the page
 * knew as it went. None without `sentAt`, as for a saved close, which read its issues before its
 * answer came, while no read went.
 */
const statusesSince = (
  states: OrgReads["states"],
  id: string | undefined,
  sentAt: number | undefined,
): StatesSeen =>
  sentAt === undefined || id === undefined
    ? []
    : (states.get(id) ?? []).filter(({ at }) => at > sentAt)

/**
 * What a request of the member's sent at `sentAt`, whose outcome no read may tell yet, had of the
 * issue `id` (`ReadSince`), which the reads had closed at `closedWhenSent` as it went, null for
 * open: each read sent, and answer that came, after `sentAt` had the issue as it was at a moment
 * since (`OrgReads.states`). None counts without `sentAt`, as for a saved close, which read its
 * issues before its answer came, while no read went.
 */
const readSince = (
  { states }: Pick<Projecting, "states">,
  id: string | undefined,
  closedWhenSent: string | null,
  sentAt: number | undefined,
): ReadSince => {
  const since = statusesSince(states, id, sentAt)
  const had = (state: IssueStatus["state"]) => since.some((each) => each.state === state)
  return { closedWhenSent, closedSince: had("closed"), openSince: had("open") }
}

/**
 * Whether a request of the member's may have read its issue open, and closed, should the views
 * have it as `card` when the request comes: the one rule by which every reader of a write the
 * server checks the issue's state for when it reads it, and the rest when it writes, judges that
 * check. A placement places only an issue it read open (409 issue_closed, `landsIn`), checking its
 * lists against the plan as it writes (`foundIn`); a close finishes only an issue it read closed,
 * and rolls the others over, also one it could not read, whichever it is now (`endingSends`). A
 * request not sent yet, or on its way, reads the issue as the views have it (`since` undefined),
 * since nothing the page learns comes while one is on its way. One whose answer was lost may have
 * read it at any moment since it was sent (`ReadSince`): closed when the reads had it closed as it
 * went or a read or answer since had it closed, and open when one since had it open, or unless the
 * issue is still closed at the close the reads had as it went, since Forgejo dates each close anew,
 * so the issue was closed at every moment between. An issue it read open and someone closed since
 * is in the request's list closed, which a sprint lists by its window as any closed issue.
 */
const mayHaveRead = (
  card: Pick<ShownCard, "state"> & { readonly closedAt?: ShownCard["closedAt"] },
  since: ReadSince | undefined,
) => ({
  open:
    card.state === "open" ||
    (since !== undefined &&
      (since.openSince || since.closedWhenSent === null || card.closedAt !== since.closedWhenSent)),
  closed:
    card.state === "closed" ||
    (since !== undefined && (since.closedSince || since.closedWhenSent !== null)),
})

/**
 * What `write`, a close of the member's whose outcome no read may tell yet, had of the issue `id`
 * (`readSince`, `OrgQueue.closedWhenSent`), and undefined for a write that kept none, a deletion,
 * which reads no issue.
 */
const closedWhenSentOf = (
  projecting: Pick<Projecting, "closedWhenSent" | "states">,
  write: UnsettledWrite,
  id: string | undefined,
) => {
  const sent = projecting.closedWhenSent.get(write)
  if (sent === undefined) return undefined
  const closed = id === undefined ? null : (sent.closed.get(id) ?? null)
  return readSince(projecting, id, closed, sent.sentAt)
}

/**
 * The lists `named`, the lists a placement of the member's `sent` names, puts `card`'s issue in,
 * `toSprint`'s, should the views have it in `list` when the request comes: the server takes an
 * issue it read open (`mayHaveRead`) from a list the request named, at that count, while the issue
 * is there (`foundIn`), and puts it in its list one list change on from that one (`listMoved`).
 */
const landsIn = (
  projecting: Projecting,
  named: ReadonlyArray<InList>,
  toSprint: number | null,
  { card, list }: Pick<Place, "card" | "list">,
  sent: PlacementSent,
) => {
  const since =
    sent.closedWhenSent === undefined
      ? undefined
      : readSince(
          projecting,
          isAnswered(card) ? identityOf(card) : undefined,
          sent.closedWhenSent,
          sent.sentAt,
        )
  if (!mayHaveRead(card, since).open) return []
  const found = projecting.foundIn(card, list, sent.sentAt)
  return named
    .filter((each) => found.some((now) => sameList(now, each)))
    .map((each) => listMoved(each, toSprint))
}

/**
 * The cards a move of the member's whose answer was lost may leave `place`'s card as, besides as
 * it is, should it come when the views have the issue there: at each status `lostMoveStatuses`
 * says it may still write the issue to from there. The server checks that the card is in the
 * column the request names (`sentFrom`) as it reads the issue, and then writes Forgejo by what that
 * read had, one write at a time, checking only the repository's name again. The request may have
 * read the issue at any moment since it was sent: at the status the page knew as it went
 * (`MoveAsSent.status`), or one a read sent or answer that came since had (`statusesSince`), each
 * as it had its labels and as the newest facts name them (`namedNow`), since a label may have been
 * renamed into or out of the status scope before the request read it, where that status is in that
 * column (`statusColumn`), and its writes may find the issue at any of them. Both namings may
 * remove a label the worker did not read as a column's, so a drop may rest on a status the server
 * never left, never miss one. Where the page knows of none there, as when an earlier move on its way showed the card
 * there, it takes the read that writes the most: one with every column label the card has now
 * after that column's. The organization's label of each column is each its key may stand for since
 * the move went (`labelsNamed`), or each the page cannot tell it from (`columnLabelsMaybe`). A
 * read where the worker refuses the move before any write, as Forgejo would remove another label
 * than one the move removes by the labels the page knows, writes nothing, so when every read is so,
 * the move left the issue where it was (`lostMoveStatuses`). A move within its column writes only
 * the plan, which changes no card.
 */
const lostMoveLeaves = (
  projecting: Projecting,
  move: MoveWrite,
  { card }: Place,
): Array<ShownCard> => {
  const { toColumn } = move.cardMove
  const from = sentFrom(move)
  if (from === toColumn) return []
  const asSent = projecting.movesAsSent.get(move)
  const id = isAnswered(card) ? identityOf(card) : undefined
  const seen = [
    ...(asSent?.status == null ? [] : [asSent.status]),
    ...statusesSince(projecting.states, id, asSent?.sentAt),
  ].flatMap((status): ReadonlyArray<IssueStatus> => {
    const now = namedNow(status, projecting.labels)
    return now === status ? [status] : [status, now]
  })
  const known = seen.filter((read) => statusColumn(read) === from)
  const reads: ReadonlyArray<IssueStatus> =
    known.length > 0
      ? known
      : from === "done"
        ? [{ state: "closed", labels: card.labels }]
        : from === "todo"
          ? [{ state: "open", labels: chipLabels(card.labels) }]
          : columnLabelsMaybe(from, projecting.labels, asSent?.sentAt, [card]).map((label) => ({
              state: "open",
              labels: [label, ...card.labels.filter((each) => !sameLabel(each, label))],
            }))
  const labels = [
    ...(asSent?.label == null ? [] : [asSent.label]),
    ...columnLabelsMaybe(toColumn, projecting.labels, asSent?.sentAt, [card, ...seen]),
  ]
  const targets = moveTargets(
    toColumn,
    labels
      .filter((label, at) => labels.findIndex((each) => sameLabel(each, label)) === at)
      .flatMap((label) => namesSince(label, projecting.labels, asSent?.sentAt)),
  )
  const closes = closesAt(projecting, move.madeAt)
  return lostMoveStatuses(
    reads,
    targets,
    card,
    seen,
    projecting.labels,
    asSent?.sentAt,
    move.repoId,
  ).map((status) => withStatus(card, status, closes))
}

/**
 * What the page knows of each label (`LabelFacts`): the layout of every board's and plan's read
 * this session (`OrgReads.layouts`) and of those cached, each column label of each status a read or
 * answer had an issue at (`OrgReads.states`), and the labels of each repository's options
 * (`OrgReads.options`).
 */
export const labelFactsFrom = ({
  layouts = [],
  boards,
  plans,
  states,
  options,
}: Pick<OrgReads, "layouts" | "boards" | "plans" | "states" | "options">) =>
  labelFactsOf(
    [
      ...[...boards.values()].map(({ data, readAt }) => layoutOf(data.allColumns, readAt)),
      ...[...plans.values()].map(({ data, readAt }) => layoutOf(data.columns, readAt)),
    ].reduce(withLayoutSeen, layouts),
    [...states].flatMap(([id, seen]) =>
      seen.map((status) => ({ ...status, repoId: repoIdOf(id) })),
    ),
    options,
  )

/**
 * The places the unsettled writes of the member's (`Elsewhere`) may send the issue to from `place`,
 * and only where the server's checks of the write may pass: each it makes as it writes by the
 * issue as that place has it (`takesIssue`), and each it makes as it reads the issue by any moment
 * since the request was sent, which fails only where the page knows it failed at every such
 * moment (`mayHaveRead`): a move where `lostMoveLeaves` says; a placement only of an issue it may
 * have read open in one of the lists its request named, at the count of list changes it named
 * there (`UnsettledPlacement.sent`), where it finds the issue by when it was sent (`landsIn`),
 * which it puts in its list one list change on from the list it named; and a deletion or close of
 * the place's sprint where it sends the issue as it may have read it, open or closed
 * (`readSince`), with its board reading any repository, since the page keeps no
 * settings from when it came (`endingSends`). Each that moves the issue to another list counts one list
 * change more (`listMoved`), as the server does. Each applies once, so a move or a deletion or
 * close only where the place's condition has it not applied yet, and the place it reaches has it
 * applied, with what it needs to (`Elsewhere.applies`). A placement names no outcome: the count it
 * raises keeps it from the lists it named, and a list the issue reaches at a later count it named
 * is one the writes before it may have left the issue in (`placedFrom`), where it may apply once.
 * Tracking which placements applied would take every order of them, exponentially many. A sprint
 * the boards' facts show ended sent its issues where its ending, as they tell it, sends the issue as
 * the place has it (`Projecting.ended`, `endingSends`), a list change later.
 */
const unsettledFrom = (projecting: Projecting, place: Place): Array<Place> => {
  const { card, list, needs } = place
  const { elsewhere, ended } = projecting
  const ref = isAnswered(card) ? identityOf(card) : undefined
  const applying = (write: UnsettledWrite, sent: Maybe = ALWAYS): Maybe => {
    const before = needs.flatMap((term) =>
      term.some(({ change, saved }) => change === write && saved)
        ? []
        : [term.filter(({ change }) => change !== write)],
    )
    return both(both(before, elsewhere.applies.get(write) ?? onceChange(write, true)), sent)
  }
  const by = (
    write: UnsettledWrite,
    moved: ShownCard,
    to: InList,
    sent: Maybe = ALWAYS,
  ): Array<Place> => {
    const after = applying(write, sent)
    return after.length === 0 ? [] : [{ card: moved, list: to, needs: after }]
  }
  const moves = (ref === undefined ? undefined : elsewhere.moves.get(ref)) ?? []
  const placements = (ref === undefined ? undefined : elsewhere.placements.get(ref)) ?? []
  const endings = (list.sprint === null ? undefined : elsewhere.endings.get(list.sprint)) ?? []
  const endedAs = list.sprint === null ? undefined : ended.get(list.sprint)
  return [
    ...moves.flatMap((move) => {
      const after = applying(move)
      return after.length === 0
        ? []
        : lostMoveLeaves(projecting, move, place).map((moved) => ({
            card: moved,
            list,
            needs: after,
          }))
    }),
    ...placements.flatMap((placement) =>
      landsIn(projecting, placement.sent, placement.placement.toSprint, place, placement).map(
        (to) => ({ card, list: to, needs }),
      ),
    ),
    ...endings.flatMap((ending) =>
      takesIssue(projecting, ending, place)
        ? endingSends(
            endingOf(ending, MAY_READ_ANY),
            card,
            closedWhenSentOf(projecting, ending, ref),
          ).flatMap(({ to, needs: sent }) => by(ending, card, listMoved(list, to), sent))
        : [],
    ),
    ...(endedAs === undefined
      ? []
      : endingSends(endedAs, card).flatMap(({ to, needs: sent }) => {
          const after = both(needs, sent)
          return after.length === 0
            ? []
            : endedIn(endedAs, ref ?? null, list, to).map((stay) => ({
                card,
                list: stay,
                needs: after,
              }))
        })),
  ]
}

/**
 * `places` with every place the unsettled writes of the member's may send the issue to from one of
 * them (`unsettledFrom`), and from those in turn, each beside the place it leaves, which stays as
 * it was, whatever the changes of boards do, since each may apply before or after any of them;
 * each two of one card and list as one, there when either is (`either`). The search goes on from a
 * place only with the terms it adds where it is: a term holds only when one it contains does, and
 * every place a write sends that one to it sends the shorter one to, under a term the other's
 * contains, or nowhere only where the other goes nowhere too. A term once contained stays so, as
 * `either` only shortens or drops terms, so each term goes on at most once, and the search ends.
 */
const withUnsettled = (projecting: Projecting, places: ReadonlyArray<Place>) => {
  const byWhere = new Map<string, Place>()
  const reached = [...places]
  for (const place of reached) {
    const where = whereOf(place)
    const known = byWhere.get(where)
    const needs = known === undefined ? place.needs : either(known.needs, place.needs)
    byWhere.set(where, { ...(known ?? place), needs })
    const added = needs.filter((term) => known?.needs.includes(term) !== true)
    if (added.length > 0) reached.push(...unsettledFrom(projecting, { ...place, needs: added }))
  }
  return [...byWhere.values()]
}

/**
 * `places` once `change`, a change of a board on its way, came: a deletion or close of a place's
 * sprint (`takesIssue`) leaves the issue there should it change nothing, and sends it where it
 * sends the card the issue has there should the server take it (`endingSends`), so by the issue's
 * state at that change's turn and whether its board reads the issue's repository then
 * (`Projecting.closingReads`), a list change later, as the server's checks of the board take it
 * (`Projecting.taken`); any other change moves no issue. Each unsettled write may then apply
 * (`withUnsettled`).
 */
const afterChange = (projecting: Projecting, places: ReadonlyArray<Place>, change: BoardChange) => {
  if (change._tag !== "Sprint" || !endsSprint(change.write)) return places
  const ending = change.write
  const taken = projecting.taken.get(ending) ?? onceChange(ending, true)
  const sends = endingOf(ending, projecting.closingReads.get(ending) ?? MAY_READ_ANY)
  return withUnsettled(
    projecting,
    places.flatMap((place) =>
      !takesIssue(projecting, ending, place)
        ? [place]
        : [
            { ...place, needs: both(place.needs, onceChange(ending, false)) },
            ...endingSends(sends, place.card).flatMap(({ to, needs: sent }) => {
              const needs = both(both(place.needs, taken), sent)
              return needs.length === 0
                ? []
                : [{ ...place, list: listMoved(place.list, to), needs }]
            }),
          ],
    ),
  )
}

/** `places` once each of `changes` came, in the order made (`afterChange`). */
const afterChanges = (
  projecting: Projecting,
  places: ReadonlyArray<Place>,
  changes: ReadonlyArray<BoardChange>,
) => changes.reduce((each, change) => afterChange(projecting, each, change), places)

/**
 * `card` where `plan`, by default its own, has it, at each count of list changes it may have there
 * (`planStays`), there whatever the changes of boards do.
 */
const placesOf = (card: ShownCard, plan: CountedPlan | null = card.plan): ReadonlyArray<Place> =>
  planStays(plan).map((list) => ({ card, list, needs: ALWAYS }))

/**
 * The places `card`'s issue may be in once the first `changed` changes of boards on their way came,
 * as the writes so far leave it (`Places`), which it keeps: from where the last write of it so far
 * that shows left it, else from where the reads have it (`Projecting.start`), else, for an issue no
 * read shows, from where it shows now, each change since in turn.
 */
const placesNow = (projecting: Projecting, card: ShownCard, changed: number) => {
  const ref = rankRef(card)
  const read = projecting.start.get(ref)
  const known = projecting.places.get(ref) ?? {
    places: withUnsettled(projecting, read ?? placesOf(card)),
    at: read === undefined ? changed : 0,
  }
  const places = afterChanges(
    projecting,
    known.places,
    projecting.changing.slice(known.at, changed),
  )
  projecting.places.set(ref, { places, at: changed })
  return places
}

/**
 * The places of the issue of `write`, a write of it that shows, as it leaves them should the server
 * save it, from those just before it (`before`), now that it shows as `after`: a new issue is in
 * the list it goes to; a placement, which `made` is as the member made it, and a move take the
 * issue only from a place the server's check of it passes in, as an unsettled one does
 * (`unsettledFrom`): a placement an open issue in one of the lists it names, at the count of list
 * changes it names there (`Projecting.named`), where it finds the issue by when it was sent
 * (`landsIn`), which it puts in its list, a list change later when that is another one
 * (`listMoved`), and a move (`takesIssue`) a card in the column its
 * request names (`sentFrom`), which it puts in its column; and an estimate or epic choice moves it
 * nowhere.
 * Should the server refuse the write, the issue stays where it was just before, which its own lists
 * hold (`OrgViews.listedIn`). Each unsettled write may then apply.
 */
const writtenPlaces = (
  projecting: Projecting,
  write: OrgWrite,
  made: OrgWrite,
  before: ReadonlyArray<Place>,
  after: ShownCard,
) => {
  if (write._tag === "Create") return withUnsettled(projecting, placesOf(after))
  if (write._tag === "Place" && made._tag === "Place") {
    const named = namedLists(projecting.named.get(made) ?? [])
    const sentAt = projecting.sent.get(made)
    return withUnsettled(
      projecting,
      before.flatMap((place) =>
        landsIn(projecting, named, write.placement.toSprint, place, { sentAt }).map((list) => ({
          ...place,
          list,
        })),
      ),
    )
  }
  return write._tag === "Move"
    ? withUnsettled(
        projecting,
        before.flatMap((place) =>
          takesIssue(projecting, write, place) ? [{ ...place, card: after }] : [],
        ),
      )
    : before
}

/**
 * Whether each board reads a repository when a later write comes, by its id, with what the saves
 * of its settings on their way must do for it (`Needs`): it reads one by its settings before them
 * (`before`) should none be saved, and by the last saved of them otherwise, in the order made, so a
 * save brings a repository once saved and takes one away once it changed nothing.
 */
const repoReads = (before: ReadonlyMap<string, Settings>, changing: ReadonlyArray<BoardChange>) => {
  const names = (repos: ReadonlyArray<string>, repo: string) =>
    repos.some((each) => each.toLowerCase() === repo.toLowerCase())
  const reads = new Map<string, (repo: string) => Needs>()
  for (const [id, { saved }] of before) {
    const saves = changing.flatMap((change) =>
      change._tag === "Settings" && change.request.board === id ? [change.request] : [],
    )
    reads.set(id, (repo) =>
      saves.reduce(
        (needs, save) =>
          either(
            both(needs, onceChange(save, false)),
            names(save.repos, repo) ? onceChange(save, true) : NEVER,
          ),
        names(saved.repos, repo) ? ALWAYS : NEVER,
      ),
    )
  }
  return reads
}

/**
 * `needs` whatever each write whose outcome no read may tell yet did (`Elsewhere.applies`): no
 * later read or answer tells whether it applied by the time a later write comes, so what may hold
 * should it have, or should it not, may hold.
 */
const settled = ({ elsewhere }: Projecting, needs: Maybe): Needs =>
  needs
    .map((term) =>
      term.filter((outcome): outcome is ChangeOutcome => !elsewhere.applies.has(outcome.change)),
    )
    .reduce<Needs>((sum, term) => either(sum, [term]), NEVER)

/**
 * The lists an issue may be in when a later write comes, by `listOn` (`ListedIn`), each with what
 * the member's changes of boards on their way must do for it to be there, each once made before
 * that write (`Needs`), from the places it may be in then (`Place`): in each, its card's column, and
 * its sprint or the backlog, on every board whose settings may read its repository (`repoReads`),
 * whether or not a read of the board lists it, as the server finds an end among every issue of the
 * board's repositories. A column holds the card whatever its plan. The backlog holds only open
 * issues. Done holds a closed one that a window it may then have shows (`doneMayShow`), and a
 * sprint one closed since the earliest its plan's window may then start (`planSinceIf`), each by a
 * sprint that may then be active (`BoardWindows`), and only where the place and the window agree on
 * how each write whose outcome no read may tell yet ended (`both`), which is then dropped
 * (`settled`). What holds whatever those changes do is so as the reads have it, never as the
 * projection shows them so far.
 */
const listedOn = (projecting: Projecting, places: ReadonlyArray<Place>): ListedIn => {
  const { reposRead, windows } = projecting
  const listed = new Map<string, Needs>()
  const add = (list: string, needs: Maybe) => {
    const known = settled(projecting, needs)
    if (known.length > 0) listed.set(list, either(listed.get(list) ?? NEVER, known))
  }
  const [first] = places
  if (first === undefined) return listed
  for (const [id, reads] of reposRead) {
    const onBoard = reads(first.card.repo)
    if (onBoard.length === 0) continue
    const board = windows.get(id) ?? UNREAD
    for (const { card, list, needs } of places) {
      const { sprint } = list
      const column = listOn(id, { column: columnNow(card, projecting.labels) })
      if (card.state !== "closed") {
        add(column, onBoard)
        add(listOn(id, { sprint }), both<Outcome>(onBoard, needs))
        continue
      }
      for (const { sprint: active, by } of board.actives) {
        const shown = both(both<Outcome>(onBoard, needs), [by])
        if (doneMayShow(board.clock, card, sprint, active)) add(column, shown)
        if (sprint === null || !listedSince(card, planSinceIf(board, active))) continue
        add(listOn(id, { sprint }), shown)
      }
    }
  }
  return listed
}

/** The lists of `a` and `b` together, each with what any of them needs (`ListedIn`). */
const bothListed = (a: ListedIn, b: ListedIn): ListedIn => {
  const both = new Map(a)
  for (const [list, by] of b) both.set(list, either(both.get(list) ?? [], by))
  return both
}

/**
 * What the page knows of a board, from both of its reads and everything the session knows of its
 * sprints (`KnownSprint`): the later clock of the two reads (`laterClock`), which each read answers
 * (`Board.closedSince` and `Plan.doneSince`, with their `sprintLimit`), so either read alone tells
 * every window, since the server's windows only shrink as time passes; each sprint at the newest
 * version a read or the session has of it (`KnownSprint.sprint`), whichever source answered it, as
 * History's of a sprint its plan's read lists at an older one, any state (`records`), and active,
 * at a version the page does not have, once the session knows it started while that record has it
 * planned; each whose record is so behind the server's, or open while the session knows it ended
 * (`behind`, `recordBehind`), so no write at that version shows or is sent (`versionPassed`), as
 * the server refuses it; the active
 * sprint, of those that have not ended: the one the read sent later shows, else the other's, else
 * the one the session knew started latest, as History's; each sprint that ended, closed or
 * deleted, with when the page first knew of it (`ended`): each the session knows ended
 * (`withSprintsSaid`), and of the sprints the reads show active each not taken, since the server
 * has one, and of the first, when the page first knew it did (`endedAt`), so a read sent since
 * reached the server after it ended; of each sprint, those the page knows ended before it did,
 * should it have started (`endedBefore`, `endedBeforeOf`), the issues a read that itself shows it
 * ended listed (`listedEnded`, `KnownSprint.listedEnded`), how it ended, once the facts tell
 * (`endOf`, `KnownEnd`), whether what they know of it may follow from a write of the member's of
 * it, taken at the version it names (`followsFrom`): each write of a sprint raises its version by
 * one, a start makes it active, a close closed for good, and a deletion leaves no version, so a
 * close only at the next version closed, a deletion at none past it, nor once it closed or started
 * from planned, a start at none past it planned and at the next one only active, and a change at
 * the next version only with its name and days and the state it had, not closed, by what every
 * source named of it at each version (`KnownSprint.said`) and each cached read's record, as each
 * answered it, not as the session takes it behind; and the answer to the member's saved deletion
 * or close of it (`answers`, `KnownSprint.answer`), and those the server answered it has none of
 * (`gone`, `KnownSprint.gone`); when the page first knew the board gone (`goneAt`,
 * `KnownBoard.gone`), null while it does not; every sprint of
 * it the page knows of by any source (`known`); of each that ended, the lowest id of a sprint the
 * page knows was made after it ended, of any board (`madeAfter`, `CloseOrder.madeAfter`), null
 * while it knows none; and the board's open sprints, its plan's as those
 * leave them (`openSprints`). A read that replaces one that showed a sprint active or listed it never takes
 * back that it ended.
 * Every reader of a board's sprints takes them from here, never from one read, as the server finds
 * things when a later write comes: its columns and the closed issues Done shows (`boardBy`), its
 * plan's lists, their counts, and the sprints that take a placement (`withOpenSprints`), the closed
 * issues its sprints list (`planBy`), the ends of each, the windows the member's writes rest on
 * (`boardWindows`), whether a write of theirs may still apply (`mayStillApply`) and whether the
 * rollover of a close may be planned when it comes (`rolloverMayBePlanned`), where an ended
 * sprint's issues may be (`knownEndings`), how a deletion or close of the member's whose answer
 * was lost ended (`sprintEndNow`), and whether a Retry's sprint is there (`sprintNow`).
 * They decide which issues a list holds, of those any read lists; whether the reads listed every
 * one is apart (`unloadedColumns`, `countedUnnamed`).
 */
export type BoardFacts = {
  readonly clock: WindowClock | undefined
  readonly active: Sprint | null
  readonly sprints: ReadonlyArray<Sprint>
  readonly records: ReadonlyMap<number, Sprint>
  readonly behind: ReadonlySet<number>
  readonly ended: ReadonlyMap<number, number>
  readonly endedAt: ReadonlyMap<number, number>
  readonly endedBefore: (sprint: number) => ReadonlySet<number>
  readonly listedEnded: ReadonlyMap<number, ReadonlySet<string>>
  readonly endOf: (sprint: number) => KnownEnd | null
  readonly followsFrom: (write: VersionedWrite) => boolean
  readonly answers: ReadonlyMap<number, SprintEnded>
  readonly gone: ReadonlySet<number>
  readonly goneAt: number | null
  readonly known: ReadonlySet<number>
  readonly madeAfter: (sprint: number) => number | null
}

/** What a board and its plan show by (`showByFacts`): the clock and active sprint of its facts. */
type ShownBy = Pick<BoardFacts, "clock" | "active">

/**
 * The sprints of a board, by what the session knows of them (`known`), that ended before `sprint`
 * did, should `sprint` have started, as one that closes did (`BoardFacts.endedBefore`): every
 * sprint some chain of these facts reaches from it, as one relation, closed once:
 * - one that ended before a source named another open had ended before that one did
 *   (`KnownSprint.openPast`), as one a saved close named its rollover had not ended by the close
 *   (`SprintEndedBy`);
 * - one a source named active while it named another planned (`KnownSprint.plannedBeside`) was
 *   active before that one ended;
 * - one the member's saved deletion or close ended before the member's next one ended another
 *   (`KnownSprint.savedAt`).
 * Each sprint the chain reaches from `sprint` ended, or was active, before `sprint` ended, and a
 * board has one active sprint, so one active before `sprint` ended, which was active itself as it
 * closed, ended before `sprint` started: the order holds through any number of others, a sprint
 * planned that never started among them. So of two sprints each ordered before the other, one
 * never started, and once the page knows one started, the other did not (`neverStartedOf`).
 */
const endedBeforeOf = (
  known: ReadonlyMap<number, KnownSprint>,
): ((sprint: number) => ReadonlySet<number>) => {
  // The sprints each one's facts order before it.
  const earlier = new Map<number, Array<number>>()
  const order = (later: number, before: number) => {
    const kept = earlier.get(later)
    if (kept === undefined) earlier.set(later, [before])
    else kept.push(before)
  }
  for (const [id, sprint] of known) {
    for (const each of sprint.openPast) order(id, each)
    for (const each of sprint.plannedBeside) order(each, id)
    const by = sprint.endedBy
    if (by?._tag === "closed" && by.rollover !== null) order(by.rollover, id)
  }
  const saved = [...known].flatMap(([id, { savedAt }]) =>
    savedAt === null ? [] : [{ id, savedAt }],
  )
  saved.sort((a, b) => a.savedAt - b.savedAt)
  for (const [at, { id }] of saved.entries()) {
    const before = saved[at - 1]
    if (before !== undefined) order(id, before.id)
  }
  const closed = new Map<number, ReadonlySet<number>>()
  return (sprint) => {
    const kept = closed.get(sprint)
    if (kept !== undefined) return kept
    const before = new Set<number>()
    const next = [...(earlier.get(sprint) ?? [])]
    for (let each = next.pop(); each !== undefined; each = next.pop()) {
      if (before.has(each) || each === sprint) continue
      before.add(each)
      next.push(...(earlier.get(each) ?? []))
    }
    closed.set(sprint, before)
    return before
  }
}

/**
 * Whether a sprint of a board never started, by `endedBefore` (`endedBeforeOf`) and the sprints the
 * page knows started (`started`): one it does not know started that is ordered before a sprint it
 * knows started, which is ordered before it. Each order of one sprint before another is a moment
 * when the first had started or ended and the other had not ended, so of two that started, the
 * first started before the other did, through any chain of them: a link that never started had
 * ended by the moment it is ordered before the next, so after the one ordered before it. Had both
 * started, each would have started before the other. One ordered before another had started or
 * ended, so one that never started ended, planned, by its deletion, which sent its issues to the
 * backlog (`BoardFacts.endOf`).
 */
const neverStartedOf = (
  endedBefore: (sprint: number) => ReadonlySet<number>,
  started: ReadonlySet<number>,
): ((sprint: number) => boolean) => {
  const kept = new Map<number, boolean>()
  return (sprint) => {
    const was = kept.get(sprint)
    if (was !== undefined) return was
    const never =
      !started.has(sprint) &&
      [...endedBefore(sprint)].some((each) => started.has(each) && endedBefore(each).has(sprint))
    kept.set(sprint, never)
    return never
  }
}

/**
 * The facts of a board with the read `board`, its plan's read `plan`, and what the session knows of
 * it, `knownBoard` (`BoardFacts`).
 */
const boardFacts = (
  board: Read<Board> | undefined,
  plan: Read<CachedPlan> | undefined,
  knownBoard: KnownBoard = UNKNOWN_BOARD,
  madeAfter: ReadonlyMap<number, number> = MADE_AFTER_NONE,
): BoardFacts => {
  const known = knownBoard.sprints
  // Each sprint at the newest version a read or the session has of it, which every reader takes.
  const records = new Map<number, Sprint>()
  for (const sprint of [
    board?.data.sprint,
    ...(plan?.data.sprints ?? []),
    ...[...known.values()].map((each) => each.sprint),
  ]) {
    if (sprint != null && sprint.version > (records.get(sprint.id)?.version ?? 0)) {
      records.set(sprint.id, sprint)
    }
  }
  // A planned record of a sprint the session knows started is older than its start: the sprint is
  // active, at a later version than any the page has. An open record of one it knows ended is
  // older than its end, and one at a version the server refused a change at is older than that.
  const behind = new Set<number>()
  for (const [id, sprint] of records) {
    const { started = null, ended = false, passed = 0 } = known.get(id) ?? {}
    if (!recordBehind({ started, ended, sprint, passed })) continue
    behind.add(id)
    if (sprint.state === "planned" && started !== null) {
      records.set(id, { ...sprint, state: "active" })
    }
  }
  const newest = (sprint: Sprint) => records.get(sprint.id) ?? sprint
  const read = plan?.data.sprints ?? []
  const listed = read.some((sprint) => newest(sprint) !== sprint) ? read.map(newest) : read
  const ended = new Map<number, number>()
  const endedAt = new Map<number, number>()
  const listedEnded = new Map<number, ReadonlySet<string>>()
  const endedBy = new Map<number, SprintEndedBy>()
  const answers = new Map<number, SprintEnded>()
  const gone = new Set<number>()
  for (const [id, sprint] of known) {
    if (sprint.ended) ended.set(id, sprint.since)
    if (sprint.endedBy !== null) endedBy.set(id, sprint.endedBy)
    if (sprint.answer !== null) answers.set(id, sprint.answer)
    if (sprint.gone !== null) gone.add(id)
    if (sprint.endedAt !== null) endedAt.set(id, sprint.endedAt)
    if (sprint.listedEnded.size > 0) listedEnded.set(id, sprint.listedEnded)
  }
  const activeNow = (sprint: Sprint) => sprint.state === "active" && !ended.has(sprint.id)
  // The sprints each read shows active, at their newest versions, that have not ended.
  const ofBoard = board && {
    read: board,
    active: board.data.sprint === null ? [] : [newest(board.data.sprint)].filter(activeNow),
  }
  const ofPlan = plan && { read: plan, active: listed.filter(activeNow) }
  const planNewer = board === undefined || (plan !== undefined && plan.readAt > board.readAt)
  const [newer, older] = planNewer ? [ofPlan, ofBoard] : [ofBoard, ofPlan]
  // Else the sprint the session knew started latest that has not ended, as one History showed
  // active since a read sent earlier showed another or none.
  const latest = [...known.values()]
    .flatMap(({ sprint, started }) =>
      sprint !== null && started !== null && activeNow(newest(sprint))
        ? [{ sprint: newest(sprint), started }]
        : [],
    )
    .sort((a, b) => b.started - a.started)[0]?.sprint
  const active = newer?.active[0] ?? older?.active[0] ?? latest ?? null
  // The server has one active sprint: of those the reads show, each shown but not taken ended.
  for (const shown of [ofBoard, ofPlan]) {
    if (shown === undefined) continue
    for (const { id } of shown.active) {
      if (id !== active?.id) ended.set(id, shown.read.landedAt ?? shown.read.readAt)
    }
  }
  // Each sprint a source named active or closed, or a saved close ended, which only an active
  // sprint does.
  const started = new Set<number>()
  for (const [id, sprint] of known) {
    if (sprint.started !== null || sprint.endedBy?._tag === "closed") started.add(id)
  }
  for (const [id, sprint] of records) if (sprint.state !== "planned") started.add(id)
  const endedBefore = endedBeforeOf(known)
  const neverStarted = neverStartedOf(endedBefore, started)
  const endOf = (sprint: number): KnownEnd | null => {
    const by = endedBy.get(sprint)
    if (by?._tag === "closed" || by?._tag === "deleted") return by
    const leftOut = by?._tag === "notInHistory" && knownBoard.gone === null
    return leftOut || neverStarted(sprint) ? ENDED_DELETED : null
  }
  const followsFrom = (write: VersionedWrite) => {
    const { passed = 0, started = null, said = SAID_NONE } = known.get(write.sprint) ?? {}
    const at = write.version
    // The sprint as every source named it, the cached reads' records among them.
    const named: ReadonlyArray<SprintAt> = [
      ...said.values(),
      ...[board?.data.sprint, ...read].flatMap((sprint) =>
        sprint != null && sprint.id === write.sprint ? [sprint] : [],
      ),
    ]
    const then = named.find(({ version }) => version === at)
    // Every version past the one the write names, the next of which the write itself made.
    const after = named.filter(({ version }) => version > at)
    const made = (leaves: (sprint: SprintAt) => boolean) =>
      after.every((sprint) => sprint.version > at + 1 || leaves(sprint))
    switch (write._tag) {
      case "SprintClose":
        return (
          after.every(({ version, state }) => version === at + 1 && state === "closed") &&
          passed <= at &&
          endOf(write.sprint)?._tag !== "deleted"
        )
      case "SprintDelete":
        return (
          after.length === 0 &&
          passed < at &&
          endOf(write.sprint)?._tag !== "closed" &&
          !(then?.state === "planned" && started !== null)
        )
      case "SprintStart":
        return (
          after.every(({ state }) => state !== "planned") && made(({ state }) => state === "active")
        )
      case "SprintUpdate": {
        const { name, startsOn, endsOn } = write.fields
        return made(
          (sprint) =>
            sprint.state !== "closed" &&
            (then === undefined || sprint.state === then.state) &&
            sprint.name === name &&
            (sprint.startsOn ?? startsOn) === startsOn &&
            (sprint.endsOn ?? endsOn) === endsOn,
        )
      }
    }
  }
  return {
    clock: laterClock(
      board && {
        doneSince: Date.parse(board.data.closedSince),
        sprintLimit: Date.parse(board.data.sprintLimit),
      },
      plan && {
        doneSince: Date.parse(plan.data.doneSince),
        sprintLimit: Date.parse(plan.data.sprintLimit),
      },
    ),
    active,
    sprints:
      plan === undefined ? (active === null ? [] : [active]) : openSprints(listed, active, ended),
    records,
    behind,
    ended,
    endedAt,
    endedBefore,
    listedEnded,
    endOf,
    followsFrom,
    answers,
    gone,
    goneAt: knownBoard.gone,
    known: new Set([...known.keys(), ...records.keys(), ...read.map((sprint) => sprint.id)]),
    madeAfter: (sprint) => madeAfter.get(sprint) ?? null,
  }
}

/**
 * The facts of every board the session knows of, by id (`BoardFacts`): each the page holds a read
 * of, of its plan, or knows a sprint of by any source (`OrgReads.knownSprints`), as its History or
 * another board's plan.
 */
export const everyBoardFacts = (
  reads: Pick<OrgReads, "boards" | "plans" | "knownSprints"> &
    Partial<Pick<OrgReads, "sprintsSeen">>,
) => {
  const madeAfter = madeAfterAmong(reads.sprintsSeen ?? [])
  return new Map(
    [...new Set([...reads.boards.keys(), ...reads.plans.keys(), ...reads.knownSprints.keys()])].map(
      (id) =>
        [
          id,
          boardFacts(
            reads.boards.get(id),
            reads.plans.get(id),
            reads.knownSprints.get(id),
            madeAfter,
          ),
        ] as const,
    ),
  )
}

/**
 * Where a sprint's issues went as it ended, as the page can tell (`endingSends`): to the backlog,
 * every one; into `rollover`, null for the backlog, each but a closed issue its board finished,
 * which went to the backlog, by whether its board may read the issue's repository at the close's
 * turn, as `reads` says; or to the backlog or any of `sprints`, as one whose kind or rollover the
 * page cannot tell: each open sprint of its board a chain of rollovers may leave an issue in
 * (`chainLinks`).
 */
type EndingTo =
  | { readonly _tag: "Backlog" }
  | {
      readonly _tag: "Close"
      readonly rollover: number | null
      readonly reads: (repo: string) => Maybe
    }
  | { readonly _tag: "Unknown"; readonly sprints: ReadonlyArray<number> }

/**
 * How a sprint's issues left it as it ended, as the page can tell: where each went (`to`), and how
 * many list changes that took of an issue, by its identity (`identityOf`), null for a new issue on
 * its way, that it left in the list `to` of those, the backlog (null) or a sprint (`changes`): each
 * count it answers, in order, none when it answers none, each change of a sprint counting one
 * (`issue_plans.list_changes`): exactly one for a deletion or a close the page knows, which moved
 * each issue once; and when it cannot tell, as for a sprint the server answered it has none of,
 * one of a gone board, or one whose kind or rollover it cannot tell, one more for each sprint of
 * each chain of rollovers that may have taken the issue through and left it in that list
 * (`chainLinks`), since a close may have rolled it over into another, which may have ended since
 * and sent it on in turn: counts that may skip some once the page knows a sprint was made after
 * the sprint ended (`BoardFacts.madeAfter`). A rollover
 * the page never heard of is someone else's change it has not heard of, which the server refuses a
 * placement after as it refuses any (409 `plan_changed`).
 */
type Ending = {
  readonly to: EndingTo
  readonly changes: (issue: string | null, to: number | null) => ReadonlyArray<number>
}

const ONLY_ONE: ReadonlyArray<number> = [1]
const ONE_CHANGE = () => ONLY_ONE
const BACKLOG: EndingTo = { _tag: "Backlog" }
const DELETION: Ending = { to: BACKLOG, changes: ONE_CHANGE }

/** A board that reads no repository, as a saved close's answer leaves the issues it did not name. */
const READS_NONE = () => NEVER

/** A board that may read any repository, as the page knows none of its settings at a close's turn. */
const MAY_READ_ANY = () => ALWAYS

/**
 * How `write`, a deletion or close of the member's, sends its sprint's issues should the server take
 * it, with its board reading a repository at its turn as `reads` says.
 */
const endingOf = (write: SprintEnd, reads: (repo: string) => Maybe): Ending =>
  write._tag === "SprintDelete"
    ? DELETION
    : { to: { _tag: "Close", rollover: write.rollover, reads }, changes: ONE_CHANGE }

/**
 * The lists `ending` may send an issue of its sprint to, the one rule every reader that moves an
 * issue out of an ended sprint keeps (`afterEndings`, `afterChange`, `unsettledFrom`,
 * `projectPlacement`, `projectSprint`, `project`'s `planOf`, `withOpenSprints`), each with what it
 * needs to (`Maybe`), by the issue's card as the ending finds it (`card`): one to the backlog sends
 * it there; a close sends it to its rollover, and one it may have read closed (`mayHaveRead`, by
 * `since` for a close whose outcome no read may tell yet) also to the backlog where its
 * board may read the issue's repository at its turn (`reads`), since the server finishes, to the
 * backlog, only an issue of a repository the board reads that its own read answers closed, and
 * rolls every other over; and an ending the page cannot tell may have sent it to the backlog or any
 * of `sprints`, any of which a close may have rolled it over to. How many list changes each took
 * is `endedIn`'s.
 */
const endingSends = (
  { to: ending }: Ending,
  card: Pick<ShownCard, "state" | "repo"> & { readonly closedAt?: ShownCard["closedAt"] },
  since?: ReadSince,
): ReadonlyArray<{ readonly to: number | null; readonly needs: Maybe }> => {
  if (ending._tag === "Backlog") return [{ to: null, needs: ALWAYS }]
  if (ending._tag === "Unknown")
    return [null, ...ending.sprints].map((to) => ({ to, needs: ALWAYS }))
  const rolled = { to: ending.rollover, needs: ALWAYS }
  if (ending.rollover === null || !mayHaveRead(card, since).closed) return [rolled]
  const finished = ending.reads(card.repo)
  return finished.length === 0 ? [rolled] : [rolled, { to: null, needs: finished }]
}

/**
 * Each stay `ending` may have left `issue`, by its identity, null for a new issue on its way, in
 * once it was in `from`, its sprint, and the ending sent it to `to` (`endingSends`): there at each
 * count of list changes the ending may have taken of it (`Ending.changes`), the one rule every
 * reader that moves an issue out of an ended sprint counts by, as the server counts one for each
 * change of a sprint.
 */
const endedIn = (
  { changes }: Ending,
  issue: string | null,
  from: InList,
  to: number | null,
): ReadonlyArray<InList> =>
  changes(issue, to).map((count) => ({ sprint: to, listChanges: from.listChanges + count }))

/**
 * An open issue, to which every ending sends each sprint it sends any issue to (`endingSends`),
 * since a closed one only also goes to the backlog.
 */
const OPEN_ISSUE: Pick<ShownCard, "state" | "repo"> = { state: "open", repo: "" }

/**
 * Every count of sprints of a board, by its facts, that a chain of rollovers may have taken an
 * issue through as its sprint `id`, whose end the facts cannot tell (`BoardFacts.endOf`), ended,
 * before the last of them left it in `to`, the backlog (null) or an open sprint, in order, none
 * when no chain leaves it there (`knownEndings`): a close of `id` into one, a close of that one
 * into another, and so on, each one list change more. A chain the facts allow:
 * - goes through sprints that ended: every one of the board the page knows of once it knows the
 *   board gone, or `id` one the server has none of, which its board's deletion may have taken, and
 *   else each it knows ended, since one it holds open is a list `to` may be;
 * - never goes through one the page knows ended before `id` or a link before it did, by any chain
 *   of what it knows of the board's sprints (`BoardFacts.endedBefore`), since a close rolls over
 *   only into a planned sprint of its own board, and an ended sprint never opens again, nor through
 *   one the member's saved deletion or close of shows never held the issue, as its answer names
 *   another issue of the issue's repository but not this one, or moved no issue it does not name
 *   (`never`, `heldNever`);
 * - goes on from a link the page knows closed into a rollover only into that one, and from one it
 *   knows sent its issues to the backlog, as its deletion or its close into the backlog did
 *   (`BoardFacts.endOf`), nowhere: either may still have held the issue, as an answer names no
 *   issue of a repository its write did not read, but a chain that reaches one ends there;
 * - leaves the issue in `to`: the backlog from a link whose end may have sent it there, and an
 *   open sprint from one that may have rolled it over into that sprint, which ended before none of
 *   the links;
 * - goes from no sprint that ended before the page knew one was still to be made
 *   (`BoardFacts.madeAfter`) straight into one, since a close rolls over only into a sprint made
 *   already. Of `id`, those are the sprints of an id as high as the lowest it knows was made after
 *   `id` ended (`late`), which ids grow table-wide, and those it knows ended before one of an id as
 *   low was made (`early`), `id` among them: so every sprint the page orders before an early one
 *   ended before every one it orders after a late one did, and an order fact that says an early
 *   one ended after a late one, as of a sprint that never started, leaves both neither.
 *
 * The links fall into units: a link and each link a known close sends the issue on into, in turn,
 * up to one whose end may leave it in `to` (`unitIn`). A unit of a link whose end the page cannot
 * tell (`free`) may go before or after any other; one that ends a chain comes last (`ends`); the
 * rest start at a close of the member's (`closes`), which the member's writes put in the order the
 * server saved them (`KnownSprint.savedAt`). A set of units is a chain when no unit must come both
 * before and after another, one before another when its first link ended before the other's last
 * did (`before`, by an order that holds every pair the facts order). Free links each ordered
 * before the other are one free link (`classOf`), as a chain holds one of them at most and every
 * other sprint is ordered alike against each. A free link that no chosen unit must have between
 * its first and last links (`inside`), and that may come before the last one, joins every such
 * set, since every cycle through free links passes a unit that must come both before and after
 * another, or holds the free link inside it; and of the member's closes' units, each must come
 * before those whose closes were saved after its own, so a run of them in that order is a chain
 * when each lets the next come after it. The most of a set of links (`mostOver`) is, of each unit
 * that may end the chain, or none: that unit, every free link that may come before it, and the
 * best such run, less the free links each holds inside; of those that hold a link (`held`), the
 * same of the units, free links, and runs that hold it.
 *
 * A chain with no late link, into a `to` that is not late, goes through any links but late ones, by
 * the facts' order, so it has every count from none to the most of them: a chain with fewer links
 * goes from `id` straight into any later link of a longer one, since no fact of the page's orders a
 * sprint's start against another's end. Every other chain holds a link neither early nor late (a
 * `bridge`), `id` when it is not early, that every link it holds ordered before the bridge or an
 * early one comes before, and every link ordered after it or a late one after: of its first link
 * that is late or ordered after a late one, the link before it when it is late, else that link, and
 * with none its last link. Every chain that holds a bridge so is one the facts allow, since no
 * early link of it then comes straight before a late one, so the count of a bridge's chains is
 * every count from that of its own unit, which is in every chain that holds it, as a chain sheds
 * the first link of any other unit or of the bridge's unit before the bridge, one at a time, to the
 * most of them; and the answer is every count of one of those ranges.
 */
export const chainLinks = (
  { known, ended, endedBefore: told, endOf, gone, goneAt, madeAfter }: BoardFacts,
  id: number,
  never: ReadonlySet<number>,
  to: number | null,
): ReadonlyArray<number> => {
  const boardGone = goneAt !== null
  const sprints = [...new Set([...known, id, ...(to === null ? [] : [to])])]
  // Every sprint of an id as high as `since` was made after `id` ended (`late`); `id`, and every
  // sprint that ended before one of them was made, ended before all of them were (`early`). An
  // order fact that says an early one ended after a late one, as of a sprint that never started,
  // leaves both neither.
  const since = madeAfter(id)
  const madeLate = (sprint: number) => since !== null && sprint >= since
  const endedEarly = (sprint: number) => {
    const after = madeAfter(sprint)
    return since !== null && after !== null && after <= since
  }
  const late = (sprint: number) =>
    madeLate(sprint) && !sprints.some((one) => endedEarly(one) && told(one).has(sprint))
  const early = (sprint: number) => endedEarly(sprint) && ![...told(sprint)].some(madeLate)
  // So each sprint ordered before an early one ended before each ordered after a late one did.
  const lowered = new Set(
    sprints.filter(
      (each) => early(each) || sprints.some((one) => early(one) && told(one).has(each)),
    ),
  )
  const raised = new Set(sprints.filter((each) => late(each) || [...told(each)].some(late)))
  const folded = new Map<number, ReadonlySet<number>>()
  const endedBefore = (sprint: number): ReadonlySet<number> => {
    if (!raised.has(sprint)) return told(sprint)
    const kept = folded.get(sprint)
    if (kept !== undefined) return kept
    const all = new Set([...told(sprint), ...lowered])
    all.delete(sprint)
    folded.set(sprint, all)
    return all
  }
  // An open `to` was open as `sprint` ended.
  const reaches = (sprint: number) => to === null || !endedBefore(sprint).has(to)
  if (!reaches(id)) return []
  const first = endedBefore(id)
  const linkable = [...(boardGone || gone.has(id) ? known : ended.keys())].filter(
    (each) => each !== id && !first.has(each) && !never.has(each) && reaches(each),
  )
  // Where the end of `link` sends the issue: into its rollover alone, to the backlog alone, or to
  // either, as the page cannot tell.
  const sends = (link: number): number | "backlog" | "either" => {
    const end = endOf(link)
    if (end === null) return "either"
    return end._tag === "closed" ? (end.rollover ?? "backlog") : "backlog"
  }
  // The sprints each sprint comes after in every chain that holds both.
  type Order = (sprint: number) => ReadonlySet<number>
  type Unit = { readonly links: ReadonlyArray<number>; readonly ends: boolean }
  const head = (unit: Unit) => unit.links[0] ?? id
  const tail = (unit: Unit) => unit.links.at(-1) ?? id
  /**
   * A link and each link a known close sends the issue on into, in turn, through `links` alone, up
   * to one whose end may leave it in `to`, or undefined when none does.
   */
  const unitIn = (links: ReadonlySet<number>, link: number, order: Order): Unit | undefined => {
    const unit = [link]
    for (let at = link; ; ) {
      const next = sends(at)
      if (next === "either") return { links: unit, ends: false }
      if (next === "backlog") return to === null ? { links: unit, ends: true } : undefined
      if (next === to) return { links: unit, ends: true }
      if (!links.has(next) || unit.some((each) => each === next || order(each).has(next))) {
        return undefined
      }
      unit.push(next)
      at = next
    }
  }
  /**
   * The most links of a chain through `links` alone that holds `held`, or of any when it is null,
   * or null when none holds it.
   */
  const mostOver = (
    links: ReadonlySet<number>,
    held: number | null,
    order: Order,
  ): number | null => {
    const before = (a: number, b: number) => order(b).has(a)
    const unitOf = (link: number) => unitIn(links, link, order)
    const free: Array<number> = []
    const closes: Array<Unit> = []
    const ends: Array<Unit> = []
    for (const link of links) {
      const unit = unitOf(link)
      if (unit === undefined) continue
      if (unit.ends) ends.push(unit)
      else if (unit.links.length === 1) free.push(link)
      else closes.push(unit)
    }
    const own = held === null ? undefined : unitOf(held)
    if (held !== null && own === undefined) return null
    const holds = (unit: Unit) => held !== null && unit.links.includes(held)
    // `held` is a free link, which a chain holds as `alone` does, or a link of a close's unit,
    // which a run must hold; one of a unit that ends a chain is in the last.
    const heldFree = own !== undefined && !own.ends && own.links.length === 1 ? held : null
    const heldClosing = own !== undefined && !own.ends && own.links.length > 1
    closes.sort((a, b) => (before(head(a), head(b)) ? -1 : before(head(b), head(a)) ? 1 : 0))
    const classOf = new Map(
      free.map((link) => [
        link,
        Math.min(link, ...free.filter((each) => before(each, link) && before(link, each))),
      ]),
    )
    const count = (links: ReadonlyArray<number>) =>
      new Set(links.map((link) => classOf.get(link))).size
    let most: number | null = null
    for (const last of [undefined, ...ends]) {
      if (own?.ends === true && (last === undefined || !holds(last))) continue
      const fits = (link: number) => last === undefined || !before(head(last), link)
      if (heldFree !== null && !fits(heldFree)) continue
      const alone = free.filter(fits)
      // Whether `link`'s class must be between the first and last links of `unit`.
      const within = (unit: Unit, link: number) =>
        classOf.get(link) !== classOf.get(tail(unit)) &&
        before(head(unit), link) &&
        before(link, tail(unit))
      // The tail of a unit of the member's closes is a free link, which stands for its class.
      const inside = (unit: Unit) => count(alone.filter((each) => within(unit, each)))
      // The best run ending at each unit, without and with a unit that holds `held`.
      const runs: Array<readonly [number, number]> = []
      let best: readonly [number, number] = [0, Number.NEGATIVE_INFINITY]
      for (const unit of closes) {
        let after: readonly [number, number] = [0, Number.NEGATIVE_INFINITY]
        for (const [was, run] of runs.entries()) {
          const earlier = closes[was]
          if (earlier !== undefined && !before(head(unit), tail(earlier))) {
            after = [Math.max(after[0], run[0]), Math.max(after[1], run[1])]
          }
        }
        const gain =
          fits(tail(unit)) && (heldFree === null || !within(unit, heldFree))
            ? unit.links.length - 1 - inside(unit)
            : Number.NEGATIVE_INFINITY
        const run: readonly [number, number] = holds(unit)
          ? [Number.NEGATIVE_INFINITY, gain + Math.max(after[0], after[1])]
          : [gain + after[0], gain + after[1]]
        runs.push(run)
        best = [Math.max(best[0], run[0]), Math.max(best[1], run[1])]
      }
      const run = heldClosing ? best[1] : Math.max(best[0], best[1])
      if (run === Number.NEGATIVE_INFINITY) continue
      most = Math.max(most ?? 0, (last?.links.length ?? 0) + count(alone) + run)
    }
    return most
  }
  const counts = new Set<number>()
  const add = (fewest: number, most: number | null) => {
    for (let links = fewest; most !== null && links <= most; links += 1) counts.add(links)
  }
  if (to === null || !late(to)) {
    add(0, mostOver(new Set(linkable.filter((each) => !late(each))), null, endedBefore))
  }
  if ((to !== null && late(to)) || linkable.some(late)) {
    // A chain that holds a late link, or leaves the issue in a late `to`, holds a link neither
    // early nor late (`bridge`) that every link ordered before it or an early one comes before
    // (`pre`), and every link ordered after it or a late one after (`post`); `id` is one unless it
    // is early, and then no link ordered before an early one comes after it.
    if (!early(id)) {
      add(0, mostOver(new Set(linkable.filter((each) => !lowered.has(each))), null, endedBefore))
    }
    for (const bridge of linkable) {
      if (early(bridge) || late(bridge)) continue
      const pre = new Set([bridge, ...endedBefore(bridge), ...lowered])
      const post = new Set([
        bridge,
        ...sprints.filter((each) => endedBefore(each).has(bridge)),
        ...raised,
      ])
      const orders = new Map<number, ReadonlySet<number>>()
      const order = (sprint: number): ReadonlySet<number> => {
        if (!post.has(sprint)) return endedBefore(sprint)
        const kept = orders.get(sprint)
        if (kept !== undefined) return kept
        const all = new Set([...endedBefore(sprint), ...pre])
        all.delete(sprint)
        orders.set(sprint, all)
        return all
      }
      const links = new Set(
        linkable.filter((each) => each === bridge || !(pre.has(each) && post.has(each))),
      )
      const own = unitIn(links, bridge, order)
      const most = own === undefined ? null : mostOver(links, bridge, order)
      if (own !== undefined) add(own.links.length, most)
    }
  }
  return [...counts].sort((a, b) => a - b)
}

/**
 * How each sprint a board's facts show ended (`BoardFacts.ended`) sent its issues, as they tell
 * (`BoardFacts.endOf`): a deletion, to the backlog, one list change on; a saved close into its
 * rollover, one list change on, whose answer named every issue it finished, so it sent each other
 * to the rollover, wherever its repository; one the server answered it has none of
 * (`BoardFacts.gone`), and every other of a gone board (`BoardFacts.goneAt`), History's among them,
 * to the backlog, at a count of list changes the page cannot tell, since a close rolls over only
 * into a planned sprint of its board, and the server deletes a board only once it has no open
 * sprint, its closed ones with it, and a planned or active sprint only by its own deletion, which
 * returns its issues to the backlog; and any other ending whose kind or rollover the facts do not
 * tell to the backlog or any open sprint of the board, any of which may have been planned then and
 * taken them over; each of those two at one list change more for each sprint a chain of rollovers
 * may have taken the issue through before it left it in that list (`chainLinks`), never one the
 * member's deletion or close of which shows it never held the issue (`heldNever`). An issue whose
 * plan has it in the sprint, which no read since lists, is in one of those: every plan is in the
 * one list an ending to the backlog or a saved close sends it to (`afterEndings`), and the readers
 * that move an issue
 * take each list of any other ending (`Projecting.ended`).
 */
const knownEndings = (facts: ReadonlyMap<string, BoardFacts>) => {
  const endings = new Map<number, Ending>()
  for (const board of facts.values()) {
    const { ended, endOf, answers, gone, goneAt, sprints } = board
    const boardGone = goneAt !== null
    const open = sprints.map((sprint) => sprint.id)
    // The sprints of the board that never held `issue`, by the answers to the member's deletions
    // and closes.
    const never = (issue: string | null) =>
      issue === null
        ? []
        : [...answers].flatMap(([each, answer]) =>
            heldNever(answer, issueOf(issue)) ? [each] : [],
          )
    for (const id of ended.keys()) {
      const end = endOf(id)
      if (end?._tag === "deleted") {
        endings.set(id, DELETION)
        continue
      }
      if (end?._tag === "closed") {
        endings.set(id, {
          to: { _tag: "Close", rollover: end.rollover, reads: READS_NONE },
          changes: ONE_CHANGE,
        })
        continue
      }
      // One list change for the end, and one for each sprint a chain of rollovers took the issue
      // through, once for each list it leaves the issue in and set of sprints that never held it.
      const counted = new Map<string, ReadonlyArray<number>>()
      const changes = (issue: string | null, to: number | null) => {
        const without = never(issue)
        const key = `${to} ${without.join(",")}`
        const kept = counted.get(key)
        if (kept !== undefined) return kept
        const count = chainLinks(board, id, new Set(without), to).map((links) => 1 + links)
        counted.set(key, count)
        return count
      }
      endings.set(
        id,
        boardGone || gone.has(id)
          ? { to: BACKLOG, changes }
          : {
              to: { _tag: "Unknown", sprints: open.filter((to) => changes(null, to).length > 0) },
              changes,
            },
      )
    }
  }
  return endings
}

/**
 * `board` with the active sprint of `facts` and the windows its clock gives it (`boardWindowAt`):
 * Done shows a closed issue the server's Done would show when a later write comes (`showsCard`).
 */
const boardBy = <B extends ShownBoard>(board: B, { clock, active }: ShownBy): B => {
  if (clock === undefined) return board
  const window = {
    sprint: active,
    closedSince: new Date(clock.doneSince).toISOString(),
    sprintSince: boardWindowAt(clock, active).sprintSince,
    sprintLimit: new Date(clock.sprintLimit).toISOString(),
  }
  return board.sprint === window.sprint &&
    board.closedSince === window.closedSince &&
    board.sprintSince === window.sprintSince &&
    board.sprintLimit === window.sprintLimit
    ? board
    : { ...board, ...window }
}

/**
 * `plan` with the window the clock of `facts` gives its sprints' closed issues should `active` be
 * its board's active sprint (`planWindowStart`): a sprint lists a closed issue the server's would
 * list when a later write comes (`listsCard`).
 */
const planBy = <P extends ShownPlan>(plan: P, { clock, active }: ShownBy): P => {
  if (clock === undefined) return plan
  const closedSince = new Date(planWindowStart(clock, active)).toISOString()
  return closedSince === plan.closedSince ? plan : { ...plan, closedSince }
}

/**
 * A board's open sprints `listed`, as one read lists them, with `active` as its active sprint: in
 * place of the sprint of its id, which a start or change since made newer, or added, as one added
 * and started since; and without each sprint of `ended`, which ended since, closed or deleted,
 * whatever state the read lists it in. `listed` itself when nothing changed.
 */
const openSprints = (
  listed: ReadonlyArray<Sprint>,
  active: Sprint | null,
  ended: ReadonlyMap<number, number>,
) => {
  const known = active && listed.find((sprint) => sprint.id === active.id)
  const newer =
    active !== null && (known == null || known.state !== "active" || known.version < active.version)
  if (!newer && !listed.some((sprint) => ended.has(sprint.id))) return listed
  const kept = listed.filter(
    (sprint) => !ended.has(sprint.id) && (!newer || sprint.id !== active.id),
  )
  return [...kept, ...(newer ? [active] : [])].sort(compareSprints)
}

/**
 * `view`, a plan as its read `read` lists it, with its board's open sprints (`BoardFacts.sprints`),
 * so no placement names a sprint that ended since (`takesPlacement`) and no list shows one. A
 * sprint that ended (`BoardFacts.ended`) after the server answered `read` sent the issues it held
 * where its ending sends them (`endings`, `endingSends`), so the count of each sprint it may have
 * sent one to is not known, unless it held none. Those are each `read` lists, and each it does not
 * that the page first knew of only after it sent `read`, which may have been added, started, and
 * ended since; one the page knew of before ended before. Each held none only when `read` counted
 * none it left out (`unlisted`), as it counts none of a sprint it does not list, and no plan the
 * session knows has an issue in it (`known`, `newestPlans`): of every read as it lists it, whatever
 * name each issue shows under now or none, of each issue an answer took off a read
 * (`CachedPlan.takenOff`), and of each the server answered, also once no cached read lists it, so
 * never as a view shows it. A sprint added since has no count known either.
 */
const withOpenSprints = <P extends ShownPlan>(
  view: P,
  { data: read, readAt }: Read<CachedPlan>,
  { sprints, ended }: BoardFacts,
  endings: ReadonlyMap<number, Ending>,
  known: ReadonlyMap<string, CardPlan | null>,
): P => {
  const lists = (id: number) => read.sprints.some((sprint) => sprint.id === id)
  const endedAfter = [...ended].flatMap(([id, first]) => (lists(id) || first >= readAt ? [id] : []))
  const held = new Set([...known.values()].map((plan) => plan?.sprint))
  const filled = new Set(
    endedAfter.flatMap((id) => {
      const ending = endings.get(id)
      return ((!lists(id) || read.unlisted[id] === 0) && !held.has(id)) || ending === undefined
        ? []
        : endingSends(ending, OPEN_ISSUE).flatMap(({ to }) => (to === null ? [] : [to]))
    }),
  )
  const gone = (id: string) => endedAfter.includes(Number(id)) || filled.has(Number(id))
  if (sprints === read.sprints && !Object.keys(view.unlisted).some(gone)) return view
  const unlisted = Object.fromEntries(Object.entries(view.unlisted).filter(([id]) => !gone(id)))
  return { ...view, sprints, unlisted }
}

/**
 * Shows the board `id` and its plan, of `boards` and `lists`, by `facts` (`boardBy`, `planBy`), and
 * each issue of `cards` where they then show it (`withCards`, `withBoardCards`), whether or not
 * they did before: a window that starts earlier shows a closed issue a read of another view listed.
 */
const showByFacts = (
  { boards, lists }: Pick<Projecting, "boards" | "lists">,
  id: string,
  facts: ShownBy,
  cards: ReadonlyMap<string, ShownCard>,
) => {
  const board = boards.get(id)
  if (board !== undefined) boards.set(id, withCards(boardBy(board, facts), cards))
  const plan = lists.get(id)
  if (plan !== undefined) lists.set(id, withBoardCards(planBy(plan, facts), cards))
}

/**
 * `view`, a plan as it shows, with each sprint's `unlisted` as the server will count it, which
 * counts every issue of the sprint that is no item. Where the board's newest settings, as a save on
 * its way or newer settings have them, read other repositories than its own `read`, or the page
 * names an issue the read may have counted without naming it (`countedUnnamed`): the page cannot
 * tell which of those issues it names now, so a sprint the read counted any issue of counts only
 * those the page knows in it, at least (`ShownPlan.undercounted`, `withUnnamedMoved`), until a read
 * counts them again, while one it counted none of still has none. Each issue
 * the read lists that the view lists under no name counts in its sprint (`withLeftCounted`), as its
 * own plan has it (`planOf`), whyever the view leaves it out: the board no longer reads its
 * repository, it is under another key than the read's or none, as once a newer read lists it under
 * its repository's new name or another repository's issue under the key, a newer read left it
 * out where it would show it (`goneIssues`), which moves no issue out of its sprint, or the read
 * lists it closed before the view's window, which starts later than the read's once a newer clock
 * or read, or a write on its way, ends the active sprint the read listed by (`planBy`). So does
 * each issue an answer took off the read (`CachedPlan.takenOff`), which the read's counts do not
 * count, once, and none the view lists again, as once its repository took its old name back.
 */
const withUnlistedOff = (
  view: ShownPlan,
  read: CachedPlan,
  planOf: (card: BoardCard) => CardPlan | null | undefined,
): ShownPlan => {
  const settled = view.board === read.board
  const enters =
    (!settled &&
      view.board.repos.some((repo) => readsRepo(view, repo) && !readsRepo(read, repo))) ||
    countedUnnamed(view, read)
  const unsure = Object.keys(view.unlisted)
    .filter((id) => (read.unlisted[id] ?? 0) !== 0)
    .map(Number)
  const counted = enters
    ? undercountedAs(
        {
          ...view,
          unlisted: { ...view.unlisted, ...Object.fromEntries(unsure.map((id) => [id, 0])) },
        },
        [...new Set([...(view.undercounted ?? []), ...unsure])],
      )
    : view
  return withLeftCounted(counted, [...read.items, ...(read.takenOff ?? [])], planOf)
}

/**
 * Whether the page names an issue that `read` may have counted without naming it, in the sprint it
 * was in then, which the page cannot tell, so it cannot tell whether that count holds the issue,
 * whatever happened since: one with a plan of a repository whose issues the read did not list
 * (`Plan.readRepos`), which `view` lists, as once that repository took a name the read reads, the
 * read lists, which an answer stored on it put there, or an answer took off it since
 * (`CachedPlan.takenOff`); or one `view` lists closed before the read's window, which another read
 * listed, once the view's window starts earlier (`planBy`). An issue without a plan never had one,
 * so the read counted it in no sprint.
 */
const countedUnnamed = (view: ShownPlan, read: CachedPlan) => {
  const listed = new Set(read.readRepos.map(({ repoId }) => repoId))
  return (
    [...view.items, ...read.items, ...(read.takenOff ?? [])].some(
      (item) => isAnswered(item) && item.plan !== null && !listed.has(item.repoId),
    ) || view.items.some((item) => !listedSince(item, read.closedSince))
  )
}

/**
 * Whether a stretch of an issue's history from `from` to `to` (none, null) may hold the moves of
 * closes into `into` from `closed`, their closed sprints in the order the closes came, besides other
 * changes of list (`from`: its plan, null when it had none, undefined when the page knew nothing of
 * it before). Each statement that changes an issue's list adds one list change and one revision,
 * and every other that writes its plan adds a revision; no statement deletes a plan, and a new one
 * starts at revision 1, so a plan a close moved has at least revision 2 then. Between two lists
 * the issue changes lists at least once, and from a list back to it none or at least twice, so it
 * reaches the first closed sprint from `from`, the next closed sprint from `into`, and `to` from
 * `into`. A close keeps the rank, points, and epic, so each that `to` has otherwise than `from`
 * takes a revision more (`rewrites`).
 */
const holdsCloses = (
  from: CardPlan | null | undefined,
  to: CardPlan | null,
  closed: ReadonlyArray<number>,
  into: number,
  counted = false,
): boolean => {
  const moves = closed.length
  if (moves === 0) return true
  if (to === null) return false
  const last = to.sprint === into ? 0 : 1
  if (from === undefined) {
    // From an issue the page knew nothing of: its plan was in the first closed sprint as that close
    // moved it, the close's change of list its `first`, after one that brought it there when that
    // sprint was made since list changes are counted (`counted`); a plan stored before they were
    // started at none, in whatever sprint it was.
    for (let first = counted ? 2 : 1; first <= to.listChanges; first += 1) {
      const after = to.listChanges - first - (moves - 1)
      const fits = after >= moves - 1 + last && (moves > 1 || last === 1 || after !== 1)
      if (fits && to.revision >= Math.max(2, first) + to.listChanges - first) return true
    }
    return false
  }
  const start = from ?? NO_PLAN
  const free = to.listChanges - start.listChanges - moves
  const first = start.sprint === closed[0] ? 0 : 1
  if (free < first + moves - 1 + last) return false
  if (moves === 1 && first === 0 && last === 0 && free === 1) return false
  return (
    to.revision >=
    start.revision + to.listChanges - start.listChanges + rewrites(start, to, free > 0)
  )
}

/** An issue without a plan, as a path's start: the write that makes its plan gives it a rank. */
const NO_PLAN = {
  sprint: null,
  listChanges: 0,
  revision: 0,
  rank: null,
  points: null,
  epic: null,
} as const

/**
 * How many writes besides changes of list a path from `from` to `seen` takes at least, `placed`
 * when it changes lists besides the closes, which a placement may do: of a plan, a placement alone
 * changes the rank, an estimate the points, and a choice, clearing, deletion, or rename of an epic
 * the epic, and a close or deletion of a sprint keeps all three.
 */
const rewrites = (
  from: Pick<CardPlan, "points" | "epic"> & { readonly rank: string | null },
  seen: CardPlan,
  placed: boolean,
) =>
  Number(!placed && from.rank !== null && from.rank !== seen.rank) +
  Number(from.points !== seen.points) +
  Number(from.epic?.id !== seen.epic?.id || from.epic?.title !== seen.epic?.title)

/**
 * The reads the server read before a close, and those it read after (`sidesIn`), and of those, the
 * ones it read after whichever way the others came (`proven`, by `CloseOrder.bounds`).
 */
type CloseSides = {
  readonly before: ReadonlyArray<ReadBatch>
  readonly after: ReadonlyArray<ReadBatch>
  readonly proven: ReadonlyArray<ReadBatch>
}

/** The fewest and the most of a plan's closes the server may have made before it read a batch. */
type Slots = readonly [number, number]

/**
 * A plan's closes in the order they came (`closes`), and where the page can tell the reads on their
 * way with them came among them: of each batch, the fewest and the most of the closes the server
 * made before it read it (`bounds`), and whether it read one batch before another (`earlier`).
 */
type CloseOrder = {
  readonly closes: ReadonlyArray<RolledUnnamed>
  readonly bounds: ReadonlyMap<ReadBatch, Slots>
  readonly earlier: (one: ReadBatch, other: ReadBatch) => boolean
  /**
   * The lowest id of a sprint that one of the moments, each of this session, had not made yet
   * (`UNMADE` alone), so it was made this session (`OrgReads.madeFrom`).
   */
  readonly madeFrom: number | undefined
  /**
   * Of each sprint a moment found ended, closing, closed, or deleted, the lowest id of a sprint the
   * same moment, or one every order the page knows puts after it, had not made yet (`UNMADE`
   * alone): every sprint of that id or higher was made after the sprint ended, since ids grow
   * table-wide (`BoardFacts.madeAfter`).
   */
  readonly madeAfter: ReadonlyMap<number, number>
}

/**
 * Where a sprint is in its life at one moment of the server's, which only goes forward: not made
 * yet, planned, active, closed, or deleted (`UNMADE`, `PLANNED`, `ACTIVE`, `CLOSED`, `DELETED`). A
 * sprint is made planned. A close is the last moment its sprint was active (`CLOSING`): after every
 * other moment it was, and before every moment it was closed. A closed sprint is deleted only with
 * its board, and a deleted one is never closed. Sprint ids grow as sprints are made and are never
 * used again (sprints' `AUTOINCREMENT`), so a sprint was made after every sprint of a lower id; and a
 * sprint stays on its board.
 */
const UNMADE = -1
const PLANNED = 0
const ACTIVE = 1
const CLOSING = 1.5
const CLOSED = 2
const DELETED = 3

/** A sprint of a board whose one active sprint was another, or that had none. */
const NOT_ACTIVE = [UNMADE, PLANNED, CLOSED, DELETED]

/** A sprint of a board whose every open sprint was another (`SprintsSeen.openOf`). */
const NOT_OPEN = [UNMADE, CLOSED, DELETED]

/** A sprint of a board whose every closed sprint was another (`SprintsSeen.closedOf`). */
const NOT_CLOSED = [UNMADE, PLANNED, ACTIVE, DELETED]

/** A sprint a plan named, which no plan names once it ended. */
const OPEN = [PLANNED, ACTIVE]

/** A sprint made before one of a higher id that was made. */
const MADE = [PLANNED, ACTIVE, CLOSED, DELETED]

/** A sprint that had ended by the moment: its close, or after. */
const ENDED = [CLOSING, CLOSED, DELETED]

/**
 * One moment of the server's, between when the page sent it and when its answer came (`sent`,
 * `came`, on the clock that dates reads), with the phases each sprint the page knows of there may
 * have been in, by sprint id (`phases`), the version it found of each sprint it read whole
 * (`versions`, `SprintsSeen.versions`), and the revision it found of each issue
 * (`SprintsSeen.revisions`).
 */
type Moment = {
  readonly sent: number
  readonly came: number
  readonly phases: Map<number, ReadonlyArray<number>>
  readonly versions: ReadonlyMap<number, number>
  readonly revisions: ReadonlyMap<string, number>
}

/**
 * How the page can order `closes` and `batches` (`CloseOrder`). Each close and each batch is one
 * moment of the server's, between when it was sent and when its answer came, and one came before
 * another along every chain of these:
 * - the page had one's answer before it sent the other (`RolledUnnamed.sent` and `at`,
 *   `ReadBatch.sentAt` and `landedAt`), which orders the closes, since the member's writes reach
 *   the server one at a time;
 * - one found a sprint at a lower version than the other (`Moment.versions`), which every change of
 *   the sprint raises;
 * - one is a read's earlier moment of the other (`SprintsSeen.earlier`), as a plan read's own
 *   board's open sprints come before its items' plans;
 * - one found a sprint at an earlier phase of its life than the other (`Moment.phases`): a batch,
 *   or any read this session (`OrgReads.sprintsSeen`), found it open as a plan's sprint
 *   (`SprintsSeen.open`), planned (`SprintsSeen.planned`), or active (`SprintsSeen.active`), every
 *   other sprint of a board it found the active sprint of, or none, not active, and every other
 *   sprint of a board it found every open sprint of (`SprintsSeen.openOf`) not made yet or ended,
 *   which once another moment before found it made had ended; a close found its sprint closing,
 *   and every other sprint of its board not active; the read the page took a close's version from,
 *   answered before the close was sent, found its sprint active, since a start raises the version;
 *   and a moment that found a sprint made found every sprint of a lower id made (`madeBelow`). A
 *   moment between two that found a sprint active found it active,
 *   and a sprint not active at a moment after one that found it active, or at the close, had
 *   ended, and before one, had not started; so each order the page learns narrows the phases, and
 *   those order more, until neither changes;
 * - a batch has an issue the close moved at a revision before the one the close gave it, or at it or
 *   later (`RolledUnnamed.moved`);
 * - a batch has an issue at a revision before the one the page knew when the close was sent
 *   (`RolledUnnamed.knew`);
 * - two moments, a batch or any read this session (`SprintsSeen.revisions`), have an issue at two
 *   revisions, since every write of a plan raises it.
 *
 * No batch comes after a read sent once a close's answer came: the page stops the reads on their
 * way before it reads again then (`readBoardsAgain`), and when it stores the answer.
 */
const closeOrder = (
  made: ReadonlyArray<RolledUnnamed>,
  batches: ReadonlyArray<ReadBatch>,
  seen: ReadonlyArray<SprintsSeen>,
): CloseOrder => {
  const closes = [...made].sort((a, b) => a.sent - b.sent)
  const earlier = [...batches, ...seen].flatMap((each) =>
    each.earlier === undefined ? [] : [each.earlier],
  )
  const boardOf = new Map<number, string>()
  for (const { board, closed } of closes) boardOf.set(closed, board)
  for (const { active, planned, ended = [], boards = [] } of [...batches, ...seen, ...earlier]) {
    for (const { board, sprint } of [...active, ...planned, ...ended, ...boards]) {
      if (sprint !== null) boardOf.set(sprint, board)
    }
  }
  const narrow = (moment: Moment, sprint: number, to: ReadonlyArray<number>) => {
    const was = moment.phases.get(sprint)
    const now = was === undefined ? to : was.filter((phase) => to.includes(phase))
    // Facts that disagree tell nothing of the sprint.
    if (now.length > 0) moment.phases.set(sprint, now)
  }
  /** A moment that found the active sprint of each board of `active`, or none. */
  const momentOf = (
    sent: number,
    came: number,
    active: ReadBatch["active"],
    versions: SprintsSeen["versions"] = [],
    revisions: SprintsSeen["revisions"] = new Map(),
  ): Moment => {
    const moment = {
      sent,
      came,
      phases: new Map<number, ReadonlyArray<number>>(),
      versions: new Map(versions.map(({ sprint, version }) => [sprint, version])),
      revisions,
    }
    for (const { board, sprint } of active) {
      for (const [each, its] of boardOf) {
        if (its === board && each !== sprint) narrow(moment, each, NOT_ACTIVE)
      }
      if (sprint !== null) narrow(moment, sprint, [ACTIVE])
    }
    return moment
  }
  /** A moment that found what `found` found of sprints. */
  const momentFound = (found: SprintsSeen) => {
    const { sentAt, landedAt, active, planned, open, openOf, closedOf, versions, revisions } = found
    const ended = (found.ended ?? []).map(({ sprint }) => sprint)
    const moment = momentOf(sentAt, landedAt, active, versions, revisions)
    for (const { sprint } of planned) narrow(moment, sprint, [PLANNED])
    for (const sprint of ended) narrow(moment, sprint, [CLOSED])
    for (const sprint of open) narrow(moment, sprint, OPEN)
    for (const [each, its] of boardOf) {
      if (its === openOf && !open.includes(each)) narrow(moment, each, NOT_OPEN)
      if (its === closedOf && !ended.includes(each)) narrow(moment, each, NOT_CLOSED)
    }
    return moment
  }
  // The moments: the closes, then the batches, at `first` on, then every read's sprints, each once,
  // and the read each close took its version from.
  const first = closes.length
  const moments = [
    ...closes.map(({ sent, at, board, closed }) => {
      const moment = momentOf(sent, at, [{ board, sprint: closed }])
      moment.phases.set(closed, [CLOSING])
      return moment
    }),
    ...batches.map(momentFound),
  ]
  const found = new Map<SprintsSeen, number>()
  for (const each of [...seen, ...earlier]) {
    if (!found.has(each)) found.set(each, moments.push(momentFound(each)) - 1)
  }
  for (const { sent, board, closed } of closes) {
    moments.push(momentOf(Number.NEGATIVE_INFINITY, sent, [{ board, sprint: closed }]))
  }
  const later = moments.map(() => new Set<number>())
  const precedes = (one: number, other: number) => later[one]?.add(other)
  // A read's earlier moment came before its later one.
  const afterEarlier = (each: SprintsSeen, at: number | undefined) => {
    const before = each.earlier === undefined ? undefined : found.get(each.earlier)
    if (before !== undefined && at !== undefined) precedes(before, at)
  }
  for (const [index, batch] of batches.entries()) afterEarlier(batch, first + index)
  for (const each of seen) afterEarlier(each, found.get(each))
  moments.forEach(({ came }, one) => {
    moments.forEach(({ sent }, other) => {
      if (came < sent) precedes(one, other)
    })
  })
  closes.forEach((close, at) => {
    batches.forEach((batch, index) => {
      const read = first + index
      for (const [id, revision] of batch.revisions) {
        const moved = close.moved[id]
        if (moved !== undefined) {
          if (revision < moved) precedes(read, at)
          else precedes(at, read)
        }
        const knew = close.knew[id]
        if (knew !== undefined && revision < (knew?.revision ?? 0)) precedes(read, at)
      }
    })
  })
  // Every write of a plan raises its revision, and every change of a sprint its version.
  const lower = <K>(one: ReadonlyMap<K, number>, other: ReadonlyMap<K, number>) =>
    [...one].some(([key, value]) => {
      const theirs = other.get(key)
      return theirs !== undefined && value < theirs
    })
  moments.forEach((one, a) => {
    moments.forEach((other, b) => {
      if (lower(one.revisions, other.revisions) || lower(one.versions, other.versions)) {
        precedes(a, b)
      }
    })
  })
  /** Every moment a chain from `from` reaches. */
  const reached = (from: number) => {
    const found = new Set<number>()
    const queue = [from]
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      for (const each of later[node] ?? []) {
        if (found.has(each)) continue
        found.add(each)
        queue.push(each)
      }
    }
    return found
  }
  /** Whether `one` found a sprint at an earlier phase than `other` could have. */
  const earlierPhase = (one: Moment, other: Moment) =>
    [...one.phases].some(([sprint, phases]) => {
      const theirs = other.phases.get(sprint)
      return theirs !== undefined && Math.max(...phases) < Math.min(...theirs)
    })
  /** Narrows each moment's phases by those of the moments before and after it; whether any did. */
  const narrowed = (after: ReadonlyArray<ReadonlySet<number>>) => {
    let changed = false
    moments.forEach((moment, at) => {
      for (const [sprint, phases] of moment.phases) {
        let fewest = Number.NEGATIVE_INFINITY
        let most = Number.POSITIVE_INFINITY
        moments.forEach((other, index) => {
          const theirs = other.phases.get(sprint)
          if (theirs === undefined || index === at) return
          if (after[index]?.has(at)) fewest = Math.max(fewest, Math.min(...theirs))
          if (after[at]?.has(index)) most = Math.min(most, Math.max(...theirs))
        })
        const now = phases.filter((phase) => fewest <= phase && phase <= most)
        if (now.length > 0 && now.length < phases.length) {
          moment.phases.set(sprint, now)
          changed = true
        }
      }
    })
    return changed
  }
  const sprints = new Set(moments.flatMap(({ phases }) => [...phases.keys()]))
  /**
   * Narrows each moment's phases of each sprint of a lower id than one it had made, which had been
   * made too (`MADE`); whether any did.
   */
  const madeBelow = () => {
    let changed = false
    for (const moment of moments) {
      let made = Number.NEGATIVE_INFINITY
      for (const [sprint, phases] of moment.phases) {
        if (!phases.includes(UNMADE)) made = Math.max(made, sprint)
      }
      for (const sprint of sprints) {
        const phases = moment.phases.get(sprint)
        if (sprint >= made || (phases !== undefined && !phases.includes(UNMADE))) continue
        const now = (phases ?? MADE).filter((phase) => phase !== UNMADE)
        // Facts that disagree tell nothing of the sprint.
        if (now.length === 0) continue
        moment.phases.set(sprint, now)
        changed = true
      }
    }
    return changed
  }
  let after = moments.map((_, node) => reached(node))
  for (let changed = true; changed; ) {
    changed = false
    moments.forEach((one, a) => {
      moments.forEach((other, b) => {
        if (a === b || after[a]?.has(b) === true || !earlierPhase(one, other)) return
        precedes(a, b)
        changed = true
      })
    })
    if (changed) after = moments.map((_, node) => reached(node))
    if (narrowed(after)) changed = true
    if (madeBelow()) changed = true
  }
  const nodes = new Map(batches.map((batch, index) => [batch, first + index]))
  const bounds = new Map(
    batches.map((batch, index) => {
      const read = first + index
      let fewest = 0
      let most = closes.length
      closes.forEach((_, at) => {
        if (after[at]?.has(read)) fewest = Math.max(fewest, at + 1)
        if (after[read]?.has(at)) most = Math.min(most, at)
      })
      return [batch, [fewest, most] as const]
    }),
  )
  const unmadeAt = moments.map(({ phases }) =>
    [...phases].flatMap(([sprint, its]) => (its.length === 1 && its[0] === UNMADE ? [sprint] : [])),
  )
  const unmade = unmadeAt.flat()
  // A sprint that had ended by a moment had ended by every moment after it, when every sprint of an
  // id as high as one that moment had not made yet was made after it.
  const madeAfter = new Map<number, number>()
  moments.forEach(({ phases }, at) => {
    const ended = [...phases].flatMap(([sprint, its]) =>
      its.every((phase) => ENDED.includes(phase)) ? [sprint] : [],
    )
    unmadeAt.forEach((ids, then) => {
      if (ids.length === 0 || (then !== at && after[at]?.has(then) !== true)) return
      const from = Math.min(...ids)
      for (const sprint of ended) {
        madeAfter.set(sprint, Math.min(madeAfter.get(sprint) ?? from, from))
      }
    })
  })
  return {
    closes,
    bounds,
    earlier: (one, other) => after[nodes.get(one) ?? -1]?.has(nodes.get(other) ?? -1) === true,
    madeFrom: unmade.length === 0 ? undefined : Math.min(...unmade),
    madeAfter,
  }
}

const seenOrders = new WeakMap<ReadonlyArray<SprintsSeen>, CloseOrder>()

/** The order of the moments `seen`, each of this session, alone (`closeOrder`), found once. */
const seenOrder = (seen: ReadonlyArray<SprintsSeen>): CloseOrder => {
  const kept = seenOrders.get(seen)
  if (kept !== undefined) return kept
  const order = closeOrder([], [], seen)
  seenOrders.set(seen, order)
  return order
}

/**
 * The lowest id of a sprint that one of the moments `seen` found, each of this session, had not
 * made yet, by every order the page knows of them (`closeOrder`): it was made this session.
 */
export const madeAmong = (seen: ReadonlyArray<SprintsSeen>): number | undefined =>
  seen.length === 0 ? undefined : seenOrder(seen).madeFrom

const MADE_AFTER_NONE: ReadonlyMap<number, number> = new Map()

/**
 * Of each sprint the moments `seen` found ended, the lowest id of a sprint made after it ended, by
 * every order the page knows of them (`CloseOrder.madeAfter`).
 */
const madeAfterAmong = (seen: ReadonlyArray<SprintsSeen>): ReadonlyMap<number, number> =>
  seen.length === 0 ? MADE_AFTER_NONE : seenOrder(seen).madeAfter

/**
 * Each plan's closes' order (`closeOrder`) by its records, with the batches and sprint facts it was
 * found from, which the views take again until one of them is replaced: none is ever changed.
 */
const closeOrders = new WeakMap<
  ReadonlyArray<RolledUnnamed>,
  {
    readonly batches: ReadonlyArray<ReadBatch>
    readonly seen: ReadonlyArray<SprintsSeen>
    readonly order: CloseOrder
  }
>()

const closeOrderOf = (
  made: ReadonlyArray<RolledUnnamed>,
  batches: ReadonlyArray<ReadBatch>,
  seen: ReadonlyArray<SprintsSeen>,
) => {
  const kept = closeOrders.get(made)
  if (kept?.batches === batches && kept.seen === seen) return kept.order
  const order = closeOrder(made, batches, seen)
  closeOrders.set(made, { batches, seen, order })
  return order
}

/** How many ways of the reads among the closes, whole or in part, `mostHeld` weighs at most. */
const MAX_WORLDS = 1024

/**
 * The most `held` gives of any way `shown`, batches of `order`, may have come among its closes
 * together, each batch at its own count of closes before it, beside the bounds of every other batch
 * (`CloseOrder.bounds`): two issues a batch the page cannot place shows may each have been rolled
 * over only on its own side of a close. It places the batches one at a time. A way that leaves some
 * on neither side of any close gives at least what every way it leads to gives, since a batch on a
 * side only rules more out, so `held` of it bounds them, and a way whose bound is no more than the
 * most found yet is not followed. Past `MAX_WORLDS` ways weighed, a way not followed gives its
 * bound; when no way fits, the bounds alone give theirs.
 */
const mostHeld = (
  order: CloseOrder,
  shown: ReadonlyArray<ReadBatch>,
  held: (world: ReadonlyMap<ReadBatch, Slots>) => number,
): number => {
  const slotsOf = (batch: ReadBatch): Slots => order.bounds.get(batch) ?? [0, order.closes.length]
  const unplaced = shown.filter((batch) => slotsOf(batch)[0] < slotsOf(batch)[1])
  const bounded = held(order.bounds)
  if (unplaced.length === 0) return bounded
  const placed = new Map<ReadBatch, number>()
  const worldNow = (): ReadonlyMap<ReadBatch, Slots> =>
    new Map([
      ...order.bounds,
      ...[...placed].map(([each, slot]) => [each, [slot, slot] as const] as const),
    ])
  let weighed = 0
  let most = Number.NEGATIVE_INFINITY
  const follow = (next: number, bound: number) => {
    if (bound <= most) return
    const batch = unplaced[next]
    if (batch === undefined || weighed >= MAX_WORLDS) {
      most = bound
      return
    }
    const [fewest, last] = slotsOf(batch)
    const ways: Array<readonly [number, number]> = []
    for (let slot = fewest; slot <= last; slot += 1) {
      const fits = [...placed].every(
        ([other, at]) =>
          (!order.earlier(other, batch) || at <= slot) &&
          (!order.earlier(batch, other) || slot <= at),
      )
      if (!fits) continue
      placed.set(batch, slot)
      weighed += 1
      ways.push([slot, held(worldNow())])
      placed.delete(batch)
    }
    for (const [slot, each] of ways.sort((a, b) => b[1] - a[1])) {
      placed.set(batch, slot)
      follow(next + 1, each)
      placed.delete(batch)
    }
  }
  follow(0, bounded)
  return Number.isFinite(most) ? most : bounded
}

/** Of each close of `order`, the batches the server read before it and after it in `world`. */
const sidesIn = (order: CloseOrder, world: ReadonlyMap<ReadBatch, Slots>) => {
  const known = new Map<RolledUnnamed, CloseSides>()
  return (close: RolledUnnamed): CloseSides => {
    const kept = known.get(close)
    if (kept !== undefined) return kept
    const at = order.closes.indexOf(close)
    const before: Array<ReadBatch> = []
    const after: Array<ReadBatch> = []
    for (const [batch, [fewest, most]] of world) {
      if (most <= at) before.push(batch)
      else if (fewest > at) after.push(batch)
    }
    const proven = after.filter((batch) => (order.bounds.get(batch)?.[0] ?? 0) > at)
    const sides = { before, after, proven }
    known.set(close, sides)
    return sides
  }
}

/**
 * The sets of `closes`, all into one sprint in the order they came, that may each have rolled the
 * issue over without naming it on one path of its history (`history`, the plans the session learned
 * of it), as their indexes, none a part of another: the most it may have been one of. Its plans are
 * states the server had, in the order of their revisions. A close came after the plan the page
 * knew when it was sent (`RolledUnnamed.knew`), every plan in its closed sprint, and the plan of
 * each read the server read before it (`sides`, `closeOrder`), and before every plan a read sent, or
 * an answer that came, after its answer came (`PlanSeen.at`, `RolledUnnamed.at`), and the plan of
 * each read the server read after it; one of them must be a plan learned after its answer came or of
 * a read the server read after it whichever way the other reads came (`CloseSides.proven`). A plan
 * learned between may be from either side. Each stretch between two plans in a row holds the moves of the closes that came
 * in it (`holdsCloses`). A record that names the issue rules it out (`noneOf`).
 */
const rolledBy = (
  closes: ReadonlyArray<RolledUnnamed>,
  id: string,
  history: ReadonlyArray<PlanSeen>,
  sides: (close: RolledUnnamed) => CloseSides,
  madeFrom: number | undefined,
): ReadonlyArray<ReadonlyArray<number>> => {
  const revisionOf = (plan: CardPlan | null) => plan?.revision ?? 0
  /** The revisions the issue had in `batches`. */
  const revisionsIn = (batches: ReadonlyArray<ReadBatch>) =>
    batches.flatMap(({ revisions }) => {
      const revision = revisions.get(id)
      return revision === undefined ? [] : [revision]
    })
  const plans = [...history]
  for (const close of closes) {
    const knew = close.knew[id]
    if (knew !== undefined && !plans.some((each) => revisionOf(each.plan) === revisionOf(knew))) {
      plans.push({ plan: knew, at: Number.NEGATIVE_INFINITY })
    }
  }
  plans.sort((a, b) => revisionOf(a.plan) - revisionOf(b.plan))
  /**
   * The stretches each close may have come in: stretch `n` ends at the `n`th plan, from 0. A closed
   * sprint takes no issue, and a close leaves none in it, so the close came after every plan in it
   * too.
   */
  const between = closes.map((close) => {
    if (close.noneOf.includes(id)) return undefined
    const knew = close.knew[id]
    const side = sides(close)
    const readBefore = Math.max(-1, ...revisionsIn(side.before))
    const readAfter = Math.min(Number.POSITIVE_INFINITY, ...revisionsIn(side.after))
    const after = plans.reduce(
      (last, each, index) =>
        each.plan?.sprint === close.closed ||
        (knew !== undefined && revisionOf(each.plan) <= revisionOf(knew)) ||
        revisionOf(each.plan) <= readBefore
          ? index + 1
          : last,
      0,
    )
    // A plan learned after the close's answer came, or of a read the page knows the server read
    // after the close, must show where the issue went.
    if (!plans.some((each) => each.at > close.at) && revisionsIn(side.proven).length === 0) {
      return undefined
    }
    const before = plans.findIndex(
      (each) => each.at > close.at || revisionOf(each.plan) >= readAfter,
    )
    return before < after ? undefined : ([after, before] as const)
  })
  const holds = (stretch: number, at: ReadonlyArray<number>) =>
    holdsCloses(
      stretch === 0 ? undefined : (plans[stretch - 1]?.plan ?? null),
      plans[stretch]?.plan ?? null,
      at.map((each) => closes[each]?.closed ?? Number.NaN),
      closes[at[0] ?? 0]?.sprint ?? Number.NaN,
      madeFrom !== undefined && (closes[at[0] ?? 0]?.closed ?? Number.NaN) >= madeFrom,
    )
  /** Whether the closes `set`, in order, fit the stretches together. */
  const together = (set: ReadonlyArray<number>) => {
    const place = (next: number, stretch: number, there: ReadonlyArray<number>): boolean => {
      const close = set[next]
      if (close === undefined) return holds(stretch, there)
      const [after, before] = between[close] ?? [1, 0]
      if (stretch >= after && stretch <= before && place(next + 1, stretch, [...there, close])) {
        return true
      }
      if (there.length > 0 && !holds(stretch, there)) return false
      for (let later = Math.max(stretch + 1, after); later <= before; later += 1) {
        if (place(next + 1, later, [close])) return true
      }
      return false
    }
    return place(0, -1, [])
  }
  const sets: Array<ReadonlyArray<number>> = []
  const grow = (set: ReadonlyArray<number>, from: number) => {
    let grew = false
    for (let close = from; close < closes.length; close += 1) {
      const larger = [...set, close]
      if (between[close] !== undefined && together(larger)) {
        grew = true
        grow(larger, close + 1)
      }
    }
    if (!grew && set.length > 0) sets.push(set)
  }
  grow([], 0)
  return sets.filter(
    (set, at) =>
      !sets.some(
        (other, index) =>
          index !== at && other.length > set.length && set.every((each) => other.includes(each)),
      ),
  )
}

/** Each set of `sets` without one of its closes, in every way: none of a set of one close. */
const lessOne = (
  sets: ReadonlyArray<ReadonlyArray<number>>,
): ReadonlyArray<ReadonlyArray<number>> =>
  sets.flatMap((set) =>
    set.length < 2 ? [] : set.map((_, at) => set.filter((_, other) => other !== at)),
  )

/**
 * How many of the issues (`mayBe`: each with the sets of closes it may have been one of the issues
 * of together, `rolledBy`) can be one of a close's, at most `counts` of each close's: the most the
 * closes' counts can hold of them, an issue once for each close of the set it takes. Each issue
 * takes one of its sets; one that is more than a close holds counts as many fewer there, as it may
 * have been one of none of them, which every set allows.
 */
const assigned = (
  counts: ReadonlyArray<number>,
  mayBe: ReadonlyMap<string, ReadonlyArray<ReadonlyArray<number>>>,
): number => {
  const held = counts.map(() => 0)
  const open: Array<ReadonlyArray<ReadonlyArray<number>>> = []
  for (const sets of mayBe.values()) {
    const [only] = sets
    if (sets.length !== 1 || only === undefined) open.push(sets)
    else for (const close of only) held[close] = (held[close] ?? 0) + 1
  }
  const most = new Map<string, number>()
  const best = (next: number, loads: ReadonlyArray<number>): number => {
    const capped = loads.map((load, close) => Math.min(load, counts[close] ?? 0))
    const sets = open[next]
    if (sets === undefined) return capped.reduce((sum, load) => sum + load, 0)
    const key = `${next}:${capped.join(",")}`
    const known = most.get(key)
    if (known !== undefined) return known
    let found = 0
    for (const set of sets) {
      const taken = [...capped]
      for (const close of set) taken[close] = (taken[close] ?? 0) + 1
      found = Math.max(found, best(next + 1, taken))
    }
    most.set(key, found)
    return found
  }
  return best(0, held)
}

/**
 * `view`, a plan as it shows, with each issue the page knows (`issues`, kept by an answer,
 * `CachedPlan.unnamed`, or known only by its plan, of a repository the read did not list,
 * `plannedIssues`) that neither its read nor the view names counted in the sprint its plan
 * has it in now (`planOf`, of a new issue on its way `planned`) rather than the one the read
 * counted it in. The read counted an issue of a repository whose issues it did not list
 * (`Plan.readRepos`), or one it would not list as the page knows it, as one closed before its
 * window, in the sprint of the revision the issue had when the read read it, which the page knows
 * when a source that came before the read was sent and a read sent after its answer came had it
 * (`times`, `PlanSeen.came`, `PlanSeen.sent`), else in the one an answer stored since found it in
 * (`CachedPlan.unnamed`), else in the one its newest plan before the writes on their way has
 * (`before`); and every other in none, as a new
 * issue on its way, or one that came since of a repository it listed, which the view no longer
 * lists, as once a settings save took its repository off. Each sprint's count is at least the
 * number of the distinct issues the view does not list that the page has in it now: those, those
 * the read lists (`withLeftCounted`), and those the page knows only by their newest plan
 * (`plannedIssues`), as once every listing of one was left out, since the read may have counted
 * one in none that came since, as another member's placement a newer read shows. The server counts every issue of a
 * sprint that is no item, and a count the page cannot tell, which `view` leaves out, stays out.
 *
 * A close saved since the read rolled issues into a sprint without naming them, which the read's
 * count of it holds (`CachedPlan.rolledUnnamed`). An issue may be one of them, or of several closes'
 * on one path of its history (`rolledBy`, by the plans the page learned of it, `OrgReads.history`,
 * the reads on their way with each close, `OrgReads.batches`, and what reads found of sprints,
 * `OrgReads.sprintsSeen`),
 * wherever it is now: the view counts it in that sprint besides as often as it is there, one by
 * one (an item, or one the read lists that the view does not) or in the read's count of it with
 * the moves since, so each close of a set it may have been one of counted it once too many, but
 * one of the set when the view counts it there besides once fewer than it is there, as one the
 * page knows only by its plan, or one the read counted there by the page's belief though it
 * counted none there. Each close's issues are at most its count, so the sprint counts as many
 * fewer as the closes' counts can hold of them (`assigned`), and only at least
 * (`ShownPlan.undercounted`).
 */
const withUnnamedMoved = (
  view: ShownPlan,
  read: CachedPlan,
  issues: Iterable<ShownCard>,
  planOf: (issue: IssueIdentity) => CardPlan | null | undefined,
  planned: (key: string) => CardPlan | null | undefined,
  before: (issue: IssueIdentity) => CardPlan | null | undefined,
  history: (id: string) => ReadonlyArray<PlanSeen> | undefined,
  batches: ReadonlyArray<ReadBatch>,
  sprintsSeen: ReadonlyArray<SprintsSeen>,
  madeFrom: number | undefined,
  times: { readonly readAt: number; readonly landedAt: number },
  plannedIssues: Iterable<IssueIdentity> = [],
): ShownPlan => {
  const listed = new Set(read.readRepos.map(({ repoId }) => repoId))
  const named = new Set(
    [...view.items, ...read.items, ...(read.takenOff ?? [])]
      .filter(isAnswered)
      .map((each) => identityOf(each)),
  )
  const viewKeys = new Set(view.items.map((each) => each.key))
  const kept = new Map((read.unnamed ?? []).map((each) => [identityOf(each), each]))
  let unlisted: Record<string, number> | undefined
  const move = (was: number | null | undefined, now: number | null | undefined) => {
    if (was === now) return
    unlisted ??= { ...view.unlisted }
    if (was != null && Object.hasOwn(unlisted, was)) {
      unlisted[was] = Math.max(0, (unlisted[was] ?? 0) - 1)
    }
    if (now != null && Object.hasOwn(unlisted, now)) unlisted[now] = (unlisted[now] ?? 0) + 1
  }
  /** The issues neither names that the page knows in each sprint now, by identity or key. */
  const inSprint = new Map<number, Set<string>>()
  const holds = (sprint: number | null | undefined, id: string) => {
    if (sprint != null) inSprint.set(sprint, (inSprint.get(sprint) ?? new Set()).add(id))
  }
  /** Each issue the read does not name that the page knows: where the read counted it, and now. */
  const countedIn: Array<
    readonly [IssueIdentity, number | null | undefined, number | null | undefined]
  > = []
  /** Whether the read counted `issue`, which it does not name, without naming it. */
  const unnamed = (issue: IssueIdentity & { readonly repoId: number }, known?: ShownCard) =>
    !listed.has(issue.repoId) || (known !== undefined && !listedSince(known, read.closedSince))
  const counted = (issue: IssueIdentity & { readonly repoId: number }, known?: ShownCard) => {
    const id = identityOf(issue)
    if (named.has(id)) return
    const asRead = history(id)?.find(
      (each) =>
        each.came !== undefined &&
        each.sent !== undefined &&
        each.came <= times.readAt &&
        each.sent >= times.landedAt,
    )
    const was = !unnamed(issue, known)
      ? null
      : asRead !== undefined
        ? (asRead.plan?.sprint ?? null)
        : kept.has(id)
          ? kept.get(id)?.sprint
          : before(issue)?.sprint
    const now = planOf(issue)?.sprint
    move(was, now)
    countedIn.push([issue, was, now])
    holds(now, id)
  }
  const seen = new Set<string>()
  for (const issue of issues) {
    if (isAnswered(issue)) {
      seen.add(identityOf(issue))
      counted(issue, issue)
    } else if (!viewKeys.has(issue.key)) {
      const now = planned(issue.key)?.sprint
      move(null, now)
      holds(now, issue.key)
    }
  }
  for (const [id, issue] of kept) if (!seen.has(id)) counted(issue)
  // One the page knows only by its plan, of a repository the read did not list, it counted as any
  // such issue.
  const known = [...plannedIssues]
  for (const issue of known) {
    const { repoId, number } = issue
    const id = identityOf(issue)
    if (repoId !== null && !seen.has(id) && !kept.has(id) && !listed.has(repoId)) {
      counted({ repoId, number })
    }
  }
  // An issue the read lists that the view does not, which `withLeftCounted` counted already, and
  // one the page knows only by its newest plan, as once every listing of it was left out, which
  // never moves a count when the read listed its repository, since the page cannot tell whether
  // the read counted it, are in their sprint too, since no statement deletes a plan.
  const inView = new Set(view.items.filter(isAnswered).map((each) => identityOf(each)))
  for (const issue of [...read.items, ...(read.takenOff ?? []), ...known]) {
    const id = identityOf(issue)
    if (!inView.has(id)) holds(planOf(issue)?.sprint, id)
  }
  const unsure: Array<number> = []
  const rolledInto = new Map<number, Array<RolledUnnamed>>()
  for (const close of read.rolledUnnamed ?? []) {
    rolledInto.set(close.sprint, [...(rolledInto.get(close.sprint) ?? []), close])
  }
  const order =
    read.rolledUnnamed === undefined || rolledInto.size === 0
      ? undefined
      : closeOrderOf(read.rolledUnnamed, batches, sprintsSeen)
  for (const [sprint, closes] of rolledInto) {
    if (order === undefined || !Object.hasOwn(unlisted ?? view.unlisted, sprint)) continue
    // Every issue the page knows may be one of the closes', wherever it is now (`rolledBy`). The
    // view counts each in the sprint besides the closes as often as it is there now: one by one,
    // or in the read's count of it with the moves since, by where the read counted it. One it
    // counts there once fewer than that, as one the page knows only by its plan, or one the read
    // counted there by the page's belief though the read's own count of the sprint, without the
    // closes' (`storeSprintEnded`), holds none, is one of a close's rightly, so each set of closes
    // it may have been one of counts it one fewer (`lessOne`).
    const readCounted =
      (read.unlisted[sprint] ?? 0) > closes.reduce((sum, close) => sum + close.count, 0)
    const besides = new Set(
      [
        ...view.items.filter(isAnswered),
        ...read.items,
        ...(read.takenOff ?? []),
        ...countedIn.map(([issue]) => issue),
      ].map(identityOf),
    )
    const oneShort = new Set(
      countedIn.flatMap(([issue, was]) =>
        was === sprint && !readCounted ? [identityOf(issue)] : [],
      ),
    )
    for (const issue of known) {
      const id = identityOf(issue)
      if (!besides.has(id) && planOf(issue)?.sprint === sprint) oneShort.add(id)
    }
    const mayBeOne = new Set([...besides, ...known.map(identityOf)])
    // The closes' counts hold as many of them as they can in one way the reads came among the
    // closes, whichever (`mostHeld`): the most of any way.
    const counts = closes.map((close) => close.count)
    const shown = batches.filter((batch) =>
      [...batch.revisions.keys()].some((id) => mayBeOne.has(id)),
    )
    const mayBeIn = (world: ReadonlyMap<ReadBatch, Slots>, ids: Iterable<string>) => {
      const sides = sidesIn(order, world)
      const mayBe = new Map<string, ReadonlyArray<ReadonlyArray<number>>>()
      for (const id of ids) {
        const all = rolledBy(closes, id, history(id) ?? [], sides, madeFrom)
        const of = oneShort.has(id) ? lessOne(all) : all
        if (of.length > 0) mayBe.set(id, of)
      }
      return mayBe
    }
    // Only an issue a batch the page cannot place shows may be one in one way and not another.
    const placing = new Set(
      shown
        .filter((batch) => {
          const [fewest, most] = order.bounds.get(batch) ?? [0, order.closes.length]
          return fewest < most
        })
        .flatMap((batch) => [...batch.revisions.keys()]),
    )
    // In the bounds, each batch the page cannot place is on neither side of a close, so an issue
    // that may be one of none there is one of none in every way, and a batch that shows no other
    // takes its place among the rest whichever way they came.
    const bounded = mayBeIn(order.bounds, mayBeOne)
    const settled = new Map([...bounded].filter(([id]) => !placing.has(id)))
    const varying = new Set([...bounded.keys()].filter((id) => placing.has(id)))
    const varies = shown.filter((batch) =>
      [...batch.revisions.keys()].some((id) => varying.has(id)),
    )
    const off = mostHeld(order, varies, (world) =>
      assigned(counts, new Map([...settled, ...mayBeIn(world, varying)])),
    )
    if (off === 0) continue
    unlisted ??= { ...view.unlisted }
    unlisted[sprint] = Math.max(0, (unlisted[sprint] ?? 0) - off)
    unsure.push(sprint)
  }
  // A sprint holds at least each of them, also one the read counted in none though its newest plan
  // has it there now, as one another member put there after the read, which a newer read shows.
  for (const [sprint, ids] of inSprint) {
    const counts = unlisted ?? view.unlisted
    if (!Object.hasOwn(counts, sprint) || (counts[sprint] ?? 0) >= ids.size) continue
    unlisted ??= { ...view.unlisted }
    unlisted[sprint] = ids.size
  }
  if (unlisted === undefined) return view
  return unsure.length === 0
    ? { ...view, unlisted }
    : undercountedAs({ ...view, unlisted }, [...new Set([...(view.undercounted ?? []), ...unsure])])
}

/**
 * The repository a write's request names its issue by, as `owner/name`, and its id; none for a
 * placement of a new issue the server has not answered yet.
 */
const namedBy = (write: OrgWrite) => {
  if (write._tag !== "Place") return { name: `${write.org}/${write.repo}`, repoId: write.repoId }
  const { shown } = write
  return isAnswered(shown)
    ? { name: `${write.org}/${shown.repo}`, repoId: shown.repoId }
    : undefined
}

/**
 * Every cached board and plan of the organization as it shows: `reads` with `queue`'s writes on
 * their way, in the order the member made them. What a write sends never comes from here
 * (`sentMove`, `sentCreate`, `sentPlacement`, `sentEstimate`) but where the page showed the issue,
 * which a move made on the board names (`seenFrom`) and a placement only when the client cannot
 * tell where the issue is (`placedFrom`): a projection that is wrong shows a wrong picture until
 * the next read, or the write earns a refusal, and nothing is saved from it.
 *
 * One projection serves every board and plan, so they agree on the issues they share. A board and
 * its plan show by the board's newest settings that a read of either, or the answer to a save,
 * has: its repositories, its columns, and those it hides. A save of them on its way shows from
 * where the member made it among the writes (`projectSave`). Each issue shows on every board and
 * plan as the newest read that lists it has it, by the rules that place an answer (`withCards`,
 * `withBoardCards`): its fields, its plan, its column, and whether a board or plan shows it at
 * all. An issue that a newer read leaves out, though that read would show it as the newest read
 * that lists it has it, shows nowhere until a read lists it: someone moved or closed it since, and
 * no read has shown where it went, so no drop names it as a neighbour.
 *
 * Then each write in turn names its neighbours on the board or plan it was made on, as the writes
 * before it leave it, an end of a list as the planned card there, and is ranked once among every
 * plan the client knows, as the server ranks it among every plan of the organization: directly
 * after or before a neighbour there is directly after or before it in any set of cards that holds
 * it, so the plans the client cannot see never change the order it shows. Its card or plan then
 * goes on every board and plan as the server's answer will, and off those that do not show it. A
 * new issue shows under a key of its own, first in its column, until the server answers with its
 * number, and a write dropped beside it names the number once the server has answered. An estimate
 * names no neighbour: it sets the points of the issue's plan, and gives an issue without one a plan
 * in the backlog after every plan the client knows (`projectField`). A placement puts its issue in
 * the list it goes to, a sprint's or the backlog, and shows nowhere once the issue is in none of
 * the lists it names (`placedFrom`), with each write of the member's still on its way taken as
 * saved where it shows, and as one that may have been saved where it does not (`endsAs`), since a
 * read may already have it saved. A write of a sprint shows from where the member made it among the
 * writes (`projectSprint`): a new sprint under an id of its own, a change at the version it names,
 * a deletion that puts the sprint's issues back in the backlog at their ranks, and a close that
 * moves its open issues to its rollover and its closed ones to the backlog. A projected rank
 * is only ever compared with ranks of the same projection, and never leaves it: no request, Undo,
 * cache, or held board carries one. A write whose board or plan is not cached, that will not be
 * sent (`refusal`), or that the server will refuse leaves its issue where it is until the server
 * answers, and the page sends no write that rests on one the server refuses (`Shown`); one whose
 * request names its repository by a name it no longer has by the newest word the page has
 * (`namedBy`, `holdsName`, `namesItsRepo`), which the server refuses whatever else it names, gives
 * it no rank either, and neither does a drop beside an issue the server reads under its key as
 * another repository's (`replacedBeside`). Without writes, and
 * with reads that agree, each board and plan is the one read. The views also say which write put
 * each issue where they show it (`placedBy`): a drop the member makes beside the issue rests on it;
 * and which writes move no issue (`movesNone`), those it leaves out as not sent among them, so
 * decide no end of a list that a later write goes to.
 */
export const project = (reads: OrgReads, queue: OrgQueue): OrgViews => {
  const facts = everyBoardFacts(reads)
  // Each write on its way that the server refuses as its board is gone (`refusedAsGone`): it moves
  // no issue, changes no board, ranks none, decides no end, and every write that rests on it is
  // refused as on any write not saved, so the projection takes it as failed so, and shows the
  // changes of boards on their way without it.
  const onGoneBoard = new Set<OrgWrite | ListsChange>([
    ...queue.pending.filter(
      (write) => !isFieldWrite(write) && onBoardGone(facts, queue.sent, write),
    ),
    ...queue.changing.flatMap((change) => {
      const write = change._tag === "Settings" ? change.request : change.write
      return onBoardGone(facts, queue.sent, write) ? [write] : []
    }),
  ])
  const changing = queue.changing.filter(
    (change) => !onGoneBoard.has(change._tag === "Settings" ? change.request : change.write),
  )
  const endedLists = knownEndings(facts)
  // When the page first knew each sprint the facts show ended (`BoardFacts.endedAt`), and each
  // issue's places from its newest read's or answer's own on past those ends (`foundIn`).
  const endedAt = new Map<number, number>()
  for (const board of facts.values()) {
    for (const [id, at] of board.endedAt) endedAt.set(id, Math.min(at, endedAt.get(id) ?? at))
  }
  const ownPlaces = new Map<string, ReadonlyArray<ReadonlyArray<InList>>>()
  // Each issue's newest plan as the reads and answers have it, by which a read that leaves an issue
  // out is judged (`keptGone`, `goneIssues`), and as the server has it once the sprint ends the
  // facts tell sent it on (`afterEndings`), which every other reader takes.
  const asRead = newestPlans(reads)
  const listings = resolveListings(reads, asRead, endedLists)
  const newestPlanned = listings.plans
  const newest = listings.shown
  const goneAt = keptGone(reads, asRead)
  const leftOut = (copy: SeenCard) => goneAt(copy) !== undefined
  const keptBy = keptNeighbours(
    queue,
    listings,
    (issue) => newestPlanned.get(identityOf(issue)) ?? null,
    goneAt,
  )
  const keptRead = newestKept(keptBy)
  const { gone } = goneIssues(reads, listings.byIssue.values(), asRead)
  const archivedNow = archivedRepos(listings.byIssue.values(), reads.archived)
  const shown = new Map(
    [...newest].flatMap(([key, seen]) =>
      gone.has(seen) ? [] : [[key, withRepoState(seen.data, archivedNow)] as const],
    ),
  )
  const settings = newestSettings(reads)
  const reposRead = repoReads(new Map(settings), changing)
  const boards = new Map<string, ShownBoard>()
  for (const [id, { data }] of reads.boards) {
    const cards = onlyShown(data.cards, shown)
    boards.set(id, boardWith(cards === data.cards ? data : { ...data, cards }, settings.get(id)))
  }
  const lists = new Map<string, ShownPlan>()
  for (const [id, { data }] of reads.plans) {
    const items = onlyShown(data.items, shown)
    lists.set(id, planWith(items === data.items ? data : { ...data, items }, settings.get(id)))
  }
  for (const [id, each] of facts) {
    const read = reads.plans.get(id)
    const plan = lists.get(id)
    if (read !== undefined && plan !== undefined) {
      lists.set(id, withOpenSprints(plan, read, each, endedLists, asRead))
    }
    showByFacts({ boards, lists }, id, each, shown)
  }
  // The settings each close on its way finds its board at, as the changes made before it leave them.
  const closingReads = new Map(
    changing.flatMap((change, at) =>
      change._tag === "Sprint" && change.write._tag === "SprintClose"
        ? [
            [
              change.write,
              repoReads(new Map(settings), changing.slice(0, at)).get(change.write.board) ??
                MAY_READ_ANY,
            ] as const,
          ]
        : [],
    ),
  )
  // The member's writes whose outcome no read may tell yet that may still apply, by what the page
  // knows now (`mayStillApply`): every other applies nowhere.
  const mayApply = stillUnsettled(reads, queue, facts).unsettled
  const sprintsChanging = changing.flatMap((change) =>
    change._tag === "Sprint" ? [change.write] : [],
  )
  // Each write of a sprint on its way that the page knows the server refuses, by when it was sent
  // (`knownSprintRefusal`), has failed, by the turns of the writes after it, so it changes nothing
  // (`refusal`): no list or window (`projectSprint`, `boardWindows`), and a deletion or close of it
  // moves no issue (`endedAs`); and so has each settings save on a board the page knows is gone,
  // which the server refuses.
  const endings = new Map<SprintEnd, Error | SprintEnded>(queue.endings)
  const changedNothing = new Set<ListsChange>(queue.changedNothing)
  for (const change of queue.changing) {
    const write = change._tag === "Settings" ? change.request : change.write
    const why =
      change._tag === "Sprint"
        ? knownSprintRefusal(facts, change.write, queue.sent.get(change.write))
        : onGoneBoard.has(write)
          ? BOARD_GONE
          : undefined
    if (why === undefined) continue
    changedNothing.add(write)
    if (change._tag === "Sprint" && endsSprint(change.write)) endings.set(change.write, why)
  }
  // The writes whose outcome no read may tell yet that `mayStillApply` keeps are none it refuses.
  const { windows, taken } = boardWindows(facts, sprintsChanging, mayApply, (write) =>
    changedNothing.has(write),
  )
  // A write refused at its turn has failed by the turns of the writes after it, so a write that
  // rests on it is refused too, and shows nowhere either.
  const failed = new Map<OrgWrite, Error>(queue.failed)
  for (const write of queue.pending) if (onGoneBoard.has(write)) failed.set(write, BOARD_GONE)
  const plans = everyPlan(newest, keptRead, keptBy, newestPlanned)
  const kept = new Map<OrgWrite, Map<string, BoardCard>>()
  // Each drop's neighbours whose repository the member can no longer read since the drop saw them,
  // or whose copy a newer read left out, whatever read supplies them now.
  const lost = new Map<OrgWrite, Set<string>>()
  for (const by of queue.pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    const own = new Map<string, BoardCard>()
    // A new issue on its way that the drop was made beside, which no read showed it, counts as the
    // server saved it.
    const created = by.rests.flatMap((rest) => {
      const answer = rest._tag === "Create" ? queue.answers.get(rest) : undefined
      return answer !== undefined && "card" in answer
        ? [{ key: answer.card.key, data: answer.card, readAt: 0 }]
        : []
    })
    const gone = new Set(
      [...by.beside, ...created].flatMap(({ key, ...seen }) =>
        accessLost(reads, { ...seen, by }, key) ? [key] : [],
      ),
    )
    // A neighbour it kept no copy of, as the newest read of it by its identity has it.
    for (const { key, repoId } of namedBeside(by)) {
      if (by.beside.some((seen) => seen.key === key) || keptBy.get(by)?.has(key) === true) continue
      const number = Number(key.slice(key.lastIndexOf("#") + 1))
      const sighting = listings.sighted.get(identityOf({ repoId, number }))
      if (sighting !== undefined && accessLost(reads, { ...sighting, by }, key)) gone.add(key)
    }
    for (const [key, card] of keptBy.get(by) ?? []) {
      if (leftOut(card) || accessLost(reads, card, key)) gone.add(key)
      else own.set(key, card.data)
    }
    kept.set(by, own)
    if (gone.size > 0) lost.set(by, gone)
  }
  const onTheirWay = new Set<OrgWrite | SprintWrite>([
    ...queue.pending.filter((write) => !onGoneBoard.has(write)),
    ...sprintsChanging,
  ])
  const showing = new Map<PlaceWrite, Ended>()
  const ending = new Map<SprintEnd, ReadonlyMap<string, InList>>()
  const ended = endedAs({ ...queue, failed, endings })
  const identities = new Map(
    [...keptRead, ...newest].map(([key, { data }]) => [key, data] as const),
  )
  const renamed = renamedIn(newest)
  // An issue under a key has its plan as the writes so far leave it; one under none, its newest,
  // past each sprint end the facts tell (`afterEndings`), or as a write so far put it, which only
  // the deletions and closes of sprints on their way so far change further, since they move every
  // issue of their sprint (`endingSends`): a deletion to the backlog, and a close to its rollover,
  // closed or not, as an open issue, since the issue is under none of the names the board reads,
  // and the server finishes only the closed issues of the repositories it reads under them.
  const unseen: Projecting["unseen"] = new Map()
  const planOf = (card: IssueIdentity) => {
    const id = identityOf(card)
    if (renamed(card) !== undefined) return plans.get(id)?.plan
    const written = unseen.get(id)
    let plan = written === undefined ? newestPlanned.get(id) : written.plan
    for (const end of ending.keys()) {
      if (plan == null || plan.sprint !== end.sprint) continue
      const [sent] = endingSends(endingOf(end, READS_NONE), OPEN_ISSUE)
      plan = pastEndedPlan(endedLists, id, OPEN_ISSUE, {
        ...plan,
        ...listMoved(plan, sent?.to ?? null),
      })
    }
    return plan
  }
  const cards = new Map<string, ShownCard>(shown)
  // Every issue the page knows a plan of, by identity, also one no read or answer shows any more.
  const plannedIssues = [...newestPlanned.keys()].map((id) => {
    const at = id.lastIndexOf("#")
    return { repoId: Number(id.slice(0, at)), number: Number(id.slice(at + 1)) }
  })
  const backlogged = new Set<string>()
  const asSaved = <C extends { readonly key: string; readonly plan: CardPlan | null }>(card: C) =>
    card.plan !== null && backlogged.has(card.key)
      ? { ...card, plan: { ...card.plan, sprint: null, listChanges: 0 } }
      : card
  const counted = (id: string, view: ShownPlan, saved = false) => {
    const cached = reads.plans.get(id)
    if (cached === undefined) return view
    const read = cached.data
    const items = saved ? view.items.map(asSaved) : view.items
    const asWritten = items.some((item, at) => item !== view.items[at]) ? { ...view, items } : view
    const off = withUnlistedOff(asWritten, read, planOf)
    const before = (issue: IssueIdentity) => newestPlanned.get(identityOf(issue))
    // A new issue on its way, which has no identity yet, by its key.
    const planned = (key: string) => {
      const plan = plans.get(movingRef({ key }))?.plan
      return saved && plan != null ? asSaved({ key, plan }).plan : plan
    }
    const known = [...lastKnown].flatMap(([id, { data }]) => (unseen.has(id) ? [] : [data]))
    const issues = [...cards.values(), ...unseen.values(), ...known]
    return withUnnamedMoved(
      off,
      read,
      issues,
      planOf,
      planned,
      before,
      (id) => reads.history.get(id),
      reads.batches,
      reads.sprintsSeen,
      reads.madeFrom,
      { readAt: cached.readAt, landedAt: cached.landedAt ?? cached.readAt },
      plannedIssues,
    )
  }
  // Each issue no read shows that the drops kept or a read or answer this session had, by identity,
  // as the newest of them has it, unless a read since left it out where it would show it.
  const shownIssues = new Set([...cards.values()].filter(isAnswered).map(identityOf))
  const copies = new Map<string, SeenCard>()
  const newer = (copy: SeenCard) => {
    const id = identityOf(copy.data)
    const known = copies.get(id)
    if (known === undefined || known.readAt < copy.readAt) copies.set(id, copy)
  }
  for (const [by, each] of keptBy) {
    for (const [key, copy] of each) {
      if (!shownIssues.has(identityOf(copy.data)) && lost.get(by)?.has(key) !== true) newer(copy)
    }
  }
  const lastKnown = new Map<string, SeenCard>()
  for (const [id, sightings] of reads.seen) {
    if (shownIssues.has(id)) continue
    for (const seen of sightings) {
      const known = lastKnown.get(id)
      if (!leftOut(seen) && (known === undefined || known.readAt < seen.readAt)) {
        lastKnown.set(id, seen)
      }
    }
  }
  for (const seen of lastKnown.values()) newer(seen)
  const hidden = (issue: IssueIdentity, otherwise?: BoardCard) => {
    const id = identityOf(issue)
    if (shownIssues.has(id)) return undefined
    const known = unseen.get(id) ?? copies.get(id)?.data ?? otherwise
    if (known === undefined) return undefined
    const plan = planOf(known)
    return plan === undefined ? known : { ...known, plan }
  }
  /** Every planned issue no read shows that the page knows, under a name its repository has. */
  const allHidden = () =>
    [...new Set([...unseen.keys(), ...copies.keys()])].flatMap((id) => {
      const known = copies.get(id)?.data ?? unseen.get(id)
      const issue = known === undefined ? undefined : hidden(known)
      return issue !== undefined &&
        issue.plan !== null &&
        holdsName(reads.owners, reads.replaced, fullNameOf(issue.key), issue.repoId)
        ? [issue]
        : []
    })
  /**
   * The issues the server lists on `view` that it does not show (`listed`): those no read shows,
   * and those other reads show of a repository whose read on the view failed, which `lists` takes.
   */
  const unshownOn = (
    view: Pick<ShownBoard, "board" | "failedRepos">,
    listed: ReadonlyArray<ShownCard>,
    lists: (issue: ShownCard) => boolean,
  ) => {
    const keys = new Set(listed.map((each) => each.key))
    return [
      ...allHidden(),
      ...[...cards.values()].filter((card) => card.plan !== null && !readsRepo(view, card.repo)),
    ].filter((issue) => namesRepo(view.board, issue.repo) && !keys.has(issue.key) && lists(issue))
  }
  const labels = labelFactsFrom(reads)
  const projecting: Projecting = {
    plans,
    cards,
    kept,
    lost,
    settings,
    boards,
    lists,
    counted,
    backlogged,
    asSaved,
    archived: ({ repoId, readOnlyReason }) =>
      (repoId === null ? undefined : archivedNow.get(repoId)?.archived) ?? readOnlyReason !== null,
    placedBy: new Map(),
    movesNone: new Set(),
    listedIn: new Map(),
    changing,
    reposRead,
    places: new Map(),
    start: new Map(
      [...shown.values()].map((card) => {
        const ref = rankRef(card)
        return [ref, placesOf(card, plans.get(ref)?.plan ?? null)] as const
      }),
    ),
    windows,
    taken,
    elsewhere: elsewhereBy(mayApply, taken),
    answerLost: answerLost(queue),
    closesFrom: Math.max(
      ...[...facts.values()].flatMap(({ clock }) =>
        clock === undefined ? [] : [clock.doneSince, clock.sprintLimit],
      ),
    ),
    ended: endedLists,
    closingReads,
    behind: new Set([...facts.values()].flatMap(({ behind }) => [...behind])),
    selfEnded: new Set(
      sprintsChanging.filter((write) => {
        const board = facts.get(write.board)
        return (
          endsSprint(write) &&
          queue.sent.has(write) &&
          !changedNothing.has(write) &&
          board?.ended.has(write.sprint) === true &&
          board.followsFrom(write)
        )
      }),
    ),
    showing,
    ending,
    identities,
    rankedBy: new Map<string, OrgWrite | null>(
      [...plans].flatMap(([ref, { plan }]) => (plan === null ? [] : [[ref, null] as const])),
    ),
    unseen,
    hidden,
    unshownCards: (board) =>
      unshownOn(
        board,
        board.cards,
        (issue) => showsColumn(board, columnNow(issue, labels)) && inBoardWindow(issue, board),
      ),
    unshownItems: (plan) => unshownOn(plan, plan.items, (issue) => listsInWindow(plan, issue)),
    endsAs: (earlier, issue) => {
      if (!onTheirWay.has(earlier)) return ended(earlier, issue)
      if (earlier._tag === "Place") return showing.get(earlier) ?? { _tag: "unknown" }
      if (earlier._tag !== "SprintDelete" && earlier._tag !== "SprintClose") {
        return { _tag: "unknown" }
      }
      if (endings.has(earlier)) return ended(earlier, issue)
      const list = ending.get(earlier)?.get(identityOf(issue))
      return list === undefined ? { _tag: "unknown" } : { _tag: "saved", list }
    },
    named: new Map(),
    sent: queue.sent,
    closedWhenSent: queue.closedWhenSent,
    movesAsSent: queue.movesAsSent,
    states: reads.states,
    labels,
    foundIn: foundInBy(endedLists, endedAt, (id) => {
      const known = ownPlaces.get(id)
      if (known !== undefined) return known
      const own = asRead.get(id)
      const card = listings.sighted.get(id)?.data ?? OPEN_ISSUE
      const places =
        own === undefined ? [] : pastEndings(endedLists, id, card, planStays(own)).chain
      ownPlaces.set(id, places)
      return places
    }),
    owners: reads.owners,
    replaced: reads.replaced,
  }
  let changed = 0
  /** Shows the changes of boards the member made before the first `count` writes, in turn. */
  const changeBefore = (count: number) => {
    for (const change of changing.slice(changed)) {
      if (change.after > count) return
      changed += 1
      if (change._tag === "Settings") projectSave(projecting, change.request)
      else {
        if (!changedNothing.has(change.write)) projectSprint(projecting, change.write)
        showActiveOf(projecting, change.write.board)
      }
    }
  }
  for (const [index, made] of queue.pending.entries()) {
    changeBefore(index)
    const refused =
      refusal(made, { ...queue, failed, changedNothing }) ??
      (onGoneBoard.has(made) ? BOARD_GONE : undefined)
    if (refused !== undefined) {
      failed.set(made, refused)
      projecting.movesNone.add(made)
      continue
    }
    const write = withSavedKeys(made, queue.created)
    // An estimate or epic choice of an issue with a plan so far, by its identity, since an earlier
    // write may have given it one where nothing shows it or under another name, or one that clears
    // its field, moves no issue, whether or not the server takes it.
    if (isFieldWrite(write) && fieldMovesNone(write, projecting.rankedBy.has(rankRef(write)))) {
      projecting.movesNone.add(made)
    }
    // The server refuses a write under a name its repository no longer has, and every write that
    // rests on it, as the newest word the page has of the name says.
    const name = namedBy(write)
    if (name !== undefined && !holdsName(reads.owners, reads.replaced, name.name, name.repoId)) {
      failed.set(made, new RequestFailed(`${name.name} is another repository's`, 409, undefined))
      continue
    }
    if (replacedBeside(projecting, write)) {
      failed.set(made, new RequestFailed("A neighbour is another repository's", 409, undefined))
      continue
    }
    // One whose request names its repository by a name it no longer has by the claims, as a new
    // issue's placement the server has not answered yet, shows nowhere and plans nothing, as the
    // server refuses it.
    const named = namesItsRepo(reads.owners, write)
    // A new issue is in no list before it.
    const before = write._tag === "Create" ? undefined : writtenShown(projecting, write)
    const from = before === undefined ? undefined : placesNow(projecting, before, changed)
    // A drop rests on the write as the member made it, not on the copy that names saved keys.
    const shows: Shown = !named
      ? "nowhere"
      : write._tag === "Move"
        ? projectMove(projecting, write, made)
        : write._tag === "Create"
          ? projectCreate(projecting, write)
          : isFieldWrite(write)
            ? projectField(projecting, write)
            : made._tag === "Place"
              ? projectPlacement(projecting, write, made)
              : "nowhere"
    if (shows === "refused") {
      failed.set(made, new RequestFailed("The server refuses it", 409, undefined))
    }
    const after = writtenShown(projecting, write)
    // The places its issue may be in just before and just after it, each as the changes of boards
    // made after it leave them, whatever the issue's later writes do, which a drop that rests on
    // this one rests on too.
    if (
      shows === "shows" &&
      after !== undefined &&
      (from !== undefined || write._tag === "Create")
    ) {
      const places = writtenPlaces(projecting, write, made, from ?? [], after)
      projecting.places.set(rankRef(after), { places, at: changed })
      const later = changing.slice(changed)
      const lists = listedOn(projecting, afterChanges(projecting, places, later))
      projecting.listedIn.set(
        made,
        from === undefined
          ? lists
          : bothListed(listedOn(projecting, afterChanges(projecting, from, later)), lists),
      )
    }
    // Its issue has a plan from now on, which this write gave it unless an earlier one did, whether
    // or not the projection could show it, so a later write of the issue that ranks nothing leaves
    // its place to this one, under whatever name it shows: a drop beside it rests on this one, and
    // should the server not save it, is refused for it, since the later one then gives the first.
    const given = named && shows !== "refused" ? plannedBy(write) : undefined
    if (given !== undefined && !projecting.rankedBy.has(given)) {
      projecting.rankedBy.set(given, made)
    }
  }
  changeBefore(queue.pending.length)
  for (const [id, view] of projecting.lists) projecting.lists.set(id, counted(id, view))
  return {
    boards: projecting.boards,
    plans: projecting.lists,
    placedBy: projecting.placedBy,
    movesNone: projecting.movesNone,
    listedIn: projecting.listedIn,
    owners: reads.owners,
    behind: projecting.behind,
  }
}
