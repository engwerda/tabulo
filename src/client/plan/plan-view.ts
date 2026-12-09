import type { CardPlan, PlaceIssueRequest, Plan, PlanItem, PlanResult } from "../../shared/api.ts"
import { compareCardOrder, rankBetween } from "../../shared/card-order.ts"
import { boardWriteKey, everyBoardQueryKey } from "../board/board-view.ts"
import { type PanelIssue, panelIssue } from "../issue/panel-issue.ts"
import type { MissNotice } from "../issue/preview.ts"

/**
 * Under the organization's board key, so the board writes' sync stops and reloads the plans as it
 * does every board.
 */
export const everyPlanQueryKey = (org: string) => [...everyBoardQueryKey(org), "plan"] as const

export const planQueryKey = (org: string, board: string) =>
  [...everyPlanQueryKey(org), board] as const

/** The mutation key of an organization's placements, which are board writes. */
export const placeMutationKey = (org: string) => [...boardWriteKey(org), "place"] as const

/**
 * The scope that sends an organization's placements one at a time, in the order the member made
 * them, however the address spells its name.
 */
export const placeScope = (org: string) => ({ id: placeMutationKey(org).join(":") })

/** An issue with a plan, which has a place in the organization's one order. */
export type PlannedItem = PlanItem & { readonly plan: CardPlan }

/** The Plan page's lists. */
export type PlanLists = {
  /** Planned issues outside a sprint, in plan order. */
  readonly backlog: ReadonlyArray<PlannedItem>
  /** Open issues without a plan, most recently created first. */
  readonly fresh: ReadonlyArray<PlanItem>
}

/** Which list an issue is in; the page names `fresh` New. */
export type PlanListId = keyof PlanLists

const isPlanned = (item: PlanItem): item is PlannedItem => item.plan !== null

const inBacklog = (item: PlanItem): item is PlannedItem => item.plan?.sprint === null

const planOrder = (a: PlannedItem, b: PlannedItem) =>
  compareCardOrder({ rank: a.plan.rank, key: a.key }, { rank: b.plan.rank, key: b.key })

const newestFirst = (a: PlanItem, b: PlanItem) =>
  Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

/** Splits the items into lists; a plan without a sprint is in the backlog. */
export const planLists = (plan: Pick<Plan, "items">): PlanLists => ({
  backlog: plan.items.filter(inBacklog).sort(planOrder),
  fresh: plan.items.filter((item) => item.plan === null).sort(newestFirst),
})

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
 * Where a New issue enters the backlog's rows when dragged over `over`, the row at `overIndex`:
 * after it when the dragged row's top is below its middle, before it otherwise. A keyboard drag
 * passes where the row started, as each key press puts the row right on a backlog row.
 */
export const enteringIndex = (dragged: RowBox, over: RowBox, overIndex: number): number =>
  overIndex + (dragged.top > over.top + over.height / 2 ? 1 : 0)

/**
 * The backlog row that a New issue's first keyboard move goes to, beside where its row started:
 * the first row whose middle is below the row's top, or `rows.length`, after the last row.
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

/** Where an issue goes in the backlog: between the issues directly around it. */
export type PlannedPlace = {
  readonly key: string
  readonly afterKey: string | null
  readonly beforeKey: string | null
}

/** An end of the backlog, where a row's menu or a preview puts its issue. */
export type BacklogEnd = "top" | "bottom"

/**
 * Where a member put an issue: at an end of the backlog, or between the issues shown directly
 * around a drop.
 */
export type PlaceTarget =
  | { readonly _tag: "End"; readonly end: BacklogEnd }
  | {
      readonly _tag: "Between"
      readonly afterKey: string | null
      readonly beforeKey: string | null
    }

/** A member's placement of the issue `key`. */
export type Placement = { readonly key: string; readonly target: PlaceTarget }

/**
 * The end of an optimistic rank. The server ends a rank in the issue's own suffix, which needs
 * its repository's id; any base 62 digits that do not end in 0 serve until its answer comes.
 */
const OPTIMISTIC_SUFFIX = "V"

