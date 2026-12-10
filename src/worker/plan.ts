import { Effect, Schema } from "effect"
import type { PlaceIssueRequest, Plan, PlanResult, SetPointsRequest } from "../shared/api.ts"
import {
  answersAs,
  boardRepos,
  cardKey,
  openBoard,
  parseName,
  parsePlace,
  plannedCards,
  readShownIssue,
  refuseArchived,
  requireMember,
  toCardPlan,
} from "./board.ts"
import { readBoardRepos } from "./board-read.ts"
import type { BoardId } from "./board-store.ts"
import { boardTakes, openBoardToWrite, plannedEnd } from "./board-write.ts"
import {
  BoardRequestInvalid,
  ForgejoNotFound,
  IssueClosed,
  OffBoard,
  PlanChanged,
  RepoRenamed,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type RepoRef } from "./forgejo/client.ts"
import {
  type PlanIssue,
  PlanStore,
  placeBounds,
  placementRank,
  planKey,
  type RankedNeighbour,
  SprintIdNumber,
  type StoredPlan,
  toRepoId,
} from "./plan-store.ts"

/**
 * The board's plan: every open issue of its repositories that the user can read, whatever
 * columns the board hides, with its plan or null. Reads the board as `loadBoard` does and writes
 * nothing.
 */
