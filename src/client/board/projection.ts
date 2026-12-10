import type {
  Board,
  BoardCard,
  BoardColumn,
  CardPlan,
  Plan,
  SavedBoard,
  UpdateBoardRequest,
} from "../../shared/api.ts"
import { optimisticRank, rankOrder } from "../../shared/card-order.ts"
import {
  listsCard,
  placedPlan,
  resolvePlace,
  withBoardCard,
  withBoardCards,
} from "../plan/plan-view.ts"
import { columnsInOrder } from "./board-settings.ts"
import {
  type MovePlacement,
  movedCard,
  moveNeighbours,
  plannedEnd,
  readsRepo,
  showsCard,
  withCard,
  withCardPlan,
  withCards,
} from "./board-view.ts"
import {
  type CreateWrite,
  type MoveWrite,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  refusal,
  withSavedKeys,
} from "./writes.ts"

/** A board or plan as the server last answered it, and when it read it (`dataUpdatedAt`). */
export type Read<A> = { readonly data: A; readonly readAt: number }

/**
 * What the client holds of an organization, by board id: its cached boards and plans, each listed
 * under the settings it holds, and the settings the server answered the member's saves with.
 */
export type OrgReads = {
  readonly boards: ReadonlyMap<string, Read<Board>>
  readonly plans: ReadonlyMap<string, Read<Plan>>
  readonly saved: ReadonlyMap<string, Read<SavedBoard>>
}

/** The organization's cached boards and plans as they show, by board id. */
export type OrgViews = {
  readonly boards: ReadonlyMap<string, Board>
  readonly plans: ReadonlyMap<string, Plan>
}

/** Each issue as the newest read that lists it has it, and when; a tie keeps the read met first. */
const newestCards = (reads: OrgReads) => {
  const newest = new Map<string, Read<BoardCard>>()
  const take = (cards: ReadonlyArray<BoardCard>, readAt: number) => {
    for (const card of cards) {
      const known = newest.get(card.key)
      if (known === undefined || readAt > known.readAt) newest.set(card.key, { data: card, readAt })
    }
  }
  for (const { data, readAt } of reads.boards.values()) take(data.cards, readAt)
  for (const { data, readAt } of reads.plans.values()) take(data.items, readAt)
  return newest
}

/**
 * The issues that a read leaves out although it would show them as the newest read that lists
 * them has them, and that read answered before it: someone moved or closed them since, and no
 * read has shown where they went.
 */
const goneIssues = (reads: OrgReads, newest: ReadonlyMap<string, Read<BoardCard>>) => {
  const gone = new Set<string>()
  const leftOut = <A>(
    { data, readAt }: Read<A>,
    cards: ReadonlyArray<BoardCard>,
    shows: (data: A, card: BoardCard) => boolean,
  ) => {
    const listed = new Set(cards.map((card) => card.key))
    for (const [key, card] of newest) {
      if (card.readAt < readAt && !listed.has(key) && shows(data, card.data)) gone.add(key)
    }
  }
  for (const read of reads.boards.values()) leftOut(read, read.data.cards, showsCard)
  for (const read of reads.plans.values()) leftOut(read, read.data.items, listsCard)
  return gone
}

/** A board's settings as a read of the board or its plan, or a save of them, has them. */
type Settings = {
  readonly saved: SavedBoard
  /** Every column in the board's order, hidden ones included. */
  readonly allColumns: ReadonlyArray<BoardColumn>
  /** The repositories of these settings that the read could not read. */
  readonly failedRepos: Board["failedRepos"]
  /** When the server answered with them. */
  readonly readAt: number
}

/**
 * `saved` in place of `known`: the columns `known` lays out in the order `saved` stores, and the
 * failed repositories of `known` that `saved` still names.
 */
const savedAs = (known: Settings, saved: SavedBoard, readAt: number): Settings => {
  const repos = new Set(saved.repos.map((name) => name.toLowerCase()))
  return {
    saved,
    allColumns: columnsInOrder(known.allColumns, saved.columns),
    failedRepos: known.failedRepos.filter((failure) => repos.has(failure.repo.toLowerCase())),
    readAt,
  }
}

