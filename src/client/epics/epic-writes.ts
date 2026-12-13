import { Schema } from "effect"
import { EpicTitle, MAX_EPIC_TITLE } from "../../shared/api.ts"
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
 * What the page does once `write` failed with `error`: a notice, and for an add or a rename the
 * member may make again, the dialog with what the member typed, and why. A write is never sent
 * again: one that may have been saved says it could not be confirmed, and the reads that follow
 * every write show whether it was.
 */
export const epicFailedOutcome = (write: EpicRecordWrite, error: Error) => {
  const unknown = failedRequestAs(error) === "unknown"
  const code = error instanceof RequestFailed ? error.code : undefined
  const message = error.message.replace(/\.?$/, ".")
  const why = unknown
    ? `${message} Tabulo reads the epics again to show whether it was saved.`
    : code === "plan_changed"
      ? "Someone changed the epic first. Tabulo reads it again; look at it, then try again."
      : code === "epic_not_found"
        ? "Someone deleted the epic first."
        : message
  const notice = {
    tone: "warning" as const,
    title: unknown ? `Could not confirm that ${done(write)}` : `Could not ${tried(write)}`,
    detail: why,
  }
  // The member may make it again: the dialog keeps the title, and says why it failed.
  const again =
    !unknown && code !== "epic_not_found" && write._tag !== "EpicDelete"
      ? write._tag === "EpicCreate"
        ? { _tag: "Add" as const, draft: write.title, error: why }
        : updateDid(write) === "Renamed"
          ? { _tag: "Rename" as const, epic: write.epic, draft: write.title, error: why }
          : undefined
      : undefined
  return { notice, again }
}

/** The dialog the Epics page shows: an add or rename with its draft, or a deletion to confirm. */
export type EpicDialogState =
  | { readonly _tag: "Add"; readonly draft: string; readonly error?: string }
  | {
      readonly _tag: "Rename"
      readonly epic: number
      readonly draft: string
      readonly error?: string
    }
  | { readonly _tag: "Delete"; readonly epic: number }
  | { readonly _tag: "Import" }
