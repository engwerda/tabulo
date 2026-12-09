import type { Board, BoardCard, CardPlan, Plan } from "../../shared/api.ts"
import { optimisticRank, type RankedKey, rankOrder } from "../../shared/card-order.ts"
import { type PlaceWrite, placedPlan, resolvePlace, withBoardCard } from "../plan/plan-view.ts"
import {
  type MovePlacement,
  type MoveWrite,
  movedCard,
  moveNeighbours,
  withCard,
  withCardPlan,
} from "./board-view.ts"

/**
 * A write on its way that changes the organization's one order: a card move or a Plan page
 * placement. Both go in one queue per organization, in the order the member made them.
 */
export type OrgWrite = MoveWrite | PlaceWrite

/** A board or plan as the server last answered it, and when it read it (`dataUpdatedAt`). */
export type Read<A> = { readonly data: A; readonly readAt: number }

/** What the client holds of an organization: its cached boards and plans, by board id. */
export type OrgReads = {
  readonly boards: ReadonlyMap<string, Read<Board>>
  readonly plans: ReadonlyMap<string, Read<Plan>>
}

/** The organization's cached boards and plans as they show, by board id. */
export type OrgViews = {
  readonly boards: ReadonlyMap<string, Board>
  readonly plans: ReadonlyMap<string, Plan>
}

const samePlan = (a: CardPlan | null, b: CardPlan | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.rank === b.rank &&
    a.sprint === b.sprint &&
    a.points === b.points &&
    a.epic?.id === b.epic?.id &&
    a.epic?.title === b.epic?.title)

/** Each issue's plan as the newest read of it has it; a tie keeps the read met first. */
const newestPlans = (reads: OrgReads) => {
  const newest = new Map<string, { readonly plan: CardPlan | null; readonly readAt: number }>()
  const take = (cards: ReadonlyArray<BoardCard>, readAt: number) => {
    for (const { key, plan } of cards) {
      const known = newest.get(key)
      if (known === undefined || readAt > known.readAt) newest.set(key, { plan, readAt })
    }
  }
  for (const { data, readAt } of reads.boards.values()) take(data.cards, readAt)
  for (const { data, readAt } of reads.plans.values()) take(data.items, readAt)
  return new Map([...newest].map(([key, { plan }]) => [key, plan] as const))
}

/** `cards` with the plans of `plans` where they differ; `cards` itself when none does. */
const withPlans = (
  cards: ReadonlyArray<BoardCard>,
  plans: ReadonlyMap<string, CardPlan | null>,
): ReadonlyArray<BoardCard> => {
  let changed = false
  const next = cards.map((card) => {
    const plan = plans.get(card.key) ?? null
    if (samePlan(card.plan, plan)) return card
    changed = true
    return { ...card, plan }
  })
  return changed ? next : cards
}

/**
 * The rank the server gives `key` once a write names `place` for it, worked out as
 * `placementRank` does among every plan the client knows, `plans`. Undefined when the server
 * answers 409 instead, as when a neighbour or the named rank shares its rank with another plan.
 */
const projectedRank = (
  plans: ReadonlyMap<string, CardPlan | null>,
  key: string,
  place: MovePlacement,
) => {
  const others = rankOrder(
    [...plans].flatMap(([other, plan]) =>
      plan === null || other === key ? [] : [{ key: other, rank: plan.rank }],
    ),
  )
  return optimisticRank(others, { ...place, current: plans.get(key)?.rank ?? null })
}

type Projecting = {
  readonly plans: Map<string, CardPlan | null>
  readonly boards: Map<string, Board>
  readonly lists: Map<string, Plan>
}

/**
 * A move, with its neighbours as the board it was made on shows them so far, ranked among every
 * plan, and its card, as that board has it, placed on every board and plan as the server's answer
 * will be (`withCard`, `withBoardCard`).
 */
const projectMove = ({ plans, boards, lists }: Projecting, write: MoveWrite) => {
  const madeOn = boards.get(write.board)
  const card = madeOn?.cards.find((each) => each.key === write.cardMove.key)
  if (madeOn === undefined || card === undefined) return
  const place = moveNeighbours(madeOn.cards, write.cardMove)
  const rank = place === undefined ? undefined : projectedRank(plans, card.key, place)
  if (rank === undefined) return
  const landed = movedCard(card, write.cardMove.toColumn, rank, write.madeAt)
  plans.set(card.key, landed.plan)
  for (const [id, board] of boards) boards.set(id, withCard(board, landed))
  for (const [id, plan] of lists) lists.set(id, withBoardCard(plan, landed))
}

/**
 * A placement, with its neighbours as the plan it was made on shows them so far, ranked among
 * every plan, and its plan placed on every plan and board as the server's answer will be
 * (`placedPlan`, `withCardPlan`).
 */
