import { Effect, Schema } from "effect"
import type { CardPlan, PlaceIssueRequest, Plan, PlanItem, PlanResult } from "../shared/api.ts"
import { compareCardOrder, rankBetween, rankSuffix } from "../shared/card-order.ts"
import {
  boardRepos,
  cardIssue,
  cardKey,
  openBoard,
  parseCardKey,
  parseName,
  refuseArchived,
  requireMember,
  toBoardCard,
} from "./board.ts"
import { type RepoIssues, readBoardRepos } from "./board-read.ts"
import type { BoardId } from "./board-store.ts"
import { BoardRequestInvalid, ForgejoNotFound, PlanChanged } from "./errors.ts"
import { type AccessToken, ForgejoClient } from "./forgejo/client.ts"
import {
  type PlanIssue,
  PlanStore,
  planKey,
  type RankSeek,
  SprintIdNumber,
  type StoredPlan,
  toRepoId,
} from "./plan-store.ts"

const TOO_MANY_ISSUES = "Too many open issues for Tabulo to read in one request"

const toCardPlan = (plan: StoredPlan): CardPlan => ({ ...plan, epic: null })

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
    // Each issue names its own repository's id: a repository renamed between its read and its
    // listing's leaves the listing another repository's issues.
    const issues = results.flatMap((result) =>
      result._tag === "Loaded"
        ? result.issues.map((issue) => ({
            repo: result.repo,
            issue,
            named: { repoId: toRepoId(issue.repository.id), number: issue.number },
          }))
        : [],
    )
    const plans = yield* PlanStore.use((store) =>
      store.plansOf(
        query.org,
        issues.map(({ named }) => named),
      ),
    )
    const items = issues.map(({ repo, issue, named }): PlanItem => {
      const plan = plans.get(planKey(named))
      return {
        ...toBoardCard(layout, query.org, repo, issue),
        plan: plan === undefined ? null : toCardPlan(plan),
      }
    })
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
 * any other read, then an issue the user cannot read (Forgejo's 404), a repository Forgejo
 * answers under another full name than `<org>/<repo>` (renamed or transferred, 404 as
 * `loadBoard` treats it), an issue of another repository than the one read (one renamed into
 * the name between the two reads, 404 alike), a pull request, and an archived repository.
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
 * The issue a neighbour key names, as the user reads it now, or undefined when the user cannot
 * read it, it is a pull request or closed, or its repository answers under another name: none of
 * those is in a list the user was shown.
 */
const readNeighbour = (token: AccessToken, key: string) =>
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
      issue.state !== "open" ||
      issue.repository.full_name.toLowerCase() !== `${named.repo.owner}/${named.repo.name}`
    ) {
      return undefined
    }
    return { key, issue: { repoId: toRepoId(issue.repository.id), number: issue.number } }
  })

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
      [target, after, before].flatMap((issue) => (issue === null ? [] : [issue.issue])),
    )
    /** The neighbour's place in the backlog, or undefined when it is not in the backlog. */
    const inBacklog = (shown: { readonly key: string; readonly issue: PlanIssue }) => {
      const plan = plans.get(planKey(shown.issue))
      return plan?.sprint === null ? { ...shown, rank: plan.rank } : undefined
    }
    const lower = after === null ? null : inBacklog(after)
    const upper = before === null ? null : inBacklog(before)
    if (lower === undefined || upper === undefined) return yield* new PlanChanged()
    if (lower !== null && upper !== null && compareCardOrder(lower, upper) >= 0) {
      return yield* new PlanChanged()
    }

    const seekAround = (seek: RankSeek) => store.neighbourRank(org, target.issue, seek)
    const current = plans.get(planKey(target.issue))
    const suffix = rankSuffix(target.issue)
    // A neighbour that shares its rank with another plan leaves no rank between them, and the
    // drop cannot be stored where the user made it.
    const rank =
      lower !== null
        ? rankBetween(lower.rank, yield* seekAround({ above: lower }), suffix)
        : upper !== null
          ? rankBetween(yield* seekAround({ below: upper }), upper.rank, suffix)
          : (current?.rank ?? rankBetween(yield* seekAround("last"), null, suffix))
    if (rank === undefined) return yield* new PlanChanged()
    const plan = yield* store.place(
      org,
      target.issue,
      { from: toSprintId(request.fromSprint), to: null, rank },
      login,
    )
    return { key: target.key, plan: toCardPlan(plan) } satisfies PlanResult
  })
