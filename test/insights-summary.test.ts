import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  formatChange,
  formatHours,
  formatSpan,
  labelStride,
  niceTicks,
} from "../src/client/charts/scale.ts"
import { boardCardHref } from "../src/client/epics/epics-view.ts"
import {
  attentionCard,
  attentionPage,
  formatWindowStart,
  insightsSummary,
  milestonePage,
  priorLabel,
  repoPage,
} from "../src/client/insights/summary.ts"
import { keepReplacedReads, panelIssue, panelQuery } from "../src/client/issue/panel-issue.ts"
import { type ForgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import type { Insights } from "../src/shared/api.ts"
import { testRepoId } from "./fixtures.ts"

/** Every page keeps its Forgejo address, as when nothing says another repository took its name. */
const linked = (page: ForgejoPage) => page.url

const insights: Insights = {
  org: "acme",
  repos: ["api", "web", "old"],
  days: 30,
  tz: "Europe/Amsterdam",
  user: null,
  people: [],
  generatedAt: "2026-11-07T09:00:00.000Z",
  window: { start: "2026-10-05", end: "2026-11-07" },
  tiles: {
    openIssues: { value: 12, previous: 9 },
    openPulls: { value: 3, previous: 4 },
    issuesOpened: { value: 8, previous: 5 },
    issuesClosed: { value: 5, previous: 6 },
    pullsMerged: { value: 7, previous: 2 },
    medianIssueCloseHours: { value: 30, previous: null },
    medianPullMergeHours: { value: null, previous: null },
    ciSuccessRate: { value: 0.75, previous: 0.5 },
  },
  series: [],
  pullMergeTime: { p50: null, p75: null, p90: null, buckets: [] },
  issueAge: [],
  labels: [],
  contributors: [],
  punchcard: [],
  languages: [],
  ci: null,
  milestones: [
    {
      repo: "web",
      fullName: "acme/web",
      repoId: testRepoId("web"),
      title: "1.0",
      url: "https://forgejo.example/acme/web/milestone/31",
      openIssues: 2,
      closedIssues: 3,
      dueOn: "2026-12-01T00:00:00Z",
    },
  ],
  attention: [
    {
      kind: "failing_ci",
      repo: "api",
      fullName: "acme/api",
      repoId: 1,
      number: null,
      title: "ci on main",
      url: "https://forgejo.example/acme/api/actions/runs/9",
      detail: "The latest run failed",
      ageDays: 1,
    },
  ],
  repoStats: [
    {
      name: "web",
      fullName: "acme/web",
      repoId: testRepoId("web"),
      url: "https://forgejo.example/acme/web",
      archived: false,
      openIssues: 4,
      openPulls: 1,
      issuesClosed: 2,
      pullsMerged: 3,
      lastActivity: "2026-11-06T09:00:00.000Z",
      languages: [],
      ci: null,
      activity: [],
      health: { score: 100, status: "strong", reasons: [], unscored: ["ci"] },
    },
    {
      name: "api",
      fullName: "acme/api",
      repoId: testRepoId("api"),
      url: "https://forgejo.example/acme/api",
      archived: false,
      openIssues: 8,
      openPulls: 2,
      issuesClosed: 3,
      pullsMerged: 4,
      lastActivity: "2026-11-06T09:00:00.000Z",
      languages: [],
      ci: { runs: 4, successRate: 0.75 },
      activity: [],
      health: {
        score: 70,
        status: "watch",
        reasons: ["CI fails on the default branch"],
        unscored: [],
      },
    },
  ],
  failedRepos: [{ repo: "old", message: "Forgejo returned HTTP 404" }],
  incomplete: [],
}

describe("insightsSummary", () => {
  it("summarizes the headline numbers, attention, and health, riskiest first", () => {
    expect(insightsSummary(insights, "Acme Corporation", linked)).toBe(`# Acme Corporation insights

2 repositories, last 30 days in whole weeks (Oct 5 to Nov 7, 2026, Europe/Amsterdam).

## Headline numbers

- **Open issues:** 12 (+3 since Oct 5)
- **Open pull requests:** 3 (-1 since Oct 5)
- **Issues opened:** 8 (period before: 5)
- **Issues closed:** 5 (period before: 6)
- **Pull requests merged:** 7 (period before: 2)
- **Median time to close an issue:** 30h
- **CI pass rate:** 75% (period before: 50%)

## Needs attention

- CI failing in api: [ci on main](https://forgejo.example/acme/api/actions/runs/9), The latest run failed (1d)

## Repository health

- **api** 70 (watch): CI fails on the default branch
- **web** 100 (strong)

Not included, because they failed to load: old.
`)
  })
})

describe("an attention item's Forgejo page", () => {
  const idle = {
    kind: "stale_issue",
    repo: "web",
    fullName: "acme/web",
    repoId: testRepoId("web"),
    number: 9,
    title: "Fix the login",
    url: "https://forgejo.example/acme/web/issues/9",
    detail: "#9, assigned to @ada",
    ageDays: 21,
  } as const

  it("is of the repository as its read answered it, by the item's number, if any", () => {
    expect(attentionPage(idle)).toEqual({
      owner: "acme",
      repo: "web",
      repoId: testRepoId("web"),
      number: 9,
      url: "https://forgejo.example/acme/web/issues/9",
    })
    expect(attentionPage(insights.attention[0] ?? idle).number).toBeNull()
  })

  it("opens a card on a board that shows its repository, but none once a transfer moved it to another owner", () => {
    const design = { id: "design", repos: ["web"] }
    const onBoard = (item: typeof idle | typeof moved) => {
      const card = attentionCard(item)
      return card === null ? null : boardCardHref("acme", design, { ...card, state: "open" })
    }
    // web moved to the organization other before insights read it, so the read named it other/web.
    const moved = {
      ...idle,
      fullName: "other/web",
      url: "https://forgejo.example/other/web/issues/9",
    } as const
    expect(onBoard(idle)).toBe(`/board/acme/design?card=web%239&cardRepo=${testRepoId("web")}`)
    expect(onBoard(moved)).toBeNull()
    expect(attentionCard({ ...idle, kind: "stale_pull" })).toBeNull()
  })

  it("links nothing once a panel's read says another repository took the name it was transferred to", async () => {
    // web moved to the organization other before insights read it, so the read named it other/web;
    // a panel's read of other/web#9 then answered that another repository's issue has the name.
    const moved = {
      ...idle,
      fullName: "other/web",
      url: "https://forgejo.example/other/web/issues/9",
    } as const
    const queryClient = new QueryClient()
    keepReplacedReads(queryClient)
    const linkOf = (page: ForgejoPage) => forgejoUrl(queryClient, page)
    const summaryOf = () => insightsSummary({ ...insights, attention: [moved] }, "acme", linkOf)
    expect(linkOf(attentionPage(moved))).toBe(moved.url)
    expect(summaryOf()).toContain(`[Fix the login](${moved.url})`)

    const panel = panelIssue("other/web", moved.repoId, 9, {
      kind: "issue",
      title: moved.title,
      url: moved.url,
      closed: false,
    })
    await queryClient
      .fetchQuery({
        ...panelQuery(queryClient, "issue-detail", panel, () =>
          Promise.reject(
            new RequestFailed("other/web#9 is now another issue", 409, "issue_replaced"),
          ),
        ),
        retry: false,
      })
      .catch(() => undefined)

    expect(linkOf(attentionPage(moved))).toBeNull()
    expect(summaryOf()).toContain("- Idle issue in web: Fix the login, #9, assigned to @ada (21d)")
    expect(summaryOf()).not.toContain(moved.url)
  })

  it("is linked in the summary only by the address it has", () => {
    const summary = insightsSummary(
      { ...insights, attention: [...insights.attention, idle] },
      "acme",
      (page) => (page.repo === "web" && page.number === 9 ? null : page.url),
    )

    expect(summary).toContain(
      "- CI failing in api: [ci on main](https://forgejo.example/acme/api/actions/runs/9), The latest run failed (1d)",
    )
    expect(summary).toContain("- Idle issue in web: Fix the login, #9, assigned to @ada (21d)")
  })
})

describe("a repository's Forgejo page", () => {
  const [web] = insights.repoStats
  if (web === undefined) throw new Error("no repository web")

  it("is the repository's as its read answered it, with no number", () => {
    expect(repoPage(web)).toEqual({
      owner: "acme",
      repo: "web",
      repoId: testRepoId("web"),
      number: null,
      url: "https://forgejo.example/acme/web",
    })
  })

  it("links nothing once a panel's read says another repository took its name", async () => {
    // Insights read web as acme/web; web was renamed since, and another repository took its
    // name, which a panel's read of web#9 under it answered.
    const queryClient = new QueryClient()
    keepReplacedReads(queryClient)
    const linkOf = (page: ForgejoPage) => forgejoUrl(queryClient, page)
    expect(linkOf(repoPage(web))).toBe(web.url)

    const panel = panelIssue("acme/web", web.repoId, 9, {
      kind: "issue",
      title: "Fix the login",
      url: "https://forgejo.example/acme/web/issues/9",
      closed: false,
    })
    await queryClient
      .fetchQuery({
        ...panelQuery(queryClient, "issue-detail", panel, () =>
          Promise.reject(
            new RequestFailed("acme/web#9 is now another issue", 409, "issue_replaced"),
          ),
        ),
        retry: false,
      })
      .catch(() => undefined)

    expect(linkOf(repoPage(web))).toBeNull()
    expect(
      linkOf(repoPage({ ...web, fullName: "acme/site", url: "https://forgejo.example/acme/site" })),
    ).toBe("https://forgejo.example/acme/site")
  })
})

describe("a milestone's Forgejo page", () => {
  const [milestone] = insights.milestones
  if (milestone === undefined) throw new Error("no milestone 1.0")

  it("is the milestone's of the repository as its read answered it, with no number", () => {
    expect(milestonePage(milestone)).toEqual({
      owner: "acme",
      repo: "web",
      repoId: testRepoId("web"),
      number: null,
      url: "https://forgejo.example/acme/web/milestone/31",
    })
  })

  it("links nothing once a panel's read says another repository took its repository's name", async () => {
    // Insights read web as acme/web; web was renamed since, and another repository took its
    // name, which a panel's read of web#9 under it answered.
    const queryClient = new QueryClient()
    keepReplacedReads(queryClient)
    const linkOf = (page: ForgejoPage) => forgejoUrl(queryClient, page)
    expect(linkOf(milestonePage(milestone))).toBe(milestone.url)

    const panel = panelIssue("acme/web", milestone.repoId, 9, {
      kind: "issue",
      title: "Fix the login",
      url: "https://forgejo.example/acme/web/issues/9",
      closed: false,
    })
    await queryClient
      .fetchQuery({
        ...panelQuery(queryClient, "issue-detail", panel, () =>
          Promise.reject(
            new RequestFailed("acme/web#9 is now another issue", 409, "issue_replaced"),
          ),
        ),
        retry: false,
      })
      .catch(() => undefined)

    expect(linkOf(milestonePage(milestone))).toBeNull()
    expect(
      linkOf(
        milestonePage({
          ...milestone,
          fullName: "acme/site",
          url: "https://forgejo.example/acme/site/milestone/31",
        }),
      ),
    ).toBe("https://forgejo.example/acme/site/milestone/31")
  })
})

describe("insightsSummary for one person", () => {
  it("says whose issues and pull requests the numbers count, and that CI is left out", () => {
    const lines = insightsSummary({ ...insights, user: "ada" }, "acme", linked).split("\n")

    expect(lines.slice(2, 6)).toEqual([
      "2 repositories, last 30 days in whole weeks (Oct 5 to Nov 7, 2026, Europe/Amsterdam).",
      "",
      "The numbers count the issues and pull requests that @ada opened or is assigned to, and leave CI out. Repository health covers everyone's work.",
      "",
    ])
    expect(insightsSummary(insights, "acme", linked)).not.toContain("@ada")
  })
})

describe("insightsSummary across a new year", () => {
  it("dates the changes since a start in an earlier year with that year", () => {
    const summary = insightsSummary(
      { ...insights, days: 365, window: { start: "2025-11-03", end: "2026-11-08" } },
      "acme",
      linked,
    )

    expect(summary).toContain("(Nov 3, 2025 to Nov 8, 2026, Europe/Amsterdam)")
    expect(summary).toContain("- **Open issues:** 12 (+3 since Nov 3, 2025)")
    expect(summary).toContain("- **Open pull requests:** 3 (-1 since Nov 3, 2025)")
  })
})

const period = (start: string): Insights["series"][number] => ({
  start,
  issuesOpened: 0,
  issuesClosed: 0,
  pullsOpened: 0,
  pullsMerged: 0,
  openIssues: 0,
})

/** The fixture over the last 24 hours, whose first hour starts at 10:00 in Amsterdam. */
const lastDay: Insights = {
  ...insights,
  days: 1,
  window: { start: "2026-11-06", end: "2026-11-07" },
  series: [period("2026-11-06T09:00:00.000Z"), period("2026-11-06T10:00:00.000Z")],
}

/** The fixture over the last 7 days. */
const lastWeek: Insights = {
  ...insights,
  days: 7,
  window: { start: "2026-10-31", end: "2026-11-07" },
  series: [period("2026-10-31"), period("2026-11-01")],
}

describe("insightsSummary in hours and days", () => {
  it("counts in whole hours since the first hour of the last 24", () => {
    const summary = insightsSummary(lastDay, "acme", linked)

    expect(summary).toContain(
      "2 repositories, last 24 hours in whole hours (Nov 6 to Nov 7, 2026, Europe/Amsterdam).",
    )
    expect(summary).toContain("- **Open issues:** 12 (+3 since Nov 6, 10:00)")
  })

  it("counts in whole days since the first of the last 7", () => {
    const summary = insightsSummary(lastWeek, "acme", linked)

    expect(summary).toContain(
      "2 repositories, last 7 days in whole days (Oct 31 to Nov 7, 2026, Europe/Amsterdam).",
    )
    expect(summary).toContain("- **Open issues:** 12 (+3 since Oct 31)")
  })
})

describe("formatWindowStart", () => {
  it("names the start's year only when the window ends in a later year", () => {
    expect(
      formatWindowStart({ ...insights, window: { start: "2026-10-05", end: "2026-11-07" } }),
    ).toBe("Oct 5")
    expect(
      formatWindowStart({ ...insights, window: { start: "2025-11-03", end: "2026-11-08" } }),
    ).toBe("Nov 3, 2025")
  })

  it("names the first hour of an hourly window in its time zone", () => {
    expect(formatWindowStart(lastDay)).toBe("Nov 6, 10:00")
    expect(formatWindowStart({ ...lastDay, tz: "Asia/Kolkata" })).toBe("Nov 6, 14:30")
    expect(formatWindowStart(lastWeek)).toBe("Oct 31")
  })
})

describe("insightsSummary with listings read in part", () => {
  it("says which listings Tabulo did not read to the end", () => {
    const summary = insightsSummary(
      {
        ...insights,
        incomplete: [
          { repo: "api", listing: "runs" },
          { repo: "web", listing: "closed" },
        ],
      },
      "acme",
      linked,
    )

    expect(summary.trimEnd().split("\n").at(-1)).toBe(
      "Tabulo reached its limit of Forgejo requests and read only part of the CI runs of api, closed issues and pull requests of web. Numbers that count them are too low.",
    )
  })
})

describe("chart scale", () => {
  it("picks round ticks that cover the maximum", () => {
    expect(niceTicks(0)).toEqual([0, 1])
    expect(niceTicks(3, 4)).toEqual([0, 1, 2, 3])
    expect(niceTicks(184, 3)).toEqual([0, 50, 100, 150, 200])
    expect(niceTicks(61, 3)).toEqual([0, 20, 40, 60, 80])
  })

  it("spaces axis labels further apart only where long neighbours would touch", () => {
    const weeks = Array.from({ length: 53 }, () => "Jun 15")
    expect(labelStride(weeks, 680, 52)).toBe(5)
    const withYears = weeks.map((label, index) => (index < 13 ? "Dec 29 ’25" : label))
    expect(labelStride(withYears, 680, 52)).toBe(6)
    expect(labelStride(["Jan 5 ’26", "Mar 2"], 0, 52)).toBe(2)
  })

  it("formats durations in the unit that reads best", () => {
    expect(formatHours(0.5)).toBe("30m")
    expect(formatHours(14.3)).toBe("14.3h")
    expect(formatHours(105.2)).toBe("4.4d")
  })

  it("names the year of a span of days once, or at both ends across a new year", () => {
    expect(formatSpan("2026-10-05", "2026-11-07")).toBe("Oct 5 to Nov 7, 2026")
    expect(formatSpan("2025-11-03", "2026-11-07")).toBe("Nov 3, 2025 to Nov 7, 2026")
  })

  it("shows a change as a percentage only from an earlier value of 10, else names that value", () => {
    expect(formatChange(81, 3, "percent")).toBe("+78 from 3")
    expect(formatChange(107, 7, "percent")).toBe("+100 from 7")
    expect(formatChange(5, 0, "percent")).toBe("+5 from 0")
    expect(formatChange(4, 9, "percent")).toBe("−5 from 9")
    expect(formatChange(15, 10, "percent")).toBe("+50%")
    expect(formatChange(30, 40, "percent")).toBe("−25%")
    expect(formatChange(30, 4, "absolute")).toBe("+26")
    expect(formatChange(8, 5, "percent", formatHours)).toBe("+3h from 5h")
    expect(formatChange(130, 80, "percent", formatHours)).toBe("+63%")
    expect(formatChange(0.88, 0.75, "points")).toBe("+13 pts")
    expect(formatChange(0.87, 0.88, "points")).toBe("−1 pt")
  })
})

describe("priorLabel", () => {
  const weeks = (start: string, end: string) => priorLabel({ days: 30, window: { start, end } })

  it("names the window's length in weeks, which start on a Monday", () => {
    expect(weeks("2026-10-05", "2026-11-08")).toBe("vs the 5 weeks before")
    expect(weeks("2025-11-03", "2026-11-08")).toBe("vs the 53 weeks before")
    expect(weeks("2026-03-23", "2026-04-05")).toBe("vs the 2 weeks before")
  })

  it("rounds a window that ends partway through its last week", () => {
    expect(weeks("2026-10-05", "2026-11-06")).toBe("vs the 5 weeks before")
    expect(weeks("2026-10-05", "2026-11-04")).toBe("vs the 4 weeks before")
  })

  it("names the range of a window counted in hours or days", () => {
    expect(priorLabel(lastDay)).toBe("vs the 24 hours before")
    expect(priorLabel(lastWeek)).toBe("vs the 7 days before")
  })
})
