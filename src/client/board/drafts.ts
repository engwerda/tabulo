import type { IssueIdentity } from "../../shared/api.ts"
import { browserStorage } from "../stored-data.ts"

const session = browserStorage("sessionStorage")

/**
 * Text typed and not yet sent, such as a new issue's title or a comment, kept while the tab is
 * open. Storage can be missing or refuse writes; a draft is then simply not kept.
 */
export const drafts = {
  read: (key: string) => session.read(key) ?? "",
  write: (key: string, text: string) => session.write(key, text.trim() === "" ? null : text),
}

/** The draft of a new issue in a column of a board: its title and its repository (`composerTitles`). */
export const newIssueDraftKey = (org: string, board: string, column: string) =>
  `tabulo.board.draft-v2.${org.toLowerCase()}/${board}.${column}`

/**
 * Where a tab kept a new issue's title alone, by board and column, before drafts kept its
 * repository: the text is the title, whatever it looks like. A tab open across that change takes it
 * once (`composerTitles`).
 */
export const titleDraftKey = (org: string, board: string, column: string) =>
  `tabulo.board.draft.${org.toLowerCase()}/${board}.${column}`

/**
 * Where a tab kept a new issue's title before drafts named their board: by organization and column
 * only. A tab open across that change takes it once (`composerTitles`).
 */
export const columnDraftKey = (org: string, column: string) =>
  `tabulo.board.draft.${org.toLowerCase()}.${column}`

/**
 * The draft of a comment on an issue, by its repository's id and number, so it follows a rename of
 * the repository and an issue of another repository that took the name starts empty. Drafts kept
 * by card key, under `tabulo.board.comment.`, keep a prefix of their own.
 */
export const commentDraftKey = ({ repoId, number }: IssueIdentity) =>
  `tabulo.board.comment-v2.${repoId}#${number}`

/** The comment boxes open, by their draft's key, each told the text of a comment saved from it. */
const sentListeners = new Map<string, Set<(sent: string) => void>>()

/**
 * Tells `listener` the text of each comment saved from the draft under `key`, until the returned
 * function stops it: a box of the issue opened while the comment was on its way, under its
 * repository's new name too, started from that text.
 */
export const onDraftSent = (key: string, listener: (sent: string) => void) => {
  const listeners = sentListeners.get(key) ?? new Set()
  sentListeners.set(key, listeners.add(listener))
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) sentListeners.delete(key)
  }
}

/**
 * Lets go of the draft under `key` once the comment made of its text `sent` was saved, unless the
 * member typed since, in that panel or in another of the issue's, such as one opened under its
 * repository's new name; and tells each box of the issue open now (`onDraftSent`), which empties
 * itself while it still shows that text.
 */
export const clearSentDraft = (key: string, sent: string) => {
  if (drafts.read(key) === sent) drafts.write(key, "")
  for (const listener of [...(sentListeners.get(key) ?? [])]) listener(sent)
}