/**
 * Each board's newest settings, by board id: those with the highest version that a read of the
 * board or its plan, or the answer to a save of them, has, and of those the latest answer, since
 * the repositories an answer names are those the member could read then. A tie keeps the board's
 * read. Saved settings lay out the columns of the newest read (`savedAs`).
 */
const newestSettings = (reads: OrgReads) => {
  const newest = new Map<string, Settings>()
  const take = (id: string, settings: Settings) => {
    const known = newest.get(id)
    const { version } = settings.saved
    if (
      known === undefined ||
      version > known.saved.version ||
      (version === known.saved.version && settings.readAt > known.readAt)
    ) {
      newest.set(id, settings)
    }
  }
  for (const [id, { data, readAt }] of reads.boards) {
    take(id, {
      saved: data.board,
      allColumns: data.allColumns,
      failedRepos: data.failedRepos,
      readAt,
    })
  }
  for (const [id, { data, readAt }] of reads.plans) {
    take(id, { saved: data.board, allColumns: data.columns, failedRepos: data.failedRepos, readAt })
  }
  for (const [id, { data: saved, readAt }] of reads.saved) {
    const read = newest.get(id)
    if (read !== undefined) take(id, savedAs(read, saved, readAt))
  }
  return newest
}

/**
 * Whether the read that `write` resolves its place from lists every issue that the board's newest
 * settings show there: the read of the board it was made on, or of that board's plan for a
 * placement. A board read lists the open and recently closed issues of each repository it reads,
 * in each column it shows; a plan read lists the open issues of each repository it reads. Which
 * repositories a read reads rests on its settings and on what the member could read then. So it
 * covers the write when it reads every repository that the newest settings read and, for a move or
 * new issue, shows the column the write goes to. Another board's read does not count, since it may
 * predate the change. True when the read is not cached.
 */
export const covers = (reads: OrgReads, write: OrgWrite): boolean => {
  const newest = newestSettings(reads).get(write.board)
  if (newest === undefined) return true
  const shown = { board: newest.saved, failedRepos: newest.failedRepos }
  const readsAll = (read: Board | Plan) =>
    newest.saved.repos.every((repo) => !readsRepo(shown, repo) || readsRepo(read, repo))
  if (write._tag === "Place") {
    const read = reads.plans.get(write.board)
    return read === undefined || readsAll(read.data)
  }
  const read = reads.boards.get(write.board)
  const column = write._tag === "Move" ? write.cardMove.toColumn : write.request.column
  return (
    read === undefined ||
    (readsAll(read.data) && read.data.columns.some((each) => each.key === column))
  )
}

/** `board` with `settings` in place of its own when they are others, which decide what it shows. */
const boardWith = (board: Board, settings: Settings | undefined): Board => {
  if (settings === undefined || settings.saved === board.board) return board
  const hidden = new Set(settings.saved.hidden)
  return {
    ...board,
    board: settings.saved,
    allColumns: settings.allColumns,
    columns: settings.allColumns.filter((column) => !hidden.has(column.key)),
    failedRepos: settings.failedRepos,
  }
}

/** `plan` with `settings` in place of its own when they are others, which decide what it lists. */
const planWith = (plan: Plan, settings: Settings | undefined): Plan =>
  settings === undefined || settings.saved === plan.board
    ? plan
    : {
        ...plan,
        board: settings.saved,
        columns: settings.allColumns,
        failedRepos: settings.failedRepos,
      }

/** `cards` without those `gone` names; `cards` itself when it has none of them. */
const without = (cards: ReadonlyArray<BoardCard>, gone: ReadonlySet<string>) =>
  cards.some((card) => gone.has(card.key)) ? cards.filter((card) => !gone.has(card.key)) : cards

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
  /** Every issue that shows, as the writes so far leave it. */
  readonly cards: Map<string, BoardCard>
  /** Each board's settings, as the saves so far leave them. */
  readonly settings: Map<string, Settings>
  readonly boards: Map<string, Board>
  readonly lists: Map<string, Plan>
}

/** The plan of `key` with its rank, as the projection has it so far; undefined without one. */
const rankedIn = (plans: ReadonlyMap<string, CardPlan | null>, key: string | null) => {
  if (key === null) return null
  const plan = plans.get(key)
  return plan == null ? undefined : { key, rank: plan.rank }
}

