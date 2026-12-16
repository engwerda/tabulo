import {
  type Board,
  type BoardCard,
  type CardPlan,
  type ColumnLabel,
  type MovePlace,
  type OrgRepo,
  type Sprint,
  sameIssue,
} from "../../shared/api.ts"
import {
  compareCardOrder,
  optimisticRank,
  type RankedKey,
  rankOrder,
} from "../../shared/card-order.ts"
import { coversSprint, inBoardWindow, sprintListedSince } from "../../shared/closed-window.ts"
import { onceListed } from "../issue/repo-ids.ts"
import type { NameOwners } from "./projection.ts"

/**
 * An organization as the client keys and compares it. Organization names compare without regard to
 * case, and the board's own `org` is lowercased while the address keeps the case it was typed in.
 */
export const orgKey = (org: string) => org.toLowerCase()

/**
 * Whether the server answered `card` as an issue of the organization `org`, by its key's owner: a
 * card edit or new issue that Forgejo followed to a repository transferred since answers the card
 * under the other organization.
 */
export const cardOfOrg = (org: string, card: Pick<BoardCard, "key">) =>
  card.key.startsWith(`${orgKey(org)}/`)

export const everyBoardQueryKey = (org: string) => ["board", orgKey(org)] as const

export const boardQueryKey = (org: string, board: string) =>
  [...everyBoardQueryKey(org), board] as const

/**
 * A board's settings as the server answered the member's last save of them. The board's read keeps
 * the settings it was listed under, so it says which issues its listing covers.
 */
export const savedBoardQueryKey = (org: string, board: string) =>
  [...everyBoardQueryKey(org), "saved", board] as const

export const boardListQueryKey = (org: string) => ["boards", org] as const

/**
 * The organization's cached boards, without its plans and saved settings, whose keys run longer.
 */
export const everyBoardOnly = (org: string) => ({
  queryKey: everyBoardQueryKey(org),
  predicate: ({ queryKey }: { readonly queryKey: ReadonlyArray<unknown> }) =>
    queryKey.length === boardQueryKey(org, "").length,
})

export const boardWriteKey = (org: string) => ["board-write", orgKey(org)] as const

export const moveMutationKey = (org: string) => [...boardWriteKey(org), "move"] as const

/** The mutation key of an organization's settings saves, a column drag's among them. */
export const settingsMutationKey = (org: string) => [...boardWriteKey(org), "settings"] as const

/** Every card of a column in the organization's one order. */
export const columnCards = (cards: ReadonlyArray<ShownCard>, column: string) =>
  cards.filter((card) => card.column === column).sort(compareCardOrder)

export type BoardFilters = {
  /** Logins, ME, or NONE; a card matches when it has any of them. Empty means any. */
  readonly assignee: ReadonlyArray<string>
  /** A milestone title or NONE. */
  readonly milestone: string | null
  /** Full label names or NONE; a card matches when it has any of them. Empty means any. */
  readonly label: ReadonlyArray<string>
  readonly text: string
  /** ALL_ISSUES shows every card; null only the active sprint's while the board has one. */
  readonly sprint: typeof ALL_ISSUES | null
}

/** The sprint filter's value in the address that shows every issue of a board with a sprint. */
export const ALL_ISSUES = "all"

/** Filter values that are not names. Logins cannot contain @; a milestone titled @none loses. */
export const ME = "@me"
export const NONE = "@none"

export const FILTER_PARAMS = {
  assignee: "assignee",
  milestone: "milestone",
  label: "label",
  text: "q",
  sprint: "sprint",
} as const satisfies Record<keyof BoardFilters, string>

