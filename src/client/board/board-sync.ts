import {
  hashKey,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
  replaceEqualDeep,
} from "@tanstack/react-query"
import type {
  Board,
  BoardCard,
  CardPlan,
  CreateCardRequest,
  CreateCardResult,
  CreateSprintRequest,
  DeleteBoardRequest,
  MoveCardRequest,
  MoveCardResult,
  PlaceIssueRequest,
  Plan,
  PlanResult,
  SavedBoard,
  SetPointsRequest,
  Sprint,
  SprintDeleted,
  SprintVersionRequest,
  UpdateBoardRequest,
  UpdateSprintRequest,
} from "../../shared/api.ts"
import {
  type IdentityKey,
  type IssueIdentity,
  identityKey,
  laterPlan,
  sameIssue,
} from "../../shared/api.ts"
import { failedRequestAs, isNotFound, keepReadTimes, RequestFailed, readTimesOf } from "../api.ts"
import {
  compareSprints,
  everyPlanQueryKey,
  placedPlan,
  placeMutationKey,
  placeScope,
  planQueryKey,
  replaceItem,
  sprintMutationKey,
  withBoardCard,
  withBoardCards,
} from "../plan/plan-view.ts"
import {
  boardQueryKey,
  boardWriteKey,
  everyBoardOnly,
  everyBoardQueryKey,
  moveMutationKey,
  replaceCard,
  savedBoardQueryKey,
  settingsMutationKey,
  showsCard,
  withAnswers,
  withCardPlan,
} from "./board-view.ts"
import type { SprintNow } from "./placement-outcome.ts"
import {
  identityOf,
  newestBoardSettings,
  newestCards,
  type OrgReads,
  type OrgViews,
  overlappingReads,
  project,
  type Read,
  type ReadRef,
} from "./projection.ts"
import {
  type Ahead,
  type BoardChange,
  type CreateWrite,
  isSprintDelete,
  type MoveWrite,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  type PointsWrite,
  refusal,
  type SavedAnswer,
  type SprintDelete,
  type SprintWrite,
  sentCreate,
  sentEstimate,
  sentMove,
  sentPlacement,
} from "./writes.ts"

const [BOARD_READ] = everyBoardQueryKey("")
const [BOARD_WRITE] = boardWriteKey("")

/** Whether a board write of the organization is pending, so a read now could undo it on screen. */
export const writingBoards = (queryClient: QueryClient, org: string) =>
  queryClient.isMutating({ mutationKey: boardWriteKey(org) }) > 0

const isAnswer = (data: unknown): data is object => typeof data === "object" && data !== null

/**
 * TanStack Query's structural sharing, which dates what it keeps by when the read of `next` was
 * sent (`readTimesOf`): `previous` itself, when the answers are equal, is now the newer read's.
 */
const sharedAsSent = (previous: unknown, next: unknown) => {
  const shared = replaceEqualDeep(previous, next)
  if (isAnswer(next) && isAnswer(shared)) keepReadTimes(next, shared)
  return shared
}

/**
 * Keeps every board and plan read in the cache for the session, also once no page shows it: each
 * may hold the newest facts of an issue, or the newest settings of a board, which every board and
 * plan shows (`project`). An organization has at most `MAX_BOARDS` boards, each with a board and a
 * plan. Each read stays dated by when it was sent (`sharedAsSent`).
 */
export const keepBoardReads = (queryClient: QueryClient) =>
  queryClient.setQueryDefaults([BOARD_READ], {
    gcTime: Number.POSITIVE_INFINITY,
    structuralSharing: sharedAsSent,
  })

/**
 * By query client, organization, and issue identity (`identityOf`), the newest plan the server
 * answered this session (`keepNewestPlans`). Each organization's map is replaced, never changed, so
 * a view can tell whether it is the one it projected from.
 */
const newestPlans = new WeakMap<QueryClient, Map<string, ReadonlyMap<string, CardPlan>>>()

/** Whether two plans of an issue say the same. */
const samePlan = (a: CardPlan, b: CardPlan) =>
  a.revision === b.revision &&
  a.rank === b.rank &&
  a.sprint === b.sprint &&
  a.points === b.points &&
  a.listChanges === b.listChanges &&
  a.epic?.id === b.epic?.id &&
  a.epic?.title === b.epic?.title

/**
 * Keeps each plan of `answered` that is newer than the one kept of its issue, by revision, or of the
 * same revision and says otherwise, as the later answer (`keepNewestPlans`).
 */
const learnPlans = (
  queryClient: QueryClient,
  org: string,
  answered: Iterable<IssueIdentity & { readonly plan: CardPlan | null }>,
) => {
  const orgs = newestPlans.get(queryClient)
  if (orgs === undefined) return
  const name = org.toLowerCase()
  const kept = orgs.get(name) ?? new Map<string, CardPlan>()
  let learnt: Map<string, CardPlan> | undefined
  for (const answer of answered) {
    const { plan } = answer
    if (plan === null || answer.repoId === null) continue
    const id = identityOf(answer)
    const known = (learnt ?? kept).get(id)
    if (known !== undefined && (laterPlan(known, plan) || samePlan(known, plan))) continue
    learnt ??= new Map(kept)
    learnt.set(id, plan)
  }
  if (learnt !== undefined) orgs.set(name, learnt)
}

