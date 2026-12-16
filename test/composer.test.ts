import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { RequestFailed, readClock, sentRead } from "../src/client/api.ts"
import { keepNameOwners } from "../src/client/board/board-sync.ts"
import { composerRepo, creatableRepos } from "../src/client/board/board-view.ts"
import {
  type AfterCreateFailure,
  afterCreateFailure,
  askComposer,
  composerHolds,
  composerOf,
  composerTitles,
  createdAsMade,
  createdDetail,
  createFailedNotice,
  discardTitle,
  dismissCreateFailure,
  draftRepos,
  editOnBoard,
  keepCreateFailure,
  listingRead,
  newIssueRepos,
  offeredRepos,
  refuseRepo,
  rememberedComposerRepo,
  type SprintsNow,
  showingBoard,
  takeComposerRequest,
} from "../src/client/board/composer.ts"
import { madeCreate } from "../src/client/board/writes.ts"
import type { KeyValueStorage } from "../src/client/stored-data.ts"
import type { Board, BoardColumn, OrgRepo } from "../src/shared/api.ts"
import { testReadRepos, testRepoId } from "./fixtures.ts"

/** A board with no active sprint, on a page that shows the sprint's issues once it has one. */
const NO_SPRINT: SprintsNow = { active: null, all: false, sprints: [] }

const TODO: BoardColumn = { _tag: "Todo", key: "todo", title: "Todo" }
const BLOCKED: BoardColumn = {
  _tag: "Status",
  key: "Status/Blocked",
  title: "Blocked",
  label: { id: 7, name: "Status/Blocked", color: "dc2626", exclusive: true },
}
const DONE: BoardColumn = { _tag: "Done", key: "done", title: "Done" }

/** A board of acme over `repos` that shows `columns` of Todo, Blocked, and Done. */
const boardShowing = (
  columns: ReadonlyArray<BoardColumn>,
  repos: ReadonlyArray<string> = ["web"],
): Board => ({
  org: "acme",
  board: {
    id: "k3x9q2m7",
    name: "Design",
    repos: [...repos],
    unreadableRepos: 0,
    columns: ["todo", "Status/Blocked", "done"],
    hidden: [TODO, BLOCKED, DONE].filter((each) => !columns.includes(each)).map((each) => each.key),
    version: 4,
  },
  viewerCanArrange: true,
  columns: [...columns],
  allColumns: [TODO, BLOCKED, DONE],
  cards: [],
  failedRepos: [],
  readRepos: testReadRepos(repos),
  closedSince: "2026-10-24T09:00:00.000Z",
  sprint: null,
  sprintSince: null,
  sprintLimit: "2026-08-09T09:00:00.000Z",
})

const API = { name: "api", repoId: testRepoId("api") }
const WEB = { name: "web", repoId: testRepoId("web") }

/** A page's storage that keeps `items`. */
const storageOf = (items: Map<string, string>): KeyValueStorage => ({
  get length() {
    return items.size
  },
  key: (index: number) => [...items.keys()][index] ?? null,
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => {
    items.set(key, value)
  },
  removeItem: (key: string) => {
    items.delete(key)
  },
})

const failedCreate = madeCreate(
  { org: "acme", board: "k3x9q2m7" },
  { repo: "web", repoId: testRepoId("web"), title: "Fix the login", column: "Status/Blocked" },
  "2026-11-09T12:00:00Z",
)

describe("the titles typed in composers", () => {
  it("go only to the repository they were typed for, whatever the member chose in another composer", () => {
    // The member typed a title in Todo while it showed web (12), then pressed Escape; a refresh gave
    // web's name to repository 34, which the member then chose in another column's composer.
    const at = { org: "acme", board: "q2w4e6r8", column: "todo" }
    const web = { name: "web", repoId: 12 }
    const replacement = { name: "web", repoId: 34 }
    composerTitles.edit(at, () => "Fix the login")
    draftRepos.keep(at, web)

    // Reopened, Todo asks for a repository rather than send the title to the replacement.
    expect(composerHolds(at, [replacement], replacement, null)).toBeUndefined()
    // Chosen in that composer, the title goes there.
    draftRepos.keep(at, replacement)
    expect(composerHolds(at, [replacement], null, null)).toEqual(replacement)
    // With no title, the composer holds the page's choice.
    discardTitle(at)
    expect(composerHolds(at, [replacement], web, null)).toBeUndefined()
    expect(composerHolds(at, [replacement], replacement, null)).toEqual(replacement)
  })

  it("ask for a repository for a title kept with none, as one typed before composers kept one", () => {
    const at = { org: "acme", board: "q2w4e6r8", column: "Status/Review" }
    const web = { name: "web", repoId: 34 }
    composerTitles.edit(at, () => "Fix the login")

    expect(draftRepos.read(at)).toBeNull()
    expect(composerHolds(at, [web], null, null)).toBeUndefined()
    expect(composerHolds(at, [web], web, web)).toBeUndefined()
    // A title emptied takes its repository with it.
    draftRepos.keep(at, web)
    composerTitles.edit(at, () => "")
    expect(draftRepos.read(at)).toBeNull()
  })

  it("belong to the board and column they were typed in", () => {
    // Round 16: drafts were kept by column only, so another board's composer showed the title.
    const design = { org: "acme", board: "k3x9q2m7", column: "todo" }
    composerTitles.edit(design, () => "Fix the login")

    expect(composerTitles.read(design)).toBe("Fix the login")
    expect(composerTitles.read({ ...design, board: "default" })).toBe("")
    expect(composerTitles.read({ ...design, column: "Status/Blocked" })).toBe("")
    expect(composerTitles.read({ ...design, org: "ACME" })).toBe("Fix the login")
  })

  it("make an edit once from the title as it is", () => {
    const at = { org: "acme", board: "default", column: "Status/Blocked" }
    composerTitles.edit(at, () => "Fix the login")
    const seen: Array<string> = []

    composerTitles.edit(at, (title) => {
      seen.push(title)
      return `${title} page`
    })

    expect(seen).toEqual(["Fix the login"])
    expect(composerTitles.read(at)).toBe("Fix the login page")
  })
})

