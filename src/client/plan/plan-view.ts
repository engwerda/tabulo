import {
  type BacklogPlace,
  type BoardCard,
  type CardPlan,
  type CloseSprintResult,
  type IdentityKey,
  type IssueIdentity,
  identityKey,
  laterPlan,
  listMoved,
  MAX_POINTS,
  MAX_SPRINT_HISTORY,
  MAX_SPRINT_ISSUES,
  MAX_SPRINT_NAME,
  type Plan,
  type PlanItem,
  type PlanResult,
  planList,
  type Sprint,
  type SprintDeleted,
  sameIssue,
} from "../../shared/api.ts"
import {
  compareCardOrder,
  optimisticRank,
  type RankedKey,
  rankOrder,
} from "../../shared/card-order.ts"
import { listedSince } from "../../shared/closed-window.ts"
import { failedRequestAs, type ReadTimes, RequestFailed } from "../api.ts"
import {
  boardWriteKey,
  everyBoardQueryKey,
  isAnswered,
  readsRepo,
  type ShownCard,
  withAnswers,
} from "../board/board-view.ts"
import type {
  SprintClose,
  SprintCreate,
  SprintDelete,
  SprintEnd,
  SprintFields,
  SprintWrite,
} from "../board/writes.ts"
import { openEpicsQueryKey } from "../epics/epics-view.ts"
import { sentence } from "../format.ts"
import { type PanelIssue, panelIssue } from "../issue/panel-issue.ts"
import type { MissNotice } from "../issue/preview.ts"

/**
 * Under the organization's board key, so the board writes' sync stops and reloads the plans as it
 * does every board.
 */
export const everyPlanQueryKey = (org: string) => [...everyBoardQueryKey(org), "plan"] as const

export const planQueryKey = (org: string, board: string) =>
  [...everyPlanQueryKey(org), board] as const

/**
 * A board's sprint history (`BoardSprintList`), under the organization's board key like its plan,
 * so the board writes' sync stops a read of it in flight when a write starts and reads it again
 * when the last one ends, as it does the plans. A saved deletion or close reads it again too
 * (`storeSprintEnded`).
 */
export const historyQueryKey = (org: string, board: string) =>
  [...everyBoardQueryKey(org), "history", board] as const

/** How often the Plan page reads its plan and history again while it is settled. */
export const PLAN_REFRESH_MS = 60_000

/**
 * How each read of the Plan page refreshes, its plan's and its board's history's alike, so History
 * shows a close when the plan does: every minute, on focus, on reconnect, and when the page opens,
 * but not while the member drags or a write of the organization is pending (`settled` false), whose
 * end reads them again (`syncBoardsWithWrites`).
 */
const planPageRefresh = (settled: boolean) => ({
  refetchInterval: settled ? PLAN_REFRESH_MS : (false as const),
  refetchOnWindowFocus: settled,
  refetchOnReconnect: settled,
  refetchOnMount: settled,
})

/**
 * The Plan page's reads of `board`, which `read` makes: its plan, and the board's sprint history,
 * which History shows and which tells a close from a deletion. Both refresh alike
 * (`planPageRefresh`).
 */
export const planPageReads = <P, H>(
  org: string,
  board: string,
  settled: boolean,
  read: { readonly plan: () => Promise<P>; readonly history: () => Promise<H> },
) => ({
  plan: { queryKey: planQueryKey(org, board), queryFn: read.plan, ...planPageRefresh(settled) },
  history: {
    queryKey: historyQueryKey(org, board),
    queryFn: read.history,
    ...planPageRefresh(settled),
  },
})

/**
 * The open epics an issue's epic picker offers while it is open (`GET /api/epics/open`), which
 * `read` makes. It refreshes as the Plan page's reads do (`planPageRefresh`), so the epic the
 * picker checks keeps the title the issue's plan shows, and reads nothing while a write of the
 * organization is pending (`settled` false), not even a first read, but waits for the write's end
 * (`enabled`).
 */
export const openEpicsRead = <E>(org: string, settled: boolean, read: () => Promise<E>) => ({
  queryKey: openEpicsQueryKey(org),
  queryFn: read,
  enabled: settled,
  ...planPageRefresh(settled),
})

/** The mutation key of an organization's placements, which are board writes. */
export const placeMutationKey = (org: string) => [...boardWriteKey(org), "place"] as const

/** The mutation key of an organization's sprint writes, which are board writes. */
export const sprintMutationKey = (org: string) => [...boardWriteKey(org), "sprint"] as const

/**
 * The scope that sends an organization's placements one at a time, in the order the member made
 * them, however the address spells its name.
 */
export const placeScope = (org: string) => ({ id: placeMutationKey(org).join(":") })

/** A plan as a page shows it, with the new issues on their way among its items. */
export type ShownPlan = Omit<Plan, "items"> & {
  readonly items: ReadonlyArray<ShownCard>
  /**
   * The sprints whose count in `unlisted` is only how many of their issues the plan leaves out at
   * least, which the page cannot count until the plan reads itself again: as `project` counts them,
   * once a close on its way may roll more into one, or a save on its way or an answer stored makes
   * the read's count of one unsure.
   */
  readonly undercounted?: ReadonlyArray<number>
}

/**
 * An issue a plan's read counted without naming it, or did not count since it had no plan then,
 * which an answer stored since moved: by its identity, with the sprint the read counted it in, or
 * none.
 */
export type UnnamedIssue = {
  readonly repoId: number
  readonly number: number
  readonly sprint: number | null
}

/**
 * The issues a saved close rolled into `sprint` without naming them, which a plan read before it
 * counts among those it leaves out (`unlisted`): how many (`count`); the issues none of them, by
 * identity (`noneOf`, `identityOf`): those the close named and those the member made since; and how
 * many list changes an issue has at least once the close moved it, by the plan the page knew of it
 * before (`least`, by identity, 1 for any other, since a plan of a sprint from before list changes
 * were counted starts at none): one more than then for one in the closed sprint, two more for one
 * elsewhere, into that sprint and out, and two for one without a plan. Each list change a write of
 * the member's made since adds one; `left` names the issues one of them moved out of `sprint`, and
 * `outside` those one of them found elsewhere before any took them out, which someone else did
 * then, if they are of the rollover, in one more change.
 */
export type RolledUnnamed = {
  readonly sprint: number
  readonly count: number
  readonly noneOf: ReadonlyArray<string>
  readonly least: Readonly<Record<string, number>>
  readonly left: ReadonlyArray<string>
  readonly outside: ReadonlyArray<string>
}

/**
 * `rolled` once a write of the member's moved the issue `id` from the sprint `from` to `to` since
 * its close: it has one list change more, it left the close's rollover when `from` is that, and it
 * was outside it, by no change of the member's, when `from` is another.
 */
export const movedByMember = (
  rolled: RolledUnnamed,
  id: string,
  from: number | null,
  to: number | null,
): RolledUnnamed => ({
  ...rolled,
  least: { ...rolled.least, [id]: (rolled.least[id] ?? 1) + 1 },
  left: from === rolled.sprint && to !== rolled.sprint ? [...rolled.left, id] : rolled.left,
  outside:
    from !== rolled.sprint && !rolled.left.includes(id) && !rolled.outside.includes(id)
      ? [...rolled.outside, id]
      : rolled.outside,
})

/** `plan` with each record of a saved close's issues rolled over unnamed as `edit` leaves it. */
export const editRolled = (
  plan: CachedPlan,
  edit: (rolled: RolledUnnamed) => RolledUnnamed,
): CachedPlan =>
  plan.rolledUnnamed === undefined ? plan : { ...plan, rolledUnnamed: plan.rolledUnnamed.map(edit) }

/**
 * A plan as the cache holds it: the server's answer, with its counts (`unlisted`), the issues that
 * answers stored since took off its items under every name (`takenOff`), each with its own plan
 * then, at most once each, which the views count in their sprints (`withLeftCounted`), and the
 * issues answers moved since that its read counted without naming them, or did not count (`unnamed`,
 * `withUnnamed`, `storeSprintEnded`), which the views count where their plans have them now. A read of the plan has neither, and its
 * counts count them.
 */
export type CachedPlan = Plan & {
  readonly takenOff?: ReadonlyArray<BoardCard>
  readonly unnamed?: ReadonlyArray<UnnamedIssue>
  /** Each saved close's issues it rolled over without naming them, of each close apart. */
  readonly rolledUnnamed?: ReadonlyArray<RolledUnnamed>
}

/** An issue with a plan, which has a place in the organization's one order. */
type PlannedItem = ShownCard & { readonly plan: CardPlan }