const lowest = (ranks: ReadonlyArray<string>) =>
  ranks.reduce<string | null>((low, rank) => (low === null || rank < low ? rank : low), null)

const highest = (ranks: ReadonlyArray<string>) =>
  ranks.reduce<string | null>((high, rank) => (high === null || rank > high ? rank : high), null)

const withItemPlan = (plan: Plan, key: string, itemPlan: CardPlan | null): Plan => ({
  ...plan,
  items: plan.items.map((item) => (item.key === key ? { ...item, plan: itemPlan } : item)),
})

/**
 * The issue's plan after a placement, ranked as the server ranks it among the plans the page has:
 * directly after `afterKey` and before the next rank at or above it, or with no issue above,
 * directly before `beforeKey` and after the next rank at or below it. With neither, the issue
 * keeps its rank, or ranks after every other when it had none. Undefined when the placement does
 * not fit `plan`, as the server then answers 409: an issue the plan does not list, a neighbour
 * outside the backlog, `beforeKey` sorting before `afterKey`, or a neighbour that shares its
 * rank, with no rank between them.
 */
const placedItemPlan = (plan: Plan, place: PlannedPlace): CardPlan | undefined => {
  const moved = plan.items.find((item) => item.key === place.key)
  if (moved === undefined) return undefined
  const others = plan.items.filter(isPlanned).filter((item) => item.key !== place.key)
  const neighbour = (key: string | null) =>
    key === null ? null : others.find((item) => item.key === key && inBacklog(item))
  const after = neighbour(place.afterKey)
  const before = neighbour(place.beforeKey)
  if (after === undefined || before === undefined) return undefined
  if (after !== null && before !== null && planOrder(after, before) >= 0) return undefined
  const ranksBeside = (shown: PlannedItem) =>
    others.filter((item) => item.key !== shown.key).map((item) => item.plan.rank)
  const rank =
    after !== null
      ? rankBetween(
          after.plan.rank,
          lowest(ranksBeside(after).filter((rank) => rank >= after.plan.rank)),
          OPTIMISTIC_SUFFIX,
        )
      : before !== null
        ? rankBetween(
            highest(ranksBeside(before).filter((rank) => rank <= before.plan.rank)),
            before.plan.rank,
            OPTIMISTIC_SUFFIX,
          )
        : (moved.plan?.rank ??
          rankBetween(highest(others.map((item) => item.plan.rank)), null, OPTIMISTIC_SUFFIX))
  if (rank === undefined) return undefined
  return { rank, sprint: null, points: moved.plan?.points ?? null, epic: moved.plan?.epic ?? null }
}

/** The plan after an optimistic placement; unchanged when the placement does not fit it. */
export const applyPlace = (plan: Plan, place: PlannedPlace): Plan => {
  const placed = placedItemPlan(plan, place)
  return placed === undefined ? plan : withItemPlan(plan, place.key, placed)
}

/**
 * The neighbours a placement names in `plan`: an end of the backlog without the issue itself, or
 * the issues the member saw around a drop. Undefined when the placement does not fit `plan`, as
 * when a neighbour went back to New because a placement made before it failed.
 */
export const resolvePlace = (plan: Plan, { key, target }: Placement): PlannedPlace | undefined => {
  const others = () => planLists(plan).backlog.filter((item) => item.key !== key)
  const place =
    target._tag === "Between"
      ? { key, afterKey: target.afterKey, beforeKey: target.beforeKey }
      : target.end === "top"
        ? { key, afterKey: null, beforeKey: others()[0]?.key ?? null }
        : { key, afterKey: others().at(-1)?.key ?? null, beforeKey: null }
  return placedItemPlan(plan, place) === undefined ? undefined : place
}

/** A placement on its way to the server, made on the plan of `board`. */
export type QueuedPlacement = { readonly board: string; readonly placement: Placement }

/**
 * The plans the page shows: `plans`, keyed by board, as the server last answered, with the
 * placements still on their way applied in the order the member made them. The server stores
 * them one at a time in that order, so each one takes the neighbours it resolves to on the plan
 * of the board it was made on, as the placements before it leave that plan. A plan that lists
 * those neighbours shows the issue between them. A plan that does not, a placement whose board's
 * plan is not at hand, and a placement that no longer fits leave the issue where it was until
 * the server answers.
 */
