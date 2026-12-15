import { type QueryClient, type QueryObserverResult, replaceEqualDeep } from "@tanstack/react-query"
import type { CreateCardResult, OrgRepo, Sprint } from "../../shared/api.ts"
import { failedRequestAs, keepReadTimes, RequestFailed, readTimesOf } from "../api.ts"
import { sentence } from "../format.ts"
import { browserStorage } from "../stored-data.ts"
import { type CreatableRepo, composerRepo, creatableRepos, type ShownBoard } from "./board-view.ts"
import { columnDraftKey, drafts, newIssueDraftKey, titleDraftKey } from "./drafts.ts"
import type { CreateWrite } from "./writes.ts"

// The new-issue composer's state that outlives the board page: the titles typed in each column of
// each board, the notices of new issues that were not created, and the Edit that takes the member
// back to a composer.

/** A composer: a column of a board, where the member types the titles of new issues. */
export type ComposerAt = {
  readonly org: string
  readonly board: string
  readonly column: string
}

const boardKey = ({ org, board }: Pick<ComposerAt, "org" | "board">) =>
  `${org.toLowerCase()}/${board}`

const keyOf = (at: ComposerAt) => newIssueDraftKey(at.org, at.board, at.column)

/** The title of the column `key` of `board`, hidden or not. */
export const columnTitle = (board: ShownBoard, key: string) =>
  board.allColumns.find((column) => column.key === key)?.title ?? key

/** Notifies a page that shows what changed. */
const signal = () => {
  const listeners = new Set<() => void>()
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify: () => {
      for (const listener of listeners) listener()
    },
  }
}

const titlesChanged = signal()
let titlesVersion = 0

/** A composer's draft: its title, and the repository it was typed for, if it keeps one. */
type Draft = { readonly title: string; readonly repo: CreatableRepo | null }

/** The drafts typed, also where storage keeps none. */
const typed = new Map<string, Draft>()

/** Whether `title` is no title, as the drafts keep none of only spaces (`drafts`). */
const noTitle = (title: string) => title.trim() === ""

/** A repository kept by name and id; none for anything else, as a name kept without its id. */
const repoOf = (kept: unknown): CreatableRepo | null =>
  typeof kept === "object" &&
  kept !== null &&
  "name" in kept &&
  typeof kept.name === "string" &&
  "repoId" in kept &&
  typeof kept.repoId === "number"
    ? { name: kept.name, repoId: kept.repoId }
    : null

/**
 * A draft as storage keeps it: its title and repository in one record, so a write that fails leaves
 * the two from before together. Anything else is no draft.
 */
const storedDraft = (text: string): Draft => {
  try {
    const kept: unknown = JSON.parse(text)
    if (typeof kept === "object" && kept !== null && "title" in kept && "repo" in kept) {
      if (typeof kept.title === "string") return { title: kept.title, repo: repoOf(kept.repo) }
    }
  } catch {}
  return { title: "", repo: null }
}

/** The titles kept alone that composers took this session, which no other composer takes. */
const taken = new Set<string>()

/** Where each composer's title kept alone stays until storage keeps its draft (`writeDraft`). */
const takenFrom = new Map<string, string>()

/**
 * Keeps `draft` for `at`, and lets go of the title kept alone it was taken from once storage
 * keeps the draft, so a write storage refuses leaves the title for a reload.
 */
const writeDraft = (at: ComposerAt, draft: Draft) => {
  const key = keyOf(at)
  const text = noTitle(draft.title) ? "" : JSON.stringify(draft)
  typed.set(key, draft)
  drafts.write(key, text)
  const from = takenFrom.get(key)
  if (from !== undefined && drafts.read(key) === text) {
    drafts.write(from, "")
    takenFrom.delete(key)
  }
}

/**
 * The title kept alone for `at` before drafts kept its repository, by its board and column, or
 * else by its organization and column, before drafts named their board, which the first composer
 * there without a draft of its own takes: it becomes that composer's draft, with no repository, its
 * text the title whatever it looks like.
 */
const takeTitleDraft = (at: ComposerAt): Draft => {
  for (const kept of [
    titleDraftKey(at.org, at.board, at.column),
    columnDraftKey(at.org, at.column),
  ]) {
    const title = drafts.read(kept)
    if (title === "" || taken.has(kept)) continue
    taken.add(kept)
    takenFrom.set(keyOf(at), kept)
    const draft = { title, repo: null }
    writeDraft(at, draft)
    return draft
  }
  return { title: "", repo: null }
}