/** A sprint of the board, and the issues the plan lists in it in plan order. */
export type SprintList = {
  readonly sprint: Sprint
  readonly items: ReadonlyArray<PlannedItem>
  /**
   * How many of its issues the plan leaves out (`Plan.unlisted`), which the page only counts; null
   * when the page cannot count them until the plan reads itself again, as the plan says by leaving
   * the sprint out of `unlisted`.
   */
  readonly unlisted: number | null
  /**
   * How many of its issues the plan leaves out at least: `unlisted` when the page counts them, else
   * those the page knows of (`ShownPlan.undercounted`).
   */
  readonly leastUnlisted: number
}

/** The Plan page's lists. */
export type PlanLists = {
  /** The board's active sprint, when it has one. */
  readonly active: SprintList | null
  /** The board's planned sprints, by first day. */
  readonly planned: ReadonlyArray<SprintList>
  /** Planned issues outside a sprint, in plan order. */
  readonly backlog: ReadonlyArray<PlannedItem>
  /** Open issues without a plan, most recently created first. */
  readonly fresh: ReadonlyArray<ShownCard>
  /** Issues in a planned or active sprint of another board; the page shows only the count. */
  readonly elsewhere: number
}

/** The list of a sprint on the page. */
export type SprintListId = `sprint:${number}`

/** Which list an issue is in; the page names `fresh` New. */
export type PlanListId = "backlog" | "fresh" | SprintListId

export const sprintListId = (sprint: number): SprintListId => `sprint:${sprint}`

/** The sprint whose list `list` is, or null for the backlog and New. */
export const listSprint = (list: PlanListId): number | null =>
  list === "backlog" || list === "fresh" ? null : Number(list.slice("sprint:".length))

/**
 * Whether a sprint is on its way to the server, which has not given it an id yet: it shows under
 * an id below 0, takes no issues, and cannot change until the server answers.
 */
export const isNewSprint = (id: number) => id < 0

/** The order the server answers a board's sprints in: the active one first, then by first day. */
export const compareSprints = (a: Sprint, b: Sprint) =>
  Number(a.state !== "active") - Number(b.state !== "active") ||
  a.startsOn.localeCompare(b.startsOn) ||
  // A sprint on its way gets an id after every other.
  (isNewSprint(a.id) ? 2 ** 52 - a.id : a.id) - (isNewSprint(b.id) ? 2 ** 52 - b.id : b.id)

const isPlanned = (item: ShownCard): item is PlannedItem => item.plan !== null

const ranked = (item: PlannedItem): RankedKey => ({ key: item.key, rank: item.plan.rank })

/** The issues of a list in plan order: a sprint's, or the backlog's for null. */
const listOf = (items: ReadonlyArray<ShownCard>, sprint: number | null) =>
  items.filter((item): item is PlannedItem => item.plan?.sprint === sprint).sort(compareCardOrder)

/**
 * Splits the items into lists: a plan without a sprint is in the backlog, one in a sprint of the
 * board in that sprint's list, and one in a sprint of another board in none, which `elsewhere`
 * counts.
 */
export const planLists = (
  plan: Pick<ShownPlan, "items" | "sprints" | "unlisted" | "undercounted">,
): PlanLists => {
  const sprints = [...plan.sprints].sort(compareSprints).map(
    (sprint): SprintList => ({
      sprint,
      items: listOf(plan.items, sprint.id),
      unlisted: plan.undercounted?.includes(sprint.id) ? null : (plan.unlisted[sprint.id] ?? null),
      leastUnlisted: plan.unlisted[sprint.id] ?? 0,
    }),
  )
  const shown = new Set(plan.sprints.map((sprint) => sprint.id))
  return {
    active: sprints.find((list) => list.sprint.state === "active") ?? null,
    planned: sprints.filter((list) => list.sprint.state === "planned"),
    backlog: listOf(plan.items, null),
    fresh: plan.items.filter((item) => item.plan === null).sort(compareCardOrder),
    elsewhere: plan.items.filter(
      (item) => item.plan?.sprint != null && !shown.has(item.plan.sprint),
    ).length,
  }
}

/** The sprint lists of `lists`, the active one first, as the page shows them. */
export const sprintLists = (lists: PlanLists): ReadonlyArray<SprintList> =>
  lists.active === null ? lists.planned : [lists.active, ...lists.planned]

/**
 * How many issues the sprint `id` holds, listed or not, as the page shows it: null when it cannot
 * count those the plan leaves out (`SprintList.unlisted`), and none when the page lists no sprint
 * `id`.
 */
export const sprintIssues = (lists: PlanLists | undefined, id: number) => {
  const list = lists && sprintLists(lists).find((each) => each.sprint.id === id)
  if (list === undefined) return 0
  return list.unlisted === null ? null : list.items.length + list.unlisted
}

/**
 * How many issues a sprint holds at least, as the page shows it: those it lists, and those it knows
 * the plan leaves out (`SprintList.leastUnlisted`).
 */
const holdsAtLeast = ({ items, leastUnlisted }: Pick<SprintList, "items" | "leastUnlisted">) =>
  items.length + leastUnlisted

/** Whether the page knows the sprint `id` is full (`holdsAtLeast`); false when it lists none. */
export const knownFull = (lists: PlanLists, id: number) => {
  const list = sprintLists(lists).find((each) => each.sprint.id === id)
  return list !== undefined && holdsAtLeast(list) >= MAX_SPRINT_ISSUES
}

/**
 * What a sprint the page knows is full says in its drop area: the issues it lists, and those it
 * knows it leaves out, reach the most a sprint holds (`MAX_SPRINT_ISSUES`), so an issue must leave
 * before another can join. Its own issues still move within it. Undefined for any other sprint.
 */
export const sprintFullNote = ({
  sprint,
  items,
  leastUnlisted,
}: Pick<SprintList, "sprint" | "items" | "leastUnlisted">) =>
  holdsAtLeast({ items, leastUnlisted }) >= MAX_SPRINT_ISSUES
    ? `${sprint.name} is full: a sprint holds at most ${MAX_SPRINT_ISSUES} issues, so an issue must leave it before another can join.`
    : undefined

/** The id `previewSection` gives a list, which focus returns to after a preview. */
export const planSectionId = (list: PlanListId) =>
  list === "fresh" ? "new" : list === "backlog" ? "backlog" : `sprint-${listSprint(list)}`

/** A list in a sentence: the backlog, or its sprint's name, or "a sprint" for one that is gone. */
export const listName = (
  sprints: ReadonlyArray<Pick<Sprint, "id" | "name">>,
  sprint: number | null,
) =>
  sprint === null ? "the backlog" : (sprints.find((each) => each.id === sprint)?.name ?? "a sprint")

/**
 * The end of another list that a menu or a preview moves an issue to: the bottom of a sprint,
 * after the work it holds, and the top of the backlog, where work that leaves a sprint comes next.
 */
export const moveEnd = (toSprint: number | null): BacklogEnd =>
  toSprint === null ? "top" : "bottom"

/**
 * What tells apart in a menu each of `sprints` that shares its name with another: its days, as its
 * header shows them, after its place among those that share the days too, in the order given, which
 * is the page's, so a hint cut short keeps what tells it apart. A sprint whose name is its own needs
 * none, and a sprint on its way counts for none, since no menu offers it.
 */
export const sprintHints = (
  sprints: ReadonlyArray<Pick<Sprint, "id" | "name" | "startsOn" | "endsOn">>,
  today: string,
): ReadonlyMap<number, string> => {
  const hints = new Map<number, string>()
  const offered = sprints.filter((sprint) => !isNewSprint(sprint.id))
  for (const sprint of offered) {
    const named = offered.filter((other) => other.name === sprint.name)
    if (named.length === 1) continue
    const days = dayRange(sprint, today)
    const sameDays = named.filter((other) => dayRange(other, today) === days)
    hints.set(
      sprint.id,
      sameDays.length === 1
        ? days
        : `${sameDays.indexOf(sprint) + 1} of ${sameDays.length} · ${days}`,
    )
  }
  return hints
}

/** A sprint a row's menu moves its issue to, with what tells it apart (`sprintHints`). */
export type RowSprint = Pick<Sprint, "id" | "name"> & { readonly hint: string | null }

/** Where a row's menu puts its issue: an end of a list, `toSprint`'s or the backlog's. */
export type RowMove = {
  /**
   * The move by where it goes, which no other of the menu shares, and which stays the same while
   * the menu is open, as a sprint renamed meanwhile keeps its id: never its label, since two
   * sprints may share a name.
   */
  readonly key: string
  readonly toSprint: number | null
  readonly end: BacklogEnd
  readonly label: string
  readonly hint: string | null
  readonly icon: "top" | "bottom" | "backlog" | "sprint"
}

