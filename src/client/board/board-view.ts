import type {
  Board,
  BoardCard,
  CardPlan,
  CreateCardRequest,
  MoveCardRequest,
} from "../../shared/api.ts"
import {
  compareCardOrder,
  optimisticRank,
  type RankedKey,
  rankOrder,
} from "../../shared/card-order.ts"
import type { OrgWrite } from "./projection.ts"

// Organization names compare without regard to case, and the board's own `org` is lowercased
// while the address keeps the case it was typed in.
export const everyBoardQueryKey = (org: string) => ["board", org.toLowerCase()] as const

export const boardQueryKey = (org: string, board: string) =>
  [...everyBoardQueryKey(org), board] as const

export const boardListQueryKey = (org: string) => ["boards", org] as const

/** The organization's cached boards, without its plans, whose keys run one longer. */
export const everyBoardOnly = (org: string) => ({
  queryKey: everyBoardQueryKey(org),
  predicate: ({ queryKey }: { readonly queryKey: ReadonlyArray<unknown> }) =>
    queryKey.length === boardQueryKey(org, "").length,
})

export const boardWriteKey = (org: string) => ["board-write", org.toLowerCase()] as const

export const moveMutationKey = (org: string) => [...boardWriteKey(org), "move"] as const

/** Every card of a column in the organization's one order. */
export const columnCards = (cards: ReadonlyArray<BoardCard>, column: string) =>
  cards.filter((card) => card.column === column).sort(compareCardOrder)

export type BoardFilters = {
  /** Logins, ME, or NONE; a card matches when it has any of them. Empty means any. */
  readonly assignee: ReadonlyArray<string>
  /** A milestone title or NONE. */
  readonly milestone: string | null
  /** Full label names or NONE; a card matches when it has any of them. Empty means any. */
  readonly label: ReadonlyArray<string>
  readonly text: string
}

/** Filter values that are not names. Logins cannot contain @; a milestone titled @none loses. */
export const ME = "@me"
export const NONE = "@none"

export const FILTER_PARAMS = {
  assignee: "assignee",
  milestone: "milestone",
  label: "label",
  text: "q",
} as const satisfies Record<keyof BoardFilters, string>

export const readFilters = (params: URLSearchParams): BoardFilters => ({
  assignee: params.getAll(FILTER_PARAMS.assignee),
  milestone: params.get(FILTER_PARAMS.milestone),
  label: params.getAll(FILTER_PARAMS.label),
  text: params.get(FILTER_PARAMS.text) ?? "",
})

/** `params` with `filter` set to `values`; no values remove the filter. */
export const withFilter = (
  params: URLSearchParams,
  filter: keyof BoardFilters,
  values: ReadonlyArray<string>,
) => {
  const next = new URLSearchParams(params)
  next.delete(FILTER_PARAMS[filter])
  for (const value of values) if (value !== "") next.append(FILTER_PARAMS[filter], value)
  return next
}

/** `values` with `value` added, or removed when it is there. */
export const toggled = (values: ReadonlyArray<string>, value: string) =>
  values.includes(value) ? values.filter((other) => other !== value) : [...values, value]

export const isFiltered = (filters: BoardFilters) =>
  filters.assignee.length > 0 ||
  filters.milestone !== null ||
  filters.label.length > 0 ||
  filters.text.trim() !== ""

const matchesAssignee = (card: BoardCard, assignee: string, viewer: string) => {
  if (assignee === NONE) return card.assignees.length === 0
  const login = assignee === ME ? viewer : assignee
  return card.assignees.some((candidate) => candidate.login === login)
}

const matchesLabel = (card: BoardCard, label: string) =>
  label === NONE
    ? card.labels.length === 0
    : card.labels.some((candidate) => candidate.name === label)

