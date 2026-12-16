import { Schema } from "effect"

export const Label = Schema.Struct({ id: Schema.Number, name: Schema.String, color: Schema.String })

export const DashboardItem = Schema.Struct({
  kind: Schema.Literals(["issue", "pull"]),
  repo: Schema.String,
  /** The repository's Forgejo id, which a comment on the item names (`IssueRef`). */
  repoId: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  labels: Schema.Array(Label),
  author: Schema.String,
  updatedAt: Schema.String,
  comments: Schema.Number,
})
export type DashboardItem = typeof DashboardItem.Type

/**
 * The page of an issue or pull request that a Forgejo address opens, by its number: its own
 * (`/issues/12`, `/pulls/12`), or one under it (`/pulls/12/files`, `/pulls/12.diff`), which `own`
 * tells apart.
 */
export const IssuePage = Schema.Struct({ number: Schema.Number, own: Schema.Boolean })
export type IssuePage = typeof IssuePage.Type

export const NotificationItem = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  subjectType: Schema.String,
  repo: Schema.String,
  /** The repository's Forgejo id, which a comment on the notification's issue names. */
  repoId: Schema.Number,
  url: Schema.String,
  /**
   * The page of an issue or pull request `url` opens, past Forgejo's own address, which the
   * repository's address tells (`forgejoAddress`); null for another page, as a commit's.
   */
  issue: Schema.NullOr(IssuePage),
  updatedAt: Schema.String,
})
export type NotificationItem = typeof NotificationItem.Type

export const Section = <S extends Schema.Top>(item: S) =>
  Schema.Union([
    Schema.TaggedStruct("Loaded", { items: Schema.Array(item), total: Schema.Number }),
    Schema.TaggedStruct("Failed", { message: Schema.String }),
  ])

export type Section<A> =
  | { readonly _tag: "Loaded"; readonly items: ReadonlyArray<A>; readonly total: number }
  | { readonly _tag: "Failed"; readonly message: string }

export const User = Schema.Struct({
  /** Forgejo's user id, which a rename does not change. */
  id: Schema.Number,
  login: Schema.String,
  name: Schema.String,
  avatarUrl: Schema.String,
})
export type User = typeof User.Type

export const Dashboard = Schema.Struct({
  user: User,
  reviewRequests: Section(DashboardItem),
  assigned: Section(DashboardItem),
  mentioned: Section(DashboardItem),
  created: Section(DashboardItem),
  notifications: Section(NotificationItem),
})
export type Dashboard = typeof Dashboard.Type

export const Org = Schema.Struct({
  name: Schema.String,
  fullName: Schema.String,
  avatarUrl: Schema.String,
})
export type Org = typeof Org.Type

export const OrgRepo = Schema.Struct({
  name: Schema.String,
  fullName: Schema.String,
  /**
   * The repository's Forgejo id, which a rename keeps, by which a page tells it from another
   * repository that took its name since the listing was read (`forgejoUrl`).
   */
  repoId: Schema.Number,
  private: Schema.Boolean,
  archived: Schema.Boolean,
})
export type OrgRepo = typeof OrgRepo.Type

/** An organization's repository listing (`GET /api/orgs/{org}/repos`). */
export const OrgRepos = Schema.Array(OrgRepo)

export const BoardLabel = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  color: Schema.String,
})
export type BoardLabel = typeof BoardLabel.Type

/**
 * A Status column's label (`BoardColumn`): a `BoardLabel` with whether it is exclusive, so that
 * Forgejo drops the issue's other labels of its scope on adding it, as the worker read it.
 */
export const ColumnLabel = Schema.Struct({ ...BoardLabel.fields, exclusive: Schema.Boolean })
export type ColumnLabel = typeof ColumnLabel.Type

/**
 * A label of an issue as a card answers it (`BoardCard.labels`), with what the worker knew of it
 * as it read the issue: its Forgejo id, by which Forgejo adds and removes it, an organization's
 * and a repository's label of one name being two; its name; its color; whether it is exclusive,
 * so that Forgejo drops it on adding another label of its scope; whether it is the
 * organization's (`org`), else the issue's repository's, which Forgejo keeps for the label's id;
 * and whether the board layout the worker read the issue by counts it as a status column's label
 * (`column`, `boardLayout`'s `isColumnLabel`), which goes by its name alone.
 */
export const CardLabel = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  color: Schema.String,
  exclusive: Schema.Boolean,
  org: Schema.Boolean,
  column: Schema.Boolean,
})
export type CardLabel = typeof CardLabel.Type

/** The labels a card shows: those that name no status column (`CardLabel.column`). */
export const chipLabels = <L extends Pick<CardLabel, "column">>(labels: ReadonlyArray<L>) =>
  labels.filter((label) => !label.column)

/**
 * Todo holds open issues without a status label, a Status column the open issues with its
 * label, and Done the issues closed within the configured window.
 */
export const BoardColumn = Schema.Union([
  Schema.TaggedStruct("Todo", { key: Schema.Literal("todo"), title: Schema.Literal("Todo") }),
  Schema.TaggedStruct("Status", {
    /** The label's full name. */
    key: Schema.String,
    /** The label's name without the status scope. */
    title: Schema.String,
    label: ColumnLabel,
  }),
  Schema.TaggedStruct("Done", { key: Schema.Literal("done"), title: Schema.Literal("Done") }),
])
export type BoardColumn = typeof BoardColumn.Type

/**
 * The longest rank a request may carry, as Undo sends back the rank a card had. It limits requests
 * only: the plan table stores any rank the server makes, and a drop between two neighbours of
 * nearly this length makes one a few digits longer. Every drop into a gap that narrows makes a rank
 * a digit or two longer, so Tabulo's own ranks stay far below it.
 */
export const MAX_RANK = 4096

/** A rank in a request: base 62 digits, as the plan table's CHECK requires, up to `MAX_RANK`. */
const Rank = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z]+$/), Schema.isMaxLength(MAX_RANK))

/** An issue's place in the plan. */
export const CardPlan = Schema.Struct({
  /** Position in the organization's one plan order; sort with compareCardOrder. */
  rank: Schema.String,
  /** The planned or active sprint the issue is in, on any board; null in the backlog. */
  sprint: Schema.NullOr(Schema.Number),
  points: Schema.NullOr(Schema.Number),
  epic: Schema.NullOr(Schema.Struct({ id: Schema.Number, title: Schema.String })),
  /**
   * How many times the issue changed lists: every write that changes its sprint counts one, and
   * nothing else does. A list repeats when someone moves the issue away and back, and the count
   * does not, so of two answers about the issue's list, the one with the higher count is newer.
   */
  listChanges: Schema.Number,
  /**
   * How many times the plan was written, from 1: every write of it counts one, so of two answers
   * about the issue's plan, the one of the higher revision is newer, whichever read reached the
   * server first. An issue without a plan has none, as if at 0.
   */
  revision: Schema.Number,
})
export type CardPlan = typeof CardPlan.Type

