import {
  type Active,
  type Announcements,
  type CollisionDetection,
  closestCorners,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  type Modifier,
  MouseSensor,
  type Over,
  TouchSensor,
  type UniqueIdentifier,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { type FocusEvent, type ReactNode, useRef, useState } from "react"
import type { BoardColumn, Plan, PlanItem } from "../../shared/api.ts"
import { isNewIssue } from "../board/board-view.ts"
import { previewSection } from "../issue/use-issue-preview.tsx"
import { Glyph } from "../palette/icons.tsx"
import { CheckIcon, InboxIcon } from "../ui/icons.tsx"
import { cardClass } from "../ui/primitives.tsx"
import { useFocusFollows } from "../ui/use-focus-follows.ts"
import {
  NewIssueRow,
  OverlayRow,
  PLAN_ROWS,
  type RowActions,
  rowOf,
  SortableRow,
} from "./PlanRow.tsx"
import {
  dropIndex,
  dropNeighbours,
  dropPlace,
  enteringIndex,
  enteringRow,
  type Placement,
  type PlanListId,
  type PlanLists,
  tabStop,
} from "./plan-view.ts"

/** A list's own drop target, for a drop below its rows or into an empty list. */
const listDropId = (list: PlanListId) => `list:${list}`
const BACKLOG = listDropId("backlog")

/** The ids `previewSection` gives the lists, which focus returns to after a preview. */
export const SECTION_IDS: Record<"backlog" | "fresh", string> = { backlog: "backlog", fresh: "new" }

/** How far around the backlog a pointer still counts as over it, in pixels. */
const NEAR_BACKLOG = 16

const screenReaderInstructions = {
  draggable:
    "Press Enter to open the issue's preview, or Space to pick it up. While it is picked up, the arrow keys move it into or within the backlog, Space drops it, and Escape cancels. Arrow keys move between issues, and the period key opens the issue's menu.",
}

/** While a New issue is dragged over the backlog: its place among the backlog's rows. */
type Arriving = { readonly key: string; readonly index: number }

type PlanSectionsProps = {
  readonly plan: Plan
  readonly lists: PlanLists
  /** Issues whose placement the server has not confirmed yet. */
  readonly saving: ReadonlySet<string>
  /** The issue a menu just moved, which shows where it went. */
  readonly landed: string | null
  /** The issue whose preview is open. */
  readonly selectedKey: string | null
  readonly actions: RowActions
  readonly onPlace: (placement: Placement) => void
  readonly onDragChange: (dragging: boolean) => void
}

const Section = ({
  list,
  title,
  description,
  icon,
  count,
  highlighted,
  className = "",
  children,
}: {
  list: "backlog" | "fresh"
  title: string
  description: string
  icon: ReactNode
  count: number
  highlighted: boolean
  className?: string
  children: ReactNode
}) => {
  const headingId = `plan-${SECTION_IDS[list]}-heading`
  // Nothing returns an issue to New, so only the backlog takes a drop.
  const drop = useDroppable({ id: listDropId(list), disabled: list !== "backlog" })
  return (
    <section
      {...previewSection(SECTION_IDS[list])}
      ref={drop.setNodeRef}
      id={SECTION_IDS[list]}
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
              : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
          }`}
        >
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <h2
            id={headingId}
            tabIndex={-1}
            className="text-sm font-semibold text-zinc-900 focus:outline-none dark:text-zinc-100"
          >
            {title}
          </h2>
          <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{description}</p>
        </div>
        <span className="min-w-6 rounded-full bg-zinc-100 px-2 text-center text-xs leading-5 font-medium text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
          {count}
          <span className="sr-only">{count === 1 ? " issue" : " issues"}</span>
        </span>
      </header>
      {children}
    </section>
  )
}

/** The backlog's empty state, which is also where the first issue drops. */
const EmptyBacklog = ({
  arrangeable,
  org,
  over,
}: {
  arrangeable: boolean
  org: string
  over: boolean
}) => (
  <li
    className={`m-3 flex flex-col items-center rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors ${
      over
        ? "border-indigo-300 bg-indigo-50/60 dark:border-indigo-400/50 dark:bg-indigo-500/[0.08]"
        : "border-zinc-200 dark:border-zinc-800"
    }`}
  >
    <span
      aria-hidden="true"
      className="grid size-10 place-items-center rounded-xl bg-indigo-50 text-indigo-500 ring-1 ring-indigo-100 dark:bg-indigo-500/10 dark:text-indigo-300 dark:ring-indigo-500/20"
    >
      <Glyph name="plan" className="size-5" />
    </span>
    <p className="mt-3 text-sm font-medium text-zinc-900 dark:text-zinc-100">
      {arrangeable
        ? over
          ? "Drop to rank it first"
          : "Rank your first issue"
        : "Nothing ranked yet"}
    </p>
    <p className="mt-1 max-w-xs text-sm text-pretty text-zinc-500 dark:text-zinc-400">
      {arrangeable
        ? "Drag an issue here from New, or choose Add to backlog in its menu."
        : `Members of ${org} rank the backlog here.`}
    </p>
  </li>
)

const NothingNew = () => (
  <li className="flex flex-col items-center px-6 py-10 text-center">
    <span
      aria-hidden="true"
      className="grid size-10 place-items-center rounded-full bg-emerald-50 text-emerald-600 ring-1 ring-emerald-100 dark:bg-emerald-500/10 dark:text-emerald-400 dark:ring-emerald-500/20"
    >
      <CheckIcon className="size-5" />
    </span>
    <p className="mt-3 text-sm font-medium text-zinc-900 dark:text-zinc-100">
      Nothing new to triage
    </p>
    <p className="mt-1 max-w-xs text-sm text-pretty text-zinc-500 dark:text-zinc-400">
      Every open issue has a place in the plan.
    </p>
  </li>
)

/** `keys` with `arriving.key` shown at its index. */
const withArriving = (keys: ReadonlyArray<string>, arriving: Arriving | null): Array<string> => {
  if (arriving === null) return [...keys]
  const others = keys.filter((key) => key !== arriving.key)
  return [...others.slice(0, arriving.index), arriving.key, ...others.slice(arriving.index)]
}

/**
 * The backlog and New side by side on a wide screen, the backlog above New on a narrower one. A
 * member drags rows within the backlog and from New into it; nothing drops into New, as nothing
 * returns an issue there.
 */
export const PlanSections = ({
  plan,
  lists,
  saving,
  landed,
  selectedKey,
  actions,
  onPlace,
  onDragChange,
}: PlanSectionsProps) => {
  useFocusFollows(lists, PLAN_ROWS)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [overBacklog, setOverBacklog] = useState(false)
  // A New issue dragged over the backlog shows there, so the backlog opens a gap where it lands.
  const [arriving, setArriving] = useState<Arriving | null>(null)
  // Tab comes back to the row of each list that had focus last.
  const [lastFocused, setLastFocused] = useState<Record<PlanListId, string | null>>({
    backlog: null,
    fresh: null,
  })
  const byKeyboard = useRef(false)
  const backlogList = useRef<HTMLUListElement>(null)
  // The keyboard sensor keeps the coordinate getter it started with, so it reads these here.
  const entering = useRef({ backlogKeys: [] as ReadonlyArray<string>, arrived: false })
  entering.current = {
    backlogKeys: lists.backlog.map((item) => item.key),
    arrived: arriving !== null,
  }

  /**
   * A New issue's first keyboard move into the backlog puts its row beside where it was, so it
   * lands, and is announced, in the place that it shows; later moves go from row to row. Into an
   * empty backlog, the row goes onto the empty state.
   */
  const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
    const next = sortableKeyboardCoordinates(event, args)
    const { active, droppableRects } = args.context
    const start = active?.rect.current.initial
    const { backlogKeys, arrived } = entering.current
    if (next === undefined || active == null || start == null || arrived) return next
    if (backlogKeys.includes(String(active.id))) return next
    const rows = backlogKeys.flatMap((key) => droppableRects.get(key) ?? [])
    const index = enteringRow(rows, start)
    const row = rows[index] ?? rows.at(-1)
    if (row === undefined) {
      const zone = backlogList.current?.getBoundingClientRect()
      return zone === undefined ? next : { x: zone.left, y: zone.top }
    }
    return { x: row.left, y: index < rows.length ? row.top : row.bottom }
  }
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: keyboardCoordinates,
      // Enter on a row opens its preview, so only Space picks a row up.
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] },
    }),
  )

  const arrangeable = plan.viewerCanArrange
  const showRepo = plan.board.repos.length > 1
  const columns = new Map<string, BoardColumn>(plan.columns.map((column) => [column.key, column]))
  const itemsByKey = new Map<string, PlanItem>(plan.items.map((item) => [item.key, item]))
  const backlogKeys = lists.backlog.map((item) => item.key)
  const backlogShown = withArriving(backlogKeys, arriving)
  const freshShown = lists.fresh.filter((item) => item.key !== arriving?.key)
  const inBacklog = (id: UniqueIdentifier) => id === BACKLOG || backlogShown.includes(String(id))
  const stops: Record<PlanListId, string | undefined> = {
    backlog: tabStop(
      backlogShown.filter((key) => !isNewIssue(key)),
      lastFocused.backlog,
    ),
    fresh: tabStop(
      freshShown.map((item) => item.key),
      lastFocused.fresh,
    ),
  }
  const focused = (list: PlanListId) => (event: FocusEvent<HTMLUListElement>) => {
    const key = event.target.closest("[data-plan-key]")?.getAttribute("data-plan-key") ?? null
    if (key !== null && key !== lastFocused[list]) {
      setLastFocused((last) => ({ ...last, [list]: key }))
    }
  }

  const describe = (id: UniqueIdentifier) => {
    const item = itemsByKey.get(String(id))
    return item === undefined ? "the issue" : `${item.repo}#${item.number} ${item.title}`
  }
  /**
   * Where a drop on `over` puts the dragged issue in the backlog as shown. A New issue the
   * backlog does not show yet goes beside the row it is over, on the side its own row is on.
   */
  const landingIndex = (active: Active, over: Over) => {
    const key = String(active.id)
    const overIndex = backlogKeys.indexOf(String(over.id))
    const dragged = byKeyboard.current
      ? active.rect.current.initial
      : active.rect.current.translated
    if (backlogShown.includes(key) || overIndex === -1 || dragged === null) {
      return dropIndex(backlogShown, key, over.id === BACKLOG ? null : String(over.id))
    }
    return enteringIndex(dragged, over.rect, overIndex)
  }
  /** Where a drop on `over` puts the dragged issue, in words: "3 of 12". */
  const position = (active: Active, over: Over) => {
    const count = backlogShown.length + (backlogShown.includes(String(active.id)) ? 0 : 1)
    return `${landingIndex(active, over) + 1} of ${count}`
  }
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${describe(active.id)}.`,
    onDragOver: ({ active, over }) =>
      over === null || !inBacklog(over.id)
        ? `${describe(active.id)} is not over the backlog.`
        : `${describe(active.id)} is at ${position(active, over)} in the backlog.`,
    onDragEnd: ({ active, over }) =>
      over === null || !inBacklog(over.id)
        ? `${describe(active.id)} was dropped outside the backlog and did not move.`
        : `${describe(active.id)} was dropped at ${position(active, over)} in the backlog.`,
    onDragCancel: ({ active }) => `Moving ${describe(active.id)} was cancelled.`,
  }

  /**
   * Only the backlog takes a drop, and only while the pointer is over it (for a keyboard drag, the
   * middle of the dragged row's top edge, which sits at the backlog's bottom after its last row);
   * there, the closest corners pick the place among its rows.
   */
  const collision: CollisionDetection = (args) => {
    const point = args.pointerCoordinates ?? {
      x: args.collisionRect.left + args.collisionRect.width / 2,
      y: args.collisionRect.top,
    }
    const area = args.droppableRects.get(BACKLOG)
    if (
      area === undefined ||
      point.x < area.left - NEAR_BACKLOG ||
      point.x > area.right + NEAR_BACKLOG ||
      point.y < area.top - NEAR_BACKLOG ||
      point.y > area.bottom + NEAR_BACKLOG
    ) {
      return []
    }
    const found = closestCorners({
      ...args,
      droppableContainers: args.droppableContainers.filter((container) => inBacklog(container.id)),
    })
    return found.length > 0 ? found : [{ id: BACKLOG }]
  }

  /**
   * Over the backlog, the dragged row takes the backlog's column and width, as the row it will
   * be there; elsewhere it follows the pointer at its own width.
   */
  const intoBacklog: Modifier = ({ transform, active }) => {
    const start = active?.rect.current.initial
    const list = backlogList.current
    if (!overBacklog || start == null || list === null) return transform
    return { ...transform, x: list.getBoundingClientRect().left - start.left }
  }

  const finish = () => {
    setActiveKey(null)
    setOverBacklog(false)
    setArriving(null)
    onDragChange(false)
  }

  const draggedOver = ({ active, over }: DragOverEvent) => {
    const key = String(active.id)
    const overList = over !== null && inBacklog(over.id)
    setOverBacklog(overList)
    // A backlog row sorts within its own list.
    if (backlogKeys.includes(key)) return
    // An empty backlog keeps its empty state as the drop zone: a row in its place would shrink
    // the backlog out from under the pointer.
    if (!overList || over === null || backlogKeys.length === 0) {
      if (arriving !== null) setArriving(null)
      return
    }
    if (arriving !== null) return
    setArriving({ key, index: landingIndex(active, over) })
  }

  const dropped = ({ active, over }: DragEndEvent) => {
    const key = String(active.id)
    const index = over === null ? -1 : landingIndex(active, over)
    finish()
    if (over === null || !inBacklog(over.id)) return
    const neighbours = dropNeighbours(lists.backlog, key, index)
    const from = backlogKeys.indexOf(key)
    if (from !== -1) {
      const unchanged = dropNeighbours(lists.backlog, key, from)
      if (
        unchanged.afterKey === neighbours.afterKey &&
        unchanged.beforeKey === neighbours.beforeKey
      ) {
        return
      }
    }
    onPlace({ key, toSprint: null, target: dropPlace(neighbours) })
    // A row dropped into a long backlog stays in sight.
    requestAnimationFrame(() =>
      rowOf(key)?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    )
  }

  const row = (item: PlanItem, list: PlanListId, index: number, count: number) =>
    isNewIssue(item.key) ? (
      <NewIssueRow
        key={item.key}
        item={item}
        column={columns.get(item.column)}
        showRepo={showRepo}
      />
    ) : (
      <SortableRow
        key={item.key}
        org={plan.org}
        item={item}
        list={list}
        column={columns.get(item.column)}
        showRepo={showRepo}
        arrangeable={arrangeable}
        first={index === 0}
        last={index === count - 1}
        selected={selectedKey === item.key}
        saving={saving.has(item.key)}
        landed={landed === item.key}
        tabbable={stops[list] === item.key}
        actions={actions}
      />
    )
  const backlogRows = backlogShown.flatMap((key) => itemsByKey.get(key) ?? [])
  const activeItem = activeKey === null ? undefined : itemsByKey.get(activeKey)

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      accessibility={{ announcements, screenReaderInstructions }}
      autoScroll={{ acceleration: 2, interval: 16, threshold: { x: 0.1, y: 0.15 } }}
      onDragStart={({ active, activatorEvent }) => {
        byKeyboard.current = activatorEvent instanceof KeyboardEvent
        setActiveKey(String(active.id))
        onDragChange(true)
      }}
      onDragOver={draggedOver}
      onDragEnd={dropped}
      onDragCancel={finish}
    >
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)] lg:gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
        <Section
          list="backlog"
          title="Backlog"
          description="Ranked work, most important first"
          icon={<Glyph name="plan" className="size-4" />}
          count={lists.backlog.length}
          highlighted={activeKey !== null && overBacklog}
        >
          <SortableContext items={backlogShown} strategy={verticalListSortingStrategy}>
            <ul
              ref={backlogList}
              data-plan-list="backlog"
              onFocus={focused("backlog")}
              aria-labelledby="plan-backlog-heading"
              className="divide-y divide-zinc-100 dark:divide-zinc-800/80"
            >
              {backlogRows.length === 0 ? (
                <EmptyBacklog
                  arrangeable={arrangeable}
                  org={plan.org}
                  over={activeKey !== null && overBacklog}
                />
              ) : (
                backlogRows.map((item, index) => row(item, "backlog", index, backlogRows.length))
              )}
            </ul>
          </SortableContext>
        </Section>
        <Section
          list="fresh"
          title="New"
          description="Not in the plan yet, newest first"
          icon={<InboxIcon className="size-4" />}
          count={lists.fresh.length}
          highlighted={false}
          // Beside the backlog, New stays in view while the backlog scrolls, so a row can be
          // dragged to any place in it.
          className="lg:sticky lg:top-[4.5rem] lg:max-h-[calc(100dvh-6rem)]"
        >
          <SortableContext
            items={freshShown.map((item) => item.key)}
            strategy={verticalListSortingStrategy}
          >
            <ul
              data-plan-list="fresh"
              onFocus={focused("fresh")}
              aria-labelledby="plan-new-heading"
              className="scroll-thin min-h-0 flex-1 divide-y divide-zinc-100 overflow-y-auto dark:divide-zinc-800/80"
            >
              {freshShown.length === 0 && lists.fresh.length === 0 ? (
                <NothingNew />
              ) : (
                freshShown.map((item, index) => row(item, "fresh", index, freshShown.length))
              )}
            </ul>
          </SortableContext>
        </Section>
      </div>
      <DragOverlay
        modifiers={[intoBacklog]}
        dropAnimation={{ duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }}
      >
        {activeItem === undefined ? null : (
          <OverlayRow
            item={activeItem}
            column={columns.get(activeItem.column)}
            showRepo={showRepo}
            width={overBacklog ? backlogList.current?.offsetWidth : undefined}
          />
        )}
      </DragOverlay>
    </DndContext>
  )
}
