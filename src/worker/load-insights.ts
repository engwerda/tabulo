import { Clock, Effect } from "effect"
import {
  type Activity,
  DEFAULT_INSIGHT_DAYS,
  INSIGHT_DAYS,
  type IncompleteListing,
  type InsightDays,
  type Insights,
} from "../shared/api.ts"
import { buildActivity } from "./activity.ts"
import { BoardConfig, parseReposQuery } from "./board.ts"
import {
  BoardRequestInvalid,
  describeForgejoError,
  FORGEJO_READ_ERRORS,
  type ForgejoUnauthorized,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type PageBudget, sharePages } from "./forgejo/client.ts"
import type { ForgejoInsightIssue, ForgejoInsightRepo } from "./forgejo/schemas.ts"
import { buildInsights, insightPeriods, type RepoActivity } from "./insights.ts"
import { isTimeZone } from "./time-zone.ts"

// Each repository needs three Forgejo reads at once; Workers allow six open connections.
const REPO_CONCURRENCY = 2
const READS_PER_REPO = 3
const MAX_TIME_ZONE_LENGTH = 64
const LISTINGS = ["open", "closed", "runs", "milestones"] as const
const REPLACED_WHILE_READ = "It was renamed or replaced while Tabulo read it; try again in a moment"

/** An IANA time zone from a request; UTC when the request names none. */
export const parseTimeZone = (value: string | undefined) =>
  value === undefined
    ? Effect.succeed("UTC")
    : value.length <= MAX_TIME_ZONE_LENGTH && isTimeZone(value)
      ? Effect.succeed(value)
      : Effect.fail(new BoardRequestInvalid({ message: "tz is not a known time zone" }))

const parseDays = (value: string | undefined) => {
  const days =
    value === undefined
      ? DEFAULT_INSIGHT_DAYS
      : INSIGHT_DAYS.find((allowed) => String(allowed) === value)
  return days === undefined
    ? Effect.fail(
        new BoardRequestInvalid({ message: `days must be one of ${INSIGHT_DAYS.join(", ")}` }),
      )
    : Effect.succeed(days)
}

const LOGIN = /^[A-Za-z0-9_.-]{1,40}$/

/** The login to narrow the numbers to; null for everyone. */
const parseUser = (value: string | undefined) =>
  value === undefined
    ? Effect.succeed(null)
    : LOGIN.test(value)
      ? Effect.succeed(value)
      : Effect.fail(new BoardRequestInvalid({ message: "user is not a Forgejo login" }))

export type InsightsQuery = {
  readonly org: string
  readonly repos: ReadonlyArray<string>
  readonly days: InsightDays
  readonly tz: string
  readonly user: string | null
}

export const parseInsightsQuery = (query: {
  readonly org: string | undefined
  readonly repos: string | undefined
  readonly days: string | undefined
  readonly tz: string | undefined
  readonly user: string | undefined
}) =>
  Effect.all({
    scope: parseReposQuery(query.org, query.repos),
    days: parseDays(query.days),
    tz: parseTimeZone(query.tz),
    user: parseUser(query.user),
  }).pipe(Effect.map(({ scope, days, tz, user }): InsightsQuery => ({ ...scope, days, tz, user })))

type RepoResult =
  | {
      readonly _tag: "Loaded"
      /** The chosen name Tabulo read it by. */
      readonly name: string
      /** The repository as its last read answered it, and its listings as Forgejo answered them. */
      readonly activity: RepoActivity
      readonly incomplete: ReadonlyArray<IncompleteListing["listing"]>
    }
  | { readonly _tag: "Failed"; readonly repo: string; readonly message: string }

/** The path's segments of an address. */
const segments = (address: string) => new URL(address).pathname.split("/").filter((part) => part)

/**
 * The number of the run whose page `url` opens, whatever follows it, as a job's page, or undefined.
 * Past Forgejo's own path, which `repo`'s address tells, a run's page is
 * `owner/name/actions/runs/<number>`, under whatever name it was read.
 */
const runNumber = (repo: ForgejoInsightRepo, url: string) => {
  if (!URL.canParse(url) || !URL.canParse(repo.html_url)) return undefined
  const base = segments(repo.html_url).slice(0, -2)
  const path = segments(url)
  if (base.some((part, index) => path[index] !== part)) return undefined
  const [, , actions, runs, number] = path.slice(base.length)
  return actions === "actions" && runs === "runs" && /^\d+$/.test(number ?? "") ? number : undefined
}

/**
 * Each loaded repository as the last read of it to answer, in any chosen name, a failed one's
 * included, answered it, and its issues' and runs' pages at that read's address: a rename keeps the
 * id, and leaves the reads before it with an old name, which another repository may take. One whose
 * address a later read answered as another repository was renamed after its reads, to a name
 * Tabulo did not read, so it fails as replaced while read rather than link to the other one's pages.
 *
 * `answered` holds every read of a repository that answered, in the order the answers came.
 */
