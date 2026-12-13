import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  type DialogEvent,
  type EpicDialogState,
  epicDelete,
  epicFailedOutcome,
  epicTitleError,
  epicUpdate,
  nextDialog,
  rebaseRename,
  renameNotice,
  seenEpic,
} from "../src/client/epics/epic-writes.ts"
import {
  boardCardHref,
  chipTwins,
  completion,
  epicChipText,
  epicChoices,
  epicPreviewHome,
  epicPreviewMiss,
  epicSection,
  epicSummary,
  findEpicPreview,
  incompleteNotice,
  isAtRisk,
  knownTwins,
  newestBoard,
  readEpicFilters,
  readOpenEpics,
  sharedTitles,
  visibleEpics,
  withEpicOpen,
} from "../src/client/epics/epics-view.ts"
import { importFailure, importResultText, previewText } from "../src/client/epics/import-view.ts"
import { issueRef } from "../src/client/issue/preview.ts"
import { epicFailedNotice } from "../src/client/plan/epic-notices.ts"
import type { Epic, EpicIssue, EpicLink, Epics } from "../src/shared/api.ts"

const read = (repo: string, number: number, fields: Partial<EpicLink> = {}) =>
  ({
    _tag: "Issue",
    key: `${repo}#${number}`.toLowerCase(),
    repo,
    repoId: repo.length,
    number,
    title: `Issue ${number}`,
    url: `https://forgejo.example/${repo}/issues/${number}`,
    state: "open",
    column: "todo",
    labels: [],
    assignees: [],
    points: null,
    epic: null,
    ...fields,
  }) as const

const issue = (repo: string, number: number, fields: Partial<EpicIssue> = {}): EpicIssue => {
  const { epic: _, ...readFields } = read(repo, number)
  return { ...readFields, rank: "a0", ...fields } as EpicIssue
}

const UNAVAILABLE = { _tag: "Unavailable" } as const

const epic = (id: number, total: number, done: number, fields: Partial<Epic> = {}): Epic => ({
  id,
  title: `Epic ${id}`,
  state: "open",
  version: 1,
  updatedAt: "2026-11-01T00:00:00.000Z",
  issue: null,
  progress: { total, done, byColumn: {}, points: { total: 0, done: 0 } },
  issues: [],
  ...fields,
})

const answer = (epics: ReadonlyArray<Epic>, fields: Partial<Epics> = {}): Epics => ({
  org: "acme",
  closedSince: "2026-10-24T09:00:00.000Z",
  closedDays: 14,
  columns: [],
  epics,
  failedRepos: [],
  incomplete: { children: 0 },
  ...fields,
})

const items = [
  epic(1, 10, 4, { title: "Ship search", issue: read("acme/api", 41) }),
  epic(2, 2, 2, { state: "closed", updatedAt: "2026-11-06T00:00:00.000Z" }),
  epic(3, 0, 0, { updatedAt: "2026-11-05T00:00:00.000Z" }),
  epic(4, 8, 0, { title: "Improve search" }),
]
const ids = (params: string, epics = items) =>
  visibleEpics(epics, new URLSearchParams(params)).map(({ id }) => id)

