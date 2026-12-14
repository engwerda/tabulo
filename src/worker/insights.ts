import {
  type AttentionItem,
  type AttentionKind,
  type Bucket,
  type CiSummary,
  type HealthStatus,
  INSIGHT_GRAIN,
  type IncompleteListing,
  type InsightDays,
  type InsightGrain,
  type Insights,
  type Language,
  type Person,
  type RepoInsight,
  type UnscoredRule,
} from "../shared/api.ts"
import {
  type ForgejoActionRun,
  type ForgejoInsightIssue,
  type ForgejoInsightRepo,
  type ForgejoLanguages,
  type ForgejoMilestone,
  labelHexColor,
} from "./forgejo/schemas.ts"
import { addDays, DAY_MS, startOfDay, weekStart, type ZonedTime, zonedTime } from "./time-zone.ts"

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

/** What Tabulo reads from Forgejo for one repository. */
export type RepoActivity = {
  readonly repo: ForgejoInsightRepo
  /** Open issues and pull requests. */
  readonly open: ReadonlyArray<ForgejoInsightIssue>
  /** Closed issues and pull requests updated since the previous window started. */
  readonly closed: ReadonlyArray<ForgejoInsightIssue>
  /** Workflow runs created since the previous window started; null when there is no CI data. */
  readonly runs: ReadonlyArray<ForgejoActionRun> | null
  readonly languages: ForgejoLanguages
  readonly milestones: ReadonlyArray<ForgejoMilestone>
}

export type InsightsInput = {
  readonly org: string
  readonly repos: ReadonlyArray<string>
  readonly days: InsightDays
  readonly tz: string
  /** The login to narrow the numbers to, matched case-insensitively; null for everyone. */
  readonly user: string | null
  /** Epoch milliseconds. */
  readonly now: number
  readonly loaded: ReadonlyArray<RepoActivity>
  readonly failedRepos: ReadonlyArray<{ readonly repo: string; readonly message: string }>
  readonly incomplete: ReadonlyArray<IncompleteListing>
  /** The board's status label scope; those labels are columns, not topics, so Top labels skips them. */
  readonly statusScope: string
}

/** An issue or pull request with its times parsed to epoch milliseconds. */
type Item = {
  readonly repo: string
  readonly repoId: number
  readonly kind: "issue" | "pull"
  readonly number: number
  readonly title: string
  readonly url: string
  readonly author: Person
  readonly assignees: ReadonlyArray<Person>
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string }>
  readonly created: number
  readonly updated: number
  /** Closed or merged; null while open. */
  readonly closed: number | null
  readonly merged: number | null
  readonly draft: boolean
}

type RunOutcome = "success" | "failure" | "other"

type Run = {
  readonly repo: string
  /** The repository's Forgejo id, which tells apart two that answered under one name. */
  readonly repoId: number
  readonly workflow: string
  readonly branch: string
  readonly url: string
  readonly created: number
  readonly outcome: RunOutcome
  /** Passed, failed, cancelled, or skipped; not waiting, blocked, or running. */
  readonly finished: boolean
  /** Runs that passed or failed only. */
  readonly durationMinutes: number | null
}

/** A half-open span of time, `[start, end)`. */
type Period = { readonly start: number; readonly end: number }

const within = (period: Period, time: number | null): time is number =>
  time !== null && time >= period.start && time < period.end

const count = <A>(items: ReadonlyArray<A>, predicate: (item: A) => boolean) =>
  items.reduce((total, item) => (predicate(item) ? total + 1 : total), 0)

const groupBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string) => {
  const groups = new Map<string, Array<A>>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group === undefined) groups.set(key(item), [item])
    else group.push(item)
  }
  return groups
}

const round1 = (value: number) => Math.round(value * 10) / 10

