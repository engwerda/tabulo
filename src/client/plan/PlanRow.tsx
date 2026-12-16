import { useSortable } from "@dnd-kit/sortable"
import { CSS as DndCSS } from "@dnd-kit/utilities"
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  useMemo,
  useRef,
  useState,
} from "react"
import { type BoardColumn, chipLabels } from "../../shared/api.ts"
import { AvatarStack } from "../Avatar.tsx"
import { ColumnDot, RepoIssueRef } from "../board/BoardCardView.tsx"
import { cardMountKey, type ShownCard } from "../board/board-view.ts"
import { type ChipLink, EpicChip } from "../epics/EpicChip.tsx"
import { absoluteTime, shortAge } from "../format.ts"
import { type OpenPreview, opensPreview, previewLink } from "../issue/use-issue-preview.tsx"
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BacklogAddIcon,
  CommentIcon,
  ExternalIcon,
  GripIcon,
  IssueClosedIcon,
  IssueOpenIcon,
  LinkIcon,
  PanelIcon,
  RefreshIcon,
} from "../ui/icons.tsx"
import { LabelList } from "../ui/LabelChip.tsx"
import { Popover, touchTarget } from "../ui/primitives.tsx"
import type { FocusedItems } from "../ui/use-focus-follows.ts"
import {
  type BacklogEnd,
  type PlanListId,
  planItemRef,
  pointsLabel,
  type RowEdges,
  type RowSprint,
  rowMoves,
} from "./plan-view.ts"

/**
 * What a row can do besides being dragged. Rows are memoized, so the page passes one object that
 * keeps its identity across renders.
 */
export type RowActions = {
  readonly preview: OpenPreview
  /** Puts the issue at an end of a list: `toSprint`'s, or the backlog's for null. */
  readonly placeIn: (item: ShownCard, toSprint: number | null, end: BacklogEnd) => void
  /** Copies an issue's Forgejo address. */
  readonly copyLink: (url: string) => void
}

/** The board's sprints a row's menu moves its issue to, with the backlog. */
export type RowSprints = ReadonlyArray<RowSprint>

/** The attribute that marks a list of rows, whose value is its `PlanListId`. */
const LIST_ATTRIBUTE = "data-plan-list"
const ROW_LINK = "a[data-row-link]"

/**
 * The row of `issue`, as the page finds it to scroll to or focus: by `cardMountKey`, so never
 * another repository's issue that took its key.
 */
export const rowOf = (issue: Pick<ShownCard, "key" | "repoId">) =>
  document.querySelector<HTMLElement>(`[data-plan-mount="${CSS.escape(cardMountKey(issue))}"]`)

export const focusRow = (issue: Pick<ShownCard, "key" | "repoId">) =>
  rowOf(issue)?.querySelector<HTMLElement>(ROW_LINK)?.focus({ preventScroll: true })

/**
 * An issue that a refresh moves to the other list remounts, closing its menu; keyboard focus on
 * its row or in its menu follows it to its row there, by `cardMountKey`, so never to another
 * repository's issue that took its key.
 */
export const PLAN_ROWS: FocusedItems = {
  keyOf: (focused) =>
    focused.closest("[data-plan-mount]")?.getAttribute("data-plan-mount") ??
    // A row's menu renders outside the row.
    focused.closest("[data-plan-menu]")?.getAttribute("data-plan-menu") ??
    null,
  linkOf: (mount) =>
    document.querySelector<HTMLElement>(`[data-plan-mount="${CSS.escape(mount)}"] ${ROW_LINK}`),
}

/** The row link at `index` of the list beside `list`, or its last one, when that is shorter. */
const besideLink = (list: HTMLElement, index: number, step: 1 | -1) => {
  const lists = [...document.querySelectorAll<HTMLElement>(`[${LIST_ATTRIBUTE}]`)]
  const links = [
    ...(lists[lists.indexOf(list) + step]?.querySelectorAll<HTMLElement>(ROW_LINK) ?? []),
  ]
  return links[Math.min(index, links.length - 1)]
}

/**
 * Arrow keys move focus between rows: up and down within a list, left and right to the other
 * list's row at the same place. Home and End go to a list's ends.
 */