describe("epics view", () => {
  it("searches titles and the reference of the issue that describes an epic, without regard to case", () => {
    expect(ids("q=SEARCH")).toEqual([4, 1])
    expect(ids("q=ACME/api%2341")).toEqual([1])
    expect(ids("q=%20ship%20")).toEqual([1])
    expect(ids("q=nothing")).toEqual([])
  })

  it("filters by state and combines it with search", () => {
    expect(ids("state=closed")).toEqual([2])
    expect(ids("state=open")).toEqual([3, 4, 1])
    expect(ids("q=search&state=closed")).toEqual([])
  })

  it("ignores invalid state and sort values from bookmarks", () => {
    expect(readEpicFilters(new URLSearchParams("state=deleted&sort=children"))).toEqual({
      text: "",
      state: "",
      sort: "updated",
    })
    expect(ids("state=deleted&sort=children")).toEqual([2, 3, 4, 1])
  })

  it("sorts by the share done, an epic without issues at zero", () => {
    expect(ids("sort=progress")).toEqual([2, 1, 3, 4])
    expect(ids("sort=progress", [epic(1, 300, 100), epic(2, 301, 101)])).toEqual([2, 1])
  })

  it("sorts by issues without changing the answer, the epic changed last first among equals", () => {
    expect(ids("sort=issues")).toEqual([1, 4, 2, 3])
    expect(items.map(({ id }) => id)).toEqual([1, 2, 3, 4])
    // Two epics may share a title; the newer id comes first when they were changed together.
    const twins = [epic(5, 1, 0, { title: "Twin" }), epic(9, 1, 0, { title: "Twin" })]
    expect(ids("sort=issues", twins)).toEqual([9, 5])
  })

  it("summarizes issues rather than averaging epics, and counts open epics with issues and none done as at risk", () => {
    expect(epicSummary(items)).toEqual({ total: 20, done: 6, percent: 30, atRisk: 1 })
    expect(epicSummary([])).toEqual({ total: 0, done: 0, percent: 0, atRisk: 0 })
    expect(items.filter(isAtRisk).map(({ id }) => id)).toEqual([4])
    expect(isAtRisk(epic(5, 3, 0, { state: "closed" }))).toBe(false)
  })

  it("counts unavailable issues in the summary, as the epic's total does", () => {
    const hidden = epic(1, 3, 1, {
      issues: [issue("acme/api", 1, { column: "done" }), issue("acme/api", 2), UNAVAILABLE],
    })
    expect(epicSummary([hidden])).toMatchObject({ total: 3, done: 1, percent: 33 })
  })

  it("says how many issues Tabulo could not read, and no cause, since a failed read counts as one past the limits", () => {
    expect(incompleteNotice({ children: 0 })).toBe("")
    expect(incompleteNotice({ children: 1 })).toBe(
      "Tabulo could not read 1 issue; it shows as unavailable. Refresh to try again.",
    )
    expect(incompleteNotice({ children: 12 })).toBe(
      "Tabulo could not read 12 issues; they show as unavailable. Refresh to try again.",
    )
  })

  it("handles empty progress without dividing by zero", () => {
    expect(completion({ total: 0, done: 0 })).toBe(0)
    expect(completion({ total: 3, done: 1 })).toBe(33)
  })
})

describe("open epics in the address", () => {
  it("adds and removes an epic by id while keeping the other parameters", () => {
    const start = new URLSearchParams("q=search&sort=issues")
    const two = withEpicOpen(withEpicOpen(start, 4, true), 12, true)
    expect([...readOpenEpics(two)]).toEqual(["4", "12"])
    expect(two.get("q")).toBe("search")
    expect([...readOpenEpics(withEpicOpen(two, 4, false))]).toEqual(["12"])
    expect(start.has("open")).toBe(false)
  })

  it("drops the parameter when no epic is open, and opens an epic once", () => {
    const one = withEpicOpen(new URLSearchParams(), 4, true)
    expect(withEpicOpen(one, 4, true).get("open")).toBe("4")
    expect(withEpicOpen(one, 4, false).has("open")).toBe(false)
    expect(readOpenEpics(new URLSearchParams("open=,")).size).toBe(0)
  })
})

