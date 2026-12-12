import type { BoardCard, PlanItem } from "../../shared/api.ts"
import type { ShownPlan } from "../plan/plan-view.ts"
import { pickedAs } from "./writes.ts"

/** The card panel's sprint and estimate of an issue, as `cardPlan` finds them. */
export type CardPlan = {
  /**
   * The issue whose plan the panel shows, which its pickers write from: as the board's plan lists
   * it now, or the card while the plan does not list it.
   */
  readonly issue: PlanItem
  /** Whether the board's plan lists the issue, so the panel may change its plan. */
  readonly listed: boolean
  /** The issue's sprint, or null in the backlog or New. */
  readonly sprint: number | null
  readonly points: number | null
  /** The issue has no plan, so an estimate puts it in the backlog. */
  readonly fresh: boolean
}

/**
 * The card panel's plan of `card`, which the board shows, perhaps as a held board keeps it: the
 * issue as `plan`, the board's plan with every write on its way, lists it now (`pickedAs`), which
 * a placement or an estimate from the panel leaves from, so the panel shows where the issue is
 * whatever the board holds. While the plan does not list it, the card's.
 */
export const cardPlan = (plan: ShownPlan | undefined, card: BoardCard): CardPlan => {
  const item = plan === undefined ? undefined : pickedAs(plan, card)
  const issue = item ?? card
  return {
    issue,
    listed: item !== undefined,
    sprint: issue.plan?.sprint ?? null,
    points: issue.plan?.points ?? null,
    fresh: issue.plan === null,
  }
}
