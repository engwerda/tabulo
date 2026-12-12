import { Effect, Schema } from "effect"
import type {
  CreateSprintRequest,
  SprintDeleted,
  SprintResult,
  SprintVersionRequest,
  UpdateSprintRequest,
} from "../shared/api.ts"
import { cardKey, parseName, requireVisibleMember, toCardPlan } from "./board.ts"
import { parseBoardId } from "./board-store.ts"
import { BoardNotFound, BoardRequestInvalid } from "./errors.ts"
import { type AccessToken, ForgejoClient } from "./forgejo/client.ts"
import {
  type PlanIssue,
  PlanStore,
  type RepoId,
  type SprintFields,
  SprintIdNumber,
  type SprintRecord,
} from "./plan-store.ts"

// The sprint endpoints, as boards.ts is for boards: validation, membership, and one PlanStore
// write, whose statement decides. They make no Forgejo read but the organization's and the user's
// memberships, and for a deletion the sprint's repositories and one issue of each, by which its
// answer names the issues it returned.

/** Whether `day`, which the request schema holds to `YYYY-MM-DD`, is a day of the calendar. */
const isCalendarDay = (day: string) => {
  const [year = 0, month = 0, date = 0] = day.split("-").map(Number)
  const parsed = new Date(0)
  parsed.setUTCFullYear(year, month - 1, date)
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === date
  )
}

/**
 * A sprint's name and days, refused when a day is not on the calendar or the last precedes the
 * first.
 */
const parseSprintFields = (request: SprintFields) => {
  for (const day of [request.startsOn, request.endsOn]) {
    if (!isCalendarDay(day)) {
      return Effect.fail(new BoardRequestInvalid({ message: `${day} is not a day` }))
    }
  }
  if (request.endsOn < request.startsOn) {
    return Effect.fail(
      new BoardRequestInvalid({ message: "A sprint's last day cannot come before its first" }),
    )
  }
  return Effect.succeed({
    name: request.name,
    startsOn: request.startsOn,
    endsOn: request.endsOn,
  } satisfies SprintFields)
}

/** The organization a sprint write names, once the user is known to be its member. */
const plannedBy = (token: AccessToken, request: { readonly org: string }) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    yield* requireVisibleMember(token, org, `Only members of ${org} can change its sprints`)
    return org
  })

const toSprintId = Schema.decodeUnknownSync(SprintIdNumber)

/** The sprint and version a write names; the schema holds both to whole numbers from 1. */
const named = (request: { readonly sprint: number; readonly version: number }) => ({
  id: toSprintId(request.sprint),
  version: request.version,
})

const answer = (sprint: SprintRecord): SprintResult => ({ sprint })

/** Adds a planned sprint to the board the request names. */
export const createSprint = (token: AccessToken, login: string, request: CreateSprintRequest) =>
  Effect.gen(function* () {
    const fields = yield* parseSprintFields(request)
    const org = yield* plannedBy(token, request)
    const board = parseBoardId(request.board)
    if (board === null) return yield* new BoardNotFound()
    const store = yield* PlanStore
    return answer(yield* store.createSprint(org, board, fields, login))
  })

/** Renames or redates a planned or active sprint at the version the member read. */
export const updateSprint = (token: AccessToken, login: string, request: UpdateSprintRequest) =>
  Effect.gen(function* () {
    const fields = yield* parseSprintFields(request)
    const org = yield* plannedBy(token, request)
    const store = yield* PlanStore
    return answer(yield* store.updateSprint(org, named(request), fields, login))
  })

/** Starts a planned sprint at the version the member read, while its board has no active one. */
export const startSprint = (token: AccessToken, login: string, request: SprintVersionRequest) =>
  Effect.gen(function* () {
    const org = yield* plannedBy(token, request)
    const store = yield* PlanStore
    return answer(yield* store.startSprint(org, named(request), login))
  })

// Workers allow six open connections, and each repository's reads go one after the other.
const REPO_CONCURRENCY = 6

/**
 * How many repositories' issues a deletion names at most: two Forgejo reads of each, 48 in all,
 * besides the read of the organization, the reads of the user's organizations that check the
 * membership, one for each page of them, and a refresh of the session's token, which takes two,
 * so a deletion stays within the 50 subrequests of a Worker.
 */
export const MAX_NAMED_REPOS = 24

/**
 * The name in `org` of each repository of the sprint's issues `held` whose issues the user can
 * read: Forgejo reads the repository by its id, in `org`, and then, as the user, one of its issues
 * in the sprint by that name and its number, which must be an issue of that repository. A
 * repository Forgejo refuses either read of, one transferred out of `org`, and one whose name
 * another took between the reads have none, and so has each past the first `MAX_NAMED_REPOS`, those
 * holding most of the sprint's issues first, then by id.
 */
const issueReadableRepos = (token: AccessToken, org: string, held: ReadonlyArray<PlanIssue>) => {
  const numbers = new Map<RepoId, ReadonlyArray<number>>()
  for (const { repoId, number } of held)
    numbers.set(repoId, [...(numbers.get(repoId) ?? []), number])
  const checked = [...numbers]
    .sort(([one, ofOne], [other, ofOther]) => ofOther.length - ofOne.length || one - other)
    .slice(0, MAX_NAMED_REPOS)
  return ForgejoClient.use((forgejo) =>
    Effect.forEach(
      checked,
      ([id, issues]) =>
        forgejo.repoById(token, id).pipe(
          Effect.flatMap((repo) =>
            repo.full_name.toLowerCase() === `${org}/${repo.name}`.toLowerCase()
              ? forgejo
                  .issue(token, { owner: org, name: repo.name }, Math.min(...issues))
                  .pipe(
                    Effect.map((issue) =>
                      issue.repository.id === id && issue.pull_request == null
                        ? [[id, repo.name] as const]
                        : [],
                    ),
                  )
              : Effect.succeed([]),
          ),
          Effect.catchTag(["ForgejoNotFound", "ForgejoForbidden"], () => Effect.succeed([])),
        ),
      { concurrency: REPO_CONCURRENCY },
    ),
  ).pipe(Effect.map((named) => new Map(named.flat())))
}

/**
 * Deletes a planned or active sprint at the version the member read; its issues return to the
 * backlog with their ranks. The answer names each issue it returned, by its card key, with its
 * plan, so the member's next placement of one names where the deletion left it, one the page had as
 * New among them.
 * It names only issues of repositories the user can read issues of (`issueReadableRepos`), read
 * before the one D1 write, which every Forgejo read comes before, so an issue added to the sprint
 * meanwhile from a repository not read goes unnamed.
 */
export const deleteSprint = (token: AccessToken, login: string, request: SprintVersionRequest) =>
  Effect.gen(function* () {
    const org = yield* plannedBy(token, request)
    const sprint = named(request)
    const store = yield* PlanStore
    const held = yield* store.sprintIssues(org, [sprint.id])
    const names = yield* issueReadableRepos(token, org, held)
    const returned = yield* store.deleteSprint(org, sprint, login)
    return {
      returned: returned.flatMap(({ repoId, number, plan }) => {
        const repo = names.get(repoId)
        return repo === undefined
          ? []
          : [{ key: cardKey(org, repo, number), repoId, number, plan: toCardPlan(plan) }]
      }),
    } satisfies SprintDeleted
  })