const NO_PLANS: ReadonlyMap<string, CardPlan> = new Map()

/** The newest plan the server answered of each issue of `org` this session (`keepNewestPlans`). */
const knownPlans = (queryClient: QueryClient, org: string): ReadonlyMap<string, CardPlan> =>
  newestPlans.get(queryClient)?.get(org.toLowerCase()) ?? NO_PLANS

/**
 * Keeps, for the session, the newest plan the server answered of each issue of every organization,
 * by its identity: the plan of the highest revision, or of two of one revision the later answer,
 * so a write that broke the rule that every write of a plan raises its revision heals at the next
 * read. It only grows: every answer the cache takes counts, a read's or a write's stored answer,
 * which each `store` function also keeps when no cache lists its issue under its key, and one that
 * a later read of its view replaced still does. Every view shows an issue with that plan unless a
 * read that lists it has one as late (`OrgReads.known`, `newestCards`), so a read that no longer
 * lists an issue does not take its newest plan away. It lives as long as `queryClient`, whose cache
 * nothing clears; answers what stops it.
 */
export const keepNewestPlans = (queryClient: QueryClient) => {
  if (!newestPlans.has(queryClient)) newestPlans.set(queryClient, new Map())
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    const { queryKey, queryHash, state } = event.query
    const [scope, org] = queryKey
    if (scope !== BOARD_READ || typeof org !== "string" || state.data === undefined) return
    const id = String(queryKey.at(-1))
    if (queryHash === hashKey(boardQueryKey(org, id))) {
      learnPlans(queryClient, org, (state.data as Board).cards)
    } else if (queryHash === hashKey(planQueryKey(org, id))) {
      learnPlans(queryClient, org, (state.data as Plan).items)
    }
  })
}

/**
 * Makes every mutation keyed under `boardWriteKey(org)` a board write. When one starts, it stops
 * the organization's board reads in flight, whose answers predate it. When the organization's last
 * pending write ends, it stops the reads that started meanwhile and reads the boards again, once,
 * however many writes ended with it, and lets go of the writes that ended, which the writes that
 * the board's moves, new issues, and placements keep (`KEPT_WRITES`). A board's first read would
 * otherwise not restart: the read again joins a read in flight while the board has no answer yet.
 */
export const syncBoardsWithWrites = (queryClient: QueryClient) => {
  const writes = queryClient.getMutationCache()
  return writes.subscribe((event) => {
    if (event.type !== "updated") return
    const [scope, org] = event.mutation.options.mutationKey ?? []
    if (scope !== BOARD_WRITE || typeof org !== "string") return
    const started = event.action.type === "pending"
    const ended =
      (event.action.type === "success" || event.action.type === "error") &&
      !writingBoards(queryClient, org)
    if (!started && !ended) return
    const boards = { queryKey: everyBoardQueryKey(org) }
    void queryClient.cancelQueries(boards)
    if (!ended) return
    void queryClient.invalidateQueries(boards)
    for (const write of writes.findAll({ mutationKey: boardWriteKey(org) })) {
      if (write.state.status !== "pending") writes.remove(write)
    }
  })
}

/**
 * Reads again, once, the views of two reads of an organization that were on their way together and
 * disagree about an issue, one leaving it out or saying otherwise of what Forgejo decides than the
 * newest read that lists it (`overlappingReads`): either may have reached the server last, so the
 * views show the issue as the newest read that lists it has it until reads that overlap neither
 * land. It reads the other read's view first, then the newest one's, one after the other, so the
 * two new reads do not overlap; a read that lands meanwhile is looked at once they did. It reads
 * nothing while a write of the organization is pending, whose end reads the boards and plans
 * again, nor a view no page read itself.
 */
export const settleOverlappingReads = (queryClient: QueryClient) => {
  const settling = new Set<string>()
  // When each view's read the last settling started from was sent, by organization and view.
  const settled = new Map<string, number>()
  const settle = async (org: string) => {
    if (settling.has(org) || writingBoards(queryClient, org)) return
    const reads = orgReads(queryClient, org)
    const sentAt = (ref: ReadRef) =>
      (ref.kind === "board" ? reads.boards : reads.plans).get(ref.board)?.readAt
    const name = (ref: ReadRef) => JSON.stringify([org, ref.kind, ref.board])
    const fresh = (ref: ReadRef) => settled.get(name(ref)) !== sentAt(ref)
    const views = new Map<string, ReadRef>()
    for (const { other, newest } of overlappingReads(reads)) {
      if (fresh(other) || fresh(newest)) {
        views.set(name(other), other)
        views.set(name(newest), newest)
      }
    }
    if (views.size === 0) return
    settling.add(org)
    try {
      for (const [view, ref] of views) settled.set(view, sentAt(ref) ?? 0)
      for (const ref of views.values()) {
        if (writingBoards(queryClient, org)) break
        const queryKey =
          ref.kind === "board" ? boardQueryKey(org, ref.board) : planQueryKey(org, ref.board)
        const query = queryClient.getQueryCache().find({ queryKey, exact: true })
        if (query?.options.queryFn === undefined) continue
        await queryClient.refetchQueries({ queryKey, exact: true, type: "all" })
      }
    } finally {
      settling.delete(org)
    }
    await settle(org)
  }
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    const [scope, org] = event.query.queryKey
    if (scope === BOARD_READ && typeof org === "string") void settle(org)
  })
}