describe("a title typed before drafts named their board", () => {
  it("goes once to the first composer of its organization and column that opens", () => {
    // Round 18: a tab open across the deploy kept the title under the organization and column, and
    // the composer showed none.
    const items = new Map([["tabulo.board.draft.acme.Status/Blocked", "Fix the login"]])
    const global = globalThis as { sessionStorage?: KeyValueStorage }
    global.sessionStorage = storageOf(items)
    try {
      const at = { org: "Acme", board: "q8w2e4r6", column: "Status/Blocked" }

      expect(composerTitles.read({ ...at, column: "todo" })).toBe("")
      expect(composerTitles.read(at)).toBe("Fix the login")
      expect(composerTitles.read({ ...at, board: "z1x3c5v7" })).toBe("")
      expect(composerTitles.read(at)).toBe("Fix the login")
      expect(Object.fromEntries(items)).toEqual({
        "tabulo.board.draft-v2.acme/q8w2e4r6.Status/Blocked": JSON.stringify({
          title: "Fix the login",
          repo: null,
        }),
      })
    } finally {
      delete global.sessionStorage
    }
  })
})

describe("the repository a title keeps across a reload", () => {
  const key = (column: string) => `tabulo.board.draft-v2.acme/y7u9i1o3.${column}`
  const titleKey = (column: string) => `tabulo.board.draft.acme/y7u9i1o3.${column}`

  it("is none for a title of only spaces, and none for a title kept before composers kept one", () => {
    // Round 106: storage kept no title of only spaces, but kept its repository, which a title
    // begun after a reload then went to while the composer asked.
    const items = new Map<string, string>()
    const global = globalThis as { sessionStorage?: KeyValueStorage }
    global.sessionStorage = storageOf(items)
    try {
      const spaces = { org: "acme", board: "y7u9i1o3", column: "todo" }
      composerTitles.edit(spaces, () => " ")
      draftRepos.keep(spaces, API)
      expect(draftRepos.read(spaces)).toBeNull()
      expect(items.has(key("todo"))).toBe(false)

      // A title the tab kept before composers kept a repository: the composer asks for one, also
      // once another repository took web's name.
      const at = { org: "acme", board: "y7u9i1o3", column: "Status/Blocked" }
      items.set(titleKey("Status/Blocked"), "Fix the login")
      expect(composerTitles.read(at)).toBe("Fix the login")
      expect(composerHolds(at, [API, { name: "web", repoId: 99 }], WEB, API)).toBeUndefined()
      discardTitle(at)
      discardTitle(spaces)
    } finally {
      delete global.sessionStorage
    }
  })

  it("is none for a title kept alone that reads as a draft", () => {
    // Round 108: a title the member typed as text that reads as a draft came back as its title
    // alone, and went to the repository it named.
    const typedText = JSON.stringify({ title: "Fix login", repo: { name: "public", repoId: 22 } })
    const items = new Map([[titleKey("Status/Done"), typedText]])
    const global = globalThis as { sessionStorage?: KeyValueStorage }
    global.sessionStorage = storageOf(items)
    try {
      const at = { org: "acme", board: "y7u9i1o3", column: "Status/Done" }
      expect(composerTitles.read(at)).toBe(typedText)
      expect(draftRepos.read(at)).toBeNull()
      expect(composerHolds(at, [{ name: "public", repoId: 22 }], null, null)).toBeUndefined()
      expect(Object.fromEntries(items)).toEqual({
        [key("Status/Done")]: JSON.stringify({ title: typedText, repo: null }),
      })
      discardTitle(at)
    } finally {
      delete global.sessionStorage
    }
  })

  it("keeps a title kept alone until storage keeps it as a draft", () => {
    // Round 109: the title kept alone was let go before its draft, which storage refused, so a
    // reload lost it.
    const items = new Map([[titleKey("Status/Triage"), "Fix the login page for every member"]])
    let full = true
    const global = globalThis as { sessionStorage?: KeyValueStorage }
    global.sessionStorage = {
      ...storageOf(items),
      get length() {
        return items.size
      },
      setItem: (name: string, value: string) => {
        if (full && value.length > 40) throw new Error("QuotaExceededError")
        items.set(name, value)
      },
    }
    try {
      const at = { org: "acme", board: "y7u9i1o3", column: "Status/Triage" }
      expect(composerTitles.read(at)).toBe("Fix the login page for every member")
      expect(Object.fromEntries(items)).toEqual({
        [titleKey("Status/Triage")]: "Fix the login page for every member",
      })
      // Another board's composer of the column takes no title this one took.
      expect(composerTitles.read({ ...at, board: "z1x3c5v7" })).toBe("")

      full = false
      composerTitles.edit(at, (title) => `${title}!`)
      expect(Object.fromEntries(items)).toEqual({
        [key("Status/Triage")]: JSON.stringify({
          title: "Fix the login page for every member!",
          repo: null,
        }),
      })
      discardTitle(at)
    } finally {
      delete global.sessionStorage
    }
  })

  it("is the one kept with that title, whichever write storage refused since", () => {
    // Round 107: the title and its repository were kept apart, so a longer title that did not fit
    // kept the old title, and the repository chosen next, which did, went with it.
    const items = new Map<string, string>()
    const quota = { ...storageOf(items) }
    const global = globalThis as { sessionStorage?: KeyValueStorage }
    global.sessionStorage = {
      ...quota,
      get length() {
        return items.size
      },
      setItem: (name: string, value: string) => {
        if (value.length > 80) throw new Error("QuotaExceededError")
        items.set(name, value)
      },
    }
    try {
      const at = { org: "acme", board: "y7u9i1o3", column: "Status/Review" }
      const privateRepo = { name: "private", repoId: 21 }
      composerTitles.edit(at, () => "Private fix")
      draftRepos.keep(at, privateRepo)
      composerTitles.edit(at, () => "Private fix of the login page for every member of the team")
      draftRepos.keep(at, { name: "public", repoId: 22 })

      // A reload reads what storage kept: the first title with its own repository.
      expect(JSON.parse(items.get(key("Status/Review")) ?? "null")).toEqual({
        title: "Private fix",
        repo: privateRepo,
      })
      discardTitle(at)
    } finally {
      delete global.sessionStorage
    }
  })
})