export const BoardCard = Schema.Struct({
  /** `owner/repo#number`. */
  key: Schema.String,
  /** The repository name, without the organization. */
  repo: Schema.String,
  /**
   * The repository's Forgejo id, which a rename keeps. With `number` it is the issue's identity,
   * by which a plan is compared and merged (`sameIssue`): a key names another issue once a
   * repository takes the name of one renamed away. The server answers every card with one.
   */
  repoId: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  /**
   * Every label of the issue once, in the order Forgejo answers them: with `state`, the issue's
   * status (`IssueStatus` in `src/shared/move-writes.ts`), whose `statusColumn` is `column`. A card
   * shows those that name no status column (`chipLabels`).
   */
  labels: Schema.Array(CardLabel),
  assignees: Schema.Array(Schema.Struct({ login: Schema.String, avatarUrl: Schema.String })),
  milestone: Schema.NullOr(Schema.String),
  /** The issue's poster. */
  author: Schema.Struct({ login: Schema.String, avatarUrl: Schema.String }),
  comments: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  /** The key of the column the card is in. */
  column: Schema.String,
  /**
   * The issue's place in the organization's one order, or null for a New issue; a column sorts
   * its cards with compareCardOrder in card-order.ts.
   */
  plan: Schema.NullOr(CardPlan),
  /** Why nobody can move the card, whoever is viewing; null when it can be moved. */
  readOnlyReason: Schema.NullOr(Schema.Literal("archived")),
})
export type BoardCard = typeof BoardCard.Type

export const DEFAULT_BOARD_ID = "default"
export const DEFAULT_BOARD_NAME = "Board"
/** The default board and up to 49 more. */
export const MAX_BOARDS = 50
/** Repositories per board, and per insights or epics request. */
export const MAX_REPOS = 20
export const MAX_BOARD_NAME = 60
export const MAX_COLUMN_KEY = 200

const BoardName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(MAX_BOARD_NAME),
)
/** Column keys: `todo`, `done`, or a status label's full name. Keys without a column are kept. */
const ColumnKeys = Schema.Array(
  Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(MAX_COLUMN_KEY)),
).check(Schema.isUnique())
/** The server checks the names and refuses one named twice in any case. */
const BoardRepos = Schema.Array(Schema.String).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_REPOS),
)
/** The version the client loaded; another answers 409 and changes nothing. */
const BoardVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const BoardSummary = Schema.Struct({ id: Schema.String, name: Schema.String })
export type BoardSummary = typeof BoardSummary.Type

/** The organization's boards, the default board first and the others by name. */
export const BoardList = Schema.Struct({ boards: Schema.Array(BoardSummary) })
export type BoardList = typeof BoardList.Type

export const SavedBoard = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The board's repositories that the user can read, in the board's order. */
  repos: Schema.Array(Schema.String),
  /** How many of the board's repositories the user cannot read; they are never named. */
  unreadableRepos: Schema.Number,
  /** The stored column order as column keys, keys without a column included. */
  columns: Schema.Array(Schema.String),
  /** The keys of the hidden columns, as stored. */
  hidden: Schema.Array(Schema.String),
  /** 0 for the default board until a member first changes it; every change adds 1. */
  version: Schema.Number,
})
export type SavedBoard = typeof SavedBoard.Type

export const SavedBoardResult = Schema.Struct({ board: SavedBoard })
export type SavedBoardResult = typeof SavedBoardResult.Type

export const CreateBoardRequest = Schema.Struct({
  org: Schema.String,
  name: BoardName,
  repos: BoardRepos,
})
export type CreateBoardRequest = typeof CreateBoardRequest.Type

/** Replaces every field of the board except its id. */
export const UpdateBoardRequest = Schema.Struct({
  org: Schema.String,
  board: Schema.String,
  version: BoardVersion,
  name: BoardName,
  repos: BoardRepos,
  columns: ColumnKeys,
  hidden: ColumnKeys,
  /** Stores only `repos`, without the stored repositories the user cannot read. */
  dropUnreadable: Schema.Boolean,
})
export type UpdateBoardRequest = typeof UpdateBoardRequest.Type

export const DeleteBoardRequest = Schema.Struct({
  org: Schema.String,
  board: Schema.String,
  version: BoardVersion,
})
export type DeleteBoardRequest = typeof DeleteBoardRequest.Type

/** The id of a sprint or an epic. */
const PlanId = Schema.Int.check(Schema.isGreaterThan(0))

/** A sprint of a board, as every answer names it. */
export const Sprint = Schema.Struct({
  id: Schema.Number,
  /** The board's id. */
  board: Schema.String,
  name: Schema.String,
  /** `YYYY-MM-DD`. */
  startsOn: Schema.String,
  endsOn: Schema.String,
  state: Schema.Literals(["planned", "active", "closed"]),
  /** 1 for a new sprint; every change adds 1. */
  version: Schema.Number,
  /**
   * What a closed sprint finished, frozen when it closed: the issues it kept and the sum of their
   * points, an issue without an estimate counting 0. Null until it closes.
   */
  done: Schema.NullOr(Schema.Struct({ issues: Schema.Number, points: Schema.Number })),
})
export type Sprint = typeof Sprint.Type

/**
 * A repository whose issues a read listed: the name the read read it under, as its cards' `repo`
 * has it, and its Forgejo id. A page tells by them which repository had each name when it read it,
 * whatever issues the read shows of it.
 */
export const ReadRepo = Schema.Struct({ repo: Schema.String, repoId: Schema.Number })
export type ReadRepo = typeof ReadRepo.Type

