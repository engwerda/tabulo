import { Effect, Schema } from "effect"
import type { PlaceIssueRequest, Plan, PlanResult } from "../shared/api.ts"
import {
  boardRepos,
  boardTakes,
  cardKey,
  openBoard,
  openBoardToWrite,
  parseName,
  parsePlace,
  plannedCards,
  plannedEnd,
  readShownIssue,
  refuseArchived,
  toCardPlan,
} from "./board.ts"
import { readBoardRepos } from "./board-read.ts"
import type { BoardId } from "./board-store.ts"
import { BoardRequestInvalid, ForgejoNotFound, PlanChanged } from "./errors.ts"
import { type AccessToken, ForgejoClient } from "./forgejo/client.ts"
import {
  type PlanIssue,
  PlanStore,
  placementRank,
  planKey,
  type RankedNeighbour,
  SprintIdNumber,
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

/**
 * The issue a plan write names, read as the user, and the board whose plan it was made on. Refuses,
 * in this order, an unknown board and a non-member (`openBoardToWrite`) before any other read, then
 * a repository Forgejo answers under another full name than `<org>/<repo>` (renamed or
 * transferred, 404 as `loadBoard` treats it), an issue the user cannot read (Forgejo's 404), an
 * issue of another repository than the one read (one renamed into the name between the two reads,
 * 404 alike), a pull request, an archived repository, and a repository the board does not read.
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
    const org = yield* parseName("org", request.org)
    const repoRef = { owner: org, name: yield* parseName("repository", request.repo) }
    const opened = yield* openBoardToWrite(
      token,
      org,
      request.board,
      `Only members of ${org} can change its plans`,
    )
    const forgejo = yield* ForgejoClient
    const [repo, issueRead] = yield* Effect.all(
      [forgejo.repo(token, repoRef), Effect.result(forgejo.issue(token, repoRef, request.number))],
      { concurrency: "unbounded" },
    )
    // A renamed repository answers 404 whatever its issue read answered.
    if (repo.full_name.toLowerCase() !== `${org}/${repoRef.name}`) {
      return yield* new ForgejoNotFound()
    }
    const issue = yield* Effect.fromResult(issueRead)
    if (
      issue.repository.id !== repo.id ||
      issue.repository.full_name.toLowerCase() !== `${org}/${repoRef.name}`
    ) {
      return yield* new ForgejoNotFound()
    }
    if (issue.pull_request != null) {
      return yield* new BoardRequestInvalid({ message: "Pull requests have no plan" })
    }
    yield* refuseArchived(repo)
    yield* boardTakes(opened, repoRef.name)
    return {
      org,
      opened,
      key: cardKey(org, repo.name, issue.number),
      issue: { repoId: toRepoId(repo.id), number: issue.number } satisfies PlanIssue,
    }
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
 * Puts an issue in the backlog of the board the request names. Between two issues, it goes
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
    const lower =
      place._tag === "End"
        ? place.end === "bottom"
          ? end
          : null
        : after === null
          ? null
          : inBacklog(after)
    const upper =
      place._tag === "End"
        ? place.end === "top"
          ? end
          : null
        : before === null
          ? null
          : inBacklog(before)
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
