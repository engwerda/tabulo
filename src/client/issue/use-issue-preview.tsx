import { type MouseEvent, type ReactNode, Suspense, useEffect, useMemo, useRef } from "react"
import { useSearchParams } from "wouter"
import { useHistoryState } from "wouter/use-browser-location"
import { isMac } from "../palette/keys.tsx"
import { type ShortcutSection, usePageShortcuts } from "../palette/ShortcutsDialog.tsx"
import { isTypingTarget } from "../ui/primitives.tsx"
import { useToast } from "../ui/toast.tsx"
import type { PanelIssue } from "./panel-issue.ts"
import {
  closeMove,
  focusAfterPreview,
  type HeldPreview,
  issueRef,
  type MissNotice,
  type NameTaken,
  nameTaken,
  openedEntry,
  PREVIEW_PARAM,
  type PreviewOrigin,
  type PreviewRow,
  previewedRepoId,
  previewKeyAction,
  previewNow,
  reopenedEntry,
  rowPreviews,
  withPreviewParam,
} from "./preview.ts"
import { useForgejoLinks } from "./use-forgejo-links.ts"

/** Opens the preview of `ref` from the link that was clicked. */
export type OpenPreview = (ref: string, link: HTMLAnchorElement) => void

/**
 * What a page's panel gets to open another preview, close this one, and give focus back, and
 * whether the page lists another repository's issue under a repository's name (`nameTaken`), as of
 * the issue it shows or of a pull request that references it, which `forgejoUrl` takes besides the
 * session's claims of the name.
 */
export type PreviewControls = {
  readonly open: OpenPreview
  readonly close: () => void
  readonly restoreFocus: () => void
  readonly nameTaken: NameTaken
}

/** The keys a page handles while a preview is open. */
const PREVIEW_SHORTCUTS: ReadonlyArray<ShortcutSection> = [
  {
    title: "Preview",
    rows: [
      { keys: ["O"], label: "Open in Forgejo" },
      { keys: [isMac ? "⌘" : "Ctrl", "↵"], label: "Send a comment" },
      { keys: ["Esc"], label: "Close" },
    ],
  },
]

const NO_SHORTCUTS: ReadonlyArray<ShortcutSection> = []

const NOTHING_LISTED = (): ReadonlyArray<number> => []

/** Marks what focus returns to after a preview: a dashboard section, an epic's card, a list. */
export const previewSection = (id: string) => ({ "data-preview-section": id })

/**
 * Whether a click on a link to an issue opens its preview: a plain primary click. A click with a
 * modifier key or the middle button opens the link's address, Forgejo, as the browser does.
 */
export const opensPreview = (event: MouseEvent<HTMLAnchorElement>) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/**
 * A row link's props. A plain primary click, or Enter, opens the preview of `ref`. The link keeps
 * Forgejo's address, so a click with a modifier key or the middle button still opens Forgejo in a
 * new tab; a row whose issue has none (`forgejoUrl`) links the page itself, `""`, instead. A row
 * whose link opens only Forgejo passes null, so it keeps its place among the rows. `repoId`, the
 * Forgejo id of the row's repository, goes with the preview it opens.
 */
export const previewLink = (ref: string | null, onPreview: OpenPreview, repoId?: number) =>
  ref === null
    ? { "data-preview-row": "" }
    : {
        "data-preview-row": ref,
        ...(repoId === undefined ? {} : { "data-preview-repo-id": String(repoId) }),
        onClick: (event: MouseEvent<HTMLAnchorElement>) => {
          if (!opensPreview(event)) return
          event.preventDefault()
          onPreview(ref, event.currentTarget)
        },
      }

type PageSection = { readonly id: string; readonly element: HTMLElement }

const sectionOf = (element: HTMLElement): PageSection => ({
  id: element.dataset.previewSection ?? "",
  element,
})

/** A section's row links that show; the children of a collapsed epic are in the page but hidden. */
const rowsOf = ({ element }: PageSection) =>
  [...element.querySelectorAll<HTMLElement>("[data-preview-row]")].filter(
    (row) => row.getClientRects().length > 0,
  )

/** The repository id a row link names (`previewLink`), if any. */
const linkRepoId = (link: HTMLElement) => {
  const linked = Number(link.dataset.previewRepoId)
  return Number.isInteger(linked) && linked > 0 ? linked : undefined
}

/** The issue a row link previews; null for one that opens Forgejo. */
const rowOf = (row: HTMLElement): PreviewRow | null => {
  const ref = row.dataset.previewRow
  return ref ? { ref, repoId: linkRepoId(row) } : null
}

/** The issue `issue` as a row that previews it names it (`rowPreviews`). */
const previewRowOf = (issue: PanelIssue): PreviewRow => ({
  ref: issueRef(issue),
  repoId: issue.repoId,
})

const pageSections = () =>
  [...document.querySelectorAll<HTMLElement>("[data-preview-section]")].map(sectionOf)

const originOf = (link: HTMLElement): PreviewOrigin | null => {
  const element = link.closest<HTMLElement>("[data-preview-section]")
  if (element === null) return null
  const section = sectionOf(element)
  return { section: section.id, index: rowsOf(section).indexOf(link) }
}