export const Board = Schema.Struct({
  org: Schema.String,
  board: SavedBoard,
  /**
   * Whether the viewer may move and reorder cards: card order is Tabulo's data, so only
   * members of the organization arrange it. Forgejo still decides each issue write.
   */
  viewerCanArrange: Schema.Boolean,
  /** The columns the board shows, in its order. */
  columns: Schema.Array(BoardColumn),
  /** Every column in the board's order, hidden ones included. */
  allColumns: Schema.Array(BoardColumn),
  /** The cards of the shown columns. */
  cards: Schema.Array(BoardCard),
  failedRepos: Schema.Array(Schema.Struct({ repo: Schema.String, message: Schema.String })),
  /**
   * The repositories whose issues the read listed: each of `board.repos` it read under its name,
   * never one of `failedRepos`, whatever columns `cards` shows.
   */
  readRepos: Schema.Array(ReadRepo),
  /** When the Done window of the read starts, as an ISO time: Done lists issues closed since. */
  closedSince: Schema.String,
  /** The board's active sprint, read with the cards' plans; null when it has none. */
  sprint: Schema.NullOr(Sprint),
  /**
   * Since when Done also lists the closed issues of `sprint`, as an ISO time: its first day (UTC),
   * or the start of the read's closed listings when that is later. Null without a sprint.
   */
  sprintSince: Schema.NullOr(Schema.String),
  /**
   * How far back a read lists a sprint's closed issues at most, as an ISO time: 90 days before the
   * read. The read lists every closed issue of `sprint` that Done shows when `sprintSince` is no
   * later than the sprint's first day, or than this for a sprint that began earlier
   * (`coversSprint`).
   */
  sprintLimit: Schema.String,
})
export type Board = typeof Board.Type

/** A repository's Forgejo id in a request. */
const RepoId = Schema.Int.check(Schema.isGreaterThan(0))

/**
 * Between the planned cards shown directly above and below a drop, as the page makes it: card keys,
 * at least one, and the repository id each showed with once the page adds it (`seenBeside`). The
 * page's own drops name keys only; a request names every neighbour's id (`NamedBetween`).
 */
const Between = Schema.TaggedStruct("Between", {
  afterKey: Schema.NullOr(Schema.String),
  beforeKey: Schema.NullOr(Schema.String),
  afterRepoId: Schema.optionalKey(RepoId),
  beforeRepoId: Schema.optionalKey(RepoId),
})

const After = { afterKey: Schema.String, afterRepoId: RepoId }
const Before = { beforeKey: Schema.String, beforeRepoId: RepoId }

/**
 * Between the planned cards shown directly above and below a drop, as a request names them: card
 * keys, at least one, each with the repository id the page showed it with, so the server takes no
 * issue of another repository that took the key since for a neighbour. A neighbour without its id
 * is no request.
 */
const NamedBetween = Schema.Union([
  Schema.TaggedStruct("Between", { ...After, ...Before }),
  Schema.TaggedStruct("Between", { ...After, beforeKey: Schema.Null }),
  Schema.TaggedStruct("Between", { afterKey: Schema.Null, ...Before }),
])
export type NamedBetween = typeof NamedBetween.Type

/**
 * The top or the bottom of a list of planned cards, which the server finds when the write comes.
 */
const End = Schema.TaggedStruct("End", { end: Schema.Literals(["top", "bottom"]) })

const RankPlace = Schema.TaggedStruct("Rank", { rank: Rank })

/**
 * Where a move puts a card in its column on the board it names, as the page makes it: between two
 * planned cards, at an end of the column's planned cards as the server reads the board, or, for
 * Undo, where a rank the card had sorts among the other plans. Its request names the neighbours'
 * ids (`MoveCardRequest.place`).
 */
export const MovePlace = Schema.Union([Between, End, RankPlace])
export type MovePlace = typeof MovePlace.Type

export const MoveCardRequest = Schema.Struct({
  org: Schema.String,
  /** The board the move was made on, which must read the card's repository and show the column. */
  board: Schema.String,
  repo: Schema.String,
  /** The repository's Forgejo id the member acted on (`BoardCard.repoId`), as in `IssueRef`. */
  repoId: Schema.Int.check(Schema.isGreaterThan(0)),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The column the client showed the card in; a mismatch with Forgejo answers 409. */
  fromColumn: Schema.String,
  toColumn: Schema.String,
  place: Schema.Union([NamedBetween, End, RankPlace]),
})
export type MoveCardRequest = typeof MoveCardRequest.Type

export const MoveCardResult = Schema.Struct({
  card: BoardCard,
  /** False when Forgejo applied the move but Tabulo could not store the card's plan. */
  orderSaved: Schema.Boolean,
  /** Where the card was before the move, which Undo puts it back to. */
  was: Schema.Struct({ column: Schema.String, rank: Schema.NullOr(Schema.String) }),
})
export type MoveCardResult = typeof MoveCardResult.Type

/** A new issue created at the top of a column of the board it names. */
export const CreateCardRequest = Schema.Struct({
  org: Schema.String,
  /** The board, which must read the repository and show the column. */
  board: Schema.String,
  repo: Schema.String,
  /**
   * The Forgejo id of the repository the member chose (`OrgRepo.repoId`). The server creates
   * nothing once `repo` names another repository (409 `repo_replaced`).
   */
  repoId: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(255)),
  /** A Todo or Status column key; Done is refused. */
  column: Schema.String,
  /**
   * The sprint the new issue joins, which the board showed; its board must list `repo`. Absent or
   * null for the backlog.
   */
  sprint: Schema.optionalKey(Schema.NullOr(PlanId)),
})
export type CreateCardRequest = typeof CreateCardRequest.Type

export const CreateCardResult = Schema.Struct({
  /** The new card, whose plan ranks it first in its column on the board. */
  card: BoardCard,
  /** False when Forgejo created the issue but Tabulo could not store the card's plan. */
  orderSaved: Schema.Boolean,
  /**
   * False when the card has no plan in the list the request named: in the backlog because the
   * sprint closed, went, or filled up meanwhile, or without a plan (`orderSaved` false).
   */
  planSaved: Schema.Boolean,
  /**
   * The state of the sprint the card joined, as the write that saved its plan read it: planned or
   * active. Null when the plan is in no sprint or was not saved.
   */
  sprintState: Schema.NullOr(Schema.Literals(["planned", "active"])),
  /**
   * The board's active sprint, its id and name, as the write of the card's plan read it, or null
   * when the board had none or no write of the plan answered. A new issue in the backlog does not
   * show while the board shows only that sprint's issues.
   */
  activeSprint: Schema.NullOr(Schema.Struct({ id: PlanId, name: Schema.String })),
})
export type CreateCardResult = typeof CreateCardResult.Type

/** A comment on an issue, rendered by Forgejo. */
export const CardComment = Schema.Struct({
  id: Schema.Number,
  author: Schema.Struct({ login: Schema.String, avatarUrl: Schema.String }),
  createdAt: Schema.String,
  bodyHtml: Schema.String,
  /**
   * The `owner/name` Forgejo rendered `bodyHtml` under: the name the request read the issue by,
   * which the HTML's links into the issue's repository carry, such as a `#12` reference's.
   */
  repo: Schema.String,
  /** The Forgejo id of the repository that had the name `repo` then. */
  repoId: Schema.Number,
})
export type CardComment = typeof CardComment.Type