describe("the repository the composers remember", () => {
  it("is kept by its name and id, and a name kept without its id is none", () => {
    const items = new Map<string, string>()
    const global = globalThis as { localStorage?: KeyValueStorage }
    global.localStorage = storageOf(items)
    try {
      expect(rememberedComposerRepo.read("acme")).toBeNull()
      rememberedComposerRepo.write("Acme", WEB)
      expect(rememberedComposerRepo.read("acme")).toEqual(WEB)

      // Kept before the id was: the composer offers its first repository rather than one that may
      // have taken the name since.
      items.set("tabulo.board.new-issue-repo.acme", "web")
      expect(rememberedComposerRepo.read("acme")).toBeNull()
      items.set("tabulo.board.new-issue-repo.acme", JSON.stringify({ name: "web" }))
      expect(rememberedComposerRepo.read("acme")).toBeNull()
    } finally {
      delete global.localStorage
    }
  })
})

describe("Discard of a title", () => {
  it("takes back the notice that its new issue was not created, whose Edit has nothing to open", () => {
    // Round 17: the notice stayed, and its Edit opened an empty composer.
    const at = { org: "acme", board: "default", column: "todo" }
    composerTitles.edit(at, () => "Fix the login")
    const shown = new Set(["todo", "Status/Blocked"])
    for (const column of shown) keepCreateFailure({ ...at, column }, () => shown.delete(column))

    discardTitle(at)

    expect(composerTitles.read(at)).toBe("")
    expect([...shown]).toEqual(["Status/Blocked"])
    dismissCreateFailure({ ...at, column: "Status/Blocked" })
  })
})