/** Whether a row is the first or the last of its list, where a move to that end does nothing. */
export type RowEdges = { readonly first: boolean; readonly last: boolean }

/**
 * The moves a row's menu offers its issue in `list`: to the ends of its own list where it is not
 * already (`edges`), and to the other lists, a sprint's bottom or the backlog's top (`moveEnd`). A
 * New issue goes to either end of the backlog, or to a sprint. A sprint on its way takes no issue
 * until the server gives it an id.
 */
export const rowMoves = (
  list: PlanListId,
  edges: RowEdges,
  sprints: ReadonlyArray<RowSprint>,
): ReadonlyArray<RowMove> => {
  const from = listSprint(list)
  const move = (
    toSprint: number | null,
    end: BacklogEnd,
    label: string,
    icon: RowMove["icon"],
    hint: string | null = null,
  ): RowMove => ({ key: `${toSprint ?? "backlog"}:${end}`, toSprint, end, label, hint, icon })
  const toSprints = sprints
    .filter((sprint) => !isNewSprint(sprint.id) && (list === "fresh" || sprint.id !== from))
    .map((sprint) =>
      move(
        sprint.id,
        moveEnd(sprint.id),
        `${list === "fresh" ? "Add" : "Move"} to ${sprint.name}`,
        "sprint",
        sprint.hint,
      ),
    )
  if (list === "fresh") {
    return [
      move(null, "top", "Add to top of backlog", "top"),
      move(null, "bottom", "Add to bottom of backlog", "bottom"),
      ...toSprints,
    ]
  }
  return [
    ...(edges.first ? [] : [move(from, "top", "Move to top", "top")]),
    ...(edges.last ? [] : [move(from, "bottom", "Move to bottom", "bottom")]),
    ...(from === null ? [] : [move(null, moveEnd(null), "Move to top of backlog", "backlog")]),
    ...toSprints,
  ]
}

/** The issues of the list `list`, in the order the page shows them; none for a list it lacks. */
export const listItems = (lists: PlanLists, list: PlanListId): ReadonlyArray<ShownCard> =>
  list === "backlog" || list === "fresh"
    ? lists[list]
    : (sprintLists(lists).find((each) => sprintListId(each.sprint.id) === list)?.items ?? [])

/**
 * Where `dragged` lands among the other keys of a list when dropped on `overKey`, as a sortable
 * list shows it: in the place of the key it is over. Dropped on the list itself, it keeps the
 * place it was shown in, or goes to the end when the list does not show it.
 */
export const dropIndex = (
  keys: ReadonlyArray<string>,
  dragged: string,
  overKey: string | null,
): number => {
  const over = overKey === null ? -1 : keys.indexOf(overKey)
  if (over !== -1) return over
  const from = keys.indexOf(dragged)
  return from === -1 ? keys.length : from
}

/** The row Tab stops at in a list: the one focused last, while the list shows it, or the first. */
export const tabStop = (keys: ReadonlyArray<string>, last: string | null): string | undefined =>
  last !== null && keys.includes(last) ? last : keys[0]

/** Where a row is on screen, as far as a drop needs it. */
type RowBox = { readonly top: number; readonly height: number }

/**
 * Where an issue enters another list's rows when dragged over `over`, the row at `overIndex`:
 * after it when the dragged row's top is below its middle, before it otherwise.
 */
export const enteringIndex = (dragged: RowBox, over: RowBox, overIndex: number): number =>
  overIndex + (dragged.top > over.top + over.height / 2 ? 1 : 0)

/**
 * The row of the sprints and the backlog that a New issue's first keyboard move goes to, beside
 * where its row started: the first row whose middle is below the row's top, or `rows.length`, after
 * the last row.
 */
export const enteringRow = (rows: ReadonlyArray<RowBox>, dragged: RowBox): number => {
  const index = rows.findIndex((row) => enteringIndex(dragged, row, 0) === 0)
  return index === -1 ? rows.length : index
}

/** The keys shown directly above and below a drop at `index` of `list`, without the dragged one. */
export const dropNeighbours = (
  list: ReadonlyArray<{ readonly key: string }>,
  dragged: string,
  index: number,
): { readonly afterKey: string | null; readonly beforeKey: string | null } => {
  const others = list.filter((item) => item.key !== dragged)
  const at = Math.min(Math.max(index, 0), others.length)
  return { afterKey: others[at - 1]?.key ?? null, beforeKey: others[at]?.key ?? null }
}

/** Where an issue goes in its target list: between the issues directly around it. */
export type PlannedPlace = {
  readonly key: string
  readonly afterKey: string | null
  readonly beforeKey: string | null
}

/** An end of a list, where a row's menu or a preview puts its issue. */
export type BacklogEnd = "top" | "bottom"

/**
 * The issue a member picked up to place, as the plan showed it then: by its key, which names it to
 * the member, and its identity, which a placement must still find under that key when it is made
 * (`planPlacement`), since a refresh meanwhile may give the key to another issue.
 */
export type PickedIssue = Pick<PlanItem, "key" | "repo" | "repoId" | "number">

/**
 * The pick once the member presses `key`, or a drag of it starts, while the plan lists `listed`
 * under that key: the one already made of that key, or else the issue as listed now, which the drag
 * shows and names, and none for a new issue on its way. A read before the drag starts or during it
 * may list another repository's issue under the key. A press that never starts a drag, and a drag
 * that ends, let the pick go.
 */
export const pickIssue = (
  picked: BoardCard | null,
  key: string,
  listed: ShownCard | undefined,
): BoardCard | null =>
  picked?.key === key ? picked : listed !== undefined && isAnswered(listed) ? listed : null

/**
 * A member's placement of the issue `key` in a list, `toSprint`'s or the backlog for null, with its
 * place as the request carries it: between the issues shown directly around a drop, or at an end
 * of the list, which the server finds on the board's plan when the placement comes.
 */
export type Placement = {
  readonly key: string
  readonly toSprint: number | null
  readonly target: BacklogPlace
}

/**
 * Where a drop with `neighbours` puts an issue: between them, or at the end of the list it was
 * dropped at, the top with nothing above it and the bottom with nothing below it, as in an empty
 * list. The server finds an end when the placement comes, so it rests on no issue's place, and
 * the page hides no issue that could sit above or below it there: the server finds an end among
 * the issues the plan lists.
 */
export const dropPlace = ({
  afterKey,
  beforeKey,
}: {
  readonly afterKey: string | null
  readonly beforeKey: string | null
}): BacklogPlace =>
  afterKey !== null && beforeKey !== null
    ? { _tag: "Between", afterKey, beforeKey }
    : { _tag: "End", end: afterKey === null && beforeKey !== null ? "top" : "bottom" }

/** The plan with `change` made to the item `key`; the plan itself when it does not list it. */
export const replaceItem = <P extends ShownPlan>(
  plan: P,
  key: string,
  change: (item: P["items"][number]) => P["items"][number],
): P =>
  plan.items.some((item) => item.key === key)
    ? { ...plan, items: plan.items.map((item) => (item.key === key ? change(item) : item)) }
    : plan

const withItemPlan = <P extends ShownPlan>(plan: P, key: string, itemPlan: CardPlan | null): P =>
  replaceItem(plan, key, (item) => ({ ...item, plan: itemPlan }))

/** How a placement finds an issue it names as a neighbour, by key. */
type FindIssue = (key: string) => ShownCard | undefined

/**
 * The issue's plan after a placement in the list of `toSprint`, ranked by `optimisticRank` among
 * the plans the page has, with the neighbours it names as `find` has them. Undefined when the
 * placement does not fit `plan`, as the server then answers 409: an issue the plan does not list,
 * a neighbour outside the target list, or no rank that fits. As the server, it takes a neighbour
 * that is closed only in a sprint, and only when the plan lists it (`listedSince`). A neighbour
 * `find` has under another name than the plan lists its issue by, as from before its repository's
 * rename, stands in for the plan's entry.
 */
