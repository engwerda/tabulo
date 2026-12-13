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
import type { ForgejoInsightIssue } from "./forgejo/schemas.ts"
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

type Loaded = {
  readonly _tag: "Loaded"
  /** The repository as its last read answered it, and its listings as Forgejo answered them. */
  readonly activity: RepoActivity
  /** Its addresses as its first and last reads answered them. */
  readonly addresses: ReadonlyArray<string>
  /** When its last read answered, among the others': a later one answers the newer name. */
  readonly answered: number
  readonly incomplete: ReadonlyArray<IncompleteListing["listing"]>
}

type RepoResult =
  | Loaded
  | { readonly _tag: "Failed"; readonly repo: string; readonly message: string }

/**
 * Each loaded repository as the last of its reads to answer, in any chosen name, answered it, and
 * its issues' and runs' addresses moved there from any address a read of it answered: a rename
 * keeps the id, and leaves the reads before it with the old name, which another repository may
 * take.
 */
const asLastRead = (loaded: ReadonlyArray<Loaded>): ReadonlyArray<Loaded> => {
  const byId = new Map<number, { readonly last: Loaded; readonly from: ReadonlyArray<string> }>()
  for (const each of loaded) {
    const known = byId.get(each.activity.repo.id)
    byId.set(each.activity.repo.id, {
      last: known === undefined || each.answered > known.last.answered ? each : known.last,
      from: [...(known?.from ?? []), ...each.addresses.map((url) => `${url.toLowerCase()}/`)],
    })
  }
  const lastRead = (id: number) => byId.get(id)?.last.activity.repo
  const moved = (id: number, url: string) => {
    const to = lastRead(id)
    const from = byId.get(id)?.from.find((prefix) => url.toLowerCase().startsWith(prefix))
    return to === undefined || from === undefined ? url : `${to.html_url}/${url.slice(from.length)}`
  }
  const issue = (each: ForgejoInsightIssue) => ({
    ...each,
    html_url: moved(each.repository.id, each.html_url),
  })
  return loaded.map(({ activity, ...each }) => ({
    ...each,
    activity: {
      ...activity,
      repo: lastRead(activity.repo.id) ?? activity.repo,
      open: activity.open.map(issue),
      closed: activity.closed.map(issue),
      runs:
        activity.runs?.map((run) => ({
          ...run,
          html_url: moved(activity.repo.id, run.html_url),
        })) ?? null,
    },
  }))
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
    let answered = 0

    const readRepo = (name: string): Effect.Effect<RepoResult, ForgejoUnauthorized> => {
      const ref = { owner: query.org, name }
      // The repository is read before its other reads and again after them: languages,
      // milestones, and runs do not name their repository, so one that answers another id the
      // second time was renamed or replaced meanwhile, and those reads may be of either. The first
      // read takes the repository's share too, so a repository that fails it still gives its
      // pages back to the others. A rename meanwhile keeps the id: the last read of the
      // repository to answer, in any chosen name, has its newest name, and the reads that answered
      // an old one move to it (`asLastRead`), since another repository may take the old name.
      return share((budget) =>
        Effect.flatMap(forgejo.insightRepo(token, ref), (repo) =>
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
              Effect.flatMap(forgejo.insightRepo(token, ref), (again) =>
                Effect.sync(() =>
                  again.id === repo.id
                    ? { ...lists, first: repo, again, answered: answered++ }
                    : undefined,
                ),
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
                  activity: {
                    repo: lists.again,
                    languages: lists.languages,
                    milestones: lists.milestones.items,
                    open: lists.open.items,
                    closed: lists.closed.items,
                    runs: lists.runs?.items ?? null,
                  },
                  addresses: [lists.first.html_url, lists.again.html_url],
                  answered: lists.answered,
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
    const loaded = asLastRead(
      results.flatMap((result) => (result._tag === "Loaded" ? [result] : [])),
    )
    return buildInsights({
      ...query,
      now,
      statusScope,
      loaded: loaded.map((each) => each.activity),
      failedRepos: results.flatMap((result) =>
        result._tag === "Failed" ? [{ repo: result.repo, message: result.message }] : [],
      ),
      incomplete: loaded.flatMap((each) =>
        each.incomplete.map((listing) => ({ repo: each.activity.repo.name, listing })),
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
