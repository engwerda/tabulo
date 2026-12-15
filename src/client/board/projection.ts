import {
  type Board,
  type BoardCard,
  type BoardColumn,
  type CardPlan,
  type CountedPlan,
  DEFAULT_BOARD_ID,
  type InList,
  type IssueIdentity,
  laterPlan,
  listMoved,
  type MovePlace,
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
import { RequestFailed } from "../api.ts"
import {
  type CachedPlan,
  compareSprints,
  listsCard,
  placedPlan,
  resolvePlace,
  type ShownPlan,
  withBoardCard,
  withBoardCards,
  withLeftCounted,
} from "../plan/plan-view.ts"
import { columnsInOrder } from "./board-settings.ts"
import {
  inColumn,
  isAnswered,
  type MovePlacement,
  movedCard,
  moveNeighbours,
  type NewIssueCard,
  orgKey,
  plannedEnd,
  readsRepo,
  type ShownBoard,
  type ShownCard,
  showsCard,
  withCard,
  withCardPlan,
  withCards,
} from "./board-view.ts"
import { type Ended, namedLists, placedFrom } from "./placed-from.ts"
import {
  ALWAYS,
  type BoardChange,
  both,
  type ChangeOutcome,
  type CreateWrite,
  either,
  endedAs,
  endsSprint,
  type FieldWrite,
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
  SprintVersionPassed,
  type SprintWrite,
  sentFrom,
  type UnsettledPlacement,
  type UnsettledWrite,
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
  readonly owners: NameOwners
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
 * null until one did; the highest version the server refused a change, deletion, or close into the
 * backlog of it at as changed (`passed`, 0 until it did), so it had the sprint at a later one; the
 * sprints of its board a source named planned while it named this one active (`plannedBeside`); and
 * those of its board that had ended when a source named this one open (`openPast`): each the page
 * knew ended before the source was sent, and each the source itself shows ended, so this one had
 * not closed by the time that one ended; and the issues a read listed that itself shows this one
 * ended, sent before the page knew it did (`listedEnded`), so that read had them where they were
 * after the end, as every read sent since does. It ended once the server said so, as History
 * listing it closed, a refusal of a placement into it as closed or gone, or a saved deletion or
 * close of it, and once a source says otherwise of it than one the server answered before
 * (`withSprintsSeen`). One that closed started, since only an active sprint closes; one that is
 * gone may never have. When the page first learned that the server had no such sprint (`gone`),
 * as a refusal of a write of it or a placement into it as `sprint_not_found` came, null until it
 * did. How it ended, once a source the server answered tells (`endedBy`), null until one does.
 */
export type KnownSprint = {
  readonly since: number
  readonly started: number | null
  readonly ended: boolean
  readonly endedAt: number | null
  readonly sprint: Sprint | null
  readonly passed: number
  readonly plannedBeside: ReadonlyArray<number>
  readonly openPast: ReadonlyArray<number>
  readonly listedEnded: ReadonlySet<string>
  readonly gone: number | null
  readonly endedBy: SprintEndedBy | null
}

/**
 * How a sprint ended, as a source the server answered tells, which decides where its issues went
 * (`endingSends`): deleted, which sent every issue to the backlog, as a saved deletion's answer
 * says, or a refusal as gone once the page knows the board outlived it (`goneEnded`); left out of
 * History (`notInHistory`), which lists every closed sprint of the board when it lists fewer than
 * `MAX_SPRINT_HISTORY`, once it does not list one that ended before it was sent, since the server
 * deletes no closed sprint but with its board, and answers History only of a board there after it
 * read the board's sprints (`listSprints`), so deleted, while the page does not know the board
 * gone (`knownEndings`); or closed into `rollover`, null for the backlog, as a saved close's answer
 * says, which names every issue it finished, so it sent every other to the rollover.
 */
export type SprintEndedBy =
  | { readonly _tag: "deleted" }
  | { readonly _tag: "notInHistory" }
  | { readonly _tag: "closed"; readonly rollover: number | null }

const DELETED: SprintEndedBy = { _tag: "deleted" }
const NOT_IN_HISTORY: SprintEndedBy = { _tag: "notInHistory" }

/**
 * How a sprint of `board` ended that the server answered it has none of, as the page learned at
 * `gone` (`KnownSprint.gone`), once a source sent at `shows` shows the board as the server had it
 * after then (`SprintsSeen.shows`): deleted, once the page knows the board outlived that answer,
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
  board === DEFAULT_BOARD_ID || (shows !== undefined && shows > gone) ? DELETED : null

/**
 * What a read of a board's sprints, or an answer about one, says of them (`withSprintsSeen`): the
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
 * board read reads them in one batch, and a plan read its plans after its sprints. A saved deletion
 * or close says how its sprint ended (`endedBy`), and a History read that lists fewer closed sprints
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
export type SprintsSeen = {
  readonly started: ReadonlyArray<number>
  readonly planned?: ReadonlyArray<number> | undefined
  readonly closed?: ReadonlyArray<number> | undefined
  readonly ended: ReadonlyArray<number>
  readonly whole?: ReadonlyArray<Sprint> | undefined
  readonly passed?: ReadonlyArray<Pick<Sprint, "id" | "version">> | undefined
  readonly listedAll?: number | undefined
  readonly namedActive?: number | undefined
  readonly listing?: ReadonlyArray<string> | undefined
  readonly endedBy?: ReadonlyArray<{ readonly id: number; readonly by: SprintEndedBy }> | undefined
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
 *   not list closed (`notInHistory`), which also says the server had no such sprint (`gone`); or,
 *   of a sprint the server had none of, the board `board` it is of, once the page knows that board
 *   outlived that answer (`goneEnded`): the default board, or one a source sent since shows
 *   (`shows`), which then was deleted.
 * - Every sprint of a board the page knows is gone ended (`KnownBoard.gone`), also one a source
 *   names only since, as a read sent before the board's deletion and answered after.
 */
export const withSprintsSeen = (
  knownBoard: KnownBoard,
  board: string,
  at: number,
  seen: SprintsSeen,
): KnownBoard => {
  const {
    started,
    planned = [],
    closed = [],
    ended,
    whole = [],
    passed = [],
    listedAll,
    namedActive,
    listing = [],
    endedBy = [],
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
      readonly plannedBeside?: ReadonlyArray<number>
      readonly openPast?: ReadonlyArray<number>
      readonly listedEnded?: ReadonlyArray<string>
      readonly gone?: number
      readonly endedBy?: SprintEndedBy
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
      plannedBeside: added.length === 0 ? beside : [...beside, ...added],
      openPast: outlives.length === 0 ? past : [...past, ...outlives],
      listedEnded: listedNow.length === 0 ? listedAfter : new Set([...listedAfter, ...listedNow]),
      gone: fact.gone === undefined ? goneAt : Math.min(goneAt ?? fact.gone, fact.gone),
      // Any other source that tells how it ended says more than History's leaving it out.
      endedBy:
        was?.endedBy?._tag === "notInHistory"
          ? (fact.endedBy ?? was.endedBy)
          : (was?.endedBy ?? fact.endedBy ?? null),
    }
    if (
      was !== undefined &&
      now.since === was.since &&
      now.started === was.started &&
      now.ended === was.ended &&
      now.endedAt === was.endedAt &&
      now.sprint === was.sprint &&
      now.passed === was.passed &&
      now.plannedBeside === was.plannedBeside &&
      now.openPast === was.openPast &&
      now.listedEnded === was.listedEnded &&
      now.gone === was.gone &&
      now.endedBy === was.endedBy
    ) {
      return
    }
    next.set(id, now)
    changed = true
  }
  for (const sprint of whole) learn(sprint.id, { sprint })
  for (const { id, version } of passed) learn(id, { passed: version })
  for (const id of open) learn(id, {})
  for (const id of started) learn(id, { started: true, plannedBeside: planned })
  for (const id of closed) learn(id, { started: true, ended: true })
  for (const id of ended) learn(id, { ended: true })
  for (const id of gone) learn(id, { ended: true, gone: at })
  for (const { id, by } of endedBy) learn(id, { ended: true, endedBy: by })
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
      // such sprint, as a refusal as gone does (`goneEnded`).
      learn(
        id,
        unlisted && closedWhole && !closed.includes(id)
          ? { ended: true, gone: at, endedBy: NOT_IN_HISTORY }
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

/**
 * A repository's name in the organization as a read or an answer said it, as its cards' `repo` has
 * it: `repo` null for none, as an answer that named the repository under another organization's
 * name, as after a transfer (`learnAnsweredNames`), said.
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
 * Which repository has each name of the organization, lowercased, and which name each repository
 * has, or that it has none: the newest claim of each name (`byName`) and of each repository
 * (`byRepo`) (`withNameClaims`). A repository has a name only while both say so (`hasName`): a
 * claim of a newer name of the repository, or that it has none, takes the older one from it,
 * whatever repository the server said nothing of since has the older one now. A claim that a
 * repository has no name gives no name to any repository.
 */
export type NameOwners = {
  readonly byName: ReadonlyMap<string, NameClaim>
  readonly byRepo: ReadonlyMap<number, RepoClaim>
}

/** No claim of any name. */
export const NO_NAME_CLAIMS: NameOwners = { byName: new Map(), byRepo: new Map() }

/**
 * The id of the repository that has the name `repo`, an `owner/name` of the organization `org`
 * in any case, by the newest claim of the name (`NameOwners.byName`); none for a name the server
 * said nothing of this session. With `nameTaken`, whether another repository took the name an issue
 * shows under, whose Forgejo address by that name would open that repository's page, as on a board
 * held still that shows a card a newer read or answer displaced.
 */
export const ownerIds = (org: string, owners: NameOwners, repo: string): ReadonlyArray<number> => {
  const owner = `${orgKey(org)}/`
  const name = repo.toLowerCase()
  const claim = name.startsWith(owner) ? owners.byName.get(name.slice(owner.length)) : undefined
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

/** Whether `claim` replaces `known`, the claim kept of its name or of its repository. */
const replaces = (known: RepoClaim | undefined, claim: RepoClaim) =>
  known === undefined ||
  known.at < claim.at ||
  (known.at === claim.at && (known.repoId !== claim.repoId || known.name !== claim.name))

/**
 * Of `named`, the repositories' names and ids one answer or read said at once, those it says
 * something of: none that it names under a name it names another repository under too, nor of a
 * repository it names under two names, none among them (`RepoName`). The server read those at
 * different times, as a rename between its reads of two repositories or of one gave a name to
 * another repository, so the answer does not tell which of them is the newer.
 */
const unambiguousClaims = (named: Iterable<RepoName>): ReadonlyArray<RepoName> => {
  const claims = [...named]
  const ids = new Map<string, Set<number>>()
  const names = new Map<number, Set<string | null>>()
  for (const { repo, repoId } of claims) {
    const name = repo?.toLowerCase() ?? null
    if (name !== null) ids.set(name, (ids.get(name) ?? new Set()).add(repoId))
    names.set(repoId, (names.get(repoId) ?? new Set()).add(name))
  }
  return claims.filter(
    ({ repo, repoId }) =>
      (repo === null || ids.get(repo.toLowerCase())?.size === 1) && names.get(repoId)?.size === 1,
  )
}

/**
 * `owners` with each of `named`, a repository's name and id the server answered, said `at`, in
 * place of the claim of its name and of the claim of its repository that is older (`RepoClaim`);
 * of a repository it names in no name of the organization (`RepoName`), only of the repository's;
 * `owners` itself when none is. A claim keeps its name and repository until a newer one, whatever
 * reads the cache holds since: a read sent later says what the server had later, though a read
 * sent before another's answer came may still reach the server after it, so this is the page's best
 * guess, as it is of Forgejo's facts (`goneIssues`). Of `named`, it takes only what it says
 * unambiguously (`unambiguousClaims`): two repositories under one name, or one repository under two
 * names, claim nothing, and the claims kept stand until another answer or read says which.
 */
export const withNameClaims = (
  owners: NameOwners,
  named: Iterable<RepoName>,
  at: number,
): NameOwners => {
  let byName: Map<string, NameClaim> | undefined
  let byRepo: Map<number, RepoClaim> | undefined
  for (const { repo, repoId } of unambiguousClaims(named)) {
    const name = repo?.toLowerCase() ?? null
    const claim = { name, repoId, at }
    if (name !== null && replaces((byName ?? owners.byName).get(name), claim)) {
      byName ??= new Map(owners.byName)
      byName.set(name, { name, repoId, at })
    }
    if (replaces((byRepo ?? owners.byRepo).get(repoId), claim)) {
      byRepo ??= new Map(owners.byRepo)
      byRepo.set(repoId, claim)
    }
  }
  return byName === undefined && byRepo === undefined
    ? owners
    : { byName: byName ?? owners.byName, byRepo: byRepo ?? owners.byRepo }
}

/**
 * Every listing of an issue that the cached reads have, resolved once: each issue as the newest
 * read that lists it has it, and when, by its identity and by its key (`newestListings`), and which
 * read it is; a tie keeps the read met first. A read sent later may still reach the server first,
 * so that order decides only Forgejo's facts of the issue, the name it is under among them, and
 * which reads leave it out (`goneIssues`). An issue shows under one key at most (`shown`), and only
 * while its repository has the name the key names (`OrgReads.owners`), never the name a read from
 * before a rename or transfer of its repository lists it under (`renamedIn`). Its plan is its
 * newest by its identity (`newestPlans`, of `known`), whatever order the reads reached the server
 * in, once each sprint end the boards' facts tell sent it on (`afterEndings`, of `endings`), which
 * every reader of a plan takes (`plans`). Plans are compared by the issue's identity, never by its
 * key, which names another issue once a repository takes the name of one renamed away.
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
  const { byIssue: asRead, byKey, shown } = newestListings(listings, reads.owners)
  const plans = afterEndings(known, endings, asRead)
  // Each issue's newest listing with its newest plan; a listing that shows is its issue's newest.
  const byIssue = new Map(asRead)
  for (const [id, seen] of asRead) {
    const plan = plans.get(id) ?? null
    if (plan !== seen.data.plan) byIssue.set(id, { ...seen, data: { ...seen.data, plan } })
  }
  for (const [key, seen] of shown) shown.set(key, byIssue.get(identityOf(seen.data)) ?? seen)
  return { byIssue, asRead, byKey, shown, plans }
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
 * may have taken, from one more for each (`Ending.changes`, `CountedPlan.listChangesUpTo`), and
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
    let now: (CardPlan & CountedPlan) | null = plan
    // Each step goes to another sprint, which ended later, so the steps end; at most one per end.
    for (let step = 0; now !== null && now.sprint !== null && step < endings.size; step += 1) {
      const ending = endings.get(now.sprint)
      if (ending === undefined || ending.to._tag === "Unknown") break
      const [only, ...more] = endingSends(ending, cards.get(id)?.data ?? OPEN_ISSUE)
      if (only === undefined || more.length > 0 || !only.needs.some((term) => term.length === 0)) {
        break
      }
      const stays = planStays(now).flatMap((stay) => endedIn(ending, stay, only.to))
      const counts = stays.map((stay) => stay.listChanges)
      const [fewest, most] = [Math.min(...counts), Math.max(...counts)]
      const { listChangesUpTo: _, ...known } = now
      now = {
        ...known,
        sprint: only.to,
        listChanges: fewest,
        ...(most > fewest ? { listChangesUpTo: most } : {}),
        revision: now.revision + 1,
      }
    }
    if (now === plan) continue
    moved ??= new Map(plans)
    moved.set(id, now)
  }
  return moved ?? plans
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
 * `listings` resolved: each issue's newest listing by its identity, whatever key it has
 * (`byIssue`); each key's newest listing, whichever issue it lists (`byKey`); and, by key, each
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
) => {
  const byIssue = new Map<string, L>()
  const byKey = new Map<string, L>()
  const newer = (map: Map<string, L>, id: string, listing: L) => {
    const known = map.get(id)
    if (known === undefined || listing.readAt > known.readAt) map.set(id, listing)
  }
  for (const listing of listings) {
    newer(byIssue, identityOf(listing.data), listing)
    newer(byKey, listing.data.key, listing)
  }
  const shown = new Map<string, L>()
  for (const listing of byIssue.values()) {
    const { repo, repoId, key } = listing.data
    if (hasName(owners, repo, repoId)) shown.set(key, listing)
  }
  return { byIssue, byKey, shown }
}

/** The listings of `reads` resolved (`resolveListings`). */
type Listings = ReturnType<typeof resolveListings>

/**
 * An issue as the newest read that lists it has it, when that read landed, and which read it is.
 */
type NewestCard = SeenCard & { readonly landedAt: number; readonly from: ReadRef }

/**
 * The key each issue shows under (`Listings.shown`), by its identity, for a card a read lists:
 * another key than the card's once a newer read lists the issue under its repository's new name;
 * undefined once it is under none, as when a newer read read the name the newest read that lists
 * it has as another repository's (`newestListings`).
 */
const renamedIn = (shown: ReadonlyMap<string, SeenCard>) => {
  const keys = new Map([...shown.values()].map(({ data }) => [identityOf(data), data.key]))
  return (card: BoardCard) => keys.get(identityOf(card))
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
 * answer, which names the issue as it is now, updates it by the issue's identity, its name
 * included (`named`). A read is newer by the issue's identity too: one that lists it under the name
 * its repository took since, or under the name a read newer still lists another repository's issue
 * under (`Listings.byKey`), gives the copy as it has it, which an answer to a write the drop rests
 * on changes only when its plan is later than that read's (`Listings.asRead`), whatever plan the
 * session learnt since, which the copy takes only then (`planOf`), and never its name
 * (`sightedAs`), and one that lists only another repository's issue under the name does not. A
 * neighbour named by a name its repository no longer has is lost, copy or not (`renamedFrom`). A
 * drop beside a new issue on its way finds the saved issue so too, under the key the server
 * answered.
 */
const keptNeighbours = (
  { pending, answers, endings }: OrgQueue,
  { byKey, asRead }: Listings,
  planOf: (issue: IssueIdentity) => CardPlan | null,
) => {
  const keptBy = new Map<OrgWrite, Map<string, KeptCard>>()
  for (const by of pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    const kept = new Map<string, KeptCard>()
    for (const seen of by.beside) {
      const { key } = seen.data
      const sighting = asRead.get(identityOf(seen.data))
      const known = kept.get(key) ?? sighting
      const listed = byKey.get(key)
      if (known === undefined || known.readAt < seen.readAt) kept.set(key, { ...seen, by })
      else if (
        sighting !== undefined &&
        !kept.has(key) &&
        (sighting.data.key !== key ||
          (listed !== undefined && !sameIssue(listed.data, sighting.data)))
      ) {
        // A newer read lists the issue under the name its repository took since, or a read newer
        // still lists another repository's issue under its name; the drop finds the issue as the
        // newer read has it, which is gone once a read sent after it came leaves it out.
        kept.set(key, { ...sighting, by, sighted: true })
      }
    }
    const answered = (known: KeptCard, answer: SavedAnswer): BoardCard =>
      "card" in answer
        ? known.sighted === true
          ? sightedAs(answer.card, known.data)
          : answer.card
        : { ...named(known, answer.key), plan: answer.plan }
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
      const sighting = "card" in answer ? asRead.get(identityOf(answer.card)) : undefined
      if (
        copies.length === 0 &&
        "card" in answer &&
        !kept.has(key) &&
        (listed === undefined ||
          !sameIssue(listed.data, answer.card) ||
          (sighting !== undefined && sighting.data.key !== key))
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
          kept.set(at, { ...known, data: { ...named(known, moved.key), plan: moved.plan } })
        }
      }
    }
    // A read since the drop gives its copy as that read has it, plan and all, for the answers to
    // decide by; only then does it take the newest plan any read or answer has.
    for (const [at, known] of kept) {
      const plan = planOf(known.data)
      if (known.sighted === true && laterPlan(plan, known.data.plan)) {
        kept.set(at, { ...known, data: { ...known.data, plan } })
      }
    }
    if (kept.size > 0) keptBy.set(by, kept)
  }
  return keptBy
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

/**
 * `kept`'s facts under `key`, the name an answer names its issue by, as once its repository was
 * renamed (`renamedFrom`); a read since the drop names it as that read has it (`sightedAs`).
 */
const named = ({ data, sighted }: KeptCard, key: string): BoardCard =>
  sighted === true ? data : { ...data, key }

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
 * it: a read of the board the write was made on, or of its plan, sent after the issue's read came,
 * under the settings version the page showed then (`seenOn`), no longer names the repository, which those
 * settings named. A save that took the repository off the board changes the version, and the server
 * still reads the issue then. This decides only whether the drop shows while it waits: the server
 * may still take a drop beside an issue of a repository a board whose settings were never saved no
 * longer names, as an archived one, and no write names a list by whether its drop showed.
 */
const accessLost = (reads: OrgReads, { data, readAt, landedAt = readAt, by }: KeptCard) => {
  const seen = by.seenOn
  const repo = data.repo.toLowerCase()
  const names = (repos: ReadonlyArray<string>) => repos.some((each) => each.toLowerCase() === repo)
  if (seen === undefined || !names(seen.repos)) return false
  return [reads.boards.get(by.board), reads.plans.get(by.board)].some(
    (read) =>
      read !== undefined &&
      read.readAt > landedAt &&
      read.data.board.version === seen.version &&
      !names(read.data.board.repos),
  )
}

/** Whether `a` and `b` are reads of one view. */
const sameRead = (a: ReadRef, b: ReadRef) => a.kind === b.kind && a.board === b.board

const sameLabels = (a: BoardCard["labels"], b: BoardCard["labels"]) =>
  a.length === b.length &&
  a.every((label, index) => label.name === b[index]?.name && label.color === b[index]?.color)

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
const goneIssues = <L extends SeenCard & { readonly landedAt?: number; readonly from?: ReadRef }>(
  reads: OrgReads,
  listings: Iterable<L>,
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
      // The listing's own read, one sent after this one's answer came, or a copy a write kept.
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
 * Whether a drop names its neighbour `issue`, under `key`, by a name its repository no longer has,
 * whatever gives the neighbour now: the read the drop saw it in, a newer read, or the drop's copy
 * (`keptNeighbours`). The newest read or saved answer that named the repository or the name, of any
 * write and whatever issues it listed, said otherwise (`hasName`, `OrgReads.owners`), or the drop's
 * copy, which takes the server's answers by the issue's identity, has it under another name, as
 * after an answer that claims no name (`withNameClaims`) or a transfer to another organization.
 * The server takes a neighbour only while its repository has the name the drop names it by
 * (`readShownIssue`).
 */
const renamedFrom = (owners: NameOwners, key: string, issue: BoardCard) =>
  issue.key.toLowerCase() !== key.toLowerCase() || !hasName(owners, issue.repo, issue.repoId)

/**
 * Whether the repository of `write`'s issue, or of a new issue, still has the name its request
 * names it by, the one the member saw, whenever its turn comes (`sentMove`, `sentPlacement`,
 * `sentEstimate`, `sentEpic`, `sentCreate`), by the newest claims (`hasName`, `OrgReads.owners`), as
 * a drop's neighbour's must (`renamedFrom`). The server follows no rename: once the repository was
 * renamed or transferred it refuses the write (409 `off_board`), and once another took the name,
 * `issue_replaced`, or for a new issue `repo_replaced`, saving nothing.
 */
const namesItsRepo = (owners: NameOwners, write: OrgWrite) => {
  const { repo, repoId } = write._tag === "Place" ? write.shown : write
  return hasName(owners, repo, repoId)
}

/**
 * Whether a read sent after the answer of the read that `kept` came from came leaves out its issue
 * although it would show it as the copy has it, or lists another repository's issue under its name,
 * as once its repository was renamed and another took the name: someone moved or closed it since,
 * and no read has shown where it went (`goneIssues`). One on its way with that read may have reached
 * the server first. A read lists the issue by its identity, under whatever name the drop kept it.
 */
const keptGone = (reads: OrgReads, { data, readAt, landedAt = readAt }: KeptCard) => {
  const omits = <A>(
    read: Read<A>,
    cards: ReadonlyArray<BoardCard>,
    shows: (data: A, card: BoardCard) => boolean,
  ) =>
    read.readAt > landedAt &&
    !cards.some((card) => sameIssue(card, data)) &&
    (shows(read.data, data) || cards.some((card) => card.key === data.key))
  return (
    [...reads.boards.values()].some((read) => omits(read, read.data.cards, showsCard)) ||
    [...reads.plans.values()].some((read) => omits(read, read.data.items, listsCard))
  )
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
  const { shown, byIssue } = resolveListings(reads)
  return [
    ...goneIssues(reads, new Set([...shown.values(), ...byIssue.values()])).overlaps,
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
 * identity, whatever name it is under or whether a drop may name it (`everyPlan`). A drop's own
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
 * it (`renamedFrom`, `keptGone`, `accessLost`); and a plan a read lists or the server answered this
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
   * their repository since the drop saw them, their repository no longer has the name the drop names
   * them by (`renamedFrom`), or a newer read left out the issue as the write kept it (`keptGone`).
   */
  readonly lost: ReadonlyMap<OrgWrite, ReadonlySet<string>>
  /** Each board's settings, as the saves so far leave them. */
  readonly settings: Map<string, Settings>
  readonly boards: Map<string, ShownBoard>
  readonly lists: Map<string, ShownPlan>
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
  /** The placements on their way so far that show, each saved in the list it shows its issue in. */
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
   * How the member's write `earlier` ends for `issue` as the projection has it so far: as it did
   * once it ended, and for one still on its way, saved as it shows, or unknown when it does not
   * show: a read may have it saved already, or the server refuses it.
   */
  readonly endsAs: (earlier: PlaceWrite | SprintEnd, issue: IssueIdentity) => Ended
  /** The lists each placement so far names (`placedFrom`). */
  readonly named: Map<PlaceWrite, ReadonlyArray<InList>>
}

/**
 * An issue `by` names as a neighbour in `target`: as `by` kept it (`keptNeighbours`), which is
 * newer than any read that lists it, or else as it shows, as the writes so far leave it; none once
 * `by` lost it (`lost`), whatever older read lists it. None when it is of another repository than
 * the one the drop showed it with, which took the key since: the server refuses a drop beside that
 * issue (`readShownIssue`). Its plan is the issue's one plan so far (`Projecting.plans`), whatever
 * plan the drop's copy saw it with, since the server checks a neighbour's list and order, and ranks
 * beside it, by the plan it has when the drop comes.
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
  const seen =
    !isAnswered(card) || target._tag !== "Between"
      ? undefined
      : key === target.afterKey
        ? target.afterRepoId
        : key === target.beforeKey
          ? target.beforeRepoId
          : undefined
  if (seen !== undefined && seen !== card.repoId) return undefined
  const plan = plans.get(rankRef(card))?.plan ?? null
  return plan === card.plan ? card : { ...card, plan }
}

/**
 * The neighbour `key` of `by` in `target` with its rank, as the projection has it so far;
 * undefined without one.
 */
const neighbourRanked = (
  projecting: Projecting,
  by: OrgWrite,
  target: MovePlace,
  key: string | null,
) => {
  if (key === null) return null
  const plan = neighbourOf(projecting, by, target, key)?.plan
  return plan == null ? undefined : { key, rank: plan.rank }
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
 * Puts `card` on every board and plan as the server's answer to `write`, a move or new issue, will
 * (`withCard`, `withBoardCard`): in its column, at its rank, which `write` gave it when `ranks`,
 * and an earlier write or a read otherwise (`placedAt`). Each drop's copy of the issue takes its
 * column and state; its plan is the issue's one plan (`neighbourOf`).
 */
const placeCard = (projecting: Projecting, card: ShownCard, write: OrgWrite, ranks: boolean) => {
  const { plans, cards, kept, boards, lists } = projecting
  plans.set(rankRef(card), { key: card.key, plan: card.plan })
  cards.set(card.key, card)
  for (const each of kept.values()) {
    for (const [at, copy] of each) {
      if (!sameIssue(copy, card)) continue
      each.set(at, { ...copy, column: card.column, state: card.state, closedAt: card.closedAt })
    }
  }
  placedAt(projecting, card, write, ranks, { column: write, keeps: !ranks })
  for (const [id, board] of boards) boards.set(id, withCard(board, card))
  for (const [id, plan] of lists) lists.set(id, withBoardCard(plan, card))
}

/**
 * Whether `board` shows `column`. The server refuses a move or new issue to a column that the board
 * it names hides (409 column_hidden), so one that its board's settings no longer take shows nowhere
 * until the server answers, as one in a repository the board no longer reads does.
 */
const showsColumn = (board: ShownBoard, column: string) =>
  board.columns.some((each) => each.key === column)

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
 * The server checks only that the board reads the card's repository and shows the column it goes
 * to, that the card is in the column the request names, and that each neighbour is in the column
 * it goes to, so a move from a column the board hides since it was made goes too, and so does one
 * beside an issue of a repository the board no longer reads, which the move keeps when no read
 * lists it (`neighbourOf`). A move goes from the column its request names
 * (`sentFrom`): the one the member's last earlier move of the card puts it in, else the one the
 * member saw it in, or an Undo's or Retry's notice names. One whose card is in another column so
 * far shows nowhere: the server refuses it, as when someone moved or closed the card since and a
 * newer read shows it. `made` is the move as the member made it, which put the card there.
 */
const projectMove = (projecting: Projecting, write: MoveWrite, made: OrgWrite): boolean => {
  const { plans, boards, cards } = projecting
  const madeOn = boards.get(write.board)
  const card = cards.get(write.cardMove.key)
  if (madeOn === undefined || card === undefined || !readsRepo(madeOn, card.repo)) return false
  // An issue of another repository that took the name since: the server refuses the move.
  if (isAnswered(card) && card.repoId !== write.repoId) return false
  if (!showsColumn(madeOn, write.cardMove.toColumn)) return false
  if (sentFrom(write) !== card.column) return false
  const { target } = write.cardMove
  const place = moveNeighbours(madeOn.cards, write.cardMove, (key) =>
    neighbourOf(projecting, made, target, key),
  )
  const rank = place === undefined ? undefined : projectedRank(projecting, card, place)
  if (place === undefined || rank === undefined) return false
  const fields = { ...card, plan: plans.get(rankRef(card))?.plan ?? null }
  const moved = movedCard(fields, write.cardMove.toColumn, rank, closesAt(projecting, write.madeAt))
  placeCard(projecting, moved, made, givesRank(projecting, card, place))
  return true
}

/**
 * A new issue, first in its column on the board it was made on as that board shows it so far,
 * ranked among every plan, in the sprint it was made in while the board shows that sprint active
 * so far or its plan lists it planned, as when the member's start of it was refused, since the
 * server puts it in a sprint that is not closed, and placed on every board and plan under the key
 * it shows with until the server answers.
 */
const projectCreate = (projecting: Projecting, write: CreateWrite): boolean => {
  const madeOn = projecting.boards.get(write.board)
  const { column, repo, title } = write
  const name = repo.toLowerCase()
  if (
    madeOn === undefined ||
    !madeOn.board.repos.some((each) => each.toLowerCase() === name) ||
    !showsColumn(madeOn, column)
  ) {
    return false
  }
  // The server puts it in the sprint the board showed while that sprint is not closed, and in the
  // backlog once it was closed or deleted. The board showed it active when the member made it, so
  // once the board no longer does, a read shows it ended, unless the member's start of it was
  // refused, which leaves it planned in its plan.
  const open =
    madeOn.sprint?.id === write.sprint ||
    projecting.lists.get(write.board)?.sprints.find((each) => each.id === write.sprint)?.state ===
      "planned"
  const sprint = write.sprint !== null && open ? write.sprint : null
  const before = rankedIn(projecting, plannedEnd(madeOn.cards, column, "top"))
  const rank =
    before === undefined
      ? undefined
      : projectedRank(projecting, { key: write.key }, { after: null, before, at: null })
  if (rank === undefined) return false
  const card: NewIssueCard = {
    key: write.key,
    repo,
    repoId: null,
    number: 0,
    title,
    url: "",
    state: "open",
    labels: [],
    assignees: [],
    milestone: null,
    author: { login: "", avatarUrl: "" },
    comments: 0,
    createdAt: write.madeAt,
    updatedAt: write.madeAt,
    closedAt: null,
    column,
    plan: {
      rank,
      sprint,
      points: null,
      epic: null,
      listChanges: sprint === null ? 0 : 1,
      revision: 1,
    },
    readOnlyReason: null,
  }
  placeCard(projecting, card, write, true)
  return true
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
 * far, which a Retry may still name. An issue its plan so far has in a sprint the boards' facts
 * show ended is in one of the lists that ending sends it to (`Projecting.ended`, `endingSends`), a
 * list change later, so one that names none of those, as one that names that sprint alone, shows
 * nowhere either.
 */
const projectPlacement = (projecting: Projecting, write: PlaceWrite, made: PlaceWrite): boolean => {
  const { cards, lists } = projecting
  const madeOn = lists.get(write.board)
  const place =
    madeOn === undefined
      ? undefined
      : resolvePlace(madeOn, write.placement, (key) =>
          neighbourOf(projecting, made, write.placement.target, key),
        )
  // The issue the member placed, which the key may no longer name, as once another repository took
  // the name of its own: the server refuses that placement (`issue_replaced`).
  const item = madeOn?.items.find(
    (each) => each.key === write.placement.key && sameIssue(each, write.shown),
  )
  if (place === undefined || item === undefined || item.state === "closed") return false
  const stays = planStays(item.plan).flatMap((planned) => {
    const ended = planned.sprint === null ? undefined : projecting.ended.get(planned.sprint)
    return ended === undefined
      ? [planned]
      : endingSends(ended, item).flatMap(({ to }) => endedIn(ended, planned, to))
  })
  const named = namedLists(placedFrom(made, projecting.endsAs, projecting.named))
  const from = stays.find((stay) => named.some((list) => sameList(list, stay)))
  if (from === undefined) return false
  const after = neighbourRanked(projecting, made, write.placement.target, place.afterKey)
  const before = neighbourRanked(projecting, made, write.placement.target, place.beforeKey)
  if (after === undefined || before === undefined) return false
  const beside = { after, before, at: null }
  const rank = projectedRank(projecting, item, beside)
  if (rank === undefined) return false
  const to = listMoved(from, write.placement.toSprint)
  const plan = {
    rank,
    ...to,
    points: item.plan?.points ?? null,
    epic: item.plan?.epic ?? null,
    revision: (item.plan?.revision ?? 0) + 1,
  }
  projecting.showing.set(made, { _tag: "saved", list: to })
  const ranks = givesRank(projecting, item, beside)
  placePlan(projecting, cards.get(item.key) ?? item, plan, made, ranks, !ranks)
  return true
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
 * it with (`neighbourOf`). Clearing the field of an issue without a plan changes nothing.
 */
const projectField = (projecting: Projecting, write: FieldWrite): boolean => {
  const { plans } = projecting
  const ref = rankRef(write)
  // Another repository's issue under its key keeps its plan.
  const card = writtenShown(projecting, write)
  const plan = plans.get(ref)?.plan ?? null
  const value = fieldValue(write)
  if (plan === null && value === null) return false
  // The issue keeps its rank, or without a plan gets its first, after every plan the client knows.
  const rank = projectedRank(projecting, write, NOWHERE)
  if (rank === undefined) return false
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
  } else {
    // It shows nowhere still; later writes, and drops beside it, rank around its plan.
    plans.set(ref, { key: write.key, plan: fields })
  }
  return card !== undefined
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
 * board and the plan then show by the active sprint it leaves the plan with (`showActiveOf`). A
 * change that names another version than the sprint's so far, of a sprint whose record is behind
 * the server's (`Projecting.behind`), or of a sprint that is not there, changes nothing, as the
 * server refuses it.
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
  if (known === undefined || projecting.behind.has(known.id)) return
  const others = plan.sprints.filter((sprint) => sprint !== known)
  if (write._tag === "SprintUpdate") {
    const changed = { ...known, ...write.fields, version: known.version + 1 }
    lists.set(write.board, withSprints(plan, [...others, changed]))
    return
  }
  if (write._tag === "SprintStart") {
    if (known.state !== "planned" || others.some((sprint) => sprint.state === "active")) return
    const started = { ...known, state: "active" as const, version: known.version + 1 }
    lists.set(write.board, withSprints(plan, [...others, started]))
    return
  }
  if (write._tag === "SprintClose") {
    if (known.state !== "active") return
    const into = others.find((sprint) => sprint.id === write.rollover && sprint.state === "planned")
    if (write.rollover !== null && into === undefined) return
  }
  const rollover = write._tag === "SprintClose" ? write.rollover : null
  const { [known.id]: closedUnlisted, ...kept } = plan.unlisted
  // The sprint's issues the plan leaves out may roll over too, so the rollover's count is unknown.
  const unlisted = Object.fromEntries(
    Object.entries(kept).filter(
      ([id]) => rollover === null || closedUnlisted === 0 || Number(id) !== rollover,
    ),
  )
  lists.set(write.board, { ...withSprints(plan, others), unlisted })
  const moves = new Map<string, InList>()
  projecting.ending.set(write, moves)
  /**
   * Where the write moves an issue of the sprint as its answer will have it (`endingSends`), with
   * its board reading the repositories the plan's settings name so far (`readsRepo`), under the
   * board's names: to the backlog wherever it may, as the server finishes a closed issue of one of
   * them, and else to its rollover, as an open issue, one the pages show nowhere among them.
   */
  const ending = endingOf(write, (repo) => (readsRepo(plan, repo) ? ALWAYS : NEVER))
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
    if (itemPlan?.sprint !== known.id) continue
    const card = shownAs.get(ref)
    const read = projecting.identities.get(key)
    const issue =
      keptAs.get(ref) ?? card ?? (read !== undefined && rankRef(read) === ref ? read : undefined)
    const moved = { ...itemPlan, ...listMoved(itemPlan, movedTo(issue)) }
    // A new issue on its way has no identity the server's answer could name it by.
    if (!ref.startsWith("new ")) moves.set(ref, planList(moved))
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
 * version (`versionPassed`); and a close into a rollover only while that rollover may have been
 * planned when it came (`rolloverMayBePlanned`). A placement applies only into an open sprint, so
 * not once the page knows its sprint ended (`BoardFacts.endedAt`) and a read since the end listed
 * the issue: one sent since, by when the latest read that listed it this session was sent
 * (`OrgReads.listed`), whether or not the cache still holds it, or one that itself shows the end
 * (`BoardFacts.listedEnded`). That read has the issue where every request of the placement left
 * it, and no later request moves it. Which lists and counts it takes the issue from is each place's
 * (`unsettledFrom`). A move applies whenever the card is in the column it names, which it may be
 * again. A move or placement on a board the page now knows is gone, sent before it knew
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
  const board = facts.get(write.board)
  return !(
    board?.ended.has(write.sprint) === true ||
    versionPassed(facts, write) ||
    (write._tag === "SprintClose" && !rolloverMayBePlanned(board, write, true))
  )
}

/**
 * Whether the page knows now that the server has passed the version `write`, a write of an existing
 * sprint, names, by the facts of its board (`facts`): their record of the sprint
 * (`BoardFacts.records`) is at a later version, or at that version or a later one and behind the
 * server's (`BoardFacts.behind`). The server refuses every write that names that version, so the
 * page never sends one (`SprintVersionPassed` in `sprintWrites`), and one on its way changes
 * nothing at its turn: no list, no window, and no sprint a Retry would go into or out of
 * (`project`, `refusal`, `sprintNow`); and none whose answer was lost may still apply
 * (`mayStillApply`). A new sprint names no version, so none has passed.
 */
export const versionPassed = (facts: ReadonlyMap<string, BoardFacts>, write: SprintWrite) => {
  if (write._tag === "SprintCreate") return false
  const board = facts.get(write.board)
  const record = board?.records.get(write.sprint)
  return (
    board !== undefined &&
    record !== undefined &&
    (record.version > write.version ||
      (board.behind.has(write.sprint) && record.version >= write.version))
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
 * leaves planned, as it starts or ends. One on its way comes after every source the facts have, so
 * not once they have it ended or active. One whose answer was lost (`lost`) may have come before
 * that, while it was planned, but not once a source named its own sprint open after the rollover
 * ended (`BoardFacts.openPast`): the close had not ended that sprint by then, and no close into the
 * rollover is taken after it ended.
 */
const rolloverMayBePlanned = (facts: BoardFacts | undefined, close: SprintClose, lost: boolean) => {
  const { rollover } = close
  if (rollover === null || facts === undefined) return true
  const record = facts.records.get(rollover)
  if (!facts.ended.has(rollover) && (record === undefined || record.state === "planned")) {
    return true
  }
  return lost && facts.openPast.get(close.sprint)?.includes(rollover) !== true
}

/**
 * `records`, a board's (`boardWindows`), each that a write of the member's left kept only where the
 * server's check of the board's other sprints passes when it comes, one rule for each write, lost
 * or on its way: a close's rollover is planned (`rolloverMayBePlanned`, by `isLost`), and a start
 * finds no other sprint of the board active (`sprint-start.sql`). The first drops every record the
 * close left where it fails. The second keeps each record a start made active once for each way the
 * other sprints' records leave them all not active, with what that takes, and not at all where none
 * does. A sprint's records part every way the writes of it may end, so it is not active exactly
 * where one of its records that is not active holds. Each is so once all the writes have come, and
 * a write made before one of them finds it as at its own turn (`atTurn`), so as once its deletion
 * or close ended another sprint first, should it come first.
 */
const boardChecks = (
  facts: BoardFacts,
  records: ReadonlyArray<SprintRecord>,
  isLost: (write: VersionedWrite) => boolean,
): ReadonlyArray<SprintRecord> => {
  const closedBy = ({ sprint, by }: SprintRecord) => {
    for (const { change, saved } of by) {
      const close = change as Outcome
      if (saved && "_tag" in close && close._tag === "SprintClose" && close.sprint === sprint.id) {
        return close
      }
    }
    return undefined
  }
  const rolled = records.filter((record) => {
    const close = closedBy(record)
    return close === undefined || rolloverMayBePlanned(facts, close, isLost(close))
  })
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
 * reaches the version it names, which the page may not have seen, itself alone. Every reader of a
 * write of a sprint takes it from here: the windows, and where its issues go (`afterChange`,
 * `unsettledFrom`).
 */
const boardWindows = (
  facts: ReadonlyMap<string, BoardFacts>,
  onTheirWay: ReadonlyArray<SprintWrite>,
  lost: ReadonlyArray<UnsettledWrite>,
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
    const kept = boardChecks(board, records, (write) => lostHere.includes(write))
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

/** Where `place` is: its card's column, state, and close, and its list with its count. */
const whereOf = ({ card, list }: Place) =>
  JSON.stringify([card.column, card.state, card.closedAt, list.sprint, list.listChanges])

/**
 * A write that may move an issue, as the server checks it of the issue: a move, a placement with
 * the lists its request names (`sent`: `UnsettledPlacement.sent` of one whose answer was lost, or
 * `Projecting.named` of one on its way), and a deletion or close of a sprint.
 */
type IssueWrite = MoveWrite | UnsettledPlacement | SprintEnd

/**
 * Whether the server's check of the issue passes for `write` should the issue be as `place` has it
 * when the write comes, the one rule every reader that applies a write to a place keeps, lost or on
 * its way (`unsettledFrom`, `writtenPlaces`, `afterChange`): a move's card is in the column its
 * request names (`sentFrom`); a placement's issue is open and in one of the lists its request
 * names, at the count of list changes it names there (`sameList`); and a deletion's or close's
 * issue is in its sprint. Where it fails, the server leaves the issue there, which the write's own
 * lists hold should it be refused, so no later write takes the issue from a place the write left it
 * in only by applying where its check failed. What the write checks of the board's sprints is
 * `boardChecks`'.
 */
const takesIssue = (write: IssueWrite, { card, list }: Place) =>
  write._tag === "Move"
    ? card.column === sentFrom(write)
    : write._tag === "Place"
      ? card.state === "open" && write.sent.some((sent) => sameList(sent, list))
      : list.sprint === write.sprint

/**
 * The places the unsettled writes of the member's (`Elsewhere`) may send the issue to from `place`,
 * and only where the server's check of the write passes by the issue as that place has it
 * (`takesIssue`), since the server checks it whenever the request comes: a move only of a card in
 * the column its request names (`sentFrom`), which it puts in its column, closed in Done once it
 * lands (`closesAt`); a placement only of an open issue in one of the lists its request named, at
 * the count of list changes it named there (`UnsettledPlacement.sent`, `sameList`), which it puts
 * in its list; and a deletion or close of the place's sprint where it sends the issue as that place
 * has it, open or closed, with its board reading any repository, since the page keeps no settings
 * from when it came (`endingSends`). Each that moves the issue to another list counts one list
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
  const by = (
    write: UnsettledWrite,
    moved: ShownCard,
    to: InList,
    sent: Maybe = ALWAYS,
  ): Array<Place> => {
    const before = needs.flatMap((term) =>
      term.some(({ change, saved }) => change === write && saved)
        ? []
        : [term.filter(({ change }) => change !== write)],
    )
    const after = both(both(before, elsewhere.applies.get(write) ?? onceChange(write, true)), sent)
    return after.length === 0 ? [] : [{ card: moved, list: to, needs: after }]
  }
  const moves = (ref === undefined ? undefined : elsewhere.moves.get(ref)) ?? []
  const placements = (ref === undefined ? undefined : elsewhere.placements.get(ref)) ?? []
  const endings = (list.sprint === null ? undefined : elsewhere.endings.get(list.sprint)) ?? []
  const endedAs = list.sprint === null ? undefined : ended.get(list.sprint)
  return [
    ...moves.flatMap((move) =>
      takesIssue(move, place)
        ? by(move, inColumn(card, move.cardMove.toColumn, closesAt(projecting, move.madeAt)), list)
        : [],
    ),
    ...placements.flatMap((placement) =>
      takesIssue(placement, place)
        ? [{ card, list: listMoved(list, placement.placement.toSprint), needs }]
        : [],
    ),
    ...endings.flatMap((ending) =>
      takesIssue(ending, place)
        ? endingSends(endingOf(ending, MAY_READ_ANY), card).flatMap(({ to, needs: sent }) =>
            by(ending, card, listMoved(list, to), sent),
          )
        : [],
    ),
    ...(endedAs === undefined
      ? []
      : endingSends(endedAs, card).flatMap(({ to, needs: sent }) => {
          const after = both(needs, sent)
          return after.length === 0
            ? []
            : endedIn(endedAs, list, to).map((stay) => ({ card, list: stay, needs: after }))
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
      !takesIssue(ending, place)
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
 * issue only from a place the server's check of it passes in (`takesIssue`), as an unsettled one
 * does (`unsettledFrom`): a placement an open issue in one of the lists it names, at the count of
 * list changes it names there (`Projecting.named`), which it puts in its list, a list change later
 * when that is another one (`listMoved`), and a move a card in the column its request names
 * (`sentFrom`), which it puts in its column; and an estimate or epic choice moves it nowhere.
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
    const placement = { ...write, sent: namedLists(projecting.named.get(made) ?? []) }
    return withUnsettled(
      projecting,
      before.flatMap((place) =>
        takesIssue(placement, place)
          ? [{ ...place, list: listMoved(place.list, write.placement.toSprint) }]
          : [],
      ),
    )
  }
  return write._tag === "Move"
    ? withUnsettled(
        projecting,
        before.flatMap((place) => (takesIssue(write, place) ? [{ ...place, card: after }] : [])),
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
      const column = listOn(id, { column: card.column })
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
 * (`withSprintsSeen`), and of the sprints the reads show active each not taken, since the server
 * has one, and of the first, when the page first knew it did (`endedAt`), so a read sent since
 * reached the server after it ended; of each sprint, those that had ended when a source named it
 * open (`openPast`, `KnownSprint.openPast`), those a source named planned while it named this one
 * active (`plannedBeside`, `KnownSprint.plannedBeside`), the issues a read that itself shows it
 * ended listed (`listedEnded`, `KnownSprint.listedEnded`), and how it ended, once a source told
 * (`endedBy`, `KnownSprint.endedBy`), and those the server answered it has none of (`gone`,
 * `KnownSprint.gone`); when the page first knew the board gone (`goneAt`, `KnownBoard.gone`), null
 * while it does not; every sprint of
 * it the page knows of by any source (`known`); and the board's open sprints, its plan's as those
 * leave them (`openSprints`). A read that replaces one that showed a sprint active or listed it never takes
 * back that it ended.
 * Every reader of a board's sprints takes them from here, never from one read, as the server finds
 * things when a later write comes: its columns and the closed issues Done shows (`boardBy`), its
 * plan's lists, their counts, and the sprints that take a placement (`withOpenSprints`), the closed
 * issues its sprints list (`planBy`), the ends of each, the windows the member's writes rest on
 * (`boardWindows`), whether a write of theirs may still apply (`mayStillApply`) and whether the
 * rollover of a close may be planned when it comes (`rolloverMayBePlanned`), where an ended
 * sprint's issues may be (`knownEndings`), and whether a Retry's sprint is there (`sprintNow`).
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
  readonly openPast: ReadonlyMap<number, ReadonlyArray<number>>
  readonly plannedBeside: ReadonlyMap<number, ReadonlyArray<number>>
  readonly listedEnded: ReadonlyMap<number, ReadonlySet<string>>
  readonly endedBy: ReadonlyMap<number, SprintEndedBy>
  readonly gone: ReadonlySet<number>
  readonly goneAt: number | null
  readonly known: ReadonlySet<number>
}

/** What a board and its plan show by (`showByFacts`): the clock and active sprint of its facts. */
type ShownBy = Pick<BoardFacts, "clock" | "active">

/**
 * The facts of a board with the read `board`, its plan's read `plan`, and what the session knows of
 * it, `knownBoard` (`BoardFacts`).
 */
const boardFacts = (
  board: Read<Board> | undefined,
  plan: Read<CachedPlan> | undefined,
  knownBoard: KnownBoard = UNKNOWN_BOARD,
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
  const openPast = new Map<number, ReadonlyArray<number>>()
  const plannedBeside = new Map<number, ReadonlyArray<number>>()
  const listedEnded = new Map<number, ReadonlySet<string>>()
  const endedBy = new Map<number, SprintEndedBy>()
  const gone = new Set<number>()
  for (const [id, sprint] of known) {
    if (sprint.ended) ended.set(id, sprint.since)
    if (sprint.endedBy !== null) endedBy.set(id, sprint.endedBy)
    if (sprint.gone !== null) gone.add(id)
    if (sprint.endedAt !== null) endedAt.set(id, sprint.endedAt)
    if (sprint.openPast.length > 0) openPast.set(id, sprint.openPast)
    if (sprint.plannedBeside.length > 0) plannedBeside.set(id, sprint.plannedBeside)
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
    openPast,
    plannedBeside,
    listedEnded,
    endedBy,
    gone,
    goneAt: knownBoard.gone,
    known: new Set([...known.keys(), ...records.keys(), ...read.map((sprint) => sprint.id)]),
  }
}

/**
 * The facts of every board the session knows of, by id (`BoardFacts`): each the page holds a read
 * of, of its plan, or knows a sprint of by any source (`OrgReads.knownSprints`), as its History or
 * another board's plan.
 */
export const everyBoardFacts = (reads: Pick<OrgReads, "boards" | "plans" | "knownSprints">) =>
  new Map(
    [...new Set([...reads.boards.keys(), ...reads.plans.keys(), ...reads.knownSprints.keys()])].map(
      (id) =>
        [
          id,
          boardFacts(reads.boards.get(id), reads.plans.get(id), reads.knownSprints.get(id)),
        ] as const,
    ),
  )

/**
 * Where a sprint's issues went as it ended, as the page can tell (`endingSends`): to the backlog,
 * every one; into `rollover`, null for the backlog, each but a closed issue its board finished,
 * which went to the backlog, by whether its board may read the issue's repository at the close's
 * turn, as `reads` says; or to the backlog or any of `sprints`, as one whose kind or rollover the
 * page cannot tell.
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
 * How a sprint's issues left it as it ended, as the page can tell: where each went (`to`), and the
 * most list changes that took (`changes`), from one, each change of a sprint counting one
 * (`issue_plans.list_changes`): exactly one for a deletion or a close the page knows, which moved
 * each issue once; and when it cannot tell, as for a sprint the server answered it has none of,
 * one of a gone board, or one whose kind or rollover it cannot tell, one more for each sprint a
 * chain of rollovers may have taken them through (`mostTakenOn`), since a close may have rolled the
 * issue over into another, which may have ended since and sent it on in turn (`endedIn`). A
 * rollover the page never heard of is someone else's change it has not heard of, which the server
 * refuses a placement after as it refuses any (409 `plan_changed`).
 */
type Ending = { readonly to: EndingTo; readonly changes: number }

const BACKLOG: EndingTo = { _tag: "Backlog" }
const DELETION: Ending = { to: BACKLOG, changes: 1 }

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
    : { to: { _tag: "Close", rollover: write.rollover, reads }, changes: 1 }

/**
 * The lists `ending` may send an issue of its sprint to, the one rule every reader that moves an
 * issue out of an ended sprint keeps (`afterEndings`, `afterChange`, `unsettledFrom`,
 * `projectPlacement`, `projectSprint`, `project`'s `planOf`, `withOpenSprints`), each with what it
 * needs to (`Maybe`), by the issue's card as the ending finds it (`card`): one to the backlog sends
 * it there; a close sends it to its rollover, and a closed one also to the backlog where its
 * board may read the issue's repository at its turn (`reads`), since the server finishes, to the
 * backlog, only an issue of a repository the board reads that its own read answers closed, and
 * rolls every other over; and an ending the page cannot tell may have sent it to the backlog or any
 * of `sprints`, any of which a close may have rolled it over to. How many list changes each took
 * is `endedIn`'s.
 */
const endingSends = (
  { to: ending }: Ending,
  card: Pick<ShownCard, "state" | "repo">,
): ReadonlyArray<{ readonly to: number | null; readonly needs: Maybe }> => {
  if (ending._tag === "Backlog") return [{ to: null, needs: ALWAYS }]
  if (ending._tag === "Unknown")
    return [null, ...ending.sprints].map((to) => ({ to, needs: ALWAYS }))
  const rolled = { to: ending.rollover, needs: ALWAYS }
  if (ending.rollover === null || card.state !== "closed") return [rolled]
  const finished = ending.reads(card.repo)
  return finished.length === 0 ? [rolled] : [rolled, { to: null, needs: finished }]
}

/**
 * Each stay `ending` may have left an issue in that was in `from`, its sprint, once it sent the
 * issue to `to` (`endingSends`): there at each count of list changes the ending may have taken
 * (`Ending.changes`), the one rule every reader that moves an issue out of an ended sprint counts
 * by, as the server counts one for each change of a sprint.
 */
const endedIn = ({ changes }: Ending, from: InList, to: number | null): ReadonlyArray<InList> =>
  Array.from({ length: changes }, (_, more) => ({
    sprint: to,
    listChanges: from.listChanges + 1 + more,
  }))

/**
 * An open issue, to which every ending sends each sprint it sends any issue to (`endingSends`),
 * since a closed one only also goes to the backlog.
 */
const OPEN_ISSUE: Pick<ShownCard, "state" | "repo"> = { state: "open", repo: "" }

/**
 * Whether `by`, how a sprint of a board ended (`BoardFacts.endedBy`), sent every issue of it to the
 * backlog as a deletion does: a deletion, and History's leaving it out while the page does not know
 * the board gone (`boardGone`), as `knownEndings` reads it.
 */
const deletedBy = (by: SprintEndedBy | undefined, boardGone: boolean) =>
  by?._tag === "deleted" || (by?._tag === "notInHistory" && !boardGone)

/** The most links of a chain of rollovers `mostTakenOn` follows before it counts its bound. */
const MAX_CHAIN_STEPS = 1000

/**
 * The most sprints of a board, by its facts, that a chain of rollovers may have taken an issue
 * through as its sprint `id` ended (`knownEndings`): a close of `id` into one, a close of that one
 * into another, and so on, each one list change more. A close rolls over only into a planned sprint
 * of its own board, and an ended sprint never opens again, so each link was open when the link
 * before it ended, and ended after it: never one the page knows ended before that one or any link
 * before it did, as one that ended while that link was open (`BoardFacts.openPast`), or one a
 * source named active while it named that link planned (`BoardFacts.plannedBeside`), which ended
 * before it started, since a board has one active sprint and only an active sprint closes. A link
 * the page knows sent its issues to the backlog, as its deletion or its close into the backlog did
 * (`BoardFacts.endedBy`, `deletedBy`), ends the chain, and one it knows closed into a rollover goes
 * on only into that one. Either may still have held the issue: an answer names no issue of a
 * repository its write did not read, nor, a deletion's, one that came in after its read. The chain
 * counts its links, never each sprint that may have taken the issue on, since two that exclude each
 * other are never both in it. Past `MAX_CHAIN_STEPS` links followed, it counts every sprint that may
 * have taken the issue on from `id`, which no chain passes more of.
 */
const mostTakenOn = (
  { known, openPast, plannedBeside, endedBy, goneAt }: BoardFacts,
  id: number,
) => {
  const endedBefore = new Map<number, ReadonlyArray<number>>()
  for (const each of known) endedBefore.set(each, openPast.get(each) ?? [])
  for (const [active, planned] of plannedBeside) {
    for (const each of planned) endedBefore.set(each, [...(endedBefore.get(each) ?? []), active])
  }
  // The sprints a close of `link` may have rolled its issues over into, of those still open then.
  const onward = (link: number, open: ReadonlyArray<number>) => {
    const by = endedBy.get(link)
    if (by?._tag === "closed") return open.filter((each) => each === by.rollover)
    return deletedBy(by, goneAt !== null) ? [] : open
  }
  let most = 0
  let steps = 0
  // `past`: the links so far and every sprint that ended before one of them did.
  const follow = (link: number, links: number, past: ReadonlySet<number>) => {
    most = Math.max(most, links)
    const open = [...known].filter((each) => !past.has(each))
    // No chain on from here passes more sprints than are still open, so none beats the most found.
    if (links + open.length <= most) return
    for (const next of onward(link, open)) {
      steps += 1
      if (steps > MAX_CHAIN_STEPS) return
      follow(next, links + 1, new Set([...past, next, ...(endedBefore.get(next) ?? [])]))
    }
  }
  const first = new Set([id, ...(endedBefore.get(id) ?? [])])
  follow(id, 0, first)
  return steps > MAX_CHAIN_STEPS ? [...known].filter((each) => !first.has(each)).length : most
}

/**
 * How each sprint a board's facts show ended (`BoardFacts.ended`) sent its issues, as they tell
 * (`BoardFacts.endedBy`): a deletion, to the backlog, one list change on; one History left out
 * (`notInHistory`) so too while the page does not know the board gone, since every History the
 * server answers lists every closed sprint the board had as it read them; a saved close into its
 * rollover, one list change on, whose answer named every issue it finished, so it sent each other
 * to the rollover, wherever its repository; one the server answered it has none of
 * (`BoardFacts.gone`), and every other of a gone board (`BoardFacts.goneAt`), History's among them,
 * to the backlog, at a count of list changes the page cannot tell, since a close rolls over only
 * into a planned sprint of its board, and the server deletes a board only once it has no open
 * sprint, its closed ones with it, and a planned or active sprint only by its own deletion, which
 * returns its issues to the backlog; and any other ending whose kind or rollover the facts do not
 * tell to the backlog or any open sprint of the board, any of which may have been planned then and
 * taken them over; each of those two at one list change more for each sprint a chain of rollovers
 * may have taken them through (`mostTakenOn`). A History read the server answered by reading the
 * board apart from its sprints, as it did before it read them at one moment, may have read them
 * after the board's deletion took a closed one with it, so once the page knows the board gone,
 * History's leaving a sprint out tells nothing more than the board's deletion does, unless a source
 * sent since shows the board outlived that History (`goneEnded`). An issue whose plan has it in the
 * sprint, which no read since lists, is in one of those: every plan is in the one list an ending to
 * the backlog or a saved close sends it to (`afterEndings`), and the readers that move an issue
 * take each list of any other ending (`Projecting.ended`).
 */
const knownEndings = (facts: ReadonlyMap<string, BoardFacts>) => {
  const endings = new Map<number, Ending>()
  for (const board of facts.values()) {
    const { ended, endedBy, gone, goneAt, sprints } = board
    const boardGone = goneAt !== null
    const open = sprints.map((sprint) => sprint.id)
    for (const id of ended.keys()) {
      const by = endedBy.get(id)
      if (deletedBy(by, boardGone)) {
        endings.set(id, DELETION)
        continue
      }
      if (by?._tag === "closed") {
        endings.set(id, {
          to: { _tag: "Close", rollover: by.rollover, reads: READS_NONE },
          changes: 1,
        })
        continue
      }
      // One list change for the end, and one for each sprint a chain of rollovers took it through.
      const changes = 1 + mostTakenOn(board, id)
      endings.set(
        id,
        boardGone || gone.has(id)
          ? { to: BACKLOG, changes }
          : { to: { _tag: "Unknown", sprints: open }, changes },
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
 * tell which of those issues it names now, and a sprint the read counted any issue of leaves
 * `unlisted` until a read counts them again, while one it counted none of still has none. Each issue
 * the read lists that the view lists under no name counts in its sprint (`withLeftCounted`), as its
 * own plan has it (`planOf`), when the board no longer reads its repository, or when it is under
 * another key than the read's or none (`renamed`): a newer read lists it under its repository's new
 * name, or another repository's issue under the key. So does each issue an answer took off the
 * read (`CachedPlan.takenOff`), which the read's counts do not count, once, and none the view lists
 * again, as once its repository took its old name back. So does each issue the read lists closed
 * before the view's window, which starts later than the read's once a newer clock or read, or a
 * write on its way, ends the active sprint the read listed by (`planBy`).
 */
const withUnlistedOff = (
  view: ShownPlan,
  read: CachedPlan,
  planOf: (card: BoardCard) => CardPlan | null | undefined,
  renamed: (card: BoardCard) => string | undefined,
): ShownPlan => {
  const settled = view.board === read.board
  const enters =
    (!settled &&
      view.board.repos.some((repo) => readsRepo(view, repo) && !readsRepo(read, repo))) ||
    countedUnnamed(view, read)
  const counted = enters
    ? {
        ...view,
        unlisted: Object.fromEntries(
          Object.entries(view.unlisted).filter(([, count]) => count === 0),
        ),
      }
    : view
  const left = read.items.filter(
    (item) =>
      renamed(item) !== item.key ||
      (!settled && !readsRepo(view, item.repo)) ||
      !listedSince(item, view.closedSince),
  )
  return withLeftCounted(counted, [...left, ...(read.takenOff ?? [])], planOf)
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
 * answers; one whose request names its repository by a name it no longer has (`namesItsRepo`),
 * which the server refuses whatever else it names, gives it no rank either. Without writes, and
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
  // Each issue's newest plan as the reads and answers have it, and as the server has it once the
  // sprint ends the facts tell sent it on (`afterEndings`), which every other reader takes.
  const asRead = newestPlans(reads)
  const listings = resolveListings(reads, asRead, endedLists)
  const newestPlanned = listings.plans
  const newest = listings.shown
  const keptBy = keptNeighbours(
    queue,
    listings,
    (issue) => newestPlanned.get(identityOf(issue)) ?? null,
  )
  const keptRead = newestKept(keptBy)
  const { gone } = goneIssues(reads, listings.byIssue.values())
  const shown = new Map(
    [...newest].flatMap(([key, seen]) => (gone.has(seen) ? [] : [[key, seen.data] as const])),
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
  const mayApply = queue.unsettled.filter((write) => mayStillApply(facts, reads.listed, write))
  const sprintsChanging = changing.flatMap((change) =>
    change._tag === "Sprint" ? [change.write] : [],
  )
  const { windows, taken } = boardWindows(facts, sprintsChanging, mayApply)
  // Each write of a sprint on its way that the page knows it will not send, since the server passed
  // the version it names (`versionPassed`), has failed, unsent, by the turns of the writes after it,
  // so it changes nothing (`refusal`), as `projectSprint` and `boardWindows` show no write at such a
  // version, and a deletion or close of it moves no issue (`endedAs`); and so has each change on a
  // board the page knows is gone, which the server refuses.
  const endings = new Map<SprintEnd, Error | SprintEnded>(queue.endings)
  const changedNothing = new Set<ListsChange>(queue.changedNothing)
  for (const change of queue.changing) {
    const write = change._tag === "Settings" ? change.request : change.write
    const why = onGoneBoard.has(write)
      ? BOARD_GONE
      : change._tag === "Sprint" && versionPassed(facts, change.write)
        ? VERSION_PASSED
        : undefined
    if (why === undefined) continue
    changedNothing.add(write)
    if (change._tag === "Sprint" && endsSprint(change.write)) endings.set(change.write, why)
  }
  // A write refused at its turn has failed by the turns of the writes after it, so a write that
  // rests on it is refused too, and shows nowhere either.
  const failed = new Map<OrgWrite, Error>(queue.failed)
  for (const write of queue.pending) if (onGoneBoard.has(write)) failed.set(write, BOARD_GONE)
  const plans = everyPlan(newest, keptRead, keptBy, newestPlanned)
  const kept = new Map<OrgWrite, Map<string, BoardCard>>()
  // Each drop's neighbours whose repository the member can no longer read since the drop saw them,
  // or no longer has the name the drop names them by, or whose copy a newer read left out, whatever
  // read supplies them now.
  const lost = new Map<OrgWrite, Set<string>>()
  for (const by of queue.pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    const own = new Map<string, BoardCard>()
    // A new issue on its way that the drop was made beside, which no read showed it, counts as the
    // server saved it.
    const created = by.rests.flatMap((rest) => {
      const answer = rest._tag === "Create" ? queue.answers.get(rest) : undefined
      return answer !== undefined && "card" in answer ? [{ data: answer.card, readAt: 0 }] : []
    })
    const gone = new Set(
      [...by.beside, ...created].flatMap((seen) =>
        renamedFrom(reads.owners, seen.data.key, seen.data) || accessLost(reads, { ...seen, by })
          ? [seen.data.key]
          : [],
      ),
    )
    for (const [key, card] of keptBy.get(by) ?? []) {
      if (
        renamedFrom(reads.owners, key, card.data) ||
        keptGone(reads, card) ||
        accessLost(reads, card)
      ) {
        gone.add(key)
      } else own.set(key, card.data)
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
  const projecting: Projecting = {
    plans,
    cards: new Map(shown),
    kept,
    lost,
    settings,
    boards,
    lists,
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
    closesFrom: Math.max(
      ...[...facts.values()].flatMap(({ clock }) =>
        clock === undefined ? [] : [clock.doneSince, clock.sprintLimit],
      ),
    ),
    ended: endedLists,
    closingReads,
    behind: new Set([...facts.values()].flatMap(({ behind }) => [...behind])),
    showing,
    ending,
    identities,
    rankedBy: new Map<string, OrgWrite | null>(
      [...plans].flatMap(([ref, { plan }]) => (plan === null ? [] : [[ref, null] as const])),
    ),
    endsAs: (earlier, issue) => {
      if (!onTheirWay.has(earlier)) return ended(earlier, issue)
      if (earlier._tag === "Place") return showing.get(earlier) ?? { _tag: "unknown" }
      if (endings.has(earlier)) return ended(earlier, issue)
      const list = ending.get(earlier)?.get(identityOf(issue))
      return list === undefined ? { _tag: "unknown" } : { _tag: "saved", list }
    },
    named: new Map(),
  }
  let changed = 0
  /** Shows the changes of boards the member made before the first `count` writes, in turn. */
  const changeBefore = (count: number) => {
    for (const change of changing.slice(changed)) {
      if (change.after > count) return
      changed += 1
      if (change._tag === "Settings") projectSave(projecting, change.request)
      else {
        projectSprint(projecting, change.write)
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
    // One whose request names its repository by a name it no longer has shows nowhere and plans
    // nothing, as the server refuses it.
    const named = namesItsRepo(reads.owners, write)
    // A new issue is in no list before it.
    const before = write._tag === "Create" ? undefined : writtenShown(projecting, write)
    const from = before === undefined ? undefined : placesNow(projecting, before, changed)
    // A drop rests on the write as the member made it, not on the copy that names saved keys.
    const shows =
      named &&
      (write._tag === "Move"
        ? projectMove(projecting, write, made)
        : write._tag === "Create"
          ? projectCreate(projecting, write)
          : isFieldWrite(write)
            ? projectField(projecting, write)
            : made._tag === "Place" && projectPlacement(projecting, write, made))
    const after = writtenShown(projecting, write)
    // The places its issue may be in just before and just after it, each as the changes of boards
    // made after it leave them, whatever the issue's later writes do, which a drop that rests on
    // this one rests on too.
    if (shows && after !== undefined && (from !== undefined || write._tag === "Create")) {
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
    const given = named ? plannedBy(write) : undefined
    if (given !== undefined && !projecting.rankedBy.has(given)) {
      projecting.rankedBy.set(given, made)
    }
  }
  changeBefore(queue.pending.length)
  const renamed = renamedIn(newest)
  const ends = [...ending.keys()]
  // An issue under a key has its plan as the writes on their way leave it; one under none, its
  // newest, past each sprint end the facts tell (`afterEndings`), which only the deletions and
  // closes of sprints on their way change further, since they move every issue of their sprint
  // (`endingSends`), the board reading none of its names, since the issue is under none of them,
  // and the server finishes only the closed issues of the repositories it reads under them.
  const planOf = (card: BoardCard) => {
    if (renamed(card) !== undefined) return plans.get(rankRef(card))?.plan
    let plan = newestPlanned.get(identityOf(card))
    for (const end of ends) {
      if (plan == null || plan.sprint !== end.sprint) continue
      const [sent] = endingSends(endingOf(end, READS_NONE), card)
      plan = { ...plan, ...listMoved(plan, sent?.to ?? null) }
    }
    return plan
  }
  for (const [id, view] of projecting.lists) {
    const read = reads.plans.get(id)
    if (read !== undefined) {
      projecting.lists.set(id, withUnlistedOff(view, read.data, planOf, renamed))
    }
  }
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