const placedItemPlan = (
  plan: ShownPlan,
  place: PlannedPlace,
  toSprint: number | null,
  find: FindIssue,
  moved: ShownCard | undefined = plan.items.find((item) => item.key === place.key),
): CardPlan | undefined => {
  if (moved === undefined) return undefined
  const neighbour = (key: string | null) => {
    if (key === null) return null
    const item = key === place.key ? undefined : find(key)
    return item !== undefined &&
      isPlanned(item) &&
      item.plan.sprint === toSprint &&
      (item.state === "open" || (toSprint !== null && listedSince(item, plan.closedSince)))
      ? item
      : undefined
  }
  const after = neighbour(place.afterKey)
  const before = neighbour(place.beforeKey)
  if (after === undefined || before === undefined) return undefined
  const named = [after, before].filter((each) => each !== null && isAnswered(each))
  const standsIn = (item: PlannedItem) =>
    isAnswered(item) && named.some((each) => each.key !== item.key && sameIssue(each, item))
  const others = plan.items
    .filter(isPlanned)
    .filter((item) => item.key !== place.key && !standsIn(item))
  const rank = optimisticRank(rankOrder(others.map(ranked)), {
    after: after === null ? null : ranked(after),
    before: before === null ? null : ranked(before),
    current: moved.plan?.rank ?? null,
  })
  if (rank === undefined) return undefined
  return {
    rank,
    ...listMoved(planList(moved.plan), toSprint),
    points: moved.plan?.points ?? null,
    epic: moved.plan?.epic ?? null,
    revision: (moved.plan?.revision ?? 0) + 1,
  }
}

/**
 * Whether a placement can name `sprint` on `plan`: a planned or active sprint of its board that the
 * server has given an id, or null for the backlog.
 */
export const takesPlacement = (plan: Pick<ShownPlan, "sprints">, sprint: number | null) =>
  sprint === null ||
  (!isNewSprint(sprint) &&
    plan.sprints.some((each) => each.id === sprint && each.state !== "closed"))

/**
 * The neighbours a placement names in `plan`: an end of its target list without the issue itself,
 * or the issues the member saw around a drop, as `find` has them, which looks them up in `plan`
 * unless given. Undefined when the placement does not fit `plan`, as when a neighbour went back to
 * New because a placement made before it failed, or its sprint is gone or still on its way.
 */
export const resolvePlace = (
  plan: ShownPlan,
  { key, toSprint, target }: Placement,
  find: FindIssue = (named) => plan.items.find((item) => item.key === named),
  moved?: ShownCard,
): PlannedPlace | undefined => {
  if (!takesPlacement(plan, toSprint)) return undefined
  const others = () => listOf(plan.items, toSprint).filter((item) => item.key !== key)
  const place =
    target._tag === "Between"
      ? { key, afterKey: target.afterKey, beforeKey: target.beforeKey }
      : target.end === "top"
        ? { key, afterKey: null, beforeKey: others()[0]?.key ?? null }
        : { key, afterKey: others().at(-1)?.key ?? null, beforeKey: null }
  return placedItemPlan(plan, place, toSprint, find, moved) === undefined ? undefined : place
}

/** The plan with the server's answer to a placement, or a placement's plan, by key. */
export const placedPlan = <P extends ShownPlan>(
  plan: P,
  result: Pick<PlanResult, "key" | "plan">,
): P => withItemPlan(plan, result.key, result.plan)

/**
 * Whether the plan lists `card` as a board move or new issue answers it: the plan lists the open
 * issues of its board's repositories whose read did not fail, and the closed ones of its planned
 * and active sprints closed within the window of its read (`listedSince`).
 */
export const listsCard = (plan: ShownPlan, card: ShownCard) =>
  readsRepo(plan, card.repo) && listsInWindow(plan, card)

/**
 * Whether the plan lists `card` of a repository it reads: open, or closed in one of its planned
 * and active sprints within the window of its read (`listedSince`).
 */
export const listsInWindow = (plan: ShownPlan, card: ShownCard) =>
  card.state !== "closed" ||
  (card.plan?.sprint != null &&
    plan.sprints.some((sprint) => sprint.id === card.plan?.sprint) &&
    listedSince(card, plan.closedSince))

/**
 * The plan with each of `cards`, by key, as a board move or new issue answered it, or for a move
 * on its way will answer it, so a placement queued behind the write takes its neighbours from the
 * order as the server stored it: listed where the plan lists it (`listsCard`), whether or not it
 * did before, and left out otherwise, as when it was closed. The plan itself when nothing changes.
 */
export const withBoardCards = <P extends ShownPlan>(
  plan: P,
  cards: ReadonlyMap<string, P["items"][number]>,
): P => {
  const items = withAnswers(plan.items, cards, (card) => listsCard(plan, card))
  return items === plan.items ? plan : { ...plan, items }
}

/** The plan with a card as a board move or new issue answered it (`withBoardCards`). */
export const withBoardCard = <P extends ShownPlan>(plan: P, card: P["items"][number]): P =>
  withBoardCards(plan, new Map([[card.key, card]]))

/**
 * `plan` with each issue of `left` that it lists under no name (`sameIssue`) counted among the
 * issues its sprint holds that the plan leaves out (`unlisted`), while the issue's own plan
 * (`planOf`) has it in a sprint the plan counts: the server counts every issue of a sprint that is
 * no item. An issue leaves a plan's items under its key once its repository took another name, once
 * another repository's issue took its key, and once the plan no longer lists it, so `planOf`
 * answers by the issue's identity, never by its key. `plan` itself when none counts.
 */
export const withLeftCounted = <P extends ShownPlan>(
  plan: P,
  left: Iterable<BoardCard>,
  planOf: (issue: BoardCard) => CardPlan | null | undefined,
): P => {
  let unlisted: Record<string, number> | undefined
  const listed = new Set(
    plan.items.flatMap(({ repoId, number }) => (repoId === null ? [] : [`${repoId}#${number}`])),
  )
  for (const issue of left) {
    const sprint = planOf(issue)?.sprint
    if (sprint == null || !Object.hasOwn(plan.unlisted, sprint)) continue
    if (issue.repoId !== null && listed.has(`${issue.repoId}#${issue.number}`)) continue
    unlisted ??= { ...plan.unlisted }
    unlisted[sprint] = (unlisted[sprint] ?? 0) + 1
  }
  return unlisted === undefined ? plan : { ...plan, unlisted }
}

/**
 * `plan`, a cached plan with an answer stored, with the issues of `before`, its items before, that
 * it lists under no name now (`sameIssue`) kept among those taken off it (`CachedPlan.takenOff`),
 * each with the later of the plan it had and its own plan now (`planOf`, `laterPlan`), in place of
 * what it kept of them before, so an answer older than one stored before lowers none; and without
 * one it lists again. So an issue an answer takes off counts once in its sprint, however often it
 * leaves and comes back, by its plan now (`withUnlistedOff`). `plan` itself when it keeps none.
 */
export const withTakenOff = (
  plan: CachedPlan,
  before: ReadonlyArray<BoardCard>,
  planOf: (issue: BoardCard) => CardPlan | null,
): CachedPlan => {
  const listed = (issue: BoardCard) => plan.items.some((each) => sameIssue(each, issue))
  const left = before.filter((issue) => !listed(issue))
  const earlier = (plan.takenOff ?? []).filter(
    (issue) => !listed(issue) && !left.some((each) => sameIssue(each, issue)),
  )
  if (left.length === 0 && earlier.length === 0) {
    if (plan.takenOff === undefined) return plan
    const { takenOff: _, ...listing } = plan
    return listing
  }
  const takenOff = [...earlier, ...left].map((issue) => {
    const now = planOf(issue)
    return laterPlan(issue.plan, now) ? issue : { ...issue, plan: now }
  })
  return { ...plan, takenOff }
}

/**
 * `plan`, a cached plan, with `issue`, which an answer stored since moves from the plan `before`
 * had, kept among the issues its read counted without naming them (`CachedPlan.unnamed`), with the
 * sprint `before` had it in, or none when it had no plan: the read listed none of its repository's
 * issues (`Plan.readRepos`), and the plan names it nowhere, its items and `takenOff` among them. The
 * read counted it there then, so an issue kept before keeps the sprint it was kept with. `plan`
 * itself for any other issue, and for one that moves to or from none of the plan's sprints.
 */
export const withUnnamed = (
  plan: CachedPlan,
  issue: { readonly repoId: number; readonly number: number },
  before: CardPlan | null,
  after: CardPlan | null,
): CachedPlan => {
  const counts = (on: CardPlan | null) =>
    on?.sprint != null && Object.hasOwn(plan.unlisted, on.sprint)
  if (!counts(before) && !counts(after)) return plan
  if (plan.readRepos.some(({ repoId }) => repoId === issue.repoId)) return plan
  const names = (each: IssueIdentity) => sameIssue(each, issue)
  if (plan.items.some(names) || plan.takenOff?.some(names) === true) return plan
  if (plan.unnamed?.some(names) === true) return plan
  const kept = { repoId: issue.repoId, number: issue.number, sprint: before?.sprint ?? null }
  return { ...plan, unnamed: [...(plan.unnamed ?? []), kept] }
}