const readDraft = (at: ComposerAt): Draft => {
  const known = typed.get(keyOf(at))
  if (known !== undefined) return known
  const text = drafts.read(keyOf(at))
  return text === "" ? takeTitleDraft(at) : storedDraft(text)
}

/**
 * The titles typed in the composers, by board and column, kept while the tab is open (`drafts`).
 * A title typed on one board never shows in another board's composer.
 */
export const composerTitles = {
  read: (at: ComposerAt) => readDraft(at).title,
  /**
   * Changes the title at `at` to what `edit` makes of it. A title begun or gone has no repository
   * (`draftRepos`), whatever was kept before: the composer keeps the one it holds as the member
   * types.
   */
  edit: (at: ComposerAt, edit: (title: string) => string) => {
    const before = readDraft(at)
    const title = edit(before.title)
    const kept = noTitle(before.title) || noTitle(title) ? null : before.repo
    writeDraft(at, { title, repo: kept })
    titlesVersion += 1
    titlesChanged.notify()
  },
  subscribe: titlesChanged.subscribe,
  /** Changes whenever a title does, for `useSyncExternalStore`. */
  version: () => titlesVersion,
}

/**
 * The repository each composer's title was typed for, by name and id, kept with the title in one
 * draft (`composerTitles`): the one the composer held as the member typed it, or the one the member
 * chose in that composer since. Only a title keeps one, so a title begun while the composer asks
 * has none, whatever an earlier title had.
 */
export const draftRepos = {
  read: (at: ComposerAt): CreatableRepo | null => readDraft(at).repo,
  keep: (at: ComposerAt, { name, repoId }: CreatableRepo) => {
    const { title } = readDraft(at)
    if (!noTitle(title)) writeDraft(at, { title, repo: { name, repoId } })
  },
}

/**
 * The notices that a new issue failed, by its composer. Sending from that composer again takes
 * its notice back, also once the board that showed it is gone.
 */
const failures = new Map<string, () => void>()

/** Takes back the notice that a new issue from the composer at `at` was not created. */
export const dismissCreateFailure = (at: ComposerAt) => {
  failures.get(keyOf(at))?.()
  failures.delete(keyOf(at))
}

/** Keeps `dismiss`, which takes back the notice that a new issue from `at` was not created. */
export const keepCreateFailure = (at: ComposerAt, dismiss: () => void) => {
  dismissCreateFailure(at)
  failures.set(keyOf(at), dismiss)
}

/**
 * Throws away the title typed at `at`, as Discard does, and with it the notice that its new issue
 * was not created, whose Edit would open an empty composer.
 */
export const discardTitle = (at: ComposerAt) => {
  composerTitles.edit(at, () => "")
  dismissCreateFailure(at)
}

/**
 * What a failed new issue's Edit asks its board for: the composer it was made in. Its title keeps
 * the repository it went to (`draftRepos`), or the one the member chose there since, so Edit names
 * none, and never replaces a newer choice.
 */
export type ComposerRequest = ComposerAt

/** The composer a failed new issue's Edit asks for in `org`: where `write` was made. */
export const composerOf = (org: string, write: CreateWrite): ComposerRequest => ({
  org,
  board: write.board,
  column: write.column,
})

const requestsChanged = signal()
let request: ComposerRequest | null = null
/** How many pages show each board now. */
const shown = new Map<string, number>()

/**
 * Says that a page shows the board `on` until the function it answers runs, so an Edit opens the
 * composer there without taking the member anywhere.
 */
export const showingBoard = (on: Pick<ComposerAt, "org" | "board">) => {
  const key = boardKey(on)
  shown.set(key, (shown.get(key) ?? 0) + 1)
  return () => {
    const left = (shown.get(key) ?? 1) - 1
    if (left === 0) shown.delete(key)
    else shown.set(key, left)
  }
}

/**
 * Asks the board of `asked` to open its composer, as a failed new issue's Edit does. Answers
 * whether a page shows that board now; otherwise the member goes there, and the board opens the
 * composer once it shows.
 */