/**
 * Changes a cached board or plan without changing when its read was sent, which says whose
 * Forgejo facts are newest when two caches disagree (`project`). Nothing when it is not cached.
 */
export const editCached = <A>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  edit: (data: A) => A,
) => {
  const readAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt
  queryClient.setQueryData<A>(
    queryKey,
    (data) => {
      if (data === undefined) return data
      const edited = edit(data)
      if (isAnswer(data) && isAnswer(edited)) keepReadTimes(data, edited)
      return edited
    },
    readAt === undefined ? {} : { updatedAt: readAt },
  )
}

/**
 * `editCached` for every cached query that `filters` finds, but a board or plan that answered 404,
 * which every view leaves out (`orgReads`): an edit would store its last answer as current again.
 */
const editEveryCached = <A>(
  queryClient: QueryClient,
  filters: QueryFilters,
  edit: (data: A) => A,
) => {
  for (const { queryKey, state } of queryClient.getQueryCache().findAll(filters)) {
    if (!isNotFound(state.error)) editCached(queryClient, queryKey, edit)
  }
}

/**
 * Shows a board move or new issue as the server answered it on every cached plan and board of the
 * organization: in its column and at its rank on every board read that shows that column and its
 * repository, by the settings it was listed under or by the board's newest settings, and off every
 * other. A read so keeps every card its own settings show, or the views would take the card for one
 * someone moved since (`project`), and a board whose newest settings read a repository that its
 * read did not still holds the card, as a closed one that no plan lists. A read that has a later
 * plan of the issue than the answer (`laterPlan`) was made after it, and keeps its plan. A move on
 * its way shows on them by the same rules (`project`).
 */
export const storeBoardCard = (queryClient: QueryClient, org: string, card: BoardCard) => {
  learnPlans(queryClient, org, [card])
  /** The answer as a read that lists `cards` takes it. */
  const keepingLaterPlan = (cards: ReadonlyArray<BoardCard>) => {
    const cached = cards.find((each) => each.key === card.key)
    return cached !== undefined && sameIssue(cached, card) && laterPlan(cached.plan, card.plan)
      ? { ...card, plan: cached.plan }
      : card
  }
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    withBoardCard(plan, keepingLaterPlan(plan.items)),
  )
  const newest = newestBoardSettings(orgReads(queryClient, org))
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (read) => {
    const kept = keepingLaterPlan(read.cards)
    const shown = showsCard(read, kept) || showsCard(newest(read), kept)
    const cards = withAnswers(read.cards, new Map([[kept.key, kept]]), () => shown)
    return cards === read.cards ? read : { ...read, cards }
  })
  readAgainInFlight(queryClient, org)
}

/**
 * Counts a comment the member added to the issue `key` on every cached plan and board of the
 * organization, which all show the issue as its newest read has it.
 */
export const storeComment = (queryClient: QueryClient, org: string, key: string) => {
  const counted = (card: BoardCard) => ({ ...card, comments: card.comments + 1 })
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    replaceItem(plan, key, counted),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    replaceCard(board, key, counted),
  )
}

/**
 * Stores the settings the server answered a save of a board's settings with, which every view of
 * the board shows from then on (`project`). The board's read keeps the settings it was listed
 * under until the board is read again.
 */
export const storeSavedBoard = (queryClient: QueryClient, org: string, saved: SavedBoard) =>
  queryClient.setQueryData(savedBoardQueryKey(org, saved.id), saved)

/**
 * Shows the plan the server stored for a placement or an estimate on every cached plan and board of
 * the organization whose card of the key is the same issue (`sameIssue`).
 */
export const storePlan = (queryClient: QueryClient, org: string, result: PlanResult) => {
  learnPlans(queryClient, org, [result])
  // A read that has a later plan of the issue than the answer was made after that save, and one
  // whose card of the key is another issue, of a repository renamed away since, lists none of it.
  const keeps = (cards: ReadonlyArray<BoardCard>) =>
    cards.some(
      (card) =>
        card.key === result.key && (!sameIssue(card, result) || laterPlan(card.plan, result.plan)),
    )
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    keeps(plan.items) ? plan : placedPlan(plan, result),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    keeps(board.cards) ? board : withCardPlan(board, result.key, result.plan),
  )
  readAgainInFlight(queryClient, org)
}

/**
 * Shows a sprint as the server answered a write of it on every cached plan of its board: added,
 * or in place of the sprint with its id, in the order the server answers sprints in.
 */
