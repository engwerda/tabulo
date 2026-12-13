import { Effect, Schema } from "effect"
import { generateNKeysBetween } from "fractional-indexing"
import {
  EpicTitle,
  type ImportEpicsPreview,
  type ImportEpicsRequest,
  type ImportEpicsResult,
  MAX_EPIC_TITLE,
  type ParsedEpic,
  type ParsedEpicChild,
  type ParsedEpics,
} from "../shared/api.ts"
import { rankSuffix } from "../shared/card-order.ts"
import { cardIssue, cardKey, parseName, requireVisibleMember } from "./board.ts"
import {
  EpicImportIncomplete,
  EpicImportReposUnavailable,
  FORGEJO_READ_ERRORS,
  type ForgejoError,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type PageBudget, type RepoRef } from "./forgejo/client.ts"
import { loadEpics } from "./parsed-epics.ts"
import { type ImportedEpic, type PlanIssue, PlanStore, planKey, toRepoId } from "./plan-store.ts"

// The one-time import of parsed epics (design section 6, step 2), which #29 deletes with the
// parser. It runs the detector, loadEpics, unchanged and as the user, then writes what it found
// with one PlanStore batch, whose statements decide what is added.

/** An issue as one read answered it. */
type Answer = {
  readonly repoId: number
  readonly number: number
  readonly state: "open" | "closed"
  readonly closedAt: string | null
}

/** An issue as Forgejo answers it, with the repository it answered for. */
type IssueAnswer = {
  readonly html_url: string
  readonly number: number
  readonly state: "open" | "closed"
  readonly closed_at: string | null
  readonly repository: { readonly id: number; readonly full_name: string }
}

/** How many of the import's own reads run at once, as the detector's do. */
const READ_CONCURRENCY = 4

/**
 * What the import read of a child: the address and kind of the issue Forgejo answered, that
 * Forgejo answered 403 or 404, or nothing, since no page was left to look it up.
 */
type ChildRead =
  | { readonly _tag: "Read"; readonly url: string; readonly kind: "issue" | "pull" }
  | { readonly _tag: "Unavailable" }
  | { readonly _tag: "Unread" }

const UNAVAILABLE: ChildRead = { _tag: "Unavailable" }
const UNREAD: ChildRead = { _tag: "Unread" }

/** A repository's path, `owner/name`, as Forgejo matches it: ignoring case. */
const pathOf = ({ owner, name }: RepoRef) => `${owner}/${name}`.toLowerCase()

/**
 * The Forgejo client, keeping what every read answered: each issue by its address (`html_url`),
 * whether each repository is private by id, and by path the repository each read answered for,
 * the repositories whose timelines it read, and the paths of requested repositories, the only ones
 * it reads as repositories and lists, that Forgejo answered 403 or 404 for, or with another owner.
 * loadEpics builds an epic and each child from one answer and keeps its address, so the repository
 * id that came with that answer names the very issue it parsed. A path that two answers give
 * different ids changed hands while the import read, so a read by that path may have read another
 * repository than the one the others did.
 */
