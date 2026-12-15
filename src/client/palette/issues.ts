import type { BoardCard, DashboardItem } from "../../shared/api.ts"
import { isAnswered, type ShownBoard } from "../board/board-view.ts"
import { type ForgejoPage, forgejoPage } from "../issue/preview.ts"
import type { PaletteItem } from "./item.ts"

/** Opens a Forgejo address in a new tab. */
export type OpenExternal = (url: string) => void

/** Where an issue of your work or the search opens on a board, or null for nowhere. */
export type IssueBoardHref = (item: DashboardItem) => string | null

/**
 * What makes a row the same issue whichever group lists it, and names its command: its repository's
 * Forgejo id and number, never its name, which another repository's issue may take.
 */
export const issueKey = ({
  repoId,
  number,
}: {
  readonly repoId: number
  readonly number: number
}) => `${repoId}#${number}`

/** A card's repository as `owner/name`, lowercased, from its key. */
export const cardRepo = (card: BoardCard) => card.key.slice(0, card.key.lastIndexOf("#"))

/**
 * An issue's identity (`issueKey`), and the references a query may name it by exactly: `#66`,
 * `66`, `web#66`, `acme/web#66`.
 */
const issueNames = (fullName: string, repoId: number, number: number) => {
  const reference = `${fullName}#${number}`
  return {
    identity: issueKey({ repoId, number }),
    aliases: [
      `#${number}`,
      `${number}`,
      `${fullName.slice(fullName.indexOf("/") + 1)}#${number}`,
      reference,
    ],
  }
}

/**
 * An issue or pull request of the work or search groups. `url` is its Forgejo address
 * (`forgejoUrl`), which `openExternal` opens; without one it offers no way to open Forgejo, and one
 * that opens nothing else is not listed (null). Only an issue opens on a board (`issueBoardHref`),
 * since no board shows a pull request.
 */
export const issueItem = (
  item: DashboardItem,
  id: string,
  issueBoardHref: IssueBoardHref,
  url: string | null,
  openExternal: OpenExternal,
  extra: { readonly keywords?: string; readonly hint?: string; readonly remember: boolean },
): PaletteItem | null => {
  const base = {
    id,
    title: item.title,
    subtitle: `${item.repo}#${item.number}`,
    ...issueNames(item.repo, item.repoId, item.number),
    icon: item.kind,
    kind: { type: item.kind, state: item.state },
    ...extra,
  }
  const href = item.kind === "issue" ? issueBoardHref(item) : null
  if (href === null) {
    return url === null ? null : { ...base, external: true, run: () => openExternal(url) }
  }
  return {
    ...base,
    enterLabel: "Open on the board",
    ...(url === null
      ? {}
      : { alternate: { label: "Open in Forgejo", run: () => openExternal(url) } }),
    run: ({ navigate }) => navigate(href),
  }
}

/**
 * The cards of the board on screen, as it shows them: `board` is the board as every board and the
 * Plan page show it (`OrgViews`, `project`), so the palette lists no issue under a name its
 * repository no longer has, nor another repository's that a newer read or answer took it for, and
 * no new issue on its way, which nothing opens. Each opens on the board (`cardHref`), and in Forgejo
 * (`openExternal`) while `forgejoLink` gives its address.
 */
export const cardItems = (
  board: ShownBoard,
  cardHref: (card: BoardCard) => string,
  forgejoLink: (page: ForgejoPage) => string | null,
  openExternal: OpenExternal,
): ReadonlyArray<PaletteItem> =>
  board.cards.filter(isAnswered).map((card) => {
    const column = board.columns.find(({ key }) => key === card.column)
    const href = cardHref(card)
    const url = forgejoLink(forgejoPage(cardRepo(card), card))
    return {
      id: `card:${issueKey(card)}`,
      title: card.title,
      subtitle: `${card.repo}#${card.number}`,
      ...issueNames(cardRepo(card), card.repoId, card.number),
      icon: "issue",
      kind: { type: "issue", state: card.state },
      ...(column === undefined ? {} : { hint: column.title }),
      enterLabel: "Open on the board",
      ...(url === null
        ? {}
        : { alternate: { label: "Open in Forgejo", run: () => openExternal(url) } }),
      remember: true,
      run: ({ navigate }) => navigate(href),
    }
  })