describe("epic preview", () => {
  it("finds an issue of an epic by its current name, without regard to case", () => {
    const member = issue("acme/Web", 9, { title: "Checkout form", state: "closed" })
    const checkout = epic(1, 1, 1, { title: "Checkout", issues: [member] })
    const preview = findEpicPreview(answer([checkout]), "ACME/web#9")

    expect(preview).toEqual({
      issue: {
        key: "acme/web#9",
        owner: "acme",
        repo: "Web",
        number: 9,
        kind: "issue",
        title: "Checkout form",
        url: "https://forgejo.example/acme/Web/issues/9",
        closed: true,
      },
      read: member,
      epic: { id: 1, title: "Checkout", listed: checkout },
      points: null,
      describes: undefined,
    })
  })

  it("finds the issue that describes an epic, and the epic the same issue is in", () => {
    const describing = read("acme/api", 41, { title: "Search epic" })
    const search = epic(1, 0, 0, { title: "Ship search", issue: describing })
    const parent = epic(2, 1, 0, { issues: [issue("acme/api", 41, { title: "Search epic" })] })

    const alone = findEpicPreview(answer([search]), "acme/api#41")
    expect(alone).toMatchObject({ read: describing, epic: null, describes: search })
    expect(alone?.issue.title).toBe("Search epic")

    const both = findEpicPreview(answer([search, parent]), "acme/api#41")
    expect(both).toMatchObject({ epic: { id: 2, listed: parent }, describes: search })
  })

  it("names the epic and estimate of the issue that describes an epic by its own plan, also of an epic the page does not list", () => {
    const describing = read("acme/web", 9, { points: 8, epic: { id: 11, title: "Old" } })
    const dark = epic(12, 0, 0, { title: "Dark mode toggle", issue: describing })

    const preview = findEpicPreview(answer([dark]), "acme/web#9")

    expect(preview).toMatchObject({
      read: describing,
      epic: { id: 11, title: "Old", listed: undefined },
      points: 8,
      describes: dark,
    })
    expect(
      findEpicPreview(answer([dark, epic(11, 1, 0, { title: "Old" })]), "acme/web#9")?.epic?.listed,
    ).toMatchObject({ id: 11 })
  })

  it("finds an issue of a transferred repository under its new owner only", () => {
    const moved = issue("globex/web", 9)
    const data = answer([epic(1, 1, 0, { issues: [moved] })])

    expect(findEpicPreview(data, "globex/web#9")?.read).toBe(moved)
    expect(findEpicPreview(data, "acme/web#9")).toBeUndefined()
  })

  it("does not preview an unavailable issue or a reference nothing lists", () => {
    const data = answer([epic(1, 2, 0, { issue: UNAVAILABLE, issues: [UNAVAILABLE] })])

    expect(findEpicPreview(data, "acme/web#5")).toBeUndefined()
    expect(findEpicPreview(data, "acme/api")).toBeUndefined()
  })

  it("finds what a row writes into the address, under the same reference", () => {
    const data = answer([
      epic(1, 1, 0, { issue: read("acme/api", 41), issues: [issue("globex/sdk", 4)] }),
    ])
    const shownRef = (ref: string) => {
      const preview = findEpicPreview(data, ref)
      return preview === undefined ? undefined : issueRef(preview.issue)
    }

    expect(shownRef("acme/api#41")).toBe("acme/api#41")
    expect(shownRef("globex/sdk#4")).toBe("globex/sdk#4")
  })

  it("keeps an address it does not list while a repository failed to load", () => {
    const data = answer([], { failedRepos: [{ repo: "acme/web", message: "HTTP 500" }] })

    expect(epicPreviewMiss(data, "acme/web#5")).toBeNull()
  })

  it("closes an address it does not list saying which epics the page lists, as an issue of an epic closed before may be", () => {
    expect(epicPreviewMiss(answer([]), "ACME/web#5")).toEqual({
      title: "This page cannot show ACME/web#5",
      detail: "The page lists open epics and those closed in the last 14 days.",
    })
    expect(epicPreviewMiss(answer([], { incomplete: { children: 2 } }), "acme/web#5")).toEqual({
      title: "This page cannot show acme/web#5",
      detail:
        "Tabulo could not read every issue of these epics, so it may be one of them. The page lists open epics and those closed in the last 14 days.",
    })
    // The window is the Done window's length, however long ago the answer was read.
    expect(
      epicPreviewMiss(answer([], { closedSince: "2026-09-01T09:00:00.000Z" }), "acme/web#5")
        ?.detail,
    ).toBe("The page lists open epics and those closed in the last 14 days.")
    expect(epicPreviewMiss(answer([], { closedDays: 1 }), "acme/web#5")?.detail).toBe(
      "The page lists open epics and those closed in the last day.",
    )
  })

  it("never says an address is not among the epics while one holds an issue the member cannot read", () => {
    const hidden = (issues: ReadonlyArray<EpicIssue>, link: EpicLink | null = null) =>
      answer([epic(1, issues.length, 0), epic(2, issues.length, 0, { issues, issue: link })])
    const unavailable =
      "Some issues of these epics are not available to you, so it may be one of them. The page lists open epics and those closed in the last 14 days."

    for (const data of [
      hidden([issue("acme/api", 1), UNAVAILABLE]),
      hidden([issue("acme/api", 1)], UNAVAILABLE),
    ]) {
      expect(epicPreviewMiss(data, "acme/secret#5")).toEqual({
        title: "This page cannot show acme/secret#5",
        detail: unavailable,
      })
    }
    expect(
      epicPreviewMiss({ ...hidden([UNAVAILABLE]), incomplete: { children: 1 } }, "acme/secret#5")
        ?.detail,
    ).toBe(
      // An unread issue is Unavailable too, so an incomplete read claims nothing of access.
      "Tabulo could not read every issue of these epics, so it may be one of them. The page lists open epics and those closed in the last 14 days.",
    )
    // Every issue read, and none unavailable: an old address of a renamed repository may still
    // name an issue shown under its new name, so the title claims nothing either.
    expect(epicPreviewMiss(hidden([issue("acme/api", 1)]), "acme/secret#5")).toEqual({
      title: "This page cannot show acme/secret#5",
      detail: "The page lists open epics and those closed in the last 14 days.",
    })
  })

  it("belongs to the epic it is in, else the one it describes, among the epics shown", () => {
    const search = epic(1, 0, 0, { issue: read("acme/api", 41) })
    const parent = epic(2, 1, 0, { issues: [issue("acme/api", 41)] })
    const data = answer([search, parent])
    const home = (shown: ReadonlyArray<Epic>) => {
      const preview = findEpicPreview(data, "acme/api#41")
      return preview === undefined ? undefined : epicPreviewHome(preview, shown)
    }

    expect(home([search, parent])).toBe(epicSection(parent))
    expect(home([search])).toBe(epicSection(search))
    expect(home([])).toBeNull()
  })
})

