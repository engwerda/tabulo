import { Effect, Schema } from "effect"
import type {
  BoardCard,
  PlaceIssueRequest,
  Plan,
  PlanResult,
  SetEpicRequest,
  SetPointsRequest,
} from "../shared/api.ts"
import { compareRanks } from "../shared/card-order.ts"
import { planWindowStart } from "../shared/closed-window.ts"
import {
  answersAs,
  boardRepos,
  cardKey,
  type Neighbour,
  openBoard,
  parseName,
  parseNeighbours,
  planIssueOf,
  plannedCards,
  readShownIssue,
  refuseArchived,
  requireMember,
  shownSince,
  sprintWindowStart,
  toSprint,
  windowClock,
} from "./board.ts"
import { readBoardRepos } from "./board-read.ts"
import type { BoardId } from "./board-store.ts"
import { boardTakes, openBoardToWrite, plannedEnd, sprintTakes } from "./board-write.ts"
import {
  BoardRequestInvalid,
  ForgejoNotFound,
  IssueClosed,
  IssueReplaced,
  NeighbourMoved,
  OffBoard,
  PlanChanged,
  RankTie,
  RepoRenamed,
  SprintClosed,
  SprintGone,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type RepoRef } from "./forgejo/client.ts"
import {
  EpicIdNumber,
  type PlanIssue,
  PlanStore,
  placeBounds,
  placementRank,
  planKey,
  type RankedNeighbour,
  type SprintId,
  SprintIdNumber,
  type SprintRecord,
  type StoredPlan,
  toRepoId,
} from "./plan-store.ts"

/**
 * The board's plan: every open issue of its repositories that the user can read, whatever
 * columns the board hides, and the closed issues of its planned and active sprints closed since
 * `planWindowStart` by the clock now (`windowClock`), which the answer names (`Plan.doneSince`,
 * `Plan.sprintLimit`), each with its plan or null. The board's open sprints, and how many issues of
 * each the answer leaves out (`unlisted`), which it never names. The other boards' open sprints its
 * items are in (`otherSprints`), which anyone who sees the organization may read on those boards'
 * plans. Reads the board as `loadBoard` does and writes nothing.
 */
export const loadPlan = (
  token: AccessToken,
  query: { readonly org: string; readonly board: BoardId | null },
) =>
  Effect.gen(function* () {
    const store = yield* PlanStore
    const [{ board, layout, viewerCanArrange, listed }, sprints] = yield* Effect.all(
      [
        openBoard(token, query),
        query.board === null ? Effect.succeed([]) : store.openSprints(query.org, query.board),
      ],
      { concurrency: "unbounded" },
    )
    // Closed issues show only in a sprint, so a board without one reads only open issues.
    const clock = yield* windowClock
    const windowStart = planWindowStart(
      clock,
      sprints.find((sprint) => sprint.state === "active"),
    )
    const closedSince = sprints.length === 0 ? null : new Date(windowStart).toISOString()
    const results = yield* readBoardRepos(token, query.org, board.repos, closedSince, listed)
    const shown = shownSince(windowStart)
    const sprintIds = new Set<number>(sprints.map((sprint) => sprint.id))
    const read = results.flatMap((result) =>
      result._tag === "Loaded"
        ? result.issues.filter(shown).map((issue) => ({ repo: result.repo, issue }))
        : [],
    )
    const [{ cards, sprints: named }, sprintIssues] = yield* Effect.all(
      [
        plannedCards(layout, query.org, read),
        store.sprintIssues(
          query.org,
          sprints.map((sprint) => sprint.id),
        ),
      ],
      { concurrency: "unbounded" },
    )
    const inOpenSprint = (card: BoardCard) =>
      card.plan?.sprint != null && sprintIds.has(card.plan.sprint)
    const items: Array<BoardCard> = []
    const itemIssues = new Set<string>()
    const itemSprints = new Set<number>()
    for (const { issue, card } of cards) {
      if (card.state === "closed" && !inOpenSprint(card)) continue
      items.push(card)
      itemIssues.add(planKey(planIssueOf(issue)))
      if (card.plan?.sprint != null) itemSprints.add(card.plan.sprint)
    }
    // A sprint's issues that no item is, by identity: a placement made between the two reads
    // moves an issue into a list, and counting would make a sprint hold fewer than none.
    const unlisted: Record<string, number> = {}
    for (const sprint of sprints) unlisted[sprint.id] = 0
    for (const issue of sprintIssues) {
      if (!itemIssues.has(planKey(issue)))
        unlisted[issue.sprint] = (unlisted[issue.sprint] ?? 0) + 1
    }
    return {
      org: query.org,
      ...boardRepos(board, results),
      viewerCanArrange,
      columns: layout.columns,
      sprints: sprints.map((sprint) => toSprint(sprint)),
      items,
      // Every item's sprint is one of `sprints` or named here, as the plans' own read found it,
      // and no other sprint is: a closed issue the plan leaves out names none.
      otherSprints: [...named.values()]
        .filter((sprint) => sprint.board !== board.id && itemSprints.has(sprint.id))
        .sort((a, b) => a.id - b.id),
      unlisted,
      closedSince: new Date(windowStart).toISOString(),
      doneSince: new Date(clock.doneSince).toISOString(),
      sprintLimit: new Date(clock.sprintLimit).toISOString(),
    } satisfies Plan
  })