/** The issue a preview shows, and where the page lists it. */
export type PlanPreview = {
  readonly issue: PanelIssue
  /** An issue the server answered: a new issue on its way has no preview. */
  readonly item: PlanItem
  readonly list: PlanListId
  /** Its place in the list, from 0. */
  readonly index: number
  /** How many issues the list holds. */
  readonly count: number
}

/** `owner/repo#number` of an item, as its row and `?item=` write it. */
export const planItemRef = (org: string, item: Pick<ShownCard, "repo" | "number">) =>
  `${org}/${item.repo}#${item.number}`

/** The lists a preview finds its issue in. */
const previewLists = (lists: PlanLists): ReadonlyArray<PlanListId> => [
  ...sprintLists(lists).map((each) => sprintListId(each.sprint.id)),
  "backlog",
  "fresh",
]

/**
 * The preview of `ref` among the lists of `org`'s plan, matching without regard to case. A preview
 * a row opened is of that row's repository, `repoId`: a read after another repository took the
 * name lists another issue under `ref`, and a read after its repository was renamed lists it under
 * the new name only, where the preview finds it by that id and `ref`'s number.
 */
export const findPlanPreview = (
  org: string,
  lists: PlanLists,
  ref: string,
  repoId?: number,
): PlanPreview | undefined => {
  const wanted = ref.toLowerCase()
  const number = Number(wanted.slice(wanted.lastIndexOf("#") + 1))
  const found = (matches: (item: PlanItem) => boolean) => {
    for (const list of previewLists(lists)) {
      const items = listItems(lists, list)
      const index = items.findIndex((item) => isAnswered(item) && matches(item))
      const item = items[index]
      if (item !== undefined && isAnswered(item)) {
        return {
          issue: panelIssue(`${org}/${item.repo}`, item.repoId, item.number, {
            kind: "issue",
            title: item.title,
            url: item.url,
            closed: item.state === "closed",
          }),
          item,
          list,
          index,
          count: items.length,
        }
      }
    }
    return undefined
  }
  return (
    found(
      (item) =>
        planItemRef(org, item).toLowerCase() === wanted &&
        (repoId === undefined || item.repoId === repoId),
    ) ??
    (repoId === undefined
      ? undefined
      : found((item) => item.repoId === repoId && item.number === number))
  )
}

/**
 * The notice that closes a preview of `ref`, which the plan does not list; null while a
 * repository failed to load, as the next read may list it.
 */
export const planPreviewMiss = (plan: ShownPlan, ref: string): MissNotice | null =>
  plan.failedRepos.length > 0
    ? null
    : {
        title: `${ref} is not in this plan`,
        detail:
          "It may be closed, a pull request, in another board's sprint, or in a repository the board does not show.",
      }

/** The estimates a member picks with one press: a planning-poker deck, ending at `MAX_POINTS`. */
export const COMMON_POINTS = [0, 1, 2, 3, 5, 8, 13, 20, 40, MAX_POINTS] as const

/** How many common estimates a row of the picker holds. */
export const POINTS_COLUMNS = 5

/** An estimate in words. */
export const pointsLabel = (points: number) => (points === 1 ? "1 point" : `${points} points`)

/**
 * How far an estimate got: on its way, saved by the server, not saved, or ended in a way that does
 * not tell whether it was saved (`failedRequestAs`).
 */
export type EstimateOutcome = "saving" | "saved" | "failed" | "unknown"

/** How the latest estimate of an issue went: the points it sets, and how far it got. */
export type EstimateNews = { readonly points: number | null; readonly outcome: EstimateOutcome }

/**
 * What an issue's preview says to a screen reader about the latest estimate of the issue (`news`),
 * while the preview shows the issue's estimate as `shown`: that it is saving, the points once
 * saved, that it was not saved, or that it could not be confirmed until the issue shows its points,
 * which a read of the plan then found saved. A saved estimate goes unsaid once the issue shows
 * another, as after someone else changed it.
 */
export const estimateSaid = (news: EstimateNews | undefined, shown: number | null) =>
  news === undefined || (news.outcome === "saved" && news.points !== shown)
    ? ""
    : news.outcome === "saving"
      ? "Saving the estimate"
      : news.outcome === "failed"
        ? "Estimate not saved"
        : news.outcome === "unknown" && news.points !== shown
          ? "Estimate could not be confirmed"
          : news.points === null
            ? "Estimate cleared"
            : `${pointsLabel(news.points)} saved`

/**
 * `news`, by issue identity (`identityKey`), as `plan` shows its issues: an estimate whose end the
 * page could not tell is saved once the plan shows its issue with its points, and a saved estimate
 * goes once the plan shows its issue without them, since someone else changed the estimate since,
 * so the member's save is not said again if the estimate comes back to its points. An issue that
 * took the name of the estimated one says nothing of it. The same map when nothing changes, so a
 * page that keeps it sees no change.
 */
export const newsAsRead = (
  news: ReadonlyMap<IdentityKey, EstimateNews>,
  plan: ShownPlan,
): ReadonlyMap<IdentityKey, EstimateNews> => {
  const shown = new Map(
    plan.items.flatMap((item) =>
      isAnswered(item) ? [[identityKey(plan.org, item), item.plan?.points ?? null] as const] : [],
    ),
  )
  const changed = [...news].filter(
    ([key, each]) =>
      shown.has(key) &&
      ((each.outcome === "saved" && shown.get(key) !== each.points) ||
        (each.outcome === "unknown" && shown.get(key) === each.points)),
  )
  if (changed.length === 0) return news
  const read = new Map(news)
  for (const [key, each] of changed) {
    if (each.outcome === "saved") read.delete(key)
    else read.set(key, { ...each, outcome: "saved" })
  }
  return read
}

/**
 * The estimate a member typed, as typed: a whole number from 0 to `MAX_POINTS`, null for nothing,
 * which clears it, or undefined for anything else, such as 2.5, 101, -1, or letters. Spaces around
 * it do not count.
 */
export const parsePoints = (typed: string): number | null | undefined => {
  const text = typed.trim()
  if (text === "") return null
  if (!/^[0-9]+$/.test(text)) return undefined
  const points = Number(text)
  return points <= MAX_POINTS ? points : undefined
}

/**
 * What the picker does with an estimate the member chose, typed or picked, for an issue whose
 * estimate is `points`: for what is not an estimate, it stays open and sends nothing; for the
 * estimate the issue has, it closes and sends nothing; otherwise it sets the estimate, or clears it
 * for null.
 */
export type PointsChoice =
  | { readonly _tag: "Invalid" }
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Set"; readonly points: number | null }

/** The choice of `chosen`, as `parsePoints` reads it, for an issue whose estimate is `points`. */
export const pointsChoice = (
  chosen: number | null | undefined,
  points: number | null,
): PointsChoice =>
  chosen === undefined
    ? { _tag: "Invalid" }
    : chosen === points
      ? { _tag: "Unchanged" }
      : { _tag: "Set", points: chosen }

/** Where an arrow key moves focus in the picker from a common estimate. */
export type PointsStep =
  | { readonly to: "pick"; readonly index: number }
  /** The typed field above the estimates. */
  | { readonly to: "field" }
  /** Clear estimate, below the estimates. */
  | { readonly to: "clear" }

/**
 * Where `key` moves focus from the common estimate at `index`, in rows of `POINTS_COLUMNS`: left
 * and right along the estimates, up and down between rows, up from the first row to the typed
 * field, and down from the last row to Clear estimate when the issue has an estimate to clear.
 * Down from the last row stays there without one, as down from Clear does. Undefined for another
 * key, or at either end of the estimates.
 */
export const pointsStep = (
  index: number,
  key: string,
  clearable: boolean,
): PointsStep | undefined => {
  const count = COMMON_POINTS.length
  const pick = (next: number) =>
    next >= 0 && next < count ? ({ to: "pick", index: next } as const) : undefined
  if (key === "ArrowLeft") return pick(index - 1)
  if (key === "ArrowRight") return pick(index + 1)
  if (key === "Home") return pick(0)
  if (key === "End") return pick(count - 1)
  if (key === "ArrowUp")
    return index < POINTS_COLUMNS ? { to: "field" } : pick(index - POINTS_COLUMNS)
  if (key === "ArrowDown") {
    if (index + POINTS_COLUMNS < count) return pick(index + POINTS_COLUMNS)
    return clearable ? { to: "clear" } : pick(index)
  }
  return undefined
}

/** A sprint's listed issues and their points, done and in all, and those without an estimate. */
export const sprintProgress = (items: ReadonlyArray<ShownCard>) => {
  const done = items.filter((item) => item.state === "closed")
  const points = (some: ReadonlyArray<ShownCard>) =>
    some.reduce((sum, item) => sum + (item.plan?.points ?? 0), 0)
  return {
    issues: { done: done.length, total: items.length },
    points: { done: points(done), total: points(items) },
    unestimated: items.filter((item) => item.plan?.points == null).length,
  }
}