const matchesText = (card: BoardCard, query: string) => {
  const text = query.trim().toLowerCase()
  if (text === "") return true
  // "#12" names an issue number; plain words also search the title and repo#number.
  if (/^#\d+$/.test(text)) return `#${card.number}` === text
  return (
    card.title.toLowerCase().includes(text) ||
    String(card.number) === text ||
    `${card.repo}#${card.number}`.toLowerCase().includes(text)
  )
}

/** `viewer` is the signed-in login, which ME stands for. */
export const matchesFilters = (card: BoardCard, filters: BoardFilters, viewer: string) =>
  (filters.assignee.length === 0 ||
    filters.assignee.some((assignee) => matchesAssignee(card, assignee, viewer))) &&
  (filters.milestone === null ||
    (filters.milestone === NONE
      ? card.milestone === null
      : card.milestone === filters.milestone)) &&
  (filters.label.length === 0 || filters.label.some((label) => matchesLabel(card, label))) &&
  matchesText(card, filters.text)

const sortedUnique = (values: ReadonlyArray<string>) =>
  [...new Set(values)].sort((a, b) => a.localeCompare(b))

/** The values each filter can take on this board, with the colors and avatars to show. */
export const filterChoices = (cards: ReadonlyArray<BoardCard>) => {
  const avatars = new Map<string, string>()
  const colors = new Map<string, string>()
  for (const card of cards) {
    for (const { login, avatarUrl } of card.assignees) avatars.set(login, avatarUrl)
    for (const { name, color } of card.labels) colors.set(name, color)
  }
  return {
    assignees: sortedUnique([...avatars.keys()]).map((login) => ({
      login,
      avatarUrl: avatars.get(login) ?? "",
    })),
    milestones: sortedUnique(
      cards.flatMap((card) => (card.milestone === null ? [] : [card.milestone])),
    ),
    labels: sortedUnique([...colors.keys()]).map((name) => ({
      name,
      color: colors.get(name) ?? "#a1a1aa",
    })),
  }
}

/** Where a card was dropped: a column, and the cards shown directly above and below the drop. */
export type CardDrop = {
  readonly key: string
  readonly toColumn: string
  readonly afterKey: string | null
  readonly beforeKey: string | null
}

/** An end of a column's planned cards. */
export type ColumnEnd = "top" | "bottom"

/**
 * Where a card goes in its column: between the planned cards around a drop, as `plannedMove`
 * names them; before the column's first planned card or after its last, which the move names
 * when it is sent, so the writes made before it count; or where a rank it had sorts, as Undo
 * puts a planned card back.
 */
export type MoveTarget =
  | {
      readonly _tag: "Between"
      readonly afterKey: string | null
      readonly beforeKey: string | null
    }
  | { readonly _tag: "End"; readonly end: ColumnEnd }
  | { readonly _tag: "Rank"; readonly rank: string }

export type CardMove = {
  readonly key: string
  readonly toColumn: string
  readonly target: MoveTarget
}

/** A drop's move: between the planned cards around it, or at an end of the column's planned cards. */
export type DropMove = CardMove & { readonly target: Exclude<MoveTarget, { _tag: "Rank" }> }

/** The neighbours or the rank a move sends. */
export type MovePlace = {
  readonly afterKey: string | null
  readonly beforeKey: string | null
  readonly rank: string | null
}

/** The planned card at `end` of `column` among `cards`, leaving out `key`, the card that moves. */
export const plannedEnd = (
  cards: ReadonlyArray<BoardCard>,
  column: string,
  end: ColumnEnd,
  key: string | null = null,
): string | null => {
  const planned = columnCards(cards, column).filter(
    (card) => card.plan !== null && card.key !== key,
  )
  return (end === "top" ? planned[0] : planned.at(-1))?.key ?? null
}

/** What `move` sends, with an end of its column named among `cards`. */
export const movePlace = (cards: ReadonlyArray<BoardCard>, move: CardMove): MovePlace => {
  const { target } = move
  switch (target._tag) {
    case "Between":
      return { afterKey: target.afterKey, beforeKey: target.beforeKey, rank: null }
    case "Rank":
      return { afterKey: null, beforeKey: null, rank: target.rank }
    case "End": {
      const neighbour = plannedEnd(cards, move.toColumn, target.end, move.key)
      return target.end === "top"
        ? { afterKey: null, beforeKey: neighbour, rank: null }
        : { afterKey: neighbour, beforeKey: null, rank: null }
    }
  }
}

/** While a card is dragged over another column: that column, and its index among the shown cards. */
export type DragPreview = { readonly key: string; readonly column: string; readonly index: number }

/** The keys `column` shows during a drag, with the dragged card where `preview` puts it. */
export const previewKeys = (
  shownKeys: ReadonlyArray<string>,
  column: string,
  preview: DragPreview | null,
): ReadonlyArray<string> => {
  if (preview === null) return shownKeys
  const others = shownKeys.filter((key) => key !== preview.key)
  if (column !== preview.column) return others
  return [...others.slice(0, preview.index), preview.key, ...others.slice(preview.index)]
}

/** The cards shown directly above and below a drop. */
export type DropNeighbours = Pick<CardDrop, "afterKey" | "beforeKey">

/**
 * The cards above and below `key` once it is dropped on `overKey`, as a sortable list shows it:
 * it takes the place of the card it is over. `overKey` null keeps its place in `keys`, and a
 * card missing from `keys` goes to the end. `keys` is read once for every `overKey`.
 */
export const neighboursAfterDrop = (keys: ReadonlyArray<string>, key: string) => {
  const others = keys.filter((other) => other !== key)
  const from = keys.indexOf(key)
  const position = new Map(keys.map((each, index) => [each, index] as const))
  return (overKey: string | null): DropNeighbours => {
    const to = overKey === null ? from : (position.get(overKey) ?? -1)
    const index = from === -1 ? others.length : to === -1 ? from : to
    return { afterKey: others[index - 1] ?? null, beforeKey: others[index] ?? null }
  }
}

/**
 * The move with the planned cards around the drop as its neighbours, given the cards shown
 * directly above and below it, and which cards have a plan. Cards without a plan have no place to
 * drop between, so a drop below one lands directly after the column's last planned card, which
 * the move names when it is sent, and a card without a plan below the drop is no neighbour.
 */
export const plannedMove = (
  planned: (key: string) => boolean,
  { key, toColumn, afterKey, beforeKey }: CardDrop,
): DropMove => {
  if (afterKey !== null && !planned(afterKey)) {
    return { key, toColumn, target: { _tag: "End", end: "bottom" } }
  }
  return {
    key,
    toColumn,
    target: {
      _tag: "Between",
      afterKey,
      beforeKey: beforeKey !== null && planned(beforeKey) ? beforeKey : null,
    },
  }
}

const NEW_PLAN = { sprint: null, points: null, epic: null } as const

/** The planned cards a move names as its neighbours, with their ranks, and the rank it names. */
export type MovePlacement = {
  readonly after: RankedKey | null
  readonly before: RankedKey | null
  readonly at: string | null
}

/**
 * What `move` names among `cards`, the board it is made on, as `sentMove` sends it, with the
 * neighbours' ranks there; `find` looks a card up by key. Undefined when the server answers 409
 * instead: a neighbour without a plan or in another column.
 */
export const moveNeighbours = (
  cards: ReadonlyArray<BoardCard>,
  move: CardMove,
  find: (key: string) => BoardCard | undefined = (key) => cards.find((card) => card.key === key),
): MovePlacement | undefined => {
  const neighbour = (key: string | null): RankedKey | null | undefined => {
    if (key === null) return null
    const card = find(key)
    return card?.plan == null || card.column !== move.toColumn
      ? undefined
      : { key, rank: card.plan.rank }
  }
  const place = movePlace(cards, move)
  const after = neighbour(place.afterKey)
  const before = neighbour(place.beforeKey)
  if (after === undefined || before === undefined) return undefined
  return { after, before, at: place.rank }
}

/**
 * `card` as the server answers a move that puts it in `toColumn` at `rank`: closed in Done, since
 * `madeAt`, the time the move was made, unless it was closed already, and open elsewhere.
 */
export const movedCard = (
  card: BoardCard,
  toColumn: string,
  rank: string,
  madeAt: string,
): BoardCard & { readonly plan: CardPlan } => {
  const closed = toColumn === "done"
  return {
    ...card,
    column: toColumn,
    plan: { ...(card.plan ?? NEW_PLAN), rank },
    state: closed ? "closed" : "open",
    closedAt: closed ? (card.closedAt ?? madeAt) : null,
  }
}

/** The planned cards among `cards` in order, leaving out `key`, the card that moves. */
const rankedOthers = (cards: ReadonlyArray<BoardCard>, key: string) =>
  rankOrder(
    cards.flatMap(
      (card): Array<RankedKey> =>
        card.plan === null || card.key === key ? [] : [{ key: card.key, rank: card.plan.rank }],
    ),
  )

/**
 * The planned cards directly above and below a planned card in its column, of every card
 * whatever the filters show.
 */
const plannedAround = (cards: ReadonlyArray<BoardCard>, card: BoardCard) => {
  const planned = columnCards(cards, card.column).filter((each) => each.plan !== null)
  const at = planned.findIndex((each) => each.key === card.key)
  return { above: planned[at - 1]?.key ?? null, below: planned[at + 1]?.key ?? null }
}

/**
 * Where a dropped card lands, and what screen readers hear about it: the move it makes, or null
 * when it stays where it is, its index among the cards its column then shows, and the shown card
 * directly above it there.
 */
export type Landing = {
  readonly move: DropMove | null
  readonly index: number
  readonly above: string | null
}

/** The index in `cards`, a column's cards in order, of the first that sorts after `card`. */
const orderIndex = (cards: ReadonlyArray<BoardCard>, card: BoardCard) => {
  let low = 0
  let high = cards.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const other = cards[middle]
    if (other !== undefined && compareCardOrder(other, card) < 0) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Where the card `key` lands when dropped in `toColumn` with each drop's neighbours, the cards
 * shown directly above and below the drop, as `plannedMove` turns them into planned ones. A drop
 * directly above the column's first planned card, with nothing that the filters hide above it,
 * goes to the top of the column, which the move names when it is sent, so it also goes above a
 * new issue made before it that the server has not answered yet. It stays where it is when it is
 * dropped in its own place, or when a planned card lands between the planned cards it already
 * sits between, as a drop among its column's cards without a plan does for the column's last
 * planned card: a request would only move it past issues that other columns and the backlog hold.
 * `visible` is the board's filters. The board's order is read once for every drop, since a
 * keyboard move asks where the card lands over each place of its column.
 */
export const columnLandings = (
  cards: ReadonlyArray<BoardCard>,
  visible: (card: BoardCard) => boolean,
  key: string,
  toColumn: string,
): ((drop: DropNeighbours) => Landing) => {
  const byKey = new Map(cards.map((card) => [card.key, card] as const))
  const find = (cardKey: string) => byKey.get(cardKey)
  const card = find(key)
  if (card === undefined) return () => ({ move: null, index: -1, above: null })
  const shown = (column: string) => columnCards(cards, column).filter(visible)
  const ownKeys = shown(card.column).map((each) => each.key)
  const at = ownKeys.indexOf(key)
  const stay: Landing = { move: null, index: at, above: ownKeys[at - 1] ?? null }
  const own = toColumn === card.column ? neighboursAfterDrop(ownKeys, key)(null) : null
  const around = own !== null && card.plan !== null ? plannedAround(cards, card) : null
  const others = rankedOthers(cards, key)
  const first = plannedEnd(cards, toColumn, "top", key)
  const into = shown(toColumn).filter((each) => each.key !== key)
  const intoIndex = new Map(into.map((each, index) => [each.key, index] as const))
  // A drop below any card without a plan makes the same move, so each move is ranked once.
  const ranks = new Map<string, string | undefined>()
  const rankOf = (move: DropMove) => {
    const { target } = move
    const id =
      target._tag === "End" ? target.end : JSON.stringify([target.afterKey, target.beforeKey])
    if (!ranks.has(id)) {
      const place = moveNeighbours(cards, move, find)
      const current = card.plan?.rank ?? null
      ranks.set(id, place === undefined ? undefined : optimisticRank(others, { ...place, current }))
    }
    return ranks.get(id)
  }
  return (drop) => {
    if (own !== null && own.afterKey === drop.afterKey && own.beforeKey === drop.beforeKey) {
      return stay
    }
    const planned = plannedMove((cardKey) => find(cardKey)?.plan != null, {
      key,
      toColumn,
      ...drop,
    })
    const { target } = planned
    const move: DropMove =
      target._tag === "Between" &&
      target.afterKey === null &&
      target.beforeKey !== null &&
      target.beforeKey === first
        ? { key, toColumn, target: { _tag: "End", end: "top" } }
        : planned
    if (around !== null) {
      const inPlace =
        move.target._tag === "End"
          ? move.target.end === "top"
            ? around.above === null
            : around.below === null
          : move.target.afterKey !== null
            ? move.target.afterKey === around.above
            : move.target.beforeKey === null || move.target.beforeKey === around.below
      if (inPlace) return stay
    }
    const rank = rankOf(move)
    if (rank === undefined) {
      // The server refuses the move, so the card shows where the pointer put it until it does.
      const index = drop.afterKey === null ? 0 : (intoIndex.get(drop.afterKey) ?? -1) + 1
      return { move, index, above: into[index - 1]?.key ?? null }
    }
    const landed = { ...card, column: toColumn, plan: { ...(card.plan ?? NEW_PLAN), rank } }
    if (!visible(landed)) return { move, index: -1, above: null }
    const index = orderIndex(into, landed)
    return { move, index, above: into[index - 1]?.key ?? null }
  }
}

/** Where a card lands when dropped with `drop`'s neighbours: see `columnLandings`. */
export const cardLanding = (
  cards: ReadonlyArray<BoardCard>,
  visible: (card: BoardCard) => boolean,
  drop: CardDrop,
): Landing => columnLandings(cards, visible, drop.key, drop.toColumn)(drop)

/**
 * Where the dragged card `key` lands over each place of `toColumn`, which shows `keys` during the
 * drag: in the place of the card it is over, or over the column's list (null), the place it shows
 * in, as `neighboursAfterDrop` and `columnLandings` decide them.
 */
export const dragLandings = (
  cards: ReadonlyArray<BoardCard>,
  visible: (card: BoardCard) => boolean,
  key: string,
  toColumn: string,
  keys: ReadonlyArray<string>,
): ((overKey: string | null) => Landing) => {
  const landing = columnLandings(cards, visible, key, toColumn)
  const neighbours = neighboursAfterDrop(keys, key)
  return (overKey) => landing(neighbours(overKey))
}

/**
 * Whether two drops land the card in the same place: both leave it where it is, or both move it
 * to the same index of the same column. A keyboard move passes over the places that land the card
 * where it lands now, such as the cards without a plan below the planned ones, so each key press
 * changes where it lands.
 */
export const sameLanding = (a: Landing, b: Landing) =>
  (a.move === null) === (b.move === null) &&
  a.move?.toColumn === b.move?.toColumn &&
  a.index === b.index

/** The divider a column shows above its first card without a plan, among its sortable items. */
export const DIVIDER_PREFIX = "divider:"

export const isDivider = (id: string | number) => String(id).startsWith(DIVIDER_PREFIX)

/**
 * A column's sortable items: `keys`, its cards as shown, with the divider before the first card
 * without a plan when a planned card is above it. The dragged card counts as planned in a column
 * it is dragged into, since every move gives it a plan.
 */
export const columnItems = (
  column: string,
  keys: ReadonlyArray<string>,
  planned: (key: string) => boolean,
  dragged: { readonly key: string; readonly from: string } | null,
): ReadonlyArray<string> => {
  const first = keys.findIndex(
    (key) => !planned(key) && !(key === dragged?.key && dragged.from !== column),
  )
  return first > 0 ? [...keys.slice(0, first), DIVIDER_PREFIX + column, ...keys.slice(first)] : keys
}

/**
 * The index in `items`, a column's sortable items, that moves the dragged card `key` to where
 * `landing` puts it: as an array move from where it is shown, above the divider for a move, since
 * every move gives it a plan.
 */
export const landingSlot = (
  items: ReadonlyArray<string>,
  key: string,
  landing: Landing,
): number => {
  if (landing.move === null) return items.indexOf(key)
  const others = items.filter((item) => item !== key)
  return landing.above === null ? 0 : others.indexOf(landing.above) + 1
}

/**
 * The move that puts `card` back where it is. A planned card names its rank, which takes it back
 * among the plans of other columns and the backlog too. Nothing takes an issue back out of the
 * plan, so one without a plan lands directly after its column's last planned card, as a drop
 * among the column's cards without a plan does.
 */
export const undoMove = (card: BoardCard): CardMove => ({
  key: card.key,
  toColumn: card.column,
  target:
    card.plan === null ? { _tag: "End", end: "bottom" } : { _tag: "Rank", rank: card.plan.rank },
})

/**
 * A card move on its way to the server. `cardMove` is what the member chose; the neighbours it
 * names, the column it says the card is in, and the Undo it offers come from the board as the
 * server has it when the move's turn comes (`sentMove`).
 */
export type MoveWrite = {
  readonly _tag: "Move"
  /** The board it was made on. */
  readonly board: string
  readonly cardMove: CardMove
  /** When it was made, which a move to Done shows as the card's close until the server answers. */
  readonly madeAt: string
  /** Whether it is an Undo, which offers no Undo of its own. */
  readonly undoing: boolean
  /**
   * The organization's moves and placements that were on their way when it was made, in the order
   * they were made. Where the board showed the card and its neighbours rests on them.
   */
  readonly ahead: ReadonlyArray<OrgWrite>
  /**
   * The request as the board showed it, with the column it showed the card in. Sent as it is when
   * the board has no card to send from.
   */
  readonly request: MoveCardRequest
}

/**
 * The move a member makes on `board`, which shows the writes on their way, of which `ahead` lists
 * the organization's. `shownColumn` is the column the member sees the card in, which a held board
 * may keep from before someone else moved it, so the server refuses a move made on a layout that
 * is out of date. Undefined when the board does not show the card.
 */
export const madeMove = (
  board: Board,
  cardMove: CardMove,
  made: {
    readonly ahead: ReadonlyArray<OrgWrite>
    readonly undoing: boolean
    readonly madeAt: string
    readonly shownColumn?: string | undefined
  },
): MoveWrite | undefined => {
  const card = board.cards.find((each) => each.key === cardMove.key)
  if (card === undefined) return undefined
  return {
    _tag: "Move",
    board: board.board.id,
    cardMove,
    madeAt: made.madeAt,
    undoing: made.undoing,
    ahead: made.ahead,
    request: {
      org: board.org,
      repo: card.repo,
      number: card.number,
      fromColumn: made.shownColumn ?? card.column,
      toColumn: cardMove.toColumn,
      ...movePlace(board.cards, cardMove),
    },
  }
}

/** The member's moves of the same card that were on their way when `write` was made. */
const earlierMoves = (write: MoveWrite) =>
  write.ahead.filter(
    (earlier): earlier is MoveWrite =>
      earlier._tag === "Move" && earlier.cardMove.key === write.cardMove.key,
  )

/**
 * The first of the member's earlier moves of the same card that the server did not save, among
 * `unsaved`, the organization's writes that ended without being saved. The board showed `write`'s
 * card where that move would have put it, so `write` is not sent. Undefined when there is none.
 */
export const unsavedBasis = (write: MoveWrite, unsaved: ReadonlyArray<OrgWrite>) =>
  earlierMoves(write).find((earlier) => unsaved.includes(earlier))

/**
 * Whether a later move of the same card, made on top of `write`, is among `pending`. It is not
 * sent when `write` fails, and its notice tells how both went.
 */
export const movedAgain = (write: MoveWrite, pending: ReadonlyArray<OrgWrite>) =>
  pending.some((later) => later._tag === "Move" && earlierMoves(later).includes(write))

/**
 * What a move sends when its turn comes, and the Undo it then offers, from `stored`: the board it
 * was made on as the server has it once the writes made before it are stored. An end of a column
 * names its card there, also when a settings save since changed the board's repositories or
 * columns, and Undo takes the card back to the column and rank the server has. A move made on top
 * of the member's own earlier moves of the card, which the server saved since, names the column
 * the server has. Any other move names the column the board showed, so the server refuses a move
 * made on a layout that someone else has changed. Without the card, as when the board has left the
 * cache, the move goes as the board showed it, without an Undo.
 */
export const sentMove = (
  stored: Board | undefined,
  write: MoveWrite,
): { readonly request: MoveCardRequest; readonly undo: CardMove | null } => {
  const card = stored?.cards.find((each) => each.key === write.cardMove.key)
  if (stored === undefined || card === undefined) return { request: write.request, undo: null }
  return {
    request: {
      ...write.request,
      fromColumn: earlierMoves(write).length === 0 ? write.request.fromColumn : card.column,
      ...movePlace(stored.cards, write.cardMove),
    },
    undo: write.undoing ? null : undoMove(card),
  }
}

/** A new issue on its way to the server, made on `board`. */
export type CreateWrite = { readonly board: string; readonly request: CreateCardRequest }

/**
 * What a new issue sends when its turn comes: before the first planned card of its column on
 * `stored`, the board it was made on as the server has it once the writes made before it are
 * stored. Without that board, the request as the board showed it.
 */
export const sentCreate = (stored: Board | undefined, request: CreateCardRequest) =>
  stored === undefined
    ? request
    : { ...request, beforeKey: plannedEnd(stored.cards, request.column, "top") }

export const replaceCard = (board: Board, key: string, change: (card: BoardCard) => BoardCard) => ({
  ...board,
  cards: board.cards.map((card) => (card.key === key ? change(card) : card)),
})

/** Whether the board's last read of `repo` answered, which a failed read does not. */
export const readsRepo = (
  view: { readonly board: { readonly repos: ReadonlyArray<string> } } & {
    readonly failedRepos: ReadonlyArray<{ readonly repo: string }>
  },
  repo: string,
) => {
  const name = repo.toLowerCase()
  return (
    view.board.repos.some((each) => each.toLowerCase() === name) &&
    !view.failedRepos.some((failure) => failure.repo.toLowerCase() === name)
  )
}

/**
 * The board with a card where a move or new issue puts it, as the server answered it or, for a
 * move on its way, will answer it: in its column when the board shows that column and the card's
 * repository, whose read did not fail, whether or not the board showed the card before, and off
 * the board otherwise, as when it moved to a column the board hides.
 */
export const withCard = (board: Board, card: BoardCard): Board => {
  const shown =
    board.columns.some((column) => column.key === card.column) && readsRepo(board, card.repo)
  const listed = board.cards.some((each) => each.key === card.key)
  if (!shown) {
    return listed ? { ...board, cards: board.cards.filter((each) => each.key !== card.key) } : board
  }
  return listed
    ? replaceCard(board, card.key, () => card)
    : { ...board, cards: [...board.cards, card] }
}

/** The board with the plan the server stored for the card `key`, if the board shows it. */
export const withCardPlan = (board: Board, key: string, plan: CardPlan | null): Board =>
  board.cards.some((card) => card.key === key)
    ? replaceCard(board, key, (card) => ({ ...card, plan }))
    : board

const samePlacement = (a: BoardCard, b: BoardCard) =>
  a.column === b.column &&
  a.plan?.rank === b.plan?.rank &&
  a.state === b.state &&
  a.closedAt === b.closedAt

export const sameKeys = (a: ReadonlyArray<{ key: string }>, b: ReadonlyArray<{ key: string }>) =>
  a.length === b.length && a.every((column, index) => column.key === b[index]?.key)

const sameFields = <T extends object>(a: T, b: T) =>
  (Object.keys(a) as Array<keyof T>).every((field) => a[field] === b[field])

/**
 * A held card's plan: its held rank, which places it, with the rest of its plan as it is now.
 * Without a plan in either, the held one, which places the card among those without a plan.
 */
const heldPlan = (held: CardPlan | null, live: CardPlan | null): CardPlan | null => {
  if (held === null || live === null) return held
  const plan = { ...live, rank: held.rank }
  return sameFields(plan, held) ? held : plan
}

/**
 * The board with `held`'s layout, its columns and where each card is, and everything else from
 * `live`. A card that only `live` has waits, and one that `live` no longer has stays. So does
 * all of `held`'s version of a card that `visible`, the board's filters, judges differently in
 * the two, so another person's change neither shows nor hides it. `live` itself when the layouts
 * are the same, so nothing waits, and `held` itself when it already is the result, so holding
 * the held board again changes nothing.
 */
export const heldBoard = (
  held: Board,
  live: Board,
  visible: (card: BoardCard) => boolean,
): Board => {
  const liveCards = new Map(live.cards.map((card) => [card.key, card] as const))
  const heldKeys = new Set(held.cards.map((card) => card.key))
  // Cards the filters hide in both boards cannot move anything on screen, so they never wait.
  const sameLayout =
    sameKeys(held.columns, live.columns) &&
    sameKeys(held.allColumns, live.allColumns) &&
    held.cards.every((card) => {
      const now = liveCards.get(card.key)
      if (now === undefined) return !visible(card)
      return visible(card) === visible(now) && (!visible(card) || samePlacement(card, now))
    }) &&
    live.cards.every((card) => heldKeys.has(card.key) || !visible(card))
  if (sameLayout) return live
  const cards = held.cards.map((card) => {
    const now = liveCards.get(card.key)
    if (now === undefined || visible(card) !== visible(now)) return card
    if (samePlacement(card, now)) return now
    const { column, state, closedAt } = card
    const placed = { ...now, column, plan: heldPlan(card.plan, now.plan), state, closedAt }
    return sameFields(placed, card) ? card : placed
  })
  const board = { ...live, columns: held.columns, allColumns: held.allColumns }
  return cards.every((card, index) => card === held.cards[index]) &&
    sameFields({ ...board, cards: held.cards }, held)
    ? held
    : { ...board, cards }
}

export type LayoutChanges = {
  readonly added: number
  readonly removed: number
  /** Cards shown in both boards whose column changed. */
  readonly moved: number
}

/** What changed among the cards that `visible`, the board's filters, shows in each board. */
export const layoutChanges = (
  before: Board,
  after: Board,
  visible: (card: BoardCard) => boolean,
): LayoutChanges => {
  const columns = (board: Board) =>
    new Map(board.cards.filter(visible).map((card) => [card.key, card.column] as const))
  const columnBefore = columns(before)
  const columnAfter = columns(after)
  const keysOnly = (a: Map<string, string>, b: Map<string, string>) =>
    [...a.keys()].filter((key) => !b.has(key)).length
  return {
    added: keysOnly(columnAfter, columnBefore),
    removed: keysOnly(columnBefore, columnAfter),
    moved: [...columnAfter].filter(([key, column]) => {
      const was = columnBefore.get(key)
      return was !== undefined && was !== column
    }).length,
  }
}

/** "Board updated: 2 added, 1 moved", or null when no card was added, moved, or removed. */
export const announceLayout = ({ added, moved, removed }: LayoutChanges) => {
  const parts = [
    [added, "added"],
    [moved, "moved"],
    [removed, "removed"],
  ] as const
  const said = parts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`)
  return said.length === 0 ? null : `Board updated: ${said.join(", ")}`
}

/**
 * `snapshot` is the board as it last showed while the person uses the board, null when nothing
 * is held. `following` says why the hold takes every board as it is read: a write of the
 * person's own, while it is pending and until the read that follows it lands, or Refresh, until
 * its read lands.
 */
export type BoardHold = {
  readonly snapshot: Board | null
  readonly following: false | "write" | "refresh"
}

export const NO_HOLD: BoardHold = { snapshot: null, following: false }

/** What the board is doing at one step: in use by the person, writing, or reading. */
export type BoardActivity = {
  readonly using: boolean
  readonly writing: boolean
  readonly reading: boolean
}

/**
 * The hold once the board is `live`. Use keeps the layout of the moment it began, and its end
 * lets the latest layout land. A write makes the hold follow `live` until the write has ended and
 * the read after it has landed, so the person's own changes, their rollbacks, and the board as
 * the server then has it show at once. While a write is pending nothing is held, so a held board
 * never keeps a rank that only the writes on their way give a card. `visible` is the board's
 * filters.
 */
export const nextHold = (
  hold: BoardHold,
  live: Board | undefined,
  { using, writing, reading }: BoardActivity,
  visible: (card: BoardCard) => boolean,
): BoardHold => {
  const following = writing ? "write" : reading ? hold.following : false
  const snapshot =
    live === undefined || !using || writing
      ? null
      : hold.following !== false || hold.snapshot === null
        ? live
        : heldBoard(hold.snapshot, live, visible)
  return snapshot === hold.snapshot && following === hold.following ? hold : { snapshot, following }
}

/**
 * The hold once Refresh asks for what waits, and the board's next read, to show at once. A
 * write's read keeps following as the write's, so it stays unannounced.
 */
export const landHold = (hold: BoardHold): BoardHold =>
  hold.following === false ? { ...hold, following: "refresh" } : hold

/** Keyed, so the same words said twice are announced twice. */
export type Announcement = { readonly id: number; readonly text: string }

/**
 * What screen readers were last told about the board: the board that showed, why the hold then
 * followed reads, whether a read since the page opened has shown, and the latest announcement.
 */
export type BoardSeen = {
  readonly board: Board | undefined
  readonly following: BoardHold["following"]
  readonly fetched: boolean
  readonly announcement: Announcement | null
}

/**
 * What screen readers are told once `now` shows, counting the cards that `visible`, the board's
 * filters, shows. A layout change is announced unless the person's own write brought it, while
 * pending, as it ends, or with the read after it, or no read since the page opened had shown
 * yet, as when it opens on a board read before. `now.fetched` says whether the board was read
 * since the page opened; that read has shown once `now.board` is `live`, not a held board.
 */
export const nextSeen = (
  seen: BoardSeen,
  now: Omit<BoardSeen, "announcement">,
  live: Board | undefined,
  visible: (card: BoardCard) => boolean,
): BoardSeen => {
  const fetched = seen.fetched || (now.fetched && now.board === live)
  if (seen.board === now.board && seen.following === now.following && seen.fetched === fetched) {
    return seen
  }
  const text =
    seen.board === now.board ||
    seen.board === undefined ||
    now.board === undefined ||
    seen.following === "write" ||
    now.following === "write" ||
    !seen.fetched
      ? null
      : announceLayout(layoutChanges(seen.board, now.board, visible))
  return {
    board: now.board,
    following: now.following,
    fetched,
    announcement:
      text === null ? seen.announcement : { id: (seen.announcement?.id ?? 0) + 1, text },
  }
}
