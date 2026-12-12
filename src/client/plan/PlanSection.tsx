import { useDroppable } from "@dnd-kit/core"
import type { ReactNode } from "react"
import { previewSection } from "../issue/use-issue-preview.tsx"
import { InfoIcon } from "../ui/icons.tsx"
import { cardClass } from "../ui/primitives.tsx"
import { type PlanListId, planSectionId } from "./plan-view.ts"

/** A list's own drop target, for a drop below its rows or into an empty list. */
export const listDropId = (list: PlanListId) => `list:${list}`

/** The id of a list's heading, which names its rows and takes focus when a list above it goes. */
export const sectionHeadingId = (list: PlanListId) => `plan-${planSectionId(list)}-heading`

/** A list of the page: its header, what it holds, and what it says below that. */
export const Section = ({
  list,
  title,
  description,
  icon,
  iconClass,
  count,
  highlighted,
  droppable,
  tools,
  banner,
  footer,
  className = "",
  children,
}: {
  list: PlanListId
  title: ReactNode
  description: ReactNode
  icon: ReactNode
  /** The icon's colors, when not the quiet ones. */
  iconClass?: string | undefined
  /** How many issues the list shows, or undefined to show no count. */
  count: number | undefined
  highlighted: boolean
  /** Whether a dragged issue drops here; nothing returns an issue to New. */
  droppable: boolean
  /** Controls at the header's end. */
  tools?: ReactNode
  /** What shows between the header and the rows. */
  banner?: ReactNode
  footer?: ReactNode
  className?: string
  children: ReactNode
}) => {
  const id = planSectionId(list)
  const headingId = sectionHeadingId(list)
  const drop = useDroppable({ id: listDropId(list), disabled: !droppable })
  return (
    <section
      {...previewSection(id)}
      ref={drop.setNodeRef}
      id={id}
      aria-labelledby={headingId}
      className={`${cardClass} flex min-w-0 scroll-mt-20 flex-col overflow-hidden transition-[border-color,box-shadow] duration-150 ${
        highlighted
          ? "border-indigo-300 ring-3 ring-indigo-500/15 dark:border-indigo-500/60 dark:ring-indigo-400/15"
          : ""
      } ${className}`}
    >
      <header className="flex shrink-0 items-center gap-3 border-b border-zinc-100 px-4 py-3 dark:border-zinc-800">
        <span
          aria-hidden="true"
          className={`grid size-8 shrink-0 place-items-center rounded-lg transition-colors ${
            highlighted
              ? "bg-indigo-100 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300"
              : (iconClass ?? "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400")
          }`}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <h2
            id={headingId}
            tabIndex={-1}
            className="flex min-w-0 items-center gap-2 text-sm font-semibold text-zinc-900 focus:outline-none dark:text-zinc-100"
          >
            {title}
          </h2>
          <p className="text-xs text-pretty text-zinc-500 dark:text-zinc-400">{description}</p>
        </div>
        {count !== undefined && (
          <span className="min-w-6 rounded-full bg-zinc-100 px-2 text-center text-xs leading-5 font-medium text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
            {count}
            <span className="sr-only">{count === 1 ? " issue" : " issues"}</span>
          </span>
        )}
        {tools}
      </header>
      {banner}
      {children}
      {footer}
    </section>
  )
}

/** A quiet line below a list's rows. */
export const SectionNote = ({ children }: { children: ReactNode }) => (
  <p className="flex items-start gap-2 border-t border-zinc-100 px-4 py-2.5 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
    <InfoIcon className="mt-px size-3.5 shrink-0" />
    <span>{children}</span>
  </p>
)
