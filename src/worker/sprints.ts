import { Effect, Schema } from "effect"
import {
  type BoardSprintList,
  type CloseSprintRequest,
  type CloseSprintResult,
  type CreateSprintRequest,
  MAX_SPRINT_HISTORY,
  type SprintDeleted,
  type SprintResult,
  type SprintVersionRequest,
  type UpdateSprintRequest,
} from "../shared/api.ts"
import {
  cardKey,
  parseName,
  planIssueOf,
  readBoardRecord,
  requireOrgVisible,
  requireVisibleMember,
  toSprint,
} from "./board.ts"
import { readBoardRepos } from "./board-read.ts"
import { type BoardId, BoardStore, DEFAULT_BOARD, parseBoardId } from "./board-store.ts"
import {
  BoardNotFound,
  BoardRequestInvalid,
  CloseReadFailed,
  describeForgejoError,
  PlanChanged,
  PlanNotFound,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type PageBudget } from "./forgejo/client.ts"
import type { ForgejoRepo } from "./forgejo/schemas.ts"
import {
  type PlanIssue,
  PlanStore,
  planKey,
  type RepoId,
  type ReturnedIssue,
  type SprintFields,
  SprintIdNumber,
  type SprintRecord,
} from "./plan-store.ts"

// The sprint endpoints, as boards.ts is for boards: validation, membership, and one PlanStore
// write, whose statement decides. They make no Forgejo read but the organization's and the user's
// memberships, for a deletion the sprint's repositories and one issue of each, by which its answer
// names the issues it returned, and for a close the open issues of the sprint's board and each
// issue of the sprint they leave out, by which it tells the finished issues.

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

const answer = (sprint: SprintRecord): SprintResult => ({ sprint: toSprint(sprint) })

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
 * New among them. It names only issues of repositories the user can read issues of
 * (`issueReadableRepos`), read before the one D1 write, which every Forgejo read comes before, so
 * an issue added to the sprint meanwhile from a repository not read goes unnamed.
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
        return repo === undefined ? [] : [{ key: cardKey(org, repo, number), repoId, number, plan }]
      }),
    } satisfies SprintDeleted
  })

/** How many issues of the sprint a close reads at once (`confirmIssue`). */
const CONFIRM_CONCURRENCY = 4

const TOO_MANY_TO_CONFIRM = "Too many of the sprint's issues for Tabulo to read in one request"

/**
 * How Forgejo, read as the closer by the name of `repo` it listed, has `issue`, an issue of the
 * sprint that the open listing left out: "finished" only when it answers the issue closed, an issue
 * of that repository id and never a pull request; "open" when it answers it open; "unconfirmed"
 * when it answers 404 or 403, or an issue of another repository, which then rolls over as an issue
 * of a repository the closer cannot read does. Any other failure fails the close.
 */
const confirmIssue = (token: AccessToken, org: string, repo: ForgejoRepo, issue: PlanIssue) =>
  ForgejoClient.use((forgejo) =>
    forgejo.issue(token, { owner: org, name: repo.name }, issue.number),
  ).pipe(
    Effect.map((read) =>
      read.repository.id !== issue.repoId || read.pull_request != null
        ? ("unconfirmed" as const)
        : read.state === "closed"
          ? ("finished" as const)
          : ("open" as const),
    ),
    Effect.catchTag(["ForgejoNotFound", "ForgejoForbidden"], () =>
      Effect.succeed("unconfirmed" as const),
    ),
    Effect.catchTag(
      ["ForgejoRequestFailed", "ForgejoUnreachable", "ForgejoDecodeFailed"],
      (failure) =>
        Effect.fail(
          new CloseReadFailed({
            repo: repo.name,
            message: describeForgejoError(failure),
            cutShort: false,
          }),
        ),
    ),
  )

/**
 * Closes the active sprint at the version the member read. Reads the sprint's issues, then as the
 * closer the open issues of its board's repositories, then each issue of the sprint of a repository
 * read to its end that the open listing does not hold, then makes the one D1 write, whose
 * statements decide. A listing only nominates: one whose pages shift as someone closes an issue
 * meanwhile can leave out an open one. So an issue is finished only when its own read answers it
 * closed (`confirmIssue`); it then stays in the sprint's totals and goes back to the backlog. Every
 * other issue rolls over to `rollover`, a planned sprint of the same board, or to the backlog, one
 * of a repository the closer cannot read or the board no longer lists among them, since Tabulo
 * cannot show it closed, and one its read cannot confirm. The sprint's issues are read before the
 * listings, so an issue that joins the sprint after them rolls over. The listings' pages and the
 * issue reads come from `pool`; a repository whose listing fails or is cut short, an issue read that
 * fails, and issue reads past the pool answer CloseReadFailed and change nothing. The answer names
 * each issue it moved of a repository the closer read, with its plan, but one its read could not
 * confirm.
 */
