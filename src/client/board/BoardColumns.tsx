import {
  type Announcements,
  type CollisionDetection,
  closestCenter,
  closestCorners,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  type DroppableContainer,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  MouseSensor,
  type SensorContext,
  TouchSensor,
  type UniqueIdentifier,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  type SortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS as DndCSS, useCombinedRefs } from "@dnd-kit/utilities"
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { Board, BoardCard, BoardColumn } from "../../shared/api.ts"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CollapseIcon,
  ExpandIcon,
  GripIcon,
  PlusIcon,
} from "../ui/icons.tsx"
import { buttonClass, Segmented } from "../ui/primitives.tsx"
import {
  type CardActions,
  ColumnDot,
  NewIssueCard,
  OverlayCard,
  SortableCard,
} from "./BoardCardView.tsx"
import {
  type Announcement,
  type CardMove,
  cardLanding,
  columnCards,
  columnItems,
  type DragPreview,
  type DropMove,
  dragLandings,
  isDivider,
  type Landing,
  landingSlot,
  previewKeys,
  sameLanding,
} from "./board-view.ts"
import { isNewIssue } from "./writes.ts"

const COLUMN_LIST_PREFIX = "column:"
const SORTABLE_COLUMN_PREFIX = "sortable-column:"

const sortableColumnId = (key: string) => `${SORTABLE_COLUMN_PREFIX}${key}`
const sortableColumnKey = (id: UniqueIdentifier) => String(id).slice(SORTABLE_COLUMN_PREFIX.length)

type DragKind = "card" | "column"

const dragKind = (id: UniqueIdentifier): DragKind =>
  String(id).startsWith(SORTABLE_COLUMN_PREFIX) ? "column" : "card"

type DragBehaviour = {
  readonly collision: CollisionDetection
  readonly keyboard: KeyboardCoordinateGetter
  readonly announcements: Announcements
  readonly over: (event: DragOverEvent) => void
  readonly drop: (event: DragEndEvent) => void
  readonly overlay: (id: string) => ReactNode
}

const besideColumn = (
  event: KeyboardEvent,
  { collisionRect, droppableRects, droppableContainers }: SensorContext,
  isColumn: (id: UniqueIdentifier) => boolean,
) => {
  if (collisionRect === null) return undefined
  const columns = droppableContainers
    .getEnabled()
    .filter((container) => isColumn(container.id))
    .flatMap((container) => {
      const rect = droppableRects.get(container.id)
      return rect === undefined ? [] : [rect]
    })
    .sort((a, b) => a.left - b.left)
  const middle = collisionRect.left + collisionRect.width / 2
  const distance = (rect: { left: number; right: number }) =>
    middle < rect.left ? rect.left - middle : middle > rect.right ? middle - rect.right : 0
  const current = columns.reduce(
    (best, rect, index) =>
      best === -1 || distance(rect) < distance(columns[best] ?? rect) ? index : best,
    -1,
  )
  const target = columns[current + (event.code === "ArrowRight" ? 1 : -1)]
  return target === undefined
    ? undefined
    : { target, x: target.left + (target.width - collisionRect.width) / 2 }
}

/**
 * The sensor context with the droppables that `skip` names disabled, so a keyboard move passes
 * them by. They stay in it, since the move looks up the dragged card's own droppable.
 */
const skipping = (
  context: SensorContext,
  skip: (id: UniqueIdentifier) => boolean,
): SensorContext => {
  const containers = context.droppableContainers
  const Containers = containers.constructor as new (
    entries: Iterable<[UniqueIdentifier, DroppableContainer]>,
  ) => typeof containers
  return {
    ...context,
    droppableContainers: new Containers(
      [...containers].map(([id, container]): [UniqueIdentifier, DroppableContainer] => [
        id,
        skip(id) ? { ...container, disabled: true } : container,
      ]),
    ),
  }
}

/** Where the dragged card `key` lands over the item `id` of the column it is in, if it is one. */
type LandingOverItem = (key: string, id: UniqueIdentifier) => Landing | undefined

/**
 * Left and right move a picked-up card one column at a time, collapsed columns included, to the
 * top of that column. Up and down move it within its column to the nearest card over which it
 * lands elsewhere than it does now, so the cards without a plan, over which it lands alike, count
 * as one; with none that way it stays, and `stuck` says so. No move goes to a divider, which is
 * sortable only so the gap moves it along. The sensor keeps the getter of the render its drag
 * started in, so `landingOver` and `stuck` hold the latest render's.
 */
