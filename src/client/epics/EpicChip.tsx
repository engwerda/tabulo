import { Glyph } from "../palette/icons.tsx"

/**
 * An issue's epic as a quiet chip on a board card or a plan row: its title, which a long one
 * truncates, whole in the tooltip.
 */
export const EpicChip = ({ title, className = "" }: { title: string; className?: string }) => (
  <span
    title={`Epic: ${title}`}
    className={`inline-flex h-4.5 min-w-0 items-center gap-1 rounded-md bg-zinc-100 px-1.5 text-2xs font-medium text-zinc-600 ring-1 ring-zinc-200/80 ring-inset dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700/70 ${className}`}
  >
    <Glyph name="epics" className="size-3 shrink-0 text-zinc-400 dark:text-zinc-500" />
    <span className="sr-only">Epic: </span>
    <span className="truncate">{title}</span>
  </span>
)