/** What a page tells its preview. */
export type PreviewSource<P extends { readonly issue: PanelIssue }> = {
  /** What `ref` names in the page's loaded data; undefined when nothing loaded lists it. */
  /**
   * The preview of `ref`, of the repository `repoId` when the row that opened it named one, as the
   * page lists it.
   */
  readonly find: (ref: string, repoId: number | undefined) => P | undefined
  /**
   * The ids of the repositories the page lists issues of under `repo`, an `owner/name`, in any of
   * its loaded data, matching without regard to case, each once (`nameTaken`): a lookup in an index
   * of the listing (`indexedRepoIds`), since every row the page shows asks it. None for a page whose
   * reads claim every name they list (`keepNameOwners`), as the Plan page's, which `forgejoUrl`
   * reads itself.
   */
  readonly listed?: (repo: string) => ReadonlyArray<number>
  /** The page's last read succeeded and came after the page opened, so a miss is current. */
  readonly fresh: boolean
  /** The notice that closes a preview the page does not list; null keeps it in the address. */
  readonly missing: (ref: string) => MissNotice | null
  /** The section a preview that no row opened counts as opened from, by its `previewSection` id. */
  readonly homeSection: (preview: P) => string | null
  /** The page's panel, inside a Suspense boundary for a lazily loaded one. */
  readonly render: (preview: P, controls: PreviewControls) => ReactNode
  /** The page's own keys, which the shortcut list shows before the preview's; a constant. */
  readonly shortcuts?: ReadonlyArray<ShortcutSection>
}

/**
 * The preview that `?item=` names, and opening and closing it: the history entry, the issue a
 * refetch no longer lists, the notice for an address the page does not list, the keys, and where
 * focus returns. Rows open it through `previewLink`, inside elements marked with `previewSection`.
 */
export const useIssuePreview = <P extends { readonly issue: PanelIssue }>({
  find,
  listed = NOTHING_LISTED,
  fresh,
  missing,
  homeSection,
  render,
  shortcuts: pageKeys = NO_SHORTCUTS,
}: PreviewSource<P>) => {
  const toast = useToast()
  const [params, setParams] = useSearchParams()
  const ref = params.get(PREVIEW_PARAM)
  const setRef = (value: string | null, options: { replace: boolean; state?: unknown }) =>
    setParams((current) => withPreviewParam(current, value), options)

  // The history entry names the repository of the row that opened the preview, which another row of
  // the same name changes without changing the address.
  const entry = useHistoryState<unknown>()
  const held = useRef<HeldPreview<P> | null>(null)
  const hold = previewNow(previewedRepoId(entry), held.current, ref, find)
  held.current = hold.held
  const shown = hold.shown
  const taken = nameTaken(listed)
  const forgejoLink = useForgejoLinks(taken)

  const opener = useRef<PreviewOrigin | null>(null)
  // A preview restored by a reload or reached through history takes its issue's row as its opener
  // while the row is there, so focus can return to that place after Mark read removes it.
  useEffect(() => {
    if (ref === null) opener.current = null
    else if (shown !== undefined && opener.current === null) {
      const wanted = previewRowOf(shown.issue)
      for (const section of pageSections()) {
        const index = rowsOf(section).findIndex((row) => rowPreviews(rowOf(row), wanted))
        if (index !== -1) {
          opener.current = { section: section.id, index }
          break
        }
      }
    }
  })
  const open: OpenPreview = (next, link) => {
    // A link in the panel itself switches the preview and keeps the row that opened the first.
    opener.current = originOf(link) ?? opener.current
    const repoId = linkRepoId(link)
    setRef(
      next,
      ref === null
        ? { replace: false, state: openedEntry(window.location.search, repoId) }
        : { replace: true, state: reopenedEntry(window.history.state, repoId) },
    )
  }
  // Leaving the page with a preview open unmounts the panel after the next page has rendered, and
  // focus must not jump to a row of that page.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const restoreFocus = () => {
    if (shown === undefined || !mounted.current) return
    const sections = pageSections().map((section) => ({ ...section, rows: rowsOf(section) }))
    const target = focusAfterPreview(
      sections.map(({ id, rows }) => ({ section: id, rows: rows.map(rowOf) })),
      previewRowOf(shown.issue),
      opener.current,
      homeSection(shown),
    )
    const at = sections.find(({ id }) => id === target?.section)
    if (target === null || at === undefined) return
    ;(target.row === "heading"
      ? at.element.querySelector<HTMLElement>("h2")
      : at.rows[target.row]
    )?.focus()
  }
  const close = () => {
    if (closeMove(window.history.state, window.location.search) === "back") window.history.back()
    else setRef(null, { replace: true })
    restoreFocus()
  }

  // A preview in the address that the page does not list, such as an old link.
  useEffect(() => {
    if (ref === null || !fresh || shown !== undefined) return
    const notice = missing(ref)
    if (notice === null) return
    toast({ tone: "warning", ...notice })
    setRef(null, { replace: true })
  })

  usePageShortcuts(useMemo(() => [...pageKeys, ...PREVIEW_SHORTCUTS], [pageKeys]))
  const shortcuts = useRef<(event: KeyboardEvent) => void>(() => {})
  shortcuts.current = (event) => {
    if (shown === undefined) return
    const action = previewKeyAction(
      event,
      isTypingTarget(event.target),
      document.querySelector("dialog[open]") !== null,
    )
    if (action === null) return
    if (action === "close") close()
    else {
      const url = forgejoLink(shown.issue)
      if (url !== null) window.open(url, "_blank", "noreferrer")
    }
    event.preventDefault()
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcuts.current(event)
    document.addEventListener("keydown", listener)
    return () => document.removeEventListener("keydown", listener)
  }, [])

  const panel = shown !== undefined && (
    <Suspense fallback={null}>
      {render(shown, { open, close, restoreFocus, nameTaken: taken })}
    </Suspense>
  )
  /**
   * `shown` is the preview open now, of the issue it resolved; `forgejoLink` the address of a Forgejo
   * page the page lists, as its rows link it (`forgejoUrl`).
   */
  return { open, panel, shown, forgejoLink }
}