const keepingAnswers = (forgejo: ForgejoClient["Service"]) => {
  const issues = new Map<string, Array<Answer>>()
  const repos = new Map<number, boolean>()
  const ids = new Map<string, number>()
  let renamed = false
  const timelines = new Map<string, RepoRef>()
  const looked = new Set<string>()
  const refused = new Set<string>()
  const moved = new Set<string>()
  const named = (path: string, id: number) => {
    const known = ids.get(path.toLowerCase())
    if (known === undefined) ids.set(path.toLowerCase(), id)
    else if (known !== id) renamed = true
  }
  /** Keeps `ref`'s path as moved when `fullName`, which a read by it answered, has another owner. */
  const owned = (ref: RepoRef, fullName: string) => {
    if (!fullName.toLowerCase().startsWith(`${ref.owner.toLowerCase()}/`)) moved.add(pathOf(ref))
  }
  const refusing = <A>(ref: RepoRef, read: Effect.Effect<A, ForgejoError>) =>
    Effect.tapErrorTag(read, ["ForgejoForbidden", "ForgejoNotFound"], () =>
      Effect.sync(() => refused.add(pathOf(ref))),
    )
  /** Keeps `answered`, which a read by `ref` answered, or of other repositories with null. */
  const keep = (ref: RepoRef | null, answered: ReadonlyArray<IssueAnswer>) =>
    Effect.sync(() => {
      for (const { html_url, number, state, closed_at, repository } of answered) {
        if (ref !== null) named(pathOf(ref), repository.id)
        named(repository.full_name, repository.id)
        const answer = { repoId: repository.id, number, state, closedAt: closed_at }
        issues.set(html_url, [...(issues.get(html_url) ?? []), answer])
      }
    })
  const client: ForgejoClient["Service"] = {
    ...forgejo,
    repo: (token, ref) =>
      Effect.tap(refusing(ref, forgejo.repo(token, ref)), (repo) =>
        Effect.sync(() => {
          named(pathOf(ref), repo.id)
          named(repo.full_name, repo.id)
          owned(ref, repo.full_name)
          repos.set(repo.id, repo.private)
        }),
      ),
    repoEpicIssues: (token, ref, listing, budget) =>
      Effect.tap(refusing(ref, forgejo.repoEpicIssues(token, ref, listing, budget)), ({ items }) =>
        Effect.andThen(
          Effect.sync(() => {
            for (const { repository } of items) owned(ref, repository.full_name)
          }),
          keep(ref, items),
        ),
      ),
    referencingIssues: (token, ref, number, budget) =>
      Effect.tap(forgejo.referencingIssues(token, ref, number, budget), ({ items }) =>
        Effect.andThen(
          Effect.sync(() => timelines.set(pathOf(ref), ref)),
          keep(null, items),
        ),
      ),
    issue: (token, ref, number) =>
      Effect.andThen(
        Effect.sync(() => looked.add(cardKey(ref.owner, ref.name, number))),
        Effect.tap(forgejo.issue(token, ref, number), (issue) => keep(ref, [issue])),
      ),
  }
  /** The issue at `url` and when it closed, as the reads answered it. */
  const issueAt = (url: string) => {
    const answers = issues.get(url) ?? []
    const [answer] = answers
    if (answer === undefined) return Effect.fail(new EpicImportIncomplete({ reason: "unread" }))
    const closed = answers.flatMap(({ state, closedAt }) =>
      state === "closed" && closedAt !== null ? [Date.parse(closedAt)] : [],
    )
    return Effect.succeed({
      issue: { repoId: toRepoId(answer.repoId), number: answer.number } satisfies PlanIssue,
      closedAt: closed.length === 0 ? null : Math.max(...closed),
    })
  }
  /** Whether `paths` holds `ref`'s path, or another path the answers gave its repository's id. */
  const byRepository = (paths: ReadonlySet<string>) => (ref: RepoRef) => {
    const id = ids.get(pathOf(ref))
    return [...paths].some(
      (path) => path === pathOf(ref) || (id !== undefined && ids.get(path) === id),
    )
  }
  /**
   * Reads each repository whose timelines the import read once more, since a timeline's answer
   * does not say which repository it came from. These are requested repositories, at most one read
   * each, so like each repository's own read they take no page of the pool, and no lookup can
   * spend what they need. Fails when a path named two repositories in the import's answers: a
   * name changed hands while it read.
   */
  const settle = (token: AccessToken) =>
    Effect.gen(function* () {
      yield* Effect.forEach(timelines.values(), (ref) => client.repo(token, ref), {
        concurrency: READ_CONCURRENCY,
        discard: true,
      }).pipe(
        Effect.catchTag(FORGEJO_READ_ERRORS, () =>
          Effect.fail(new EpicImportIncomplete({ reason: "unread" })),
        ),
      )
      if (renamed) return yield* new EpicImportIncomplete({ reason: "renamed" })
    })
  return {
    client,
    issueAt,
    settle,
    /** Whether a child of `ref`, a card key, was looked up. */
    looked: (ref: string) => looked.has(ref),
    isPrivate: (issue: PlanIssue) => repos.get(issue.repoId) ?? true,
    /** Whether Forgejo answered a read of the repository, by any of its paths, 403 or 404. */
    refused: byRepository(refused),
    /** Whether a read of the repository, by any of its paths, answered another owner: it moved. */
    moved: byRepository(moved),
  }
}

/**
 * How the import reads each child of `epics`: as the detector read it or, for a child the
 * detector had no lookup left for (it looks up at most 200, and shows the rest unavailable), by
 * its own lookup, from the pages the detector left. A child no page was left for is unread.
 */