const focusNeighbour = (link: HTMLElement, key: string) => {
  const list = link.closest<HTMLElement>(`[${LIST_ATTRIBUTE}]`)
  if (list === null) return false
  const links = [...list.querySelectorAll<HTMLElement>(ROW_LINK)]
  const index = links.indexOf(link)
  const target =
    key === "Home"
      ? links[0]
      : key === "End"
        ? links.at(-1)
        : key === "ArrowDown" || key === "ArrowUp"
          ? links[index + (key === "ArrowDown" ? 1 : -1)]
          : besideLink(list, index, key === "ArrowRight" ? 1 : -1)
  if (target === undefined) return false
  target.focus()
  target.scrollIntoView({ block: "nearest" })
  return true
}

export const menuItemClass =
  "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-zinc-700 transition pointer-coarse:min-h-11 hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"

const MOVE_ICONS = {
  top: ArrowUpIcon,
  bottom: ArrowDownIcon,
  backlog: BacklogAddIcon,
  sprint: ArrowRightIcon,
} as const

const RowMenu = ({
  item,
  previewRef,
  list,
  movable,
  edges,
  sprints,
  actions,
  open,
  onOpenChange,
  link,
  url,
}: {
  item: ShownCard
  /** What `?item=` names for the issue. */
  previewRef: string
  list: PlanListId
  movable: boolean
  edges: RowEdges
  sprints: RowSprints
  actions: RowActions
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The row's link, which keeps the keyboard where the menu was opened from. */
  link: RefObject<HTMLAnchorElement | null>
  /** The issue's Forgejo address (`forgejoUrl`); null when it has none, so the menu offers neither. */
  url: string | null
}) => {
  const name = `${item.repo}#${item.number}`
  const moves = movable ? rowMoves(list, edges, sprints) : []
  // The issue the menu was opened on: a refresh while it is open may give the row another issue of
  // the same name, which a move then does not place (`planPlacement`).
  const openedOn = useRef(item)
  if (!open) openedOn.current = item
  return (
    <Popover
      align="end"
      chevron={false}
      focusFirstItem
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={link}
      accessibleLabel={`Actions for ${name}`}
      triggerClass={`inline-flex size-6 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-700/60 dark:hover:text-zinc-100 ${touchTarget}`}
      triggerTabIndex={-1}
      panelClass="w-60 p-1"
      label={
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="currentColor">
          <circle cx="3.5" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.5" cy="8" r="1.25" />
        </svg>
      }
    >
      {(close) => (
        <div role="menu" aria-label={`Actions for ${name}`} data-plan-menu={cardMountKey(item)}>
          <button
            type="button"
            role="menuitem"
            className={menuItemClass}
            onClick={() => {
              close()
              if (link.current !== null) actions.preview(previewRef, link.current)
            }}
          >
            <PanelIcon className="size-4 text-zinc-400" />
            Open preview
          </button>
          {moves.map(({ key, toSprint, end, label, hint, icon }) => {
            const Icon = MOVE_ICONS[icon]
            return (
              <button
                key={key}
                type="button"
                role="menuitem"
                className={menuItemClass}
                onClick={() => {
                  close()
                  actions.placeIn(openedOn.current, toSprint, end)
                }}
              >
                <Icon className="size-4 shrink-0 text-zinc-400" />
                {hint === null ? (
                  <span className="truncate">{label}</span>
                ) : (
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{label}</span>
                    <span className="text-xs break-words text-zinc-500 dark:text-zinc-400">
                      {hint}
                    </span>
                  </span>
                )}
              </button>
            )
          })}
          {url !== null && (
            <>
              <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
              <button
                type="button"
                role="menuitem"
                className={menuItemClass}
                onClick={() => {
                  close()
                  actions.copyLink(url)
                }}
              >
                <LinkIcon className="size-4 text-zinc-400" />
                Copy issue link
              </button>
              <a
                role="menuitem"
                href={url}
                target="_blank"
                rel="noreferrer"
                className={menuItemClass}
                onClick={close}
              >
                <ExternalIcon className="size-4 text-zinc-400" />
                Open in Forgejo
              </a>
            </>
          )}
        </div>
      )}
    </Popover>
  )
}

const titleClass = "text-sm leading-5 font-medium break-words text-zinc-900 dark:text-zinc-100"

/**
 * The row's layout: the glyph, the title, and the tools on the first line; the quiet line and the
 * labels below the title. On a phone they run under the tools too, so they keep the room the
 * tools take beside the title.
 */
const faceGrid = "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3"

/**
 * A part of the quiet line, which starts with a dot that sets it apart from the part before it.
 * The line sits 0.75rem to the left of its clipping box, so a part that starts a line hides its
 * dot. Parts wrap whole; only a part longer than a whole line truncates.
 */