export const storeSprint = (queryClient: QueryClient, org: string, sprint: Sprint) => {
  editEveryCached<Plan>(queryClient, { queryKey: planQueryKey(org, sprint.board) }, (plan) => ({
    ...plan,
    sprints: [...plan.sprints.filter((known) => known.id !== sprint.id), sprint].sort(
      compareSprints,
    ),
    unlisted: { [sprint.id]: 0, ...plan.unlisted },
  }))
  readAgainInFlight(queryClient, org)
}

/**
 * Takes a sprint the server deleted off every cached plan of the organization, and puts the issues
 * the deletion's answer names (`returned`) in the backlog on every cached plan and board with the
 * plan it answered, as the server did, one a cache has as New among them, but not on a cached card
 * of the key that is another issue (`sameIssue`); a plan lists its closed ones no more. An issue it
 * does not name stays as cached until a read shows where it is (`sprintWrites` reads again when a
 * cache has one in the sprint), and so does one a cache has no earlier plan of (`laterPlan`), as a
 * read made after the deletion has.
 */
export const storeSprintDeleted = (
  queryClient: QueryClient,
  org: string,
  sprint: number,
  { returned: answered }: SprintDeleted,
) => {
  learnPlans(queryClient, org, answered)
  const answers = new Map(answered.map((each) => [each.key, each]))
  const returned = (card: BoardCard): BoardCard => {
    const answer = answers.get(card.key)
    return answer === undefined || !sameIssue(card, answer) || !laterPlan(answer.plan, card.plan)
      ? card
      : { ...card, plan: answer.plan }
  }
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) => {
    const { [sprint]: _, ...unlisted } = plan.unlisted
    const without = {
      ...plan,
      sprints: plan.sprints.filter((known) => known.id !== sprint),
      unlisted,
    }
    const cards = new Map(
      plan.items.flatMap((item) => {
        const card = returned(item)
        return card === item ? [] : [[item.key, card]]
      }),
    )
    return withBoardCards(without, cards)
  })
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) => {
    const cards = board.cards.map(returned)
    return cards.every((card, index) => card === board.cards[index]) ? board : { ...board, cards }
  })
  readAgainInFlight(queryClient, org)
}

/**
 * Starts again every read of the organization's boards and plans in flight. Its answer may predate
 * a write the server has just stored, and it would land as the newest read and show the write's
 * issue where it was before. A read that no page shows is let go, and the last write's end reads
 * its board or plan again.
 */
const readAgainInFlight = (queryClient: QueryClient, org: string) => {
  const reading = queryClient
    .getQueryCache()
    .findAll({ queryKey: everyBoardQueryKey(org), fetchStatus: "fetching" })
  for (const { queryKey } of reading) {
    void queryClient.cancelQueries({ queryKey, exact: true })
    void queryClient.refetchQueries({ queryKey, exact: true })
  }
}

/**
 * The organization's cached boards, plans, and saved settings as the server answered them, and
 * when: a board or plan by when its read was sent and when its answer came (`readTimesOf`), which
 * tell which read the server answered later, whichever lands first, unless the two were on their
 * way together; saved settings, or a read the page did not date, by when the answer landed. A
 * board that answered 404 keeps its last answer in the cache, which nothing may act on.
 */
export const orgReads = (queryClient: QueryClient, org: string): OrgReads => {
  const boards = new Map<string, Read<Board>>()
  const plans = new Map<string, Read<Plan>>()
  const saved = new Map<string, Read<SavedBoard>>()
  for (const { queryKey, queryHash, state } of queryClient
    .getQueryCache()
    .findAll({ queryKey: everyBoardQueryKey(org) })) {
    if (state.data === undefined || isNotFound(state.error)) continue
    const id = String(queryKey.at(-1))
    const times = isAnswer(state.data) ? readTimesOf(state.data) : undefined
    const read = {
      readAt: times?.sentAt ?? state.dataUpdatedAt,
      landedAt: times?.landedAt ?? state.dataUpdatedAt,
    }
    if (queryHash === hashKey(boardQueryKey(org, id))) {
      boards.set(id, { data: state.data as Board, ...read })
    } else if (queryHash === hashKey(planQueryKey(org, id))) {
      plans.set(id, { data: state.data as Plan, ...read })
    } else if (queryHash === hashKey(savedBoardQueryKey(org, id))) {
      saved.set(id, { data: state.data as SavedBoard, ...read })
    }
  }
  return { boards, plans, saved, known: knownPlans(queryClient, org) }
}

/**
 * What became of a sprint of the organization as the client holds it now (`SprintNow`): a deletion
 * of the member's on its way removes it, which waits before any write made now; no cached read of a
 * plan lists it, as once someone deleted it or the server saved the member's deletion of it
 * (`storeSprintDeleted`); or a cached read lists it.
 */
export const sprintNow = (queryClient: QueryClient, org: string) => {
  const plans = [...orgReads(queryClient, org).plans.values()]
  const deleting = new Set(
    orgQueue(queryClient, org).changing.flatMap((change) =>
      change._tag === "Sprint" && isSprintDelete(change.write) ? [change.write.sprint] : [],
    ),
  )
  return (sprint: number): SprintNow => {
    if (deleting.has(sprint)) return "deleting"
    return plans.some(({ data }) => data.sprints.some((each) => each.id === sprint))
      ? "listed"
      : "gone"
  }
}