describe("boardCardHref", () => {
  const card = (href: string | null) => {
    if (href === null) return null
    const url = new URL(href, "https://tabulo.example")
    return { path: url.pathname, query: [...url.searchParams] }
  }

  const design = { id: "k3x9q2m7", repos: ["Web", "docs"] }
  const everything = { id: "default", repos: ["api", "web", "docs"] }

  it("opens an open issue in the panel of a board that shows its repository", () => {
    expect(
      card(boardCardHref("Acme", design, { repo: "acme/Web", number: 12, state: "open" })),
    ).toEqual({ path: "/board/Acme/k3x9q2m7", query: [["card", "Web#12"]] })
    expect(
      card(boardCardHref("acme", everything, { repo: "API", number: 3, state: "open" })),
    ).toEqual({ path: "/board/acme", query: [["card", "API#3"]] })
  })

  it("has no board address for what no board shows", () => {
    const open = { repo: "acme/web", number: 12, state: "open" } as const
    expect(boardCardHref("acme", design, { ...open, repo: "acme/api" })).toBeNull()
    expect(boardCardHref("acme", undefined, open)).toBeNull()
    expect(boardCardHref("acme", everything, { ...open, repo: "globex/web" })).toBeNull()
    expect(boardCardHref("acme", everything, { ...open, state: "closed" })).toBeNull()
  })
})

describe("newestBoard", () => {
  const board = (repos: ReadonlyArray<string> | undefined, dataUpdatedAt: number) => ({
    data: repos === undefined ? undefined : { id: "default", repos },
    dataUpdatedAt,
  })

  it("links to the board as its newest read has it, from the board or its plan", () => {
    expect(newestBoard([board(["api", "mobile"], 1000), board(["api"], 2000)])?.repos).toEqual([
      "api",
    ])
    expect(newestBoard([board(["api", "mobile"], 3000), board(["api"], 2000)])?.repos).toEqual([
      "api",
      "mobile",
    ])
    expect(newestBoard([board(undefined, 0), board(["web"], 2000)])?.repos).toEqual(["web"])
    expect(newestBoard([board(undefined, 0), board(undefined, 0)])).toBeUndefined()
  })
})