const MetaPart = ({
  dot = true,
  className = "",
  children,
  title,
}: {
  dot?: boolean
  className?: string
  children: ReactNode
  title?: string
}) => (
  <span title={title} className={`flex min-w-0 items-center ${className}`}>
    <span aria-hidden="true" className="w-3 shrink-0 text-center">
      {dot ? "·" : ""}
    </span>
    <span className="flex min-w-0 items-center gap-1">{children}</span>
  </span>
)

/**
 * An issue's estimate, at the row's end: its points, in a slot as wide as the widest estimate, so
 * the assignees before it line up from row to row. A planned issue without an estimate keeps the
 * slot empty; a New issue has no plan, so no estimate, and no slot. The row's link names the
 * estimate.
 */
const PointsChip = ({ plan }: { plan: ShownCard["plan"] }) =>
  plan === null ? null : (
    <span aria-hidden="true" className="flex min-w-8 shrink-0 justify-center">
      {plan.points !== null && (
        <span
          title={pointsLabel(plan.points)}
          className="inline-flex h-5 min-w-6 items-center justify-center rounded-md bg-zinc-100 px-1.5 text-2xs font-semibold text-zinc-700 tabular-nums ring-1 ring-zinc-200/80 ring-inset dark:bg-zinc-800 dark:text-zinc-200 dark:ring-zinc-700/70"
        >
          {plan.points}
        </span>
      )}
    </span>
  )

/** What the row's link says of the issue's estimate after its title, for a screen reader. */
const pointsWords = (plan: ShownCard["plan"]) =>
  plan?.points == null ? "" : `, ${pointsLabel(plan.points)}`

/**
 * The row's face, shared by the sortable row and the drag overlay: a glyph, the title, then the
 * quiet line of the reference, the status unless it is Todo, the age, the comments, the epic, and
 * the labels, with the assignees, the estimate, and the tools at the end.
 */
const RowFace = ({
  item,
  column,
  showRepo,
  glyph,
  title,
  tools,
  chipLink,
}: {
  item: ShownCard
  column: BoardColumn | undefined
  showRepo: boolean
  glyph: ReactNode
  title: ReactNode
  /** Controls after the assignees, such as the row's menu. */
  tools?: ReactNode
  /** Where the epic chip, above the row's link, goes: where the row's link goes. */
  chipLink?: ChipLink | undefined
}) => (
  <>
    {glyph}
    <div className="min-w-0">{title}</div>
    <span className="relative z-10 flex items-center gap-2 max-sm:-my-0.5 sm:row-span-2 sm:self-center">
      {item.assignees.length > 0 && <AvatarStack people={item.assignees} size="xs" />}
      <PointsChip plan={item.plan} />
      {tools}
    </span>
    <div className="col-start-2 col-end-4 mt-0.5 min-w-0 overflow-hidden sm:col-end-3">
      <div className="-ml-3 flex flex-wrap items-center gap-y-1 text-xs leading-5 text-zinc-500 dark:text-zinc-400">
        <MetaPart className="font-medium text-zinc-600 dark:text-zinc-300">
          {showRepo ? (
            <RepoIssueRef repo={item.repo} number={item.number} />
          ) : (
            <span className="tabular-nums">#{item.number}</span>
          )}
        </MetaPart>
        {column?._tag !== "Todo" && (
          <MetaPart>
            {column !== undefined && <ColumnDot column={column} />}
            <span className="truncate">{column?.title ?? item.column}</span>
          </MetaPart>
        )}
        <MetaPart>
          <time
            dateTime={item.createdAt}
            title={`Opened ${absoluteTime(item.createdAt)}`}
            className="tabular-nums"
          >
            <span className="sr-only">Opened </span>
            {shortAge(item.createdAt)}
          </time>
        </MetaPart>
        {item.comments > 0 && (
          <MetaPart
            title={`${item.comments} ${item.comments === 1 ? "comment" : "comments"}`}
            className="tabular-nums"
          >
            <CommentIcon className="size-3.5" />
            {item.comments}
            <span className="sr-only">{item.comments === 1 ? " comment" : " comments"}</span>
          </MetaPart>
        )}
        {item.plan?.epic != null && (
          <MetaPart>
            <EpicChip epic={item.plan.epic} link={chipLink} className="max-w-48" />
          </MetaPart>
        )}
        {chipLabels(item.labels).length > 0 && (
          <MetaPart dot={false}>
            <LabelList labels={chipLabels(item.labels)} max={2} compact className="min-w-0" />
          </MetaPart>
        )}
      </div>
    </div>
  </>
)