export const queuedPlans = (
  plans: ReadonlyMap<string, Plan>,
  queue: ReadonlyArray<QueuedPlacement>,
): ReadonlyMap<string, Plan> => {
  const shown = new Map(plans)
  for (const { board, placement } of queue) {
    const madeOn = shown.get(board)
    const place = madeOn === undefined ? undefined : resolvePlace(madeOn, placement)
    if (place === undefined) continue
    for (const [id, plan] of shown) shown.set(id, applyPlace(plan, place))
  }
  return shown
}

/**
 * The issue that a placement no longer fits beside: the last of its neighbours whose own
 * placement, among `unsaved`, was made before it and not saved. Undefined for a placement at an
 * end, which takes its neighbours when it is sent, or when no neighbour's placement failed.
 */
export const unsavedNeighbour = (
  { target }: Placement,
  unsaved: ReadonlyArray<Placement>,
): string | undefined =>
  target._tag === "End"
    ? undefined
    : unsaved.findLast(({ key }) => key === target.afterKey || key === target.beforeKey)?.key

/**
 * Whether a later placement of the same issue is on its way, so that one decides where the issue
 * ends and a failure of `write` needs no notice. An organization's placements go one at a time,
 * so every other placement of the issue in `pending` was made after `write`.
 */
export const placedAgain = (write: QueuedPlacement, pending: ReadonlyArray<QueuedPlacement>) =>
  pending.some((other) => other !== write && other.placement.key === write.placement.key)

/**
 * The request for a placement, resolved against `plan` once the placements before it are stored:
 * an end of the backlog names the issues there now. Undefined when the placement no longer fits,
 * so it is not sent.
 */
export const placeRequest = (plan: Plan, placement: Placement): PlaceIssueRequest | undefined => {
  const item = plan.items.find((each) => each.key === placement.key)
  const place = resolvePlace(plan, placement)
  if (item === undefined || place === undefined) return undefined
  return {
    org: plan.org,
    repo: item.repo,
    number: item.number,
    fromSprint: item.plan?.sprint ?? null,
    toSprint: null,
    afterKey: place.afterKey,
    beforeKey: place.beforeKey,
  }
}

/** The plan with the server's answer to a placement. */
export const placedPlan = (plan: Plan, result: PlanResult): Plan =>
  withItemPlan(plan, result.key, result.plan)

/** The issue a preview shows, and where the page lists it. */
export type PlanPreview = {
  readonly issue: PanelIssue
  readonly item: PlanItem
  readonly list: PlanListId
  /** Its place in the list, from 0. */
  readonly index: number
  /** How many issues the list holds. */
  readonly count: number
}

/** `owner/repo#number` of an item, as its row and `?item=` write it. */
export const planItemRef = (org: string, item: Pick<PlanItem, "repo" | "number">) =>
  `${org}/${item.repo}#${item.number}`

/** The preview of `ref` among the lists of `org`'s plan, matching without regard to case. */
export const findPlanPreview = (
  org: string,
  lists: PlanLists,
  ref: string,
): PlanPreview | undefined => {
  const wanted = ref.toLowerCase()
  for (const list of ["backlog", "fresh"] as const) {
    const items: ReadonlyArray<PlanItem> = lists[list]
    const index = items.findIndex((item) => planItemRef(org, item).toLowerCase() === wanted)
    const item = items[index]
    if (item !== undefined) {
      return {
        issue: panelIssue(`${org}/${item.repo}`, item.number, {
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

/**
 * The notice that closes a preview of `ref`, which the plan does not list; null while a
 * repository failed to load, as the next read may list it.
 */
export const planPreviewMiss = (plan: Plan, ref: string): MissNotice | null =>
  plan.failedRepos.length > 0
    ? null
    : {
        title: `${ref} is not in this plan`,
        detail: "It may be closed, a pull request, or in a repository the board does not show.",
      }
