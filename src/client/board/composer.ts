import type { Board } from "../../shared/api.ts"
import { RequestFailed } from "../api.ts"
import { sentence } from "../format.ts"
import type { KeyValueStorage } from "../stored-data.ts"
import { drafts, titleDraftKey } from "./drafts.ts"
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

const keyOf = (at: ComposerAt) => titleDraftKey(at.org, at.board, at.column)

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
/** The titles typed, also where storage keeps no draft. */
const typed = new Map<string, string>()
let titlesVersion = 0

/**
 * The titles typed in the composers, by board and column, kept while the tab is open (`drafts`).
 * A title typed on one board never shows in another board's composer.
 */
export const composerTitles = {
  read: (at: ComposerAt) => typed.get(keyOf(at)) ?? drafts.read(keyOf(at)),
  /** Changes the title at `at` to what `edit` makes of it. */
  edit: (at: ComposerAt, edit: (title: string) => string) => {
    const next = edit(composerTitles.read(at))
    drafts.write(keyOf(at), next)
    typed.set(keyOf(at), next)
    titlesVersion += 1
    titlesChanged.notify()
  },
  subscribe: titlesChanged.subscribe,
  /** Changes whenever a title does, for `useSyncExternalStore`. */
  version: () => titlesVersion,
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

const requestsChanged = signal()
let request: ComposerAt | null = null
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
 * Asks the board of `at` to open the composer at `at`, as a failed new issue's Edit does. Answers
 * whether a page shows that board now; otherwise the member goes there, and the board opens the
 * composer once it shows.
 */
export const askComposer = (at: ComposerAt) => {
  request = at
  requestsChanged.notify()
  return shown.has(boardKey(at))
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
export const takeComposerRequest = (on: Pick<ComposerAt, "org" | "board">) => {
  if (request === null || boardKey(request) !== boardKey(on)) return null
  const taken = request
  request = null
  return taken
}

// Not `window.localStorage`: the tests run in a worker, which has no window.
const storage = () => (globalThis as { readonly localStorage?: KeyValueStorage }).localStorage
const repoKey = (org: string) => `tabulo.board.new-issue-repo.${org.toLowerCase()}`

/**
 * The repository the member last sent a new issue to or chose in a composer of `org`, which the
 * composers offer first. Remembering it is a convenience: storage can be missing or refuse writes.
 */
export const rememberedComposerRepo = {
  read: (org: string) => {
    try {
      return storage()?.getItem(repoKey(org)) ?? null
    } catch {
      return null
    }
  },
  write: (org: string, repo: string) => {
    try {
      storage()?.setItem(repoKey(org), repo)
    } catch {}
  },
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
  board: Board | undefined,
  column: string,
  edit: () => void,
): AfterCreateFailure => {
  if (board === undefined) return { _tag: "BoardGone" }
  if (board.columns.some((each) => each.key === column)) return { _tag: "Edit", run: edit }
  const title = board.allColumns.find((each) => each.key === column)?.title ?? column
  return { _tag: "ColumnGone", column: title }
}

/** A notice about a new issue that was not created, as the toast shows it. */
export type CreateFailedNotice = {
  readonly tone: "warning" | "error"
  readonly title: string
  readonly detail: string
  readonly action?: { readonly label: string; readonly run: () => void }
}

const refusedWith = (error: Error, code: string) =>
  error instanceof RequestFailed && error.code === code

/**
 * What the board says when a new issue was not created. Its title stays in its composer, the one
 * place the member makes it again from, which Edit opens (`after`); the notice itself never
 * creates.
 */
export const createFailedNotice = (
  error: Error,
  { title }: CreateWrite,
  after: AfterCreateFailure,
): CreateFailedNotice => {
  const edit = after._tag === "Edit" ? { action: { label: "Edit", run: after.run } } : {}
  // A settings save took the issue's repository or column off the board after the member made it,
  // which the message names.
  if (refusedWith(error, "off_board")) {
    return {
      tone: "warning",
      title: "The board changed before the issue could be created",
      detail: `${error.message}, so “${title}” was not created.`,
      ...edit,
    }
  }
  if (refusedWith(error, "board_not_found")) {
    return {
      tone: "warning",
      title: "The board is gone",
      detail: `Someone deleted it meanwhile, so “${title}” was not created.`,
    }
  }
  // The column's status label is gone.
  if (refusedWith(error, "board_changed")) {
    return {
      tone: "warning",
      title: "The board changed before the issue could be created",
      detail: "Nothing was created. The board has been reloaded; try again.",
    }
  }
  const gone =
    after._tag === "ColumnGone"
      ? ` The board no longer shows the ${after.column} column.`
      : after._tag === "BoardGone"
        ? " The board it was made on is gone."
        : ""
  return {
    tone: "error",
    title: "Could not create the issue",
    detail: `${sentence(error.message)} “${title}” was not created.${gone}`,
    ...edit,
  }
}