const readChildren = (
  token: AccessToken,
  reads: ReturnType<typeof keepingAnswers>,
  epics: ReadonlyArray<ParsedEpic>,
  pool: PageBudget,
) =>
  Effect.gen(function* () {
    const unlooked = [
      ...new Set(
        epics.flatMap(({ children }) =>
          children.flatMap((child) =>
            child._tag === "Unavailable" && !reads.looked(child.ref) ? [child.ref] : [],
          ),
        ),
      ),
    ].map((ref) => ({ ref, named: cardIssue(ref) }))
    // Forgejo holds no repository or issue by a name or number a card key cannot hold, so such a
    // child is unavailable without a lookup, and takes no page.
    const lookups = unlooked
      .flatMap(({ ref, named }) => (named === undefined ? [] : [{ ref, ...named }]))
      .slice(0, pool.remaining)
    pool.remaining -= lookups.length
    const lookUp = (repo: RepoRef, number: number) =>
      reads.client.issue(token, repo, number).pipe(
        Effect.map(
          (issue): ChildRead => ({
            _tag: "Read",
            url: issue.html_url,
            kind: issue.pull_request == null ? "issue" : "pull",
          }),
        ),
        Effect.catchTag(FORGEJO_READ_ERRORS, (error) =>
          error._tag === "ForgejoForbidden" || error._tag === "ForgejoNotFound"
            ? Effect.succeed(UNAVAILABLE)
            : Effect.fail(new EpicImportIncomplete({ reason: "unread" })),
        ),
      )
    const lookedUp = new Map<string, ChildRead>([
      ...unlooked.flatMap(({ ref, named }) =>
        named === undefined ? [[ref, UNAVAILABLE] as const] : [],
      ),
      ...(yield* Effect.forEach(
        lookups,
        ({ ref, repo, number }) => Effect.map(lookUp(repo, number), (read) => [ref, read] as const),
        { concurrency: READ_CONCURRENCY },
      )),
    ])
    // A child the import did not look up is unavailable when the detector did, and else unread.
    return (child: ParsedEpicChild): ChildRead =>
      child._tag === "Issue"
        ? { _tag: "Read", url: child.url, kind: child.kind }
        : (lookedUp.get(child.ref) ?? (reads.looked(child.ref) ? UNAVAILABLE : UNREAD))
  })

/**
 * Whether the detector read every repository, listing, and timeline it needed. The children it
 * had no lookup left for, the import looks up itself.
 */
const readWhole = ({ failedRepos, incomplete }: ParsedEpics) =>
  failedRepos.length === 0 && incomplete.listings.length === 0 && incomplete.backlinks.length === 0

/** The order in which epics take the children they list: open first, then updated last. */
const byImportOrder = (a: ParsedEpic, b: ParsedEpic) =>
  Number(a.state !== "open") - Number(b.state !== "open") ||
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

const isEpicTitle = Schema.is(EpicTitle)
const toEpicTitle = Schema.decodeSync(EpicTitle)

/**
 * The title an imported epic gets, which the API's epic title rule takes, so a rename or close can
 * send it back: its issue's title when the rule takes it. Forgejo may hold a title the rule
 * refuses, one that begins or ends with a character JavaScript trims and Go keeps, such as U+FEFF,
 * or that has NUL, a lone surrogate, or more than 255 characters. That title drops its NULs, has
 * each lone surrogate replaced by U+FFFD, is trimmed, and keeps its first 255 characters, trimmed
 * again. A title left empty becomes the issue's key.
 */
const importedTitle = (title: string, key: string) => {
  const repaired = [
    ...title
      .replaceAll("\0", "")
      .replace(/\p{Cs}/gu, "�")
      .trim(),
  ]
    .slice(0, MAX_EPIC_TITLE)
    .join("")
    .trim()
  return toEpicTitle([title, repaired].find(isEpicTitle) ?? key)
}

/**
 * Runs the parsed epic detector as the user over the request's repositories and adds what it
 * finds: each epic that no epic describes yet, and each child to the first epic that lists it in
 * the import's order, as the batch decides. With `dryRun` it writes nothing and answers the epics
 * an import would add now. Every Forgejo read and the rank read come before the one D1 batch.
 */