/**
 * How long a card move, new issue, placement, or estimate stays in the mutation cache once it ends:
 * until the organization's last pending write ends (`syncBoardsWithWrites`). A write on its way
 * rests on how each write made before it ended (`orgQueue`), however long it waits, as offline.
 */
const KEPT_WRITES = { gcTime: Number.POSITIVE_INFINITY } as const

const isOrgWrite = (variables: unknown): variables is OrgWrite => {
  const tag = (variables as { readonly _tag?: unknown } | undefined)?._tag
  return tag === "Move" || tag === "Place" || tag === "Create" || tag === "Points"
}

/** The organization's writes as the mutation cache holds them, in the order made. */
export const orgQueue = (queryClient: QueryClient, org: string): OrgQueue => {
  const pending: Array<OrgWrite> = []
  const changing: Array<BoardChange> = []
  const failed = new Map<OrgWrite, Error>()
  const unplaced: Array<OrgWrite> = []
  const created = new Map<string, string>()
  const answers = new Map<OrgWrite, SavedAnswer>()
  const deletions = new Map<SprintDelete, Error | SprintDeleted>()
  const settings = hashKey(settingsMutationKey(org))
  const sprints = hashKey(sprintMutationKey(org))
  for (const { options, state } of queryClient
    .getMutationCache()
    .findAll({ mutationKey: boardWriteKey(org) })) {
    const { variables: write, status, error } = state
    const key = options.mutationKey
    if (status === "pending" && key !== undefined && hashKey(key) === settings) {
      changing.push({
        _tag: "Settings",
        request: write as UpdateBoardRequest,
        after: pending.length,
      })
    }
    // A mutation the cache has just added is idle, and has no write yet.
    if (key !== undefined && hashKey(key) === sprints && status !== "idle") {
      const sprint = write as SprintWrite
      if (status === "pending")
        changing.push({ _tag: "Sprint", write: sprint, after: pending.length })
      else if (isSprintDelete(sprint) && status === "success") {
        deletions.set(sprint, state.data as SprintDeleted)
      } else if (isSprintDelete(sprint) && error !== null) deletions.set(sprint, error)
    }
    if (!isOrgWrite(write)) continue
    if (status === "pending") pending.push(write)
    if (status === "error" && error !== null) failed.set(write, error)
    if (status !== "success") continue
    const answer = state.data as SavedAnswer & { readonly orderSaved?: boolean }
    answers.set(write, answer)
    if (answer.orderSaved === false) unplaced.push(write)
    if (write._tag === "Create" && "card" in answer) created.set(write.key, answer.card.key)
  }
  return { pending, changing, failed, unplaced, created, answers, deletions }
}

/** The organization's writes on their way, in the order the member made them. */
export const pendingWrites = (queryClient: QueryClient, org: string): ReadonlyArray<OrgWrite> =>
  orgQueue(queryClient, org).pending

/**
 * Lets go of the cached reads of a board that is gone, deleted or answered 404 to a write, so no
 * page offers a write on it from a read that predates the deletion. A read that a page shows is
 * read again, and its 404 shows the missing board there and leaves it out of every view
 * (`orgReads`).
 */
export const dropBoardReads = (queryClient: QueryClient, org: string, board: string) => {
  for (const queryKey of [
    boardQueryKey(org, board),
    planQueryKey(org, board),
    savedBoardQueryKey(org, board),
  ]) {
    queryClient.removeQueries({ queryKey, exact: true, type: "inactive" })
    void queryClient.invalidateQueries({ queryKey, exact: true })
  }
}

/**
 * Sends a write, and lets go of the cached reads of the board it names when the server answers
 * that the board is gone.
 */
const sendTo = async <A>(
  queryClient: QueryClient,
  write: { readonly org: string; readonly board: string },
  send: () => Promise<A>,
) => {
  try {
    return await send()
  } catch (error) {
    if (error instanceof RequestFailed && error.code === "board_not_found") {
      dropBoardReads(queryClient, write.org, write.board)
    }
    throw error
  }
}

/** The organization's cached boards and plans as they show now, with every write on its way. */
export const orgViews = (queryClient: QueryClient, org: string): OrgViews =>
  project(orgReads(queryClient, org), orgQueue(queryClient, org))

/**
 * The organization's writes on their way as the member makes a write now, which of them put each
 * issue where the pages show it, which a drop made now rests on, and each issue as the newest read
 * that lists it has it, which a drop made now keeps of its neighbours.
 */
export const writesAhead = (queryClient: QueryClient, org: string): Ahead => {
  const queue = orgQueue(queryClient, org)
  const reads = orgReads(queryClient, org)
  const views = project(reads, queue)
  return {
    writes: queue.pending,
    placedBy: views.placedBy,
    read: newestCards(reads),
    settings: new Map(
      [...views.boards, ...views.plans].map(([id, view]) => [id, view.board] as const),
    ),
    changing: queue.changing,
  }
}