describe("an Edit that asks for a composer", () => {
  it("opens it where a page shows the board, and otherwise waits for the board to show", () => {
    const at = { org: "acme", board: "k3x9q2m7", column: "Status/Blocked", repo: WEB }

    // On the Plan page or another board: the member goes to the board, which takes the request.
    expect(askComposer(at)).toBe(false)
    expect(takeComposerRequest({ org: "acme", board: "default" })).toBeNull()
    expect(takeComposerRequest({ org: "Acme", board: "k3x9q2m7" })).toEqual(at)
    expect(takeComposerRequest({ org: "acme", board: "k3x9q2m7" })).toBeNull()

    // On the board itself: the page opens it in place.
    const leave = showingBoard({ org: "acme", board: "k3x9q2m7" })
    expect(askComposer(at)).toBe(true)
    expect(takeComposerRequest({ org: "acme", board: "k3x9q2m7" })).toEqual(at)
    leave()
    expect(askComposer(at)).toBe(false)
    takeComposerRequest(at)
  })

  it("restores the draft with the repository its title went to, or asks for one once it left", () => {
    // Round 17: the draft took the repository remembered from another board's composer, or the
    // only one left on the board, and Add created the issue where the member never sent it.
    const asked = composerOf("acme", { ...failedCreate, column: "todo" })
    expect(asked).toEqual({ org: "acme", board: "k3x9q2m7", column: "todo" })
    // The member typed the title while the composer held web, which the title keeps.
    composerTitles.edit(asked, () => "Fix the login")
    draftRepos.keep(asked, WEB)
    const page = (repos: ReadonlyArray<string>) => ({
      board: boardShowing([TODO, BLOCKED, DONE], repos),
      canCreate: true,
      filteredOut: false,
      listingRead: true,
    })

    const opened = editOnBoard(asked, page(["api", "web"]))
    expect(opened).toEqual({ _tag: "Open", column: "todo" })
    // The member chose api in another composer since, which the composers remember.
    expect(composerHolds(asked, [API, WEB], API, API)).toEqual(WEB)

    // A settings save took web off the board: the composer asks, and Add waits for a choice.
    expect(editOnBoard(asked, page(["api"]))).toEqual(opened)
    expect(composerHolds(asked, [API], API, WEB)).toBeUndefined()
    discardTitle(asked)
  })

  it("keeps a repository chosen in a composer only with its title, and Edit replaces none", () => {
    // Round 105: a choice in an empty composer stayed with it, so a title begun later while it
    // asked went there; and an old failure's Edit put back the repository the member changed since.
    const at = { org: "acme", board: "k3x9q2m7", column: "Status/Blocked" }
    draftRepos.keep(at, API)
    expect(draftRepos.read(at)).toBeNull()
    composerTitles.edit(at, () => "F")
    expect(composerHolds(at, [WEB], WEB, null)).toBeUndefined()

    // A new issue from here failed in web; the member chose api there and typed another title.
    draftRepos.keep(at, WEB)
    draftRepos.keep(at, API)
    composerTitles.edit(at, () => "Fix the build")
    const opened = editOnBoard(at, {
      board: boardShowing([TODO, BLOCKED, DONE], ["api", "web"]),
      canCreate: true,
      filteredOut: false,
      listingRead: true,
    })
    expect(opened).toEqual({ _tag: "Open", column: "Status/Blocked" })
    expect(composerHolds(at, [API, WEB], WEB, WEB)).toEqual(API)
    discardTitle(at)
  })

  it("offers the board's repositories with the id the organization's listing names each by, and none it cannot name", () => {
    const listed = (name: string, fields: Partial<OrgRepo> = {}): OrgRepo => ({
      name,
      fullName: `acme/${name}`,
      repoId: testRepoId(name),
      private: true,
      archived: false,
      ...fields,
    })
    const board = {
      ...boardShowing([TODO, DONE], ["api", "web", "docs", "old", "mobile"]),
      failedRepos: [{ repo: "docs", message: "Forgejo did not respond" }],
    }
    const listing = [
      listed("web"),
      listed("api", { repoId: 41 }),
      listed("docs"),
      listed("old", { archived: true }),
    ]

    // mobile is not in the listing, docs failed to load, and old is archived.
    expect(creatableRepos(board, listing)).toEqual([
      { name: "api", repoId: 41 },
      { name: "web", repoId: testRepoId("web") },
    ])
    // While the listing loads, the page cannot say which repository the member chose.
    expect(creatableRepos(board, undefined)).toEqual([])
  })

  it("offers a repository the listing names in another case, so the composer asks once another took its name", () => {
    const listed = (name: string, repoId: number): OrgRepo => ({
      name,
      fullName: `acme/${name}`,
      repoId,
      private: true,
      archived: false,
    })
    const board = {
      ...boardShowing([TODO, DONE], ["Web", "api"]),
      failedRepos: [{ repo: "API", message: "Forgejo did not respond" }],
    }
    // Web, 12, was renamed away, and the repository 34 took the name as web.
    const creatable = creatableRepos(board, [listed("web", 34), listed("api", 56)])

    expect(creatable).toEqual([{ name: "Web", repoId: 34 }])
    expect(composerRepo(creatable, null, { name: "Web", repoId: 12 })).toBeUndefined()
  })

  it("says why it cannot open the composer on the board as the page shows it", () => {
    const asked = { org: "acme", board: "k3x9q2m7", column: "Status/Blocked", repo: WEB }
    const page = {
      board: boardShowing([TODO, BLOCKED, DONE]),
      canCreate: true,
      filteredOut: false,
      listingRead: true,
    }

    expect(editOnBoard(asked, { ...page, board: boardShowing([TODO, DONE]) })).toEqual({
      _tag: "ColumnHidden",
      title: "Blocked",
    })
    expect(editOnBoard(asked, { ...page, canCreate: false })).toEqual({ _tag: "TakesNoIssues" })
    expect(editOnBoard(asked, { ...page, filteredOut: true })).toEqual({
      _tag: "FilteredOut",
      title: "Blocked",
    })
  })

  it("waits for the organization's listing before it says the board takes no issues", () => {
    // Round 112: the board's read came from the cache before the listing, which offered no
    // repository yet, and Edit said the board takes no issues and never opened the composer.
    const asked = { org: "acme", board: "k3x9q2m7", column: "Status/Blocked" }
    const page = {
      board: boardShowing([TODO, BLOCKED, DONE]),
      canCreate: false,
      filteredOut: false,
      listingRead: false,
    }

    expect(editOnBoard(asked, page)).toEqual({ _tag: "Waiting" })
    expect(editOnBoard(asked, { ...page, canCreate: true })).toEqual({
      _tag: "Open",
      column: "Status/Blocked",
    })
    expect(editOnBoard(asked, { ...page, listingRead: true })).toEqual({ _tag: "TakesNoIssues" })
  })
})

