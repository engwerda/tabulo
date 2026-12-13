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

/** The draft of a new issue's title in a column of a board. */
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

/**
 * Lets go of the draft under `key` once the comment made of its text `sent` was saved, unless the
 * member typed since, in that panel or in another of the issue's, such as one opened under its
 * repository's new name.
 */
export const clearSentDraft = (key: string, sent: string) => {
  if (drafts.read(key) === sent) drafts.write(key, "")
}