const cardKeyboardCoordinates =
  (
    landingOver: RefObject<LandingOverItem>,
    stuck: RefObject<(key: string, lower: boolean) => void>,
  ): KeyboardCoordinateGetter =>
  (event, args) => {
    if (event.code === "ArrowUp" || event.code === "ArrowDown") {
      const { active, over } = args.context
      const key = active === null ? null : String(active.id)
      const at = (id: UniqueIdentifier) => (key === null ? undefined : landingOver.current(key, id))
      const now = over === null ? undefined : at(over.id)
      const next = sortableKeyboardCoordinates(event, {
        ...args,
        context: skipping(args.context, (id) => {
          if (isDivider(id)) return true
          if (now === undefined) return false
          const landing = at(id)
          return landing === undefined || sameLanding(landing, now)
        }),
      })
      if (next === undefined && now !== undefined && key !== null) {
        stuck.current(key, event.code === "ArrowDown")
      }
      return next
    }
    if (event.code !== "ArrowLeft" && event.code !== "ArrowRight") {
      return sortableKeyboardCoordinates(event, {
        ...args,
        context: skipping(args.context, isDivider),
      })
    }
    const beside = besideColumn(event, args.context, (id) =>
      String(id).startsWith(COLUMN_LIST_PREFIX),
    )
    if (beside === undefined) return undefined
    event.preventDefault()
    return { x: beside.x, y: beside.target.top + 4 }
  }

const columnKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  if (!event.code.startsWith("Arrow")) return undefined
  event.preventDefault()
  if (event.code !== "ArrowLeft" && event.code !== "ArrowRight") return undefined
  const beside = besideColumn(event, args.context, (id) => dragKind(id) === "column")
  return beside === undefined ? undefined : { x: beside.x, y: args.currentCoordinates.y }
}

/**
 * The pointer picks the column, as it does for cards: the grip sits at the header's end, far
 * from the middle of the dragged copy. A keyboard drag goes by the copy's middle.
 */
const columnCollision: CollisionDetection = (args) => {
  const droppableContainers = args.droppableContainers.filter(
    (container) => dragKind(container.id) === "column",
  )
  const point = args.pointerCoordinates
  if (point === null) return closestCenter({ ...args, droppableContainers })
  const under = droppableContainers.find((container) => {
    const rect = args.droppableRects.get(container.id)
    return rect !== undefined && point.x >= rect.left && point.x <= rect.right
  })
  if (under !== undefined) return [{ id: under.id }]
  const { x, y } = point
  return closestCenter({
    ...args,
    droppableContainers,
    collisionRect: { left: x, right: x, top: y, bottom: y, width: 0, height: 0 },
  })
}

/** The narrowest a column gets so that whole columns fill the board beside the details panel. */
const FITTED_MIN = 224
const FITTED_MAX = 384
const wideQuery = window.matchMedia("(min-width: 64rem)")

/** The fades of the phone's column tabs, by whether more tabs lie before and after the edges. */
const TAB_FADES: Record<`${boolean}-${boolean}`, string> = {
  "false-false": "",
  "false-true": "[mask-image:linear-gradient(to_right,black_calc(100%-2.5rem),transparent)]",
  "true-false": "[mask-image:linear-gradient(to_right,transparent,black_2.5rem)]",
  "true-true":
    "[mask-image:linear-gradient(to_right,transparent,black_2.5rem,black_calc(100%-2.5rem),transparent)]",
}

/**
 * Beside the details panel the board shows whole columns: as many as fit at FITTED_MIN or
 * wider share its width, and scrolling snaps from column to column. Null lets columns size
 * themselves, as they do without the panel or where the panel covers the board.
 */
