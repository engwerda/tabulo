import { Clock, Context, Effect, Exit, Option } from "effect"
import type {
  AddCommentRequest,
  AddCommentResult,
  Board,
  BoardCard,
  BoardColumn,
  BoardLabel,
  CardComment,
  CardDetail,
  CardPullRequest,
  CardPullRequests,
  CardUpdateResult,
  IssueOptions,
  MoveCardRequest,
  Org,
  OrgRepo,
  SetAssigneeRequest,
  SetLabelRequest,
  SetMilestoneRequest,
  Sprint,
} from "../shared/api.ts"
import { chipLabels, MAX_REPOS } from "../shared/api.ts"
import { compareCardOrder } from "../shared/card-order.ts"
import {
  boardListingStart,
  inBoardWindow,
  listedSince,
  planWindowStart,
  sprintListedSince,
} from "../shared/closed-window.ts"
import { issuePageBase } from "../shared/forgejo-address.ts"
import {
  type IssueStatus,
  type RemovableLabel,
  removalIdentifier,
  removedInstead,
  statusColumn,
} from "../shared/move-writes.ts"
import { type RepoIssues, readBoardRepos } from "./board-read.ts"
import {
  type BoardId,
  type BoardRecord,
  BoardStore,
  DEFAULT_BOARD,
  parseBoardId,
  toSavedBoard,
  unchangedDefault,
} from "./board-store.ts"
import type { BoardSettings } from "./config.ts"
import {
  BoardNotFound,
  BoardRequestInvalid,
  BoardWriteForbidden,
  FORGEJO_READ_ERRORS,
  type ForgejoError,
  ForgejoForbidden,
  IssueReplaced,
  PageBudgetExhausted,
  RepoReplaced,
} from "./errors.ts"
import {
  type AccessToken,
  ForgejoClient,
  type Listing,
  type PageBudget,
  type PullReference,
  type RepoRef,
  TIMELINE_PAGES,
} from "./forgejo/client.ts"
import {
  type ForgejoComment,
  type ForgejoLabel,
  type ForgejoReferringIssue,
  type ForgejoRepo,
  type ForgejoRepoIssue,
  labelHexColor,
} from "./forgejo/schemas.ts"
import {
  type PlanIssue,
  PlanStore,
  planKey,
  type SprintRecord,
  type SprintTotals,
  type StoredPlan,
  toRepoId,
} from "./plan-store.ts"

export class BoardConfig extends Context.Service<BoardConfig, BoardSettings>()(
  "tabulo/BoardConfig",
) {}

const DAY_MS = 24 * 60 * 60 * 1000
const TODO = { _tag: "Todo", key: "todo", title: "Todo" } as const satisfies BoardColumn
export const DONE = { _tag: "Done", key: "done", title: "Done" } as const satisfies BoardColumn

const byName = new Intl.Collator("en").compare

const toBoardLabel = ({ id, name, color }: ForgejoLabel): BoardLabel => ({
  id,
  name,
  color: labelHexColor(color),
})

export type ColumnPlan = {
  readonly columns: ReadonlyArray<string>
  readonly hidden: ReadonlyArray<string>
}

/**
 * The plan of card edits and issue options, which name no board: they need only which columns
 * exist and where an issue is.
 */
export const UNORDERED: ColumnPlan = { columns: [], hidden: [] }

/** The columns of a board and the one rule that puts an issue in a column. */
export type BoardLayout = {
  readonly columns: ReadonlyArray<BoardColumn>
  readonly hidden: ReadonlySet<string>
  readonly column: (key: string) => BoardColumn | undefined
  /**
   * Whether the label names a Status column. Repository-level labels count too: repositories
   * can define their own label with an organization status label's name.
   */
  readonly isColumnLabel: (label: ForgejoLabel) => boolean
  /**
   * The issue's status as the layout reads it: its state, and every label of it in Forgejo's
   * order, each as a card answers it (`CardLabel`), the organization's by the listing the layout
   * was made from.
   */
  readonly statusOf: (issue: ForgejoRepoIssue) => IssueStatus
  /** The column an issue belongs in, ignoring the Done window: every closed issue is Done. */
  readonly columnOf: (issue: ForgejoRepoIssue) => string
  /** The open column the issue's labels name, Todo when none does, whatever its state. */
  readonly labelColumnOf: (issue: ForgejoRepoIssue) => string
}

export const boardLayout = (
  statusScope: string,
  orgLabels: ReadonlyArray<ForgejoLabel>,
  plan: ColumnPlan,
): BoardLayout => {
  const statusLabels = new Map(
    orgLabels
      .filter(
        (label) =>
          label.exclusive && label.is_archived !== true && label.name.startsWith(statusScope),
      )
      .map((label) => [label.name, label] as const),
  )

  type Slot =
    | { readonly _tag: "Todo" }
    | { readonly _tag: "Done" }
    | { readonly _tag: "Status"; readonly label: ForgejoLabel }
  // A stored key the organization has no column for is skipped, so a label removed in Forgejo
  // does not break the board.
  const slots: Array<Slot> = plan.columns.flatMap((key): Array<Slot> => {
    if (key === TODO.key) return [{ _tag: "Todo" }]
    if (key === DONE.key) return [{ _tag: "Done" }]
    const label = statusLabels.get(key)
    return label === undefined ? [] : [{ _tag: "Status", label }]
  })
  if (!slots.some((slot) => slot._tag === "Todo")) slots.unshift({ _tag: "Todo" })
  if (!slots.some((slot) => slot._tag === "Done")) slots.push({ _tag: "Done" })
  const listed = new Set(slots.flatMap((slot) => (slot._tag === "Status" ? [slot.label] : [])))
  const unlisted = [...statusLabels.values()]
    .filter((label) => !listed.has(label))
    .sort((a, b) => byName(a.name, b.name))
    .map((label): Slot => ({ _tag: "Status", label }))
  slots.splice(
    slots.findIndex((slot) => slot._tag === "Done"),
    0,
    ...unlisted,
  )

  const columns = slots.map((slot): BoardColumn => {
    if (slot._tag === "Todo") return TODO
    if (slot._tag === "Done") return DONE
    return {
      _tag: "Status",
      key: slot.label.name,
      title: slot.label.name.slice(statusScope.length),
      label: { ...toBoardLabel(slot.label), exclusive: slot.label.exclusive },
    }
  })
  const byKey = new Map(columns.map((column) => [column.key, column] as const))
  const isColumnLabel = (label: ForgejoLabel) => statusLabels.has(label.name)
  const labelColumnOf = (issue: ForgejoRepoIssue) =>
    issue.labels.find(isColumnLabel)?.name ?? TODO.key
  const orgIds = new Set(orgLabels.map((label) => label.id))
  const statusOf = (issue: ForgejoRepoIssue): IssueStatus => ({
    state: issue.state,
    labels: issue.labels.map((label) => ({
      ...toBoardLabel(label),
      exclusive: label.exclusive,
      org: orgIds.has(label.id),
      column: isColumnLabel(label),
    })),
  })

  return {
    columns,
    hidden: new Set(plan.hidden.filter((key) => byKey.has(key))),
    column: (key) => byKey.get(key),
    isColumnLabel,
    statusOf,
    columnOf: (issue) => statusColumn(statusOf(issue)),
    labelColumnOf,
  }
}

