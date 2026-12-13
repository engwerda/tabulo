import { Effect, Schema } from "effect"
import type {
  CreateEpicRequest,
  DeleteEpicRequest,
  Epic,
  EpicIssue,
  EpicLink,
  EpicResult,
  Epics,
  OpenEpics,
  UpdateEpicRequest,
} from "../shared/api.ts"
import { compareRanks } from "../shared/card-order.ts"
import {
  BoardConfig,
  boardLayout,
  cardAssignees,
  cardLabels,
  DONE,
  defaultPlan,
  doneWindowStart,
  parseName,
  readOrgLabels,
  requireOrgVisible,
  requireVisibleMember,
} from "./board.ts"
import { readBoardRepos } from "./board-read.ts"
import { describeForgejoError } from "./errors.ts"
import { type AccessToken, ForgejoClient, type PageBudget, type RepoRef } from "./forgejo/client.ts"
import type { ForgejoRepo, ForgejoRepoIssue } from "./forgejo/schemas.ts"
import {
  type EpicId,
  EpicIdNumber,
  type EpicMember,
  type EpicRecord,
  type PlanIssue,
  PlanStore,
  planKey,
  type ShownEpic,
} from "./plan-store.ts"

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

/** How many repositories the read lists, those that hold the most of the epics' issues first. */
const MAX_LISTED_REPOS = 20
/** How many issues outside the listings the read reads on their own at most, from the pool. */
const MAX_LOOKUPS = 200
/**
 * How many repositories the organization's listing does not name the read reads by their id at
 * most, each once, from the pool. Past them, their issues are unread.
 */
const MAX_REPO_LOOKUPS = 200
const LOOKUP_CONCURRENCY = 4

/** What the read learned of an issue. */
type IssueOutcome =
  | { readonly _tag: "Read"; readonly issue: ForgejoRepoIssue }
  /** The user cannot read it. */
  | { readonly _tag: "Unavailable" }
  /** Tabulo did not read it: past the limits, or a read that failed. */
  | { readonly _tag: "Unread" }

const UNAVAILABLE: IssueOutcome = { _tag: "Unavailable" }
const UNREAD: IssueOutcome = { _tag: "Unread" }

/** Where the read finds a repository's issues, by its Forgejo id. */
type RepoPlace =
  | {
      readonly _tag: "Listed"
      readonly ref: RepoRef
      readonly issues: ReadonlyMap<number, ForgejoRepoIssue>
    }
  /** A repository the user can read by this name, whose issues are read on their own. */
  | { readonly _tag: "Named"; readonly ref: RepoRef }
  | { readonly _tag: "Unreadable" }
  /** A repository the organization's listing does not show, read by its id. */
  | { readonly _tag: "Unknown" }

const UNKNOWN: RepoPlace = { _tag: "Unknown" }

const refOf = (repo: ForgejoRepo): RepoRef => {
  const [owner = "", name = ""] = repo.full_name.split("/")
  return { owner, name }
}

/**
 * The epics the organization shows and their issues as the user reads them now. The epics, their
 * issues, and the issues' ranks and points come from one batch (`PlanStore.shownEpics`), read
 * with the default board's columns, the organization's labels and repositories, before any
 * issue. Of the 20 repositories that hold the most of the issues it lists the open issues and
 * those closed within the Done window, as a board does (`readBoardRepos`), and reads every other
 * issue alone, by the name its repository has now, a repository the organization's listing does
 * not show by its id first. Labels, listings, repositories read by id, and the issues read alone
 * take their pages from `pool`, in that order, which a retry after a refreshed token reads on from.
 * An issue never shows under a name whose read answers another repository.
 */
