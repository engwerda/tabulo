import { Schema } from "effect"
import { type Epic, EpicTitle, MAX_EPIC_TITLE } from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import { boardWriteKey } from "../board/board-view.ts"

// The writes of an organization's epic records: add, rename, close, reopen, and delete. Each goes
// in the organization's one queue, is never sent again, and is followed by reading the Epics page,
// the plans, and the boards again (`syncBoardsWithWrites`), whose plans carry the epic's title.

/** An epic record write on its way, as the member made it. */
export type EpicRecordWrite =
  | { readonly _tag: "EpicCreate"; readonly org: string; readonly title: string }
  | {
      readonly _tag: "EpicUpdate"
      readonly org: string
      readonly epic: number
      readonly version: number
      readonly title: string
      readonly state: "open" | "closed"
      /** The epic as the member saw it, which the notices name. */
      readonly was: { readonly title: string; readonly state: "open" | "closed" }
    }
  | {
      readonly _tag: "EpicDelete"
      readonly org: string
      readonly epic: number
      readonly version: number
      readonly title: string
    }

export const epicRecordMutationKey = (org: string) => [...boardWriteKey(org), "epic"] as const

/**
 * An epic as the member saw it when they began to change it: a rename's dialog and a deletion's
 * confirmation keep it while they are open, and the write names its version, whatever the page
 * reads meanwhile.
 */
export type EpicSeen = Pick<Epic, "id" | "title" | "state" | "version">

export const seenEpic = ({ id, title, state, version }: EpicSeen): EpicSeen => ({
  id,
  title,
  state,
  version,
})

/** The rename, close, or reopen of `seen` that `change` makes, at the version the member saw. */
export const epicUpdate = (
  org: string,
  seen: EpicSeen,
  change: { readonly title?: string; readonly state?: Epic["state"] },
): EpicRecordWrite => ({
  _tag: "EpicUpdate",
  org,
  epic: seen.id,
  version: seen.version,
  title: change.title ?? seen.title,
  state: change.state ?? seen.state,
  was: { title: seen.title, state: seen.state },
})

/** The deletion of `seen`, at the version the member saw. */
export const epicDelete = (org: string, seen: EpicSeen): EpicRecordWrite => ({
  _tag: "EpicDelete",
  org,
  epic: seen.id,
  version: seen.version,
  title: seen.title,
})

/** The epic as the member saw it when they made `write`. */
const seenBy = (write: Extract<EpicRecordWrite, { _tag: "EpicUpdate" }>): EpicSeen => ({
  id: write.epic,
  version: write.version,
  title: write.was.title,
  state: write.was.state,
})

/** Whether `write`, a write of the organization's one queue, is an epic record write. */
export const isEpicRecordWrite = (write: object): write is EpicRecordWrite =>
  "_tag" in write &&
  (write._tag === "EpicCreate" || write._tag === "EpicUpdate" || write._tag === "EpicDelete")

/**
 * Whether `write` changes what a chip shows of its epic's issues: a rename, or a deletion, which
 * takes them out of it. An add, a close, and a reopen change no chip.
 */
export const changesChips = (
  write: EpicRecordWrite,
): write is Extract<EpicRecordWrite, { _tag: "EpicUpdate" | "EpicDelete" }> =>
  write._tag === "EpicDelete" || (write._tag === "EpicUpdate" && write.title !== write.was.title)

/** Whether a write of the epic `id` is on its way, so the page offers no other until it ends. */
export const epicSaving = (pending: ReadonlyArray<EpicRecordWrite>, id: number) =>
  pending.some((write) => write._tag !== "EpicCreate" && write.epic === id)

const isTitle = Schema.is(EpicTitle)

/** What is wrong with `title` as an epic's title, or undefined when it is one. */
export const epicTitleError = (title: string) => {
  if (title.trim() === "") return "Give the epic a title."
  if ([...title.trim()].length > MAX_EPIC_TITLE) {
    return `A title has at most ${MAX_EPIC_TITLE} characters.`
  }
  return isTitle(title.trim()) ? undefined : "A title cannot hold that character."
}

/** What the member did, in words: the epic's rename, close, or reopen. */
const updateDid = (write: Extract<EpicRecordWrite, { _tag: "EpicUpdate" }>) =>
  write.state !== write.was.state ? (write.state === "closed" ? "Closed" : "Reopened") : "Renamed"

