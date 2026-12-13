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
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { type FocusEvent, type ReactNode, useMemo, useRef, useState } from "react"
import { type BoardCard, type BoardColumn, sameIssue } from "../../shared/api.ts"
import { cardMountKey, isAnswered, isNewIssue, type ShownCard } from "../board/board-view.ts"
import { useDragReport } from "../board/use-drag-report.ts"
import type { ForgejoPage } from "../issue/preview.ts"
import { Glyph } from "../palette/icons.tsx"
import { CheckIcon, InboxIcon } from "../ui/icons.tsx"
import { buttonClass } from "../ui/primitives.tsx"
import { useFocusFollows } from "../ui/use-focus-follows.ts"
import {
  NewIssueRow,
  OverlayRow,
  PLAN_ROWS,
  type RowActions,
  type RowSprints,
  rowOf,
  SortableRow,
} from "./PlanRow.tsx"
import { listDropId, Section, SectionNote, sectionHeadingId } from "./PlanSection.tsx"
import {
  dropIndex,
  dropNeighbours,
  dropPlace,
  enteringIndex,
  enteringRow,
  isNewSprint,
  listItems,
  listName,
  listSprint,
  type PickedIssue,
  type Placement,
  type PlanListId,
  type PlanLists,
  pickIssue,
  type ShownPlan,
  sprintHints,
  sprintListId,
  sprintLists,
  tabStop,
} from "./plan-view.ts"
import {
  EmptySprint,
  NewSprintButton,
  type SprintActions,
  SprintSection,
} from "./SprintSection.tsx"

/** How far around a list a pointer still counts as over it, in pixels. */
const NEAR_LIST = 16

const screenReaderInstructions = {
  draggable:
    "Press Enter to open the issue's preview, or Space to pick it up. While it is picked up, the arrow keys move it within its list or into the backlog or a sprint, Space drops it, and Escape cancels. Arrow keys move between issues, and the period key opens the issue's menu.",
}

/** While an issue is dragged over another list than its own: its place among that list's rows. */
type Arriving = { readonly key: string; readonly list: PlanListId; readonly index: number }

/** Where a drop puts the dragged issue: a list, and its place among the rows that list shows. */
type Landing = { readonly list: PlanListId; readonly index: number }

