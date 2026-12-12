import type {
  BoardCard,
  BoardSprintList,
  BoardSummary,
  PlanItem,
  Sprint,
} from "../../shared/api.ts"
import { compareSprints, type ShownPlan } from "../plan/plan-view.ts"
import { boardViewHref } from "../scope/views.ts"
import type { OrgViews } from "./projection.ts"
import { pickedAs } from "./writes.ts"

/** A sprint as a read the page has names it. */
export type NamedSprint = Pick<Sprint, "id" | "name" | "board" | "state" | "version">

/**
 * The sprint the card panel shows an issue in:
 * - `Board`: one of the board's open sprints, `id`, or none for null, which is the backlog or New.
 *   Only this one a picker changes.
 * - `Named`: a sprint the board's plan does not list, as a read the page has names it: a closed
 *   one, or one of another board, `board`, null for this board's.
 * - `Elsewhere`: a sprint of another board that no read the page has names, since the board's plan
 *   lists the issue but not its sprint.
 * - `Unknown`: a sprint no read the page has names yet, as while the board's plan is on its way.
 * Another board's open sprint changes only on that board's Plan page, which `plan` links to when
 * the page knows the board.
 */
export type IssueSprint =
  | { readonly _tag: "Board"; readonly id: number | null }
  | {
      readonly _tag: "Named"
      readonly name: string
      readonly closed: boolean
      readonly board: { readonly name: string | null; readonly plan: string } | null
    }
  | { readonly _tag: "Elsewhere" }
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

/** The sprints and boards the organization's reads the page has name. */
export type ReadNames = {
  /** Each sprint by id, as the read of its highest version names it. */
  readonly sprints: ReadonlyMap<number, NamedSprint>
  readonly boards: ReadonlyArray<BoardSummary>
}

/**
 * The names `views`, the organization's boards and plans with the writes on their way, its boards'
 * sprint `histories`, and its list of `boards` give.
 */
export const readNames = (
  views: OrgViews,
  histories: Iterable<BoardSprintList>,
  boards: ReadonlyArray<BoardSummary>,
): ReadNames => {
  const sprints = new Map<number, NamedSprint>()
  const name = (sprint: NamedSprint) => {
    const known = sprints.get(sprint.id)
    if (known === undefined || known.version < sprint.version) sprints.set(sprint.id, sprint)
  }
  for (const plan of views.plans.values()) plan.sprints.forEach(name)
  for (const board of views.boards.values()) if (board.sprint !== null) name(board.sprint)
  for (const history of histories) [...history.sprints, ...history.closed].forEach(name)
  return { sprints, boards: [...boards, ...[...views.boards.values()].map((board) => board.board)] }
}

/** The board the card panel is on, its active sprint as the board shows it, and the names. */
export type PanelReads = ReadNames & {
  readonly org: string
  readonly board: string
  readonly active: Sprint | null
}

/**
 * The card panel's plan of `card`, which the board shows, perhaps as a held board keeps it: the
 * issue as `plan`, the board's plan with every write on its way, lists it now (`pickedAs`), which
 * a placement or an estimate from the panel leaves from, so the panel shows where the issue is
 * whatever the board holds. While the plan does not list it, the card's, which no picker changes.
 * A sprint the plan does not list is never none: the panel names it when a read does, and says it
 * is another board's or not known yet otherwise.
 */
export const cardPlan = (
  plan: ShownPlan | undefined,
  card: BoardCard,
  reads: PanelReads,
): CardPlan => {
  const item = plan === undefined ? undefined : pickedAs(plan, card)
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
    sprint: issueSprint(issue.plan?.sprint ?? null, sprints, item !== undefined, reads),
    sprints,
    points: issue.plan?.points ?? null,
    fresh: issue.plan === null,
  }
}

const issueSprint = (
  id: number | null,
  sprints: ReadonlyArray<Sprint>,
  listed: boolean,
  { org, board, sprints: named, boards }: PanelReads,
): IssueSprint => {
  if (id === null || sprints.some((sprint) => sprint.id === id)) return { _tag: "Board", id }
  const known = named.get(id)
  if (known === undefined) return listed ? { _tag: "Elsewhere" } : { _tag: "Unknown" }
  const own = known.board.toLowerCase() === board.toLowerCase()
  return {
    _tag: "Named",
    name: known.name,
    closed: known.state === "closed",
    board: own
      ? null
      : {
          name: boards.find((each) => each.id === known.board)?.name ?? null,
          plan: boardViewHref("plan", org, known.board),
        },
  }
}
