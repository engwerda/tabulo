import { Effect, Result } from "effect"
import {
  describeForgejoError,
  FORGEJO_READ_ERRORS,
  type ForgejoError,
  type ForgejoUnauthorized,
} from "./errors.ts"
import {
  type AccessToken,
  ForgejoClient,
  type IssueListingRead,
  type IssuesRead,
  type PageBudget,
} from "./forgejo/client.ts"
import type { ForgejoRepo, ForgejoRepoIssue } from "./forgejo/schemas.ts"

// Each repository needs three Forgejo reads at once; Workers allow six open connections.
const REPO_CONCURRENCY = 2

/** What one repository of a board answers: its issues, a named failure, or nothing to name. */
export type RepoIssues =
  | {
      readonly _tag: "Loaded"
      readonly repo: ForgejoRepo
      /** Every open issue, then every closed issue updated since `closedSince`, each once. */
      readonly issues: ReadonlyArray<ForgejoRepoIssue>
    }
  | {
      readonly _tag: "Failed"
      readonly name: string
      readonly message: string
      /** Whether it failed because a listing needs more than 100 pages, or more than `pool`. */
      readonly cutShort: boolean
      /**
       * Whether Forgejo denied a listing (403 or 404) of a repository whose own read answered, as
       * for a team without the issues unit: the user cannot read its issues.
       */
      readonly denied: boolean
    }
  | { readonly _tag: "Unreadable" }

type RepoRead =
  | RepoIssues
  /** A repository whose own read answered but whose listings failed. */
  | {
      readonly _tag: "ListingFailed"
      readonly repo: ForgejoRepo
      readonly message: string
      readonly cutShort: boolean
      readonly denied: boolean
    }
  | { readonly _tag: "AccessUnknown"; readonly name: string; readonly message: string }
  /** A repository whose issues changed while its listings were read. */
  | { readonly _tag: "Changed"; readonly repo: ForgejoRepo }
  /**
   * A repository whose own read answered under the name, but whose listings or issue reads then
   * answered another repository: a rename moved the name while it was read. The name is unreadable,
   * and the repository counts as one it answered.
   */
  | { readonly _tag: "NameMoved"; readonly repo: ForgejoRepo }

/** A read that a second read no longer waits on. */
type SettledRead = Exclude<RepoRead, { readonly _tag: "Changed" }>

const NO_ISSUES: IssueListingRead = { items: [], complete: true, changed: false }

const TOO_MANY_OPEN = "Too many open issues for Tabulo to read in one request"
const TOO_MANY_CLOSED = "Too many recently closed issues for Tabulo to read in one request"
const NO_PAGES_LEFT = "Tabulo had no Forgejo requests left to read this repository's issues"
const KEPT_CHANGING = "The repository's issues changed while Tabulo read them"

/**
 * Each issue of the two listings once: one that closes or reopens between them is in both, and
 * the representation Forgejo updated last is the newer. Forgejo keeps the update time to the
 * second, so two representations of one second in different states name no newer one: `reread`
 * reads such an issue once more, and its answer decides. Each reread takes a page of `pool` when
 * given; undefined when it has too few left, as for a listing cut short.
 */
const eachOnce = <E>(
  issues: ReadonlyArray<ForgejoRepoIssue>,
  reread: (number: number) => Effect.Effect<ForgejoRepoIssue, E>,
  pool: PageBudget | undefined,
): Effect.Effect<ReadonlyArray<ForgejoRepoIssue> | undefined, E> => {
  const byNumber = new Map<number, ForgejoRepoIssue>()
  const tied = new Set<number>()
  for (const issue of issues) {
    const seen = byNumber.get(issue.number)
    const newer =
      seen === undefined ? 1 : Date.parse(issue.updated_at) - Date.parse(seen.updated_at)
    if (newer === 0 && seen !== undefined && seen.state !== issue.state) tied.add(issue.number)
    else if (newer >= 0) {
      byNumber.set(issue.number, issue)
      tied.delete(issue.number)
    }
  }
  if (pool !== undefined) {
    if (pool.remaining < tied.size) return Effect.succeed(undefined)
    pool.remaining -= tied.size
  }
  return Effect.forEach(tied, reread, { concurrency: 1 }).pipe(
    Effect.map((fresh) => {
      for (const issue of fresh) byNumber.set(issue.number, issue)
      return [...byNumber.values()]
    }),
  )
}