/**
 * How many listed issues a sprint's points leave out for having no estimate, such as "2 issues not
 * estimated", or null while it has none of them or counts no points, as with no issue estimated.
 */
export const unestimatedNote = ({ points, unestimated }: ReturnType<typeof sprintProgress>) =>
  points.total > 0 && unestimated > 0
    ? `${unestimated} ${unestimated === 1 ? "issue" : "issues"} not estimated`
    : null

/**
 * What the Plan page says of a sprint's points, such as "3 of 18 points, 2 issues not estimated",
 * or null while no issue has points, when progress counts issues alone.
 */
export const pointsProgress = (counts: ReturnType<typeof sprintProgress>) => {
  if (counts.points.total === 0) return null
  const note = unestimatedNote(counts)
  return `${counts.points.done} of ${pointsLabel(counts.points.total)}${note === null ? "" : `, ${note}`}`
}

const DAY_MS = 86_400_000

/** A calendar day as `YYYY-MM-DD`, or undefined for text that is not one, such as 2026-02-30. */
const dayNumber = (day: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined
  const time = Date.parse(`${day}T00:00:00Z`)
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day
    ? undefined
    : time / DAY_MS
}

const dayOf = (number: number) => new Date(number * DAY_MS).toISOString().slice(0, 10)

/** The browser's date at `time`, as `YYYY-MM-DD` in its own time zone. */
export const localDay = (time: number) => {
  const date = new Date(time)
  const pad = (part: number) => String(part).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Whole days from `today` to the sprint's last day: 0 on the last day, below 0 once it is over. */
export const daysLeft = (sprint: Pick<Sprint, "endsOn">, today: string) =>
  (dayNumber(sprint.endsOn) ?? 0) - (dayNumber(today) ?? 0)

/** How many days a sprint runs, its first and last day included. */
export const sprintDays = (sprint: Pick<Sprint, "startsOn" | "endsOn">) =>
  (dayNumber(sprint.endsOn) ?? 0) - (dayNumber(sprint.startsOn) ?? 0) + 1

const dayFormat = (withYear: boolean) =>
  new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
    timeZone: "UTC",
  })

/** A sprint's days as its header shows them, with the years only when not all are `today`'s. */
export const dayRange = (sprint: Pick<Sprint, "startsOn" | "endsOn">, today: string) => {
  const year = today.slice(0, 4)
  const withYear = sprint.startsOn.slice(0, 4) !== year || sprint.endsOn.slice(0, 4) !== year
  const format = dayFormat(withYear)
  const day = (text: string) => new Date(`${text}T00:00:00Z`)
  return format.formatRange(day(sprint.startsOn), day(sprint.endsOn))
}

/**
 * The first day of a sprint that has not come by `today`, as Start asks about it before it starts
 * the sprint early, with the year only when it is not `today`'s; undefined once that day has come.
 */
export const startsLater = (sprint: Pick<Sprint, "startsOn">, today: string) =>
  sprint.startsOn <= today
    ? undefined
    : dayFormat(sprint.startsOn.slice(0, 4) !== today.slice(0, 4)).format(
        new Date(`${sprint.startsOn}T00:00:00Z`),
      )

/** A sprint's days left in words, as its header shows them. */
export const daysLeftLabel = (sprint: Pick<Sprint, "startsOn" | "endsOn">, today: string) => {
  const toStart = (dayNumber(sprint.startsOn) ?? 0) - (dayNumber(today) ?? 0)
  const left = daysLeft(sprint, today)
  if (left < 0) return left === -1 ? "Ended yesterday" : `Ended ${-left} days ago`
  if (toStart > 0) return toStart === 1 ? "Starts tomorrow" : `Starts in ${toStart} days`
  return left === 0 ? "Last day" : left === 1 ? "1 day left" : `${left} days left`
}

/** A sprint's name and days as the dialog holds them, which may not be valid yet. */
export type SprintDraft = {
  readonly name: string
  readonly startsOn: string
  readonly endsOn: string
}

/** A new sprint lasts as long as the last open one, or two weeks. */
const DEFAULT_SPRINT_DAYS = 14

/**
 * The add dialog's defaults: the next number after the board's open sprints, from the day after
 * the last of them ends for as many days, or from `today` for 14 days when the board has none.
 */
export const nextSprintDraft = (sprints: ReadonlyArray<Sprint>, today: string): SprintDraft => {
  const open = sprints.filter((sprint) => sprint.state !== "closed")
  const last = open.reduce<Sprint | undefined>(
    (latest, sprint) => (latest === undefined || sprint.endsOn > latest.endsOn ? sprint : latest),
    undefined,
  )
  const start = last === undefined ? (dayNumber(today) ?? 0) : (dayNumber(last.endsOn) ?? 0) + 1
  const days = last === undefined ? DEFAULT_SPRINT_DAYS : sprintDays(last)
  const numbers = sprints.flatMap((sprint) => {
    const match = /^Sprint (\d+)$/.exec(sprint.name)
    return match === null ? [] : [Number(match[1])]
  })
  return {
    name: `Sprint ${Math.max(open.length, ...numbers) + 1}`,
    startsOn: dayOf(start),
    endsOn: dayOf(start + days - 1),
  }
}

/** What is wrong with a draft, by field, as the server would refuse it; none when it is valid. */
export const sprintDraftErrors = (draft: SprintDraft) => {
  const name = draft.name.trim()
  const start = dayNumber(draft.startsOn)
  const end = dayNumber(draft.endsOn)
  return {
    name:
      name === ""
        ? "Give the sprint a name."
        : name.length > MAX_SPRINT_NAME
          ? `Use at most ${MAX_SPRINT_NAME} characters.`
          : undefined,
    startsOn: start === undefined ? "Choose the first day." : undefined,
    endsOn:
      end === undefined
        ? "Choose the last day."
        : start !== undefined && end < start
          ? "The last day cannot come before the first."
          : undefined,
  }
}

/** A notice about a sprint write, as the toast shows it. */
export type SprintNotice = {
  readonly tone: "warning"
  readonly title: string
  readonly detail: string
  readonly key: string
}

/** Whether `sprint` has the name and days `fields`. */
const hasFields = (sprint: SprintFields, fields: SprintFields) =>
  sprint.name === fields.name &&
  sprint.startsOn === fields.startsOn &&
  sprint.endsOn === fields.endsOn

/**
 * The sprint of `sprints`, those of a read of a board's plan, that an add whose answer was lost
 * (`unconfirmedAdd`) was saved as: one with its name and days that the page did not know when the
 * member made the add (`known`), and that no other add of the member's was saved as (`taken`). A
 * sprint the page knew may have the same name and days, and one sprint shows one add saved.
 */
export const addedAs = (
  sprints: ReadonlyArray<Sprint>,
  add: Pick<SprintCreate, "fields" | "known">,
  taken: ReadonlySet<number>,
) =>
  sprints.find(
    (sprint) =>
      !add.known.includes(sprint.id) && !taken.has(sprint.id) && hasFields(sprint, add.fields),
  )

/** A sprint write that leaves the sprint open: an add, a save, or a start. */
export type SprintChange = Exclude<SprintWrite, SprintEnd>

/**
 * Whether a read of the plan made after a sprint write failed without saying it was not saved
 * (`failedRequestAs`) shows that the server saved it: it lists a sprint the add was saved as
 * (`addedAs`, beside the sprints the member's other adds were saved as, `taken`), the started one
 * active, or the changed one with the change's name and days at a later version than the change
 * named. A deletion or close takes the board's history too (`sprintEndAsRead`).
 */
export const savedAsRead = (
  error: Error,
  write: SprintChange,
  sprints: ReadonlyArray<Sprint>,
  taken: ReadonlySet<number>,
) => {
  if (failedRequestAs(error) !== "unknown") return false
  if (write._tag === "SprintCreate") return addedAs(sprints, write, taken) !== undefined
  const read = sprints.find((sprint) => sprint.id === write.sprint)
  switch (write._tag) {
    case "SprintStart":
      return read?.state === "active"
    case "SprintUpdate":
      return read !== undefined && read.version > write.version && hasFields(read, write.fields)
  }
}

/**
 * How a read of the plan settles a sprint write that failed without saying it was not saved: not
 * at all when it does not show it saved (`savedAsRead`); otherwise with the ids of the sprints the
 * member's adds were saved as (`taken`), and the sprint this add was saved as among them, so the
 * read settles no other add by it.
 */