/** The repository a plan write names, by its organization and name, both checked to be names. */
const parseRepoRef = (request: { readonly org: string; readonly repo: string }) =>
  Effect.gen(function* () {
    const owner = yield* parseName("org", request.org)
    return { owner, name: yield* parseName("repository", request.repo) } satisfies RepoRef
  })

/**
 * The issue a plan write names, read as the user. Refuses, in this order, a repository Forgejo
 * answers under another full name than `<org>/<repo>` (`RepoRenamed`: renamed or transferred, which
 * no board shows under its name any more, as `loadBoard` treats it), a repository of another id
 * than the one the member acted on, `repoId` (`IssueReplaced`: the name now names another
 * repository, which may not have the issue at all), an issue the user cannot read (Forgejo's 404),
 * an issue read that names the repository by another full name (renamed between the two reads,
 * refused as the first), an issue of another repository than the one read (another renamed into
 * the name between the two reads, 404 alike), a pull request, and an archived repository.
 */
const readPlanIssue = (token: AccessToken, repoRef: RepoRef, number: number, repoId: number) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const [repo, issueRead] = yield* Effect.all(
      [forgejo.repo(token, repoRef), Effect.result(forgejo.issue(token, repoRef, number))],
      { concurrency: "unbounded" },
    )
    // A repository renamed or transferred since is no longer on the board under its name, whatever
    // its issue read answered.
    if (!answersAs(repo.full_name, repoRef)) return yield* new RepoRenamed({ repo: repoRef.name })
    if (repo.id !== repoId) {
      return yield* new IssueReplaced({ issue: cardKey(repoRef.owner, repoRef.name, number) })
    }
    const issue = yield* Effect.fromResult(issueRead)
    // Nor is one renamed between the two reads, which the issue read names by its new name. An
    // issue of another repository means another one was renamed into the name meanwhile.
    if (!answersAs(issue.repository.full_name, repoRef)) {
      return yield* new RepoRenamed({ repo: repoRef.name })
    }
    if (issue.repository.id !== repo.id) return yield* new ForgejoNotFound()
    if (issue.pull_request != null) {
      return yield* new BoardRequestInvalid({ message: "Pull requests have no plan" })
    }
    yield* refuseArchived(repo)
    return {
      key: cardKey(repoRef.owner, repo.name, issue.number),
      issue: { repoId: toRepoId(repo.id), number: issue.number } satisfies PlanIssue,
      open: issue.state === "open",
    }
  })

/**
 * The issue a placement names, read as the user, and the board whose plan it was made on. Refuses
 * an unknown board and a non-member (`openBoardToWrite`) before any other read, then what
 * `readPlanIssue` refuses, a renamed repository as one the board no longer shows (`OffBoard`),
 * then the failure of the organization's labels, then a repository the board does not read.
 */
const planTarget = (
  token: AccessToken,
  request: {
    readonly org: string
    readonly board: string
    readonly repo: string
    readonly number: number
    readonly repoId: number
  },
) =>
  Effect.gen(function* () {
    const repoRef = yield* parseRepoRef(request)
    const laidOut = yield* openBoardToWrite(
      token,
      repoRef.owner,
      request.board,
      `Only members of ${repoRef.owner} can change its plans`,
    )
    const target = yield* readPlanIssue(token, repoRef, request.number, request.repoId).pipe(
      Effect.catchTag("RepoRenamed", ({ repo }) => Effect.fail(new OffBoard({ repo }))),
    )
    const opened = yield* laidOut
    yield* boardTakes(opened, repoRef.name)
    return { ...target, opened }
  })