export const askComposer = (asked: ComposerRequest) => {
  request = asked
  requestsChanged.notify()
  return shown.has(boardKey(asked))
}

/** The composer an Edit asked for, for `useSyncExternalStore`. */
export const composerRequests = {
  subscribe: requestsChanged.subscribe,
  current: () => request,
}

/**
 * Takes the composer an Edit asked for on the board `on`, so it opens once: null when none was
 * asked for there.
 */
export const takeComposerRequest = (
  on: Pick<ComposerAt, "org" | "board">,
): ComposerRequest | null => {
  if (request === null || boardKey(request) !== boardKey(on)) return null
  const taken = request
  request = null
  return taken
}

/**
 * What an Edit does on the page that shows the board it asked for, as the page shows `board`: it
 * opens the composer of the new issue's column, whose title holds its own repository
 * (`composerHolds`); or it says why it cannot open there.
 */
export type EditOnBoard =
  | { readonly _tag: "Open"; readonly column: string }
  | { readonly _tag: "ColumnHidden"; readonly title: string }
  | { readonly _tag: "TakesNoIssues" }
  | { readonly _tag: "FilteredOut"; readonly title: string }
  | { readonly _tag: "Waiting" }

/**
 * What an Edit does on the page as it shows `board` (`EditOnBoard`): Waiting while the board takes
 * no new issues and the page cannot yet say which repositories it takes (`listingRead`), so the
 * page keeps the request until it can.
 */
export const editOnBoard = (
  asked: ComposerRequest,
  page: {
    readonly board: ShownBoard
    readonly canCreate: boolean
    readonly filteredOut: boolean
    readonly listingRead: boolean
  },
): EditOnBoard => {
  const title = columnTitle(page.board, asked.column)
  if (!page.board.columns.some((column) => column.key === asked.column)) {
    return { _tag: "ColumnHidden", title }
  }
  if (!page.canCreate) return page.listingRead ? { _tag: "TakesNoIssues" } : { _tag: "Waiting" }
  if (page.filteredOut) return { _tag: "FilteredOut", title }
  return { _tag: "Open", column: asked.column }
}

/** A repository a new issue was refused for, and when the refusal came (`readClock`). */
type RefusedRepo = CreatableRepo & { readonly at: number }

/** The repositories new issues were refused for this session, by organization (`refuseRepo`). */
const refused = new Map<string, Array<RefusedRepo>>()

const orgOf = (org: string) => org.toLowerCase()

/**
 * Keeps the repository of `write`, by name and id, once the server refused its new issue as
 * another repository has the name now (409 `repo_replaced`) or the board no longer reads it under
 * that name (409 `off_board`), at `at` on the clock that dates reads (`readClock`), and reads the
 * organization's repository listing again, which said it had that name: the board takes no new
 * issue of it until a listing read sent after the refusal answers (`offeredRepos`). Answers the
 * listing's reads, or undefined when it kept none.
 */
export const refuseRepo = (
  queryClient: QueryClient,
  org: string,
  error: Error,
  write: Pick<CreateWrite, "repo" | "repoId">,
  at: number,
): Promise<void> | undefined => {
  if (!refusedWith(error, "repo_replaced") && !refusedWith(error, "off_board")) return undefined
  const kept = refused.get(orgOf(org)) ?? []
  refused.set(orgOf(org), [...kept, { name: write.repo, repoId: write.repoId, at }])
  // Every listing of the organization, shown or not, is read again. A read on its way was sent
  // before the refusal, and is stopped first, since a listing that has no answer yet would take
  // its answer for the new read's.
  const listings = {
    predicate: ({ queryKey }: { readonly queryKey: ReadonlyArray<unknown> }) =>
      queryKey[0] === "org-repos" &&
      typeof queryKey[1] === "string" &&
      orgOf(queryKey[1]) === orgOf(org),
  }
  const stopped = queryClient.cancelQueries(listings)
  return stopped.then(() => queryClient.invalidateQueries({ ...listings, refetchType: "all" }))
}

/**
 * The repositories of `board` a new issue can go to now, each with its id: those the listing
 * offers (`creatableRepos`), but one a new issue was refused for until a listing read since
 * answers (`offeredRepos`), so the board takes no issues, and Edit waits, while it is the only one.
 */
