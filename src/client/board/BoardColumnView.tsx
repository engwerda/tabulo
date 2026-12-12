import { type UniqueIdentifier, useDroppable } from "@dnd-kit/core"
import { SortableContext, type SortingStrategy, useSortable } from "@dnd-kit/sortable"
import { CSS as DndCSS, useCombinedRefs } from "@dnd-kit/utilities"
import type { ReactNode } from "react"
import type { BoardColumn } from "../../shared/api.ts"
import { CollapseIcon, ExpandIcon, GripIcon } from "../ui/icons.tsx"
import { buttonClass } from "../ui/primitives.tsx"
import { ColumnDot } from "./BoardCardView.tsx"
import type { Unloaded } from "./board-view.ts"

// A board column as it shows: its header, its cards' list, and the copy a column drag carries.

/** The prefix of the id a column's list of cards registers as a drop target. */
export const COLUMN_LIST_PREFIX = "column:"
/** The prefix of the id a column registers to be dragged among the columns. */
export const SORTABLE_COLUMN_PREFIX = "sortable-column:"

export const sortableColumnId = (key: string) => `${SORTABLE_COLUMN_PREFIX}${key}`
export const sortableColumnKey = (id: UniqueIdentifier) =>
  String(id).slice(SORTABLE_COLUMN_PREFIX.length)

type ColumnProps = {
  readonly index: number
  readonly column: BoardColumn
  /** Its cards' keys as shown, with the divider above its cards without a plan. */
  readonly items: ReadonlyArray<string>
  /** Shows the dragged card where it lands, as `landingSlot` puts it among `items`. */
  readonly strategy: SortingStrategy
  /** How many cards pass the filters, not counting a card dragged in from another column. */
  readonly shown: number
  readonly total: number
  readonly highlighted: boolean
  readonly collapsed: boolean
  readonly children: ReactNode
  readonly header: ReactNode
  readonly onToggleCollapsed: () => void
  /** A fixed width that makes whole columns fill the board beside the panel. */
  readonly width: number | null
  readonly grip: { readonly describedBy: string; readonly locked: boolean } | null
  readonly dropTarget: boolean
}

const ColumnCount = ({
  shown,
  total,
  highlighted,
}: {
  shown: number
  total: number
  highlighted: boolean
}) => (
  <span
    className={`text-xs font-medium tabular-nums ${
      highlighted ? "text-indigo-700 dark:text-indigo-300" : "text-zinc-600 dark:text-zinc-400"
    }`}
    title={shown === total ? undefined : `${shown} of ${total} shown`}
  >
    {shown === total ? total : `${shown}/${total}`}
  </span>
)

const revealOnHover =
  "transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/column:opacity-100 [@media(hover:hover)]:group-hover/column:opacity-100"

export const Column = ({
  index,
  column,
  items,
  strategy,
  shown,
  total,
  highlighted,
  collapsed,
  children,
  header,
  onToggleCollapsed,
  width,
  grip,
  dropTarget,
}: ColumnProps) => {
  const droppable = useDroppable({
    id: `${COLUMN_LIST_PREFIX}${column.key}`,
    data: { column: column.key },
  })
  const sortable = useSortable({
    id: sortableColumnId(column.key),
    disabled: { draggable: grip === null || grip.locked, droppable: !dropTarget },
  })
  const railRef = useCombinedRefs(droppable.setNodeRef, sortable.setNodeRef)
  const sorting = {
    transform: DndCSS.Translate.toString(sortable.transform),
    // An inline transition replaces the surface's color fade, which every drag sets one on.
    transition: sortable.transition && `${sortable.transition}, ${SURFACE_FADE}`,
  }
  // Column keys are label names with spaces and slashes, which aria-labelledby cannot reference.
  const headingId = `board-column-${index}`
  const count = <ColumnCount shown={shown} total={total} highlighted={highlighted} />
  const gripButton = (className: string) =>
    grip !== null && (
      <button
        type="button"
        ref={sortable.setActivatorNodeRef}
        {...sortable.attributes}
        {...sortable.listeners}
        aria-describedby={grip.describedBy}
        aria-label={`Move the ${column.title} column`}
        title={`Move the ${column.title} column`}
        className={`${buttonClass.iconSmall} cursor-grab touch-none active:cursor-grabbing aria-disabled:cursor-default aria-disabled:opacity-50 max-sm:hidden ${className}`}
      >
        <GripIcon className="size-3.5" />
      </button>
    )

  if (collapsed) {
    return (
      <section
        ref={railRef}
        style={sorting}
        aria-labelledby={headingId}
        className={`group/column flex w-11 shrink-0 snap-start flex-col items-center gap-3 rounded-xl py-2 transition-colors ${
          sortable.isDragging
            ? columnPlaceholder
            : highlighted
              ? columnHighlight
              : `${columnSurface} hover:bg-zinc-200/50 dark:hover:bg-zinc-900`
        }`}
      >
        {gripButton(revealOnHover)}
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded="false"
          aria-label={`Expand ${column.title}`}
          title={`Expand ${column.title}`}
          className={buttonClass.iconSmall}
        >
          <ExpandIcon className="size-3.5" />
        </button>
        <ColumnDot column={column} />
        <h2
          id={headingId}
          data-column-key={column.key}
          tabIndex={-1}
          className="text-sm font-semibold text-zinc-700 [writing-mode:vertical-rl] dark:text-zinc-300"
        >
          {column.title}
        </h2>
        {count}
      </section>
    )
  }

  return (
    <section
      ref={sortable.setNodeRef}
      aria-labelledby={headingId}
      style={width === null ? sorting : { ...sorting, flex: "none", width, minWidth: 0 }}
      className={`group/column flex h-full min-w-[14.5rem] max-w-[24rem] shrink grow basis-[16.5rem] snap-start flex-col rounded-xl transition-colors max-sm:w-[85vw] max-sm:max-w-none max-sm:shrink-0 max-sm:grow-0 max-sm:basis-auto ${
        sortable.isDragging ? columnPlaceholder : highlighted ? columnHighlight : columnSurface
      }`}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 pr-1.5 pl-3">
        <ColumnDot column={column} />
        <h2
          id={headingId}
          data-column-key={column.key}
          tabIndex={-1}
          className="truncate text-sm font-semibold text-zinc-800 dark:text-zinc-200"
        >
          {column.title}
        </h2>
        {count}
        <span className={`ml-auto flex items-center ${revealOnHover}`}>
          {gripButton("")}
          {header}
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded="true"
            aria-label={`Collapse ${column.title}`}
            title={`Collapse ${column.title}`}
            className={`${buttonClass.iconSmall} max-sm:hidden`}
          >
            <CollapseIcon className="size-3.5" />
          </button>
        </span>
      </header>
      <SortableContext items={[...items]} strategy={strategy}>
        <ul
          ref={droppable.setNodeRef}
          className="scroll-thin flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pt-1.5 pb-2"
        >
          {children}
        </ul>
      </SortableContext>
    </section>
  )
}