/** What the page says once the server saved `write`. */
export const epicSavedNotice = (write: EpicRecordWrite) => {
  switch (write._tag) {
    case "EpicCreate":
      return { title: `Added the epic “${write.title}”` }
    case "EpicUpdate":
      return updateDid(write) === "Renamed"
        ? { title: `Renamed “${write.was.title}” to “${write.title}”` }
        : { title: `${updateDid(write)} “${write.title}”` }
    case "EpicDelete":
      return {
        title: `Deleted “${write.title}”`,
        detail: "Its issues keep their places in the plan.",
      }
  }
}

/** What the member's write tried, for a notice that it failed. */
const tried = (write: EpicRecordWrite) => {
  switch (write._tag) {
    case "EpicCreate":
      return `add the epic “${write.title}”`
    case "EpicUpdate": {
      const did = updateDid(write)
      return did === "Renamed"
        ? `rename “${write.was.title}”`
        : `${did === "Closed" ? "close" : "reopen"} “${write.was.title}”`
    }
    case "EpicDelete":
      return `delete “${write.title}”`
  }
}

/** What the member's write would have made of the epic, for a notice that cannot confirm it. */
const done = (write: EpicRecordWrite) => {
  switch (write._tag) {
    case "EpicCreate":
      return `“${write.title}” was added`
    case "EpicUpdate":
      return `“${write.was.title}” was ${updateDid(write).toLowerCase()}`
    case "EpicDelete":
      return `“${write.title}” was deleted`
  }
}

/**
 * What the page says of a write that named another version of the epic than the server has: a
 * 409 proves only that, so it says nothing of who changed the epic, or when. The page may have
 * read the change before the member sent the write, and the member's own write whose answer was
 * lost may have made it.
 */
const OLDER = "made on an older version of the epic"

/**
 * What the page does once `write` failed with `error`: a notice, and for an add or a rename the
 * member may make again, the dialog with what the member typed, and why. A write is never sent
 * again: one that may have been saved says it could not be confirmed, quoting no answer, which a
 * gateway may have written, and the reads that follow every write show whether it was. A refusal
 * names nobody: the member's own write whose answer was lost may have changed the epic.
 */
export const epicFailedOutcome = (write: EpicRecordWrite, error: Error) => {
  const unknown = failedRequestAs(error) === "unknown"
  const code = error instanceof RequestFailed ? error.code : undefined
  const why = unknown
    ? "Tabulo reads the epics again to show whether it was saved."
    : code === "plan_changed"
      ? `This change was ${OLDER}. Tabulo reads the epic again; look at it, then try again.`
      : code === "epic_not_found"
        ? "The epic was deleted."
        : error.message.replace(/\.?$/, ".")
  const notice = {
    tone: "warning" as const,
    title: unknown ? `Could not confirm that ${done(write)}` : `Could not ${tried(write)}`,
    detail: why,
  }
  // The member may make it again: the dialog keeps the title, and says why it failed. After a
  // refusal of the version it named, it waits for the page's read to show what the epic is now.
  const again: EpicDialogState | undefined =
    !unknown && code !== "epic_not_found" && write._tag !== "EpicDelete"
      ? write._tag === "EpicCreate"
        ? { _tag: "Add", draft: write.title, error: why }
        : updateDid(write) === "Renamed"
          ? {
              _tag: "Rename",
              seen: seenBy(write),
              draft: write.title,
              ...(code === "plan_changed"
                ? { conflict: { _tag: "Reading" } as const }
                : { error: why }),
            }
          : undefined
      : undefined
  return { notice, again }
}

/**
 * What a rename's dialog makes of the page's newest read, `epics`, after the server refused the
 * version the rename named: once the read shows the epic at a later version than the member saw, the
 * dialog takes it as the member now sees it, once, and names its title, so a rename sent again is
 * the member's choice against that version. A read that lists no such epic tells nothing of why,
 * since it lists closed epics for a while only, so the dialog waits for one that lists it. Any
 * other dialog keeps the epic as the member saw it when they opened it.
 */