/** Puts `card` on every board and plan as the server's answer will (`withCard`, `withBoardCard`). */
const placeCard = ({ plans, cards, boards, lists }: Projecting, card: BoardCard) => {
  plans.set(card.key, card.plan)
  cards.set(card.key, card)
  for (const [id, board] of boards) boards.set(id, withCard(board, card))
  for (const [id, plan] of lists) lists.set(id, withBoardCard(plan, card))
}

/**
 * A move, with its neighbours as the board it was made on shows them so far, ranked among every
 * plan, and its card placed on every board and plan: its column and plan from the move, the rest
 * as the newest read of it has it.
 */
const projectMove = (projecting: Projecting, write: MoveWrite) => {
  const { plans, boards } = projecting
  const madeOn = boards.get(write.board)
  const card = madeOn?.cards.find((each) => each.key === write.cardMove.key)
  if (madeOn === undefined || card === undefined) return
  const place = moveNeighbours(madeOn.cards, write.cardMove)
  const rank = place === undefined ? undefined : projectedRank(plans, card.key, place)
  if (rank === undefined) return
  const fields = { ...card, plan: plans.get(card.key) ?? null }
  placeCard(projecting, movedCard(fields, write.cardMove.toColumn, rank, write.madeAt))
}

/**
 * A new issue, first in its column on the board it was made on as that board shows it so far,
 * ranked among every plan, and placed on every board and plan under the key it shows with until
 * the server answers.
 */
const projectCreate = (projecting: Projecting, write: CreateWrite) => {
  const madeOn = projecting.boards.get(write.board)
  if (madeOn === undefined) return
  const { column, repo, title } = write.request
  const before = rankedIn(projecting.plans, plannedEnd(madeOn.cards, column, "top"))
  const rank =
    before === undefined
      ? undefined
      : projectedRank(projecting.plans, write.key, { after: null, before, at: null })
  if (rank === undefined) return
  placeCard(projecting, {
    key: write.key,
    repo,
    number: 0,
    title,
    url: "",
    state: "open",
    labels: [],
    assignees: [],
    milestone: null,
    author: { login: "", avatarUrl: "" },
    comments: 0,
    createdAt: write.madeAt,
    updatedAt: write.madeAt,
    closedAt: null,
    column,
    plan: { rank, sprint: null, points: null, epic: null },
    readOnlyReason: null,
  })
}

/**
 * A placement, with its neighbours as the plan it was made on shows them so far, ranked among
 * every plan, and its plan placed on every plan and board as the server's answer will be
 * (`placedPlan`, `withCardPlan`).
 */
const projectPlacement = ({ plans, cards, boards, lists }: Projecting, write: PlaceWrite) => {
  const madeOn = lists.get(write.board)
  const place = madeOn === undefined ? undefined : resolvePlace(madeOn, write.placement)
  const item = madeOn?.items.find((each) => each.key === write.placement.key)
  if (place === undefined || item === undefined) return
  const after = rankedIn(plans, place.afterKey)
  const before = rankedIn(plans, place.beforeKey)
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
  cards.set(item.key, { ...(cards.get(item.key) ?? item), plan })
  for (const [id, list] of lists) lists.set(id, placedPlan(list, { key: item.key, plan }))
  for (const [id, board] of boards) boards.set(id, withCardPlan(board, item.key, plan))
}

/**
 * A save of a board's settings, where the member made it among the writes: from then on the board
 * and its plan show by the settings it sends, as its answer will have them, and every issue as the
 * writes before it leave it goes where they place it. A save that names another version than the
 * board's settings so far changes nothing, since the server refuses it.
 */
const projectSave = (projecting: Projecting, request: UpdateBoardRequest) => {
  const { settings, cards, boards, lists } = projecting
  const known = settings.get(request.board)
  if (known === undefined || known.saved.version !== request.version) return
  const saved = {
    ...known.saved,
    name: request.name,
    repos: request.repos,
    unreadableRepos: request.dropUnreadable ? 0 : known.saved.unreadableRepos,
    columns: request.columns,
    hidden: request.hidden,
    version: request.version + 1,
  }
  const next = savedAs(known, saved, known.readAt)
  settings.set(request.board, next)
  const board = boards.get(request.board)
  if (board !== undefined) boards.set(request.board, withCards(boardWith(board, next), cards))
  const plan = lists.get(request.board)
  if (plan !== undefined) lists.set(request.board, withBoardCards(planWith(plan, next), cards))
}