export const newIssueRepos = (
  org: string,
  board: Pick<ShownBoard, "board" | "failedRepos">,
  listing: ReadonlyArray<OrgRepo> | undefined,
) =>
  offeredRepos(
    org,
    creatableRepos(board, listing),
    listing === undefined ? 0 : (readTimesOf(listing)?.sentAt ?? 0),
  )

/**
 * Dates each answer of an organization's repository listing by when its read was sent
 * (`fetchOrgRepos`, `readTimesOf`), also an answer equal to the one before, which the cache keeps
 * in its place: it is now the newer read's, so a read sent after a refusal answers it whatever the
 * listing says (`newIssueRepos`).
 */
export const keepListingReads = (queryClient: QueryClient) =>
  queryClient.setQueryDefaults(["org-repos"], {
    structuralSharing: (previous: unknown, next: unknown) => {
      const shared = replaceEqualDeep(previous, next)
      if (
        typeof next === "object" &&
        next !== null &&
        typeof shared === "object" &&
        shared !== null
      ) {
        keepReadTimes(next, shared)
      }
      return shared
    },
  })

/**
 * Whether the organization's repository listing says which repositories the board takes, as the
 * page reads it now: it answered or failed, and no read of it is on its way, a read in the
 * background among them, whose answer may take a repository the answer the page has does not.
 */
export const listingRead = (
  listing: Pick<QueryObserverResult<unknown>, "data" | "isError" | "fetchStatus">,
) => listing.fetchStatus === "idle" && (listing.data !== undefined || listing.isError)

/**
 * The repositories of `creatable` the composers offer: none a new issue was refused for by its
 * name and id, whatever the case, while the read of the listing `creatable` comes from was sent
 * before the refusal came (`listedAt`, on the clock that dates reads, 0 for none).
 */
export const offeredRepos = (
  org: string,
  creatable: ReadonlyArray<CreatableRepo>,
  listedAt: number,
): ReadonlyArray<CreatableRepo> => {
  const withheld = (refused.get(orgOf(org)) ?? []).filter(({ at }) => listedAt <= at)
  return withheld.length === 0
    ? creatable
    : creatable.filter(
        (repo) =>
          !withheld.some(
            ({ name, repoId }) =>
              name.toLowerCase() === repo.name.toLowerCase() && repoId === repo.repoId,
          ),
      )
}

const local = browserStorage("localStorage")
const repoKey = (org: string) => `tabulo.board.new-issue-repo.${org.toLowerCase()}`

/**
 * The repository the composer at `at` sends a new issue to, among `creatable` (`composerRepo`, which
 * `listed`, the organization's listing, tells a renamed remembered one by). A title kept there goes
 * only to the repository it was typed for or the member chose in that composer (`draftRepos`),
 * whatever the member chose in another, and to none, so the composer asks, when it has none kept,
 * as for a title typed before composers kept one. With no title, `held`, the one the member chose
 * on the page or the composer showed when it opened, or the remembered one.
 */
export const composerHolds = (
  at: ComposerAt,
  creatable: ReadonlyArray<CreatableRepo>,
  held: CreatableRepo | null,
  remembered: CreatableRepo | null,
  listed: ReadonlyArray<CreatableRepo> = creatable,
): CreatableRepo | undefined => {
  if (noTitle(composerTitles.read(at))) return composerRepo(creatable, held, remembered, listed)
  const typedIn = draftRepos.read(at)
  return typedIn === null ? undefined : composerRepo(creatable, typedIn, remembered, listed)
}

/**
 * The repository the member last chose in a composer of `org`, by name and id, which the composers
 * offer first while the listing has the two together (`composerRepo`). Remembering it is a
 * convenience: storage can be missing or refuse writes, and a name kept without its id, as before
 * the id was kept, is no repository remembered.
 */
export const rememberedComposerRepo = {
  read: (org: string): CreatableRepo | null => {
    try {
      return repoOf(JSON.parse(local.read(repoKey(org)) ?? "null"))
    } catch {
      return null
    }
  },
  write: (org: string, { name, repoId }: CreatableRepo) =>
    local.write(repoKey(org), JSON.stringify({ name, repoId })),
}

/**
 * What a failed new issue's notice offers: Edit, which takes the member to its composer with its
 * title where the board it was made on still shows its column, or why it cannot.
 */