export const closeSprint = (
  token: AccessToken,
  login: string,
  request: CloseSprintRequest,
  pool: PageBudget,
) =>
  Effect.gen(function* () {
    const org = yield* plannedBy(token, request)
    const current = named(request)
    const store = yield* PlanStore
    const sprint = yield* store.sprint(org, current.id)
    if (sprint === undefined) return yield* new PlanNotFound({ what: "sprint" })
    // The statements refuse these too; refusing them first spares the Forgejo reads.
    if (sprint.state !== "active" || sprint.version !== current.version) {
      return yield* new PlanChanged()
    }
    const rollover = request.rollover === null ? null : toSprintId(request.rollover)
    if (rollover !== null) {
      const target = yield* store.sprint(org, rollover)
      if (target?.state !== "planned" || target.board !== sprint.board) {
        return yield* new PlanChanged()
      }
    }
    const held = yield* store.sprintIssues(org, [sprint.id])
    const { board, listed } = yield* readBoardRecord(token, org, sprint.board)
    const results = yield* readBoardRepos(token, org, board.repos, null, listed, pool)
    const failed = results.find((result) => result._tag === "Failed")
    if (failed !== undefined) {
      return yield* new CloseReadFailed({
        repo: failed.name,
        message: failed.message,
        cutShort: failed.cutShort,
      })
    }
    const loaded = new Map(
      results.flatMap((result) => (result._tag === "Loaded" ? [[result.repo.id, result]] : [])),
    )
    const open = new Set(
      [...loaded.values()].flatMap(({ issues }) =>
        issues.map((issue) => planKey(planIssueOf(issue))),
      ),
    )
    const missing = held.flatMap((issue) => {
      const read = loaded.get(issue.repoId)
      return read !== undefined && !open.has(planKey(issue)) ? [{ issue, repo: read.repo }] : []
    })
    const unread = missing[pool.remaining]
    if (unread !== undefined) {
      return yield* new CloseReadFailed({
        repo: unread.repo.name,
        message: TOO_MANY_TO_CONFIRM,
        cutShort: true,
      })
    }
    pool.remaining -= missing.length
    const confirmed = yield* Effect.forEach(
      missing,
      ({ issue, repo }) =>
        Effect.map(confirmIssue(token, org, repo, issue), (outcome) => ({ issue, outcome })),
      { concurrency: CONFIRM_CONCURRENCY },
    )
    const finished = confirmed.flatMap(({ issue, outcome }) =>
      outcome === "finished" ? [issue] : [],
    )
    const unconfirmed = new Set(
      confirmed.flatMap(({ issue, outcome }) =>
        outcome === "unconfirmed" ? [planKey(issue)] : [],
      ),
    )
    const closed = yield* store.closeSprint(org, current, rollover, finished, login)
    const nameOf = ({ repoId, number, plan }: ReturnedIssue) => {
      const read = loaded.get(repoId)
      return read === undefined || unconfirmed.has(planKey({ repoId, number }))
        ? []
        : [{ key: cardKey(org, read.repo.name, number), repoId, number, plan }]
    }
    return {
      sprint: toSprint(closed.sprint, closed.sprint.done),
      rolledOver: closed.rolledOver.length,
      kept: closed.sprint.done.issues,
      moved: [...closed.rolledOver, ...closed.kept].flatMap(nameOf),
    } satisfies CloseSprintResult
  })

/**
 * The board's planned and active sprints and its latest closed ones with their totals, for anyone
 * who can see the organization. Forgejo must show the organization before an unknown board
 * answers BoardNotFound. The answer is the board at one moment: its sprints are read first, then
 * the board, which answers BoardNotFound once it is gone. The server deletes a closed sprint only
 * with its board and gives a deleted board's id to no other, so a board there after its sprints
 * were read was there when they were, and the answer lists every closed sprint it had then.
 */
export const listSprints = (
  token: AccessToken,
  query: { readonly org: string; readonly board: BoardId | null },
) =>
  Effect.gen(function* () {
    yield* requireOrgVisible(token, query.org)
    const id = query.board
    if (id === null) return yield* new BoardNotFound()
    const { open, closed } = yield* PlanStore.use((store) =>
      store.boardSprints(query.org, id, MAX_SPRINT_HISTORY),
    )
    if (id !== DEFAULT_BOARD) {
      const stored = yield* BoardStore.use((boards) => boards.find(query.org, id))
      if (stored === undefined) return yield* new BoardNotFound()
    }
    return {
      sprints: open.map((sprint) => toSprint(sprint)),
      closed: closed.map((sprint) => toSprint(sprint, sprint.done)),
    } satisfies BoardSprintList
  })