/**
 * The issue a neighbour key names, as `readShownIssue` reads it, or undefined when the target list
 * cannot hold it: the backlog, `closedSince` null, holds only open issues, and a sprint also those
 * closed since its board's `sprintWindowStart`, as the plan lists them.
 */
const readNeighbour = (token: AccessToken, named: Neighbour, closedSince: number | null) =>
  Effect.map(readShownIssue(token, named), (shown) =>
    shown !== undefined &&
    (shown.issue.state === "open" || (closedSince !== null && shownSince(closedSince)(shown.issue)))
      ? shown
      : undefined,
  )

const toSprintId = Schema.decodeUnknownSync(Schema.NullOr(SprintIdNumber))
const toEpicId = Schema.decodeUnknownSync(EpicIdNumber)

/**
 * The planned or active sprint a placement puts an issue in: SprintGone when the organization has
 * none by that id, and SprintClosed when it closed.
 */
const openSprint = (org: string, id: SprintId) =>
  Effect.flatMap(
    PlanStore.use((store) => store.sprint(org, id)),
    (sprint): Effect.Effect<SprintRecord, SprintGone | SprintClosed> =>
      sprint === undefined
        ? Effect.fail(new SprintGone())
        : sprint.state === "closed"
          ? Effect.fail(new SprintClosed())
          : Effect.succeed(sprint),
  )

/**
 * Since when the plan of `sprint`'s board lists its sprints' closed issues (`sprintWindowStart`).
 */
const sprintListedSince = (org: string, sprint: SprintRecord) =>
  sprint.state === "active"
    ? sprintWindowStart(sprint)
    : Effect.flatMap(
        PlanStore.use((store) => store.openSprints(org, sprint.board)),
        (open) => sprintWindowStart(open.find((each) => each.state === "active")),
      )

/**
 * Puts an open issue in the backlog or a planned or active sprint (`toSprint`), at a place in the
 * one order, from the plan of the board the request names. Between two issues of the target list,
 * it goes directly after `afterKey`, or before `beforeKey` when nothing is above the drop, so
 * issues the user cannot see keep their places. At an end, it goes before the first or after the
 * last issue of the target list on the board's plan as the server reads it now. A sprint takes
 * only issues of its board's repositories. Every Forgejo read comes before the one D1 write, whose
 * statement refuses an issue that is in none of the stays `from` names, a sprint that closed or
 * went, and a sprint that holds 200 other issues.
 */
export const placeIssue = (token: AccessToken, login: string, request: PlaceIssueRequest) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const { place } = request
    const around = yield* parseNeighbours(
      org,
      { ...request, key: cardKey(org, request.repo, request.number) },
      place,
    )
    const target = yield* planTarget(token, request)
    // The page listed the issue open, and someone closed it since: a plan places open issues.
    if (!target.open) return yield* new IssueClosed({ issue: `${request.repo}#${request.number}` })
    const to = toSprintId(request.toSprint)
    const sprint = to === null ? null : yield* openSprint(org, to)
    const into =
      sprint === null ? null : { sprint, closedSince: yield* sprintListedSince(org, sprint) }

    const neighbour = (named: Neighbour | null) =>
      named === null
        ? Effect.succeed(null)
        : readNeighbour(token, named, into === null ? null : into.closedSince)
    const [after, before] = yield* Effect.all([neighbour(around.after), neighbour(around.before)], {
      concurrency: "unbounded",
    })
    if (after === undefined || before === undefined) return yield* new NeighbourMoved()
    if (sprint !== null) yield* sprintTakes(token, org, target.opened, sprint, request.repo)
    const end =
      place._tag === "End"
        ? yield* plannedEnd(
            token,
            org,
            target.opened,
            into === null
              ? { _tag: "Backlog" }
              : { _tag: "Sprint", sprint: into.sprint.id, closedSince: into.closedSince },
            place.end,
            target.issue,
          )
        : null

    const store = yield* PlanStore
    const plans = yield* store.plansOf(
      org,
      [target.issue, after?.named, before?.named].filter((each) => each !== undefined),
    )
    /** The neighbour's place in the target list, or undefined when it is not in that list. */
    const inTarget = (shown: { readonly key: string; readonly named: PlanIssue }) => {
      const plan = plans.get(planKey(shown.named))
      return plan !== undefined && plan.sprint === to
        ? ({ key: shown.key, issue: shown.named, rank: plan.rank } satisfies RankedNeighbour)
        : undefined
    }
    const { lower, upper } = placeBounds(place, end, { after, before }, inTarget)
    if (lower === undefined || upper === undefined) return yield* new NeighbourMoved()
    // Neighbours out of order moved since the drop; in order, no rank between them means one
    // shares its rank with another plan.
    if (lower !== null && upper !== null && compareRanks(lower, upper) >= 0) {
      return yield* new NeighbourMoved()
    }
    const rank = yield* placementRank(org, target.issue, {
      lower,
      upper,
      current: plans.get(planKey(target.issue))?.rank ?? null,
    })
    if (rank === undefined) return yield* new RankTie()
    const plan = yield* store.place(
      org,
      target.issue,
      {
        from: request.from.map((seen) => ({
          sprint: toSprintId(seen.sprint),
          listChanges: seen.listChanges,
        })),
        to,
        rank,
      },
      login,
    )
    return { key: target.key, ...target.issue, plan } satisfies PlanResult
  })

