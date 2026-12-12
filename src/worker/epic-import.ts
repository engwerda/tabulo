import { Effect, Schema } from "effect"
import { generateNKeysBetween } from "fractional-indexing"
import {
  type Epic,
  type Epics,
  EpicTitle,
  type ImportEpicsPreview,
  type ImportEpicsRequest,
  type ImportEpicsResult,
  MAX_EPIC_TITLE,
} from "../shared/api.ts"
import { rankSuffix } from "../shared/card-order.ts"
import { parseName, requireVisibleMember } from "./board.ts"
import {
  EpicImportIncomplete,
  EpicImportReposUnavailable,
  FORGEJO_READ_ERRORS,
  type ForgejoError,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type PageBudget, type RepoRef } from "./forgejo/client.ts"
import type { ForgejoRepo } from "./forgejo/schemas.ts"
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

/** A repository's path, `owner/name`, as Forgejo matches it: ignoring case. */
const pathOf = ({ owner, name }: RepoRef) => `${owner}/${name}`.toLowerCase()

/**
 * The Forgejo client, keeping what every read answered of each issue, by its address
 * (`html_url`), whether each repository it read is private, by id, and the repositories whose
 * reads Forgejo answered 403 or 404, by path. loadEpics builds an epic and each child from one
 * answer and keeps its address, so the repository id that came with that answer names the very
 * issue it parsed, whatever was renamed meanwhile.
 */
const keepingAnswers = (forgejo: ForgejoClient["Service"]) => {
  const issues = new Map<string, Array<Answer>>()
  const repos = new Map<number, boolean>()
  const sources = new Map<string, ForgejoRepo>()
  const refused = new Set<string>()
  const refusing = <A>(ref: RepoRef, read: Effect.Effect<A, ForgejoError>) =>
    Effect.tapErrorTag(read, ["ForgejoForbidden", "ForgejoNotFound"], () =>
      Effect.sync(() => refused.add(pathOf(ref))),
    )
  const keep = (
    answered: ReadonlyArray<{
      readonly html_url: string
      readonly number: number
      readonly state: "open" | "closed"
      readonly closed_at: string | null
      readonly repository: { readonly id: number }
    }>,
  ) =>
    Effect.sync(() => {
      for (const { html_url, number, state, closed_at, repository } of answered) {
        const answer = { repoId: repository.id, number, state, closedAt: closed_at }
        issues.set(html_url, [...(issues.get(html_url) ?? []), answer])
      }
    })
  const client: ForgejoClient["Service"] = {
    ...forgejo,
    repo: (token, ref) =>
      Effect.tap(refusing(ref, forgejo.repo(token, ref)), (repo) =>
        Effect.sync(() => {
          repos.set(repo.id, repo.private)
          if (!sources.has(pathOf(ref))) sources.set(pathOf(ref), repo)
        }),
      ),
    repoEpicIssues: (token, ref, listing, budget) =>
      Effect.tap(refusing(ref, forgejo.repoEpicIssues(token, ref, listing, budget)), ({ items }) =>
        keep(items),
      ),
    referencingIssues: (token, ref, number, budget) =>
      Effect.tap(forgejo.referencingIssues(token, ref, number, budget), ({ items }) => keep(items)),
    issue: (token, ref, number) =>
      Effect.tap(forgejo.issue(token, ref, number), (issue) => keep([issue])),
  }
  /**
   * The issue at `url` and when it closed, as the reads answered it. It fails when two answers
   * gave the address different repositories, because a name changed hands between them.
   */
  const issueAt = (url: string) => {
    const answers = issues.get(url) ?? []
    const [answer] = answers
    if (answer === undefined) return Effect.fail(new EpicImportIncomplete({ reason: "unread" }))
    if (answers.some(({ repoId }) => repoId !== answer.repoId)) {
      return Effect.fail(new EpicImportIncomplete({ reason: "renamed" }))
    }
    const closed = answers.flatMap(({ state, closedAt }) =>
      state === "closed" && closedAt !== null ? [Date.parse(closedAt)] : [],
    )
    return Effect.succeed({
      issue: { repoId: toRepoId(answer.repoId), number: answer.number } satisfies PlanIssue,
      closedAt: closed.length === 0 ? null : Math.max(...closed),
    })
  }
  return {
    client,
    issueAt,
    isPrivate: (issue: PlanIssue) => repos.get(issue.repoId) ?? true,
    /** Whether Forgejo answered a read of the repository 403 or 404. */
    refused: (ref: RepoRef) => refused.has(pathOf(ref)),
    /** Whether Forgejo answered the repository with one of another owner: it moved there. */
    moved: (ref: RepoRef) => {
      const answered = sources.get(pathOf(ref))?.full_name.toLowerCase()
      return answered !== undefined && !answered.startsWith(`${ref.owner.toLowerCase()}/`)
    },
  }
}