describe("a repository a new issue was refused for", () => {
  it("is offered by no composer until a listing read since answers, which the refusal asks for", async () => {
    // Round 112: Forgejo gave api's name to the repository 22, and the server refused a new issue
    // of api, 11; the listing kept api as 11, so Edit reopened on it and Add sent 11 again.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const listing = [{ name: "api", repoId: 11 }, WEB]
    const now = [{ name: "api", repoId: 22 }, WEB]
    // Round 113: the board page's first read of the listing, sent before the refusal, has not
    // answered: its answer must not stand for the read the refusal asks for.
    const answer = () => {
      let resolve: (value: typeof listing) => void = () => {}
      const promise = new Promise<typeof listing>((settle) => {
        resolve = settle
      })
      return { promise, resolve }
    }
    const answers = [answer(), answer()]
    let reads = 0
    const observer = new QueryObserver(queryClient, {
      queryKey: ["org-repos", "Acme"],
      queryFn: () => answers[reads++]?.promise ?? Promise.reject(new Error("read once more")),
    })
    const stop = observer.subscribe(() => {})
    const replaced = new RequestFailed("acme/api is now another repository", 409, "repo_replaced")
    const write = { repo: "api", repoId: 11 }

    const down = new RequestFailed("down", 503, undefined)
    expect(refuseRepo(queryClient, "acme", down, write, 100)).toBeUndefined()
    const reread = refuseRepo(queryClient, "acme", replaced, write, 100)
    answers[0]?.resolve(listing)
    answers[1]?.resolve(now)
    await reread
    expect(reads).toBe(2)
    expect(observer.getCurrentResult().data).toEqual(now)
    stop()

    expect(offeredRepos("Acme", listing, 90)).toEqual([WEB])
    expect(offeredRepos("acme", listing, 100)).toEqual([WEB])
    expect(offeredRepos("acme", now, 100)).toEqual(now)
    expect(offeredRepos("globex", listing, 90)).toEqual(listing)
    // A listing read after the refusal: whatever it says is the server's.
    expect(offeredRepos("acme", listing, 101)).toEqual(listing)
    // The composer, offered no api, asks for the title typed for it.
    const at = { org: "acme", board: "k3x9q2m7", column: "todo" }
    composerTitles.edit(at, () => "Fix the build")
    draftRepos.keep(at, { name: "api", repoId: 11 })
    expect(composerHolds(at, offeredRepos("acme", listing, 90), null, null)).toBeUndefined()
    discardTitle(at)
    queryClient.clear()
  })
  it("is not kept, nor told as a refusal, when a gateway answers a refusal's code with 500 or above", () => {
    // Round 116: a 503 that named repo_replaced after Forgejo created the issue withheld api, whose
    // name nothing took, and the notice said the board had changed.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const listing = [{ name: "api", repoId: 11 }, WEB]
    const write = { repo: "api", repoId: 11 }
    const edit = { _tag: "Edit", run: () => {} } as const

    for (const code of ["repo_replaced", "off_board"]) {
      const gateway = new RequestFailed("acme/api is now another repository", 503, code)
      expect(refuseRepo(queryClient, "initech", gateway, write, 100)).toBeUndefined()
      // Round 117: nor told as an issue that was not created, nor quoted.
      expect(createFailedNotice(gateway, failedCreate, edit)).toEqual({
        tone: "warning",
        title: "Could not confirm the new issue",
        detail:
          "“Fix the login” may have been created, so check the board before you add it again.",
        action: { label: "Edit", run: edit.run },
      })
    }
    expect(offeredRepos("initech", listing, 90)).toEqual(listing)
  })
})