export const rebaseRename = (
  dialog: EpicDialogState | null,
  epics: ReadonlyArray<EpicSeen> | undefined,
): EpicDialogState | null => {
  const waiting = dialog?._tag === "Rename" ? dialog.conflict?._tag : undefined
  if (dialog?._tag !== "Rename" || epics === undefined) return dialog
  if (waiting !== "Reading" && waiting !== "Unlisted") return dialog
  const now = epics.find(({ id }) => id === dialog.seen.id)
  if (now === undefined) {
    return waiting === "Unlisted" ? dialog : { ...dialog, conflict: { _tag: "Unlisted" } }
  }
  if (now.version <= dialog.seen.version) return dialog
  return { ...dialog, seen: seenEpic(now), conflict: { _tag: "Changed", was: dialog.seen.title } }
}

/**
 * What a rename's dialog says above the title, and whether it sends: why the member's last save
 * failed, or, after the server refused the version it named, that the page reads the epic again,
 * then what it is now. `readFailed` says that the page's read since failed, while no write is on its
 * way, so no read is coming until the page's next refresh: the dialog says so and offers to read
 * again (`readAgain`), keeping the draft.
 */
export const renameNotice = (
  dialog: Extract<EpicDialogState, { _tag: "Rename" }>,
  readFailed = false,
): {
  readonly message: string | undefined
  readonly sends: boolean
  readonly readAgain?: true
} => {
  switch (dialog.conflict?._tag) {
    case undefined:
      return { message: dialog.error, sends: true }
    case "Reading":
      return readFailed
        ? {
            message: `Your rename was ${OLDER}, and Tabulo could not read the epic again. Read again to see what it is now; your title stays here.`,
            sends: false,
            readAgain: true,
          }
        : { message: `Your rename was ${OLDER}. Tabulo reads the epic again…`, sends: false }
    case "Unlisted":
      return {
        message: `Your rename was ${OLDER}, and the page lists the epic no longer: it may be deleted, or closed longer ago than the page lists closed epics. Rename waits until the page lists it again.`,
        sends: false,
      }
    case "Changed": {
      const { title, state } = dialog.seen
      const now = `“${title}”${state === "closed" ? ", closed" : ""}`
      return {
        message: `Your rename was ${OLDER}. The epic is now ${now}; Rename gives it your title in place of that.`,
        sends: true,
      }
    }
  }
}

/** What the page knows of the epic after the server refused the version the member's rename named. */
export type RenameConflict =
  /** The page reads the epic again. */
  | { readonly _tag: "Reading" }
  /** The read shows what the epic is now, which the dialog's epic now is; `was` is the old title. */
  | { readonly _tag: "Changed"; readonly was: string }
  /**
   * The read lists the epic no longer: deleted, or closed before the days the page lists closed
   * epics, which it cannot tell apart. The dialog waits for a read that lists it.
   */
  | { readonly _tag: "Unlisted" }

/**
 * What happens to the Epics page's dialog: the member saved from the one that shows (`Saved`); the
 * element of a dialog closed (`Closed`), after a save of it (`saved`) or as the member dismissed
 * it; or a write failed that the member may make again (`Failed`, `epicFailedOutcome`'s `again`).
 */
export type DialogEvent =
  | { readonly _tag: "Saved" }
  | { readonly _tag: "Closed"; readonly saved: boolean }
  | { readonly _tag: "Failed"; readonly again: EpicDialogState }

/**
 * The Epics page's dialog after `event`. A save closes the dialog as the member makes it, and the
 * close its element tells of afterwards closes nothing, so a failed write's dialog shows with what
 * the member typed whether its answer comes before that close or after it, unless another dialog
 * is open, which it leaves as it is.
 */
export const nextDialog = (
  current: EpicDialogState | null,
  event: DialogEvent,
): EpicDialogState | null => {
  switch (event._tag) {
    case "Saved":
      return null
    case "Closed":
      return event.saved ? current : null
    case "Failed":
      return current ?? event.again
  }
}

/**
 * The dialog the Epics page shows: an add or rename with its draft, or a deletion to confirm. A
 * rename and a deletion keep the epic as the member saw it when they opened it (`seen`).
 */
export type EpicDialogState =
  | { readonly _tag: "Add"; readonly draft: string; readonly error?: string }
  | {
      readonly _tag: "Rename"
      readonly seen: EpicSeen
      readonly draft: string
      readonly error?: string
      readonly conflict?: RenameConflict
    }
  | {
      readonly _tag: "Delete"
      readonly seen: EpicSeen
      /** How many issues the epic held, those not available to the member included. */
      readonly issues: number
    }
  | { readonly _tag: "Import" }
