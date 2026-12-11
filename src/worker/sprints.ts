import { Effect, Schema } from "effect"
import type {
  CreateSprintRequest,
  SprintResult,
  SprintVersionRequest,
  UpdateSprintRequest,
} from "../shared/api.ts"
import { parseName, requireVisibleMember } from "./board.ts"
import { parseBoardId } from "./board-store.ts"
import { BoardNotFound, BoardRequestInvalid } from "./errors.ts"
import type { AccessToken } from "./forgejo/client.ts"
import { PlanStore, type SprintFields, SprintIdNumber, type SprintRecord } from "./plan-store.ts"

// The sprint endpoints, as boards.ts is for boards: validation, membership, and one PlanStore
// write, whose statement decides. They read no issue, so they make no Forgejo read but the
// organization's and the user's memberships.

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

/**
 * Deletes a planned or active sprint at the version the member read; its issues return to the
 * backlog with their ranks.
 */
export const deleteSprint = (token: AccessToken, login: string, request: SprintVersionRequest) =>
  Effect.gen(function* () {
    const org = yield* plannedBy(token, request)
    const store = yield* PlanStore
    yield* store.deleteSprint(org, named(request), login)
    return {}
  })