describe("the repositories a board takes new issues of", () => {
  it("leave out a refused one until a listing read since answers, so Edit waits while it is the only one", async () => {
    // Round 114: the board counted the refused repository as one it takes, so Edit opened a
    // composer that offered none while the listing was read again.
    const listed = (repoId: number): OrgRepo => ({
      name: "solo",
      fullName: "acme/solo",
      repoId,
      private: true,
      archived: false,
    })
    const board = boardShowing([TODO, BLOCKED, DONE], ["solo"])
    const replaced = new RequestFailed("acme/solo is now another repository", 409, "repo_replaced")
    const before = await sentRead(async () => [listed(31)])
    await refuseRepo(new QueryClient(), "acme", replaced, { repo: "solo", repoId: 31 }, readClock())
    const asked = { org: "acme", board: "k3x9q2m7", column: "Status/Blocked" }
    const page = (repos: ReadonlyArray<unknown>, listingRead: boolean) => ({
      board,
      canCreate: repos.length > 0,
      filteredOut: false,
      listingRead,
    })

    const cached = newIssueRepos("acme", board, before)
    expect(cached).toEqual([])
    expect(editOnBoard(asked, page(cached, false))).toEqual({ _tag: "Waiting" })
    // The read since failed, and the cached answer stands: the board takes no issues.
    expect(editOnBoard(asked, page(cached, true))).toEqual({ _tag: "TakesNoIssues" })
    // The read since answers that the repository 32 has the name now.
    const now = newIssueRepos("acme", board, await sentRead(async () => [listed(32)]))
    expect(now).toEqual([{ name: "solo", repoId: 32 }])
    expect(editOnBoard(asked, page(now, true))).toEqual({ _tag: "Open", column: "Status/Blocked" })
  })

  it("take a refused one back once a read sent since lists it as before, within the same millisecond", async () => {
    // Round 115: another board refused api, which this board takes; the listing read since, equal
    // to the one before, answered in the refusal's millisecond, and the board took no issue of api.
    const now = vi.spyOn(Date, "now").mockReturnValue(1_765_000_000_000)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    keepNameOwners(queryClient)
    try {
      const api = {
        name: "api",
        fullName: "acme/api",
        repoId: 11,
        private: true,
        archived: false,
      } satisfies OrgRepo
      const listing = {
        queryKey: ["org-repos", "Acme"],
        queryFn: () => sentRead(async () => [api]),
      }
      await queryClient.prefetchQuery(listing)
      const observer = new QueryObserver(queryClient, { ...listing, staleTime: Infinity })
      const stop = observer.subscribe(() => {})
      const first = observer.getCurrentResult().data
      const board = boardShowing([TODO, DONE], ["api"])
      const offBoard = new RequestFailed("api is not on the board", 409, "off_board")

      const reread = refuseRepo(
        queryClient,
        "Acme",
        offBoard,
        { repo: "api", repoId: 11 },
        readClock(),
      )
      expect(newIssueRepos("acme", board, first)).toEqual([])
      await reread
      // The cache keeps the equal answer in its place, now the newer read's.
      expect(observer.getCurrentResult().data).toBe(first)
      expect(newIssueRepos("acme", board, observer.getCurrentResult().data)).toEqual([
        { name: "api", repoId: 11 },
      ])
      stop()
    } finally {
      now.mockRestore()
      queryClient.clear()
    }
  })
})

describe("the listing an Edit waits for", () => {
  it("is read once it answered or failed and no read of it is on its way", () => {
    // Round 113: a cached answer that offered the board no repository stood while a newer read
    // was on its way, and Edit said the board takes no issues.
    const cached = { data: [WEB], isError: false }
    expect(listingRead({ ...cached, fetchStatus: "fetching" })).toBe(false)
    expect(listingRead({ ...cached, fetchStatus: "paused" })).toBe(false)
    expect(listingRead({ ...cached, fetchStatus: "idle" })).toBe(true)
    expect(listingRead({ data: undefined, isError: true, fetchStatus: "idle" })).toBe(true)
    expect(listingRead({ data: undefined, isError: false, fetchStatus: "idle" })).toBe(false)
  })
})