// Forgejo matches owner and repository names without regard to case, so keys do too.
export const cardKey = (org: string, repo: string, number: number) =>
  `${org}/${repo}#${number}`.toLowerCase()

/** When the Done column's window starts, in epoch milliseconds: Done shows issues closed since. */
export const doneWindowStart = Effect.gen(function* () {
  const settings = yield* BoardConfig
  return (yield* Clock.currentTimeMillis) - settings.doneDays * DAY_MS
})

/** How many days back at most a read lists closed issues for a sprint's sake. */
const MAX_SPRINT_WINDOW_DAYS = 90

/** The earliest a read lists closed issues for a sprint's sake, in epoch milliseconds. */
const oldestForSprint = Effect.map(
  Clock.currentTimeMillis,
  (now) => now - MAX_SPRINT_WINDOW_DAYS * DAY_MS,
)

/** The starts of the windows of closed issues by the clock now (`WindowClock`). */
export const windowClock = Effect.gen(function* () {
  return { doneSince: yield* doneWindowStart, sprintLimit: yield* oldestForSprint }
})

/**
 * Since when a board's plan lists the closed issues of its planned and active sprints, in epoch
 * milliseconds, given the board's active sprint (`planWindowStart`).
 */
export const sprintWindowStart = (active: { readonly startsOn: string } | undefined) =>
  Effect.map(windowClock, (clock) => planWindowStart(clock, active))

/**
 * Since when a board lists closed issues, in epoch milliseconds, given its active sprint
 * (`boardListingStart`).
 */
export const boardWindowStart = (active: { readonly startsOn: string } | undefined) =>
  Effect.map(windowClock, (clock) => boardListingStart(clock, active))

/** Whether a board shows the issue: open, or closed since `windowStart` (`listedSince`). */
export const shownSince = (windowStart: number) => (issue: ForgejoRepoIssue) =>
  listedSince({ state: issue.state, closedAt: issue.closed_at }, windowStart)

/**
 * The issue as a plan names it: its repository's Forgejo id, which a rename keeps, and its number.
 */
export const planIssueOf = (issue: ForgejoRepoIssue): PlanIssue => ({
  repoId: toRepoId(issue.repository.id),
  number: issue.number,
})

/** A sprint as an answer names it, with what it finished once it closed (`done`). */
export const toSprint = (
  { id, board, name, startsOn, endsOn, state, version }: SprintRecord,
  done: SprintTotals | null = null,
): Sprint => ({ id, board, name, startsOn, endsOn, state, version, done })

/** The issue's labels as a card shows them: every one but the status labels (`chipLabels`). */
export const cardLabels = (layout: BoardLayout, issue: ForgejoRepoIssue): Array<BoardLabel> =>
  chipLabels(layout.statusOf(issue).labels).map(({ id, name, color }) => ({ id, name, color }))

/** The issue's assignees as a card shows them. */
export const cardAssignees = (issue: ForgejoRepoIssue) =>
  (issue.assignees ?? []).map(({ login, avatar_url }) => ({ login, avatarUrl: avatar_url }))

/** A card's fields from Forgejo, without its plan. */
export const toBoardCard = (
  layout: BoardLayout,
  org: string,
  repo: ForgejoRepo,
  issue: ForgejoRepoIssue,
): Omit<BoardCard, "plan"> => {
  const status = layout.statusOf(issue)
  return {
    key: cardKey(org, repo.name, issue.number),
    repo: repo.name,
    repoId: issue.repository.id,
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    state: issue.state,
    labels: status.labels,
    assignees: cardAssignees(issue),
    milestone: issue.milestone?.title ?? null,
    author: { login: issue.user.login, avatarUrl: issue.user.avatar_url },
    comments: issue.comments,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at,
    column: statusColumn(status),
    readOnlyReason: repo.archived ? "archived" : null,
  }
}

/**
 * A card's fields from the issue Forgejo answered a write with, without its plan: named by the
 * repository's full name in that answer, which Forgejo writes by its name and follows to the
 * repository's new name or owner after a rename or transfer since `repo` was read. A board reads
 * a repository by its organization and name, so no board of the organization shows a card named
 * under another owner.
 */
export const toAnsweredCard = (layout: BoardLayout, repo: ForgejoRepo, issue: ForgejoRepoIssue) => {
  const { full_name } = issue.repository
  const slash = full_name.indexOf("/")
  const named = { ...repo, name: full_name.slice(slash + 1) }
  return toBoardCard(layout, full_name.slice(0, slash), named, issue)
}

/** The issue's plan among `plans`, a `plansOf` answer, as a card shows it. */
const cardPlanIn = (plans: ReadonlyMap<string, StoredPlan>, issue: ForgejoRepoIssue) =>
  plans.get(planKey(planIssueOf(issue))) ?? null

/**
 * Each issue with its card, which carries its stored plan or null, and the open sprints the plans
 * name, read with one `plansNaming`.
 */
export const plannedCards = (
  layout: BoardLayout,
  org: string,
  issues: ReadonlyArray<{ readonly repo: ForgejoRepo; readonly issue: ForgejoRepoIssue }>,
) =>
  PlanStore.use((store) =>
    store.plansNaming(
      org,
      issues.map(({ issue }) => planIssueOf(issue)),
    ),
  ).pipe(
    Effect.map(({ plans, sprints }) => ({
      cards: issues.map(({ repo, issue }) => ({
        issue,
        card: {
          ...toBoardCard(layout, org, repo, issue),
          plan: cardPlanIn(plans, issue),
        } satisfies BoardCard,
      })),
      sprints,
    })),
  )