describe("epic record writes", () => {
  const rename = {
    _tag: "EpicUpdate",
    org: "acme",
    epic: 4,
    version: 2,
    title: "Search v2",
    state: "open",
    was: { title: "Search", state: "open" },
  } as const

  it("checks a title before it is sent", () => {
    expect(epicTitleError("  ")).toBe("Give the epic a title.")
    expect(epicTitleError("x".repeat(256))).toBe("A title has at most 255 characters.")
    expect(epicTitleError("Ship\u0000search")).toBe("A title cannot hold that character.")
    expect(epicTitleError(" Ship search ")).toBeUndefined()
  })

  it("keeps the draft when the write named an older version of the epic, and reads it again", () => {
    const outcome = epicFailedOutcome(rename, new RequestFailed("Conflict", 409, "plan_changed"))
    expect(outcome.notice.title).toBe("Could not rename “Search”")
    // A 409 proves only that the write named an older version: the member's own write whose answer
    // was lost may have changed it, and the page may have read the change before the member sent.
    expect(outcome.notice.detail).toBe(
      "This change was made on an older version of the epic. Tabulo reads the epic again; look at it, then try again.",
    )
    expect(outcome.again).toEqual({
      _tag: "Rename",
      seen: { id: 4, version: 2, title: "Search", state: "open" },
      draft: "Search v2",
      conflict: { _tag: "Reading" },
    })
  })

  it("builds a rename, close, reopen, or deletion from the epic as the member saw it", () => {
    const seen = seenEpic(epic(4, 3, 1, { title: "Search", version: 2 }))

    expect(epicUpdate("acme", seen, { title: "Search v2" })).toEqual(rename)
    expect(epicUpdate("acme", seen, { state: "closed" })).toEqual({
      ...rename,
      title: "Search",
      state: "closed",
    })
    expect(epicDelete("acme", seen)).toEqual({
      _tag: "EpicDelete",
      org: "acme",
      epic: 4,
      version: 2,
      title: "Search",
    })
  })

  it("keeps the epic a rename's dialog opened with whatever the page reads since", () => {
    const opened: EpicDialogState = {
      _tag: "Rename",
      seen: { id: 4, version: 2, title: "Search", state: "open" },
      draft: "Search v2",
    }
    const someoneElses = [epic(4, 0, 0, { title: "Other member", version: 3 })]

    expect(rebaseRename(opened, someoneElses)).toBe(opened)
    expect(renameNotice(opened)).toEqual({ message: undefined, sends: true })
  })

  it("names the change a rename found once a read shows it, and sends against it", () => {
    const refused = epicFailedOutcome(rename, new RequestFailed("Conflict", 409, "plan_changed"))
      .again as Extract<EpicDialogState, { _tag: "Rename" }>
    expect(renameNotice(refused)).toEqual({
      message: "Your rename was made on an older version of the epic. Tabulo reads the epic again…",
      sends: false,
    })

    // A read from before their change shows nothing of it.
    expect(rebaseRename(refused, [epic(4, 0, 0, { title: "Search", version: 2 })])).toBe(refused)
    const now = epic(4, 0, 0, { title: "Other member", state: "closed", version: 3 })
    const rebased = rebaseRename(refused, [now]) as Extract<EpicDialogState, { _tag: "Rename" }>
    expect(rebased).toEqual({
      _tag: "Rename",
      seen: { id: 4, version: 3, title: "Other member", state: "closed" },
      draft: "Search v2",
      conflict: { _tag: "Changed", was: "Search" },
    })
    expect(renameNotice(rebased)).toEqual({
      message:
        "Your rename was made on an older version of the epic. The epic is now “Other member”, closed; Rename gives it your title in place of that.",
      sends: true,
    })
    // Once taken, a later read changes nothing: the member saves against what the dialog named.
    expect(rebaseRename(rebased, [{ ...now, title: "Third", version: 4 }])).toBe(rebased)
    expect(epicUpdate("acme", rebased.seen, { title: rebased.draft })).toMatchObject({
      version: 3,
      title: "Search v2",
      state: "closed",
    })
  })

  it("says when the read after a conflict failed, and offers to read again, keeping the draft", () => {
    const refused = epicFailedOutcome(rename, new RequestFailed("Conflict", 409, "plan_changed"))
      .again as Extract<EpicDialogState, { _tag: "Rename" }>

    expect(renameNotice(refused, true)).toEqual({
      message:
        "Your rename was made on an older version of the epic, and Tabulo could not read the epic again. Read again to see what it is now; your title stays here.",
      sends: false,
      readAgain: true,
    })
    expect(refused.draft).toBe("Search v2")
    // A read that succeeds then names what the epic is now, as without the failure.
    const now = epic(4, 0, 0, { title: "Other member", version: 3 })
    const rebased = rebaseRename(refused, [now]) as Extract<EpicDialogState, { _tag: "Rename" }>
    expect(renameNotice(rebased, true)).toMatchObject({ sends: true })
    expect(renameNotice(rebased, true).readAgain).toBeUndefined()
  })

  it("waits while the page's read lists the epic no longer, which does not tell a deletion from an older close", () => {
    const refused = epicFailedOutcome(rename, new RequestFailed("Conflict", 409, "plan_changed"))
      .again as Extract<EpicDialogState, { _tag: "Rename" }>
    const unlisted = rebaseRename(refused, []) as Extract<EpicDialogState, { _tag: "Rename" }>

    expect(unlisted).toMatchObject({ draft: "Search v2", conflict: { _tag: "Unlisted" } })
    expect(renameNotice(unlisted)).toEqual({
      message:
        "Your rename was made on an older version of the epic, and the page lists the epic no longer: it may be deleted, or closed longer ago than the page lists closed epics. Rename waits until the page lists it again.",
      sends: false,
    })
    // Another read without it changes nothing, so the page renders it once.
    expect(rebaseRename(unlisted, [epic(5, 0, 0, { version: 9 })])).toBe(unlisted)
    // A read that lists it again names what it is now, and the member may send against it.
    const back = rebaseRename(unlisted, [
      epic(4, 0, 0, { title: "Other member", state: "open", version: 4 }),
    ]) as Extract<EpicDialogState, { _tag: "Rename" }>
    expect(back).toMatchObject({
      seen: { id: 4, version: 4, title: "Other member", state: "open" },
      draft: "Search v2",
      conflict: { _tag: "Changed", was: "Search" },
    })
    expect(renameNotice(back).sends).toBe(true)
  })

  it("says the limit, and offers the dialog again, when the organization has 100 open epics", () => {
    const add = { _tag: "EpicCreate", org: "acme", title: "One more" } as const
    const outcome = epicFailedOutcome(
      add,
      new RequestFailed("An organization can have at most 100 open epics", 400, undefined),
    )
    const limit = "An organization can have at most 100 open epics."
    expect(outcome.notice).toMatchObject({
      title: "Could not add the epic “One more”",
      detail: limit,
    })
    expect(outcome.again).toEqual({ _tag: "Add", draft: "One more", error: limit })
  })

  it("never quotes the answer of a write that may have been saved, which a gateway may have written", () => {
    const gateway = new RequestFailed("The change was not saved", 503, "upstream_failed")
    for (const write of [rename, { ...rename, title: "Search", state: "closed" } as const]) {
      const { notice } = epicFailedOutcome(write, gateway)
      expect(notice.title).toMatch(/^Could not confirm that “Search” was/)
      expect(notice.detail).toBe("Tabulo reads the epics again to show whether it was saved.")
    }
    const choice = {
      _tag: "Epic",
      org: "acme",
      key: "acme/api#1",
      repo: "api",
      repoId: 1,
      number: 1,
      fromNew: true,
      epic: { id: 4, title: "Search" },
    } as const
    expect(epicFailedNotice(choice, gateway, "unknown")).toEqual({
      tone: "warning",
      title: {
        before: "Could not confirm the epic of ",
        issue: { repo: "api", number: 1 },
        after: "",
      },
      detail: "Tabulo reads the plan again to show whether it was saved.",
    })
    // A refusal below 500 is the server's own, and says why.
    expect(
      epicFailedNotice(choice, new RequestFailed("No such issue", 404, undefined), "failed").detail,
    ).toBe("No such issue.")
  })

  it("never offers a write that may have been saved again", () => {
    const close = { ...rename, title: "Search", state: "closed" } as const
    const outcome = epicFailedOutcome(close, new RequestFailed("Bad gateway", 502, undefined))
    expect(outcome.notice.title).toBe("Could not confirm that “Search” was closed")
    expect(outcome.again).toBeUndefined()
    const lost = epicFailedOutcome(rename, new TypeError("Failed to fetch"))
    expect(lost.notice.title).toBe("Could not confirm that “Search” was renamed")
    expect(lost.again).toBeUndefined()
  })

  it("offers nothing again once the server answers that the epic was deleted", () => {
    const outcome = epicFailedOutcome(rename, new RequestFailed("Gone", 404, "epic_not_found"))
    expect(outcome.notice.detail).toBe("The epic was deleted.")
    expect(outcome.again).toBeUndefined()
  })

  it("keeps a failed rename's draft whether its answer comes before or after its dialog says it closed", () => {
    const opened: EpicDialogState = {
      _tag: "Rename",
      seen: seenEpic(epic(4, 0, 0)),
      draft: "Search",
    }
    const { again } = epicFailedOutcome(rename, new RequestFailed("Conflict", 409, "plan_changed"))
    if (again === undefined) throw new Error("no dialog to open again")
    const ending = (events: ReadonlyArray<DialogEvent>) =>
      events.reduce<EpicDialogState | null>(nextDialog, opened)
    const saved = { _tag: "Saved" } as const
    const closed = { _tag: "Closed", saved: true } as const
    const failed = { _tag: "Failed", again } as const

    expect(ending([saved, closed, failed])).toBe(again)
    // A fast refusal may come before the dialog's element says it closed.
    expect(ending([saved, failed, closed])).toBe(again)
    // A dialog the member dismissed closes, and a failed write leaves another open dialog as it is.
    expect(ending([{ _tag: "Closed", saved: false }])).toBeNull()
    expect(nextDialog({ _tag: "Import" }, failed)).toEqual({ _tag: "Import" })
  })
})