type PlanSectionsProps = {
  readonly plan: ShownPlan
  readonly lists: PlanLists
  /** The browser's date, which says how many days a sprint has left. */
  readonly today: string
  /** Issues whose placement the server has not confirmed yet. */
  readonly saving: ReadonlySet<string>
  /** The sprints with a write on its way, which take no other until it ends. */
  readonly sprintsSaving: ReadonlySet<number>
  /** The issue a menu just moved, by `cardMountKey`, which shows where it went. */
  readonly landed: string | null
  /** The issue whose preview is open. */
  readonly selectedKey: string | null
  readonly actions: RowActions
  /** The Forgejo address of an issue the page lists (`forgejoUrl`). */
  readonly forgejoLink: (page: ForgejoPage) => string | null
  readonly sprintActions: SprintActions
  /** A drop of `picked`, the issue the member picked up, as the plan showed it then. */
  readonly onPlace: (placement: Placement, picked: PickedIssue) => void
  readonly onDragChange: (dragging: boolean) => void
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
const withArriving = (keys: ReadonlyArray<string>, arriving: Arriving): Array<string> => {
  const others = keys.filter((key) => key !== arriving.key)
  return [...others.slice(0, arriving.index), arriving.key, ...others.slice(arriving.index)]
}

/**
 * The board's sprints above the backlog, and New beside them on a wide screen or below them on a
 * narrower one. A member drags rows within a sprint or the backlog, between them, and from New
 * into them; nothing drops into New, as nothing returns an issue there.
 */
export const PlanSections = ({
  plan,
  lists,
  today,
  saving,
  sprintsSaving,
  landed,
  selectedKey,
  actions,
  forgejoLink,
  sprintActions,
  onPlace,
  onDragChange,
}: PlanSectionsProps) => {
  useFocusFollows(lists, PLAN_ROWS)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  // The issue picked up, as the plan showed it then: a refresh during the drag may give its key to
  // another issue, which the drop then does not place (`planPlacement`), and the drag still shows
  // and names the one picked up (`activeItem`).
  const picked = useRef<BoardCard | null>(null)
  // It stays after the drop, for the drop's animation and focus.
  const [activePick, setActivePick] = useState<BoardCard | null>(null)
  const pickUp = (key: string) => {
    picked.current = pickIssue(picked.current, key, itemsByKey.get(key))
  }
  const [overList, setOverList] = useState<PlanListId | null>(null)
  // An issue dragged over another list shows there, so that list opens a gap where it lands.
  const [arriving, setArriving] = useState<Arriving | null>(null)
  // Tab comes back to the row of each list that had focus last.
  const [lastFocused, setLastFocused] = useState<Partial<Record<PlanListId, string>>>({})
  const listElements = useRef(new Map<PlanListId, HTMLUListElement>())

  const sprints = sprintLists(lists)
  /** The lists that take a drop, top to bottom: each sprint the server has, then the backlog. */
  const dropLists: ReadonlyArray<PlanListId> = [
    ...sprints.flatMap(({ sprint }) => (isNewSprint(sprint.id) ? [] : [sprintListId(sprint.id)])),
    "backlog",
  ]
  const keysOf = (list: PlanListId) => listItems(lists, list).map((item) => item.key)
  /** The keys a list shows: an arriving issue in the list it is over, and out of its own. */
  const shownKeys = (list: PlanListId): ReadonlyArray<string> => {
    const keys = keysOf(list)
    if (arriving === null) return keys
    return arriving.list === list
      ? withArriving(keys, arriving)
      : keys.filter((key) => key !== arriving.key)
  }
  /** The list the page has `key` in, before any drag. */
  const ownList = (key: string): PlanListId | undefined =>
    [...dropLists, "fresh" as const].find((list) => keysOf(list).includes(key))
  /** The list a drop target is, or holds as a row. */
  const listOfTarget = (id: UniqueIdentifier): PlanListId | undefined => {
    const target = String(id)
    if (target.startsWith("list:")) return target.slice("list:".length) as PlanListId
    return dropLists.find((list) => shownKeys(list).includes(target))
  }

  // The keyboard sensor keeps the coordinate getter it started with, so it reads these here.
  const entering = useRef({
    dropKeys: [] as ReadonlyArray<string>,
    firstList: undefined as HTMLUListElement | undefined,
    shownIn: (_key: string): PlanListId | undefined => undefined,
    listOf: (_key: string): PlanListId | undefined => undefined,
  })
  entering.current = {
    dropKeys: dropLists.flatMap(keysOf),
    firstList: listElements.current.get(dropLists[0] ?? "backlog"),
    shownIn: (key) => (arriving?.key === key ? arriving.list : ownList(key)),
    listOf: (key) => listOfTarget(key),
  }

  /**
   * Arrow keys move a row from row to row. Up into the list above, it goes below that list's last
   * row, where it then lands, so the next move up goes to that row. A New issue's first move into
   * the sprints or the backlog puts its row beside where it was, so it lands, and is announced, in
   * the place that it shows; with no row in any of them, it goes onto the first list's empty state.
   */
  const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
    const next = sortableKeyboardCoordinates(event, args)
    const { active, droppableRects } = args.context
    const start = active?.rect.current.initial
    const { dropKeys, firstList, shownIn, listOf } = entering.current
    if (next === undefined || active == null || start == null) return next
    const here = shownIn(String(active.id))
    if (here !== "fresh") {
      if (event.code !== "ArrowUp") return next
      const target = dropKeys.find((key) => {
        const rect = droppableRects.get(key)
        return rect?.left === next.x && rect.top === next.y
      })
      const rect = target === undefined ? undefined : droppableRects.get(target)
      if (target === undefined || rect === undefined || listOf(target) === here) return next
      return { x: rect.left, y: rect.bottom }
    }
    const rows = dropKeys.flatMap((key) => droppableRects.get(key) ?? [])
    const index = enteringRow(rows, start)
    const row = rows[index] ?? rows.at(-1)
    if (row === undefined) {
      const zone = firstList?.getBoundingClientRect()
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
  const itemsByKey = new Map<string, ShownCard>(plan.items.map((item) => [item.key, item]))
  // Rows are memoized, so they get the sprints their menus offer as one array while those last.
  const hints = sprintHints(
    sprints.map(({ sprint }) => sprint),
    today,
  )
  const sprintChoices = sprints.map(({ sprint }) => ({
    id: sprint.id,
    name: sprint.name,
    hint: hints.get(sprint.id) ?? null,
  }))
  const choicesKey = JSON.stringify(sprintChoices)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the choices
  const rowSprints = useMemo<RowSprints>(() => sprintChoices, [choicesKey])

  const focused = (list: PlanListId) => (event: FocusEvent<HTMLUListElement>) => {
    const key = event.target.closest("[data-plan-key]")?.getAttribute("data-plan-key") ?? null
    if (key !== null && key !== lastFocused[list]) {
      setLastFocused((last) => ({ ...last, [list]: key }))
    }
  }
  // The pick at the press, which a drag's first announcement reads before the drag shows.
  const shownAs = (key: string) =>
    (picked.current?.key === key ? picked.current : undefined) ??
    (activeKey === key ? activePick : undefined) ??
    itemsByKey.get(key)
  // A read put another repository's issue under the picked issue's key: dnd-kit would animate the
  // drop onto that issue's row and focus it, so neither happens.
  const underPick = activePick === null ? undefined : itemsByKey.get(activePick.key)
  const pickReplaced =
    activePick !== null && underPick !== undefined && !sameIssue(underPick, activePick)
  const describe = (id: UniqueIdentifier) => {
    const item = shownAs(String(id))
    return item === undefined ? "the issue" : `${item.repo}#${item.number} ${item.title}`
  }
  const nameOf = (list: PlanListId) => listName(plan.sprints, listSprint(list))

  /**
   * Where a drop on `over` puts the dragged issue, in the list as shown. An issue the list does
   * not show yet goes beside the row it is over, on the side the dragged row's top is on, which a
   * keyboard move puts on the top or the bottom of that row (`keyboardCoordinates`).
   */
  const landing = (active: Active, over: Over): Landing | undefined => {
    const list = listOfTarget(over.id)
    if (list === undefined) return undefined
    const key = String(active.id)
    const shown = shownKeys(list)
    const overKey = String(over.id).startsWith("list:") ? null : String(over.id)
    const overIndex = overKey === null ? -1 : shown.indexOf(overKey)
    const dragged = active.rect.current.translated
    if (shown.includes(key) || overIndex === -1 || dragged === null) {
      return { list, index: dropIndex(shown, key, overKey) }
    }
    return { list, index: enteringIndex(dragged, over.rect, overIndex) }
  }
  /** Where a drop on `over` puts the dragged issue, in words: "3 of 12 in the backlog". */
  const position = (active: Active, over: Over) => {
    const land = landing(active, over)
    if (land === undefined) return undefined
    const shown = shownKeys(land.list)
    const count = shown.length + (shown.includes(String(active.id)) ? 0 : 1)
    return `${land.index + 1} of ${count} in ${nameOf(land.list)}`
  }
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${describe(active.id)}.`,
    onDragOver: ({ active, over }) => {
      const at = over === null ? undefined : position(active, over)
      return at === undefined
        ? `${describe(active.id)} is not over the backlog or a sprint.`
        : `${describe(active.id)} is at ${at}.`
    },
    onDragEnd: ({ active, over }) => {
      const at = over === null ? undefined : position(active, over)
      return at === undefined
        ? `${describe(active.id)} was dropped outside the backlog and the sprints and did not move.`
        : `${describe(active.id)} was dropped at ${at}.`
    },
    onDragCancel: ({ active }) => `Moving ${describe(active.id)} was cancelled.`,
  }

  /**
   * A sprint or the backlog takes a drop only while the pointer is over it (for a keyboard drag,
   * the middle of the dragged row's top edge, which sits at a list's bottom after its last row);
   * there, the closest corners pick the place among its rows.
   */
  const collision: CollisionDetection = (args) => {
    const point = args.pointerCoordinates ?? {
      x: args.collisionRect.left + args.collisionRect.width / 2,
      y: args.collisionRect.top,
    }
    const within = (list: PlanListId, margin: number) => {
      const area = args.droppableRects.get(listDropId(list))
      return (
        area !== undefined &&
        point.x >= area.left - margin &&
        point.x <= area.right + margin &&
        point.y >= area.top - margin &&
        point.y <= area.bottom + margin
      )
    }
    const list =
      dropLists.find((each) => within(each, 0)) ?? dropLists.find((each) => within(each, NEAR_LIST))
    if (list === undefined) return []
    const shown = new Set([...shownKeys(list), listDropId(list)])
    const found = closestCorners({
      ...args,
      droppableContainers: args.droppableContainers.filter((container) =>
        shown.has(String(container.id)),
      ),
    })
    return found.length > 0 ? found : [{ id: listDropId(list) }]
  }

  /**
   * Over a list, the dragged row takes the lists' column and width, as the row it will be there;
   * elsewhere it follows the pointer at its own width.
   */
  const intoList: Modifier = ({ transform, active }) => {
    const start = active?.rect.current.initial
    const element = overList === null ? undefined : listElements.current.get(overList)
    if (start == null || element === undefined) return transform
    return { ...transform, x: element.getBoundingClientRect().left - start.left }
  }

  const reportDrag = useDragReport(onDragChange)
  const finish = () => {
    picked.current = null
    setActiveKey(null)
    setOverList(null)
    setArriving(null)
    reportDrag(false)
  }

  const draggedOver = ({ active, over }: DragOverEvent) => {
    const key = String(active.id)
    const list = over === null ? undefined : listOfTarget(over.id)
    setOverList(list ?? null)
    // A row sorts within its own list. An empty list keeps its empty state as the drop zone: a
    // row in its place would shrink the list out from under the pointer.
    if (list === undefined || over === null || list === ownList(key) || keysOf(list).length === 0) {
      if (arriving !== null) setArriving(null)
      return
    }
    if (arriving?.list === list) return
    const land = landing(active, over)
    if (land !== undefined) setArriving({ key, list, index: land.index })
  }

  const dropped = ({ active, over }: DragEndEvent) => {
    const key = String(active.id)
    const issue = picked.current
    const land = over === null ? undefined : landing(active, over)
    finish()
    if (land === undefined || issue === null) return
    const items = listItems(lists, land.list)
    const neighbours = dropNeighbours(items, key, land.index)
    // Another repository's issue under the key goes on to `onPlace`, which says the drop did not
    // move the issue picked up.
    const listed = itemsByKey.get(key)
    if (ownList(key) === land.list && listed !== undefined && sameIssue(listed, issue)) {
      const unchanged = dropNeighbours(
        items,
        key,
        items.findIndex((item) => item.key === key),
      )
      if (
        unchanged.afterKey === neighbours.afterKey &&
        unchanged.beforeKey === neighbours.beforeKey
      ) {
        return
      }
    }
    onPlace({ key, toSprint: listSprint(land.list), target: dropPlace(neighbours) }, issue)
    // A row dropped into a long list stays in sight.
    requestAnimationFrame(() =>
      rowOf(issue)?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    )
  }

  const row = (
    item: ShownCard,
    list: PlanListId,
    index: number,
    count: number,
    stop: string | undefined,
  ) =>
    isNewIssue(item.key) ? (
      <NewIssueRow
        key={item.key}
        item={item}
        column={columns.get(item.column)}
        showRepo={showRepo}
      />
    ) : (
      <SortableRow
        key={cardMountKey(item)}
        org={plan.org}
        item={item}
        url={isAnswered(item) ? forgejoLink({ ...item, owner: plan.org }) : null}
        list={list}
        column={columns.get(item.column)}
        showRepo={showRepo}
        arrangeable={arrangeable}
        first={index === 0}
        last={index === count - 1}
        sprints={rowSprints}
        selected={selectedKey === item.key}
        saving={saving.has(cardMountKey(item))}
        landed={landed === cardMountKey(item)}
        tabbable={stop === item.key}
        actions={actions}
      />
    )

  /** A list's rows as it shows them, or `empty` when it holds none. */
  const listRows = (list: PlanListId, empty: ReactNode, className = "") => {
    const keys = shownKeys(list)
    const rows = keys.flatMap((key) => itemsByKey.get(key) ?? [])
    // The row Tab enters the list on: the one focused last, or the first.
    const stop = tabStop(
      keys.filter((key) => !isNewIssue(key)),
      lastFocused[list] ?? null,
    )
    return (
      <SortableContext items={[...keys]} strategy={verticalListSortingStrategy}>
        <ul
          ref={(element) => {
            if (element === null) listElements.current.delete(list)
            else listElements.current.set(list, element)
          }}
          data-plan-list={list}
          onFocus={focused(list)}
          aria-labelledby={sectionHeadingId(list)}
          className={`divide-y divide-zinc-100 dark:divide-zinc-800/80 ${className}`}
        >
          {rows.length === 0
            ? empty
            : rows.map((item, index) => row(item, list, index, rows.length, stop))}
        </ul>
      </SortableContext>
    )
  }

  const over = (list: PlanListId) => activeKey !== null && overList === list
  const activeItem = activeKey === null ? undefined : shownAs(activeKey)
  const openSprints = plan.sprints.length
  const freshShown = shownKeys("fresh")

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      accessibility={{ announcements, screenReaderInstructions, restoreFocus: !pickReplaced }}
      autoScroll={{ acceleration: 2, interval: 16, threshold: { x: 0.1, y: 0.15 } }}
      // A pointer drag waits to move a few pixels or for a long press; the issue is picked up at
      // the press, and a press that never starts a drag lets it go.
      onDragPending={({ id, offset }) => {
        // A press starts a pick of its own: one whose release went unseen, as when its issue
        // unmounted, never carries into it.
        if (offset === undefined) picked.current = null
        pickUp(String(id))
      }}
      onDragAbort={() => {
        picked.current = null
      }}
      onDragStart={({ active, activatorEvent }) => {
        // A keyboard pick-up has no press before it.
        if (activatorEvent instanceof KeyboardEvent) picked.current = null
        pickUp(String(active.id))
        setActiveKey(String(active.id))
        setActivePick(picked.current)
        reportDrag(true)
      }}
      onDragOver={draggedOver}
      onDragEnd={dropped}
      onDragCancel={finish}
    >
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)] lg:gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
        <div className="flex min-w-0 flex-col gap-4">
          {sprints.map((sprintList) => {
            const list = sprintListId(sprintList.sprint.id)
            return (
              <SprintSection
                key={sprintList.sprint.id}
                sprintList={sprintList}
                activeSprint={lists.active?.sprint ?? null}
                today={today}
                arrangeable={arrangeable}
                saving={
                  isNewSprint(sprintList.sprint.id) || sprintsSaving.has(sprintList.sprint.id)
                }
                over={over(list)}
                actions={sprintActions}
              >
                {listRows(
                  list,
                  <EmptySprint
                    sprint={sprintList.sprint}
                    unlisted={sprintList.unlisted}
                    arrangeable={arrangeable}
                    over={over(list)}
                  />,
                )}
              </SprintSection>
            )
          })}
          <Section
            list="backlog"
            title="Backlog"
            description="Ranked work, most important first"
            icon={<Glyph name="plan" className="size-4" />}
            count={lists.backlog.length}
            highlighted={over("backlog")}
            droppable
            tools={
              arrangeable && (
                <NewSprintButton
                  openSprints={openSprints}
                  onAdd={sprintActions.add}
                  className={`${buttonClass.secondary} h-7 shrink-0 px-2 text-xs`}
                />
              )
            }
            footer={
              lists.elsewhere > 0 && (
                <SectionNote>
                  {lists.elsewhere === 1
                    ? "1 more issue of this board is in a sprint of another board."
                    : `${lists.elsewhere} more issues of this board are in sprints of other boards.`}
                </SectionNote>
              )
            }
          >
            {listRows(
              "backlog",
              <EmptyBacklog arrangeable={arrangeable} org={plan.org} over={over("backlog")} />,
            )}
          </Section>
        </div>
        <Section
          list="fresh"
          title="New"
          description="Not in the plan yet, newest first"
          icon={<InboxIcon className="size-4" />}
          count={lists.fresh.length}
          highlighted={false}
          droppable={false}
          // Beside the lists, New stays in view while they scroll, so a row can be dragged to any
          // place in them.
          className="lg:sticky lg:top-[4.5rem] lg:max-h-[calc(100dvh-6rem)]"
        >
          {listRows(
            "fresh",
            freshShown.length === 0 && lists.fresh.length === 0 ? <NothingNew /> : null,
            "scroll-thin min-h-0 flex-1 overflow-y-auto",
          )}
        </Section>
      </div>
      <DragOverlay
        modifiers={[intoList]}
        dropAnimation={
          pickReplaced ? null : { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
        }
      >
        {activeItem === undefined ? null : (
          <OverlayRow
            item={activeItem}
            column={columns.get(activeItem.column)}
            showRepo={showRepo}
            width={overList === null ? undefined : listElements.current.get(overList)?.offsetWidth}
          />
        )}
      </DragOverlay>
    </DndContext>
  )
}