/** The `q` quantile (0 to 1) with linear interpolation between ranks, or null for no values. */
export const quantile = (values: ReadonlyArray<number>, q: number): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const position = (sorted.length - 1) * q
  const lower = sorted[Math.floor(position)] ?? 0
  const upper = sorted[Math.ceil(position)] ?? 0
  return lower + (upper - lower) * (position - Math.floor(position))
}

const median = (values: ReadonlyArray<number>) => quantile(values, 0.5)

const roundedOrNull = (value: number | null) => (value === null ? null : round1(value))

const toPerson = ({ login, avatar_url }: { login: string; avatar_url: string }): Person => ({
  login,
  avatarUrl: avatar_url,
})

const toItem =
  (repo: string) =>
  (issue: ForgejoInsightIssue): Item => ({
    repo,
    repoId: issue.repository.id,
    kind: issue.pull_request == null ? "issue" : "pull",
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    author: toPerson(issue.user),
    assignees: (issue.assignees ?? []).map(toPerson),
    labels: issue.labels,
    created: Date.parse(issue.created_at),
    updated: Date.parse(issue.updated_at),
    closed: issue.state === "closed" ? Date.parse(issue.closed_at ?? issue.updated_at) : null,
    merged:
      issue.pull_request?.merged === true && issue.pull_request.merged_at !== null
        ? Date.parse(issue.pull_request.merged_at)
        : null,
    draft: issue.pull_request?.draft === true,
  })

const workflowName = (workflowId: string) => workflowId.replace(/\.ya?ml$/, "")

const RUN_OUTCOMES: Partial<Record<string, RunOutcome>> = { success: "success", failure: "failure" }
const FINISHED_STATUSES = new Set(["success", "failure", "cancelled", "skipped"])
// Forgejo sends null, Go's zero time, or the Unix epoch for a time it never set.
const UNSET_BEFORE = Date.UTC(2000, 0, 1)

/** Epoch milliseconds, or NaN when the time was never set. */
const runTime = (value: string | null) => {
  const time = value === null ? Number.NaN : Date.parse(value)
  return time < UNSET_BEFORE ? Number.NaN : time
}

/** Parses a run's times. Only runs that passed or failed have a duration. */
export const toRun =
  (repo: string, repoId: number) =>
  (run: ForgejoActionRun): Run => {
    const outcome = RUN_OUTCOMES[run.status] ?? "other"
    const started = runTime(run.started)
    const stopped = runTime(run.stopped)
    return {
      repo,
      repoId,
      workflow: workflowName(run.workflow_id),
      branch: run.prettyref,
      url: run.html_url,
      created: Date.parse(run.created),
      outcome,
      finished: FINISHED_STATUSES.has(run.status),
      durationMinutes:
        outcome !== "other" && stopped >= started ? round1((stopped - started) / 60_000) : null,
    }
  }

const successRate = (runs: ReadonlyArray<Run>) => {
  const passed = count(runs, (run) => run.outcome === "success")
  const decided = passed + count(runs, (run) => run.outcome === "failure")
  return decided === 0 ? null : passed / decided
}

const histogram = (
  values: ReadonlyArray<number>,
  buckets: ReadonlyArray<readonly [label: string, below: number]>,
): Array<Bucket> =>
  buckets.map(([label, below], index) => {
    const from = index === 0 ? Number.NEGATIVE_INFINITY : (buckets[index - 1]?.[1] ?? 0)
    return { label, count: count(values, (value) => value >= from && value < below) }
  })

const MERGE_HOUR_BUCKETS = [
  ["< 1h", 1],
  ["1–4h", 4],
  ["4–24h", 24],
  ["1–3d", 72],
  ["3–7d", 168],
  ["1–2w", 336],
  ["> 2w", Number.POSITIVE_INFINITY],
] as const

const ISSUE_AGE_DAY_BUCKETS = [
  ["< 1w", 7],
  ["1–4w", 28],
  ["1–3m", 91],
  ["3–12m", 365],
  ["> 1y", Number.POSITIVE_INFINITY],
] as const

const TOP_LANGUAGES = 5

