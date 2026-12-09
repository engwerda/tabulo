import { Effect, Schema } from "effect"
import type { PlaceIssueRequest, Plan, PlanResult } from "../shared/api.ts"
import {
  boardRepos,
  cardKey,
  openBoard,
  parseCardKey,
  parseName,
  plannedCards,
  readShownIssue,
  refuseArchived,
  requireMember,
  toCardPlan,
} from "./board.ts"
import { type RepoIssues, readBoardRepos } from "./board-read.ts"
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

const TOO_MANY_ISSUES = "Too many open issues for Tabulo to read in one request"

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
    // Part of a repository's issues would show its other planned issues as missing, so a
    // repository whose listing needs more than 100 pages fails on its own.
    const results = (yield* readBoardRepos(token, query.org, board.repos, null, listed)).map(
      (result): RepoIssues =>
        result._tag === "Loaded" && !result.complete
          ? { _tag: "Failed", name: result.repo.name, message: TOO_MANY_ISSUES }
          : result,
    )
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
 * The issue a plan write names, read as the user. Refuses, in this order, a non-member before
 * any other read, then a repository Forgejo answers under another full name than `<org>/<repo>`
 * (renamed or transferred, 404 as `loadBoard` treats it), an issue the user cannot read
 * (Forgejo's 404), an issue of another repository than the one read (one renamed into the name
 * between the two reads, 404 alike), a pull request, and an archived repository.
 */
const planTarget = (
  token: AccessToken,
  request: { readonly org: string; readonly repo: string; readonly number: number },
) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const repoRef = { owner: org, name: yield* parseName("repository", request.repo) }
    yield* requireMember(token, org, `Only members of ${org} can change its plans`)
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
    return {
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
 * Puts an issue in the backlog directly after `afterKey`, or before `beforeKey` when nothing is
 * above the drop, so issues the user cannot see keep their places. With neither, the issue keeps
 * its rank, or ranks after every other when it had no plan. Every Forgejo read comes before the
 * one D1 write, whose statement refuses an issue that left `fromSprint`.
 */
export const placeIssue = (token: AccessToken, login: string, request: PlaceIssueRequest) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const afterKey = yield* parseCardKey(org, "afterKey", request.afterKey)
    const beforeKey = yield* parseCardKey(org, "beforeKey", request.beforeKey)
    const movedKey = cardKey(org, request.repo, request.number)
    if (
      afterKey === movedKey ||
      beforeKey === movedKey ||
      (afterKey !== null && afterKey === beforeKey)
    ) {
      return yield* new BoardRequestInvalid({
        message: "afterKey and beforeKey must name two other issues",
      })
    }

    const neighbour = (key: string | null) =>
      key === null ? Effect.succeed(null) : readNeighbour(token, key)
    const target = yield* planTarget(token, request)
    // No sprint exists until sprints land, so a placement into one names a sprint that is gone.
    if (request.toSprint !== null) return yield* new PlanChanged()
    const [after, before] = yield* Effect.all([neighbour(afterKey), neighbour(beforeKey)], {
      concurrency: "unbounded",
    })
    if (after === undefined || before === undefined) return yield* new PlanChanged()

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
    const lower = after === null ? null : inBacklog(after)
    const upper = before === null ? null : inBacklog(before)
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
