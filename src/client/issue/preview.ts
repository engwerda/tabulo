import type { QueryClient } from "@tanstack/react-query"
import { claimedOwnerIds } from "../board/board-sync.ts"
import { linkedRepoPage, nameReplaced, type PanelIssue, readAsReplaced } from "./panel-issue.ts"
import { repoIdsByName } from "./repo-ids.ts"

/** The address parameter that names the previewed issue as `owner/repo#12`, percent-encoded. */
export const PREVIEW_PARAM = "item"

/** `owner/repo#number` of the issue a preview shows, as its rows and the address write it. */
export const issueRef = (issue: PanelIssue) => `${issue.owner}/${issue.repo}#${issue.number}`

/** The address parameters with `ref` as the preview, or without a preview for null. */
export const withPreviewParam = (params: URLSearchParams, ref: string | null) => {
  const next = new URLSearchParams(params)
  if (ref === null) next.delete(PREVIEW_PARAM)
  else next.set(PREVIEW_PARAM, ref)
  return next
}

const withoutPreview = (search: string) =>
  withPreviewParam(new URLSearchParams(search), null).toString()

/** The history state of an entry that opening a preview added: the address it was opened from. */
export type PreviewEntry = {
  readonly previewOpenedFrom: string
  /**
   * The Forgejo id of the repository of the row the member opened the preview from, so the page
   * previews that issue when its sections list another repository's under the same name.
   */
  readonly previewRepoId?: number
}

export const openedEntry = (search: string, repoId: number | undefined): PreviewEntry => ({
  previewOpenedFrom: withoutPreview(search),
  ...(repoId === undefined ? {} : { previewRepoId: repoId }),
})

/** The history entry `state` with the repository of the row that opened the preview now. */
export const reopenedEntry = (state: unknown, repoId: number | undefined): unknown => {
  const { previewRepoId: _, ...rest } =
    typeof state === "object" && state !== null ? (state as Partial<PreviewEntry>) : {}
  return repoId === undefined ? rest : { ...rest, previewRepoId: repoId }
}

/** The repository of the row that opened the preview, as its history entry `state` records it. */
export const previewedRepoId = (state: unknown): number | undefined =>
  typeof state === "object" &&
  state !== null &&
  "previewRepoId" in state &&
  typeof state.previewRepoId === "number"
    ? state.previewRepoId
    : undefined

/**
 * How closing the preview leaves the address `search`. Opening a preview adds a history entry
 * that records the address it was opened from, so Back closes it, and closing goes back to the
 * entry before it while the rest of the address is unchanged. Without that record, such as for a
 * preview in the address on load, the entry before may not be the page, so closing replaces the
 * entry instead. The record lives in the entry itself, so it holds after Back, Forward, and a
 * reload.
 */
export const closeMove = (state: unknown, search: string): "back" | "replace" =>
  typeof state === "object" &&
  state !== null &&
  "previewOpenedFrom" in state &&
  state.previewOpenedFrom === withoutPreview(search)
    ? "back"
    : "replace"

/**
 * What a preview showed, and the address's reference it showed it for: the issue's own reference
 * may differ, once its repository was renamed since and the page found it under its new name.
 */
export type HeldPreview<P> = { readonly ref: string; readonly preview: P }

/**
 * The repository whose issue the preview of `ref` shows: the one its history entry names
 * (`previewedRepoId`), else, once the preview showed an issue for `ref`, that issue's
 * (`holdPreview`), so a refresh that lists another repository's issue under the name, as after
 * another repository took it, keeps showing the first, as an address a row opened does.
 */
export const previewRepoId = (
  entry: number | undefined,
  held: HeldPreview<{ readonly issue: PanelIssue }> | null,
  ref: string | null,
) =>
  entry ??
  (held !== null && ref !== null && held.ref.toLowerCase() === ref.toLowerCase()
    ? held.preview.issue.repoId
    : undefined)

/**
 * What the preview of `ref` shows, and what to hold for the next render. A preview keeps what it
 * showed for `ref` when a refetch no longer lists the issue, such as after Mark read, until it
 * closes, while it is of the repository `repoId` the preview names (`previewRepoId`); once no
 * preview is open the hold goes, so Forward finds nothing stale.
 */
export const holdPreview = <P extends { readonly issue: PanelIssue }>(
  held: HeldPreview<P> | null,
  found: P | undefined,
  ref: string | null,
  repoId: number | undefined,
): { readonly shown: P | undefined; readonly held: HeldPreview<P> | null } => {
  if (ref === null) return { shown: undefined, held: null }
  if (found !== undefined) return { shown: found, held: { ref, preview: found } }
  const same =
    held !== null &&
    held.ref.toLowerCase() === ref.toLowerCase() &&
    (repoId === undefined || held.preview.issue.repoId === repoId)
  return { shown: same ? held.preview : undefined, held }
}