const glyphClass = "mt-0.5 flex size-5 shrink-0 items-center justify-center"

/**
 * A New row's Add button, in the row's tools beside its menu. It is an icon where a pointer can
 * hover and on a phone; a touch screen with room for it also shows its label.
 */
const quickAddClass = `inline-flex h-6 min-w-6 shrink-0 items-center justify-center gap-1 rounded-md px-1 text-xs font-medium whitespace-nowrap text-zinc-500 transition hover:bg-indigo-50 hover:text-indigo-700 dark:text-zinc-400 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-200 [@media(hover:none)]:text-zinc-700 dark:[@media(hover:none)]:text-zinc-200 ${touchTarget}`

/**
 * A grip where a member can drag the row, the closed mark of a sprint's done issue, an archive
 * mark where nobody can drag it, or the issue mark.
 */
const RowGlyph = ({
  item,
  arrangeable,
  movable,
}: {
  item: ShownCard
  arrangeable: boolean
  movable: boolean
}) =>
  item.state === "closed" ? (
    <span
      title="Closed, so it is done in this sprint"
      className={`${glyphClass} relative z-10 text-chart-positive ${arrangeable ? "-ml-1" : ""}`}
    >
      <IssueClosedIcon />
      <span className="sr-only">Closed</span>
    </span>
  ) : !arrangeable ? (
    <span aria-hidden="true" className={`${glyphClass} text-zinc-400 dark:text-zinc-500`}>
      <IssueOpenIcon />
    </span>
  ) : movable ? (
    // Above the row's link, so a press on the grip drags without opening the preview.
    <span
      aria-hidden="true"
      className={`${glyphClass} relative z-10 -ml-1 cursor-grab rounded text-zinc-300 transition-colors group-hover/row:text-zinc-500 active:cursor-grabbing dark:text-zinc-600 dark:group-hover/row:text-zinc-400`}
    >
      <GripIcon className="size-4" />
    </span>
  ) : (
    <span
      title={`${item.repo} is archived, so this issue cannot be planned.`}
      className={`${glyphClass} relative z-10 -ml-1 text-zinc-400 dark:text-zinc-500`}
    >
      <ArchiveIcon className="size-3.5" />
      <span className="sr-only">Archived</span>
    </span>
  )

type RowContentsProps = {
  readonly org: string
  readonly item: ShownCard
  /** The issue's Forgejo address (`forgejoUrl`); null when it has none. */
  readonly url: string | null
  readonly list: PlanListId
  readonly column: BoardColumn | undefined
  readonly showRepo: boolean
  readonly arrangeable: boolean
  readonly movable: boolean
  readonly edges: RowEdges
  readonly sprints: RowSprints
  readonly actions: RowActions
  readonly tabbable: boolean
  readonly saving: boolean
  readonly dragging: boolean
  /** dnd-kit's keyboard activation, which the row's link carries. */
  readonly keyboard: {
    readonly ref: (element: HTMLElement | null) => void
    readonly describedBy: string | undefined
    readonly onKeyDown: ((event: KeyboardEvent) => void) | undefined
  }
}

/**
 * Everything inside a row. dnd-kit re-renders every sortable row on each pointer move, so this
 * part is memoized and only the outer list item follows the drag.
 *
 * The link is the row's one Tab stop: Enter opens the preview, Space picks the row up, arrow keys
 * move between rows, and the period or the context menu key opens the row's menu.
 */