export const settledAsRead = (
  error: Error,
  write: SprintChange,
  sprints: ReadonlyArray<Sprint>,
  taken: ReadonlySet<number>,
): ReadonlySet<number> | undefined => {
  if (!savedAsRead(error, write, sprints, taken)) return undefined
  const sprint = write._tag === "SprintCreate" ? addedAs(sprints, write, taken) : undefined
  return sprint === undefined ? taken : new Set([...taken, sprint.id])
}

/** A read's answer, with when the page sent it and when its answer came. */
export type DatedRead<A> = { readonly data: A } & ReadTimes

/**
 * What reads show became of `sprint`, which a deletion or close whose answer was lost named, so
 * whether it was saved. While `plan`, the board's plan as last read, lists the sprint, it is
 * `open`. Once it does not, the sprint was deleted or closed before the server read the plan, and
 * neither is ever undone, so `history`, the board's history, tells which only when the page sent it
 * after the plan's answer came; until then it is `unread`. It is `closed` when that history lists
 * the sprint, and `deleted` when it lists fewer closed sprints than the `MAX_SPRINT_HISTORY` latest
 * it holds, so it lists every one. Otherwise it is `undecided`: the sprint may be closed among older
 * ones, and a first day the page knew may have changed since.
 */
export const sprintEndAsRead = (
  sprint: number,
  plan: DatedRead<{ readonly sprints: ReadonlyArray<Pick<Sprint, "id">> }>,
  history: DatedRead<{ readonly closed: ReadonlyArray<Pick<Sprint, "id">> }> | undefined,
): "open" | "unread" | SprintEndOutcome => {
  if (plan.data.sprints.some((each) => each.id === sprint)) return "open"
  if (history === undefined || history.sentAt <= plan.landedAt) return "unread"
  if (history.data.closed.some((each) => each.id === sprint)) return "closed"
  return history.data.closed.length < MAX_SPRINT_HISTORY ? "deleted" : "undecided"
}

/** How reads decided that a sprint was deleted or closed (`sprintEndAsRead`). */
export type SprintEndOutcome = "closed" | "deleted" | "undecided"

/**
 * What the plan says once reads decide how a sprint ended (`outcome`) that `write`, a deletion or
 * close whose answer was lost, named, as the page showed it (`name`, `rolloverName`): that it was
 * deleted or closed when it ended as the write would end it; that the write was not saved when it
 * ended the other way; and, undecided, only that the sprint is no longer open.
 */
export const sprintEndedNotice = (
  write: SprintEnd,
  name: string,
  rolloverName: string,
  outcome: SprintEndOutcome,
) => {
  const key = `sprint:${write.sprint}`
  if (outcome === "undecided") {
    return {
      tone: "warning" as const,
      title: `${name} is no longer open`,
      detail: `This page cannot tell whether it was deleted or closed: History lists only the board's ${MAX_SPRINT_HISTORY} latest closed sprints.`,
      key,
    }
  }
  if (write._tag === "SprintClose") {
    return outcome === "closed"
      ? sprintClosedNotice(write, name, rolloverName, undefined)
      : {
          tone: "warning" as const,
          title: `Could not close ${name}`,
          detail: "It was deleted meanwhile.",
          key,
        }
  }
  return outcome === "deleted"
    ? sprintDeletedNotice(write, name, undefined)
    : {
        tone: "warning" as const,
        title: `Could not delete ${name}`,
        detail: "It was closed meanwhile, so History lists it.",
        key,
      }
}

/**
 * Whether `sprints`, those of a read of the board's plan, list a sprint with the name and days of
 * the add `write` that another add of the member's was saved as (`taken`): the plan then shows a
 * sprint like the one the add would make, which is not its own.
 */
export const listedForAnotherAdd = (
  write: SprintWrite,
  sprints: ReadonlyArray<Sprint>,
  taken: ReadonlySet<number>,
) =>
  write._tag === "SprintCreate" &&
  sprints.some((sprint) => taken.has(sprint.id) && hasFields(sprint, write.fields))

/**
 * Whether the member adds `fields` again after `write`, an add whose answer was lost with the same
 * name and days: the new add stands in for it, so its warning goes.
 */
export const addsAgain = (write: SprintWrite, fields: SprintFields) =>
  write._tag === "SprintCreate" && hasFields(write.fields, fields)

/**
 * What the plan says once a sprint's deletion is saved, naming the sprint as the page showed it
 * when the member deleted it (`name`): that its issues are back in the backlog when its answer
 * returned some. One that returned none returned no issue, as when someone moved them out first,
 * and one whose answer was lost says only that the sprint was deleted, since the page cannot tell
 * which issues it returned.
 */
export const sprintDeletedNotice = (
  write: SprintDelete,
  name: string,
  answer: SprintDeleted | undefined,
) => ({
  tone: "success" as const,
  title: `Deleted ${name}`,
  ...(answer === undefined || answer.returned.length === 0
    ? {}
    : { detail: "Its issues are back in the backlog, in their order." }),
  key: `sprint:${write.sprint}`,
})

/** `count` of `thing`, with the plural for any count but one. */
const counted = (count: number, thing: string) => `${count} ${thing}${count === 1 ? "" : "s"}`

/**
 * What the plan says once a sprint's close is saved, naming the sprint and the list its unfinished
 * issues went to (`rolloverName`) as the page showed them when the member closed it: how many
 * issues rolled over, and what it finished, which History keeps. One whose answer was lost says only
 * that the sprint closed, since the page cannot tell what it moved.
 */
export const sprintClosedNotice = (
  write: SprintClose,
  name: string,
  rolloverName: string,
  answer: CloseSprintResult | undefined,
) => {
  const detail =
    answer === undefined
      ? undefined
      : [
          answer.rolledOver === 0
            ? "No unfinished issue was left."
            : `${counted(answer.rolledOver, "unfinished issue")} moved to ${rolloverName}.`,
          `It finished ${counted(answer.kept, "issue")} for ${pointsLabel(answer.sprint.done?.points ?? 0)}, which History keeps.`,
        ].join(" ")
  return {
    tone: "success" as const,
    title: `Closed ${name}`,
    ...(detail === undefined ? {} : { detail }),
    key: `sprint:${write.sprint}`,
  }
}

/**
 * The add `write` was, when its failure says nothing of how it went (`failedRequestAs`), as offline
 * or on an error of 500 and above: the server may have saved it and lost its answer, so the page
 * cannot tell whether the sprint exists.
 */
export const unconfirmedAdd = (error: Error, write: SprintWrite): SprintCreate | undefined =>
  write._tag === "SprintCreate" && failedRequestAs(error) === "unknown" ? write : undefined

/** What a sprint write did, as its notices name it. */
const sprintVerb = (write: SprintWrite) => {
  switch (write._tag) {
    case "SprintCreate":
      return { doing: "add", done: "added" }
    case "SprintUpdate":
      return { doing: "save", done: "saved" }
    case "SprintStart":
      return { doing: "start", done: "started" }
    case "SprintDelete":
      return { doing: "delete", done: "deleted" }
    case "SprintClose":
      return { doing: "close", done: "closed" }
  }
}

/**
 * What the plan says about a sprint write that ended without being saved, naming the sprint as the
 * page showed it when the member made the write (`name`). None offers Retry. The server refuses a
 * write it refused once again. A write that failed any other way may have been saved with its
 * answer lost (`failedRequestAs`), and sending it again could make a second sprint or undo another
 * member's change since, so its notice says it could not be confirmed, and the plan, which reads
 * itself again as the write ends, shows how it went. When the plan lists a sprint with an add's
 * name and days that another add of the member's was saved as (`another`, `listedForAnotherAdd`),
 * it says that such a sprint is listed already, however many are, and that this add may not have
 * been saved.
 */
export const sprintFailedNotice = (
  error: Error,
  write: SprintWrite,
  name: string,
  another = false,
): SprintNotice => {
  const key = `sprint:${write.sprint}`
  const { doing, done } = sprintVerb(write)
  if (failedRequestAs(error) === "unknown") {
    if (write._tag === "SprintCreate" && another) {
      return {
        tone: "warning",
        title: `Could not confirm another ${name} sprint`,
        detail: `The plan already lists ${name} with these days. This add may not have been saved: ${sentence(error.message)} Add it again if you need another.`,
        key,
      }
    }
    return {
      tone: "warning",
      title: `Could not confirm that ${name} was ${done}`,
      detail: `${sentence(error.message)} ${UNCONFIRMED_SPRINT[write._tag]}`,
      key,
    }
  }
  const code = error instanceof RequestFailed ? error.code : undefined
  const detail =
    code === "sprint_not_found"
      ? "Someone deleted it meanwhile."
      : code === "board_not_found"
        ? "Someone deleted this board meanwhile."
        : code === "plan_changed"
          ? write._tag === "SprintStart"
            ? "Another sprint of the board started, or someone changed this one, meanwhile. The plan shows it as it is now."
            : write._tag === "SprintClose"
              ? "Someone changed it, or the sprint its issues were to roll over to, meanwhile. The plan shows them as they are now."
              : "Someone changed it meanwhile. The plan shows it as it is now."
          : sentence(error.message)
  return { tone: "warning", title: `Could not ${doing} ${name}`, detail, key }
}