const useFittedWidth = (scroller: RefObject<HTMLDivElement | null>, panelOpen: boolean) => {
  const [width, setWidth] = useState<number | null>(null)
  useLayoutEffect(() => {
    const element = scroller.current
    if (!panelOpen || element === null) {
      setWidth(null)
      return
    }
    const measure = () => {
      if (!wideQuery.matches) {
        setWidth(null)
        return
      }
      const style = getComputedStyle(element)
      const space =
        element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const gap = parseFloat(style.columnGap) || 0
      const fit = Math.max(1, Math.floor((space + gap) / (FITTED_MIN + gap)))
      setWidth(Math.min(FITTED_MAX, Math.floor((space - (fit - 1) * gap) / fit)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [scroller, panelOpen])
  return width
}

const screenReaderInstructions = {
  draggable:
    "Press Enter to open the card's details, or Space to pick it up. While it is picked up, the arrow keys move it, Space drops it, and Escape cancels. Arrow keys move between cards, and the period key opens the card's menu.",
}

const GRIP_INSTRUCTIONS =
  "Press Space to pick the column up. While it is picked up, the left and right arrow keys move it, Space drops it, and Escape cancels."

type BoardColumnsProps = {
  readonly board: Board
  /** Cards that pass the filters. Moves are computed against every card of the board. */
  readonly visible: (card: BoardCard) => boolean
  readonly filtered: boolean
  readonly viewer: string
  readonly selectedKey: string | null
  readonly collapsed: ReadonlySet<string>
  readonly onToggleCollapsed: (column: string) => void
  /** The column whose composer is open, and the composer itself. */
  readonly composing: string | null
  readonly composer: ReactNode
  readonly onCompose: (column: string) => void
  readonly canCreate: boolean
  readonly actions: CardActions
  readonly hrefBase: string
  /** Keys of cards whose move Forgejo has not confirmed yet. */
  readonly saving: ReadonlySet<string>
  /** The details panel covers the right of the board, so the board leaves room for it. */
  readonly panelOpen: boolean
  readonly onMove: (move: CardMove) => void
  readonly onArrange: (key: string, overKey: string) => void
  readonly columnsLocked: boolean
  readonly onDragChange: (dragging: boolean) => void
}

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

const Column = ({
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
const OverlayColumn = ({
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
const PlanDivider = ({ id }: { id: string }) => {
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

const EmptyColumn = ({ filtered, column }: { filtered: boolean; column: BoardColumn }) => (
  <li className="px-3 py-5 text-center text-xs text-zinc-600 dark:text-zinc-400">
    {filtered
      ? "No cards match the filters"
      : column._tag === "Done"
        ? "Nothing closed recently"
        : "No cards"}
  </li>
)

export const BoardColumns = ({
  board,
  visible,
  filtered,
  viewer,
  selectedKey,
  collapsed,
  onToggleCollapsed,
  composing,
  composer,
  onCompose,
  canCreate,
  actions,
  hrefBase,
  saving,
  panelOpen,
  onMove,
  onArrange,
  columnsLocked,
  onDragChange,
}: BoardColumnsProps) => {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, {
      // The sensor keeps the getter of the render its drag started in, so each kind's getter
      // reads only its arguments.
      coordinateGetter: (event, args) => behaviourOf(args.active).keyboard(event, args),
      // Enter on a card opens its details, so only Space picks a card up.
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] },
    }),
  )
  const gripInstructions = useId()
  // dnd-kit compares the ids by reference and drops a column's transitions when they change.
  const columnIds = useMemo(
    () => board.columns.map((column) => sortableColumnId(column.key)),
    [board.columns],
  )
  const [activeId, setActiveId] = useState<string | null>(null)
  const [overColumn, setOverColumn] = useState<string | null>(null)
  // The dragged card shows in the column it is over, so that column opens a gap where it lands.
  const [preview, setPreview] = useState<DragPreview | null>(null)
  const showRepo = board.board.repos.length > 1

  const cardsByKey = new Map(board.cards.map((card) => [card.key, card] as const))
  const shownKeys = (column: string) =>
    columnCards(board.cards, column)
      .filter(visible)
      .map((card) => card.key)
  const columnTitle = (key: string | null | undefined) =>
    board.columns.find((column) => column.key === key)?.title ?? "no column"
  const shownDuringDrag = (column: string) => previewKeys(shownKeys(column), column, preview)
  const targetColumn = (overId: string | number | undefined) => {
    if (overId === undefined) return undefined
    const id = String(overId)
    if (id.startsWith(COLUMN_LIST_PREFIX)) return id.slice(COLUMN_LIST_PREFIX.length)
    if (preview !== null && id === preview.key) return preview.column
    return cardsByKey.get(id)?.column
  }
  const describe = (id: string | number) => {
    const card = cardsByKey.get(String(id))
    return card === undefined ? "the card" : `${card.repo}#${card.number} ${card.title}`
  }
  const reference = (key: string) => {
    const card = cardsByKey.get(key)
    return card === undefined ? "another card" : `${card.repo}#${card.number}`
  }

  const overKeyOf = (id: UniqueIdentifier) => {
    const overId = String(id)
    return overId.startsWith(COLUMN_LIST_PREFIX) ? null : overId
  }
  /** The column the dragged card `card` is in: the one it is dragged over, or its own. */
  const draggedColumn = (card: BoardCard) => preview?.column ?? card.column
  // A keyboard move asks where the dragged card lands over every place of its column at each key
  // press, so the board is read once for as long as the card, its column, and the board stay.
  const landings = useRef<{
    readonly inputs: ReadonlyArray<unknown>
    readonly at: (overKey: string | null) => Landing
  } | null>(null)
  /**
   * Where the dragged card lands over `overKey` in the column it is in, null for the column's
   * list: in the place of the card it is over, or for the list, the place it shows in.
   */
  const landingIn = (key: string, toColumn: string, overKey: string | null) => {
    const inputs = [board.cards, visible, preview, key, toColumn]
    let held = landings.current
    if (held === null || inputs.some((input, index) => input !== held?.inputs[index])) {
      const keys = shownDuringDrag(toColumn)
      held = { inputs, at: dragLandings(board.cards, visible, key, toColumn, keys) }
      landings.current = held
    }
    return held.at(overKey)
  }

  /**
   * Where the dragged card lands when dropped over `over`: in the place of the card it is over
   * in a column that shows it, or entering another column, above or below the card it is over by
   * where the dragged card's middle is.
   */
  const landingOver = (
    active: DragOverEvent["active"],
    over: DragOverEvent["over"],
  ): Landing | undefined => {
    const key = String(active.id)
    const card = cardsByKey.get(key)
    const toColumn = targetColumn(over?.id)
    if (card === undefined || over === null || toColumn === undefined) return undefined
    const overKey = overKeyOf(over.id)
    if (toColumn === draggedColumn(card)) return landingIn(key, toColumn, overKey)
    const others = shownKeys(toColumn).filter((other) => other !== key)
    const overIndex = overKey === null ? -1 : others.indexOf(overKey)
    const dragged = active.rect.current.translated
    const below = dragged !== null && dragged.top > over.rect.top + over.rect.height / 2
    const index = overIndex === -1 ? others.length : overIndex + (below ? 1 : 0)
    return cardLanding(board.cards, visible, {
      key,
      toColumn,
      afterKey: others[index - 1] ?? null,
      beforeKey: others[index] ?? null,
    })
  }

  /** "to the top of Todo", or "in Todo, after api#12". */
  const landingPlace = ({ move, above }: Landing & { move: DropMove }) =>
    above === null
      ? `to the top of ${columnTitle(move.toColumn)}`
      : `in ${columnTitle(move.toColumn)}, after ${reference(above)}`

  const cardAnnouncements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${describe(active.id)}.`,
    onDragOver: ({ active, over }) => {
      const landing = landingOver(active, over)
      if (landing === undefined) return `${describe(active.id)} is not over a column.`
      return landing.move === null
        ? `${describe(active.id)} stays where it is.`
        : `${describe(active.id)} will go ${landingPlace({ ...landing, move: landing.move })}.`
    },
    onDragEnd: ({ active, over }) => {
      const landing = landingOver(active, over)
      if (landing === undefined) {
        return `${describe(active.id)} was dropped outside the board and did not move.`
      }
      return landing.move === null
        ? `${describe(active.id)} was dropped where it was and did not move.`
        : `${describe(active.id)} was dropped ${landingPlace({ ...landing, move: landing.move })}.`
    },
    onDragCancel: ({ active }) => `Moving ${describe(active.id)} was cancelled.`,
  }

  // A collapsed column is a narrow strip that corner distances never favour, so the pointer
  // decides when it is over one; everything else goes by the closest corners.
  /**
   * Column first, then place: the column is the one under the pointer (the card's middle for a
   * keyboard drag), and only that column's cards and list compete for the drop. Corner distances
   * across the whole board would let a card in the next column beat a tall, empty list.
   */
  const cardCollision: CollisionDetection = (args) => {
    const point = args.pointerCoordinates ?? {
      x: args.collisionRect.left + args.collisionRect.width / 2,
      y: args.collisionRect.top + args.collisionRect.height / 2,
    }
    const columnUnder = args.droppableContainers.find((container) => {
      if (!String(container.id).startsWith(COLUMN_LIST_PREFIX)) return false
      const rect = args.droppableRects.get(container.id)
      // A list is inset from its column by the column's padding and the gap between columns.
      return rect !== undefined && point.x >= rect.left - 14 && point.x <= rect.right + 14
    })
    if (columnUnder === undefined) {
      return closestCorners({
        ...args,
        droppableContainers: args.droppableContainers.filter(({ id }) => !isDivider(id)),
      })
    }
    const column = String(columnUnder.id).slice(COLUMN_LIST_PREFIX.length)
    if (collapsed.has(column)) return [{ id: columnUnder.id }]
    const inColumn = args.droppableContainers.filter(
      (container) => container.id === columnUnder.id || targetColumn(container.id) === column,
    )
    const found = closestCorners({ ...args, droppableContainers: inColumn })
    return found.length > 0 ? found : [{ id: columnUnder.id }]
  }

  const keyboardLanding = useRef<LandingOverItem>(() => undefined)
  keyboardLanding.current = (key, id) => {
    const card = cardsByKey.get(key)
    const toColumn = targetColumn(id)
    return card === undefined || toColumn !== draggedColumn(card)
      ? undefined
      : landingIn(key, toColumn, overKeyOf(id))
  }
  // What screen readers hear when a keyboard move finds no other place that way.
  const [atEdge, setAtEdge] = useState<Announcement | null>(null)
  const cannotGo = useRef<(key: string, lower: boolean) => void>(() => {})
  cannotGo.current = (key, lower) =>
    setAtEdge((current) => ({
      id: (current?.id ?? 0) + 1,
      text: `${describe(key)} cannot go ${lower ? "lower" : "higher"}.`,
    }))
  const cardKeyboard = cardKeyboardCoordinates(keyboardLanding, cannotGo)

  const finish = () => {
    setActiveId(null)
    setOverColumn(null)
    setPreview(null)
    setAtEdge(null)
    onDragChange(false)
  }

  const cardDraggedOver = ({ active, over }: DragOverEvent) => {
    const key = String(active.id)
    const card = cardsByKey.get(key)
    const toColumn = targetColumn(over?.id)
    // Once the card has moved, "cannot go lower" no longer holds.
    setAtEdge(null)
    setOverColumn(toColumn ?? null)
    if (card === undefined || toColumn === undefined) return
    if (toColumn === (preview?.column ?? card.column)) return
    if (toColumn === card.column) {
      setPreview(null)
      return
    }
    const landing = landingOver(active, over)
    if (landing !== undefined) setPreview({ key, column: toColumn, index: landing.index })
  }

  const cardDropped = ({ active, over }: DragEndEvent) => {
    const key = String(active.id)
    const landing = landingOver(active, over)
    finish()
    if (landing?.move == null) return
    const toColumn = landing.move.toColumn
    onMove(landing.move)
    requestAnimationFrame(() => {
      if (collapsed.has(toColumn)) {
        // The card is hidden in the collapsed column, so the keyboard lands on its rail.
        const title = columnTitle(toColumn)
        document
          .querySelector<HTMLElement>(`button[aria-label="Expand ${CSS.escape(title)}"]`)
          ?.focus()
      } else {
        // A card dropped into a long column stays in sight.
        document
          .querySelector(`[data-card-key="${CSS.escape(key)}"]`)
          ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" })
      }
    })
  }

  const isPlanned = (key: string) => cardsByKey.get(key)?.plan != null
  const draggedCard = activeId === null ? undefined : cardsByKey.get(activeId)
  const dragged =
    draggedCard === undefined ? null : { key: draggedCard.key, from: draggedCard.column }
  /**
   * The column's sorting, which opens the gap where the dragged card lands rather than where the
   * pointer is, so what the drag shows is what the drop does.
   */
  const landingStrategy = (column: string, items: ReadonlyArray<string>): SortingStrategy => {
    let last: { readonly over: number; readonly slot: number } | null = null
    const slot = (activeIndex: number, overIndex: number) => {
      const key = items[activeIndex]
      if (key === undefined || draggedCard === undefined) return overIndex
      // The column's items are the cards it shows during the drag and its divider, which no card
      // takes the place of.
      return landingSlot(items, key, landingIn(key, column, items[overIndex] ?? null))
    }
    return (args) => {
      if (last?.over !== args.overIndex) {
        last = { over: args.overIndex, slot: slot(args.activeIndex, args.overIndex) }
      }
      return verticalListSortingStrategy({ ...args, overIndex: last.slot })
    }
  }

  const isCollapsed = (key: string) => collapsed.has(key) && composing !== key
  const counts = (key: string) => {
    const all = columnCards(board.cards, key)
    return { shown: all.filter(visible).length, total: all.length }
  }
  const sortableTitle = (id: UniqueIdentifier) => columnTitle(sortableColumnKey(id))
  const landing = (id: UniqueIdentifier, overId: UniqueIdentifier) => {
    const keys = board.columns.map((column) => column.key)
    const key = sortableColumnKey(id)
    const order = arrayMove(keys, keys.indexOf(key), keys.indexOf(sortableColumnKey(overId)))
    const at = order.indexOf(key)
    const before = order[at - 1]
    const after = order[at + 1]
    if (before !== undefined) return `after ${columnTitle(before)}`
    return after === undefined ? "where it was" : `before ${columnTitle(after)}`
  }

  const behaviours: Record<DragKind, DragBehaviour> = {
    card: {
      collision: cardCollision,
      keyboard: cardKeyboard,
      announcements: cardAnnouncements,
      over: cardDraggedOver,
      drop: cardDropped,
      overlay: (id) => {
        const card = cardsByKey.get(id)
        return card === undefined ? null : <OverlayCard card={card} showRepo={showRepo} />
      },
    },
    column: {
      collision: columnCollision,
      keyboard: columnKeyboardCoordinates,
      announcements: {
        onDragStart: ({ active }) => `Picked up the ${sortableTitle(active.id)} column.`,
        onDragOver: ({ active, over }) =>
          over === null
            ? `${sortableTitle(active.id)} is not over a column.`
            : `${sortableTitle(active.id)} will go ${landing(active.id, over.id)}.`,
        onDragEnd: ({ active, over }) =>
          over === null || over.id === active.id
            ? `${sortableTitle(active.id)} did not move.`
            : `${sortableTitle(active.id)} was dropped ${landing(active.id, over.id)}.`,
        onDragCancel: ({ active }) => `Moving ${sortableTitle(active.id)} was cancelled.`,
      },
      over: () => {},
      drop: ({ active, over }) => {
        finish()
        if (over === null || over.id === active.id) return
        onArrange(sortableColumnKey(active.id), sortableColumnKey(over.id))
      },
      overlay: (id) => {
        const column = board.columns.find((candidate) => candidate.key === sortableColumnKey(id))
        return column === undefined ? null : (
          <OverlayColumn
            column={column}
            collapsed={isCollapsed(column.key)}
            {...counts(column.key)}
          />
        )
      },
    },
  }
  const behaviourOf = (id: UniqueIdentifier) => behaviours[dragKind(id)]
  const announcements: Announcements = {
    onDragStart: (args) => behaviourOf(args.active.id).announcements.onDragStart(args),
    onDragOver: (args) => behaviourOf(args.active.id).announcements.onDragOver(args),
    onDragEnd: (args) => behaviourOf(args.active.id).announcements.onDragEnd(args),
    onDragCancel: (args) => behaviourOf(args.active.id).announcements.onDragCancel(args),
  }
  const activeKind = activeId === null ? null : dragKind(activeId)

  const scroller = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(0)
  // On a phone one column fills the screen; the tabs above say which one and jump to others.
  const trackColumn = () => {
    const element = scroller.current
    if (element === null) return
    const columns = [...element.children] as Array<HTMLElement>
    // The last column can never scroll to the left edge, so the end of the scroller selects it.
    if (element.scrollLeft + element.clientWidth >= element.scrollWidth - 2) {
      setInView(columns.length - 1)
      return
    }
    const left = element.scrollLeft + element.clientWidth / 3
    const index = columns.findLastIndex((column) => column.offsetLeft <= left)
    setInView(Math.max(0, index))
  }
  const tabs = useRef<HTMLDivElement>(null)
  const fittedWidth = useFittedWidth(scroller, panelOpen)
  // Beside the panel the gutters clip to whole columns, so arrows there say that more columns
  // lie to that side, and scroll to them.
  const [more, setMore] = useState({ before: false, after: false })
  const measureMore = () => {
    const element = scroller.current
    if (element === null) return
    const before = element.scrollLeft > 1
    const after = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    setMore((current) =>
      current.before === before && current.after === after ? current : { before, after },
    )
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: measures again whenever the columns change size
  useLayoutEffect(measureMore, [fittedWidth, collapsed, board.columns.length])
  const scrollColumns = (direction: -1 | 1) => {
    const element = scroller.current
    if (element === null) return
    const gap = parseFloat(getComputedStyle(element).columnGap) || 0
    element.scrollBy({ left: direction * ((fittedWidth ?? FITTED_MIN) + gap), behavior: "smooth" })
  }
  // The open card stays in view beside the details panel, also while J and K browse and once
  // the columns have been fitted beside the panel.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again once the columns are fitted
  useEffect(() => {
    if (selectedKey === null) return
    document
      .querySelector(`[data-card-key="${CSS.escape(selectedKey)}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" })
  }, [selectedKey, fittedWidth])
  // The tab of the column in view stays in view too.
  useEffect(() => {
    const tab = tabs.current?.querySelectorAll("button")[inView]
    tab?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [inView])
  // The tabs can run past the screen on either side; a fade at that edge says there are more.
  const [tabsMore, setTabsMore] = useState({ before: false, after: false })
  const measureTabs = () => {
    const element = tabs.current
    if (element === null) return
    const before = element.scrollLeft > 1
    const after = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    setTabsMore((current) =>
      current.before === before && current.after === after ? current : { before, after },
    )
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: observes the tabs again when they change
  useLayoutEffect(() => {
    const element = tabs.current
    if (element === null) return
    measureTabs()
    const resized = new ResizeObserver(measureTabs)
    resized.observe(element)
    for (const child of element.children) resized.observe(child)
    return () => resized.disconnect()
  }, [board.columns.length])
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={(args) => behaviourOf(args.active.id).collision(args)}
      accessibility={{ announcements, screenReaderInstructions }}
      // Near an edge the board scrolls gently, so a held card does not race past columns.
      autoScroll={{ acceleration: 2, interval: 16, threshold: { x: 0.1, y: 0.15 } }}
      onDragStart={({ active }) => {
        setActiveId(String(active.id))
        onDragChange(true)
      }}
      onDragOver={(event) => behaviourOf(event.active.id).over(event)}
      onDragEnd={(event) => behaviourOf(event.active.id).drop(event)}
      onDragCancel={finish}
    >
      <div className="flex h-full min-h-0 flex-col">
        {board.viewerCanArrange && (
          <p id={gripInstructions} hidden>
            {GRIP_INSTRUCTIONS}
          </p>
        )}
        <p className="sr-only" aria-live="polite">
          {atEdge !== null && <span key={atEdge.id}>{atEdge.text}</span>}
        </p>
        <div
          ref={tabs}
          onScroll={measureTabs}
          className={`scroll-thin mx-4 mb-2 shrink-0 overflow-x-auto [scrollbar-width:none] sm:hidden ${TAB_FADES[`${tabsMore.before}-${tabsMore.after}`]}`}
        >
          <Segmented
            label="Jump to a column"
            value={board.columns[inView]?.key ?? ""}
            onChange={(key) => {
              const index = board.columns.findIndex((column) => column.key === key)
              ;(scroller.current?.children[index] as HTMLElement | undefined)?.scrollIntoView({
                behavior: "smooth",
                inline: "start",
                block: "nearest",
              })
            }}
            options={board.columns.map((column, index) => ({
              value: column.key,
              label: (
                <>
                  {column.title}
                  <span
                    className={`text-2xs ${
                      index === inView
                        ? "text-zinc-600 dark:text-zinc-300"
                        : "text-zinc-600 dark:text-zinc-400"
                    }`}
                  >
                    {columnCards(board.cards, column.key).filter(visible).length}
                  </span>
                </>
              ),
            }))}
            size="sm"
            // Tight segments fit five columns on a 390px phone; the fades cover boards with more.
            className="min-w-full [&>button]:h-8 [&>button]:grow [&>button]:gap-1 [&>button]:px-1.5 pointer-coarse:[&>button]:h-11 pointer-coarse:[&>button]:px-1.5"
          />
        </div>
        <div className={`relative flex min-h-0 flex-1 ${panelOpen ? "lg:mr-[32rem]" : ""}`}>
          <div
            ref={scroller}
            onScroll={() => {
              trackColumn()
              measureMore()
            }}
            // No transition: reduced motion gives every element a 1ms one, and the open card's
            // scroll into view must measure the board already narrowed beside the panel.
            className={`scroll-thin flex min-h-0 min-w-0 flex-1 snap-x snap-mandatory scroll-px-4 gap-2.5 overflow-x-auto px-4 pb-4 transition-none sm:snap-none sm:px-6 ${
              // The gutters clip at the padding, where the fitted columns start and end.
              panelOpen
                ? "lg:snap-x lg:snap-mandatory lg:scroll-px-6 lg:[clip-path:inset(0_1.5rem)]"
                : ""
            }`}
          >
            <SortableContext items={columnIds} strategy={horizontalListSortingStrategy}>
              {board.columns.map((column, index) => {
                const all = columnCards(board.cards, column.key)
                const keys = shownDuringDrag(column.key)
                const cards = keys.flatMap((key) => cardsByKey.get(key) ?? [])
                const items = columnItems(column.key, keys, isPlanned, dragged)
                const isComposing = composing === column.key
                return (
                  <Column
                    key={column.key}
                    index={index}
                    column={column}
                    items={items}
                    strategy={landingStrategy(column.key, items)}
                    shown={cards.length}
                    total={all.length + (cards.length - all.filter(visible).length)}
                    highlighted={activeId !== null && overColumn === column.key}
                    collapsed={isCollapsed(column.key)}
                    onToggleCollapsed={() => onToggleCollapsed(column.key)}
                    width={fittedWidth}
                    grip={
                      board.viewerCanArrange
                        ? { describedBy: gripInstructions, locked: columnsLocked }
                        : null
                    }
                    dropTarget={activeKind !== "card"}
                    header={
                      canCreate &&
                      column._tag !== "Done" && (
                        <button
                          type="button"
                          onClick={() => onCompose(column.key)}
                          aria-label={`New issue in ${column.title}`}
                          title={`New issue in ${column.title}`}
                          className={buttonClass.iconSmall}
                        >
                          <PlusIcon className="size-3.5" />
                        </button>
                      )
                    }
                  >
                    {isComposing && <li>{composer}</li>}
                    {cards.length === 0 && !isComposing && (
                      <EmptyColumn filtered={filtered && all.length > 0} column={column} />
                    )}
                    {items.map((item) => {
                      const card = cardsByKey.get(item)
                      return card === undefined ? (
                        <PlanDivider key={item} id={item} />
                      ) : isNewIssue(card.key) ? (
                        <NewIssueCard key={card.key} card={card} showRepo={showRepo} />
                      ) : (
                        <SortableCard
                          key={card.key}
                          tabbable={card.key === cards.find((each) => !isNewIssue(each.key))?.key}
                          card={card}
                          columns={board.columns}
                          viewerCanArrange={board.viewerCanArrange}
                          viewer={viewer}
                          showRepo={showRepo}
                          selected={selectedKey === card.key}
                          actions={actions}
                          hrefBase={hrefBase}
                          saving={saving.has(card.key)}
                        />
                      )
                    })}
                  </Column>
                )
              })}
            </SortableContext>
          </div>
          {panelOpen &&
            (
              [
                ["before", -1, "left-0", "Show earlier columns", ChevronLeftIcon],
                ["after", 1, "right-0", "Show later columns", ChevronRightIcon],
              ] as const
            ).map(
              ([side, direction, position, label, Icon]) =>
                more[side] && (
                  <button
                    key={side}
                    type="button"
                    // Keyboard users reach the columns with Tab, and the board follows focus.
                    tabIndex={-1}
                    onClick={() => scrollColumns(direction)}
                    aria-label={label}
                    title={label}
                    className={`absolute top-0 ${position} hidden h-10 w-6 place-items-center rounded-md text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 lg:grid dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100`}
                  >
                    <Icon className="size-4" />
                  </button>
                ),
            )}
        </div>
      </div>
      <DragOverlay dropAnimation={{ duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }}>
        {activeId === null ? null : behaviourOf(activeId).overlay(activeId)}
      </DragOverlay>
    </DndContext>
  )
}