/**
 * Runs `undo` once no write of the organization is pending; otherwise `wait` says so and offers it
 * again. Undo names the rank a card had, which the board can show where the server will put it
 * only among ranks the server has stored, never among the ranks the writes on their way show.
 */
export const undoWhenSaved = (
  queryClient: QueryClient,
  org: string,
  undo: () => void,
  wait: (again: () => void) => void,
) => {
  const attempt = () => (writingBoards(queryClient, org) ? wait(attempt) : undo())
  attempt()
}

/** How a board write reads a board or plan of the organization. */
export type BoardReads = {
  readonly board: (org: string, board: string) => Promise<Board>
  readonly plan: (org: string, board: string) => Promise<Plan>
}

/** How many of the reads past those a page shows or a write on its way was made on go at once. */
const READS_AT_ONCE = 4

/**
 * Reads again the organization's cached boards and plans that a page shows, that a write on its
 * way was made on, a sprint write's plan among them, or that list an issue the write that ended may
 * have changed (`changed`), shown or not, and stores the answers: what the member sees, what the
 * writes on their way show over, and every read a later write may build on, since a page that shows
 * a cached read shows it before its own read lands. Every other board and plan reads itself again
 * when a page shows it, once no write is pending. The reads a page shows and those writes were made
 * on, as they are when the reads begin, go first, all at once, then the rest `READS_AT_ONCE` at a
 * time. A read that answered 404 is not read again, and a board whose read answers that it is gone
 * has its reads dropped (`dropBoardReads`), so it costs one 404 and not one for each write that may
 * have been saved. The reads go past the query cache, so a write that starts meanwhile, which stops
 * the organization's reads, does not stop these. A read that fails leaves its board or plan as it
 * was.
 */
const readBoardsAgain = async (
  queryClient: QueryClient,
  org: string,
  reads: BoardReads,
  changed: (card: BoardCard) => boolean,
) => {
  readAgainInFlight(queryClient, org)
  const { pending, changing } = orgQueue(queryClient, org)
  const madeOn = new Set(
    [
      ...pending.flatMap((write) =>
        write._tag === "Points"
          ? []
          : [
              write._tag === "Place"
                ? planQueryKey(org, write.board)
                : boardQueryKey(org, write.board),
            ],
      ),
      ...changing.flatMap((change) =>
        change._tag === "Sprint" ? [planQueryKey(org, change.write.board)] : [],
      ),
    ].map(hashKey),
  )
  const cache = queryClient.getQueryCache()
  // Which reads go first is decided once, before any read: a page the member opens or leaves while
  // they are on their way changes which reads are shown, and would otherwise move a read from one
  // group to the other, which then reads it twice or never.
  const reading = [
    ...cache.findAll(everyBoardOnly(org)).map((query) => ({
      query,
      cards: (query.state.data as Board | undefined)?.cards ?? [],
      read: (board: string) => reads.board(org, board),
    })),
    ...cache.findAll({ queryKey: everyPlanQueryKey(org) }).map((query) => ({
      query,
      cards: (query.state.data as Plan | undefined)?.items ?? [],
      read: (board: string) => reads.plan(org, board),
    })),
  ]
    .map((each) => ({
      ...each,
      first: each.query.getObserversCount() > 0 || madeOn.has(each.query.queryHash),
    }))
    .filter(
      ({ query, cards, first }) => !isNotFound(query.state.error) && (first || cards.some(changed)),
    )
  /** Whether the cache still holds `query`, which `dropBoardReads` lets go of once its board is gone. */
  const held = (query: Query) => cache.get(query.queryHash) === query
  const readAgain = async ({ query, read }: (typeof reading)[number]) => {
    if (!held(query)) return
    const board = String(query.queryKey.at(-1))
    try {
      const answer = await read(board)
      if (held(query)) queryClient.setQueryData(query.queryKey, answer)
    } catch (error) {
      if (error instanceof RequestFailed && error.code === "board_not_found") {
        dropBoardReads(queryClient, org, board)
      }
    }
  }
  const rest = reading.filter(({ first }) => !first)
  await Promise.all(reading.filter(({ first }) => first).map(readAgain))
  await Promise.all(
    Array.from({ length: Math.min(READS_AT_ONCE, rest.length) }, async () => {
      for (let next = rest.shift(); next !== undefined; next = rest.shift()) await readAgain(next)
    }),
  )
}

/**
 * Sends a placement, estimate, or sprint write with `send`. When it fails in a way that does not
 * say the server did not save it (`failedRequestAs`), as offline or on an error of 500 and above,
 * the server may have saved it, so the boards and plans are read again (`readBoardsAgain`), those
 * that list an issue it may have changed (`changed`) among them, before the write queued behind it
 * starts, and the pages show what the server has. A read that fails leaves its board or plan as it
 * was, and the queue goes on.
 */
const readAgainUnlessNotSaved = async <A>(
  queryClient: QueryClient,
  org: string,
  reads: BoardReads,
  changed: (card: BoardCard) => boolean,
  send: () => Promise<A>,
) => {
  try {
    return await send()
  } catch (error) {
    if (failedRequestAs(error) === "unknown") {
      await readBoardsAgain(queryClient, org, reads, changed)
    }
    throw error
  }
}