describe("import from labels", () => {
  const COPIES =
    "The import reads these repositories again when it runs and copies the title of each new epic it adds, those of private repositories included, where everyone who can see the organization can read them. An epic it imported before keeps its title."

  it("lists what the dry run would import, marks private titles, and says what it skips unread", () => {
    expect(
      previewText({
        preview: [
          { title: "Search", private: false },
          { title: "Payroll", private: true },
        ],
        unread: 3,
      }),
    ).toMatchObject({
      title: "2 epics to import",
      privacyNote: `The title marked private comes from a private repository. ${COPIES}`,
      unreadNote:
        "Tabulo has no Forgejo requests left to look up 3 children, so the import skips them unread. Import fewer repositories at a time to read them.",
    })
    expect(
      previewText({
        preview: [
          { title: "Payroll", private: true },
          { title: "Billing", private: true },
        ],
        unread: 1,
      }),
    ).toMatchObject({
      title: "2 epics to import",
      privacyNote: `The 2 titles marked private come from private repositories. ${COPIES}`,
      unreadNote:
        "Tabulo has no Forgejo requests left to look up 1 child, so the import skips it unread. Import fewer repositories at a time to read it.",
    })
  })

  it("offers the import with no new titles, which adds back children removed since", () => {
    const text = previewText({ preview: [], unread: 0 })
    expect(text).toMatchObject({ title: "No new epic titles", action: "Import" })
    expect(text.about).toBe(
      "Tabulo found no epic in these repositories that it has not imported. Importing again adds back children removed from imported epics, and adds children listed since.",
    )
    expect(
      previewText({ preview: [{ title: "Search", private: false }], unread: 0 }),
    ).toMatchObject({
      title: "1 epic to import",
      action: "Import 1 epic",
      about: "The import adds these epics, with their children.",
    })
  })

  it("says on every dry run that the import copies the title of each new epic it adds, private ones too", () => {
    // A title labeled after the check, in a private repository, is copied all the same; one
    // imported before stays.
    for (const preview of [
      { preview: [], unread: 0 },
      { preview: [{ title: "Search", private: false }], unread: 0 },
    ]) {
      expect(previewText(preview).privacyNote).toBe(COPIES)
    }
  })

  it("words the result for people, and says what a rerun added and skipped", () => {
    const skipped = { pulls: 2, unavailable: 1, unread: 0, claimed: 3, full: 0 }
    expect(importResultText({ epics: 3, issues: 41, skipped })).toEqual({
      title: "Added 3 epics and 41 issues.",
      detail:
        "Skipped 2 pull requests, 1 reference to no issue you can read, and 3 issues already in another epic.",
    })
    expect(
      importResultText({
        epics: 0,
        issues: 0,
        skipped: { pulls: 0, unavailable: 0, unread: 0, claimed: 0, full: 0 },
      }),
    ).toEqual({
      title: "Nothing added",
      detail: "The import found no new epic and no child to add.",
    })
    expect(importResultText({ epics: 0, issues: 0, skipped })).toEqual({
      title: "Nothing added",
      detail:
        "Skipped 2 pull requests, 1 reference to no issue you can read, and 3 issues already in another epic.",
    })
    expect(
      importResultText({
        epics: 0,
        issues: 1,
        skipped: { pulls: 0, unavailable: 0, unread: 0, claimed: 0, full: 0 },
      }),
    ).toEqual({ title: "Added 1 issue.", detail: "" })
  })

  it("takes a failed check as a failure, and an import whose answer may follow a save as unknown", () => {
    const unconfirmed = {
      title: "Could not confirm the import",
      detail:
        "Tabulo could not tell whether the import was saved. The Epics page reads itself again; look there, then check these repositories again before you import.",
      unconfirmed: true,
    }
    const incomplete = new RequestFailed("Tabulo imported nothing", 503, "import_incomplete")
    expect(importFailure("import", incomplete)).toEqual(unconfirmed)
    expect(importFailure("import", new RequestFailed("Bad gateway", 502, undefined))).toEqual(
      unconfirmed,
    )
    expect(importFailure("import", new TypeError("Failed to fetch"))).toEqual(unconfirmed)
    expect(
      importFailure("import", new RequestFailed("web is gone", 400, "repos_unavailable")),
    ).toEqual({ title: "Nothing was imported", detail: "web is gone", unconfirmed: false })
    expect(importFailure("check", incomplete)).toEqual({
      title: "Could not check these repositories",
      detail: "Tabulo imported nothing",
      unconfirmed: false,
    })
  })
})