/** Whether the detector read everything its answer depends on. */
const readWhole = ({ failedRepos, incomplete }: Epics) =>
  failedRepos.length === 0 &&
  incomplete.listings.length === 0 &&
  incomplete.children === 0 &&
  incomplete.backlinks.length === 0

/** The order in which epics take the children they list: open first, then updated last. */
const byImportOrder = (a: Epic, b: Epic) =>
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
 * the import's order. With `dryRun` it writes nothing and answers the epics an import would add
 * now. Every Forgejo read and the rank read come before the one D1 batch.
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
    const parsed = yield* loadEpics(token, { org, repos: [...repos] }, pool).pipe(
      Effect.provideService(ForgejoClient, reads.client),
      // A refused sign-in still fails as itself, so the route refreshes the token and retries.
      Effect.catchTag([...FORGEJO_READ_ERRORS, "PageBudgetExhausted"], () =>
        Effect.fail(new EpicImportIncomplete({ reason: "unread" })),
      ),
    )
    // A repository Forgejo does not show the user fails again on a retry, and one moved to another
    // organization resolves its epics' short references there, not in org. Only the member can
    // change what the import names.
    const unreadable = parsed.failedRepos.flatMap(({ repo: name }) =>
      reads.refused({ owner: org, name }) ? [name] : [],
    )
    const moved = [...repos].filter((name) => reads.moved({ owner: org, name }))
    if (unreadable.length > 0 || moved.length > 0) {
      return yield* new EpicImportReposUnavailable({ org, unreadable, moved })
    }
    if (!readWhole(parsed)) return yield* new EpicImportIncomplete({ reason: "unread" })
    const epics: Array<ImportedEpic & { readonly private: boolean }> = []
    const issues: Array<{ readonly issue: PlanIssue; readonly epic: PlanIssue }> = []
    const skipped = { pulls: 0, unavailable: 0, claimed: 0 }
    const taken = new Set<string>()
    for (const epic of parsed.epics.toSorted(byImportOrder)) {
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
        if (child._tag === "Unavailable") skipped.unavailable += 1
        else if (child.kind === "pull") skipped.pulls += 1
        else {
          const { issue } = yield* reads.issueAt(child.url)
          const key = planKey(issue)
          if (listed.has(key)) continue
          listed.add(key)
          if (taken.has(key)) skipped.claimed += 1
          else {
            taken.add(key)
            issues.push({ issue, epic: own.issue })
          }
        }
      }
    }
    const store = yield* PlanStore
    if (request.dryRun) {
      const fresh = yield* store.newEpics(org, epics)
      return {
        preview: fresh.map(({ title, private: hidden }) => ({ title, private: hidden })),
      } satisfies ImportEpicsPreview
    }
    const [first] = issues
    const last = first === undefined ? null : yield* store.neighbourRank(org, first.issue, "last")
    const keys = generateNKeysBetween(last, null, issues.length)
    const outcome = yield* store.importEpics(
      org,
      epics,
      issues.map((entry, index) => ({
        ...entry,
        rank: `${keys[index]}${rankSuffix(entry.issue)}`,
      })),
      login,
    )
    return {
      epics: outcome.epics,
      issues: outcome.issues,
      skipped: { ...skipped, claimed: skipped.claimed + outcome.claimed, full: outcome.full },
    } satisfies ImportEpicsResult
  })