export const importEpics = (
  token: AccessToken,
  login: string,
  request: ImportEpicsRequest,
  pool: PageBudget,
) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const repos = new Set(
      yield* Effect.forEach(request.repos, (name) => parseName("repository", name)),
    )
    yield* requireVisibleMember(token, org, `Only members of ${org} can import its epics`)
    const reads = keepingAnswers(yield* ForgejoClient)
    // A requested repository Forgejo does not show the user fails again on a retry, and one any
    // answer shows moved to another organization resolves its epics' short references there, not
    // in org. Only the member can change what the import names, so this refusal wins over a read
    // that failed or was cut short, which a retry may not repeat.
    const available = Effect.suspend(() => {
      const unreadable = [...repos].filter((name) => reads.refused({ owner: org, name }))
      const moved = [...repos].filter((name) => reads.moved({ owner: org, name }))
      return unreadable.length > 0 || moved.length > 0
        ? Effect.fail(new EpicImportReposUnavailable({ org, unreadable, moved }))
        : Effect.void
    })
    /** Runs `read`, then refuses the repositories known unavailable, whether or not it read all. */
    const naming = <A, E, R>(read: Effect.Effect<A, E | EpicImportIncomplete, R>) =>
      read.pipe(
        Effect.catchTag("EpicImportIncomplete", (incomplete) =>
          Effect.andThen(available, Effect.fail(incomplete)),
        ),
        Effect.tap(() => available),
      )
    const parsed = yield* loadEpics(token, { org, repos: [...repos] }, pool).pipe(
      Effect.provideService(ForgejoClient, reads.client),
      // A refused sign-in still fails as itself, so the route refreshes the token and retries.
      Effect.catchTag([...FORGEJO_READ_ERRORS, "PageBudgetExhausted"], () =>
        Effect.fail(new EpicImportIncomplete({ reason: "unread" })),
      ),
      naming,
    )
    if (!readWhole(parsed)) return yield* new EpicImportIncomplete({ reason: "unread" })
    const sorted = parsed.epics.toSorted(byImportOrder)
    const childRead = yield* readChildren(token, reads, sorted, pool)
    yield* naming(reads.settle(token))
    const epics: Array<ImportedEpic & { readonly private: boolean }> = []
    // Each issue once for every epic that lists it, and where each issue first appears.
    const issues: Array<{
      readonly issue: PlanIssue
      readonly epic: PlanIssue
      readonly at: number
    }> = []
    const firstAt = new Map<string, number>()
    const skipped = { pulls: 0, unavailable: 0, unread: 0 }
    for (const epic of sorted) {
      const own = yield* reads.issueAt(epic.url)
      // Two names of one repository list its epics twice.
      if (epics.some(({ issue }) => planKey(issue) === planKey(own.issue))) continue
      epics.push({
        issue: own.issue,
        title: importedTitle(epic.title, epic.key),
        state: epic.state,
        closedAt: epic.state === "closed" ? own.closedAt : null,
        private: reads.isPrivate(own.issue),
      })
      const listed = new Set<string>()
      for (const child of epic.children) {
        const read = childRead(child)
        if (read._tag === "Unavailable") skipped.unavailable += 1
        else if (read._tag === "Unread") skipped.unread += 1
        else {
          // Two names of one repository can list one issue or pull request twice.
          const { issue } = yield* reads.issueAt(read.url)
          const key = planKey(issue)
          if (listed.has(key)) continue
          listed.add(key)
          if (read.kind === "pull") skipped.pulls += 1
          else {
            const at = firstAt.get(key) ?? firstAt.size
            firstAt.set(key, at)
            issues.push({ issue, epic: own.issue, at })
          }
        }
      }
    }
    const store = yield* PlanStore
    if (request.dryRun) {
      const fresh = yield* store.newEpics(org, epics)
      return {
        preview: fresh.map(({ title, private: hidden }) => ({ title, private: hidden })),
        unread: skipped.unread,
      } satisfies ImportEpicsPreview
    }
    const [first] = issues
    const last = first === undefined ? null : yield* store.neighbourRank(org, first.issue, "last")
    const keys = generateNKeysBetween(last, null, firstAt.size)
    const outcome = yield* store.importEpics(
      org,
      epics,
      issues.map(({ issue, epic, at }) => ({
        issue,
        epic,
        rank: `${keys[at]}${rankSuffix(issue)}`,
      })),
      login,
    )
    return {
      epics: outcome.epics,
      issues: outcome.issues,
      skipped: { ...skipped, claimed: outcome.claimed, full: outcome.full },
    } satisfies ImportEpicsResult
  })