const NAME = /^[A-Za-z0-9_.-]{1,100}$/
const isName = (value: string) => NAME.test(value) && value !== "." && value !== ".."
const CARD_KEY = /^([^/]+)\/([^#]+)#([1-9][0-9]{0,9})$/
const MAX_CARD_KEY_LENGTH = 200

/** The repository and number a card key names, or undefined when it names none. */
const cardIssue = (key: string) => {
  const [, owner, name, number] = CARD_KEY.exec(key) ?? []
  return owner !== undefined && name !== undefined && isName(owner) && isName(name)
    ? { repo: { owner, name }, number: Number(number) }
    : undefined
}

/** A card key of `org` from a request, lowercased. */
const parseCardKey = (org: string, what: string, value: string) => {
  const key = value.toLowerCase()
  return key.length <= MAX_CARD_KEY_LENGTH &&
    cardIssue(key) !== undefined &&
    key.startsWith(`${org}/`)
    ? Effect.succeed(key)
    : Effect.fail(new BoardRequestInvalid({ message: `${what} is not a card of ${org}` }))
}

/**
 * A planned issue a drop names as its neighbour: its card key, lowercased, and the Forgejo id of
 * the repository the page showed it with, which `readShownIssue` checks the key still names.
 */
export type Neighbour = { readonly key: string; readonly repoId: number }

/** The neighbours a place names directly above and below the drop; an end or a rank names none. */
export type Neighbours = { readonly after: Neighbour | null; readonly before: Neighbour | null }

const NO_NEIGHBOURS: Neighbours = { after: null, before: null }

/** An issue by its repository's id and its number, whatever name a key gives the repository. */
const identityKey = (repoId: number, number: number | undefined) => `${repoId}#${number}`

/**
 * The neighbours a request's place names, their keys parsed: a place between cards names at least
 * one other card, which the request's schema requires, and two different ones, each with its
 * repository id. Two keys under different names of one repository, as once it was renamed and
 * Forgejo redirects the old name (`readShownIssue`), name one issue, so they are compared by the
 * repository id each comes with and the number too.
 */
export const parseNeighbours = (
  org: string,
  moved: { readonly key: string; readonly repoId: number; readonly number: number },
  place: MoveCardRequest["place"],
) =>
  Effect.gen(function* () {
    if (place._tag !== "Between") return NO_NEIGHBOURS
    const after =
      place.afterKey === null
        ? null
        : { key: yield* parseCardKey(org, "afterKey", place.afterKey), repoId: place.afterRepoId }
    const before =
      place.beforeKey === null
        ? null
        : {
            key: yield* parseCardKey(org, "beforeKey", place.beforeKey),
            repoId: place.beforeRepoId,
          }
    const named = [after, before].flatMap((each) => (each === null ? [] : [each]))
    const keys = named.map(({ key }) => key)
    const issues = named.map(({ key, repoId }) => identityKey(repoId, cardIssue(key)?.number))
    const all = [moved.key, ...keys]
    const identities = [identityKey(moved.repoId, moved.number), ...issues]
    if (new Set(all).size < all.length || new Set(identities).size < identities.length) {
      return yield* new BoardRequestInvalid({
        message: "afterKey and beforeKey must name two other cards",
      })
    }
    return { after, before } satisfies Neighbours
  })

/** An issue that a drop names as its neighbour, as the user reads it now. */
export type ShownIssue = {
  readonly key: string
  readonly issue: ForgejoRepoIssue
  readonly named: PlanIssue
}

/**
 * Whether Forgejo's `fullName` of a repository is the name `ref` reads it by, in any case. A
 * repository renamed or transferred answers its new name at its old path, which Forgejo
 * redirects, so a board that reads it by its old name no longer shows it.
 */
export const answersAs = (fullName: string, ref: RepoRef) =>
  fullName.toLowerCase() === `${ref.owner}/${ref.name}`.toLowerCase()

/**
 * The issue a neighbour's key names, as the user reads it now, or undefined when the user cannot
 * read it, it is a pull request, it is of another repository than the one the drop showed it with
 * (`repoId`), which took the name since, or its repository is another organization's now: none of
 * those is a card or plan item the user was shown. A repository renamed within the organization
 * since answers the issue the drop showed at its old path, which Forgejo redirects, so the key
 * still names it.
 */
export const readShownIssue = (token: AccessToken, { key, repoId }: Neighbour) =>
  Effect.gen(function* () {
    const named = cardIssue(key)
    if (named === undefined) return undefined
    const issue = yield* ForgejoClient.use((forgejo) =>
      forgejo.issue(token, named.repo, named.number),
    ).pipe(
      Effect.catchTag(["ForgejoNotFound", "ForgejoForbidden"], () => Effect.succeed(undefined)),
    )
    if (
      issue === undefined ||
      issue.pull_request != null ||
      issue.repository.id !== repoId ||
      !issue.repository.full_name.toLowerCase().startsWith(`${named.repo.owner.toLowerCase()}/`)
    ) {
      return undefined
    }
    return { key, issue, named: planIssueOf(issue) } satisfies ShownIssue
  })

/** An organization or repository name that is safe to put in a Forgejo API path. */
export const parseName = (what: string, value: string | undefined) =>
  value !== undefined && isName(value)
    ? Effect.succeed(value.toLowerCase())
    : Effect.fail(new BoardRequestInvalid({ message: `${what} is not a valid name` }))

/** A Forgejo login, kept in the case the request gives. */
const parseLogin = (value: string) =>
  isName(value)
    ? Effect.succeed(value)
    : Effect.fail(new BoardRequestInvalid({ message: "login is not a valid login" }))

const ISSUE_NUMBER = /^[1-9][0-9]{0,9}$/
const REPO_ID = /^[1-9][0-9]*$/

/** The repository a request names. */
export const parseRepoQuery = (org: string | undefined, repo: string | undefined) =>
  Effect.gen(function* () {
    return { owner: yield* parseName("org", org), name: yield* parseName("repository", repo) }
  })

/**
 * An issue a panel reads: by its repository's name and its number, and the Forgejo id of the
 * repository the member saw it in, `repoId`, since another repository may have taken the name.
 */
export type CardQuery = {
  readonly repo: RepoRef
  readonly repoId: number
  readonly number: number
}

export const parseCardQuery = (
  org: string | undefined,
  repo: string | undefined,
  repoId: string | undefined,
  number: string | undefined,
) =>
  Effect.gen(function* () {
    const ref = yield* parseRepoQuery(org, repo)
    if (number === undefined || !ISSUE_NUMBER.test(number)) {
      return yield* new BoardRequestInvalid({ message: "number is not an issue number" })
    }
    return {
      repo: ref,
      repoId: yield* parseRepoId(repoId),
      number: Number(number),
    } satisfies CardQuery
  })

/** A repository's Forgejo id: a positive integer up to the largest safe one, as `Schema.Int` reads. */
const parseRepoId = (repoId: string | undefined) => {
  const id = repoId !== undefined && REPO_ID.test(repoId) ? Number(repoId) : Number.NaN
  return Number.isSafeInteger(id)
    ? Effect.succeed(id)
    : Effect.fail(new BoardRequestInvalid({ message: "repoId is not a repository id" }))
}

/**
 * A repository a panel reads: by its name, and the Forgejo id of the repository the member saw,
 * `repoId`, since another repository may have taken the name.
 */
export type RepoQuery = { readonly repo: RepoRef; readonly repoId: number }

export const parseRepoIdQuery = (
  org: string | undefined,
  repo: string | undefined,
  repoId: string | undefined,
) =>
  Effect.gen(function* () {
    const ref = yield* parseRepoQuery(org, repo)
    return { repo: ref, repoId: yield* parseRepoId(repoId) } satisfies RepoQuery
  })

export const parseBoardQuery = (org: string | undefined, board: string | undefined) =>
  Effect.map(parseName("org", org), (name) => ({
    org: name,
    board: board === undefined ? DEFAULT_BOARD : parseBoardId(board),
  }))

export const parseReposQuery = (org: string | undefined, repos: string | undefined) =>
  Effect.gen(function* () {
    const parsed = yield* Effect.forEach(
      (repos ?? "").split(",").filter((name) => name !== ""),
      (name) => parseName("repository", name),
    )
    const names = [...new Set(parsed)]
    if (names.length === 0) {
      return yield* new BoardRequestInvalid({ message: "Choose at least one repository" })
    }
    if (names.length > MAX_REPOS) {
      return yield* new BoardRequestInvalid({
        message: `Choose at most ${MAX_REPOS} repositories`,
      })
    }
    return { org: yield* parseName("org", org), repos: names }
  })

const isOrgMember = (token: AccessToken, org: string) =>
  ForgejoClient.use((forgejo) => forgejo.userOrgs(token)).pipe(
    Effect.map((orgs) => orgs.some(({ name }) => name.toLowerCase() === org)),
  )

export const requireMember = (token: AccessToken, org: string, message: string) =>
  Effect.flatMap(isOrgMember(token, org), (member) =>
    member ? Effect.void : Effect.fail(new BoardWriteForbidden({ message })),
  )

export const requireOrgVisible = (token: AccessToken, org: string) =>
  ForgejoClient.use((forgejo) => forgejo.org(token, org)).pipe(Effect.asVoid)

/**
 * Refuses an organization Forgejo does not show the user (404), then a user who is not its member
 * (BoardWriteForbidden with `message`), as `openBoard` and every board write tell them apart.
 */
export const requireVisibleMember = (token: AccessToken, org: string, message: string) =>
  Effect.all([requireOrgVisible(token, org), isOrgMember(token, org)], {
    concurrency: "unbounded",
  }).pipe(
    Effect.flatMap(([, member]) =>
      member ? Effect.void : Effect.fail(new BoardWriteForbidden({ message })),
    ),
  )

export const defaultPlan = (org: string) =>
  Effect.gen(function* () {
    const stored = yield* BoardStore.use((boards) => boards.find(org, DEFAULT_BOARD))
    return stored ?? { columns: (yield* BoardConfig).defaultColumns, hidden: [] }
  })

export const listOrgs = (token: AccessToken) =>
  ForgejoClient.use((forgejo) => forgejo.userOrgs(token)).pipe(
    Effect.map((orgs) =>
      orgs.map(
        (org): Org => ({ name: org.name, fullName: org.full_name, avatarUrl: org.avatar_url }),
      ),
    ),
  )

export const listOrgRepos = (token: AccessToken, org: string) =>
  ForgejoClient.use((forgejo) => forgejo.orgRepos(token, org)).pipe(
    Effect.map((repos) =>
      repos
        .map(
          (repo): OrgRepo => ({
            name: repo.name,
            fullName: repo.full_name,
            repoId: repo.id,
            private: repo.private,
            archived: repo.archived,
          }),
        )
        .sort((a, b) => byName(a.name, b.name)),
    ),
  )

/**
 * Every label of the organization, read from `budget` (100 pages by default). Fails rather than
 * return part of them, because columns and label writes depend on all of them.
 */
export const readOrgLabels = (token: AccessToken, org: string, budget?: PageBudget) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const labels = yield* forgejo.orgLabels(token, org, budget)
    if (!labels.complete) return yield* new PageBudgetExhausted()
    return labels.items
  })