/** What a card's detail panel shows beyond the card itself. */
export const CardDetail = Schema.Struct({
  key: Schema.String,
  /** The description as Forgejo renders it; empty when the issue has none. */
  bodyHtml: Schema.String,
  /** The latest comments, oldest first; at most 20. */
  comments: Schema.Array(CardComment),
  /** How many comments the issue has, which can exceed `comments.length`. */
  commentCount: Schema.Number,
})
export type CardDetail = typeof CardDetail.Type

/** A pull request whose title or description references a card's issue. */
export const CardPullRequest = Schema.Struct({
  /** `owner/repo#number`, lowercased like a card key. */
  key: Schema.String,
  /** The pull request's repository as `owner/repo`. */
  repo: Schema.String,
  /** The Forgejo id of the pull request's repository, which another may take the name of. */
  repoId: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "draft", "merged", "closed"]),
  /**
   * "closes" when the reference uses a closing keyword such as `Closes #12`. Forgejo then closes
   * the issue when the pull request merges into the default branch.
   */
  reference: Schema.Literals(["closes", "mentions"]),
})
export type CardPullRequest = typeof CardPullRequest.Type

/** The pull requests a card's detail panel lists, open ones first. */
export const CardPullRequests = Schema.Struct({
  key: Schema.String,
  pullRequests: Schema.Array(CardPullRequest),
  /** False when the issue's timeline had more pages than Tabulo reads, so more may exist. */
  complete: Schema.Boolean,
})
export type CardPullRequests = typeof CardPullRequests.Type

/** A label a card can take (`IssueOptions`): whether it is the organization's or the repository's. */
export const OptionLabel = Schema.Struct({ ...BoardLabel.fields, org: Schema.Boolean })
export type OptionLabel = typeof OptionLabel.Type

/** What a card's labels, milestone, and assignees can be set to in one repository. */
export const IssueOptions = Schema.Struct({
  /** Organization and repository labels, without status column labels or archived labels. */
  labels: Schema.Array(OptionLabel),
  /** The repository's open milestones. */
  milestones: Schema.Array(Schema.Struct({ id: Schema.Number, title: Schema.String })),
  /** Users Forgejo lets be assigned to the repository's issues. */
  assignees: Schema.Array(Schema.Struct({ login: Schema.String, avatarUrl: Schema.String })),
})
export type IssueOptions = typeof IssueOptions.Type

/**
 * The issue a write names: by the repository's name, which the server reads it by, and by the
 * repository's Forgejo id the member acted on (`BoardCard.repoId`). The server writes nothing when
 * the name now names another repository's issue (409 `issue_replaced`), as once a repository took
 * the name of one renamed away.
 */
const IssueRef = {
  org: Schema.String,
  repo: Schema.String,
  repoId: Schema.Int.check(Schema.isGreaterThan(0)),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
}

/** Adds or removes one assignee, keeping the others. */
export const SetAssigneeRequest = Schema.Struct({
  ...IssueRef,
  login: Schema.String,
  assigned: Schema.Boolean,
})
export type SetAssigneeRequest = typeof SetAssigneeRequest.Type

/** Adds or removes one label that is not a status column label, keeping the others. */
export const SetLabelRequest = Schema.Struct({
  ...IssueRef,
  labelId: Schema.Int.check(Schema.isGreaterThan(0)),
  present: Schema.Boolean,
})
export type SetLabelRequest = typeof SetLabelRequest.Type

/** Sets the milestone, or clears it with null. */
export const SetMilestoneRequest = Schema.Struct({
  ...IssueRef,
  milestoneId: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
})
export type SetMilestoneRequest = typeof SetMilestoneRequest.Type

/** The card after a label, milestone, or assignee change, as the board shows it. */
export const CardUpdateResult = Schema.Struct({ card: BoardCard })
export type CardUpdateResult = typeof CardUpdateResult.Type

export const AddCommentRequest = Schema.Struct({
  ...IssueRef,
  body: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(65_535)),
})
export type AddCommentRequest = typeof AddCommentRequest.Type

export const AddCommentResult = Schema.Struct({ comment: CardComment })
export type AddCommentResult = typeof AddCommentResult.Type

/** Marks one of the user's notifications read in Forgejo; the answer is `{}`. */
export const MarkNotificationReadRequest = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type MarkNotificationReadRequest = typeof MarkNotificationReadRequest.Type

// Plans.

/** The most planned and active sprints a board has. */
export const MAX_OPEN_SPRINTS = 20
/** The most issues a sprint holds. */
export const MAX_SPRINT_ISSUES = 200
export const MAX_SPRINT_NAME = 60
/** How many of a board's latest closed sprints `GET /api/sprints` answers. */
export const MAX_SPRINT_HISTORY = 12

/** `YYYY-MM-DD`; the server also refuses a day that is not on the calendar, such as 02-30. */
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))
const SprintName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(MAX_SPRINT_NAME),
)
/**
 * The version of a sprint or an epic the client loaded; another answers 409 and changes nothing.
 */
const PlanVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/**
 * A board's sprints: its planned and active ones, the active one first and the others by first
 * day, and its `MAX_SPRINT_HISTORY` latest closed ones, latest first day first.
 */
export const BoardSprintList = Schema.Struct({
  sprints: Schema.Array(Sprint),
  closed: Schema.Array(Sprint),
})
export type BoardSprintList = typeof BoardSprintList.Type

/** What a sprint write answers: the sprint as stored, without reading Forgejo again. */
export const SprintResult = Schema.Struct({ sprint: Sprint })
export type SprintResult = typeof SprintResult.Type

/** Adds a planned sprint to a board. */
export const CreateSprintRequest = Schema.Struct({
  org: Schema.String,
  board: Schema.String,
  name: SprintName,
  startsOn: Day,
  endsOn: Day,
})
export type CreateSprintRequest = typeof CreateSprintRequest.Type

/** Renames or redates a planned or active sprint. */
export const UpdateSprintRequest = Schema.Struct({
  org: Schema.String,
  sprint: PlanId,
  version: PlanVersion,
  name: SprintName,
  startsOn: Day,
  endsOn: Day,
})
export type UpdateSprintRequest = typeof UpdateSprintRequest.Type

/** Starts or deletes a sprint. */
export const SprintVersionRequest = Schema.Struct({
  org: Schema.String,
  sprint: PlanId,
  version: PlanVersion,
})
export type SprintVersionRequest = typeof SprintVersionRequest.Type

/**
 * An issue a deletion or close of its sprint moved to another list, by card key and identity, with
 * its plan after it.
 */
export const MovedIssue = Schema.Struct({
  key: Schema.String,
  repoId: Schema.Number,
  number: Schema.Number,
  plan: CardPlan,
})
export type MovedIssue = typeof MovedIssue.Type