export const loadPlan = (
  token: AccessToken,
  query: { readonly org: string; readonly board: BoardId | null },
) =>
  Effect.gen(function* () {
    const { board, layout, viewerCanArrange, listed } = yield* openBoard(token, query)
    const results = yield* readBoardRepos(token, query.org, board.repos, null, listed)
    const items = yield* plannedCards(
      layout,
      query.org,
      results.flatMap((result) =>
        result._tag === "Loaded"
          ? result.issues.map((issue) => ({ repo: result.repo, issue }))
          : [],
      ),
    )
    return {
      org: query.org,
      ...boardRepos(board, results),
      viewerCanArrange,
      columns: layout.columns,
      sprints: [],
      items,
      unlisted: {},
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
 * no board shows under its name any more, as `loadBoard` treats it), an issue the user cannot read
 * (Forgejo's 404), an issue read that names the repository by another full name (renamed between
 * the two reads, refused as the first), an issue of another repository than the one read (another
 * renamed into the name between the two reads, 404 alike), a pull request, and an archived
 * repository.
 */
const readPlanIssue = (token: AccessToken, repoRef: RepoRef, number: number) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const [repo, issueRead] = yield* Effect.all(
      [forgejo.repo(token, repoRef), Effect.result(forgejo.issue(token, repoRef, number))],
      { concurrency: "unbounded" },
    )
    // A repository renamed or transferred since is no longer on the board under its name, whatever
    // its issue read answered.
    if (!answersAs(repo.full_name, repoRef)) return yield* new RepoRenamed({ repo: repoRef.name })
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
 * then a repository the board does not read.
 */
const planTarget = (
  token: AccessToken,
  request: {
    readonly org: string
    readonly board: string
    readonly repo: string
    readonly number: number
  },
) =>
  Effect.gen(function* () {
    const repoRef = yield* parseRepoRef(request)
    const opened = yield* openBoardToWrite(
      token,
      repoRef.owner,
      request.board,
      `Only members of ${repoRef.owner} can change its plans`,
    )
    const target = yield* readPlanIssue(token, repoRef, request.number).pipe(
      Effect.catchTag("RepoRenamed", ({ repo }) => Effect.fail(new OffBoard({ repo }))),
    )
    yield* boardTakes(opened, repoRef.name)
    return { ...target, opened }
  })

/**
 * The issue a neighbour key names, as `readShownIssue` reads it, or undefined when it is also
 * closed: none of those is in a list the user was shown.
 */
const readNeighbour = (token: AccessToken, key: string) =>
  Effect.map(readShownIssue(token, key), (shown) =>
    shown?.issue.state === "open" ? shown : undefined,
  )

const toSprintId = Schema.decodeUnknownSync(Schema.NullOr(SprintIdNumber))

/**
 * Puts an open issue in the backlog of the board the request names. Between two issues, it goes
 * directly after `afterKey`, or before `beforeKey` when nothing is above the drop, so issues the
 * user cannot see keep their places. At an end, it goes before the first or after the last issue
 * of the board's backlog as the server reads the board now. Every Forgejo read comes before the
 * one D1 write, whose statement refuses an issue that left `fromSprint`.
 */
export const placeIssue = (token: AccessToken, login: string, request: PlaceIssueRequest) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const place = yield* parsePlace(org, cardKey(org, request.repo, request.number), request.place)
    const target = yield* planTarget(token, request)
    // The page listed the issue open, and someone closed it since: a plan places open issues.
    if (!target.open) return yield* new IssueClosed({ issue: `${request.repo}#${request.number}` })
    // No sprint exists until sprints land, so a placement into one names a sprint that is gone.
    if (request.toSprint !== null) return yield* new PlanChanged()

    const neighbour = (key: string | null) =>
      key === null ? Effect.succeed(null) : readNeighbour(token, key)
    const between = place._tag === "Between" ? place : { afterKey: null, beforeKey: null }
    const [after, before] = yield* Effect.all(
      [neighbour(between.afterKey), neighbour(between.beforeKey)],
      { concurrency: "unbounded" },
    )
    if (after === undefined || before === undefined) return yield* new PlanChanged()
    const end =
      place._tag === "End"
        ? yield* plannedEnd(token, org, target.opened, { _tag: "Backlog" }, place.end, target.issue)
        : null

    const store = yield* PlanStore
    const plans = yield* store.plansOf(
      org,
      [target.issue, after?.named, before?.named].filter((each) => each !== undefined),
    )
    /** The neighbour's place in the backlog, or undefined when it is not in the backlog. */
    const inBacklog = (shown: { readonly key: string; readonly named: PlanIssue }) => {
      const plan = plans.get(planKey(shown.named))
      return plan?.sprint === null
        ? ({ key: shown.key, issue: shown.named, rank: plan.rank } satisfies RankedNeighbour)
        : undefined
    }
    const { lower, upper } = placeBounds(place, end, { after, before }, inBacklog)
    if (lower === undefined || upper === undefined) return yield* new PlanChanged()
    const rank = yield* placementRank(org, target.issue, {
      lower,
      upper,
      current: plans.get(planKey(target.issue))?.rank ?? null,
    })
    if (rank === undefined) return yield* new PlanChanged()
    const plan = yield* store.place(
      org,
      target.issue,
      { from: toSprintId(request.fromSprint), to: null, rank },
      login,
    )
    return { key: target.key, plan: toCardPlan(plan) } satisfies PlanResult
  })

/**
 * Sets the estimate of the issue the request names, or clears it with null. A member's estimate
 * gives an issue without a plan one in the backlog, ranked after every other plan of the
 * organization; clearing changes only a plan the issue has, so an issue without one stays New, and
 * reads no rank. Every Forgejo read comes before the one D1 write.
 */
export const setPoints = (token: AccessToken, login: string, request: SetPointsRequest) =>
  Effect.gen(function* () {
    const repoRef = yield* parseRepoRef(request)
    yield* requireMember(
      token,
      repoRef.owner,
      `Only members of ${repoRef.owner} can change its plans`,
    )
    const target = yield* readPlanIssue(token, repoRef, request.number)
    const store = yield* PlanStore
    const answer = (plan: StoredPlan | null) =>
      ({ key: target.key, plan: plan === null ? null : toCardPlan(plan) }) satisfies PlanResult
    const { points } = request
    if (points === null) return answer(yield* store.clearPoints(repoRef.owner, target.issue, login))
    const rank = yield* placementRank(repoRef.owner, target.issue, {
      lower: null,
      upper: null,
      current: null,
    })
    if (rank === undefined) return yield* new PlanChanged()
    return answer(yield* store.setPoints(repoRef.owner, target.issue, points, rank, login))
  })