/**
 * The reads every view of a board starts with: the board, stored or the unchanged default, its
 * columns, and whether the viewer may arrange it. Forgejo must show the organization before an
 * unknown board answers BoardNotFound, so a board id answers alike for every organization the
 * user cannot see.
 */
export const openBoard = (
  token: AccessToken,
  query: { readonly org: string; readonly board: BoardId | null },
) => Effect.flatMap(findBoard(token, query), ({ laidOut }) => laidOut)

/**
 * The reads `openBoard` makes, answering whether the viewer may arrange the board before its
 * columns: `laidOut` is the board as `openBoard` answers it, or the failure of the organization's
 * labels or, for the unchanged default board, of its repositories' listing, which a write answers
 * only once it decided by the issue's identity.
 */
export const findBoard = (
  token: AccessToken,
  query: { readonly org: string; readonly board: BoardId | null },
) =>
  Effect.gen(function* () {
    const settings = yield* BoardConfig
    const forgejo = yield* ForgejoClient
    const id = query.board
    const stored =
      id === null ? undefined : yield* BoardStore.use((boards) => boards.find(query.org, id))
    const unchanged = stored === undefined && id === DEFAULT_BOARD
    const [, reposRead, labelsRead, viewerCanArrange] = yield* Effect.all(
      [
        requireOrgVisible(token, query.org),
        Effect.exit(unchanged ? forgejo.orgRepos(token, query.org) : Effect.succeed([])),
        Effect.exit(readOrgLabels(token, query.org)),
        isOrgMember(token, query.org),
      ],
      { concurrency: "unbounded" },
    )
    if (stored === undefined && !unchanged) return yield* new BoardNotFound()
    return {
      viewerCanArrange,
      laidOut: Effect.gen(function* () {
        const orgRepos = yield* reposRead
        const orgLabels = yield* labelsRead
        const board = stored ?? unchangedDefault(settings.defaultColumns, orgRepos)
        return {
          board,
          layout: boardLayout(settings.statusScope, orgLabels, board),
          orgLabels,
          viewerCanArrange,
          /** The organization's listing, already read for the unchanged default board. */
          listed: unchanged ? orgRepos : undefined,
        }
      }),
    }
  })

export type OpenedBoard = Effect.Success<ReturnType<typeof openBoard>>

/**
 * The board `id` of `org` without the reads of its labels and of the user's membership that
 * `openBoard` makes: as stored, or the unchanged default board as `loadBoard` derives it from the
 * organization's listing, which it answers as `listed`. BoardNotFound for a board the organization
 * does not have.
 */
export const readBoardRecord = (token: AccessToken, org: string, id: BoardId) =>
  Effect.gen(function* () {
    const stored = yield* BoardStore.use((boards) => boards.find(org, id))
    if (stored !== undefined) return { board: stored, listed: undefined }
    if (id !== DEFAULT_BOARD) return yield* new BoardNotFound()
    const listed = yield* ForgejoClient.use((forgejo) => forgejo.orgRepos(token, org))
    return { board: unchangedDefault((yield* BoardConfig).defaultColumns, listed), listed }
  })

/**
 * What an answer says about the board's repositories: the ones the user can read by name, how
 * many they cannot, the ones that failed, and the ones whose issues it listed, each by its name and
 * Forgejo id (`readRepos`).
 */