/**
 * What a deletion of a sprint answers: each issue it returned to the backlog, with its plan after
 * it, none of a repository whose issues the member cannot read. It names every issue it returned of
 * each repository it read, one that joined the sprint after the server read the sprint's issues
 * among them, so the sprint held no other issue of a repository it names one of. It may also have
 * returned an issue it does not name, of a repository it did not read: one the member could not read
 * then, or one with no issue in the sprint when the server read the sprint's issues.
 */
export const SprintDeleted = Schema.Struct({ returned: Schema.Array(MovedIssue) })
export type SprintDeleted = typeof SprintDeleted.Type

/** Closes an active sprint, rolling its unfinished issues over to `rollover`. */
export const CloseSprintRequest = Schema.Struct({
  ...SprintVersionRequest.fields,
  /** A planned sprint of the same board, or null for the backlog. */
  rollover: Schema.NullOr(PlanId),
})
export type CloseSprintRequest = typeof CloseSprintRequest.Type

/**
 * What a close of a sprint answers: the sprint, closed with its totals; how many issues it rolled
 * over, every one the server did not read as finished; how many it kept, which are its
 * `done.issues` and went back to the backlog; and each issue it moved, rolled over or kept, of a
 * repository of the board that the member read as the server closed it, with its plan after it. It
 * names no issue of another repository, which it moved all the same.
 */
export const CloseSprintResult = Schema.Struct({
  sprint: Sprint,
  rolledOver: Schema.Number,
  kept: Schema.Number,
  moved: Schema.Array(MovedIssue),
})
export type CloseSprintResult = typeof CloseSprintResult.Type

// Epics: records of an organization that hold its issues through their plans.

/** The most open epics an organization has. */
export const MAX_OPEN_EPICS = 100
/** The most issues an epic holds. */
export const MAX_EPIC_ISSUES = 200
/** The longest title an epic has, in characters (code points), as D1's `length()` counts them. */
export const MAX_EPIC_TITLE = 255

/**
 * A title D1 stores and answers unchanged: well-formed, since D1 replaces a lone surrogate, and
 * without NUL, at which SQLite's `length()` stops counting.
 */
export const EpicTitle = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.makeFilter((title: string) =>
    /[\0\p{Cs}]/u.test(title) ? "Expected a title without NUL or a lone surrogate" : undefined,
  ),
  Schema.makeFilter(
    (title: string) =>
      [...title].length <= MAX_EPIC_TITLE ||
      `Expected a title of at most ${MAX_EPIC_TITLE} characters`,
  ),
)

/**
 * Epic titles as people read them, case and accents aside: the order of the open epics, and
 * whether two titles are one, which the pages then tell apart by id.
 */
export const compareEpicTitles = new Intl.Collator("en", { sensitivity: "base" }).compare

/** An organization's open epics, by title, for pickers. */
export const OpenEpics = Schema.Struct({
  epics: Schema.Array(Schema.Struct({ id: Schema.Number, title: Schema.String })),
})
export type OpenEpics = typeof OpenEpics.Type

/** What an epic write answers: the epic as stored, without reading Forgejo. */
export const EpicResult = Schema.Struct({
  epic: Schema.Struct({
    id: Schema.Number,
    title: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    version: Schema.Number,
  }),
})
export type EpicResult = typeof EpicResult.Type

/** Adds an open epic to an organization. */
export const CreateEpicRequest = Schema.Struct({ org: Schema.String, title: EpicTitle })
export type CreateEpicRequest = typeof CreateEpicRequest.Type

/** Renames, closes, or reopens an epic at the version the member read. */
export const UpdateEpicRequest = Schema.Struct({
  org: Schema.String,
  epic: PlanId,
  version: PlanVersion,
  title: EpicTitle,
  state: Schema.Literals(["open", "closed"]),
})
export type UpdateEpicRequest = typeof UpdateEpicRequest.Type

/** Deletes an epic at the version the member read; its issues keep the rest of their plans. */
export const DeleteEpicRequest = Schema.Struct({
  org: Schema.String,
  epic: PlanId,
  version: PlanVersion,
})
export type DeleteEpicRequest = typeof DeleteEpicRequest.Type

/** An issue on the Plan page is a board card: its plan, or null for a New issue. */
export const PlanItem = BoardCard
export type PlanItem = BoardCard

export const Plan = Schema.Struct({
  org: Schema.String,
  board: SavedBoard,
  /** Whether the viewer may change plans: only members of the organization do. */
  viewerCanArrange: Schema.Boolean,
  /** Every column in the board's order, hidden ones included. */
  columns: Schema.Array(BoardColumn),
  /** The board's active sprint first, then its planned sprints by first day. */
  sprints: Schema.Array(Sprint),
  /**
   * The open issues of the board's repositories that the user can read, and the closed ones of
   * its planned and active sprints closed since `closedSince`.
   */
  items: Schema.Array(PlanItem),
  /**
   * The open sprints of other boards that `items` are in, as the read of their plans found them, so
   * a refresh of the plan renews their names, with the version each had then.
   */
  otherSprints: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      /** The board's id. */
      board: Schema.String,
      name: Schema.String,
      state: Schema.Literals(["planned", "active"]),
      version: Schema.Number,
    }),
  ),
  /**
   * By sprint id: issues of each open sprint that `items` leaves out, never named. The server
   * answers every sprint of `sprints`; the page leaves out one whose count it cannot know.
   */
  unlisted: Schema.Record(Schema.String, Schema.Number),
  failedRepos: Schema.Array(Schema.Struct({ repo: Schema.String, message: Schema.String })),
  /**
   * The repositories whose issues the read listed: each of `board.repos` it read under its name,
   * never one of `failedRepos`, whose issues it listed none of. `unlisted` counts every sprint issue
   * of any other repository, and of these repositories only those closed before `closedSince`, so a
   * page tells by their ids which issues the read counted, whatever name a repository has since.
   */
  readRepos: Schema.Array(ReadRepo),
  /**
   * When the read's window of closed sprint issues starts, as an ISO time: the earlier of the Done
   * window's start and the active sprint's first day, and at most 90 days back.
   */
  closedSince: Schema.String,
  /**
   * When the Done window starts by the read's clock, as an ISO time, as for a board
   * (`Board.closedSince`). With `sprintLimit` it is the clock the read's window was found by
   * (`WindowClock`), by which a page finds the window the board's plan has once its active sprint
   * changes (`planWindowStart`).
   */
  doneSince: Schema.String,
  /**
   * How far back the read's window reaches at most, as an ISO time: 90 days before the read, as for
   * a board (`Board.sprintLimit`), which no sprint's first day takes it past (`planWindowStart`).
   */
  sprintLimit: Schema.String,
})
export type Plan = typeof Plan.Type