export const loadEpics = (
  token: AccessToken,
  query: { readonly org: string | undefined },
  pool: PageBudget,
) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", query.org)
    const settings = yield* BoardConfig
    const forgejo = yield* ForgejoClient
    const windowStart = yield* doneWindowStart
    const [, labels, orgRepos, columnPlan, shown] = yield* Effect.all(
      [
        requireOrgVisible(token, org),
        readOrgLabels(token, org, pool),
        forgejo.orgRepos(token, org),
        defaultPlan(org),
        PlanStore.use((store) => store.shownEpics(org, windowStart)),
      ],
      { concurrency: "unbounded" },
    )
    // Hidden columns count too, so progress counts every issue.
    const layout = boardLayout(settings.statusScope, labels, {
      columns: columnPlan.columns,
      hidden: [],
    })

    const epics = shown.epics.toSorted((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
    const membersOf = new Map<EpicId, Array<EpicMember>>()
    for (const member of shown.issues) {
      const members = membersOf.get(member.epic)
      if (members === undefined) membersOf.set(member.epic, [member])
      else members.push(member)
    }
    // Each issue once, those of the epics changed last first, each epic's describing issue before
    // its issues: the order in which they take the reads alone.
    const wanted = new Map<string, PlanIssue>()
    const want = (issue: PlanIssue) => {
      if (!wanted.has(planKey(issue))) wanted.set(planKey(issue), issue)
    }
    for (const epic of epics) {
      if (epic.issue !== null) want(epic.issue)
      for (const member of membersOf.get(epic.id) ?? []) want(member)
    }

    const held = new Map<number, number>()
    for (const { repoId } of wanted.values()) held.set(repoId, (held.get(repoId) ?? 0) + 1)
    const inOrg = new Map(orgRepos.map((repo) => [repo.id, repo] as const))
    const toList = [...held]
      .flatMap(([id, count]) => {
        const repo = inOrg.get(id)
        return repo === undefined ? [] : [{ repo, count }]
      })
      .toSorted((a, b) => b.count - a.count || a.repo.id - b.repo.id)
      .slice(0, MAX_LISTED_REPOS)
      .map(({ repo }) => repo)
    const results = yield* readBoardRepos(
      token,
      org,
      toList.map((repo) => repo.name.toLowerCase()),
      new Date(windowStart).toISOString(),
      orgRepos,
      pool,
    )

    const places = new Map<number, RepoPlace>()
    for (const repo of orgRepos) places.set(repo.id, { _tag: "Named", ref: refOf(repo) })
    const failedRepos: Array<Epics["failedRepos"][number]> = []
    toList.forEach((repo, index) => {
      const result = results[index]
      if (result?._tag === "Failed" && result.denied) {
        // Forgejo denied the listing of a repository the user sees, as it denies each of its
        // issues: they are unavailable, and take no read alone, as for a hidden repository.
        places.set(repo.id, { _tag: "Unreadable" })
      } else if (result?._tag === "Failed") {
        failedRepos.push({ repo: result.name, message: result.message })
      } else if (result?._tag === "Loaded" && result.repo.id === repo.id) {
        places.set(repo.id, {
          _tag: "Listed",
          ref: refOf(result.repo),
          issues: new Map(result.issues.map((issue) => [issue.number, issue] as const)),
        })
      } else {
        // The name names another repository since the organization's listing, or none the user
        // can read: the repository is read by its id.
        places.set(repo.id, UNKNOWN)
      }
    })

    const placeOf = (repoId: number) => places.get(repoId) ?? UNKNOWN
    const listedIssue = (issue: PlanIssue) => {
      const place = placeOf(issue.repoId)
      return place._tag === "Listed" ? place.issues.get(issue.number) : undefined
    }

    const fromPool = <A, E, R>(read: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        pool.remaining -= 1
        return read
      })
    // The issues outside the listings, in the order the issues want them.
    const unlisted = [...wanted.values()].filter(
      (issue) => placeOf(issue.repoId)._tag !== "Unreadable" && listedIssue(issue) === undefined,
    )
    // Each repository of theirs the organization's listing does not name is read by its id once,
    // from the pool, before any issue takes a read: an issue of a repository the user cannot read
    // takes none.
    const byId = [
      ...new Set(
        unlisted.flatMap(({ repoId }) => (placeOf(repoId)._tag === "Unknown" ? [repoId] : [])),
      ),
    ].slice(0, Math.min(MAX_REPO_LOOKUPS, pool.remaining))
    const found = yield* Effect.forEach(
      byId,
      (id) =>
        fromPool(forgejo.repoById(token, id)).pipe(
          Effect.map((repo): RepoPlace => ({ _tag: "Named", ref: refOf(repo) })),
          Effect.catchTag(["ForgejoForbidden", "ForgejoNotFound"], () =>
            Effect.succeed<RepoPlace>({ _tag: "Unreadable" }),
          ),
          Effect.catchTag(
            ["ForgejoRequestFailed", "ForgejoUnreachable", "ForgejoDecodeFailed"],
            (failure) =>
              Effect.sync((): RepoPlace => {
                console.warn(`Epic repository ${id} failed`, failure)
                return UNKNOWN
              }),
          ),
          Effect.map((place) => [id, place] as const),
        ),
      { concurrency: LOOKUP_CONCURRENCY },
    )
    for (const [id, place] of found) places.set(id, place)

    // The issues of the repositories the user reads take the reads alone, in that order, as far
    // as the limits reach.
    const alone = unlisted
      .flatMap((issue) => {
        const place = placeOf(issue.repoId)
        return place._tag === "Named" || place._tag === "Listed" ? [{ issue, ref: place.ref }] : []
      })
      .slice(0, Math.min(MAX_LOOKUPS, pool.remaining))
    const readAlone = new Map(
      yield* Effect.forEach(
        alone,
        ({ issue, ref }) =>
          fromPool(forgejo.issue(token, ref, issue.number)).pipe(
            Effect.map((read): IssueOutcome => {
              // A rename since the repository's read gives its name to another repository.
              if (read.repository.id !== issue.repoId) return UNREAD
              return read.pull_request == null ? { _tag: "Read", issue: read } : UNAVAILABLE
            }),
            Effect.catchTag(["ForgejoForbidden", "ForgejoNotFound"], () =>
              Effect.succeed(UNAVAILABLE),
            ),
            Effect.catchTag(
              ["ForgejoRequestFailed", "ForgejoUnreachable", "ForgejoDecodeFailed"],
              (failure) =>
                Effect.sync(() => {
                  console.warn(`Epic issue ${describeForgejoError(failure)}`)
                  return UNREAD
                }),
            ),
            Effect.map((read) => [planKey(issue), read] as const),
          ),
        { concurrency: LOOKUP_CONCURRENCY },
      ),
    )

    const outcomeOf = (issue: PlanIssue): IssueOutcome => {
      const listed = listedIssue(issue)
      if (listed !== undefined) return { _tag: "Read", issue: listed }
      if (placeOf(issue.repoId)._tag === "Unreadable") return UNAVAILABLE
      return readAlone.get(planKey(issue)) ?? UNREAD
    }
    const readFields = (issue: ForgejoRepoIssue) => ({
      key: `${issue.repository.full_name}#${issue.number}`.toLowerCase(),
      repo: issue.repository.full_name,
      repoId: issue.repository.id,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      state: issue.state,
      column: layout.columnOf(issue),
      labels: cardLabels(layout, issue),
      assignees: cardAssignees(issue),
    })

    const toEpic = (epic: ShownEpic): Epic => {
      const issues = (membersOf.get(epic.id) ?? [])
        .map((member) => {
          const outcome = outcomeOf(member)
          const read = outcome._tag === "Read" ? readFields(outcome.issue) : null
          return { member, read }
        })
        .toSorted((a, b) =>
          compareRanks(
            { rank: a.member.rank, key: a.read?.key ?? "" },
            { rank: b.member.rank, key: b.read?.key ?? "" },
          ),
        )
      const byColumn: Record<string, number> = Object.fromEntries(
        layout.columns.map(({ key }) => [key, 0]),
      )
      let pointsDone = 0
      for (const { member, read } of issues) {
        if (read === null) continue
        byColumn[read.column] = (byColumn[read.column] ?? 0) + 1
        if (read.column === DONE.key) pointsDone += member.points ?? 0
      }
      const describing = epic.issue
      const link = describing === null ? null : outcomeOf(describing)
      return {
        id: epic.id,
        title: epic.title,
        state: epic.state,
        version: epic.version,
        updatedAt: new Date(epic.updatedAt).toISOString(),
        issue:
          describing === null || link === null
            ? null
            : link._tag === "Read"
              ? ({
                  _tag: "Issue",
                  ...readFields(link.issue),
                  points: describing.points,
                  epic: describing.epic,
                } satisfies EpicLink)
              : { _tag: "Unavailable" },
        progress: {
          total: issues.length,
          done: byColumn[DONE.key] ?? 0,
          byColumn,
          points: {
            total: issues.reduce((sum, { member }) => sum + (member.points ?? 0), 0),
            done: pointsDone,
          },
        },
        issues: issues.map(
          ({ member, read }): EpicIssue =>
            read === null
              ? { _tag: "Unavailable" }
              : { _tag: "Issue", ...read, points: member.points, rank: member.rank },
        ),
      }
    }

    return {
      org,
      closedSince: new Date(windowStart).toISOString(),
      closedDays: settings.doneDays,
      columns: layout.columns,
      epics: epics.map(toEpic),
      failedRepos,
      incomplete: {
        children: [...wanted.values()].filter((issue) => outcomeOf(issue)._tag === "Unread").length,
      },
    } satisfies Epics
  })