export const boardRepos = (board: BoardRecord, results: ReadonlyArray<RepoIssues>) => ({
  board: toSavedBoard(
    board,
    results.flatMap((result) =>
      result._tag === "Loaded" ? [result.repo.name] : result._tag === "Failed" ? [result.name] : [],
    ),
    results.filter((result) => result._tag === "Unreadable").length,
  ),
  failedRepos: results.flatMap((result) =>
    result._tag === "Failed" ? [{ repo: result.name, message: result.message }] : [],
  ),
  readRepos: results.flatMap((result) =>
    result._tag === "Loaded" ? [{ repo: result.repo.name, repoId: result.repo.id }] : [],
  ),
})

/**
 * The cards `opened` shows as the user reads its repositories now, each with its plan and its
 * issue: those of the columns it shows that are open, or closed and in the board's window
 * (`inBoardWindow`); with `closed` false only the open ones, read without a closed listing. The
 * closed listings read back to `boardWindowStart` of the board's active sprint as read before
 * them, and the window judges the cards by the sprint read again with their plans in one batch
 * (`PlanStore.boardPlans`), so the sprint a card is in and the board's agree. A sprint that started
 * between the two reads shows only the closed issues the listings went back to (`sprintSince`),
 * which the window says (`coversSprint`). Writes nothing.
 */
export const readBoardCards = (
  token: AccessToken,
  org: string,
  opened: OpenedBoard,
  closed = true,
) =>
  Effect.gen(function* () {
    const store = yield* PlanStore
    const { board, layout } = opened
    const listedFrom = closed
      ? yield* boardWindowStart(yield* store.activeSprint(org, board.id))
      : null
    const results = yield* readBoardRepos(
      token,
      org,
      board.repos,
      listedFrom === null ? null : new Date(listedFrom).toISOString(),
      opened.listed,
    )
    // `since` filters by update time; an issue closed long ago may have been updated since.
    const inListing = listedFrom === null ? null : shownSince(listedFrom)
    const listed = results.flatMap((result) =>
      result._tag === "Loaded"
        ? result.issues
            .filter(
              (issue) =>
                (inListing === null ? issue.state === "open" : inListing(issue)) &&
                !layout.hidden.has(layout.columnOf(issue)),
            )
            .map((issue) => ({ repo: result.repo, issue }))
        : [],
    )
    const { plans, active } = yield* store.boardPlans(
      org,
      board.id,
      listed.map(({ issue }) => planIssueOf(issue)),
    )
    const window = {
      closedSince: new Date(yield* doneWindowStart).toISOString(),
      sprint: active === undefined ? null : toSprint(active),
      sprintSince:
        active === undefined || listedFrom === null
          ? null
          : sprintListedSince(listedFrom, active.startsOn),
      // Read after the listings, so never earlier than the limit they were listed by.
      sprintLimit: new Date(yield* oldestForSprint).toISOString(),
    }
    const cards = listed.flatMap(({ repo, issue }) => {
      const card = {
        ...toBoardCard(layout, org, repo, issue),
        plan: cardPlanIn(plans, issue),
      } satisfies BoardCard
      return inBoardWindow(card, window) ? [{ issue, card }] : []
    })
    return { results, cards, window }
  })

/**
 * The board's shown cards in the organization's one order, each with its plan, and its active
 * sprint (`readBoardCards`). Cards of hidden columns are left out before the plans are read.
 * Writes nothing.
 */
export const loadBoard = (
  token: AccessToken,
  query: { readonly org: string; readonly board: BoardId | null },
) =>
  Effect.gen(function* () {
    const opened = yield* openBoard(token, query)
    const { board, layout, viewerCanArrange } = opened
    const { results, cards, window } = yield* readBoardCards(token, query.org, opened)
    const { board: saved, failedRepos, readRepos } = boardRepos(board, results)
    return {
      org: query.org,
      board: saved,
      viewerCanArrange,
      columns: layout.columns.filter((column) => !layout.hidden.has(column.key)),
      allColumns: layout.columns,
      cards: cards.map(({ card }) => card).sort(compareCardOrder),
      failedRepos,
      readRepos,
      ...window,
    } satisfies Board
  })

/**
 * The identifier that removes `label` from an issue (`removalIdentifier`), whose it is by
 * `orgLabels`, the organization's.
 */
export const labelIdentifier = (
  orgLabels: ReadonlyArray<ForgejoLabel>,
  label: Pick<ForgejoLabel, "id" | "name">,
) => removalIdentifier({ ...label, org: orgLabels.some((orgLabel) => orgLabel.id === label.id) })

/**
 * The refusal of a write that would remove `label` from an issue of the repository `fullName`,
 * for which Forgejo would remove `instead`, the label its identifier finds first
 * (`removedInstead`): a move's (`moveCard`) or a card label edit's (`setLabel`), before any write.
 */
export const removalRefused = (
  fullName: string,
  { label, instead }: { readonly label: RemovableLabel; readonly instead: RemovableLabel },
) =>
  new BoardWriteForbidden({
    message: `${instead.org ? `${fullName.split("/")[0]} has a` : `${fullName} has its own`} label named ${instead.name}, which Forgejo removes in place of ${label.org ? "the organization's" : `${label.name}, whose id is ${label.id}`}, so Tabulo cannot remove it. Rename one of them in Forgejo`,
  })

const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

type IssueRequest = {
  readonly org: string
  readonly repo: string
  readonly repoId: number
  readonly number: number
}

/**
 * Refuses a write to the issue `request` names when a read by its repository's name answered
 * another repository, `repoId`, than the one the member acted on: it took the name of one renamed
 * away.
 */
const refuseReplaced = (repoId: number, request: IssueRequest) =>
  repoId === request.repoId
    ? Effect.void
    : Effect.fail(
        new IssueReplaced({
          issue: cardKey(request.org.toLowerCase(), request.repo.toLowerCase(), request.number),
        }),
      )

/**
 * The repository named `repo` now, failing with `replaced` unless it is `repoId`. A read by the name
 * whose answer carries no repository id of its own reads it before and after, so another
 * repository's answer goes unseen only when the name moved away and back between the two.
 */
const namedNow = <E>(token: AccessToken, repo: RepoRef, repoId: number, replaced: E) =>
  Effect.gen(function* () {
    const now = yield* (yield* ForgejoClient).repo(token, repo)
    return now.id === repoId ? now : yield* Effect.fail(replaced)
  })

/** Refuses a write to an archived repository, which Forgejo answers 423 to. */
export const refuseArchived = (repo: ForgejoRepo) =>
  repo.archived
    ? Effect.fail(
        new BoardWriteForbidden({
          message: `${repo.full_name} is archived, so it cannot be changed`,
        }),
      )
    : Effect.void

/**
 * Reads the repository and issue a card edit names. Refuses an issue of another repository than
 * the one the member acted on, a pull request, and an issue of an archived repository before
 * anything is written.
 */