describe("a failed new issue's notice", () => {
  const edit = () => {}

  it("offers Edit only where the board it was made on still shows its column, and says why not", () => {
    expect(afterCreateFailure(boardShowing([TODO, BLOCKED, DONE]), "Status/Blocked", edit)).toEqual(
      { _tag: "Edit", run: edit },
    )
    expect(afterCreateFailure(boardShowing([TODO, DONE]), "Status/Blocked", edit)).toEqual({
      _tag: "ColumnGone",
      column: "Blocked",
    })
    expect(afterCreateFailure(undefined, "Status/Blocked", edit)).toEqual({ _tag: "BoardGone" })

    const failed = new RequestFailed(
      "Forgejo did not respond; try again in a moment",
      502,
      undefined,
    )
    // Round 117: an answer of 500 and above may follow the issue's creation, so it is not told as
    // one that was not created.
    expect(
      createFailedNotice(failed, failedCreate, { _tag: "ColumnGone", column: "Blocked" }),
    ).toEqual({
      tone: "warning",
      title: "Could not confirm the new issue",
      detail:
        "“Fix the login” may have been created, so check the board before you add it again. The board no longer shows the Blocked column.",
    })
    expect(createFailedNotice(failed, failedCreate, { _tag: "BoardGone" })).toMatchObject({
      detail: expect.stringContaining("The board it was made on is gone."),
    })
    const invalid = new RequestFailed("The title is too long", 400, undefined)
    expect(
      createFailedNotice(invalid, failedCreate, { _tag: "ColumnGone", column: "Blocked" }),
    ).toEqual({
      tone: "error",
      title: "Could not create the issue",
      detail:
        "The title is too long. “Fix the login” was not created. The board no longer shows the Blocked column.",
    })
  })

  it("offers no Edit when the server says the board hides the column, as for a deleted board", () => {
    // Round 17: Edit only repeated that the board no longer shows the column.
    const edit = { _tag: "Edit", run: () => {} } as const
    const hidden = new RequestFailed(
      "The board no longer shows the Blocked column",
      409,
      "column_hidden",
    )
    const repoOff = new RequestFailed("The board no longer shows web", 409, "off_board")
    const replaced = new RequestFailed(
      "acme/web is now another repository: it was renamed or replaced meanwhile",
      409,
      "repo_replaced",
    )

    expect(createFailedNotice(hidden, failedCreate, edit)).toEqual({
      tone: "warning",
      title: "The board changed before the issue could be created",
      detail: "The board no longer shows the Blocked column, so “Fix the login” was not created.",
    })
    expect(createFailedNotice(repoOff, failedCreate, edit).action).toEqual({
      label: "Edit",
      run: edit.run,
    })
    expect(createFailedNotice(replaced, failedCreate, edit)).toEqual({
      tone: "warning",
      title: "The board changed before the issue could be created",
      detail:
        "acme/web is now another repository: it was renamed or replaced meanwhile, so “Fix the login” was not created.",
      action: { label: "Edit", run: edit.run },
    })
  })

  it("does not promise a board already read again when the column's label is gone", () => {
    // Round 18: it said the board had been reloaded, which it is only once no write is on its way.
    const changed = new RequestFailed("The board changed since it was loaded", 409, "board_changed")

    expect(createFailedNotice(changed, failedCreate, { _tag: "Edit", run: edit })).toEqual({
      tone: "warning",
      title: "The board changed before the issue could be created",
      detail:
        "“Fix the login” was not created. The board reads itself again to show its columns as they are now.",
    })
  })

  it("never carries an action that creates, whatever failed", () => {
    // Round 15: the notice offered Retry beside the composer, and both created the issue.
    const errors = [
      new RequestFailed("Forgejo did not respond", 502, undefined),
      new RequestFailed("Tabulo could not read web to find the end", 503, "board_read_failed"),
      new RequestFailed("The board no longer shows web", 409, "off_board"),
      new RequestFailed("acme/web is now another repository", 409, "repo_replaced"),
      new RequestFailed("The board no longer shows the Blocked column", 409, "column_hidden"),
      new RequestFailed("There is no such board", 404, "board_not_found"),
      new RequestFailed("The board changed since it was loaded", 409, "board_changed"),
      new Error("Failed to fetch"),
    ]
    const afters: ReadonlyArray<AfterCreateFailure> = [
      { _tag: "Edit", run: edit },
      { _tag: "ColumnGone", column: "Blocked" },
      { _tag: "BoardGone" },
    ]
    for (const error of errors) {
      for (const after of afters) {
        const { action } = createFailedNotice(error, failedCreate, after)
        if (action !== undefined) expect(action).toEqual({ label: "Edit", run: edit })
        if (after._tag !== "Edit") expect(action).toBeUndefined()
      }
    }
  })
})