/** The largest languages by bytes, with the rest summed as "Other". */
export const topLanguages = (bytes: ForgejoLanguages, limit = TOP_LANGUAGES): Array<Language> => {
  const sorted = Object.entries(bytes)
    .filter(([, size]) => size > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
  const rest = sorted.slice(limit).reduce((total, [, size]) => total + size, 0)
  return [
    ...sorted.slice(0, limit).map(([name, size]) => ({ name, bytes: size })),
    ...(rest > 0 ? [{ name: "Other", bytes: rest }] : []),
  ]
}

const STALE_PULL_DAYS = 7
const STALE_ISSUE_DAYS = 21
const MAX_ATTENTION = 15

const ATTENTION_ORDER: ReadonlyArray<AttentionKind> = [
  "failing_ci",
  "overdue_milestone",
  "stale_pull",
  "stale_issue",
]

/** Most urgent first: by kind, then the oldest first within a kind. */
export const byUrgency = (a: AttentionItem, b: AttentionItem) =>
  ATTENTION_ORDER.indexOf(a.kind) - ATTENTION_ORDER.indexOf(b.kind) || b.ageDays - a.ageDays

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** What the health rules read about one repository. */
export type RepoFacts = {
  readonly archived: boolean
  /** Passed share of the runs that passed or failed in the window. */
  readonly ciSuccessRate: number | null
  readonly failingDefaultBranch: boolean
  readonly medianMergeHours: number | null
  /** Open, non-draft pull requests without an update for a week. */
  readonly stalePulls: number
  readonly openIssues: number
  readonly openIssuesAtStart: number
  readonly daysSinceActivity: number
  readonly overdueMilestones: number
}

type Penalty = { readonly penalty: number; readonly reason: string }

/**
 * The repository health rules. A repository starts at 100 and each rule that applies subtracts
 * its penalty and gives a reason. The score is never below 0.
 */
export const HEALTH_RULES: ReadonlyArray<(facts: RepoFacts) => Penalty | null> = [
  ({ ciSuccessRate: rate }) =>
    rate === null || rate >= 0.9
      ? null
      : {
          penalty: rate < 0.7 ? 30 : 15,
          reason: `CI passes ${Math.round(rate * 100)}% of runs`,
        },
  ({ failingDefaultBranch }) =>
    failingDefaultBranch ? { penalty: 15, reason: "CI fails on the default branch" } : null,
  ({ medianMergeHours: hours }) =>
    hours === null || hours <= 72
      ? null
      : {
          penalty: hours > 168 ? 15 : 5,
          reason: `Pull requests take ${round1(hours / 24)} days to merge (median)`,
        },
  ({ stalePulls }) =>
    stalePulls === 0
      ? null
      : {
          penalty: Math.min(20, stalePulls * 5),
          reason: `${plural(stalePulls, "pull request")} idle for a week or more`,
        },
  ({ openIssues, openIssuesAtStart }) =>
    openIssues - openIssuesAtStart >= 5 &&
    (openIssues - openIssuesAtStart) / Math.max(openIssuesAtStart, 1) >= 0.25
      ? { penalty: 15, reason: `Open issues grew from ${openIssuesAtStart} to ${openIssues}` }
      : null,
  ({ archived, daysSinceActivity: days }) =>
    archived || days <= 21
      ? null
      : { penalty: days > 60 ? 25 : 10, reason: `No activity for ${days} days` },
  ({ overdueMilestones }) =>
    overdueMilestones === 0
      ? null
      : {
          penalty: Math.min(20, overdueMilestones * 10),
          reason: `${plural(overdueMilestones, "milestone")} overdue`,
        },
]

export const repoHealth = (facts: RepoFacts): RepoInsight["health"] => {
  const penalties = HEALTH_RULES.flatMap((rule) => rule(facts) ?? []).sort(
    (a, b) => b.penalty - a.penalty,
  )
  const score = Math.max(0, 100 - penalties.reduce((total, { penalty }) => total + penalty, 0))
  const status: HealthStatus = score >= 80 ? "strong" : score >= 60 ? "watch" : "risky"
  const unscored: Array<UnscoredRule> = [
    ...(facts.ciSuccessRate === null ? ["ci" as const] : []),
    ...(facts.medianMergeHours === null ? ["merges" as const] : []),
  ]
  return { score, status, reasons: penalties.map(({ reason }) => reason), unscored }
}

/** The workflows whose latest finished run on the default branch failed. */
const failingWorkflows = (repo: ForgejoInsightRepo, runs: ReadonlyArray<Run>, now: number) => {
  const byWorkflow = groupBy(
    runs.filter((run) => run.branch === repo.default_branch && run.finished),
    (run) => run.workflow,
  )
  return [...byWorkflow.entries()].flatMap(([workflow, list]): Array<AttentionItem> => {
    const newestFirst = list.sort((a, b) => b.created - a.created)
    const streak = newestFirst.findIndex((run) => run.outcome !== "failure")
    const failures = newestFirst.slice(0, streak === -1 ? newestFirst.length : streak)
    const latest = failures[0]
    const oldest = failures.at(-1)
    if (latest === undefined || oldest === undefined) return []
    return [
      {
        kind: "failing_ci",
        repo: repo.name,
        fullName: repo.full_name,
        repoId: repo.id,
        number: null,
        title: `${workflow} on ${repo.default_branch}`,
        url: latest.url,
        detail:
          failures.length === 1
            ? "The latest run failed"
            : `The last ${failures.length} runs failed`,
        ageDays: Math.floor((now - oldest.created) / DAY_MS),
      },
    ]
  })
}

/** Where one period of a series starts; `key` is the `start` that the payload shows. */
type PeriodStart = { readonly key: string; readonly start: number }

/** For each grain, the period that holds an instant and the period after a period, in `tz`. */
const grainSteps = (
  tz: string,
  zoned: (time: number) => ZonedTime,
): Record<
  InsightGrain,
  {
    readonly holding: (time: number) => PeriodStart
    readonly next: (period: PeriodStart) => PeriodStart
  }
> => {
  const dayStart = startOfDay(tz)
  const hour = (start: number) => ({ key: new Date(start).toISOString(), start })
  const day = (date: string) => ({ key: date, start: dayStart(date) })
  return {
    hour: {
      // Offsets are whole minutes, so local seconds are UTC seconds.
      holding: (time) => hour(time - zoned(time).minute * MINUTE_MS - (time % MINUTE_MS)),
      next: (period) => hour(period.start + HOUR_MS),
    },
    day: {
      holding: (time) => day(zoned(time).date),
      next: (period) => day(addDays(period.key, 1)),
    },
    week: {
      holding: (time) => day(weekStart(zoned(time))),
      next: (period) => day(addDays(period.key, 7)),
    },
  }
}

/**
 * The shown window runs from the start of the hour, day, or week (`INSIGHT_GRAIN`) that holds
 * the moment `days` days ago, in `tz`, to now, so every period in it is whole but the current
 * one. `periods` lists them oldest first and `first` is the window's first date. The window
 * before it is as long and ends where it starts.
 */
export const insightPeriods = (now: number, days: InsightDays, tz: string) => {
  const grain = INSIGHT_GRAIN[days]
  const zoned = zonedTime(tz)
  const { holding, next } = grainSteps(tz, zoned)[grain]
  const oldest = holding(now - days * DAY_MS)
  const periods = [oldest]
  for (let period = next(oldest); period.start <= now; period = next(period)) periods.push(period)
  const { start } = oldest
  const window: Period = { start, end: Number.POSITIVE_INFINITY }
  const previous: Period = { start: start - (now - start), end: start }
  return { grain, periods, window, previous, first: zoned(start).date }
}

/** The index of the period that holds `time`, or -1 before the first. */
const periodIndex = (starts: ReadonlyArray<number>, time: number) => {
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((starts[middle] ?? 0) <= time) low = middle + 1
    else high = middle
  }
  return low - 1
}