export const readFilters = (params: URLSearchParams): BoardFilters => ({
  assignee: params.getAll(FILTER_PARAMS.assignee),
  milestone: params.get(FILTER_PARAMS.milestone),
  label: params.getAll(FILTER_PARAMS.label),
  text: params.get(FILTER_PARAMS.text) ?? "",
  sprint: params.get(FILTER_PARAMS.sprint) === ALL_ISSUES ? ALL_ISSUES : null,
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

/**
 * `params` without the filters that `isFiltered` counts, as Clear leaves them: the board keeps
 * showing the sprint or all issues, as the member chose.
 */
export const withoutFilters = (params: URLSearchParams) => {
  const next = new URLSearchParams(params)
  for (const [filter, param] of Object.entries(FILTER_PARAMS)) {
    if (filter !== "sprint") next.delete(param)
  }
  return next
}

/** `values` with `value` added, or removed when it is there. */
export const toggled = (values: ReadonlyArray<string>, value: string) =>
  values.includes(value) ? values.filter((other) => other !== value) : [...values, value]

/**
 * The sprint whose issues `board` shows, which a new issue made on it joins: its active sprint,
 * unless the address shows all issues (`sprint`, the filter).
 */
export const shownSprint = (board: ShownBoard, sprint: BoardFilters["sprint"]) =>
  sprint === ALL_ISSUES ? null : board.sprint

/**
 * Whether filters other than the sprint's narrow the board: showing the active sprint is the
 * board's own view, not a filter to clear.
 */
export const isFiltered = (filters: BoardFilters) =>
  filters.assignee.length > 0 ||
  filters.milestone !== null ||
  filters.label.length > 0 ||
  filters.text.trim() !== ""

const matchesAssignee = (card: ShownCard, assignee: string, viewer: string) => {
  if (assignee === NONE) return card.assignees.length === 0
  const login = assignee === ME ? viewer : assignee
  return card.assignees.some((candidate) => candidate.login === login)
}

const matchesLabel = (card: ShownCard, label: string) =>
  label === NONE
    ? card.labels.length === 0
    : card.labels.some((candidate) => candidate.name === label)

const matchesText = (card: ShownCard, query: string) => {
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

/**
 * `viewer` is the signed-in login, which ME stands for, and `sprint` the id of the board's active
 * sprint, whose cards alone match unless the filters show ALL_ISSUES; null without one.
 */
export const matchesFilters = (
  card: ShownCard,
  filters: BoardFilters,
  viewer: string,
  sprint: number | null = null,
) =>
  (filters.sprint === ALL_ISSUES || sprint === null || card.plan?.sprint === sprint) &&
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
export const filterChoices = (cards: ReadonlyArray<ShownCard>) => {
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

/** The prefix of the key a new issue shows under until the server answers with its number. */
export const NEW_ISSUE_PREFIX = "new:"

/** Whether `key` names a new issue on its way, which has no number yet. */
export const isNewIssue = (key: string) => key.startsWith(NEW_ISSUE_PREFIX)

/**
 * A new issue on its way, as the pages show it until the server answers (`projectCreate`): it has
 * no number and no repository id yet, so it is the same issue as none (`sameIssue`).
 */
export type NewIssueCard = Omit<BoardCard, "repoId"> & { readonly repoId: null }

/** A card as a page shows it: as the server answered it, or a new issue on its way. */
export type ShownCard = BoardCard | NewIssueCard

/** A board as a page shows it, with the new issues on their way among its cards. */
export type ShownBoard = Omit<Board, "cards"> & { readonly cards: ReadonlyArray<ShownCard> }

/** Whether `card` is one the server answered, not a new issue on its way. */
export const isAnswered = (card: ShownCard): card is BoardCard => card.repoId !== null

/**
 * The React key of a card: its repository's id with its key, so another repository's
 * issue that a read puts under the same key mounts afresh, closing a menu or picker opened on the
 * first, whose choices would otherwise act on the second.
 */
export const cardMountKey = (card: Pick<ShownCard, "key" | "repoId">) =>
  card.repoId === null ? card.key : `${card.repoId}:${card.key}`

/**
 * The card a drag picked up: its key, and the card as the board showed it then, which the drag
 * shows and names, and whose repository and column its move names (`seenFrom`), since a read
 * before the drag starts or during it may put another repository's issue under the same key; none
 * for a new issue on its way.
 */
export type DragPick = { readonly key: string; readonly card: BoardCard | undefined }

/**
 * The pick once the member presses `key`, or a drag of it starts, on a board that shows `cards`:
 * the one already made of that key, or else the card the board shows under it now. A press that
 * never starts a drag, and a drag that ends, let the pick go.
 */
export const pickCard = (
  picked: DragPick | null,
  key: string,
  cards: ReadonlyArray<ShownCard>,
): DragPick => {
  if (picked?.key === key) return picked
  const card = cards.find((each) => each.key === key)
  return { key, card: card !== undefined && isAnswered(card) ? card : undefined }
}

/** How screen readers and notices name a card: by number, or a new issue on its way by title. */
export const cardName = (card: Pick<ShownCard, "key" | "repo" | "number" | "title">) =>
  isNewIssue(card.key) ? `the new issue “${card.title}”` : `${card.repo}#${card.number}`

/** `repo#number`, which names a card in the board's address (`?card=`). */
export const cardRef = (card: Pick<ShownCard, "repo" | "number">) => `${card.repo}#${card.number}`

/** The board's address parameter that opens a card's details, by `cardRef`. */
export const CARD_PARAM = "card"
/**
 * The address parameter that names the Forgejo id of the open card's repository, which keeps the
 * details on that issue whichever issue the board lists under its name.
 */
export const CARD_REPO_PARAM = "cardRepo"

/**
 * `params` opening the details of `card`, on its repository's issue; a new issue on its way, which
 * has no repository id yet, by its name alone.
 */
export const withCardParams = (
  params: URLSearchParams | undefined,
  card: Pick<ShownCard, "repo" | "repoId" | "number">,
) => {
  const next = new URLSearchParams(params)
  next.set(CARD_PARAM, cardRef(card))
  if (card.repoId === null) next.delete(CARD_REPO_PARAM)
  else next.set(CARD_REPO_PARAM, String(card.repoId))
  return next
}

/** `params` with no card's details open. */
export const withoutCardParams = (params: URLSearchParams) => {
  const next = new URLSearchParams(params)
  next.delete(CARD_PARAM)
  next.delete(CARD_REPO_PARAM)
  return next
}

/** The repository id the address names for the open card (`CARD_REPO_PARAM`), if it names one. */
export const cardRepoId = (params: URLSearchParams): number | undefined => {
  const id = Number(params.get(CARD_REPO_PARAM) ?? "")
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

/**
 * The card the panel of `ref` (`cardRef`) shows: the board's card of the repository `repoId` when
 * the panel knows it, under the reference or, once its repository was renamed, under any name by
 * that id and the reference's number; else the first under the reference. `replaced` when the
 * board has the reference only as another repository's issue, as after a rename, so the panel
 * closes rather than show and write that issue.
 */
export const panelCard = (
  cards: ReadonlyArray<ShownCard>,
  ref: string,
  repoId: number | undefined,
) => {
  const answered = cards.filter(isAnswered)
  const named = answered.filter((card) => cardRef(card).toLowerCase() === ref.toLowerCase())
  const number = Number(ref.slice(ref.lastIndexOf("#") + 1))
  const card =
    named.find((each) => repoId === undefined || each.repoId === repoId) ??
    (repoId === undefined
      ? undefined
      : answered.find((each) => each.repoId === repoId && each.number === number))
  return { card, replaced: card === undefined && named.length > 0 }
}

/**
 * Whether the board's read failed to load the repository of the panel's card `ref` (`failedRepos`),
 * which keeps the panel open until a read loads it: the repository `repoId` that the address names,
 * under the name the newest claim gives it (`NameOwners.byRepo`), as the panel follows the issue
 * through a rename; or under the reference's name when no claim names that repository. One the
 * claims put in another organization failed on no board of this one.
 */
export const panelRepoFailed = (
  failedRepos: Board["failedRepos"],
  owners: NameOwners,
  ref: string,
  repoId: number | undefined,
) => {
  const claim = repoId === undefined ? undefined : owners.byRepo.get(repoId)
  const repo = claim === undefined ? ref.slice(0, ref.lastIndexOf("#")).toLowerCase() : claim.name
  return repo !== null && failedRepos.some((failure) => failure.repo.toLowerCase() === repo)
}

/**
 * The card the panel of `ref` shows on `board` (`panelCard`). A read that failed to load the card's
 * repository (`panelRepoFailed`) lists none of its cards, so the panel keeps `kept`, the card it
 * last showed, when that is the issue `ref` and `repoId` name: it stays open, focus and all, until
 * a read loads the repository again.
 */
export const panelCardNow = (
  board: ShownBoard,
  owners: NameOwners,
  ref: string,
  repoId: number | undefined,
  kept: BoardCard | undefined,
) => {
  const found = panelCard(board.cards, ref, repoId)
  const keeps =
    found.card === undefined &&
    !found.replaced &&
    kept !== undefined &&
    panelCard([kept], ref, repoId).card !== undefined &&
    panelRepoFailed(board.failedRepos, owners, ref, repoId)
  return keeps ? { card: kept, replaced: false } : found
}

/**
 * Whether the board as it is now, `live`, has the panel's issue `card`, by its identity. While it
 * does not, as while a read fails to load its repository, the panel offers no move, previous, or
 * next, and the columns mark no card as open, whatever a held layout still shows.
 */
export const panelOnBoard = (live: ShownBoard | undefined, card: BoardCard) =>
  live?.cards.some((each) => sameIssue(each, card)) === true

/**
 * The cards the issue panel's previous and next step through for the open card `shown`: its
 * column's cards that the filters show, in order, with the open card among them even when the
 * filters hide it, and no new issue on its way, which nothing opens. None when `cards` does not
 * have that issue, by its repository's id, as when the panel keeps a card a read failed to load
 * (`panelCardNow`), whatever card `cards` has under its key.
 */
export const panelCards = (
  cards: ReadonlyArray<ShownCard>,
  shown: Pick<BoardCard, "key" | "repoId">,
  visible: (card: ShownCard) => boolean,
) => {
  const open = cards.find((card) => card.key === shown.key && card.repoId === shown.repoId)
  if (open === undefined) return []
  return columnCards(cards, open.column).filter(
    (card) => !isNewIssue(card.key) && (visible(card) || card === open),
  )
}

/** Where a card was dropped: a column, and the cards shown directly above and below the drop. */
export type CardDrop = {
  readonly key: string
  readonly toColumn: string
  readonly afterKey: string | null
  readonly beforeKey: string | null
}

/** An end of a column's planned cards. */
type ColumnEnd = "top" | "bottom"

/**
 * A move of a card to `toColumn`, with its place there as the request carries it: between the
 * planned cards around a drop, as `plannedMove` names them; at the top or bottom of the column's
 * planned cards, which the server finds on the board when the move comes; or where a rank it had
 * sorts, as Undo puts a planned card back.
 */
export type CardMove = {
  readonly key: string
  readonly toColumn: string
  readonly target: MovePlace
}

/**
 * A drop's move: between the planned cards around it, or at an end of the column's planned cards.
 */
export type DropMove = CardMove & { readonly target: Exclude<MovePlace, { _tag: "Rank" }> }

/** The neighbours or the rank a move names among a board's cards. */
type NamedPlace = {
  readonly afterKey: string | null
  readonly beforeKey: string | null
  readonly rank: string | null
}

/** The planned card at `end` of `column` among `cards`, leaving out `key`, the card that moves. */
export const plannedEnd = (
  cards: ReadonlyArray<ShownCard>,
  column: string,
  end: ColumnEnd,
  key: string | null = null,
): string | null => {
  const planned = columnCards(cards, column).filter(
    (card) => card.plan !== null && card.key !== key,
  )
  return (end === "top" ? planned[0] : planned.at(-1))?.key ?? null
}

/** What `move` names among `cards`, an end of its column as the planned card there. */
const namedPlace = (cards: ReadonlyArray<ShownCard>, move: CardMove): NamedPlace => {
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
type DropNeighbours = Pick<CardDrop, "afterKey" | "beforeKey">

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
 * drop between, so a drop below one goes to the bottom of the column's planned cards, and a drop
 * at the top with no planned card below it to their top, as the member sees it; the server finds
 * that end when the move comes. A card without a plan below the drop is no neighbour.
 */
export const plannedMove = (
  planned: (key: string) => boolean,
  { key, toColumn, afterKey, beforeKey }: CardDrop,
): DropMove => {
  const below = beforeKey !== null && planned(beforeKey) ? beforeKey : null
  if (afterKey !== null && !planned(afterKey)) {
    return { key, toColumn, target: { _tag: "End", end: "bottom" } }
  }
  if (afterKey === null && below === null) {
    return { key, toColumn, target: { _tag: "End", end: "top" } }
  }
  return { key, toColumn, target: { _tag: "Between", afterKey, beforeKey: below } }
}

const NEW_PLAN = { sprint: null, points: null, epic: null, listChanges: 0, revision: 0 } as const

/**
 * `plan`, or a new one in the backlog, ranked `rank`, as the server stores it once it writes it:
 * at the next revision.
 */
const rankedPlan = (plan: CardPlan | null, rank: string): CardPlan => ({
  ...(plan ?? NEW_PLAN),
  rank,
  revision: (plan?.revision ?? 0) + 1,
})

/** The planned cards a move names as its neighbours, with their ranks, and the rank it names. */
export type MovePlacement = {
  readonly after: RankedKey | null
  readonly before: RankedKey | null
  readonly at: string | null
}

/**
 * What `move` names among `cards`, the board it is made on, with the neighbours' ranks there: an
 * end of the column as its planned card there, as the server finds it; `find` looks a card up by
 * key. Undefined when the server answers 409 instead: a neighbour without a plan or in another
 * column.
 */
export const moveNeighbours = (
  cards: ReadonlyArray<ShownCard>,
  move: CardMove,
  find: (key: string) => ShownCard | undefined = (key) => cards.find((card) => card.key === key),
): MovePlacement | undefined => {
  const neighbour = (key: string | null): RankedKey | null | undefined => {
    if (key === null) return null
    const card = find(key)
    return card?.plan == null || card.column !== move.toColumn
      ? undefined
      : { key, rank: card.plan.rank }
  }
  const place = namedPlace(cards, move)
  const after = neighbour(place.afterKey)
  const before = neighbour(place.beforeKey)
  if (after === undefined || before === undefined) return undefined
  return { after, before, at: place.rank }
}

/**
 * The column labels (`BoardCard.columnLabels`) a write that puts an issue with `columnLabels` in
 * `toColumn` leaves it with, as `columnWrites` writes them: none in Todo, its own in Done, and
 * that column's alone in a status column.
 */
export const columnLabelsIn = (
  columnLabels: ReadonlyArray<ColumnLabel>,
  toColumn: string,
): ReadonlyArray<ColumnLabel> =>
  toColumn === "todo"
    ? []
    : toColumn === "done"
      ? columnLabels
      : [{ name: toColumn, exclusive: true }]

/**
 * `card` in `toColumn` as a move puts it there: closed in Done, since `closesAt`, when the server
 * closes it, unless it was closed already, and open elsewhere, with the column labels it writes
 * (`columnLabelsIn`).
 */
export const inColumn = <C extends ShownCard>(card: C, toColumn: string, closesAt: string): C => {
  const closed = toColumn === "done"
  return {
    ...card,
    column: toColumn,
    columnLabels: columnLabelsIn(card.columnLabels, toColumn),
    state: closed ? "closed" : "open",
    closedAt: closed ? (card.closedAt ?? closesAt) : null,
  }
}

/** `card` as the server answers a move that puts it in `toColumn` at `rank` (`inColumn`). */
export const movedCard = (
  card: ShownCard,
  toColumn: string,
  rank: string,
  closesAt: string,
): ShownCard & { readonly plan: CardPlan } => ({
  ...inColumn(card, toColumn, closesAt),
  plan: rankedPlan(card.plan, rank),
})

/** The planned cards among `cards` in order, leaving out `key`, the card that moves. */
const rankedOthers = (cards: ReadonlyArray<ShownCard>, key: string) =>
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
const plannedAround = (cards: ReadonlyArray<ShownCard>, card: ShownCard) => {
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
const orderIndex = (cards: ReadonlyArray<ShownCard>, card: ShownCard) => {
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
const columnLandings = (
  cards: ReadonlyArray<ShownCard>,
  visible: (card: ShownCard) => boolean,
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
    const landed = { ...card, column: toColumn, plan: rankedPlan(card.plan, rank) }
    if (!visible(landed)) return { move, index: -1, above: null }
    const index = orderIndex(into, landed)
    return { move, index, above: into[index - 1]?.key ?? null }
  }
}

/** Where a card lands when dropped with `drop`'s neighbours: see `columnLandings`. */
export const cardLanding = (
  cards: ReadonlyArray<ShownCard>,
  visible: (card: ShownCard) => boolean,
  drop: CardDrop,
): Landing => columnLandings(cards, visible, drop.key, drop.toColumn)(drop)

/**
 * Where the dragged card `key` lands over each place of `toColumn`, which shows `keys` during the
 * drag: in the place of the card it is over, or over the column's list (null), the place it shows
 * in, as `neighboursAfterDrop` and `columnLandings` decide them.
 */
export const dragLandings = (
  cards: ReadonlyArray<ShownCard>,
  visible: (card: ShownCard) => boolean,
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
const DIVIDER_PREFIX = "divider:"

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

/** The board with `change` made to the card `key`; the board itself when it does not show it. */
export const replaceCard = <B extends ShownBoard>(
  board: B,
  key: string,
  change: (card: B["cards"][number]) => B["cards"][number],
): B =>
  board.cards.some((card) => card.key === key)
    ? { ...board, cards: board.cards.map((card) => (card.key === key ? change(card) : card)) }
    : board

/** Whether the board's last read of `repo` answered, which a failed read does not. */
export const readsRepo = (
  view: { readonly board: { readonly repos: ReadonlyArray<string> } } & {
    readonly failedRepos: ReadonlyArray<{ readonly repo: string }>
  },
  repo: string,
) => {
  const name = repo.toLowerCase()
  return (
    namesRepo(view.board, repo) &&
    !view.failedRepos.some((failure) => failure.repo.toLowerCase() === name)
  )
}

/**
 * Whether `board`'s settings name `repo`, whatever the case, whether or not its read of the
 * repository failed: the server refuses a write of a repository they do not name (409 off_board).
 */
export const namesRepo = (board: { readonly repos: ReadonlyArray<string> }, repo: string) => {
  const name = repo.toLowerCase()
  return board.repos.some((each) => each.toLowerCase() === name)
}

/**
 * Why a column of a board may not show every card it has: a repository's read failed or was cut
 * short (`failed`), or no read has listed its cards yet (`pending`).
 */
export type Unloaded = "failed" | "pending"

/** Whether `view` names `repo` among the repositories whose read failed. */
const failedIn = (view: { readonly failedRepos: ReadonlyArray<{ readonly repo: string }> }) => {
  const failed = new Set(view.failedRepos.map((failure) => failure.repo.toLowerCase()))
  return (repo: string) => failed.has(repo.toLowerCase())
}

/**
 * The columns of `shown`, a board as it shows by its newest settings, whose cards it may not all
 * show, and why: every column when a repository `shown` reads failed in `read`, the board's own
 * read, or in the read `shown` takes its settings from, as a newer plan read; every column when
 * `read` did not list a repository `shown` reads, as while a save that adds it waits; each column
 * that `read` hid; and Done while `read`'s closed listings did not reach back as far as the window
 * of `shown`'s active sprint needs (`coversSprint`): since its own sprint's `sprintSince` when that
 * is the same sprint, and otherwise since its Done window's start. `shown`'s window says which
 * closed issues Done holds, whatever `read` listed (`showsCard`). Empty when the board has not
 * been read.
 */
export const unloadedColumns = (
  shown: ShownBoard | undefined,
  read: ShownBoard | undefined,
): ReadonlyMap<string, Unloaded> => {
  if (shown === undefined || read === undefined) return new Map()
  const listed = new Set(read.board.repos.map((repo) => repo.toLowerCase()))
  const [failedInRead, failedInShown] = [failedIn(read), failedIn(shown)]
  const failed = shown.board.repos.some((repo) => failedInRead(repo) || failedInShown(repo))
  const unlisted = shown.board.repos.some((repo) => !listed.has(repo.toLowerCase()))
  const readColumns = new Set(read.columns.map((column) => column.key))
  const covered = coversSprint({
    sprint: shown.sprint,
    sprintSince:
      shown.sprint !== null && read.sprint?.id === shown.sprint.id
        ? read.sprintSince
        : read.closedSince,
    sprintLimit: shown.sprintLimit,
  })
  return new Map(
    shown.columns.flatMap((column): Array<[string, Unloaded]> => {
      if (failed) return [[column.key, "failed"]]
      return unlisted || !readColumns.has(column.key) || (!covered && column._tag === "Done")
        ? [[column.key, "pending"]]
        : []
    }),
  )
}

/**
 * A repository a new issue can go to: its name on the board, and the Forgejo id the organization's
 * repository listing names it by, which the new issue sends (`CreateWrite.repoId`).
 */
export type CreatableRepo = Pick<OrgRepo, "name" | "repoId">

/**
 * The repositories of `board` a new issue can go to, each with its id as `listed`, the
 * organization's repository listing, has it, so the server creates nothing once another
 * repository took the name: none that is archived, whose read failed, or that `listed` does not
 * name once (`onceListed`), as while it loads, since the page cannot say which repository the
 * member chose. Names match whatever the case, as Forgejo's do.
 */
export const creatableRepos = (
  board: Pick<ShownBoard, "board" | "failedRepos">,
  listed: ReadonlyArray<OrgRepo> | undefined,
): ReadonlyArray<CreatableRepo> => {
  const byName = new Map(onceListed(listed ?? []).map((repo) => [repo.name.toLowerCase(), repo]))
  const failed = new Set(board.failedRepos.map((failure) => failure.repo.toLowerCase()))
  return board.board.repos.flatMap((name) => {
    const repo = byName.get(name.toLowerCase())
    return repo === undefined || repo.archived || failed.has(name.toLowerCase())
      ? []
      : [{ name, repoId: repo.repoId }]
  })
}

/**
 * The repository a new issue goes to, among `creatable`, by its name and id together: `held`, the
 * one the member chose on the page or the composer showed them, while the board takes it; with
 * none held, the one remembered from before, or else the first. Undefined once the held one left
 * the board, or so that the composer asks for one rather than pick another, once `creatable` or
 * `listed`, the organization's listing, names the held or remembered one under another id or its
 * id under another name: after a rename and another repository took the name, or after a rename
 * while the board still names the old name. A repository so named is never the first either. Names
 * compare whatever the case, as Forgejo's do.
 */
export const composerRepo = (
  creatable: ReadonlyArray<CreatableRepo>,
  held: CreatableRepo | null,
  remembered: CreatableRepo | null,
  listed: ReadonlyArray<CreatableRepo> = creatable,
): CreatableRepo | undefined => {
  const named = (each: CreatableRepo, repo: CreatableRepo) =>
    each.name.toLowerCase() === repo.name.toLowerCase()
  const conflicted = (repo: CreatableRepo) =>
    [...creatable, ...listed].some((each) => named(each, repo) !== (each.repoId === repo.repoId))
  const offered = (repo: CreatableRepo) =>
    creatable.find((each) => named(each, repo) && each.repoId === repo.repoId)
  const first = creatable.find((each) => !conflicted(each))
  if (held !== null) return conflicted(held) ? undefined : offered(held)
  if (remembered === null) return first
  return conflicted(remembered) ? undefined : (offered(remembered) ?? first)
}

/**
 * Whether the board shows `card` where a move or new issue puts it: in its column when the board
 * shows that column and the card's repository, whose read did not fail, and a closed card only
 * when the window of the board's read shows it (`inBoardWindow`): closed within the Done window,
 * or in the board's active sprint since `sprintSince`.
 */
export const showsCard = (board: ShownBoard, card: ShownCard) =>
  board.columns.some((column) => column.key === card.column) &&
  readsRepo(board, card.repo) &&
  inBoardWindow(card, board)

/**
 * `listed` with each of `answers`, by key, where `shows` puts it, whether or not `listed` had it
 * before, and left out where `shows` does not; `listed` itself when nothing changes.
 */
export const withAnswers = <C extends ShownCard>(
  listed: ReadonlyArray<C>,
  answers: ReadonlyMap<string, C>,
  shows: (card: C) => boolean,
): ReadonlyArray<C> => {
  let changed = false
  const keys = new Set<string>()
  const next: Array<C> = []
  for (const card of listed) {
    keys.add(card.key)
    const answer = answers.get(card.key)
    if (answer === undefined) {
      next.push(card)
    } else if (shows(answer)) {
      next.push(answer)
      changed ||= answer !== card
    } else {
      changed = true
    }
  }
  for (const [key, answer] of answers) {
    if (keys.has(key) || !shows(answer)) continue
    next.push(answer)
    changed = true
  }
  return changed ? next : listed
}

/**
 * The board with each of `cards`, by key, where a move or new issue puts it, as the server
 * answered it or, for a move on its way, will answer it: where the board shows it (`showsCard`),
 * whether or not the board showed the card before, and off the board otherwise, as when it moved
 * to a column the board hides. The board itself when nothing changes.
 */
export const withCards = <B extends ShownBoard>(
  board: B,
  cards: ReadonlyMap<string, B["cards"][number]>,
): B => {
  const next = withAnswers(board.cards, cards, (card) => showsCard(board, card))
  return next === board.cards ? board : { ...board, cards: next }
}

/**
 * `board`, a read of it, with `sprint`, a sprint of it that is active as a write the server
 * answered it: one it starts, or its own renamed or redated. Its closed issues show since its first
 * day or the start of the read's closed listings, whichever is later (`sprintListedSince`), since
 * the read lists none closed before, and a card the read then no longer shows (`showsCard`), as one
 * closed before a later first day, leaves, as the next read leaves it out. A sprint of another
 * board, one not active, or one no newer than the board's own changes nothing.
 */
export const withActiveSprint = <B extends ShownBoard>(board: B, sprint: Sprint): B => {
  const own = board.sprint
  if (sprint.board !== board.board.id || sprint.state !== "active") return board
  if (own !== null && (own.id !== sprint.id || own.version >= sprint.version)) return board
  const listedFrom = own === null ? board.closedSince : (board.sprintSince ?? board.closedSince)
  const active = { ...board, sprint, sprintSince: sprintListedSince(listedFrom, sprint.startsOn) }
  const cards = active.cards.filter((card) => showsCard(active, card))
  return cards.length === active.cards.length ? active : { ...active, cards }
}

/**
 * `board` once its active sprint `id` was closed or deleted: no active sprint, and none of the
 * sprint's issues closed before the Done window.
 */
export const withSprintEnded = <B extends ShownBoard>(board: B, id: number): B => {
  if (board.sprint?.id !== id) return board
  const ended = { ...board, sprint: null, sprintSince: null }
  return { ...ended, cards: ended.cards.filter((card) => showsCard(ended, card)) }
}

/** The board with `card` where a move or new issue puts it (`withCards`). */
export const withCard = <B extends ShownBoard>(board: B, card: B["cards"][number]): B =>
  withCards(board, new Map([[card.key, card]]))

/** The board with the plan the server stored for the card `key`, if the board shows it. */
export const withCardPlan = <B extends ShownBoard>(
  board: B,
  key: string,
  plan: CardPlan | null,
): B => replaceCard(board, key, (card) => ({ ...card, plan }))

const samePlacement = (a: ShownCard, b: ShownCard) =>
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
 * The board's filters as they judge a card of `board`: by the board's own active sprint, whose
 * cards alone show unless the address shows all issues (`matchesFilters`).
 */
export type VisibleOn = (board: ShownBoard) => (card: ShownCard) => boolean

/**
 * The board with `held`'s layout, its columns, its active sprint, and where each card is, and
 * everything else from `live`. A card that only `live` has waits, and one that `live` no longer
 * has stays. So does all of `held`'s version of a card that the filters (`visibleOn`), judging it
 * by `held`'s sprint, judge differently in the two, as one whose plan left the active sprint, so
 * another person's change neither shows nor hides it. A change of the active sprint changes the
 * layout, so `held`'s sprint stays while `live` has another. The cards are `held`'s, so the
 * failures and the closed listings' reach that judge whether they are all (`unloadedColumns`)
 * stay `held`'s too. `live` itself when the layouts are the same, each board judged by its own
 * sprint, so nothing waits, and `held` itself when it already is the result, so holding the held
 * board again changes nothing.
 */
export const heldBoard = (held: ShownBoard, live: ShownBoard, visibleOn: VisibleOn): ShownBoard => {
  const seen = visibleOn(held)
  const shows = visibleOn(live)
  const liveCards = new Map(live.cards.map((card) => [card.key, card] as const))
  // `live`'s card of the issue `card` is: none when another repository's issue took its key, as
  // after a rename, so the held card stays as it was and the board changed.
  const liveOf = (card: ShownCard) => {
    const now = liveCards.get(card.key)
    return now?.repoId === card.repoId ? now : undefined
  }
  // By repository too, so another repository's issue under a held key waits as a new card does.
  const heldKeys = new Set(held.cards.map(cardMountKey))
  const sameSprint = held.sprint?.id === live.sprint?.id
  // Cards the filters hide in both boards cannot move anything on screen, so they never wait.
  const sameLayout =
    sameSprint &&
    sameKeys(held.columns, live.columns) &&
    sameKeys(held.allColumns, live.allColumns) &&
    held.cards.every((card) => {
      const now = liveOf(card)
      if (now === undefined) return !seen(card)
      return seen(card) === shows(now) && (!seen(card) || samePlacement(card, now))
    }) &&
    live.cards.every((card) => heldKeys.has(cardMountKey(card)) || !shows(card))
  if (sameLayout) return live
  // The failures of the read the held cards came from, of the repositories the board still reads.
  const repos = new Set(live.board.repos.map((repo) => repo.toLowerCase()))
  const failedRepos = held.failedRepos.filter((failure) => repos.has(failure.repo.toLowerCase()))
  // The result keeps `held`'s sprint, so its filters judge a card as they judge one of `held`.
  const cards = held.cards.map((card) => {
    const now = liveOf(card)
    if (now === undefined || seen(card) !== seen(now)) return card
    if (samePlacement(card, now)) return now
    const { column, state, closedAt } = card
    const placed = { ...now, column, plan: heldPlan(card.plan, now.plan), state, closedAt }
    return sameFields(placed, card) ? card : placed
  })
  const board = {
    ...live,
    columns: held.columns,
    allColumns: held.allColumns,
    sprint: sameSprint ? live.sprint : held.sprint,
    sprintSince: held.sprintSince,
    sprintLimit: held.sprintLimit,
    failedRepos: failedRepos.length === held.failedRepos.length ? held.failedRepos : failedRepos,
  }
  return cards.every((card, index) => card === held.cards[index]) &&
    sameFields({ ...board, cards: held.cards }, held)
    ? held
    : { ...board, cards }
}

type LayoutChanges = {
  readonly added: number
  readonly removed: number
  /** Cards shown in both boards whose column changed. */
  readonly moved: number
}

/**
 * What changed among the cards that the board's filters (`visibleOn`) show in each board, each
 * judged by its own active sprint. Another repository's issue under a card's key removes the card
 * and adds itself.
 */
export const layoutChanges = (
  before: ShownBoard,
  after: ShownBoard,
  visibleOn: VisibleOn,
): LayoutChanges => {
  const columns = (board: ShownBoard) =>
    new Map(
      board.cards
        .filter(visibleOn(board))
        .map((card) => [cardMountKey(card), card.column] as const),
    )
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
 * is held, and `read` the board's own read its cards came from, which judges with it whether they
 * are all (`unloadedColumns`). `following` says why the hold takes every board as it is read: a
 * write of the person's own, while it is pending and until the read that follows it lands, or
 * Refresh, until its read lands.
 */
export type BoardHold = {
  readonly snapshot: ShownBoard | null
  readonly read: ShownBoard | undefined
  readonly following: false | "write" | "refresh"
}

export const NO_HOLD: BoardHold = { snapshot: null, read: undefined, following: false }

/** What the board is doing at one step: in use by the person, writing, or reading. */
export type BoardActivity = {
  readonly using: boolean
  readonly writing: boolean
  readonly reading: boolean
}

/**
 * The hold once the board is `live`, whose own read is `read`. Use keeps the layout of the moment
 * it began, and its end lets the latest layout land. A write makes the hold follow `live` until
 * the write has ended and the read after it has landed, so the person's own changes, their
 * rollbacks, and the board as the server then has it show at once. While a write is pending
 * nothing is held, so a held board never keeps a rank that only the writes on their way give a
 * card. A held board keeps the read its cards came from until it takes `live`'s. `visibleOn` is
 * the board's filters.
 */
export const nextHold = (
  hold: BoardHold,
  live: ShownBoard | undefined,
  read: ShownBoard | undefined,
  { using, writing, reading }: BoardActivity,
  visibleOn: VisibleOn,
): BoardHold => {
  const following = writing ? "write" : reading ? hold.following : false
  const snapshot =
    live === undefined || !using || writing
      ? null
      : hold.following !== false || hold.snapshot === null
        ? live
        : heldBoard(hold.snapshot, live, visibleOn)
  const listed = snapshot === null ? undefined : snapshot === live ? read : hold.read
  return snapshot === hold.snapshot && listed === hold.read && following === hold.following
    ? hold
    : { snapshot, read: listed, following }
}

/**
 * What the board page shows through `hold` of `live`, whose own read is `read`: the held board and
 * the read its cards came from, or, with nothing held, `live` and `read`.
 */
export const shownThrough = (
  hold: BoardHold,
  live: ShownBoard | undefined,
  read: ShownBoard | undefined,
) => (hold.snapshot === null ? { board: live, read } : { board: hold.snapshot, read: hold.read })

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
  readonly board: ShownBoard | undefined
  readonly following: BoardHold["following"]
  readonly fetched: boolean
  readonly announcement: Announcement | null
}

/**
 * What screen readers are told once `now` shows, counting the cards that the board's filters
 * (`visibleOn`) show on each board by its own active sprint. A layout change is announced unless the person's own write brought it, while
 * pending, as it ends, or with the read after it, or no read since the page opened had shown
 * yet, as when it opens on a board read before. `now.fetched` says whether the board was read
 * since the page opened; that read has shown once `now.board` is `live`, not a held board.
 */
export const nextSeen = (
  seen: BoardSeen,
  now: Omit<BoardSeen, "announcement">,
  live: ShownBoard | undefined,
  visibleOn: VisibleOn,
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
      : announceLayout(layoutChanges(seen.board, now.board, visibleOn))
  return {
    board: now.board,
    following: now.following,
    fetched,
    announcement:
      text === null ? seen.announcement : { id: (seen.announcement?.id ?? 0) + 1, text },
  }
}