/**
 * Whether `card`, an issue a cached read of `org` lists, is in the sprint `deleted` deletes, which
 * may return it to the backlog: as the read has it, or as the newest plan the server answered of it
 * has it (`keepNewestPlans`), so a read that lists the issue in any list is read again.
 */
const inDeleted =
  (queryClient: QueryClient, org: string, deleted: SprintDelete) => (card: BoardCard) =>
    card.plan?.sprint === deleted.sprint ||
    knownPlans(queryClient, org).get(identityOf(card))?.sprint === deleted.sprint

/**
 * What every card move of the organization shares, wherever it is made: it waits for the writes
 * made before it, the Plan page's placements among them, then sends what the member made, never
 * read from a cache (`sentMove`). It is not sent when an earlier move of the same card was not
 * saved (`MoveSkipped`), or when it was dropped beside an issue whose move or placement made
 * before it was not saved (`NeighbourNotSaved`). `send` makes the request; its answer comes back
 * with the request, and says where the card was, which the move's Undo puts it back to. A move
 * that Forgejo applied only in part changed the issue in ways the client cannot tell, so every
 * cached board and plan of the organization that a page shows or a write on its way was made on is
 * read again with `reads` before the write queued behind it starts.
 */
export const moveWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: MoveCardRequest) => Promise<MoveCardResult>,
  reads: BoardReads,
) => ({
  mutationKey: moveMutationKey(org),
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: async (write: MoveWrite) => {
    const queue = orgQueue(queryClient, org)
    const refused = refusal(write, queue)
    if (refused !== undefined) throw refused
    const request = sentMove(write, queue.created)
    try {
      return { ...(await sendTo(queryClient, write, () => send(request))), request }
    } catch (error) {
      // Forgejo changed the issue under the name the move sent.
      if (error instanceof RequestFailed && error.code === "move_partly_applied") {
        await readBoardsAgain(queryClient, org, reads, (card) => card.key === write.cardMove.key)
      }
      throw error
    }
  },
})

/**
 * What every placement of the organization shares: it waits for the writes made before it, the
 * board's moves among them, then sends what the member made, never read from a cache
 * (`sentPlacement`). It names every list, with its count of list changes, that the member's own
 * writes can have left its issue in: the one the newest read had it in when the member made it, as
 * the member's placements of the issue and deletions of sprints on their way then left it by how
 * each ended (`placedFrom`), so the server refuses it only once someone else moved the issue since
 * or a neighbour is in another list. It is not sent when it was dropped beside an issue whose move
 * or placement made before it was not saved (`NeighbourNotSaved`). One that may have been saved is
 * read again with `reads` before the write queued behind it starts (`readAgainUnlessNotSaved`). As
 * the member makes it, it decides where its issue ends, so it closes the notice about the issue
 * (`notices`, `placementNotices`), whose Retry would name the lists the issue was in before.
 */
export const placeWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: PlaceIssueRequest) => Promise<PlanResult>,
  reads: BoardReads,
  notices: { readonly close: (key: IdentityKey) => void },
) => ({
  mutationKey: placeMutationKey(org),
  scope: placeScope(org),
  ...KEPT_WRITES,
  // By the issue's identity: a placement of an issue that took its name since closes none.
  onMutate: (write: PlaceWrite) => notices.close(identityKey(write.org, write.shown)),
  mutationFn: async (write: PlaceWrite) => {
    const queue = orgQueue(queryClient, org)
    const refused = refusal(write, queue)
    if (refused !== undefined) throw refused
    return readAgainUnlessNotSaved(
      queryClient,
      org,
      reads,
      (card) => sameIssue(card, write.shown),
      () => sendTo(queryClient, write, () => send(sentPlacement(write, queue))),
    )
  },
})

/**
 * What every estimate of the organization shares: it waits for the writes made before it, the
 * board's moves and the Plan page's placements among them, then sends what the member set, never
 * read from a cache (`sentEstimate`). It names no neighbour, so nothing refuses it before it goes.
 * Its answer is stored (`storePlan`, in the page's `onSuccess`) before the write queued behind it
 * starts. One that may have been saved is read again with `reads` before the write queued behind
 * it starts (`readAgainUnlessNotSaved`). As it goes, `notices` learn the revision of the newest plan
 * of its issue the server answered, which a read after a lost answer must pass to show it saved.
 */
export const pointsWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: SetPointsRequest) => Promise<PlanResult>,
  reads: BoardReads,
  notices: { readonly sent: (write: PointsWrite, revision: number) => void },
) => ({
  mutationKey: [...boardWriteKey(org), "points"],
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: (write: PointsWrite) => {
    notices.sent(write, knownPlans(queryClient, org).get(identityOf(write))?.revision ?? 0)
    return readAgainUnlessNotSaved(
      queryClient,
      org,
      reads,
      (card) => sameIssue(card, write),
      () => send(sentEstimate(write)),
    )
  },
})