export type AfterCreateFailure =
  | { readonly _tag: "Edit"; readonly run: () => void }
  | { readonly _tag: "ColumnGone"; readonly column: string }
  | { readonly _tag: "BoardGone" }

/**
 * What a new issue's notice offers once it failed, given `board`, the board it was made on as the
 * page shows it now, or undefined once it is gone. `edit` opens the composer of `column` there.
 */
export const afterCreateFailure = (
  board: ShownBoard | undefined,
  column: string,
  edit: () => void,
): AfterCreateFailure => {
  if (board === undefined) return { _tag: "BoardGone" }
  if (board.columns.some((each) => each.key === column)) return { _tag: "Edit", run: edit }
  return { _tag: "ColumnGone", column: columnTitle(board, column) }
}

/**
 * Whether a created issue went where the member made it to go: first in its column, and into the
 * sprint the board showed, if it showed one.
 */
export const createdAsMade = ({ orderSaved, planSaved }: CreateCardResult, write: CreateWrite) =>
  orderSaved && (write.sprint === null || planSaved)

/** The sprints of the board a new issue was made on, as the page shows them when it is created. */
export type SprintsNow = {
  /** The board's active sprint, or null. */
  readonly active: number | null
  /** Whether the page shows every issue, as `sprint=all` asks, rather than an active sprint's. */
  readonly all: boolean
  readonly sprints: ReadonlyArray<Pick<Sprint, "id" | "name">>
}

/**
 * The sprints of `board`, as the page shows it, and of its plan, `plan`, when it shows one; `all`
 * when the page shows every issue rather than the board's active sprint's.
 */
export const sprintsNow = (
  board: ShownBoard | undefined,
  plan: { readonly sprints: ReadonlyArray<Sprint> } | undefined,
  all = false,
): SprintsNow => {
  const active = board?.sprint ?? null
  const sprints = plan?.sprints ?? []
  return {
    active: active?.id ?? null,
    all,
    sprints: active === null ? sprints : [active, ...sprints],
  }
}

/**
 * Where a new issue went that joined `sprint`, a sprint the board does not show as active (`now`),
 * by its state as the write that saved the plan read it (`state`), never as a cache has it: the
 * server puts a new issue in a sprint that has not closed, so one whose start was refused takes it,
 * whether it has not started or someone else started it meanwhile. One read active is the board's
 * active sprint by then, which the board shows once it reads itself again.
 */
const joinedSprint = (sprint: number, state: CreateCardResult["sprintState"], now: SprintsNow) => {
  const name = now.sprints.find((each) => each.id === sprint)?.name
  if (state === "planned") {
    const where =
      name === undefined
        ? "It is in a sprint that has not started"
        : `It is in ${name}, which has not started`
    return now.active === null
      ? `${where}.`
      : `${where}, so the board shows it only under All issues.`
  }
  if (name !== undefined) return `It is in ${name}.`
  return state === "active" ? "It is in the board's active sprint." : "It is in a sprint."
}

/**
 * What the notice of a created issue says below its title: the title itself, or why the board does
 * not show the issue where the member made it to go. Forgejo creates an issue whose repository was
 * renamed or transferred since in the repository under its new name, which gets no plan and which
 * the board shows only when it reads that name too, and one whose name another repository took
 * since in that one, which gets no plan; any
 * other new issue without a plan may show lower down, one the sprint did not take is in
 * the backlog, one in the backlog says so and names the sprint the answer read active, whose
 * issues alone the board shows unless the page shows all (`now`), as after a sprint started
 * meanwhile, one in a sprint the board does not show as active names that sprint and says it has
 * not started only when the answer read it planned, and one someone else planned meanwhile stays
 * where they put it.
 */