describe("a created issue's notice", () => {
  const created = (key: string, orderSaved: boolean) => ({
    card: {
      key,
      repo: key.slice(key.indexOf("/") + 1, key.indexOf("#")),
      repoId: testRepoId(key.slice(key.indexOf("/") + 1, key.indexOf("#"))),
      number: 12,
      title: "Fix the login",
      url: `https://forgejo.example/${key.replace("#", "/issues/")}`,
      state: "open" as const,
      labels: [
        {
          id: 7,
          name: "Status/Blocked",
          color: "#ef4444",
          exclusive: true,
          org: true,
          column: true,
        },
      ],
      assignees: [],
      milestone: null,
      author: { login: "ada", avatarUrl: "" },
      comments: 0,
      createdAt: "2026-11-09T12:00:00Z",
      updatedAt: "2026-11-09T12:00:00Z",
      closedAt: null,
      column: "Status/Blocked",
      plan: null,
      readOnlyReason: null,
    },
    orderSaved,
    planSaved: orderSaved,
    sprintState: null,
    activeSprint: null,
  })

  it("says where the issue is when Forgejo created it under its repository's new name", () => {
    expect(createdDetail(created("acme/web#12", true), failedCreate, NO_SPRINT)).toBe(
      "Fix the login",
    )
    expect(createdDetail(created("acme/web#12", false), failedCreate, NO_SPRINT)).toBe(
      "Its place at the top of the column was not saved, so it may show lower down.",
    )
    // A rename keeps the repository's id. Round 118: the board may read the new name too, as once
    // another of its repositories was renamed away and this one took its name, so the notice says
    // nothing of whether the board shows it.
    const renamed = created("acme/site#12", false)
    expect(
      createdDetail(
        { ...renamed, card: { ...renamed.card, repoId: failedCreate.repoId } },
        failedCreate,
        NO_SPRINT,
      ),
    ).toBe("It is in acme/site, the repository's new name, so it has no place in the plan.")
  })

  it("says the issue went to the repository that took the name when Forgejo created it there", () => {
    const there = created("acme/web#12", false)

    expect(
      createdDetail({ ...there, card: { ...there.card, repoId: 99 } }, failedCreate, NO_SPRINT),
    ).toBe(
      "It is in the repository that took the name web meanwhile, not the one you chose, so it has no place in the plan.",
    )
    // Round 116: web was renamed to site and another repository took site before Forgejo followed
    // the rename; the notice called site web's new name.
    const elsewhere = created("acme/site#12", false)
    expect(
      createdDetail(
        { ...elsewhere, card: { ...elsewhere.card, repoId: 99 } },
        failedCreate,
        NO_SPRINT,
      ),
    ).toBe(
      "It is in acme/site, another repository than the one you chose, so it has no place in the plan.",
    )
  })

  it("says a new issue made in a sprint went to the backlog when the sprint did not take it", () => {
    const inSprint = { ...failedCreate, sprint: 7 }
    const backlog = { ...created("acme/web#12", true), planSaved: false }
    expect(createdAsMade(created("acme/web#12", true), inSprint)).toBe(true)
    expect(createdAsMade(backlog, inSprint)).toBe(false)
    expect(createdDetail(backlog, inSprint, NO_SPRINT)).toBe(
      "It is in the backlog, since the sprint ended, was deleted, or filled up before it was created.",
    )
    expect(createdDetail(created("acme/web#12", false), inSprint, NO_SPRINT)).toBe(
      "Its place at the top of the column and in the sprint was not saved, so it may show lower down or only under All issues.",
    )
    // Someone else's plan of the issue, saved while Forgejo created it, stays.
    const theirs = created("acme/web#12", false)
    const kept = {
      ...theirs,
      card: {
        ...theirs.card,
        plan: { rank: "a5", sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
      },
    }
    for (const write of [inSprint, failedCreate]) {
      expect(createdAsMade(kept, write)).toBe(false)
      expect(createdDetail(kept, write, NO_SPRINT)).toBe(
        "Someone else planned it before its plan was saved, so it stays where they put it.",
      )
    }
    // Without a sprint, the backlog is where it was made to go.
    expect(createdAsMade(backlog, failedCreate)).toBe(true)
  })

  it("names the sprint a new issue joined when the board does not show it as active, by the state its answer read", () => {
    const inSprint = { ...failedCreate, sprint: 7 }
    const made = created("acme/web#12", true)
    const card = {
      ...made.card,
      plan: { rank: "a5", sprint: 7, points: null, epic: null, listChanges: 1, revision: 1 },
    }
    const planned = { ...made, card, sprintState: "planned" as const }
    const started = { ...made, card, sprintState: "active" as const }
    const sprint4 = { id: 7, name: "Sprint 4" }
    const sprint5 = { id: 8, name: "Sprint 5" }
    expect(createdAsMade(planned, inSprint)).toBe(true)
    expect(createdDetail(planned, inSprint, { active: 7, all: false, sprints: [sprint4] })).toBe(
      "Fix the login",
    )
    expect(createdDetail(planned, inSprint, { active: null, all: false, sprints: [sprint4] })).toBe(
      "It is in Sprint 4, which has not started.",
    )
    expect(
      createdDetail(planned, inSprint, { active: 8, all: false, sprints: [sprint5, sprint4] }),
    ).toBe("It is in Sprint 4, which has not started, so the board shows it only under All issues.")
    expect(createdDetail(planned, inSprint, { active: 8, all: false, sprints: [sprint5] })).toBe(
      "It is in a sprint that has not started, so the board shows it only under All issues.",
    )
    // Someone else started the sprint meanwhile: the cached plan's planned state is not its state.
    expect(createdDetail(started, inSprint, { active: null, all: false, sprints: [sprint4] })).toBe(
      "It is in Sprint 4.",
    )
    expect(createdDetail(started, inSprint, { active: 8, all: false, sprints: [sprint5] })).toBe(
      "It is in the board's active sprint.",
    )
  })

  it("says a new backlog issue is in the backlog while the board shows only the issues of the sprint its answer read active", () => {
    const made = { ...created("acme/web#12", true), activeSprint: { id: 7, name: "Sprint 4" } }
    const sprint4 = { id: 7, name: "Sprint 4" }
    expect(createdAsMade(made, failedCreate)).toBe(true)
    // A sprint started while the member typed, and the board shows its issues alone, though the
    // page has not read the start yet.
    for (const now of [NO_SPRINT, { active: 7, all: false, sprints: [sprint4] }]) {
      expect(createdDetail(made, failedCreate, now)).toBe(
        "It is in the backlog; the board now shows Sprint 4.",
      )
    }
    // Under All issues the board shows it.
    expect(createdDetail(made, failedCreate, { ...NO_SPRINT, all: true })).toBe("Fix the login")
    // A board without an active sprint shows every issue, whatever sprint the page read before.
    const none = created("acme/web#12", true)
    expect(createdDetail(none, failedCreate, NO_SPRINT)).toBe("Fix the login")
    expect(createdDetail(none, failedCreate, { active: 7, all: false, sprints: [sprint4] })).toBe(
      "Fix the login",
    )
  })
})