const editableIssue = (token: AccessToken, repoRef: RepoRef, request: IssueRequest) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    // The issue read's failure waits for the repository's identity, which decides the answer
    // first: a repository that took the name may not have the issue at all.
    const [repo, issueRead] = yield* Effect.all(
      [forgejo.repo(token, repoRef), Effect.exit(forgejo.issue(token, repoRef, request.number))],
      { concurrency: "unbounded" },
    )
    yield* refuseReplaced(repo.id, request)
    const issue = yield* issueRead
    yield* refuseReplaced(issue.repository.id, request)
    if (issue.pull_request != null) {
      return yield* new BoardRequestInvalid({ message: "Pull requests are not on the board" })
    }
    yield* refuseArchived(repo)
    return { repo, issue }
  })

/** One change to an issue's labels, milestone, or assignees. */
type CardEdit = {
  /** Whether the issue is as the request asks. */
  readonly isApplied: (issue: ForgejoRepoIssue) => boolean
  /** The Forgejo write that makes it so; it answers with the issue after the write. */
  readonly write: (
    issue: ForgejoRepoIssue,
  ) => Effect.Effect<ForgejoRepoIssue, ForgejoError, ForgejoClient>
}

/**
 * Applies one card edit as the user who owns `token` and answers with the card as the board
 * shows it. Nothing is written when the issue is already as the request asks. Forgejo decides
 * whether the user may make the change, and ignores some writes without an error when not;
 * an issue that is still not as asked after the write answers ForgejoForbidden.
 */
const editCard = <E>(
  token: AccessToken,
  request: IssueRequest,
  plan: (context: {
    readonly repoRef: RepoRef
    readonly issue: ForgejoRepoIssue
    readonly layout: BoardLayout
    readonly orgLabels: ReadonlyArray<ForgejoLabel>
  }) => Effect.Effect<CardEdit, E, ForgejoClient>,
) =>
  Effect.gen(function* () {
    const repoRef = yield* parseRepoQuery(request.org, request.repo)
    const org = repoRef.owner
    const settings = yield* BoardConfig
    // The organization's labels' failure waits for the issue's identity, which decides first.
    const [{ repo, issue }, labelsRead] = yield* Effect.all(
      [editableIssue(token, repoRef, request), Effect.exit(readOrgLabels(token, org))],
      { concurrency: "unbounded" },
    )
    const orgLabels = yield* labelsRead
    const layout = boardLayout(settings.statusScope, orgLabels, UNORDERED)
    const edit = yield* plan({ repoRef, issue, layout, orgLabels })
    // Forgejo writes an issue by its repository's name, and another repository may have taken the
    // name during the reads above, so the write reads the repository once more right before.
    const write = ForgejoClient.use((forgejo) => forgejo.repo(token, repoRef)).pipe(
      Effect.flatMap((now) => refuseReplaced(now.id, request)),
      Effect.andThen(edit.write(issue)),
    )
    const updated = edit.isApplied(issue) ? issue : yield* write
    // An issue read back of another repository: the name moved after the read before the write.
    yield* refuseReplaced(updated.repository.id, request)
    if (!edit.isApplied(updated)) return yield* new ForgejoForbidden()

    const plans = yield* PlanStore.use((store) => store.plansOf(org, [planIssueOf(updated)]))
    return {
      card: { ...toAnsweredCard(layout, repo, updated), plan: cardPlanIn(plans, updated) },
    } satisfies CardUpdateResult
  })

/**
 * Adds or removes one assignee and keeps the others. Forgejo has no endpoint that adds one
 * assignee, so this reads the assignees and writes the whole list. A change made by someone
 * else in between is lost. Forgejo ignores the list without an error when the user cannot
 * write the repository's issues.
 */
export const setAssignee = (token: AccessToken, _login: string, request: SetAssigneeRequest) =>
  Effect.flatMap(parseLogin(request.login), (login) =>
    editCard(token, request, ({ repoRef }) => {
      const logins = (issue: ForgejoRepoIssue) =>
        (issue.assignees ?? []).map((assignee) => assignee.login)
      return Effect.succeed({
        isApplied: (issue) =>
          logins(issue).some((other) => sameLogin(other, login)) === request.assigned,
        write: (issue) =>
          ForgejoClient.use((forgejo) =>
            forgejo.setIssueAssignees(
              token,
              repoRef,
              request.number,
              request.assigned
                ? [...logins(issue), login]
                : logins(issue).filter((other) => !sameLogin(other, login)),
            ),
          ),
      } satisfies CardEdit)
    }),
  )

/**
 * Adds or removes one label and leaves the others alone. A status column label is refused:
 * the card's column changes only through a move. A label id Forgejo does not know is left to
 * Forgejo, which ignores it without an error. A removal Forgejo would make of another label, the
 * one its identifier finds first (`removedInstead`), is refused before any write.
 */
export const setLabel = (token: AccessToken, _login: string, request: SetLabelRequest) =>
  editCard(token, request, ({ repoRef, issue, layout, orgLabels }) =>
    Effect.gen(function* () {
      const forgejo = yield* ForgejoClient
      const byId = (label: ForgejoLabel) => label.id === request.labelId
      const label =
        orgLabels.find(byId) ??
        issue.labels.find(byId) ??
        (yield* forgejo.repoLabels(token, repoRef)).find(byId)
      if (label !== undefined && layout.isColumnLabel(label)) {
        return yield* new BoardRequestInvalid({
          message: `${label.name} is a board column; move the card to change its column`,
        })
      }
      const removing = request.present ? undefined : issue.labels.find(byId)
      if (removing !== undefined) {
        const removed = { ...removing, org: orgLabels.some(byId) }
        const repoLabels = yield* forgejo.repoLabels(token, repoRef)
        const instead = removedInstead(removed, { repo: repoLabels, org: orgLabels })
        if (instead !== undefined) {
          return yield* removalRefused(issue.repository.full_name, { label: removed, instead })
        }
      }
      return {
        isApplied: (current) => current.labels.some(byId) === request.present,
        write: (current) => {
          // Forgejo answers an addition with the labels alone, so the issue is read back to learn
          // whose issue took the label.
          if (request.present) {
            return forgejo
              .addIssueLabels(token, repoRef, request.number, [request.labelId])
              .pipe(Effect.andThen(forgejo.issue(token, repoRef, request.number)))
          }
          const present = current.labels.find(byId)
          if (present === undefined) return Effect.succeed(current)
          return forgejo
            .removeIssueLabel(token, repoRef, request.number, labelIdentifier(orgLabels, present))
            .pipe(Effect.andThen(forgejo.issue(token, repoRef, request.number)))
        },
      } satisfies CardEdit
    }),
  )