/** Whether Forgejo refused a read as one the user may not make, rather than failing it. */
const isDenial = (failure: ForgejoError) =>
  failure._tag === "ForgejoNotFound" || failure._tag === "ForgejoForbidden"

const isIssueOf = (repo: ForgejoRepo, issue: ForgejoRepoIssue) =>
  issue.repository.id === repo.id &&
  issue.repository.full_name.toLowerCase() === repo.full_name.toLowerCase()

/**
 * Reads each repository of a board as the user, in the order given. `closedSince` null reads
 * only open issues. `listed` is the organization's repository listing when the caller has read it
 * already; otherwise it is read only when a repository's own read leaves its access unknown. The
 * listings' pages come from `pool` when given, besides the 100 each may take, and so does each
 * read of an issue whose two listings disagree in the same second (`eachOnce`).
 */
export const readBoardRepos = (
  token: AccessToken,
  org: string,
  repos: ReadonlyArray<string>,
  closedSince: string | null,
  listed?: ReadonlyArray<ForgejoRepo>,
  pool?: PageBudget,
) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient

    /** Reads a repository's own read, unless `known` is it already, and its two listings. */
    const readRepo = (
      name: string,
      known?: ForgejoRepo,
    ): Effect.Effect<RepoRead, ForgejoUnauthorized> => {
      const ref = { owner: org, name }
      return Effect.suspend(() => {
        // Each run is a read of its own, whose two listings both end once either sees a change.
        const read: IssuesRead = { changed: false }
        return Effect.all(
          [
            known === undefined ? forgejo.repo(token, ref) : Effect.succeed(known),
            forgejo.repoIssues(token, ref, { state: "open" }, read, pool),
            closedSince === null
              ? Effect.succeed(NO_ISSUES)
              : forgejo.repoIssues(
                  token,
                  ref,
                  { state: "closed", updatedSince: closedSince },
                  read,
                  pool,
                ),
          ],
          { concurrency: "unbounded", mode: "result" },
        )
      }).pipe(
        Effect.flatMap(([repo, open, closed]): Effect.Effect<RepoRead, ForgejoUnauthorized> => {
          // A refused token refreshes, whichever read failed first.
          const outcomes: ReadonlyArray<Result.Result<unknown, ForgejoError>> = [repo, open, closed]
          for (const read of outcomes) {
            if (Result.isFailure(read) && read.failure._tag === "ForgejoUnauthorized") {
              return Effect.fail(read.failure)
            }
          }
          // Forgejo answers a renamed or transferred repository's old path with the repository it
          // is now, which the stored name no longer names.
          if (Result.isSuccess(repo) && repo.success.full_name.toLowerCase() !== `${org}/${name}`) {
            return Effect.succeed({ _tag: "Unreadable" })
          }
          const reads = Result.all([repo, open, closed])
          if (Result.isSuccess(reads)) {
            const [forgejoRepo, openIssues, closedIssues] = reads.success
            const issues = [...openIssues.items, ...closedIssues.items]
            // A listing read after a rename lists the issues of whichever repository holds the
            // name by then, which the repository's own read does not describe.
            if (issues.some((issue) => !isIssueOf(forgejoRepo, issue))) {
              return Effect.succeed({ _tag: "NameMoved", repo: forgejoRepo })
            }
            // Part of a repository's issues would show its others as moved or closed on every
            // page, so a repository whose listing needs more than 100 pages fails on its own.
            if (!openIssues.complete || !closedIssues.complete) {
              return Effect.succeed({
                _tag: "ListingFailed",
                repo: forgejoRepo,
                message: openIssues.complete ? TOO_MANY_CLOSED : TOO_MANY_OPEN,
                cutShort: true,
                denied: false,
              })
            }
            // An issue that closed or reopened while a listing's pages were read moved another
            // past a page's edge, and may itself be in neither listing.
            if (openIssues.changed || closedIssues.changed) {
              return Effect.succeed({ _tag: "Changed", repo: forgejoRepo })
            }
            // A read of an issue that fails fails the listing, as a listing that fails does.
            return eachOnce(issues, (number) => forgejo.issue(token, ref, number), pool).pipe(
              Effect.map((each): RepoRead => {
                if (each === undefined) {
                  return {
                    _tag: "ListingFailed",
                    repo: forgejoRepo,
                    message: NO_PAGES_LEFT,
                    cutShort: true,
                    denied: false,
                  }
                }
                return each.some((issue) => !isIssueOf(forgejoRepo, issue))
                  ? { _tag: "NameMoved", repo: forgejoRepo }
                  : { _tag: "Loaded", repo: forgejoRepo, issues: each }
              }),
              Effect.catchTag(FORGEJO_READ_ERRORS, (failure) =>
                Effect.sync((): RepoRead => {
                  console.warn(`Board repository ${org}/${name} failed`, failure)
                  return {
                    _tag: "ListingFailed",
                    repo: forgejoRepo,
                    message: describeForgejoError(failure),
                    cutShort: false,
                    denied: false,
                  }
                }),
              ),
            )
          }
          const failure = reads.failure
          // A 404 or 403 on the repository's own read means the user cannot read it. A listing
          // refused after that read succeeded, as for a team without the issues unit, is a named
          // failure, which says that Forgejo denied it.
          if (Result.isFailure(repo) && isDenial(repo.failure)) {
            return Effect.succeed({ _tag: "Unreadable" })
          }
          const denied = [open, closed].some(
            (read) => Result.isFailure(read) && isDenial(read.failure),
          )
          return Effect.sync((): RepoRead => {
            console.warn(`Board repository ${org}/${name} failed`, failure)
            const message = describeForgejoError(failure)
            return Result.isSuccess(repo)
              ? { _tag: "ListingFailed", repo: repo.success, message, cutShort: false, denied }
              : { _tag: "AccessUnknown", name, message }
          })
        }),
      )
    }

    const firstReads = yield* Effect.forEach(repos, (name) => readRepo(name), {
      concurrency: REPO_CONCURRENCY,
    })
    // The organization's listing shows only repositories the user can read. One listing serves
    // every unknown repository. When it fails, the read fails: counting them unreadable would let
    // a save drop a repository the user can read.
    const visible =
      listed ??
      (firstReads.some((read) => read._tag === "AccessUnknown")
        ? yield* forgejo.orgRepos(token, org)
        : [])
    // A rename between two repositories' reads can give both names the same repository, and
    // neither name can then be trusted. A second read keeps its repository's first, so the first
    // reads hold every repository a name answered.
    const readIds = firstReads.flatMap((read) => ("repo" in read ? [read.repo.id] : []))
    const shared = new Set(readIds.filter((id, index) => readIds.indexOf(id) !== index))
    // The listings of a repository whose issues changed while they were read are read again once,
    // after every other read, so the second read cannot take the requests those need, and fail on
    // their own if they change again or cannot be read. Their repository's own read stands. One
    // that another name answered too is left out without a second read.
    const reads = yield* Effect.forEach(
      firstReads,
      (read, index) =>
        read._tag !== "Changed"
          ? Effect.succeed(read)
          : shared.has(read.repo.id)
            ? Effect.succeed<SettledRead>({ _tag: "Unreadable" })
            : readRepo(repos[index] ?? read.repo.name, read.repo).pipe(
                Effect.map(
                  (again): SettledRead =>
                    again._tag === "Changed"
                      ? {
                          _tag: "ListingFailed",
                          repo: again.repo,
                          message: KEPT_CHANGING,
                          cutShort: false,
                          denied: false,
                        }
                      : again,
                ),
              ),
      { concurrency: REPO_CONCURRENCY },
    )
    return reads.map((read): RepoIssues => {
      if (read._tag === "NameMoved") return { _tag: "Unreadable" }
      if ((read._tag === "Loaded" || read._tag === "ListingFailed") && shared.has(read.repo.id)) {
        return { _tag: "Unreadable" }
      }
      if (read._tag === "ListingFailed") {
        return {
          _tag: "Failed",
          name: read.repo.name,
          message: read.message,
          cutShort: read.cutShort,
          denied: read.denied,
        }
      }
      if (read._tag !== "AccessUnknown") return read
      const shown = visible.find((repo) => repo.name.toLowerCase() === read.name)
      return shown === undefined
        ? { _tag: "Unreadable" }
        : {
            _tag: "Failed",
            name: shown.name,
            message: read.message,
            cutShort: false,
            denied: false,
          }
    })
  })