/**
 * One stay of an issue in a list: an open sprint, or null for the backlog and New, and how many
 * times the issue had changed lists by then, 0 for an issue without a plan.
 */
export const InList = Schema.Struct({
  sprint: Schema.NullOr(PlanId),
  listChanges: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type InList = typeof InList.Type

/** The stay a plan has its issue in, or one without a plan in. */
export const planList = (plan: Pick<CardPlan, "sprint" | "listChanges"> | null): InList => ({
  sprint: plan?.sprint ?? null,
  listChanges: plan?.listChanges ?? 0,
})

/**
 * A plan as the client may know it: one the server answered, whose count of list changes is
 * known, or one the client moved on from that by an end of its sprint that took one list change or
 * more, through rollovers that ended since, as far as it can tell (`afterEndings` in
 * `projection.ts`): its count is then at least `listChanges` and at most `listChangesUpTo`, but
 * none of `listChangesSkipped`, which no chain of rollovers it may have gone through leaves.
 */
export type CountedPlan = Pick<CardPlan, "sprint" | "listChanges"> & {
  readonly listChangesUpTo?: number | undefined
  readonly listChangesSkipped?: ReadonlyArray<number> | undefined
}

/**
 * Every stay `plan` may have its issue in: its list at each count of list changes it may have
 * there, the one count of a plan the server answered.
 */
export const planStays = (plan: CountedPlan | null): ReadonlyArray<InList> => {
  const { sprint, listChanges } = planList(plan)
  const most = Math.max(plan?.listChangesUpTo ?? listChanges, listChanges)
  return Array.from({ length: most - listChanges + 1 }, (_, more) => listChanges + more)
    .filter((count) => plan?.listChangesSkipped?.includes(count) !== true)
    .map((count) => ({ sprint, listChanges: count }))
}

/**
 * Whether `plan` is a later plan of an issue than `than`, whatever order the reads that hold them
 * reached the server in: it has the higher revision, since every write of a plan counts one, or the
 * issue had no plan, since no statement deletes one. Plans of one revision are the same plan.
 */
export const laterPlan = (plan: CardPlan | null, than: CardPlan | null) =>
  plan !== null && (than === null || plan.revision > than.revision)

/**
 * An issue's identity: its repository's Forgejo id and its number. A new issue on its way, which
 * the client shows before the server answers, has no repository id yet (null), so it is no issue.
 */
export type IssueIdentity = { readonly repoId: number | null; readonly number: number }

/**
 * Whether `a` and `b` name the same issue, whatever name its repository had for each. A new issue
 * on its way is none.
 */
export const sameIssue = (a: IssueIdentity, b: IssueIdentity) =>
  a.repoId !== null && a.repoId === b.repoId && a.number === b.number

/**
 * An issue of an organization by its identity (`identityKey`), by which the client keeps what it
 * holds of an issue past one read: its notices, their Retry, and its estimate's news.
 */
export type IdentityKey = string & { readonly _brand: "IdentityKey" }

/**
 * The key of the issue `issue` of `org` by its identity, whatever the spelling of the
 * organization's name. Never the issue's card key, which names another issue once a repository
 * takes the name of one renamed away.
 */
export const identityKey = (
  org: string,
  { repoId, number }: { readonly repoId: number; readonly number: number },
) => `${org.toLowerCase()}:${repoId}#${number}` as IdentityKey

/** Whether `a` and `b` are the same stay of an issue in a list. */
export const sameList = (a: InList, b: InList) =>
  a.sprint === b.sprint && a.listChanges === b.listChanges

/**
 * Where a write that puts an issue in `toSprint` leaves one in `from`, as the server counts it: in
 * the same stay when that is its list, and otherwise one list change later.
 */
export const listMoved = (from: InList, toSprint: number | null): InList =>
  from.sprint === toSprint ? from : { sprint: toSprint, listChanges: from.listChanges + 1 }

/**
 * The most stays a placement names. Each write of the member's before it whose end the client
 * cannot tell, a placement of its issue or a deletion of a sprint, adds at most one stay for each
 * count of list changes among those named so far, and one count more. So k of them, with nothing
 * else changing the counts, name at most 1 + k(k+1)/2 stays, and 128 holds k = 15. A close of a
 * sprint with a rollover adds two for each count, the rollover's and the backlog's, so fewer of
 * them fill it. Past that the request names those with the most list changes.
 */
export const MAX_FROM_LISTS = 128

/**
 * Where a placement puts an issue in its target list, the backlog or a sprint, as the page makes
 * it. Its request names the neighbours' ids (`PlaceIssueRequest.place`).
 */
export const BacklogPlace = Schema.Union([Between, End])
export type BacklogPlace = typeof BacklogPlace.Type

export const PlaceIssueRequest = Schema.Struct({
  ...IssueRef,
  /** The board whose plan the placement was made on, which must read the issue's repository. */
  board: Schema.String,
  /**
   * Every stay the member's own writes can have left the issue in: the one the client's newest
   * answer about it has, and those its writes since whose end it cannot tell may have moved it to.
   * The server places the issue only while it is in one of them, so a placement is refused only
   * once someone else moved the issue.
   */
  from: Schema.Array(InList).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_FROM_LISTS)),
  /** The planned or active sprint to put it in, or null for the backlog. */
  toSprint: Schema.NullOr(PlanId),
  place: Schema.Union([NamedBetween, End]),
})
export type PlaceIssueRequest = typeof PlaceIssueRequest.Type

/** The most points an estimate can have. */
export const MAX_POINTS = 100

/** An estimate: a whole number of points from 0 to `MAX_POINTS`. */
export const Points = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_POINTS }))

/**
 * Sets an issue's estimate, or clears it with null. An estimate gives an issue without a plan one,
 * after every other plan of the organization.
 */
export const SetPointsRequest = Schema.Struct({
  ...IssueRef,
  points: Schema.NullOr(Points),
})
export type SetPointsRequest = typeof SetPointsRequest.Type

/**
 * Adds an issue to an epic of its organization, which takes it out of any other, or takes it out of
 * its epic with null. Adding gives an issue without a plan one, after every other plan of the
 * organization; taking it out changes only a plan it has.
 */
export const SetEpicRequest = Schema.Struct({
  ...IssueRef,
  epic: Schema.NullOr(PlanId),
})
export type SetEpicRequest = typeof SetEpicRequest.Type

/** The issue's plan after the write; null when clearing left an issue without a plan. */
export const PlanResult = Schema.Struct({
  key: Schema.String,
  /** The issue's repository's Forgejo id (`BoardCard.repoId`). */
  repoId: Schema.Number,
  number: Schema.Number,
  plan: Schema.NullOr(CardPlan),
})
export type PlanResult = typeof PlanResult.Type