/**
 * What the preview of `ref` shows now, and what to hold for the next render: what `find` finds of
 * the repository the preview names (`previewRepoId`), or what it held (`holdPreview`). `entry` is
 * the repository its history entry names.
 */
export const previewNow = <P extends { readonly issue: PanelIssue }>(
  entry: number | undefined,
  held: HeldPreview<P> | null,
  ref: string | null,
  find: (ref: string, repoId: number | undefined) => P | undefined,
) => {
  const repoId = previewRepoId(entry, held, ref)
  return holdPreview(held, ref === null ? undefined : find(ref, repoId), ref, repoId)
}

/** Whether another repository took a repository's name: `repo`, its `owner/name`, and its id. */
export type NameTaken = (repo: string, repoId: number) => boolean

/**
 * Whether the page knows that another repository took the name `repo` from the repository `repoId`:
 * it lists another repository's issue, of any number, under that name. `listed` answers the
 * repository ids of what the page lists of a repository, by its `owner/name`. A Forgejo address by
 * that name, of an issue's or of a pull request's, may then open the other repository's page.
 */
export const nameTaken =
  (listed: (repo: string) => ReadonlyArray<number>): NameTaken =>
  (repo, repoId) =>
    listed(repo).some((listedId) => listedId !== repoId)

/** Whether another repository took the name the issue was read under (`NameTaken`). */
export const issueNameTaken = (issue: PanelIssue, taken: NameTaken) =>
  taken(`${issue.owner}/${issue.repo}`, issue.repoId)

/**
 * Whether the newest claim this session of the name `repo`, in the organization its owner names,
 * whatever the spelling, gives it to another repository than `repoId` (`claimedOwnerIds`): a board
 * or plan read of that organization read it so, or a write's answer named an issue under it, also
 * once no read the cache holds reads the name (`keepNameOwners`).
 */
export const claimedTaken = (queryClient: QueryClient): NameTaken =>
  nameTaken((repo) => claimedOwnerIds(queryClient, repo))

/**
 * `nameTaken` over `listed`, the issues a page lists, each by its repository's `owner/name`,
 * whatever the case, and id.
 */
export const takenAmong = (
  listed: Iterable<{ readonly repo: string; readonly repoId: number }>,
): NameTaken => {
  const ids = repoIdsByName(listed)
  return nameTaken((repo) => ids.get(repo.toLowerCase()) ?? [])
}

/**
 * A Forgejo page by its repository's name: an issue's or a pull request's, or, without a number,
 * another page of the repository, such as a commit's or a milestone's.
 */
export type ForgejoPage = Pick<PanelIssue, "owner" | "repo" | "repoId" | "url"> & {
  readonly number: number | null
}

/** The Forgejo page `page` of the repository `fullName`, its `owner/name`. */
export const forgejoPage = (
  fullName: string,
  { repoId, number, url }: Pick<ForgejoPage, "repoId" | "number" | "url">,
): ForgejoPage => {
  const slash = fullName.indexOf("/")
  return { owner: fullName.slice(0, slash), repo: fullName.slice(slash + 1), repoId, number, url }
}

const NOTHING_TAKEN: NameTaken = () => false

/**
 * The address of the Forgejo page `page`, or null once the page knows that another repository took
 * the name it names the repository by, so it would open that repository's page: a panel's read of
 * any issue of the repository under that name answered so (`nameReplaced`), or of this issue
 * (`readAsReplaced`), or the newest claim of the name this session, in the organization the
 * address names, says so (`claimedTaken`), whichever organization the page shows, or what the page
 * lists says so (`taken`). Every link to an issue or pull request in Forgejo, and every copy or
 * opening of its address, takes it from here, through `useForgejoLinks`.
 */
export const forgejoUrl = (
  queryClient: QueryClient,
  page: ForgejoPage,
  taken: NameTaken = NOTHING_TAKEN,
) => {
  const { number } = page
  const fullName = `${page.owner}/${page.repo}`
  const replaced =
    nameReplaced(queryClient, fullName, page.repoId) ||
    (number !== null && readAsReplaced(queryClient, { ...page, number }))
  return replaced ||
    claimedTaken(queryClient)(fullName, page.repoId) ||
    taken(fullName, page.repoId)
    ? null
    : page.url
}

/**
 * The `owner/name` Forgejo rendered an issue's HTML under, and the id of the repository that had
 * it then: a comment's own (`CardComment.repo`), or the name a detail read read the description
 * by. The HTML's links into the issue's repository, such as a `#12` reference's, carry that name
 * for good, whatever name the repository has since.
 */
export type RenderedUnder = { readonly repo: string; readonly repoId: number }

