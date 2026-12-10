import {
  type BacklogPlace,
  type BoardCard,
  type CardPlan,
  MAX_POINTS,
  type Plan,
  type PlanItem,
  type PlanResult,
} from "../../shared/api.ts"
import {
  compareCardOrder,
  optimisticRank,
  type RankedKey,
  rankOrder,
} from "../../shared/card-order.ts"
import { boardWriteKey, everyBoardQueryKey, readsRepo, withAnswers } from "../board/board-view.ts"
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
type PlannedItem = PlanItem & { readonly plan: CardPlan }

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

const ranked = (item: PlannedItem): RankedKey => ({ key: item.key, rank: item.plan.rank })

/** Splits the items into lists; a plan without a sprint is in the backlog. */
export const planLists = (plan: Pick<Plan, "items">): PlanLists => ({
  backlog: plan.items.filter(inBacklog).sort(compareCardOrder),
  fresh: plan.items.filter((item) => item.plan === null).sort(compareCardOrder),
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
 * A member's placement of the issue `key`, with its place as the request carries it: between the
 * issues shown directly around a drop, or at an end of the backlog, which the server finds on the
 * board's plan when the placement comes.
 */
export type Placement = { readonly key: string; readonly target: BacklogPlace }

/**
 * Where a drop with `neighbours` puts an issue: between them, or at the end of the backlog it was
 * dropped at, the top with nothing above it and the bottom with nothing below it, as in an empty
 * backlog. The server finds an end when the placement comes, so it rests on no issue's place, and
 * the page hides no issue that could sit above or below it there.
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
export const replaceItem = (plan: Plan, key: string, change: (item: PlanItem) => PlanItem): Plan =>
  plan.items.some((item) => item.key === key)
    ? { ...plan, items: plan.items.map((item) => (item.key === key ? change(item) : item)) }
    : plan

const withItemPlan = (plan: Plan, key: string, itemPlan: CardPlan | null): Plan =>
  replaceItem(plan, key, (item) => ({ ...item, plan: itemPlan }))

/**
 * The issue's plan after a placement, ranked by `optimisticRank` among the plans the page has.
 * Undefined when the placement does not fit `plan`, as the server then answers 409: an issue the
 * plan does not list, a neighbour outside the backlog, or no rank that fits.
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
  const rank = optimisticRank(rankOrder(others.map(ranked)), {
    after: after === null ? null : ranked(after),
    before: before === null ? null : ranked(before),
    current: moved.plan?.rank ?? null,
  })
  if (rank === undefined) return undefined
  return { rank, sprint: null, points: moved.plan?.points ?? null, epic: moved.plan?.epic ?? null }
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

/** The plan with the server's answer to a placement. */
export const placedPlan = (plan: Plan, result: PlanResult): Plan =>
  withItemPlan(plan, result.key, result.plan)

/**
 * Whether the plan lists `card` as a board move or new issue answers it: the plan lists the open
 * issues of its board's repositories whose read did not fail.
 */
export const listsCard = (plan: Plan, card: BoardCard) =>
  card.state !== "closed" && readsRepo(plan, card.repo)

/**
 * The plan with each of `cards`, by key, as a board move or new issue answered it, or for a move
 * on its way will answer it, so a placement queued behind the write takes its neighbours from the
 * order as the server stored it: listed where the plan lists it (`listsCard`), whether or not it
 * did before, and left out otherwise, as when it was closed. The plan itself when nothing changes.
 */
export const withBoardCards = (plan: Plan, cards: ReadonlyMap<string, BoardCard>): Plan => {
  const items = withAnswers(plan.items, cards, (card) => listsCard(plan, card))
  return items === plan.items ? plan : { ...plan, items }
}

/** The plan with a card as a board move or new issue answered it (`withBoardCards`). */
export const withBoardCard = (plan: Plan, card: BoardCard): Plan =>
  withBoardCards(plan, new Map([[card.key, card]]))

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

/** The estimates a member picks with one press: a planning-poker deck, ending at `MAX_POINTS`. */
export const COMMON_POINTS = [0, 1, 2, 3, 5, 8, 13, 20, 40, MAX_POINTS] as const

/** How many common estimates a row of the picker holds. */
export const POINTS_COLUMNS = 5

/** An estimate in words. */
export const pointsLabel = (points: number) => (points === 1 ? "1 point" : `${points} points`)

/** How far an estimate got: on its way, saved by the server, or not saved. */
export type EstimateOutcome = "saving" | "saved" | "failed"

/** How the latest estimate of an issue went: the points it sets, and how far it got. */
export type EstimateNews = { readonly points: number | null; readonly outcome: EstimateOutcome }

/**
 * What an issue's preview says to a screen reader about the latest estimate of the issue (`news`),
 * whether the picker or a notice's Retry sent it, while the preview shows the issue's estimate as
 * `shown`: that it is saving, the points once saved, or that it was not saved. A saved estimate
 * goes unsaid once the issue shows another, as after someone else changed it.
 */
export const estimateSaid = (news: EstimateNews | undefined, shown: number | null) =>
  news === undefined || (news.outcome === "saved" && news.points !== shown)
    ? ""
    : news.outcome === "saving"
      ? "Saving the estimate"
      : news.outcome === "failed"
        ? "Estimate not saved"
        : news.points === null
          ? "Estimate cleared"
          : `${pointsLabel(news.points)} saved`

/**
 * `news` without each saved estimate that `plan` shows its issue without: someone else changed the
 * estimate since, so the member's save is not said again if the estimate comes back to its points.
 * The same map when nothing goes, so a page that keeps it sees no change.
 */
export const uncontradicted = (
  news: ReadonlyMap<string, EstimateNews>,
  plan: Plan,
): ReadonlyMap<string, EstimateNews> => {
  const shown = new Map(plan.items.map((item) => [item.key, item.plan?.points ?? null]))
  const gone = [...news].filter(
    ([key, each]) => each.outcome === "saved" && shown.has(key) && shown.get(key) !== each.points,
  )
  if (gone.length === 0) return news
  const kept = new Map(news)
  for (const [key] of gone) kept.delete(key)
  return kept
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
