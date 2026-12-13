import { useQueryClient } from "@tanstack/react-query"
import {
  createContext,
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
 * the cache the page's views read.
 */
const useCachedOpenEpics = (org: string) => {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (changed: () => void) => queryClient.getQueryCache().subscribe(changed),
    [queryClient],
  )
  return useSyncExternalStore(subscribe, () =>
    queryClient.getQueryState<OpenEpics>(openEpicsQueryKey(org)),
  )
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
  const open = useCachedOpenEpics(org)
  const twins = useMemo(
    () =>
      chipTwins(
        epics,
        open?.data === undefined
          ? undefined
          : { epics: open.data.epics, readAt: open.dataUpdatedAt },
        readAt,
      ),
    [epics, open, readAt],
  )
  return <EpicTwins.Provider value={twins}>{children}</EpicTwins.Provider>
}

/**
 * An issue's epic as a quiet chip on a board card or a plan row: its title, which a long one
 * truncates, whole in the tooltip, and its id when another epic the page knows of has its title.
 * On a row whose link covers it, `onClick` lifts it above the link, so a pointer finds its tooltip,
 * and sends a click on it where the link goes; the link stays the row's one keyboard stop.
 */
export const EpicChip = ({
  epic,
  className = "",
  onClick,
}: {
  epic: ChipEpic
  className?: string
  onClick?: (() => void) | undefined
}) => {
  const twin = useContext(EpicTwins).has(epic.id)
  const text = epicChipText(epic, twin)
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the row's link, which the click follows, is its keyboard path
    // biome-ignore lint/a11y/useKeyWithClickEvents: the row's link, which the click follows, is its keyboard path
    <span
      title={text.tooltip}
      onClick={onClick}
      className={`inline-flex h-4.5 min-w-0 items-center gap-1 rounded-md bg-zinc-100 px-1.5 text-2xs font-medium text-zinc-600 ring-1 ring-zinc-200/80 ring-inset dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700/70 ${onClick === undefined ? "" : "relative z-10 cursor-pointer"} ${className}`}
    >
      <Glyph name="epics" className="size-3 shrink-0 text-zinc-400 dark:text-zinc-500" />
      <span className="sr-only">{text.label}</span>
      <span aria-hidden="true" className="truncate">
        {epic.title}
      </span>
      {twin && (
        <span aria-hidden="true" className="shrink-0 text-zinc-400 tabular-nums dark:text-zinc-500">
          #{epic.id}
        </span>
      )}
    </span>
  )
}
