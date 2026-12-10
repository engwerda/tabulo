import type { KeyValueStorage } from "../stored-data.ts"

// Not `window.sessionStorage`: the tests run in a worker, which has no window.
const storage = () => (globalThis as { readonly sessionStorage?: KeyValueStorage }).sessionStorage

/**
 * Text typed and not yet sent, such as a new issue's title or a comment, kept while the tab is
 * open. Storage can be missing or refuse writes; a draft is then simply not kept.
 */
export const drafts = {
  read: (key: string) => {
    try {
      return storage()?.getItem(key) ?? ""
    } catch {
      return ""
    }
  },
  write: (key: string, text: string) => {
    try {
      if (text.trim() === "") storage()?.removeItem(key)
      else storage()?.setItem(key, text)
    } catch {}
  },
}

/** The draft of a new issue's title in a column of a board. */
export const titleDraftKey = (org: string, board: string, column: string) =>
  `tabulo.board.draft.${org.toLowerCase()}/${board}.${column}`

export const commentDraftKey = (cardKey: string) => `tabulo.board.comment.${cardKey.toLowerCase()}`