const projectPlacement = ({ plans, boards, lists }: Projecting, write: PlaceWrite) => {
  const madeOn = lists.get(write.board)
  const place = madeOn === undefined ? undefined : resolvePlace(madeOn, write.placement)
  const item = madeOn?.items.find((each) => each.key === write.placement.key)
  if (place === undefined || item === undefined) return
  const ranked = (key: string | null): RankedKey | null | undefined => {
    if (key === null) return null
    const plan = plans.get(key)
    return plan == null ? undefined : { key, rank: plan.rank }
  }
  const after = ranked(place.afterKey)
  const before = ranked(place.beforeKey)
  const rank =
    after === undefined || before === undefined
      ? undefined
      : projectedRank(plans, item.key, { after, before, at: null })
  if (rank === undefined) return
  const plan = {
    rank,
    sprint: null,
    points: item.plan?.points ?? null,
    epic: item.plan?.epic ?? null,
  }
  plans.set(item.key, plan)
  for (const [id, list] of lists) lists.set(id, placedPlan(list, { key: item.key, plan }))
  for (const [id, board] of boards) boards.set(id, withCardPlan(board, item.key, plan))
}

/**
 * Every cached board and plan of the organization as it shows: `reads` with `writes`, the
 * organization's moves and placements on their way, in the order the member made them.
 *
 * One projection serves every board and plan, so they agree on the order of the cards they share.
 * Each issue takes the plan its newest read has. Then each write in turn names its neighbours on
 * the board or plan it was made on, as the writes before it leave it, and is ranked once among
 * every plan the client knows, as the server ranks it among every plan of the organization:
 * directly after or before a neighbour there is directly after or before it in any set of cards
 * that holds it, so the plans the client cannot see never change the order it shows. Its card or
 * plan then goes on every board and plan as the server's answer will. A projected rank is only
 * ever compared with ranks of the same projection, and never leaves it: no request, Undo, cache,
 * or held board carries one. A write whose board or plan is not cached, or that the server will
 * refuse, leaves its issue where it was until the server answers. New issues have no key until
 * the server answers, so they do not show before. Without writes, and with reads that agree, each
 * board and plan is the one read.
 */
export const project = (reads: OrgReads, writes: ReadonlyArray<OrgWrite>): OrgViews => {
  const plans = newestPlans(reads)
  const normalize = <A extends Board | Plan>(views: ReadonlyMap<string, Read<A>>) =>
    new Map(
      [...views].map(([id, { data }]): [string, A] => {
        if ("cards" in data) {
          const cards = withPlans(data.cards, plans)
          return [id, cards === data.cards ? data : { ...data, cards }]
        }
        const items = withPlans(data.items, plans)
        return [id, items === data.items ? data : { ...data, items }]
      }),
    )
  const projecting = {
    plans,
    boards: normalize(reads.boards),
    lists: normalize(reads.plans),
  }
  for (const write of writes) {
    if (write._tag === "Move") projectMove(projecting, write)
    else projectPlacement(projecting, write)
  }
  return { boards: projecting.boards, plans: projecting.lists }
}

/** The issue a write moves or places. */
export const writtenKey = (write: OrgWrite) =>
  write._tag === "Move" ? write.cardMove.key : write.placement.key

/** The issue a write moves or places, as its notices name it. */
export const writtenIssue = (write: OrgWrite) =>
  write._tag === "Move"
    ? { repo: write.request.repo, number: write.request.number }
    : { repo: write.shown.repo, number: write.shown.number }

/** What a notice says about a write that was not sent because `neighbour`'s write failed. */
export const notSavedBeside = (neighbour: OrgWrite) => {
  const { repo, number } = writtenIssue(neighbour)
  return `It was placed next to ${repo}#${number}, which could not be saved.`
}

/** The issues the member dropped `write`'s issue between; none for an end or a rank. */
const droppedBeside = (write: OrgWrite): ReadonlyArray<string | null> => {
  const target = write._tag === "Move" ? write.cardMove.target : write.placement.target
  return target._tag === "Between" ? [target.afterKey, target.beforeKey] : []
}

/**
 * The write that a drop no longer fits beside: the last of the organization's writes that were on
 * their way when `write` was made, among `unsaved`, the writes that ended without being saved,
 * that moved or placed an issue `write` was dropped beside. The page showed that issue where its
 * write would have put it, so `write` is not sent. Undefined for a write to an end, which takes its
 * neighbours when it is sent, or when no neighbour's write failed.
 */
export const unsavedNeighbour = (
  write: OrgWrite,
  unsaved: ReadonlyArray<OrgWrite>,
): OrgWrite | undefined => {
  const beside = droppedBeside(write)
  return write.ahead.findLast(
    (earlier) => unsaved.includes(earlier) && beside.includes(writtenKey(earlier)),
  )
}