// Insights and activity.

export const INSIGHT_DAYS = [1, 7, 30, 90, 180, 365] as const
export type InsightDays = (typeof INSIGHT_DAYS)[number]
export const DEFAULT_INSIGHT_DAYS: InsightDays = 7
export type InsightGrain = "hour" | "day" | "week"
/** The period each range is counted in. */
export const INSIGHT_GRAIN: Record<InsightDays, InsightGrain> = {
  1: "hour",
  7: "day",
  30: "week",
  90: "week",
  180: "week",
  365: "week",
}

/** A count in the window and the same count in the window before it. */
export const Tile = Schema.Struct({ value: Schema.Number, previous: Schema.Number })
export type Tile = typeof Tile.Type

/** A measure that is null when the window has nothing to measure, such as no merged pulls. */
export const OptionalTile = Schema.Struct({
  value: Schema.NullOr(Schema.Number),
  previous: Schema.NullOr(Schema.Number),
})
export type OptionalTile = typeof OptionalTile.Type

export const Bucket = Schema.Struct({ label: Schema.String, count: Schema.Number })
export type Bucket = typeof Bucket.Type

export const InsightPeriod = Schema.Struct({
  /**
   * When the period starts: an ISO instant for an hour, because a daylight saving change repeats
   * a wall-clock hour, and `YYYY-MM-DD` in the request's time zone for a day or a week (its
   * Monday).
   */
  start: Schema.String,
  issuesOpened: Schema.Number,
  issuesClosed: Schema.Number,
  pullsOpened: Schema.Number,
  pullsMerged: Schema.Number,
  /** Open issues at the end of the period, or now for the current period. */
  openIssues: Schema.Number,
})
export type InsightPeriod = typeof InsightPeriod.Type

export const Language = Schema.Struct({ name: Schema.String, bytes: Schema.Number })
export type Language = typeof Language.Type

export const CiPeriod = Schema.Struct({
  start: Schema.String,
  success: Schema.Number,
  failure: Schema.Number,
  /** Cancelled, skipped, and unfinished runs. */
  other: Schema.Number,
})
export type CiPeriod = typeof CiPeriod.Type

export const CiSummary = Schema.Struct({
  /** Workflow runs created in the window. */
  runs: Schema.Number,
  /** Passed runs among the runs that passed or failed. */
  successRate: Schema.NullOr(Schema.Number),
  medianDurationMinutes: Schema.NullOr(Schema.Number),
  series: Schema.Array(CiPeriod),
  slowestWorkflows: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      repo: Schema.String,
      /** The repository's Forgejo id, which tells apart two that answered under one name. */
      repoId: Schema.Number,
      medianDurationMinutes: Schema.Number,
      runs: Schema.Number,
    }),
  ),
})
export type CiSummary = typeof CiSummary.Type

export const AttentionKind = Schema.Literals([
  "failing_ci",
  "overdue_milestone",
  "stale_pull",
  "stale_issue",
])
export type AttentionKind = typeof AttentionKind.Type

export const AttentionItem = Schema.Struct({
  kind: AttentionKind,
  repo: Schema.String,
  /**
   * The repository's `owner/name` as the read that built `url` answered it, which names the
   * repository in that address: a transfer to another organization changes its owner.
   */
  fullName: Schema.String,
  /** The repository's Forgejo id, which a link to the issue's card keeps (`panelEntry`). */
  repoId: Schema.Number,
  /** The idle issue's or pull request's number; null for a milestone or a workflow. */
  number: Schema.NullOr(Schema.Number),
  title: Schema.String,
  url: Schema.String,
  detail: Schema.String,
  ageDays: Schema.Number,
})
export type AttentionItem = typeof AttentionItem.Type

export const HealthStatus = Schema.Literals(["strong", "watch", "risky"])
export type HealthStatus = typeof HealthStatus.Type

export const UnscoredRule = Schema.Literals(["ci", "merges"])
export type UnscoredRule = typeof UnscoredRule.Type

export const RepoInsight = Schema.Struct({
  name: Schema.String,
  /**
   * The repository's `owner/name` as the read that built `url` answered it, which names the
   * repository in that address: a transfer to another organization changes its owner.
   */
  fullName: Schema.String,
  /** The repository's Forgejo id, which tells apart two that answered under one name. */
  repoId: Schema.Number,
  url: Schema.String,
  archived: Schema.Boolean,
  openIssues: Schema.Number,
  openPulls: Schema.Number,
  issuesClosed: Schema.Number,
  pullsMerged: Schema.Number,
  lastActivity: Schema.String,
  languages: Schema.Array(Language),
  ci: Schema.NullOr(
    Schema.Struct({ runs: Schema.Number, successRate: Schema.NullOr(Schema.Number) }),
  ),
  /** Issues and pull requests opened, closed, or merged per period, aligned with `series`. */
  activity: Schema.Array(Schema.Number),
  /** Read from all of the repository's issues, pull requests, and runs, whoever is involved. */
  health: Schema.Struct({
    score: Schema.Number,
    status: HealthStatus,
    reasons: Schema.Array(Schema.String),
    /** The rules that had nothing to read in the window, so the score rests on the others. */
    unscored: Schema.Array(UnscoredRule),
  }),
})
export type RepoInsight = typeof RepoInsight.Type

export const MilestoneInsight = Schema.Struct({
  repo: Schema.String,
  /**
   * The repository's `owner/name` as the read that built `url` answered it, which names the
   * repository in that address: a transfer to another organization changes its owner.
   */
  fullName: Schema.String,
  /** The repository's Forgejo id, which tells apart two that answered under one name. */
  repoId: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  openIssues: Schema.Number,
  closedIssues: Schema.Number,
  dueOn: Schema.NullOr(Schema.String),
})
export type MilestoneInsight = typeof MilestoneInsight.Type

export const Person = Schema.Struct({ login: Schema.String, avatarUrl: Schema.String })
export type Person = typeof Person.Type

/** A listing of a repository that Tabulo stopped reading before its end. */
export const IncompleteListing = Schema.Struct({
  repo: Schema.String,
  listing: Schema.Literals(["open", "closed", "runs", "milestones"]),
})
export type IncompleteListing = typeof IncompleteListing.Type