/** Sets or clears the milestone. Forgejo 17 refuses this with 403 when the user cannot write issues. */
export const setMilestone = (token: AccessToken, _login: string, request: SetMilestoneRequest) =>
  editCard(token, request, ({ repoRef }) =>
    Effect.succeed({
      isApplied: (issue) => (issue.milestone?.id ?? null) === request.milestoneId,
      write: () =>
        ForgejoClient.use((forgejo) =>
          forgejo.setIssueMilestone(token, repoRef, request.number, request.milestoneId),
        ),
    } satisfies CardEdit),
  )

/** Markdown rendered by Forgejo as it shows an issue; empty text renders as "" without a request. */
const renderIssueMarkdown = (token: AccessToken, repo: RepoRef, text: string) =>
  text === ""
    ? Effect.succeed("")
    : ForgejoClient.use((forgejo) => forgejo.renderMarkdown(token, repo, text))

/** `comment` as Forgejo rendered it under the name `repo` of the repository `repoId`. */
const toCardComment = (
  comment: ForgejoComment,
  bodyHtml: string,
  repo: RepoRef,
  repoId: number,
): CardComment => ({
  id: comment.id,
  author: { login: comment.user.login, avatarUrl: comment.user.avatar_url },
  createdAt: comment.created_at,
  bodyHtml,
  repo: `${repo.owner}/${repo.name}`,
  repoId,
})

const plainHtml = (text: string) =>
  `<p>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>\n")}</p>`

/**
 * Comments on an issue or pull request as the user who owns `token`, unless its repository's name
 * now names another repository than the one the member acted on; Forgejo decides who may comment.
 */
export const addComment = (token: AccessToken, _login: string, request: AddCommentRequest) =>
  Effect.gen(function* () {
    const repoRef = yield* parseRepoQuery(request.org, request.repo)
    const forgejo = yield* ForgejoClient
    const repo = yield* forgejo.repo(token, repoRef)
    yield* refuseReplaced(repo.id, request)
    yield* refuseArchived(repo)
    const comment = yield* forgejo.createComment(token, repoRef, request.number, request.body)
    const bodyHtml = yield* renderIssueMarkdown(token, repoRef, comment.body).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          console.warn(`Rendering comment ${comment.id} failed`, error)
          return plainHtml(comment.body)
        }),
      ),
    )
    return {
      comment: toCardComment(comment, bodyHtml, repoRef, repo.id),
    } satisfies AddCommentResult
  })

// Each comment costs a render request; with the repository, the issue, and its comments a detail
// stays at 24 Forgejo requests, under the Workers Free plan's 50 subrequests per request.
const MAX_DETAIL_COMMENTS = 20
// Workers allow six open connections; renders leave two free.
const RENDER_CONCURRENCY = 4

/**
 * The issue's description and latest comments rendered by Forgejo, as the user who owns
 * `token` can read them. The HTML comes from Forgejo's sanitizing renderer; Tabulo passes it on
 * without reading it. Forgejo does not page an issue's comments, so this reads them all.
 */
export const cardDetail = (token: AccessToken, query: CardQuery) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const key = cardKey(query.repo.owner, query.repo.name, query.number)
    // Forgejo reads an issue by its repository's name, which another repository may have taken
    // since the member saw the issue. The repository is read before the comments and the issue
    // after them, so their ids tell that the comments are of `repoId` (`namedNow`). When the issue
    // read fails, as when the repository that took the name has no such issue, the repository's
    // own read tells. The reads' failures wait for that answer.
    const replaced = new IssueReplaced({ issue: key })
    yield* namedNow(token, query.repo, query.repoId, replaced)
    const commentsRead = yield* Effect.exit(forgejo.issueComments(token, query.repo, query.number))
    const issueRead = yield* Effect.exit(forgejo.issueBody(token, query.repo, query.number))
    const repoId = Exit.isSuccess(issueRead)
      ? issueRead.value.repository.id
      : (yield* forgejo.repo(token, query.repo)).id
    if (repoId !== query.repoId) return yield* replaced
    const comments = yield* commentsRead
    const body = (yield* issueRead).body
    const latest = comments.slice(-MAX_DETAIL_COMMENTS)
    const [bodyHtml, cardComments] = yield* Effect.all(
      [
        renderIssueMarkdown(token, query.repo, body),
        Effect.forEach(
          latest,
          (comment) =>
            renderIssueMarkdown(token, query.repo, comment.body).pipe(
              Effect.map((html) => toCardComment(comment, html, query.repo, repoId)),
            ),
          { concurrency: RENDER_CONCURRENCY - 1 },
        ),
      ],
      { concurrency: "unbounded" },
    )
    return {
      key,
      bodyHtml,
      comments: cardComments,
      commentCount: comments.length,
    } satisfies CardDetail
  })

const PULL_STATE_ORDER: Record<CardPullRequest["state"], number> = {
  open: 0,
  draft: 1,
  merged: 2,
  closed: 3,
}

const pullState = ({ state, pull_request }: ForgejoReferringIssue): CardPullRequest["state"] =>
  pull_request?.merged === true
    ? "merged"
    : state === "closed"
      ? "closed"
      : pull_request?.draft === true
        ? "draft"
        : "open"

/**
 * One entry per pull request that references the issue, by its repository's id and number, open
 * ones first. A reference that a later edit removed (`neutered`) does not count, a closing keyword
 * in any reference wins, and the latest reference gives the rest, as Forgejo had the pull request
 * then.
 */
const toCardPullRequests = (key: string, references: Listing<PullReference>): CardPullRequests => {
  const byPull = new Map<string, CardPullRequest>()
  for (const { pull, action } of references.items) {
    if (action === "neutered") continue
    const id = `${pull.repository.id}#${pull.number}`
    const closes = action === "closes" || byPull.get(id)?.reference === "closes"
    byPull.set(id, {
      key: cardKey(pull.repository.owner, pull.repository.name, pull.number),
      repo: pull.repository.full_name,
      repoId: pull.repository.id,
      number: pull.number,
      title: pull.title,
      url: pull.html_url,
      state: pullState(pull),
      reference: closes ? "closes" : "mentions",
    })
  }
  return { key, pullRequests: inPullOrder([...byPull.values()]), complete: references.complete }
}

const inPullOrder = (pulls: ReadonlyArray<CardPullRequest>) =>
  [...pulls].sort(
    (a, b) =>
      PULL_STATE_ORDER[a.state] - PULL_STATE_ORDER[b.state] ||
      byName(a.repo, b.repo) ||
      a.number - b.number ||
      a.repoId - b.repoId,
  )

/** The ids of the repositories among `named`, each a repository's name and id, that share a name. */
const sharingNames = (named: Iterable<readonly [string, number]>) => {
  const ids = new Map<string, Set<number>>()
  for (const [name, id] of named) {
    const key = name.toLowerCase()
    ids.set(key, (ids.get(key) ?? new Set<number>()).add(id))
  }
  return new Set([...ids.values()].filter((each) => each.size > 1).flatMap((each) => [...each]))
}

