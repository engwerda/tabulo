import { Effect, Schema } from "effect"
import type {
  CreateEpicRequest,
  DeleteEpicRequest,
  EpicResult,
  OpenEpics,
  UpdateEpicRequest,
} from "../shared/api.ts"
import { parseName, requireOrgVisible, requireVisibleMember } from "./board.ts"
import type { AccessToken } from "./forgejo/client.ts"
import { EpicIdNumber, type EpicRecord, PlanStore } from "./plan-store.ts"

// The epic endpoints, as sprints.ts is for sprints: validation, membership, and one PlanStore
// write, whose statement decides the version, the state, and the limit of open epics. An epic is
// a record of its organization, so they read nothing of Forgejo but the organization and the
// user's memberships.

/** The organization an epic write names, once the user is known to be its member. */
const epicsOf = (token: AccessToken, request: { readonly org: string }) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    yield* requireVisibleMember(token, org, `Only members of ${org} can change its epics`)
    return org
  })

const toEpicId = Schema.decodeUnknownSync(EpicIdNumber)

/** The epic and version a write names; the schema holds both to whole numbers from 1. */
const named = (request: { readonly epic: number; readonly version: number }) => ({
  id: toEpicId(request.epic),
  version: request.version,
})

const answer = (epic: EpicRecord): EpicResult => ({ epic })

/** Adds an open epic to the organization the request names. */
export const createEpic = (token: AccessToken, login: string, request: CreateEpicRequest) =>
  Effect.gen(function* () {
    const org = yield* epicsOf(token, request)
    return answer(yield* PlanStore.use((store) => store.createEpic(org, request.title, login)))
  })

/** Renames, closes, or reopens an epic at the version the member read. */
export const updateEpic = (token: AccessToken, login: string, request: UpdateEpicRequest) =>
  Effect.gen(function* () {
    const org = yield* epicsOf(token, request)
    const fields = { title: request.title, state: request.state }
    return answer(
      yield* PlanStore.use((store) => store.updateEpic(org, named(request), fields, login)),
    )
  })

/** Deletes an epic at the version the member read; its issues keep the rest of their plans. */
export const deleteEpic = (token: AccessToken, login: string, request: DeleteEpicRequest) =>
  Effect.gen(function* () {
    const org = yield* epicsOf(token, request)
    yield* PlanStore.use((store) => store.deleteEpic(org, named(request), login))
    return {}
  })

/** Titles as people read them: case and accents aside. */
const byTitle = new Intl.Collator("en", { sensitivity: "base" }).compare

/**
 * The organization's open epics by title, then by id, for anyone who can see the organization.
 */
export const listOpenEpics = (token: AccessToken, query: { readonly org: string | undefined }) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", query.org)
    yield* requireOrgVisible(token, org)
    const epics = yield* PlanStore.use((store) => store.openEpics(org))
    return {
      epics: epics.toSorted((a, b) => byTitle(a.title, b.title) || a.id - b.id),
    } satisfies OpenEpics
  })
