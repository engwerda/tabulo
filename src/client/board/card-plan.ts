import {
  type BoardCard,
  type BoardSummary,
  type PlanItem,
  type Sprint,
  sameIssue,
} from "../../shared/api.ts"
import { compareSprints, type ShownPlan } from "../plan/plan-view.ts"
import { boardViewHref } from "../scope/views.ts"
import { isAnswered } from "./board-view.ts"
import { pickedAs } from "./writes.ts"

/**
 * The sprint the card panel shows an issue in, by the board's plan as the page last read it:
 * - `Board`: one of the board's open sprints, `id`, or none for null, which is the backlog or New.
 *   Only this one a picker changes.
 * - `Named`: another board's open sprint, as the plan names it (`Plan.otherSprints`), with that
 *   board and its Plan page, the one place that changes it.
 * - `Unknown`: a sprint the plan does not name, as while it is on its way, or one a newer read put
 *   the issue in since, which may be this board's, until a read of the plan names it.
 */
export type IssueSprint =
  | { readonly _tag: "Board"; readonly id: number | null }
  | {
      readonly _tag: "Named"
      readonly name: string
      readonly board: { readonly name: string | null; readonly plan: string }
    }
  | { readonly _tag: "Unknown" }

/** The card panel's sprint and estimate of an issue, as `cardPlan` finds them. */
export type CardPlan = {
  /**
   * The issue whose plan the panel shows, which its pickers write from: as the board's plan lists
   * it now, or the card while the plan does not list it.
   */
  readonly issue: PlanItem
  /** Whether the board's plan lists the issue, so the panel may change its plan. */
  readonly listed: boolean
  readonly sprint: IssueSprint
  /**
   * The board's open sprints in the plan's order, which the Sprint picker offers; until the plan
   * is read, the board's active sprint.
   */
  readonly sprints: ReadonlyArray<Sprint>
  readonly points: number | null
  /** The issue has no plan, so an estimate puts it in the backlog. */
  readonly fresh: boolean
}

/** The board the card panel is on, its active sprint as the board shows it, and its boards. */
export type PanelReads = {
  readonly org: string
  readonly board: string
  readonly active: Sprint | null
  /** The organization's boards, which name another board's sprint's board. */
  readonly boards: ReadonlyArray<BoardSummary>
}

/**
 * The card panel's plan of `card`, which the board shows, perhaps as a held board keeps it: the
 * issue as `plan`, the board's plan with every write on its way, lists it now, under the card's key
 * (`pickedAs`) or else under any name by its repository's id and number, as once its repository
 * was renamed, which a placement or an estimate from the panel leaves from, so the panel shows
 * where the issue is whatever the board holds. While the plan does not list it, the card's, which
 * no picker changes.
 * A sprint the plan does not list is never none: the panel names another board's sprint as the
 * plan read names it, and says otherwise that it is unavailable, never whose it is.
 */
export const cardPlan = (
  plan: ShownPlan | undefined,
  card: BoardCard,
  reads: PanelReads,
): CardPlan => {
  const item =
    plan === undefined
      ? undefined
      : (pickedAs(plan, card) ??
        plan.items.find((each): each is PlanItem => isAnswered(each) && sameIssue(each, card)))
  const issue = item ?? card
  const sprints =
    plan === undefined
      ? reads.active === null
        ? []
        : [reads.active]
      : [...plan.sprints].sort(compareSprints)
  return {
    issue,
    listed: item !== undefined,
    sprint: issueSprint(issue.plan?.sprint ?? null, plan, sprints, reads),
    sprints,
    points: issue.plan?.points ?? null,
    fresh: issue.plan === null,
  }
}

const issueSprint = (
  id: number | null,
  plan: ShownPlan | undefined,
  sprints: ReadonlyArray<Sprint>,
  { org, boards }: PanelReads,
): IssueSprint => {
  if (id === null || sprints.some((sprint) => sprint.id === id)) return { _tag: "Board", id }
  const other = plan?.otherSprints.find((sprint) => sprint.id === id)
  if (other === undefined) return { _tag: "Unknown" }
  return {
    _tag: "Named",
    name: other.name,
    board: {
      name: boards.find((each) => each.id === other.board)?.name ?? null,
      plan: boardViewHref("plan", org, other.board),
    },
  }
}