const RowContents = memo(function RowContents({
  org,
  item,
  url,
  list,
  column,
  showRepo,
  arrangeable,
  movable,
  edges,
  sprints,
  actions,
  tabbable,
  saving,
  dragging,
  keyboard,
}: RowContentsProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const link = useRef<HTMLAnchorElement | null>(null)
  const ref = planItemRef(org, item)
  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (dragging) return
    if (
      event.key === "." ||
      event.key === "ContextMenu" ||
      (event.shiftKey && event.key === "F10")
    ) {
      event.preventDefault()
      setMenuOpen(true)
      return
    }
    if (
      (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      if (focusNeighbour(event.currentTarget, event.key)) event.preventDefault()
      return
    }
    if (movable) keyboard.onKeyDown?.(event)
  }
  return (
    <RowFace
      item={item}
      column={column}
      showRepo={showRepo}
      chipLink={{
        href: url ?? "",
        // A plain click opens the row's preview, from the row's link, as a click on the link does.
        onClick:
          ref === null
            ? undefined
            : (event) => {
                if (!opensPreview(event) || link.current === null) return
                event.preventDefault()
                actions.preview(ref, link.current)
              },
      }}
      glyph={<RowGlyph item={item} arrangeable={arrangeable} movable={movable} />}
      title={
        <a
          ref={(element) => {
            link.current = element
            if (movable) keyboard.ref(element)
          }}
          {...previewLink(ref, actions.preview, item.repoId ?? undefined)}
          href={url ?? ""}
          target="_blank"
          rel="noreferrer"
          data-row-link=""
          tabIndex={tabbable ? 0 : -1}
          onKeyDown={onKeyDown}
          draggable={false}
          aria-describedby={movable ? keyboard.describedBy : undefined}
          aria-keyshortcuts={movable ? "Enter Space ." : "Enter ."}
          className={`block ${titleClass} after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-indigo-500`}
        >
          {item.title}
          <span className="sr-only">{`, ${item.repo}#${item.number}${pointsWords(item.plan)}`}</span>
        </a>
      }
      tools={
        <>
          {saving && (
            <span
              title="Saving its plan"
              className="flex items-center gap-1 text-2xs text-zinc-500 dark:text-zinc-400"
            >
              <RefreshIcon className="size-3 animate-spin" />
              Saving
            </span>
          )}
          {/*
            The add button and the menu keep their room in the row and show on hover or focus
            where a pointer can hover, and always on touch.
          */}
          <span
            className={`flex items-center gap-0.5 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100 ${
              menuOpen ? "opacity-100" : "opacity-0"
            }`}
          >
            {list === "fresh" && movable && (
              <button
                type="button"
                // The menu offers the same to the keyboard, so the row keeps one Tab stop.
                tabIndex={-1}
                onClick={() => actions.placeIn(item, null, "bottom")}
                aria-label={`Add ${item.repo}#${item.number} to the backlog`}
                title="Add to the bottom of the backlog"
                className={quickAddClass}
              >
                <BacklogAddIcon className="size-4" />
                <span className="max-sm:sr-only [@media(hover:hover)]:sr-only">Backlog</span>
              </button>
            )}
            <RowMenu
              item={item}
              previewRef={ref}
              list={list}
              movable={movable}
              edges={edges}
              sprints={sprints}
              actions={actions}
              open={menuOpen}
              onOpenChange={setMenuOpen}
              link={link}
              url={url}
            />
          </span>
        </>
      }
    />
  )
})

type SortableRowProps = {
  readonly org: string
  readonly item: ShownCard
  /** The issue's Forgejo address (`forgejoUrl`); null when it has none. */
  readonly url: string | null
  readonly list: PlanListId
  readonly column: BoardColumn | undefined
  readonly showRepo: boolean
  /** Whether the viewer may change the plan; without it, no row shows a grip. */
  readonly arrangeable: boolean
  readonly first: boolean
  readonly last: boolean
  /** The board's sprints its menu moves the issue to. */
  readonly sprints: RowSprints
  readonly selected: boolean
  readonly saving: boolean
  /** The row just landed here from a menu, so it shows where it went. */
  readonly landed: boolean
  /** Whether Tab stops at this row: the row of its list that had focus last, or its first. */
  readonly tabbable: boolean
  readonly actions: RowActions
}