/** Every aggregate on the insights page, from the repositories Tabulo read. */
export const buildInsights = (input: InsightsInput): Insights => {
  const { now, days } = input
  const { periods, first, window, previous } = insightPeriods(now, days, input.tz)
  const zoned = zonedTime(input.tz)
  const ageDays = (time: number) => Math.floor((now - time) / DAY_MS)
  const user = input.user?.toLowerCase() ?? null
  const involves = (item: Item) =>
    user === null ||
    [item.author, ...item.assignees].some((person) => person.login.toLowerCase() === user)

  // Each repository once, by its id: two chosen names may answer as one repository once one was
  // renamed to the other.
  const read: Array<RepoActivity> = []
  for (const activity of input.loaded) {
    if (!read.some((each) => each.repo.id === activity.repo.id)) read.push(activity)
  }
  const readAs = (id: number) => read.find((each) => each.repo.id === id)
  // Each issue and pull request once, by its repository's id and number, whichever listing
  // answered it, and an open listing's over a closed one's: a listing may answer from another
  // repository, once it took the name between the reads. It counts for its own repository when
  // Tabulo read that one, and otherwise for the one whose listing answered it.
  const byIssue = new Map<string, { readonly item: Item; readonly of: RepoActivity }>()
  for (const state of ["closed", "open"] as const) {
    for (const lister of input.loaded) {
      for (const issue of lister[state]) {
        const of = readAs(issue.repository.id) ?? readAs(lister.repo.id) ?? lister
        const item = toItem(of.repo.name)(issue)
        byIssue.set(`${item.repoId}#${item.number}`, { item, of })
      }
    }
  }
  const issuesOf = (activity: RepoActivity) =>
    [...byIssue.values()].flatMap(({ item, of }) => (of === activity ? [item] : []))
  const repos = read.map((activity) => {
    const all = issuesOf(activity)
    const runs = activity.runs?.map(toRun(activity.repo.name, activity.repo.id)) ?? null
    return {
      activity,
      /** Every issue and pull request read, for the health score. */
      all,
      /** The ones that involve `user`, for every other number. */
      involved: all.filter(involves),
      runs,
      failing: failingWorkflows(activity.repo, runs ?? [], now),
    }
  })
  const items = repos.flatMap((repo) => repo.involved)
  const issues = items.filter((item) => item.kind === "issue")
  const pulls = items.filter((item) => item.kind === "pull")
  const runs = repos.flatMap((repo) => repo.runs ?? [])

  const openAt = (list: ReadonlyArray<Item>, time: number) =>
    count(list, (item) => item.created < time && (item.closed === null || item.closed >= time))
  const openNow = (list: ReadonlyArray<Item>) => count(list, (item) => item.closed === null)
  const closeHours = (period: Period) =>
    issues.flatMap((item) =>
      within(period, item.closed) ? [(item.closed - item.created) / HOUR_MS] : [],
    )
  const mergeHours = (period: Period, list: ReadonlyArray<Item> = pulls) =>
    list.flatMap((item) =>
      within(period, item.merged) ? [(item.merged - item.created) / HOUR_MS] : [],
    )
  const runsIn = (period: Period, list: ReadonlyArray<Run> = runs) =>
    list.filter((run) => within(period, run.created))
  // A person's numbers count what they opened or are assigned to. A run has neither, only the
  // user who triggered it, so runs are never narrowed and their summary is left out.
  const showCi = user === null && repos.some((repo) => repo.runs !== null)

  const tile = (measure: (period: Period) => number) => ({
    value: measure(window),
    previous: measure(previous),
  })
  const optionalTile = (measure: (period: Period) => number | null) => ({
    value: roundedOrNull(measure(window)),
    previous: roundedOrNull(measure(previous)),
  })

  const starts = periods.map((period) => period.start)
  const perPeriod = (times: ReadonlyArray<number | null>) => {
    const counts = periods.map(() => 0)
    for (const time of times) {
      if (!within(window, time)) continue
      const index = periodIndex(starts, time)
      counts[index] = (counts[index] ?? 0) + 1
    }
    return counts
  }
  const issuesOpened = perPeriod(issues.map((item) => item.created))
  const issuesClosed = perPeriod(issues.map((item) => item.closed))
  const pullsOpened = perPeriod(pulls.map((item) => item.created))
  const pullsMerged = perPeriod(pulls.map((item) => item.merged))
  const series = periods.map((period, index) => ({
    start: period.key,
    issuesOpened: issuesOpened[index] ?? 0,
    issuesClosed: issuesClosed[index] ?? 0,
    pullsOpened: pullsOpened[index] ?? 0,
    pullsMerged: pullsMerged[index] ?? 0,
    openIssues: openAt(issues, starts[index + 1] ?? now),
  }))

  const windowMergeHours = mergeHours(window)
  const punchcard = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0))
  for (const item of items) {
    for (const time of [item.created, item.closed]) {
      if (!within(window, time)) continue
      const { weekday, hour } = zoned(time)
      const row = punchcard[weekday]
      if (row !== undefined) row[hour] = (row[hour] ?? 0) + 1
    }
  }

  const labelCounts = new Map<string, { name: string; color: string; count: number }>()
  for (const item of issues) {
    if (item.closed !== null) continue
    for (const { name, color } of item.labels) {
      if (name.startsWith(input.statusScope)) continue
      const entry = labelCounts.get(name) ?? { name, color: labelHexColor(color), count: 0 }
      labelCounts.set(name, { ...entry, count: entry.count + 1 })
    }
  }

  const contributors = new Map<string, Person & { pullsMerged: number; issuesClosed: number }>()
  const credit = (person: Person, field: "pullsMerged" | "issuesClosed") => {
    const entry = contributors.get(person.login) ?? { ...person, pullsMerged: 0, issuesClosed: 0 }
    contributors.set(person.login, { ...entry, [field]: entry[field] + 1 })
  }
  for (const item of pulls) if (within(window, item.merged)) credit(item.author, "pullsMerged")
  for (const item of issues) {
    if (within(window, item.closed))
      for (const person of item.assignees) credit(person, "issuesClosed")
  }

  const languageBytes: Record<string, number> = {}
  for (const { activity } of repos) {
    for (const [name, size] of Object.entries(activity.languages)) {
      languageBytes[name] = (languageBytes[name] ?? 0) + size
    }
  }

  const windowRuns = runsIn(window)
  const ci: CiSummary | null = showCi
    ? {
        runs: windowRuns.length,
        successRate: successRate(windowRuns),
        medianDurationMinutes: roundedOrNull(
          median(windowRuns.flatMap((run) => run.durationMinutes ?? [])),
        ),
        series: (() => {
          const outcomes = (outcome: RunOutcome) =>
            perPeriod(windowRuns.flatMap((run) => (run.outcome === outcome ? [run.created] : [])))
          const [success, failure, other] = [
            outcomes("success"),
            outcomes("failure"),
            outcomes("other"),
          ]
          return periods.map((period, index) => ({
            start: period.key,
            success: success[index] ?? 0,
            failure: failure[index] ?? 0,
            other: other[index] ?? 0,
          }))
        })(),
        slowestWorkflows: [
          ...groupBy(windowRuns, (run) => `${run.repoId}/${run.workflow}`).values(),
        ]
          .flatMap(([first, ...rest]) => {
            const minutes = median([first, ...rest].flatMap((run) => run?.durationMinutes ?? []))
            return first === undefined || minutes === null
              ? []
              : [
                  {
                    name: first.workflow,
                    repo: first.repo,
                    repoId: first.repoId,
                    medianDurationMinutes: round1(minutes),
                    runs: rest.length + 1,
                  },
                ]
          })
          .sort((a, b) => b.medianDurationMinutes - a.medianDurationMinutes)
          .slice(0, 5),
      }
    : null

  const isOverdue = (milestone: ForgejoMilestone) =>
    milestone.due_on != null && Date.parse(milestone.due_on) < now && milestone.open_issues > 0
  const isStalePull = (item: Item) =>
    item.kind === "pull" &&
    item.closed === null &&
    !item.draft &&
    ageDays(item.updated) >= STALE_PULL_DAYS

  // An issue of a repository Tabulo did not read, which a listing answered once it took the name
  // between the reads, counts for that listing's repository, but Tabulo can neither name nor link
  // its own, so it needs no attention here. Each item names its repository by the read its address
  // was built from, `owner/name` included, since a transfer since the request changes the owner.
  const attention: Array<AttentionItem> = repos.flatMap(({ activity, involved, failing }) => {
    const repoItems = involved.filter((item) => item.repoId === activity.repo.id)
    return [
      ...failing,
      ...activity.milestones.filter(isOverdue).map(
        (milestone): AttentionItem => ({
          kind: "overdue_milestone",
          repo: activity.repo.name,
          fullName: activity.repo.full_name,
          repoId: activity.repo.id,
          number: null,
          title: milestone.title,
          url: `${activity.repo.html_url}/milestone/${milestone.id}`,
          detail: `${milestone.open_issues} of ${milestone.open_issues + milestone.closed_issues} issues open`,
          ageDays: ageDays(Date.parse(milestone.due_on ?? "")),
        }),
      ),
      ...repoItems.filter(isStalePull).map(
        (item): AttentionItem => ({
          kind: "stale_pull",
          repo: item.repo,
          fullName: activity.repo.full_name,
          repoId: item.repoId,
          number: item.number,
          title: item.title,
          url: item.url,
          detail: `#${item.number} by @${item.author.login}`,
          ageDays: ageDays(item.updated),
        }),
      ),
      ...repoItems
        .filter(
          (item) =>
            item.kind === "issue" &&
            item.closed === null &&
            item.assignees.length > 0 &&
            ageDays(item.updated) >= STALE_ISSUE_DAYS,
        )
        .map(
          (item): AttentionItem => ({
            kind: "stale_issue",
            repo: item.repo,
            fullName: activity.repo.full_name,
            repoId: item.repoId,
            number: item.number,
            title: item.title,
            url: item.url,
            detail: `#${item.number}, assigned to ${item.assignees.map((person) => `@${person.login}`).join(", ")}`,
            ageDays: ageDays(item.updated),
          }),
        ),
    ]
  })

  const repoStats = repos.map((repo): RepoInsight => {
    const { activity, all, involved: repoItems, runs: repoRuns } = repo
    const allIssues = all.filter((item) => item.kind === "issue")
    const allPulls = all.filter((item) => item.kind === "pull")
    const repoIssues = repoItems.filter((item) => item.kind === "issue")
    const repoPulls = repoItems.filter((item) => item.kind === "pull")
    const lastActivity = Math.max(
      Date.parse(activity.repo.updated_at),
      ...all.map((item) => item.updated),
      ...(repoRuns ?? []).map((run) => run.created),
    )
    const repoWindowRuns = repoRuns === null ? null : runsIn(window, repoRuns)
    const facts: RepoFacts = {
      archived: activity.repo.archived,
      ciSuccessRate: repoWindowRuns === null ? null : successRate(repoWindowRuns),
      failingDefaultBranch: repo.failing.length > 0,
      medianMergeHours: median(mergeHours(window, allPulls)),
      stalePulls: count(all, isStalePull),
      openIssues: openNow(allIssues),
      openIssuesAtStart: openAt(allIssues, window.start),
      daysSinceActivity: ageDays(lastActivity),
      overdueMilestones: count(activity.milestones, isOverdue),
    }
    return {
      name: activity.repo.name,
      fullName: activity.repo.full_name,
      repoId: activity.repo.id,
      url: activity.repo.html_url,
      archived: activity.repo.archived,
      openIssues: openNow(repoIssues),
      openPulls: openNow(repoPulls),
      issuesClosed: count(repoIssues, (item) => within(window, item.closed)),
      pullsMerged: count(repoPulls, (item) => within(window, item.merged)),
      lastActivity: new Date(lastActivity).toISOString(),
      languages: topLanguages(activity.languages),
      ci:
        repoWindowRuns === null
          ? null
          : { runs: repoWindowRuns.length, successRate: successRate(repoWindowRuns) },
      activity: perPeriod(repoItems.flatMap((item) => [item.created, item.closed])),
      health: repoHealth(facts),
    }
  })

  const people = new Map<string, Person>()
  for (const item of repos.flatMap((repo) => repo.all)) {
    for (const person of [item.author, ...item.assignees]) {
      const key = person.login.toLowerCase()
      if (!people.has(key)) people.set(key, person)
    }
  }

  return {
    org: input.org,
    repos: input.repos,
    days,
    tz: input.tz,
    user: input.user,
    people: [...people.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, person]) => person),
    generatedAt: new Date(now).toISOString(),
    window: { start: first, end: zoned(now).date },
    tiles: {
      openIssues: { value: openNow(issues), previous: openAt(issues, window.start) },
      openPulls: { value: openNow(pulls), previous: openAt(pulls, window.start) },
      issuesOpened: tile((period) => count(issues, (item) => within(period, item.created))),
      issuesClosed: tile((period) => count(issues, (item) => within(period, item.closed))),
      pullsMerged: tile((period) => count(pulls, (item) => within(period, item.merged))),
      medianIssueCloseHours: optionalTile((period) => median(closeHours(period))),
      medianPullMergeHours: optionalTile((period) => median(mergeHours(period))),
      ciSuccessRate: showCi
        ? {
            value: successRate(runsIn(window)),
            previous: successRate(runsIn(previous)),
          }
        : { value: null, previous: null },
    },
    series,
    pullMergeTime: {
      p50: roundedOrNull(quantile(windowMergeHours, 0.5)),
      p75: roundedOrNull(quantile(windowMergeHours, 0.75)),
      p90: roundedOrNull(quantile(windowMergeHours, 0.9)),
      buckets: histogram(windowMergeHours, MERGE_HOUR_BUCKETS),
    },
    issueAge: histogram(
      issues.flatMap((item) => (item.closed === null ? [(now - item.created) / DAY_MS] : [])),
      ISSUE_AGE_DAY_BUCKETS,
    ),
    labels: [...labelCounts.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 10),
    contributors: [...contributors.values()]
      .sort(
        (a, b) =>
          b.pullsMerged + b.issuesClosed - (a.pullsMerged + a.issuesClosed) ||
          a.login.localeCompare(b.login),
      )
      .slice(0, 10),
    punchcard,
    languages: topLanguages(languageBytes),
    ci,
    milestones: repos
      .flatMap(({ activity }) =>
        activity.milestones.map((milestone) => ({
          repo: activity.repo.name,
          fullName: activity.repo.full_name,
          repoId: activity.repo.id,
          title: milestone.title,
          url: `${activity.repo.html_url}/milestone/${milestone.id}`,
          openIssues: milestone.open_issues,
          closedIssues: milestone.closed_issues,
          dueOn: milestone.due_on ?? null,
        })),
      )
      .sort(
        (a, b) =>
          (a.dueOn === null ? Number.POSITIVE_INFINITY : Date.parse(a.dueOn)) -
            (b.dueOn === null ? Number.POSITIVE_INFINITY : Date.parse(b.dueOn)) ||
          a.title.localeCompare(b.title),
      ),
    attention: attention.sort(byUrgency).slice(0, MAX_ATTENTION),
    repoStats,
    failedRepos: input.failedRepos,
    incomplete: input.incomplete,
  }
}