/** What a sprint write's notice says the plan shows once it reads itself again. */
const UNCONFIRMED_SPRINT: Record<SprintWrite["_tag"], string> = {
  SprintCreate: "If it was saved, the plan shows it once it reloads; if not, add it again.",
  SprintUpdate: "The plan shows the sprint as it is once it reloads.",
  SprintStart: "The plan shows whether it started once it reloads.",
  SprintDelete: "If it was, the plan no longer shows it once it reloads.",
  SprintClose: "If it was, the plan no longer shows it once it reloads.",
}

/**
 * What closing the active sprint of `list` does, as the page shows it: its listed issues Forgejo
 * has closed are finished, count in its totals with their points, and return to the backlog; its
 * listed open issues roll over. Those the plan leaves out (`unlisted`, null when the page cannot
 * count them) go by what the server reads of them. The server decides by its own read.
 */
export const closePreview = (list: SprintList) => {
  const { issues, points } = sprintProgress(list.items)
  return {
    finished: issues.done,
    points: points.done,
    unfinished: issues.total - issues.done,
    unlisted: list.unlisted,
  }
}

/** `count` issues in words. */
const issueCount = (count: number) => (count === 1 ? "1 issue" : `${count} issues`)

/**
 * What a close's confirmation says the sprint finished (`closePreview`): its totals, which History
 * keeps, only when the plan lists every issue of the sprint; otherwise what it finished among the
 * issues listed, and that the close counts the rest as Forgejo has them, since the plan leaves out
 * an issue closed before its window, which the close finishes too.
 */
export const closeFinishedNote = ({
  finished,
  points,
  unlisted,
}: ReturnType<typeof closePreview>) => {
  if (unlisted === 0) {
    return finished === 0
      ? "It has no finished issues, so it closes with 0 points."
      : `${issueCount(finished)} finished, for ${pointsLabel(points)}. ${finished === 1 ? "It counts" : "They count"} in History and ${finished === 1 ? "leaves" : "leave"} the plan.`
  }
  const listed =
    finished === 0
      ? "No issue listed here is finished."
      : `${issueCount(finished)} listed here ${finished === 1 ? "is" : "are"} finished, for ${pointsLabel(points)}.`
  return `${listed} The close counts the issues the plan leaves out as Forgejo has them, so History may show more.`
}

/**
 * What a close's confirmation says of the sprint's open issues (`closePreview`), which move to
 * `into`: how many it holds only when the plan lists every issue of the sprint; otherwise how many
 * the plan lists, since one it leaves out moves too unless finished, which the dialog says apart.
 */
export const closeUnfinishedNote = (
  { unfinished, unlisted }: ReturnType<typeof closePreview>,
  into: string,
) => {
  const every = unlisted === 0
  if (unfinished === 0) {
    return every ? "No open issue is left in it." : "No open issue is listed here."
  }
  const one = unfinished === 1
  const open = every
    ? `${issueCount(unfinished)} still open`
    : one
      ? "1 listed open issue"
      : `${unfinished} listed open issues`
  return `${open} ${one ? "moves" : "move"} to ${into}, in ${one ? "its place" : "their order"}.`
}

/**
 * The list a close's unfinished issues go to, as the close dialog shows and sends it, of the board's
 * planned sprints as the page shows them now (`targets`, next first): `chosen`, what the member
 * picked or the dialog first offered, while it is the backlog (null) or still one of them;
 * otherwise, as once someone deleted or started it, the next of them now, or the backlog without
 * one.
 */
export const rolloverChoice = (
  targets: ReadonlyArray<{ readonly sprint: Pick<Sprint, "id"> }>,
  chosen: number | null,
) =>
  chosen === null || targets.some((list) => list.sprint.id === chosen)
    ? chosen
    : (targets[0]?.sprint.id ?? null)

/**
 * What the close dialog says once its choice of where unfinished issues go moved on by itself
 * (`rolloverChoice`): that `gone`, the planned sprint it showed, is planned no more, and `into`.
 */
export const rolloverFallbackNote = (gone: string, into: string) =>
  `${gone} is no longer planned, so unfinished issues now go to ${into}.`

/**
 * Whether the planned sprint `into` may lack room for the issues a close of `closing` rolls over:
 * the issues it holds at least (`holdsAtLeast`) and those that roll over as the page counts them,
 * the ones it knows the plan leaves out of the closing sprint among them, pass the most a sprint
 * holds. The server decides, and refuses a close that would pass it (400 `sprint_full`); the page
 * only warns, since an issue the plan leaves out may be finished.
 */
export const rolloverMayOverflow = (into: SprintList, closing: SprintList) =>
  holdsAtLeast(into) + closePreview(closing).unfinished + closing.leastUnlisted > MAX_SPRINT_ISSUES

/** What History shows of the board's sprint history as the page read it. */
export type HistoryView =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failed"; readonly message: string }
  /** The latest read answered no closed sprint. */
  | { readonly _tag: "Empty" }
  /** A read answered no closed sprint, and a later one failed, for the reason it gives. */
  | { readonly _tag: "WasEmpty"; readonly refreshFailed: string }
  | {
      readonly _tag: "Shown"
      /** The closed sprints a read answered, at least one. */
      readonly closed: ReadonlyArray<Sprint>
      /** Why the latest read failed, when it did after an earlier one answered. */
      readonly refreshFailed: string | null
    }

/**
 * What History shows of `history`, the page's read of the board's sprint history: once a read
 * answered, the closed sprints it answered, or that it answered none, and why a later read failed;
 * before, why the read failed, or that it is loading.
 */
export const historyView = (history: {
  readonly data: { readonly closed: ReadonlyArray<Sprint> } | undefined
  readonly error: Error | null
}): HistoryView => {
  if (history.data === undefined) {
    return history.error !== null
      ? { _tag: "Failed", message: history.error.message }
      : { _tag: "Loading" }
  }
  const refreshFailed = history.error?.message ?? null
  if (history.data.closed.length > 0) {
    return { _tag: "Shown", closed: history.data.closed, refreshFailed }
  }
  return refreshFailed === null ? { _tag: "Empty" } : { _tag: "WasEmpty", refreshFailed }
}

/**
 * What History says when a read failed after one answered (`historyView`): why, and what it shows
 * of the last that answered, the sprints below it or that it was empty; null when none failed.
 */
export const historyRefreshFailedNote = (view: HistoryView) =>
  view._tag === "WasEmpty"
    ? `${sentence(view.refreshFailed)} History was empty when it last loaded.`
    : view._tag === "Shown" && view.refreshFailed !== null
      ? `${sentence(view.refreshFailed)} The sprints below are as History last loaded them.`
      : null

/**
 * What History says it shows, by how many closed sprints its read listed, `listed`: the latest
 * `MAX_SPRINT_HISTORY` only when it listed that many, which may leave older ones out.
 */
export const historyNote = (listed: number | undefined) =>
  listed === MAX_SPRINT_HISTORY
    ? `The board's ${MAX_SPRINT_HISTORY} latest closed sprints, with what each finished`
    : "The board's closed sprints, with what each finished"

/**
 * How History without a closed sprint says one gets there, by whether the board has an active
 * sprint to close (`active`).
 */
export const historyEmptyNote = (active: boolean) =>
  `${active ? "Close the active sprint from its menu." : "Start a sprint, and close it from its menu once it ends."} Its finished issues and points show here, with the board's velocity.`

/**
 * The sprints of a board's history oldest first, by first day, each with the points it finished,
 * and their mean: none and null without a closed sprint.
 */
export const velocity = (closed: ReadonlyArray<Sprint>) => {
  const sprints = closed
    .flatMap((sprint) =>
      sprint.done === null
        ? []
        : [{ ...sprint, points: sprint.done.points, issues: sprint.done.issues }],
    )
    .sort((a, b) => a.startsOn.localeCompare(b.startsOn) || a.id - b.id)
  const total = sprints.reduce((sum, sprint) => sum + sprint.points, 0)
  return { sprints, mean: sprints.length === 0 ? null : total / sprints.length }
}