/**
 * What every save of a board's settings shares, a column drag's among them: it goes in the
 * organization's one queue with its moves, new issues, and placements, so the server has the saved
 * settings, or the stored ones when the save fails, when a write the member made after it comes.
 * Its answer is stored (`storeSavedBoard`, in the page's `onSuccess`) before that write starts.
 * While it waits, every view of the board shows by the settings it sends (`project`). A board that
 * is gone has its cached reads dropped (`dropBoardReads`).
 */
export const settingsWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: UpdateBoardRequest) => Promise<SavedBoard>,
) => ({
  mutationKey: settingsMutationKey(org),
  scope: placeScope(org),
  mutationFn: (request: UpdateBoardRequest) => sendTo(queryClient, request, () => send(request)),
})

/** How a sprint write reaches the server, by what it does. */
export type SprintSends = {
  readonly create: (request: CreateSprintRequest) => Promise<Sprint>
  readonly update: (request: UpdateSprintRequest) => Promise<Sprint>
  readonly start: (request: SprintVersionRequest) => Promise<Sprint>
  readonly delete: (request: SprintVersionRequest) => Promise<SprintDeleted>
}

/**
 * What a sprint write sends: what the member made, never read from a cache. It answers the sprint
 * as stored, or for a deletion the issues it returned to the backlog.
 */
const sendSprint = (write: SprintWrite, sends: SprintSends): Promise<Sprint | SprintDeleted> => {
  const { org, sprint } = write
  switch (write._tag) {
    case "SprintCreate":
      return sends.create({ org, board: write.board, ...write.fields })
    case "SprintUpdate":
      return sends.update({ org, sprint, version: write.version, ...write.fields })
    case "SprintStart":
      return sends.start({ org, sprint, version: write.version })
    case "SprintDelete":
      return sends.delete({ org, sprint, version: write.version })
  }
}

/**
 * Whether a cached board or plan of `org` has an issue in the sprint `deleted` deleted that its
 * answer does not name: the answer names only the issues the member can read that the server
 * checked, so the deletion may have returned it to the backlog, and only a read tells.
 */
const leftOut = (
  queryClient: QueryClient,
  org: string,
  deleted: SprintDelete,
  answer: SprintDeleted,
) => {
  const { boards, plans } = orgReads(queryClient, org)
  const cards = [
    ...[...boards.values()].flatMap(({ data }) => data.cards),
    ...[...plans.values()].flatMap(({ data }) => data.items),
  ]
  const inSprint = inDeleted(queryClient, org, deleted)
  return cards.some(
    (card) => inSprint(card) && !answer.returned.some((returned) => sameIssue(returned, card)),
  )
}

/**
 * What every sprint write shares: it goes in the organization's one queue with its moves, new
 * issues, placements, and estimates, so a placement the member makes after it reaches the server
 * once the sprint is saved, or failed. While it waits, the plan of its board shows it (`project`).
 * Its answer, the sprint as stored or the issues a delete returned, is stored (`storeSprint`,
 * `storeSprintDeleted`, in the page's `onSuccess`) before the next write starts. A refusal is shown
 * and never sent again, and a board that is gone has its cached reads dropped (`dropBoardReads`).
 * One that may have been saved is read again with `reads` before the next write starts
 * (`readAgainUnlessNotSaved`), and so is a saved deletion whose answer leaves out an issue a cache
 * has in its sprint (`leftOut`), so a placement the member makes once it ended names where the
 * issue is; one made while it waits names both lists (`endedAs`).
 */
export const sprintWrites = (
  queryClient: QueryClient,
  org: string,
  sends: SprintSends,
  reads: BoardReads,
) => ({
  mutationKey: sprintMutationKey(org),
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: async (write: SprintWrite) => {
    // A deletion may have returned its sprint's issues to the backlog; no other sprint write moves
    // an issue.
    const changed = isSprintDelete(write) ? inDeleted(queryClient, org, write) : () => false
    const answer = await readAgainUnlessNotSaved(queryClient, org, reads, changed, () =>
      sendTo(queryClient, write, () => sendSprint(write, sends)),
    )
    if (isSprintDelete(write) && leftOut(queryClient, org, write, answer as SprintDeleted)) {
      await readBoardsAgain(queryClient, org, reads, changed)
    }
    return answer
  },
})

/**
 * What every deletion of a board shares: it goes in the organization's one queue, after the writes
 * the member made on the board before it. A board someone else deleted first has its cached reads
 * dropped as well (`dropBoardReads`).
 */
export const boardDeletes = (
  queryClient: QueryClient,
  org: string,
  send: (request: DeleteBoardRequest) => Promise<void>,
) => ({
  mutationKey: [...boardWriteKey(org), "delete"],
  scope: placeScope(org),
  mutationFn: (request: DeleteBoardRequest) => sendTo(queryClient, request, () => send(request)),
})

/**
 * What every new issue of the organization shares: it waits for the writes made before it, then
 * sends what the member made (`sentCreate`), which the server puts at the top of its column on the
 * board as it is then.
 */
export const createWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: CreateCardRequest) => Promise<CreateCardResult>,
) => ({
  mutationKey: [...boardWriteKey(org), "create"],
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: (write: CreateWrite) => sendTo(queryClient, write, () => send(sentCreate(write))),
})