export const createdDetail = (answer: CreateCardResult, write: CreateWrite, now: SprintsNow) => {
  const { card, orderSaved } = answer
  if (createdAsMade(answer, write)) {
    const sprint = card.plan?.sprint ?? null
    if (sprint === null) {
      // Made while the board showed every issue, as before a sprint started, which the page may not
      // have read yet, since reads wait while a write is on its way.
      const active = answer.activeSprint
      if (active === null || now.all) return card.title
      return `It is in the backlog; the board now shows ${active.name}.`
    }
    return sprint === now.active ? card.title : joinedSprint(sprint, answer.sprintState, now)
  }
  if (!orderSaved && card.plan !== null) {
    return "Someone else planned it before its plan was saved, so it stays where they put it."
  }
  if (orderSaved) {
    return "It is in the backlog, since the sprint ended, was deleted, or filled up before it was created."
  }
  // Another repository than the one chosen, whatever its name, is told first: its name alone may
  // read as the chosen one's new name.
  const repo = card.key.slice(0, card.key.lastIndexOf("#"))
  const named = repo === `${write.org}/${write.repo}`.toLowerCase()
  if (card.repoId !== write.repoId) {
    return named
      ? `It is in the repository that took the name ${write.repo} meanwhile, not the one you chose, so it has no place in the plan.`
      : `It is in ${repo}, another repository than the one you chose, so it has no place in the plan.`
  }
  if (!named) {
    return `It is in ${repo}, the repository's new name, so it has no place in the plan.`
  }
  return write.sprint === null
    ? "Its place at the top of the column was not saved, so it may show lower down."
    : "Its place at the top of the column and in the sprint was not saved, so it may show lower down or only under All issues."
}

/** A notice about a new issue that was not created, as the toast shows it. */
export type CreateFailedNotice = {
  readonly tone: "warning" | "error"
  readonly title: string
  readonly detail: string
  readonly action?: { readonly label: string; readonly run: () => void }
}

/**
 * Whether the server refused the new issue with `code`: below 500 alone (`failedRequestAs`), since
 * a gateway may answer any status and body after Forgejo created it.
 */
const refusedWith = (error: Error, code: string) =>
  error instanceof RequestFailed && failedRequestAs(error) === "notSaved" && error.code === code

/**
 * What the board says when a new issue was not created, or may not have been, as its answer was
 * lost. Its title stays in its composer, the one place the member makes it again from, which Edit
 * opens (`after`); the notice itself never creates.
 */
export const createFailedNotice = (
  error: Error,
  { title }: CreateWrite,
  after: AfterCreateFailure,
): CreateFailedNotice => {
  const edit = after._tag === "Edit" ? { action: { label: "Edit", run: after.run } } : {}
  const gone =
    after._tag === "ColumnGone"
      ? ` The board no longer shows the ${after.column} column.`
      : after._tag === "BoardGone"
        ? " The board it was made on is gone."
        : ""
  // Offline, or an answer of 500 and above, whatever its code, Tabulo's own among them: Forgejo may
  // have created the issue, so the notice says it could not be confirmed, and quotes nothing, since
  // a gateway can send any code and text. The boards read themselves again once no write is on its
  // way, which shows the issue if it was created.
  if (failedRequestAs(error) === "unknown") {
    return {
      tone: "warning",
      title: "Could not confirm the new issue",
      detail: `“${title}” may have been created, so check the board before you add it again.${gone}`,
      ...edit,
    }
  }
  // A settings save took the issue's repository or column off the board after the member made it,
  // or the repository was renamed, or another took its name, which the message names. Edit then
  // reopens the composer, which asks for another repository once the board no longer takes it.
  const offBoard = {
    tone: "warning",
    title: "The board changed before the issue could be created",
    detail: `${error.message}, so “${title}” was not created.`,
  } as const
  if (refusedWith(error, "off_board") || refusedWith(error, "repo_replaced")) {
    return { ...offBoard, ...edit }
  }
  // A hidden column shows no composer, so there is nothing to edit.
  if (refusedWith(error, "column_hidden")) return offBoard
  if (refusedWith(error, "board_not_found")) {
    return {
      tone: "warning",
      title: "The board is gone",
      detail: `Someone deleted it meanwhile, so “${title}” was not created.`,
    }
  }
  // The column's status label is gone. The board reads itself again once no write is on its way,
  // which may be after this notice.
  if (refusedWith(error, "board_changed")) {
    return {
      tone: "warning",
      title: "The board changed before the issue could be created",
      detail: `“${title}” was not created. The board reads itself again to show its columns as they are now.`,
    }
  }
  return {
    tone: "error",
    title: "Could not create the issue",
    detail: `${sentence(error.message)} “${title}” was not created.${gone}`,
    ...edit,
  }
}