/**
 * Every cached board and plan of the organization as it shows: `reads` with `queue`'s writes on
 * their way, in the order the member made them. Without writes, it is the base that a write
 * resolves its place from when its turn comes, and that Undo takes its rank from.
 *
 * One projection serves every board and plan, so they agree on the issues they share. A board and
 * its plan show by the board's newest settings that a read of either, or the answer to a save,
 * has: its repositories, its columns, and those it hides, so a write the member makes goes where
 * those settings show, and a write made before them that they no longer take is refused
 * (`refusal`). A save of them on its way shows from where the member made it among the writes
 * (`projectSave`). Each read keeps the settings it was listed under, which say what it lists: a
 * board read lists the open and recently closed issues of the repositories it reads in the columns
 * it shows, a plan read the open issues of the repositories it reads. So a write resolves its place
 * only from a read of the board or plan it was made on that lists what the newest settings show
 * (`covers`), and when its turn comes and that read leaves something out, its board or plan is
 * read first. Each issue shows on every board and plan as the newest read that lists it has it, by
 * the rules that place an answer (`withCards`, `withBoardCards`): its fields, its plan, its column,
 * and whether a board or plan shows it at all. An issue that a newer read leaves out, though that
 * read would show it as the newest read that lists it has it, shows nowhere until a read lists it:
 * someone moved or closed it since, and no read has shown where it went, so no write names it as a
 * neighbour.
 *
 * Then each write in turn names its neighbours on the board or plan it was made on, as the writes
 * before it leave it, and is ranked once among every plan the client knows, as the server ranks
 * it among every plan of the organization: directly after or before a neighbour there is directly
 * after or before it in any set of cards that holds it, so the plans the client cannot see never
 * change the order it shows. Its card or plan then goes on every board and plan as the server's
 * answer will. A new issue shows under a key of its own, first in its column, until the server
 * answers with its number, and a write dropped beside it names the number once the server has
 * answered. A projected rank is only ever compared with ranks of the same projection, and never
 * leaves it: no request, Undo, cache, or held board carries one. A write whose board or plan is
 * not cached, that will not be sent (`refusal`), or that the server will refuse, leaves its issue
 * where it is until the server answers. Without writes, and with reads that agree, each board and
 * plan is the one read.
 */
export const project = (reads: OrgReads, queue: OrgQueue): OrgViews => {
  const newest = newestCards(reads)
  const gone = goneIssues(reads, newest)
  const shown = new Map(
    [...newest].flatMap(([key, { data }]) => (gone.has(key) ? [] : [[key, data] as const])),
  )
  const settings = newestSettings(reads)
  const boards = new Map<string, Board>()
  for (const [id, { data }] of reads.boards) {
    const cards = without(data.cards, gone)
    const board = boardWith(cards === data.cards ? data : { ...data, cards }, settings.get(id))
    boards.set(id, withCards(board, shown))
  }
  const lists = new Map<string, Plan>()
  for (const [id, { data }] of reads.plans) {
    const items = without(data.items, gone)
    const plan = planWith(items === data.items ? data : { ...data, items }, settings.get(id))
    lists.set(id, withBoardCards(plan, shown))
  }
  const plans = new Map([...newest].map(([key, { data }]) => [key, data.plan] as const))
  const projecting = { plans, cards: new Map(shown), settings, boards, lists }
  const saves = [...queue.saving]
  /** Shows the saves the member made before the first `count` writes. */
  const saveBefore = (count: number) => {
    while (saves[0] !== undefined && saves[0].after <= count) {
      projectSave(projecting, saves[0].request)
      saves.shift()
    }
  }
  for (const [index, made] of queue.pending.entries()) {
    saveBefore(index)
    if (refusal(made, queue, boards) !== undefined) continue
    const write = withSavedKeys(made, queue.created)
    if (write._tag === "Move") projectMove(projecting, write)
    else if (write._tag === "Create") projectCreate(projecting, write)
    else projectPlacement(projecting, write)
  }
  saveBefore(queue.pending.length)
  return { boards: projecting.boards, plans: projecting.lists }
}