describe("an epic picker's choices", () => {
  const listed = [
    { id: 3, title: "Search" },
    { id: 5, title: "Search" },
    { id: 8, title: "Billing" },
  ]

  it("tells open epics of one title apart by their ids", () => {
    expect(epicChoices(listed, null, "")).toEqual({
      unlisted: null,
      shown: [
        { id: 3, title: "Search", twin: true },
        { id: 5, title: "Search", twin: true },
        { id: 8, title: "Billing", twin: false },
      ],
    })
    expect(epicChoices(listed, null, "bill").shown).toEqual([
      { id: 8, title: "Billing", twin: false },
    ])
    expect(sharedTitles([...listed, { id: 9, title: "Billing" }])).toEqual(new Set([3, 5, 8, 9]))
  })

  it("tells the chips of two epics of one title apart once the page knows of both", () => {
    const onCards = [{ id: 1, title: "Draft" }, null, { id: 1, title: "Draft" }, undefined]
    // The cards show one Draft: nothing to tell apart.
    expect(knownTwins(onCards)).toEqual(new Set())
    // The open epics a picker read show another, case aside.
    expect(knownTwins([...onCards, { id: 6, title: "draft" }, { id: 2, title: "Other" }])).toEqual(
      new Set([1, 6]),
    )
    expect(epicChipText({ id: 1, title: "Draft" }, true)).toEqual({
      tooltip: "Epic: Draft (#1)",
      label: "Epic: Draft, epic 1",
    })
    expect(epicChipText({ id: 2, title: "Other" }, false)).toEqual({
      tooltip: "Epic: Other",
      label: "Epic: Other",
    })
  })

  it("tells chips apart by the open epics a picker read only while that read is no older than the page's", () => {
    const onRows = [{ id: 1, title: "Twin" }]
    // The picker read Twin #2 before someone renamed it; the page's own read shows only #1.
    const picked = {
      epics: [
        { id: 1, title: "Twin" },
        { id: 2, title: "Twin" },
      ],
      readAt: 1_000,
    }

    expect(chipTwins(onRows, picked, 1_000)).toEqual(new Set([1, 2]))
    expect(chipTwins(onRows, picked, 1_001)).toEqual(new Set())
    expect(chipTwins(onRows, undefined, 0)).toEqual(new Set())
    // Twins on the page's own rows show whatever the picker read.
    expect(chipTwins([...onRows, { id: 2, title: "twin" }], picked, 1_001)).toEqual(new Set([1, 2]))
  })

  it("takes titles that the server orders as one, case and accents aside, for one title", () => {
    expect(
      sharedTitles([
        { id: 1, title: "Draft" },
        { id: 2, title: "draft" },
        { id: 3, title: "Dräft" },
        { id: 4, title: "Drafts" },
      ]),
    ).toEqual(new Set([1, 2, 3]))
  })

  it("says of the issue's epic only that the open epics leave it out", () => {
    expect(epicChoices(listed, { id: 9, title: "Old" }, "sea")).toEqual({
      unlisted: { id: 9, title: "Old", said: "Not among the open epics" },
      shown: [
        { id: 3, title: "Search", twin: true },
        { id: 5, title: "Search", twin: true },
      ],
    })
    expect(epicChoices(listed, { id: 8, title: "Billing" }, "").unlisted).toBeNull()
  })
})