/**
 * Whether an issue panel shows `href`, a link of HTML that Forgejo rendered under `rendered`, as
 * text: a link into a page of the repository by that name (`linkedRepoPage`), whichever name the
 * panel shows `issue` under now, once `linkOf` links nothing to that page (`forgejoUrl`), by that
 * name, that repository's id, and the number of the issue or pull request the link opens, or none
 * for another page of the repository, as for any other link to it. A link elsewhere stays: Tabulo
 * cannot tell which repository its author meant. The Forgejo is the one `issue`'s own address is
 * on, by that address's path alone (`linkedRepoPage`).
 */
export const unlinkedIn =
  (
    linkOf: (page: ForgejoPage) => string | null,
    issue: Pick<PanelIssue, "owner" | "repo" | "number" | "kind" | "url">,
    rendered: RenderedUnder,
  ) =>
  (href: string) => {
    const linked = linkedRepoPage(href, rendered.repo, issue)
    if (linked === null) return false
    const page = forgejoPage(rendered.repo, {
      repoId: rendered.repoId,
      number: linked.number,
      url: href,
    })
    return linkOf(page) === null
  }

/** The notice that closes a preview the page does not list. */
export type MissNotice = { readonly title: string; readonly detail: string }

/**
 * What a key pressed while a preview is open does: `O` opens the issue in Forgejo and `Escape`
 * closes the preview. Keys with a modifier, keys someone types into a field, and keys while a
 * dialog is open over the page do nothing here.
 */
export const previewKeyAction = (
  event: {
    readonly key: string
    readonly metaKey: boolean
    readonly ctrlKey: boolean
    readonly altKey: boolean
    readonly defaultPrevented: boolean
  },
  typing: boolean,
  dialogOpen: boolean,
): "close" | "forgejo" | null => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return null
  if (typing || dialogOpen) return null
  if (event.key === "Escape") return "close"
  if (event.key === "o" || event.key === "O") return "forgejo"
  return null
}

/** Where a preview was opened from: a section, by its id, and the row's place in it. */
export type PreviewOrigin = { readonly section: string; readonly index: number }

/**
 * The issue a row link previews: its `owner/repo#number`, and its repository's id when the row
 * names one.
 */
export type PreviewRow = { readonly ref: string; readonly repoId?: number | undefined }

/**
 * Whether `row` previews `issue`: the same repository and number when both name a repository,
 * whatever name each has it under, since a repository may have been renamed and another taken its
 * name; else the same reference, without regard to case.
 */
export const rowPreviews = (row: PreviewRow | null, issue: PreviewRow) => {
  if (row === null) return false
  if (row.repoId === undefined || issue.repoId === undefined) {
    return row.ref.toLowerCase() === issue.ref.toLowerCase()
  }
  const numberOf = (ref: string) => ref.slice(ref.lastIndexOf("#"))
  return row.repoId === issue.repoId && numberOf(row.ref) === numberOf(issue.ref)
}

/** A section of the page as focus sees it: the issue each row link previews, in order. */
export type SectionRows = {
  readonly section: string
  /** Null for a row whose link opens Forgejo rather than a preview. */
  readonly rows: ReadonlyArray<PreviewRow | null>
}

/** A row link to focus, by its place in its section, or the section's heading. */
export type FocusTarget =
  | { readonly section: string; readonly row: number }
  | { readonly section: string; readonly row: "heading" }

/**
 * Where focus goes when the preview of `issue` closes: the issue's row (`rowPreviews`) in the
 * section it was opened from, else its first row on the page, else the row now in the opener's
 * place, else that section's heading. Without an origin, or when a refresh took the origin's section off the page,
 * it counts as opened from the first row of `fallback`, the section the page names for it, such
 * as the one that Mark read takes rows from. `sections` come in page order; null when neither the
 * issue nor the section to fall back on is on the page.
 */
export const focusAfterPreview = (
  sections: ReadonlyArray<SectionRows>,
  issue: PreviewRow,
  origin: PreviewOrigin | null,
  fallback: string | null,
): FocusTarget | null => {
  const opened =
    origin === null ? undefined : sections.find((rows) => rows.section === origin.section)
  const home = opened ?? sections.find((rows) => rows.section === fallback)
  for (const rows of home === undefined ? sections : [home, ...sections]) {
    const row = rows.rows.findIndex((each) => rowPreviews(each, issue))
    if (row !== -1) return { section: rows.section, row }
  }
  if (home === undefined) return null
  if (home.rows.length === 0) return { section: home.section, row: "heading" }
  return {
    section: home.section,
    row: Math.min(
      Math.max(opened === undefined ? 0 : (origin?.index ?? 0), 0),
      home.rows.length - 1,
    ),
  }
}