/**
 * The issue an estimate or an epic write names, read as the user once they are known to be a member
 * of its organization: such a write names no board, so membership is the first read.
 */
const memberTarget = (
  token: AccessToken,
  request: {
    readonly org: string
    readonly repo: string
    readonly number: number
    readonly repoId: number
  },
) =>
  Effect.gen(function* () {
    const repoRef = yield* parseRepoRef(request)
    yield* requireMember(
      token,
      repoRef.owner,
      `Only members of ${repoRef.owner} can change its plans`,
    )
    const target = yield* readPlanIssue(token, repoRef, request.number, request.repoId)
    return { ...target, org: repoRef.owner }
  })

/** The rank an estimate or an epic gives an issue without a plan: after every other plan. */
const rankAfterEvery = (org: string, issue: PlanIssue) =>
  Effect.flatMap(
    placementRank(org, issue, { lower: null, upper: null, current: null }),
    (rank): Effect.Effect<string, PlanChanged> =>
      rank === undefined ? Effect.fail(new PlanChanged()) : Effect.succeed(rank),
  )

/** What a write of one issue's estimate or epic answers: its plan, or null without one. */
const planResult =
  (target: { readonly key: string; readonly issue: PlanIssue }) =>
  (plan: StoredPlan | null): PlanResult => ({ key: target.key, ...target.issue, plan })

/**
 * Sets the estimate of the issue the request names, or clears it with null. A member's estimate
 * gives an issue without a plan one in the backlog, ranked after every other plan of the
 * organization; clearing changes only a plan the issue has, so an issue without one stays New, and
 * reads no rank. Every Forgejo read comes before the one D1 write.
 */
export const setPoints = (token: AccessToken, login: string, request: SetPointsRequest) =>
  Effect.gen(function* () {
    const target = yield* memberTarget(token, request)
    const store = yield* PlanStore
    const answer = planResult(target)
    const { points } = request
    if (points === null) return answer(yield* store.clearPoints(target.org, target.issue, login))
    const rank = yield* rankAfterEvery(target.org, target.issue)
    return answer(yield* store.setPoints(target.org, target.issue, points, rank, login))
  })

/**
 * Adds the issue the request names to an epic of its organization, which takes it out of any
 * other, or takes it out of its epic with null. It writes only the issue's epic: its rank, sprint,
 * and estimate stay. Adding gives an issue without a plan one in the backlog, ranked after every
 * other plan of the organization; taking it out changes only a plan the issue has, so an issue
 * without one stays New, and reads no rank. The epic's statement decides whether the epic exists,
 * is open, and has room. Every Forgejo read comes before the one D1 write.
 */
export const setEpic = (token: AccessToken, login: string, request: SetEpicRequest) =>
  Effect.gen(function* () {
    const target = yield* memberTarget(token, request)
    const store = yield* PlanStore
    const answer = planResult(target)
    if (request.epic === null) {
      return answer(yield* store.clearEpic(target.org, target.issue, login))
    }
    const epic = toEpicId(request.epic)
    const rank = yield* rankAfterEvery(target.org, target.issue)
    return answer(yield* store.setEpic(target.org, target.issue, epic, rank, login))
  })