export const SortableRow = memo(function SortableRow({
  org,
  item,
  url,
  list,
  column,
  showRepo,
  arrangeable,
  first,
  last,
  sprints,
  selected,
  saving,
  landed,
  tabbable,
  actions,
}: SortableRowProps) {
  // A plan places open issues; a sprint lists its closed ones as done.
  const movable = arrangeable && item.readOnlyReason === null && item.state === "open"
  const sortable = useSortable({
    id: item.key,
    // Nothing returns an issue to New, so only the backlog's and the sprints' rows take a drop.
    disabled: { draggable: !movable, droppable: list === "fresh" },
  })
  const { listeners, attributes, setActivatorNodeRef } = sortable
  // The whole row drags with a mouse or a long press; only the link starts a keyboard drag.
  const [pointerListeners, keyboard] = useMemo(() => {
    const entries = Object.entries(listeners ?? {})
    return [
      Object.fromEntries(entries.filter(([name]) => name !== "onKeyDown")),
      {
        ref: setActivatorNodeRef,
        describedBy: attributes["aria-describedby"],
        onKeyDown: listeners?.onKeyDown as ((event: KeyboardEvent) => void) | undefined,
      },
    ] as const
  }, [listeners, attributes, setActivatorNodeRef])
  const edges = useMemo(() => ({ first, last }), [first, last])
  return (
    <li
      ref={sortable.setNodeRef}
      data-plan-key={item.key}
      data-plan-mount={cardMountKey(item)}
      style={{
        transform: DndCSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      {...(movable ? pointerListeners : {})}
      className={`group/row relative ${faceGrid} px-4 py-2.5 transition-colors select-none [-webkit-touch-callout:none] ${
        sortable.isDragging
          ? "bg-indigo-50/60 outline-1 -outline-offset-1 outline-indigo-300 outline-dashed dark:bg-indigo-500/[0.06] dark:outline-indigo-400/40 [&>*]:invisible"
          : selected
            ? "bg-indigo-50/70 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-indigo-500 dark:bg-indigo-500/10"
            : `hover:bg-zinc-50 dark:hover:bg-zinc-800/50 ${landed ? "animate-row-landed" : ""}`
      }`}
    >
      <RowContents
        org={org}
        item={item}
        url={url}
        list={list}
        column={column}
        showRepo={showRepo}
        arrangeable={arrangeable}
        movable={movable}
        edges={edges}
        sprints={sprints}
        actions={actions}
        tabbable={tabbable}
        saving={saving}
        dragging={sortable.isDragging}
        keyboard={keyboard}
      />
    </li>
  )
})

/**
 * A new issue on its way to Forgejo, where it will land in the backlog. It has no number until
 * the server answers, so nothing opens, moves, or changes it before; a row dropped beside it lands
 * beside the issue it becomes.
 */
export const NewIssueRow = memo(function NewIssueRow({
  item,
  column,
  showRepo,
}: {
  readonly item: ShownCard
  readonly column: BoardColumn | undefined
  readonly showRepo: boolean
}) {
  const sortable = useSortable({ id: item.key, disabled: { draggable: true, droppable: false } })
  return (
    <li
      ref={sortable.setNodeRef}
      data-plan-key={item.key}
      data-plan-mount={cardMountKey(item)}
      aria-busy="true"
      style={{
        transform: DndCSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={`relative ${faceGrid} px-4 py-2.5 select-none`}
    >
      <span aria-hidden="true" className={`${glyphClass} text-zinc-400 dark:text-zinc-500`}>
        <RefreshIcon className="size-3.5 animate-spin" />
      </span>
      <p className={`${titleClass} opacity-70`}>{item.title}</p>
      <span />
      <div className="col-start-2 col-end-4 mt-0.5 min-w-0 overflow-hidden sm:col-end-3">
        <div className="-ml-3 flex flex-wrap items-center gap-y-1 text-xs leading-5 text-zinc-500 dark:text-zinc-400">
          {showRepo && (
            <MetaPart className="font-medium text-zinc-600 dark:text-zinc-300">
              {item.repo}
            </MetaPart>
          )}
          <MetaPart>New issue</MetaPart>
          {column?._tag !== "Todo" && (
            <MetaPart>
              {column !== undefined && <ColumnDot column={column} />}
              <span className="truncate">{column?.title ?? item.column}</span>
            </MetaPart>
          )}
          <MetaPart>Saving</MetaPart>
        </div>
      </div>
    </li>
  )
})

// dnd-kit measures the overlay's only child for collisions and keyboard moves, so the lift sits
// one level down, as on the board's card overlay.
export const OverlayRow = ({
  item,
  column,
  showRepo,
  width,
}: {
  item: ShownCard
  column: BoardColumn | undefined
  showRepo: boolean
  /** The width of the list it is over, which it takes instead of its own row's. */
  width: number | undefined
}) => (
  <div>
    <div
      style={{ width }}
      className={`${faceGrid} cursor-grabbing rounded-lg border border-zinc-200 bg-white px-4 py-2.5 shadow-lift ring-1 ring-zinc-900/5 transition-[width] duration-150 ease-out dark:border-zinc-700 dark:bg-zinc-800 dark:ring-white/5`}
    >
      <RowFace
        item={item}
        column={column}
        showRepo={showRepo}
        glyph={
          <span
            aria-hidden="true"
            className={`${glyphClass} -ml-1 text-zinc-500 dark:text-zinc-400`}
          >
            <GripIcon className="size-4" />
          </span>
        }
        title={<p className={titleClass}>{item.title}</p>}
      />
    </div>
  </div>
)