const columnSurface = "bg-zinc-100/70 dark:bg-zinc-900/60"
const SURFACE_FADE = "background-color 150ms cubic-bezier(0.4, 0, 0.2, 1)"
const columnHighlight =
  "bg-indigo-50/80 ring-1 ring-indigo-200 ring-inset dark:bg-indigo-500/[0.07] dark:ring-indigo-500/30"
const columnPlaceholder =
  "bg-indigo-50/60 outline-1 -outline-offset-1 outline-indigo-300 outline-dashed dark:bg-indigo-500/[0.06] dark:outline-indigo-400/40 [&>*]:opacity-0"

// dnd-kit measures the overlay's only child for collisions and keyboard moves, so the tilt sits
// one level down, as on the card overlay.
export const OverlayColumn = ({
  column,
  shown,
  total,
  collapsed,
}: {
  column: BoardColumn
  shown: number
  total: number
  collapsed: boolean
}) => (
  <div>
    {collapsed ? (
      <div
        className={`flex w-11 flex-col items-center gap-3 rounded-xl py-2 ${overlayColumnSurface}`}
      >
        <ColumnDot column={column} />
        <p className="text-sm font-semibold text-zinc-700 [writing-mode:vertical-rl] dark:text-zinc-300">
          {column.title}
        </p>
        <ColumnCount shown={shown} total={total} highlighted={false} />
      </div>
    ) : (
      <div className={`rounded-xl ${overlayColumnSurface}`}>
        <div className="flex h-10 items-center gap-2 pr-1.5 pl-3">
          <ColumnDot column={column} />
          <p className="truncate text-sm font-semibold text-zinc-800 dark:text-zinc-200">
            {column.title}
          </p>
          <ColumnCount shown={shown} total={total} highlighted={false} />
        </div>
        <div className="h-16" />
      </div>
    )}
  </div>
)

const overlayColumnSurface =
  "rotate-1 cursor-grabbing bg-zinc-100 shadow-lift ring-1 ring-zinc-900/5 dark:bg-zinc-900 dark:ring-white/5"

/**
 * Where a column's cards without a plan start, below its planned cards. It stays droppable, since
 * dnd-kit measures only droppables and the gap a drag opens moves it along with the cards by its
 * measured place, but collisions and keyboard moves skip it, so no card is ever over it.
 */
export const PlanDivider = ({ id }: { id: string }) => {
  const sortable = useSortable({ id, disabled: { draggable: true, droppable: false } })
  return (
    <li
      ref={sortable.setNodeRef}
      title="These cards have no place in the plan yet. Drag one above this line to give it one."
      style={{
        transform: DndCSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className="flex select-none items-center gap-2 px-1 py-1 text-2xs font-medium text-zinc-500 dark:text-zinc-400"
    >
      <span aria-hidden="true" className="h-px w-3 shrink-0 bg-zinc-300/80 dark:bg-zinc-700/80" />
      <span className="truncate">Not in the plan yet, newest first</span>
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-zinc-300/80 dark:bg-zinc-700/80" />
    </li>
  )
}

/**
 * What hides cards of the board: the filters, the active sprint, whose issues alone the board
 * shows, or nothing.
 */
export type CardsHidden = "filters" | "sprint" | null

/**
 * What an empty column says: that the filters hide its cards, that some could not load or have not
 * loaded yet (`unloaded`), that the sprint hides them, which a column whose cards may not all have
 * loaded never says, or that it holds none.
 */
export const EmptyColumn = ({
  hidden,
  unloaded,
  column,
}: {
  readonly hidden: CardsHidden
  readonly unloaded: Unloaded | undefined
  readonly column: BoardColumn
}) => (
  <li className="px-3 py-5 text-center text-xs text-zinc-600 dark:text-zinc-400">
    {hidden === "filters"
      ? "No cards match the filters"
      : unloaded === "failed"
        ? "Some cards could not load"
        : unloaded === "pending"
          ? "The cards have not loaded yet"
          : hidden === "sprint"
            ? "No sprint issues"
            : column._tag === "Done"
              ? "Nothing closed recently"
              : "No cards"}
  </li>
)