export const Insights = Schema.Struct({
  org: Schema.String,
  repos: Schema.Array(Schema.String),
  days: Schema.Literals(INSIGHT_DAYS),
  tz: Schema.String,
  /**
   * The login the numbers are narrowed to, as requested, or null for everyone. Narrowed numbers
   * count the issues and pull requests that person opened or is assigned to; `ci` and the CI
   * pass rate tile are then null.
   */
  user: Schema.NullOr(Schema.String),
  /**
   * Everyone who opened or is assigned to an issue or pull request that Tabulo read, whatever
   * `user` is, by login.
   */
  people: Schema.Array(Person),
  generatedAt: Schema.String,
  /**
   * The first and last day of the window in `tz`, `YYYY-MM-DD`. It starts at the beginning of
   * an hour, a day, or a week (`INSIGHT_GRAIN`) and ends now, so the last period in `series` is
   * still in progress.
   */
  window: Schema.Struct({ start: Schema.String, end: Schema.String }),
  tiles: Schema.Struct({
    /** `previous` is the count at the start of the window. */
    openIssues: Tile,
    openPulls: Tile,
    issuesOpened: Tile,
    issuesClosed: Tile,
    pullsMerged: Tile,
    medianIssueCloseHours: OptionalTile,
    medianPullMergeHours: OptionalTile,
    ciSuccessRate: OptionalTile,
  }),
  series: Schema.Array(InsightPeriod),
  pullMergeTime: Schema.Struct({
    p50: Schema.NullOr(Schema.Number),
    p75: Schema.NullOr(Schema.Number),
    p90: Schema.NullOr(Schema.Number),
    buckets: Schema.Array(Bucket),
  }),
  /** Open issues by age. */
  issueAge: Schema.Array(Bucket),
  labels: Schema.Array(
    Schema.Struct({ name: Schema.String, color: Schema.String, count: Schema.Number }),
  ),
  contributors: Schema.Array(
    Schema.Struct({
      ...Person.fields,
      pullsMerged: Schema.Number,
      issuesClosed: Schema.Number,
    }),
  ),
  /** Events per weekday (Monday first) and hour in the request's time zone. */
  punchcard: Schema.Array(Schema.Array(Schema.Number)),
  languages: Schema.Array(Language),
  ci: Schema.NullOr(CiSummary),
  milestones: Schema.Array(MilestoneInsight),
  attention: Schema.Array(AttentionItem),
  repoStats: Schema.Array(RepoInsight),
  failedRepos: Schema.Array(Schema.Struct({ repo: Schema.String, message: Schema.String })),
  incomplete: Schema.Array(IncompleteListing),
})
export type Insights = typeof Insights.Type

export const ActivityDay = Schema.Struct({ date: Schema.String, count: Schema.Number })
export type ActivityDay = typeof ActivityDay.Type

export const Activity = Schema.Struct({
  /** Every day of the last year, oldest first, ending today in the request's time zone. */
  days: Schema.Array(ActivityDay),
  total: Schema.Number,
  currentStreak: Schema.Number,
  longestStreak: Schema.Number,
  busiestDay: Schema.NullOr(ActivityDay),
})
export type Activity = typeof Activity.Type

/** An issue of the Epics page as the user reads it now. */
const ReadIssueFields = {
  /** `owner/repo#number`, lowercased, by the repository's current name (`cardKey`). */
  key: Schema.String,
  /** `owner/repo`, as Forgejo spells it now. */
  repo: Schema.String,
  /**
   * The repository's Forgejo id, which a rename or a transfer keeps: with `number`, the issue's
   * identity (`identityKey`).
   */
  repoId: Schema.Number,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  /** The column of the default board's columns it is in; every closed issue is Done. */
  column: Schema.String,
  /** Every label except status labels. */
  labels: Schema.Array(BoardLabel),
  assignees: BoardCard.fields.assignees,
}

/**
 * An issue of an epic: read, with the parts of its plan the page shows, or unavailable, an issue
 * the user cannot read or one Tabulo did not read, which names nothing.
 */
export const EpicIssue = Schema.Union([
  Schema.TaggedStruct("Issue", {
    ...ReadIssueFields,
    points: Schema.NullOr(Schema.Number),
    /** Its place in the organization's one order; the answer lists an epic's issues by it. */
    rank: Schema.String,
  }),
  Schema.TaggedStruct("Unavailable", {}),
])
export type EpicIssue = typeof EpicIssue.Type

/**
 * The issue that describes an imported epic, read or unavailable as an epic's issues are. A read
 * one carries its own plan's estimate and epic, which may be one the answer does not list; null
 * without them.
 */
export const EpicLink = Schema.Union([
  Schema.TaggedStruct("Issue", {
    ...ReadIssueFields,
    points: Schema.NullOr(Schema.Number),
    epic: Schema.NullOr(Schema.Struct({ id: Schema.Number, title: Schema.String })),
  }),
  Schema.TaggedStruct("Unavailable", {}),
])
export type EpicLink = typeof EpicLink.Type

/** An epic of the organization with its issues in plan order and its progress. */
export const Epic = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  /** The version an update or deletion names. */
  version: Schema.Number,
  /** When a member last changed the epic itself. */
  updatedAt: Schema.String,
  /** The issue that describes it, which only an imported epic has; null without one. */
  issue: Schema.NullOr(EpicLink),
  progress: Schema.Struct({
    /** Every issue, unavailable ones included. */
    total: Schema.Number,
    /** The issues in Done. */
    done: Schema.Number,
    /** The read issues in each column, by column key; an unavailable issue is in none. */
    byColumn: Schema.Record(Schema.String, Schema.Number),
    /** The sums of the estimates, of every issue and of those done. */
    points: Schema.Struct({ total: Schema.Number, done: Schema.Number }),
  }),
  issues: Schema.Array(EpicIssue),
})
export type Epic = typeof Epic.Type

/** The organization's open epics and those closed within the Done window. */
export const Epics = Schema.Struct({
  org: Schema.String,
  /** When the Done window starts, as an ISO time: the answer lists the epics closed since. */
  closedSince: Schema.String,
  /** How many days the Done window holds, which the page names, however old the answer. */
  closedDays: Schema.Number,
  /** The default board's columns, hidden ones included. */
  columns: Schema.Array(BoardColumn),
  epics: Schema.Array(Epic),
  /** The repositories whose issue listing failed or was cut short, as the user reads them. */
  failedRepos: Schema.Array(Schema.Struct({ repo: Schema.String, message: Schema.String })),
  /**
   * Issues Tabulo did not read, past its limits or because their read failed, which show as
   * unavailable.
   */
  incomplete: Schema.Struct({ children: Schema.Number }),
})
export type Epics = typeof Epics.Type

/** Issues and pull requests matching a search, open ones first. */
export const SearchResults = Schema.Struct({ items: Schema.Array(DashboardItem) })
export type SearchResults = typeof SearchResults.Type

/** Where Forgejo lives, for links the client builds itself, such as a repository's page. */
export const Instance = Schema.Struct({ forgejoUrl: Schema.String })
export type Instance = typeof Instance.Type