/**
 * `pull` under the name its repository has now, `repo`, or nothing when its link is not its own
 * page by its repository's name and number, as Forgejo's links are, wherever Forgejo is served,
 * read as the parser reads one (`issuePageBase`), or the link is not an HTTP one or has a query or
 * fragment. Its link keeps the path before that page's and names the number as Forgejo writes it.
 */
const namedAs = (pull: CardPullRequest, repo: ForgejoRepo): CardPullRequest | undefined => {
  // A link that ends in `?` or `#` has an empty query or fragment, which `URL` does not tell apart.
  const parsed = URL.canParse(pull.url) && !/[?#]/.test(pull.url) ? new URL(pull.url) : undefined
  // Only a hierarchical URL's path can be set; an opaque one, as `custom:acme/web`, keeps its own.
  const url = parsed?.protocol === "https:" || parsed?.protocol === "http:" ? parsed : undefined
  const [linkOwner = "", linkName = ""] = pull.repo.split("/")
  if (
    url === undefined ||
    issuePageBase(url.href, linkOwner, linkName, "pulls", pull.number) === null
  ) {
    return undefined
  }
  // The path before the page's four segments, owner, name, `pulls`, and number, as it is written.
  const segments = url.pathname.split("/")
  let cut = segments.length
  let found = 0
  while (found < 4 && cut > 0) {
    cut -= 1
    if (segments[cut] !== "") found += 1
  }
  url.pathname = `${segments.slice(0, cut).join("/")}/${repo.full_name}/pulls/${pull.number}`
  const [owner = "", name = ""] = repo.full_name.split("/")
  return { ...pull, key: cardKey(owner, name, pull.number), repo: repo.full_name, url: url.href }
}

/**
 * The pull requests, each under its repository's name now, so no link leads to another
 * repository's pull request, as when one took another's name while the timeline was read: `repo`,
 * the issue's own, which Tabulo has read, and each other repository read by its id, as far as
 * `reads` reach. One whose repository Tabulo did not read, or that read does not answer, or whose
 * link has another shape, leaves the list, and so do those of two repositories read under one name;
 * the list then says Forgejo may list more. A rejected token fails the whole read, which then
 * starts again with a new one.
 */
const withNamesNow = (
  token: AccessToken,
  answer: CardPullRequests,
  repo: ForgejoRepo,
  reads: PageBudget,
) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const others = [...new Set(answer.pullRequests.map((pull) => pull.repoId))]
      .filter((id) => id !== repo.id)
      .sort((a, b) => a - b)
    const lookups = others.slice(0, Math.max(0, reads.remaining))
    reads.remaining -= lookups.length
    const repos = new Map([[repo.id, repo]])
    for (const read of yield* Effect.forEach(
      lookups,
      (id) =>
        forgejo.repoById(token, id).pipe(
          Effect.map(Option.some),
          Effect.catchTag(FORGEJO_READ_ERRORS, () => Effect.succeed(Option.none<ForgejoRepo>())),
        ),
      { concurrency: "unbounded" },
    )) {
      if (Option.isSome(read)) repos.set(read.value.id, read.value)
    }
    const clashing = sharingNames(
      [...repos.values()].map((each) => [each.full_name, each.id] as const),
    )
    const pullRequests = answer.pullRequests.flatMap((pull) => {
      const now = repos.get(pull.repoId)
      const each = now === undefined || clashing.has(pull.repoId) ? undefined : namedAs(pull, now)
      return each === undefined ? [] : [each]
    })
    return {
      ...answer,
      pullRequests: inPullOrder(pullRequests),
      complete: answer.complete && pullRequests.length === answer.pullRequests.length,
    }
  })

/**
 * The pull requests that reference the issue, as the user who owns `token` can read them. Forgejo
 * reads the timeline by the repository's name, so the repository is read before and after it, and
 * its id tells that the timeline is of `repoId` (`namedNow`). The
 * timeline's pages and the reads of repositories by id share TIMELINE_PAGES reads of `pool` on each
 * attempt, which gives back those it does not use.
 */
export const cardPullRequests = (token: AccessToken, query: CardQuery, pool: PageBudget) =>
  Effect.suspend(() => {
    const reads: PageBudget = { remaining: Math.min(TIMELINE_PAGES, pool.remaining) }
    pool.remaining -= reads.remaining
    return Effect.gen(function* () {
      const forgejo = yield* ForgejoClient
      const key = cardKey(query.repo.owner, query.repo.name, query.number)
      const replaced = new IssueReplaced({ issue: key })
      yield* namedNow(token, query.repo, query.repoId, replaced)
      // The timeline's failure, as when the repository that took the name has no such issue, waits
      // for the repository's id.
      const referencesRead = yield* Effect.exit(
        forgejo.referencingPulls(token, query.repo, query.number, reads),
      )
      const repo = yield* namedNow(token, query.repo, query.repoId, replaced)
      return yield* withNamesNow(token, toCardPullRequests(key, yield* referencesRead), repo, reads)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pool.remaining += reads.remaining
        }),
      ),
    )
  })

/**
 * What a card's labels, milestone, and assignees can be set to in the repository: its labels
 * and the organization's, each saying whose, except status column labels and archived labels, its open
 * milestones, and the users Forgejo lets be assigned. Forgejo reads them by the repository's name,
 * so the repository is read before and after them, and its id tells that they are of `repoId`
 * (`namedNow`).
 */
export const issueOptions = (token: AccessToken, query: RepoQuery) =>
  Effect.gen(function* () {
    const { repo } = query
    const settings = yield* BoardConfig
    const forgejo = yield* ForgejoClient
    const replaced = new RepoReplaced({ repo: `${repo.owner}/${repo.name}` })
    yield* namedNow(token, repo, query.repoId, replaced)
    // The reads' failures wait for the repository's id: the repository that took the name may
    // refuse one of them.
    const reads = yield* Effect.exit(
      Effect.all(
        [
          readOrgLabels(token, repo.owner),
          forgejo.repoLabels(token, repo),
          forgejo.openMilestones(token, repo),
          forgejo.repoAssignees(token, repo),
        ],
        { concurrency: "unbounded" },
      ),
    )
    yield* namedNow(token, repo, query.repoId, replaced)
    const [orgLabels, repoLabels, milestones, assignees] = yield* reads
    const layout = boardLayout(settings.statusScope, orgLabels, UNORDERED)
    return {
      labels: [
        ...orgLabels.map((label) => ({ label, org: true })),
        ...repoLabels.map((label) => ({ label, org: false })),
      ]
        .filter(({ label }) => label.is_archived !== true && !layout.isColumnLabel(label))
        .map(({ label, org }) => ({ ...toBoardLabel(label), org }))
        .toSorted((a, b) => byName(a.name, b.name)),
      milestones: milestones.map(({ id, title }) => ({ id, title })),
      assignees: assignees.map(({ login, avatar_url }) => ({ login, avatarUrl: avatar_url })),
    } satisfies IssueOptions
  })
