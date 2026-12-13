import { notifyManager, useQueryClient } from "@tanstack/react-query"
import {
  createContext,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react"
import type { OpenEpics } from "../../shared/api.ts"
import { Glyph } from "../palette/icons.tsx"
import { chipTwins, epicChipText, openEpicsQueryKey } from "./epics-view.ts"

type ChipEpic = { readonly id: number; readonly title: string }

const EpicTwins = createContext<ReadonlySet<number>>(new Set())

/**
 * The open epics a picker last read, as the cache holds them, and when that read's answer came. It
 * reads nothing and adds no query to the cache, since a query added while the page renders changes
 * the cache the page's views read. It changes only with that answer, and hears the cache after a
 * render, as TanStack's own hooks do: a picker's new observer tells the cache of its first result
 * while the picker renders, which must not update the provider then.
 */
const useCachedOpenEpics = (org: string) => {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (changed: () => void) =>
      queryClient.getQueryCache().subscribe(notifyManager.batchCalls(changed)),
    [queryClient],
  )
  const data = useSyncExternalStore(subscribe, () =>
    queryClient.getQueryData<OpenEpics>(openEpicsQueryKey(org)),
  )
  const readAt = useSyncExternalStore(
    subscribe,
    () => queryClient.getQueryState(openEpicsQueryKey(org))?.dataUpdatedAt ?? 0,
  )
  return { data, readAt }
}

/**
 * Tells the chips inside it which epics to show by id too (`chipTwins`): among `epics`, those on
 * the page's cards or rows, which its read whose answer came at `readAt` shows, and the open epics
 * the page read for a picker no earlier, which it does not read for this.
 */
export const EpicTwinsProvider = ({
  org,
  epics,
  readAt,
  children,
}: {
  org: string
  epics: ReadonlyArray<ChipEpic | null | undefined>
  readAt: number
  children: ReactNode
}) => {
  const picked = useCachedOpenEpics(org)
  const twins = useMemo(
    () =>
      chipTwins(
        epics,
        picked.data === undefined ? undefined : { epics: picked.data.epics, readAt: picked.readAt },
        readAt,
      ),
    [epics, picked.data, picked.readAt, readAt],
  )
  return <EpicTwins.Provider value={twins}>{children}</EpicTwins.Provider>
}

/**
 * Where a chip above a row's link goes, as the link does: the issue's address, which a click with a
 * modifier key or the middle button opens, and the link's own plain click.
 */
export type ChipLink = {
  readonly href: string
  readonly onClick?: ((event: MouseEvent<HTMLAnchorElement>) => void) | undefined
}

const chipClass =
  "inline-flex h-4.5 min-w-0 items-center gap-1 rounded-md bg-zinc-100 px-1.5 text-2xs font-medium text-zinc-600 ring-1 ring-zinc-200/80 ring-inset dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700/70"

/**
 * An issue's epic as a quiet chip on a board card or a plan row: its title, which a long one
 * truncates, whole in the tooltip, and its id when another epic the page knows of has its title.
 * On a row whose link covers it, `link` makes it a link above the row's, so a pointer finds its
 * tooltip, and a click with any button or modifier key goes where a click on the row's link goes.
 * That link is outside the Tab order and hidden from screen readers, which hear the epic beside it:
 * the row's link stays the row's one keyboard stop and the one link a screen reader finds.
 */
export const EpicChip = ({
  epic,
  className = "",
  link,
}: {
  epic: ChipEpic
  className?: string
  link?: ChipLink | undefined
}) => {
  const twin = useContext(EpicTwins).has(epic.id)
  const text = epicChipText(epic, twin)
  // What a pointer sees; screen readers hear `label` in its place.
  const face = (
    <>
      <Glyph name="epics" className="size-3 shrink-0 text-zinc-400 dark:text-zinc-500" />
      <span aria-hidden="true" className="truncate">
        {epic.title}
      </span>
      {twin && (
        <span aria-hidden="true" className="shrink-0 text-zinc-400 tabular-nums dark:text-zinc-500">
          #{epic.id}
        </span>
      )}
    </>
  )
  const label = <span className="sr-only">{text.label}</span>
  return link === undefined ? (
    <span title={text.tooltip} className={`${chipClass} ${className}`}>
      {label}
      {face}
    </span>
  ) : (
    <>
      {/* biome-ignore lint/a11y/useAnchorContent: a redundant link to the row's issue, which the row's link names; the label beside it reads the epic */}
      <a
        href={link.href}
        target="_blank"
        rel="noreferrer"
        tabIndex={-1}
        aria-hidden="true"
        draggable={false}
        title={text.tooltip}
        onClick={link.onClick}
        className={`${chipClass} relative z-10 ${className}`}
      >
        {face}
      </a>
      {label}
    </>
  )
}