const asLastRead = (
  results: ReadonlyArray<RepoResult>,
  answered: ReadonlyArray<ForgejoInsightRepo>,
): ReadonlyArray<RepoResult> => {
  const last = new Map<number, ForgejoInsightRepo>()
  const holder = new Map<string, number>()
  for (const repo of answered) {
    last.set(repo.id, repo)
    holder.set(repo.html_url.toLowerCase(), repo.id)
  }
  const named = (id: number) => {
    const repo = last.get(id)
    return repo !== undefined && holder.get(repo.html_url.toLowerCase()) === id ? repo : undefined
  }
  // An issue's page is its repository's, by its kind and number; a run's, by the number its
  // address names, or the repository's runs when it names none.
  const issue = (each: ForgejoInsightIssue) => {
    const to = named(each.repository.id)
    const page = each.pull_request == null ? "issues" : "pulls"
    return to === undefined ? each : { ...each, html_url: `${to.html_url}/${page}/${each.number}` }
  }
  const runPage = (to: ForgejoInsightRepo, url: string) => {
    const number = runNumber(to, url)
    return `${to.html_url}/actions${number === undefined ? "" : `/runs/${number}`}`
  }
  return results.map((result): RepoResult => {
    if (result._tag === "Failed") return result
    const { activity } = result
    const repo = named(activity.repo.id)
    return repo === undefined
      ? { _tag: "Failed", repo: result.name, message: REPLACED_WHILE_READ }
      : {
          ...result,
          activity: {
            ...activity,
            repo,
            open: activity.open.map(issue),
            closed: activity.closed.map(issue),
            runs:
              activity.runs?.map((run) => ({
                ...run,
                html_url: runPage(repo, run.html_url),
              })) ?? null,
          },
        }
  })
}

/**
 * Reads the chosen repositories as the user who owns `token` and aggregates them. A repository
 * that fails to load is reported in `failedRepos`, and a listing cut short by the page budget in
 * `incomplete`; only an auth failure escapes.
 */
export const loadInsights = (token: AccessToken, query: InsightsQuery, pool: PageBudget) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const { statusScope } = yield* BoardConfig
    const now = yield* Clock.currentTimeMillis
    // The window before the shown one feeds the change on each stat tile.
    const since = insightPeriods(now, query.days, query.tz).previous.start
    const updatedSince = new Date(since).toISOString()

    const share = sharePages(pool, query.repos.length)
    const answered: Array<ForgejoInsightRepo> = []
    const readRepoAs = (ref: { readonly owner: string; readonly name: string }) =>
      Effect.tap(forgejo.insightRepo(token, ref), (repo) => Effect.sync(() => answered.push(repo)))

    const readRepo = (name: string): Effect.Effect<RepoResult, ForgejoUnauthorized> => {
      const ref = { owner: query.org, name }
      // The repository is read before its other reads and again after them: languages,
      // milestones, and runs do not name their repository, so one that answers another id the
      // second time was renamed or replaced meanwhile, and those reads may be of either. The first
      // read takes the repository's share too, so a repository that fails it still gives its
      // pages back to the others. A rename meanwhile keeps the id: the last read of the
      // repository to answer, in any chosen name, has its newest name, and its issues' and runs'
      // pages move to it (`asLastRead`), since another repository may take an old name.
      return share((budget) =>
        Effect.flatMap(readRepoAs(ref), (repo) =>
          Effect.all(
            {
              languages: forgejo.repoLanguages(token, ref),
              milestones: forgejo.openMilestonesListing(token, ref, budget),
              open: forgejo.repoIssuesAndPulls(token, ref, { state: "open" }, budget),
              closed: forgejo.repoIssuesAndPulls(
                token,
                ref,
                { state: "closed", updatedSince },
                budget,
              ),
              runs: forgejo.actionRuns(token, ref, since, budget),
            },
            { concurrency: READS_PER_REPO },
          ).pipe(
            Effect.flatMap((lists) =>
              Effect.map(readRepoAs(ref), (again) =>
                again.id === repo.id ? { ...lists, again } : undefined,
              ),
            ),
          ),
        ),
      ).pipe(
        Effect.map(
          (lists): RepoResult =>
            lists === undefined
              ? { _tag: "Failed", repo: name, message: REPLACED_WHILE_READ }
              : {
                  _tag: "Loaded",
                  name,
                  activity: {
                    repo: lists.again,
                    languages: lists.languages,
                    milestones: lists.milestones.items,
                    open: lists.open.items,
                    closed: lists.closed.items,
                    runs: lists.runs?.items ?? null,
                  },
                  incomplete: LISTINGS.filter((listing) => lists[listing]?.complete === false),
                },
        ),
        Effect.catchTag(FORGEJO_READ_ERRORS, (error) =>
          Effect.sync((): RepoResult => {
            console.warn(`Insights repository ${query.org}/${name} failed`, error)
            return { _tag: "Failed", repo: name, message: describeForgejoError(error) }
          }),
        ),
      )
    }

    const results = yield* Effect.forEach(query.repos, readRepo, {
      concurrency: REPO_CONCURRENCY,
    })
    const settled = asLastRead(results, answered)
    return buildInsights({
      ...query,
      now,
      statusScope,
      loaded: settled.flatMap((result) => (result._tag === "Loaded" ? [result.activity] : [])),
      failedRepos: settled.flatMap((result) =>
        result._tag === "Failed" ? [{ repo: result.repo, message: result.message }] : [],
      ),
      incomplete: settled.flatMap((result) =>
        result._tag === "Loaded"
          ? result.incomplete.map((listing) => ({ repo: result.activity.repo.name, listing }))
          : [],
      ),
    }) satisfies Insights
  })

/** The contribution calendar of the user who owns `token`. */
export const loadActivity = (token: AccessToken, login: string, tz: string) =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const entries = yield* forgejo.userHeatmap(token, login)
    return buildActivity(entries, tz, yield* Clock.currentTimeMillis) satisfies Activity
  })
