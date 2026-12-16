import {
  hashKey,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryFunctionContext,
  type QueryKey,
  replaceEqualDeep,
} from "@tanstack/react-query"
import type {
  Board,
  BoardCard,
  BoardColumn,
  BoardSprintList,
  CardPlan,
  CardUpdateResult,
  CloseSprintRequest,
  CloseSprintResult,
  CreateCardRequest,
  CreateCardResult,
  CreateEpicRequest,
  CreateSprintRequest,
  DeleteBoardRequest,
  DeleteEpicRequest,
  EpicResult,
  Epics,
  IssueOptions,
  MoveCardRequest,
  MoveCardResult,
  OpenEpics,
  OptionLabel,
  PlaceIssueRequest,
  Plan,
  PlanResult,
  SavedBoard,
  SetEpicRequest,
  SetPointsRequest,
  Sprint,
  SprintDeleted,
  SprintVersionRequest,
  UpdateBoardRequest,
  UpdateEpicRequest,
  UpdateSprintRequest,
} from "../../shared/api.ts"
import {
  type IdentityKey,
  type InList,
  type IssueIdentity,
  identityKey,
  laterPlan,
  MAX_SPRINT_HISTORY,
  sameIssue,
} from "../../shared/api.ts"
import {
  answeredAt,
  failedRequestAs,
  type HeardNames,
  hearNames,
  isNotFound,
  keepAnswerTime,
  keepReadTimes,
  mayHaveSaved,
  type ReadTimes,
  RequestFailed,
  readClock,
  readTimesOf,
  sharedAsRead,
} from "../api.ts"
import { changesChips, type EpicRecordWrite, epicRecordMutationKey } from "../epics/epic-writes.ts"
import { epicsQueryKey, openEpicsQueryKey } from "../epics/epics-view.ts"
import {
  ISSUE_OPTIONS,
  learnAsked,
  learnHeld,
  refusalsOf,
  subscribeRefusals,
} from "../issue/panel-issue.ts"
import {
  type CachedPlan,
  compareSprints,
  everyPlanQueryKey,
  historyQueryKey,
  listsCard,
  openEpicsRead,
  placedPlan,
  placeMutationKey,
  placeScope,
  planQueryKey,
  sprintMutationKey,
  withBoardCard,
  withBoardCards,
  withTakenOff,
  withUnnamed,
} from "../plan/plan-view.ts"
import {
  boardQueryKey,
  boardWriteKey,
  cardOfOrg,
  everyBoardOnly,
  everyBoardQueryKey,
  moveMutationKey,
  orgKey,
  savedBoardQueryKey,
  settingsMutationKey,
  showsCard,
  withActiveSprint,
  withAnswers,
  withCardPlan,
  withSprintEnded,
} from "./board-view.ts"
import { type LayoutsSeen, labelsNamed, layoutOf, namedNow, withLayoutSeen } from "./label-facts.ts"
import { sameStatus } from "./move-replay.ts"
import type { SprintNow } from "./placement-outcome.ts"
import {
  type ArchivedAsSeen,
  boardGoneAnswer,
  everyBoardFacts,
  fieldMovesNone,
  identityOf,
  type KnownBoard,
  type KnownEnd,
  type KnownSprint,
  knownSprintRefusal,
  type LeftOut,
  type ListedAt,
  labelFactsFrom,
  madeAmong,
  type NameOwners,
  NO_NAME_CLAIMS,
  newestBoardSettings,
  noNewerThan,
  type OrgReads,
  type OrgViews,
  overlappingReads,
  ownerIds,
  type PlanSeen,
  project,
  type Read,
  type ReadBatch,
  type ReadRef,
  type RepoName,
  recordBehind,
  refusedAsGone,
  refutedBy,
  resolveListings,
  type Sighting,
  type SprintEndedBy,
  type SprintsSaid,
  type SprintsSeen,
  type StatesSeen,
  saidAtOnce,
  stillUnsettled,
  UNKNOWN_BOARD,
  withNameClaims,
  withSprintsSaid,
} from "./projection.ts"
import {
  type Ahead,
  type BoardChange,
  type CloseAsSent,
  type CreateWrite,
  type EpicWrite,
  endsSprint,
  isFieldWrite,
  type ListsChange,
  type MoveAsSent,
  type MoveWrite,
  movedBy,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  type PointsWrite,
  refusal,
  type SavedAnswer,
  type SprintEnd,
  type SprintEnded,
  type SprintWrite,
  sentCreate,
  sentEpic,
  sentEstimate,
  sentMove,
  sentPlacement,
  type UnsettledWrite,
} from "./writes.ts"

const [BOARD_READ] = everyBoardQueryKey("")
const [BOARD_WRITE] = boardWriteKey("")

/** Whether a board write of the organization is pending, so a read now could undo it on screen. */
export const writingBoards = (queryClient: QueryClient, org: string) =>
  queryClient.isMutating({ mutationKey: boardWriteKey(org) }) > 0

/**
 * How many requests of an organization's board writes are on their way, who waits them out, the
 * reads of its boards, plans, histories, and epics on their way, which the next request stops
 * (`sendAfterRequests`), and, while any request is on its way, the session's word of names as the
 * first of them was sent (`NamesAsSent`).
 */
type Requests = {
  count: number
  readonly waiting: Set<() => void>
  readonly reads: Set<AbortController>
  names: NamesAsSent | undefined
}

/**
 * The session's claims of an organization's names and its refusals of names (`OrgReads.owners`,
 * `OrgReads.replaced`) as the first of the requests on their way was sent: what the views take of
 * names while one is on its way, since any read's or answer's word of names that comes meanwhile,
 * a panel's, the dashboard's, or the palette's among them, may be of after the server took it.
 */
type NamesAsSent = {
  readonly owners: NameOwners
  readonly replaced: ReadonlyMap<string, number>
}

/** By query client and organization (`orgKey`), its board writes' requests on their way. */
const requestsOnTheirWay = new WeakMap<QueryClient, Map<string, Requests>>()

const requestsOf = (queryClient: QueryClient, org: string) => {
  const byOrg = requestsOnTheirWay.get(queryClient) ?? new Map<string, Requests>()
  requestsOnTheirWay.set(queryClient, byOrg)
  const requests = byOrg.get(orgKey(org)) ?? {
    count: 0,
    waiting: new Set(),
    reads: new Set(),
    names: undefined,
  }
  byOrg.set(orgKey(org), requests)
  return requests
}

/**
 * Sends a board write's request with `send` (`sendTo`, `readAgainUnlessNotSaved`, `cardEdits`,
 * `commentWrite`): while it is on its way, until its answer comes or is lost, no read of the
 * organization's boards, plans, histories, or epics is sent (`sendAfterRequests`), it stops those
 * on their way as it goes, whose answers may or may not show it, so the session never hears them,
 * past the cache or not, and the views take names as the
 * session had them when the first request on its way was sent (`NamesAsSent`). Every write whose
 * answer the views show goes in the organization's queue (`placeScope`) and sends through here, so
 * no answer comes while another request is on its way, and the views take each write on its way
 * to come after every read and answer they have.
 */
export const onItsWay = async <A>(
  queryClient: QueryClient,
  org: string,
  send: () => Promise<A>,
) => {
  const requests = requestsOf(queryClient, org)
  if (requests.count === 0) {
    requests.names = {
      owners: knownOwners(queryClient, org),
      replaced: refusalsOf(queryClient).names,
    }
  }
  requests.count += 1
  for (const read of requests.reads) read.abort()
  void queryClient.cancelQueries({ queryKey: everyBoardQueryKey(org) })
  try {
    return await send()
  } finally {
    requests.count -= 1
    if (requests.count === 0) {
      requests.names = undefined
      const waiting = [...requests.waiting]
      requests.waiting.clear()
      for (const go of waiting) go()
    }
  }
}

/**
 * Settles once no request of a board write of `org` is on its way (`onItsWay`): at once when none
 * is. Rejects when `signal` aborts first.
 */
export const requestsSettled = (queryClient: QueryClient, org: string, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason)
    const requests = requestsOf(queryClient, org)
    if (requests.count === 0) return resolve()
    const go = () => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }
    const abort = () => {
      requests.waiting.delete(go)
      reject(signal?.reason)
    }
    requests.waiting.add(go)
    signal?.addEventListener("abort", abort, { once: true })
  })

/**
 * The gate every read of `org`'s boards, plans, histories, and epics goes through, the cache's
 * (`afterRequests`) and the settings dialog's past it (`readAfterRequests`) alike: `read` is sent
 * only while no request of the organization's board writes is on its way (`onItsWay`), waiting with
 * `waiting`'s signal, and with a signal the next such request aborts as it is sent, which `read`
 * hands to its fetch, so the session never hears its answer (`heardRead`). `signal` aborts it too,
 * and rejects first when it aborted.
 */
const sendAfterRequests = async <A>(
  queryClient: QueryClient,
  org: string,
  read: (signal: AbortSignal) => Promise<A>,
  signal: AbortSignal | undefined,
  waiting: () => AbortSignal | undefined = () => signal,
): Promise<A> => {
  signal?.throwIfAborted()
  const requests = requestsOf(queryClient, org)
  while (requests.count > 0) await requestsSettled(queryClient, org, waiting())
  const stop = new AbortController()
  const stopped = () => stop.abort(signal?.reason)
  signal?.addEventListener("abort", stopped, { once: true })
  requests.reads.add(stop)
  try {
    return await read(stop.signal)
  } finally {
    requests.reads.delete(stop)
    signal?.removeEventListener("abort", stopped)
  }
}

/**
 * `read`'s answer, a read of `org`'s boards past the cache, as the settings dialog's reload after
 * a 409, through the gate (`sendAfterRequests`): a read a write's request stopped goes again once
 * no request is on its way, until one is answered with none sent meanwhile. Rejects when `signal`
 * aborts first, also while it waits.
 */
export const readAfterRequests = async <A>(
  queryClient: QueryClient,
  org: string,
  read: (signal: AbortSignal) => Promise<A>,
  signal?: AbortSignal,
): Promise<A> => {
  for (;;) {
    const sent: { stop?: AbortSignal } = {}
    try {
      return await sendAfterRequests(
        queryClient,
        org,
        (stop) => {
          sent.stop = stop
          return read(stop)
        },
        signal,
      )
    } catch (error) {
      if (sent.stop?.aborted !== true || signal?.aborted === true) throw error
    }
  }
}

/**
 * The cache's gate for every read of an organization's boards, plans, histories, and epics
 * (`keepBoardReads`, `sendAfterRequests`), whose query function hands the context's signal, the
 * gate's, to its fetch. A write's request stops a cached read on its way so, as `onItsWay` stops
 * the cache's reads too, which the cache does not send again; its end reads the views again
 * (`syncBoardsWithWrites`).
 */
const afterRequests =
  (queryClient: QueryClient) =>
  <T>(
    queryFn: (context: QueryFunctionContext<QueryKey>) => T | Promise<T>,
    context: QueryFunctionContext<QueryKey>,
    query: Query,
  ): Promise<T> =>
    sendAfterRequests(
      queryClient,
      String(query.queryKey[1]),
      async (signal) => queryFn(withSignal(context, signal)),
      undefined,
      // TanStack Query's signal is taken only to wait: TanStack Query stops a read whose signal
      // was taken once no page shows it, which it lets go on otherwise.
      () => context.signal,
    )

/** `context` with `signal` in place of its own, which it leaves untaken (`afterRequests`). */
const withSignal = (
  context: QueryFunctionContext<QueryKey>,
  signal: AbortSignal,
): QueryFunctionContext<QueryKey> =>
  Object.create(Object.getPrototypeOf(context), {
    ...Object.getOwnPropertyDescriptors(context),
    signal: { value: signal, enumerable: true },
  })

/** A view a drag holds still (`holdForDrag`), and whether it is to be read again as the drag ends. */
type DragHold = { readonly queryKey: QueryKey; readAgain: boolean }

/** By query client, the views a drag on their page holds still (`holdForDrag`), by query hash. */
const draggedViews = new WeakMap<QueryClient, Map<string, DragHold>>()

/** Whether a drag holds the view `hash` still, which then reads it again as it ends. */
const heldByDrag = (queryClient: QueryClient, hash: string) => {
  const hold = draggedViews.get(queryClient)?.get(hash)
  if (hold !== undefined) hold.readAgain = true
  return hold !== undefined
}

/** A read the end of a drag owes its view (`holdForDrag`). */
type OwedRead = { readonly queryKey: QueryKey }

/**
 * By query client, the reads the ends of drags owe their views (`holdForDrag`), by query hash, each
 * until it lands or fails: one a write stops, or that waits for a write's end, the last write's end
 * reads.
 */
const owedReads = new WeakMap<QueryClient, Map<string, OwedRead>>()

/**
 * Reads the view `owed` names through its query, also when no page shows it or every page that
 * keeps it has it disabled, which `refetchQueries` skips; a read on its way serves, and so does one
 * that replaces it, as the member's refresh, waiting offline or not. A read stopped with none in
 * its place is sent again, unless a drag holds the view, whose end reads it. The view owes nothing
 * once the read lands or fails, or the cache no longer holds it. A write that starts stops the
 * read, and its end reads the view.
 */
const readOwed = async (queryClient: QueryClient, hash: string, owed: OwedRead) => {
  const org = String(owed.queryKey[1])
  const query = queryClient.getQueryCache().find({ queryKey: owed.queryKey, exact: true })
  for (;;) {
    const before = query?.state
    const sentAt = isAnswer(before?.data) ? readTimesOf(before.data)?.sentAt : undefined
    // A read this joined that another replaces rejects, though the replacement goes on.
    await query?.fetch(undefined, { cancelRefetch: false }).catch(() => undefined)
    const now = query?.state
    const stopped =
      now !== undefined &&
      query?.options.queryFn !== undefined &&
      now.errorUpdateCount === before?.errorUpdateCount &&
      (!isAnswer(now.data) || readTimesOf(now.data)?.sentAt === sentAt)
    const owing = owedReads.get(queryClient)
    if (owing?.get(hash) !== owed || writingBoards(queryClient, org)) return
    if (!stopped || queryClient.getQueryCache().get(hash) !== query) {
      owing.delete(hash)
      letGoOfEnded(queryClient, org)
      return
    }
    if (now?.fetchStatus === "idle" && heldByDrag(queryClient, hash)) return
  }
}

/**
 * Whether a view of `org` may show what predates a write of the organization that ended: a drag
 * holds it still, and a read passed it by, or a read the drag's end owes it has not landed yet.
 */
const readsOwed = (queryClient: QueryClient, org: string) =>
  [...(draggedViews.get(queryClient)?.values() ?? [])].some(
    (hold) => hold.readAgain && hold.queryKey[1] === orgKey(org),
  ) ||
  [...(owedReads.get(queryClient)?.values() ?? [])].some((owed) => owed.queryKey[1] === orgKey(org))

/**
 * Lets go of the writes of `org` that ended (`KEPT_WRITES`) once none is pending and no view of the
 * organization shows what may predate them (`readsOwed`): a write the member makes meanwhile, as the
 * drop of a drag that held its view, rests on how they ended (`placedFrom`).
 */
const letGoOfEnded = (queryClient: QueryClient, org: string) => {
  if (writingBoards(queryClient, org) || readsOwed(queryClient, org)) return
  const writes = queryClient.getMutationCache()
  for (const write of writes.findAll({ mutationKey: boardWriteKey(org) })) {
    if (write.state.status !== "pending") writes.remove(write)
  }
}

/**
 * Holds the view `queryKey` of `org` still as the member starts a drag on its page, since a read
 * that landed mid-drag would undo the drag on screen: it stops the view's reads on their way, and
 * neither settling (`settleOverlappingReads`), a write's end (`syncBoardsWithWrites`), nor a read
 * after a write that may have been saved (`readBoardsAgain`) reads it. Answers what the drag's end
 * does: read the view again when the drag stopped a read, whose answer never landed, or another
 * read passed it by, now or, while a write of the organization is pending, at the last write's
 * end, whether or not a page shows it by then, and at each later last write's end until that read
 * lands or fails (`owedReads`).
 */
export const holdForDrag = (queryClient: QueryClient, org: string, queryKey: QueryKey) => {
  const hash = hashKey(queryKey)
  const held = draggedViews.get(queryClient) ?? new Map<string, DragHold>()
  draggedViews.set(queryClient, held)
  const hold: DragHold = {
    queryKey,
    readAgain: queryClient
      .getQueryCache()
      .findAll({ queryKey })
      .some((query) => query.state.fetchStatus !== "idle"),
  }
  held.set(hash, hold)
  void queryClient.cancelQueries({ queryKey })
  return () => {
    if (held.get(hash) === hold) held.delete(hash)
    if (!hold.readAgain) return
    // Owed at once, so the drop the page makes as the drag ends rests on what the view may not show
    // (`writesAhead`); read once the write that drop sends, after the drag ended, started.
    const owed = { queryKey }
    const owing = owedReads.get(queryClient) ?? new Map<string, OwedRead>()
    owedReads.set(queryClient, owing.set(hash, owed))
    queueMicrotask(() => {
      if (!writingBoards(queryClient, org)) void readOwed(queryClient, hash, owed)
    })
  }
}

/**
 * Whether a drag holds the view `queryKey` still (`holdForDrag`), so a refresh the member asks for
 * meanwhile reads nothing: the drag's end reads it then.
 */
export const dragHolds = (queryClient: QueryClient, queryKey: QueryKey) =>
  heldByDrag(queryClient, hashKey(queryKey))

/**
 * The Plan page's refresh (R): reads the board's plan and its history again, each one the page has
 * read already only while no write of the organization is pending, whose end reads them again, and
 * none a drag holds still (`dragHolds`).
 */
export const refreshPlanPage = (queryClient: QueryClient, org: string, board: string) => {
  for (const queryKey of [planQueryKey(org, board), historyQueryKey(org, board)]) {
    if (dragHolds(queryClient, queryKey)) continue
    if (queryClient.getQueryData(queryKey) === undefined || !writingBoards(queryClient, org)) {
      void queryClient.refetchQueries({ queryKey, exact: true })
    }
  }
}

/**
 * Enters the open epics an epic picker offers (`openEpicsRead`) in the cache as the picker opens,
 * on the click: a query that enters the cache while a page renders changes the cache that the
 * page's views follow in the middle of its render. It reads them only while no write of the
 * organization is pending; otherwise the picker's read waits for the write's end.
 */
export const enterOpenEpics = <E>(
  queryClient: QueryClient,
  org: string,
  read: (signal: AbortSignal) => Promise<E>,
) => {
  const options = openEpicsRead(org, !writingBoards(queryClient, org), read)
  if (options.enabled) void queryClient.prefetchQuery(options)
  else queryClient.getQueryCache().build(queryClient, options)
}

const isAnswer = (data: unknown): data is object => typeof data === "object" && data !== null

/**
 * The answers that say otherwise than the answer of their view before them, whose read was on its
 * way while theirs was: either may have reached the server last (`settleOverlappingReads`).
 */
const overlapped = new WeakSet<object>()

/** An answer without the bounds of the window it was read for, which follow the clock. */
const withoutWindow = (answer: object) => ({
  ...answer,
  closedSince: null,
  doneSince: null,
  sprintSince: null,
  sprintLimit: null,
})

/** Whether two answers say otherwise of anything but the window they were read for. */
const disagree = (a: object, b: object) => {
  const bounded = withoutWindow(a)
  return replaceEqualDeep(bounded, withoutWindow(b)) !== bounded
}

/**
 * TanStack Query's structural sharing, which dates what it keeps by when the read of `next` was
 * sent (`readTimesOf`): `previous` itself, when the answers are equal, is now the newer read's. An
 * answer whose read was sent before the read of `previous` came, and that says otherwise, is
 * `overlapped`; one whose read was sent after it came is not, though it keeps `previous`. An answer
 * a store edits (`editCached`) stays as it was.
 */
const sharedAsSent = (previous: unknown, next: unknown) => {
  // Taken first: when the answers are equal, `shared` is `previous`, which takes the times of `next`.
  const before = isAnswer(previous) ? readTimesOf(previous) : undefined
  const shared = replaceEqualDeep(previous, next)
  if (!isAnswer(next) || !isAnswer(shared)) return shared
  keepReadTimes(next, shared)
  const times = readTimesOf(next)
  if (!isAnswer(previous) || before === undefined || times === undefined) return shared
  if (times.sentAt === before.sentAt) {
    if (overlapped.has(previous)) overlapped.add(shared)
  } else if (times.sentAt >= before.landedAt) overlapped.delete(shared)
  else if (disagree(previous, next)) overlapped.add(shared)
  return shared
}

/**
 * Keeps every board and plan read in the cache for the session, also once no page shows it: each
 * may hold the newest facts of an issue, or the newest settings of a board, which every board and
 * plan shows (`project`). An organization has at most `MAX_BOARDS` boards, each with a board and a
 * plan. Each read stays dated by when it was sent (`sharedAsSent`), and is sent only while no board
 * write's request of its organization is on its way (`afterRequests`).
 */
export const keepBoardReads = (queryClient: QueryClient) =>
  queryClient.setQueryDefaults([BOARD_READ], {
    gcTime: Number.POSITIVE_INFINITY,
    structuralSharing: sharedAsSent,
    persister: afterRequests(queryClient),
    // A persister makes TanStack Query send a read offline once; a read waits for the network.
    networkMode: "online",
  })

/**
 * By query client, organization, and issue identity (`identityOf`), the newest plan the server
 * answered this session (`keepNewestPlans`). Each organization's map is replaced, never changed, so
 * a view can tell whether it is the one it projected from.
 */
const newestPlans = new WeakMap<QueryClient, Map<string, ReadonlyMap<string, CardPlan>>>()

/**
 * By query client and organization (`orgKey`), every plan the server answered of each issue this
 * session, by its identity, one of each revision, and none for one it answered without a plan, each
 * with when it last said so (`PlanSeen`, `keepNewestPlans`). Each organization's map is replaced,
 * never changed, as the newest plans are.
 */
const plansSeen = new WeakMap<
  QueryClient,
  Map<string, ReadonlyMap<string, ReadonlyArray<PlanSeen>>>
>()

const NO_PLANS_SEEN: ReadonlyMap<string, ReadonlyArray<PlanSeen>> = new Map()

const plansSeenOf = (queryClient: QueryClient, org: string) =>
  plansSeen.get(queryClient)?.get(orgKey(org)) ?? NO_PLANS_SEEN

/** The lesser or greater (`pick`) of two times, either of them missing. */
const either = (
  one: number | undefined,
  other: number | undefined,
  pick: (one: number, other: number) => number,
) => (one === undefined ? other : other === undefined ? one : pick(one, other))

/** When a source said a plan: its answer came (`came`), and a read's own answer was sent (`sent`). */
type Said = { readonly came?: number | undefined; readonly sent?: number | undefined }

/**
 * `seen` with `plan` said at `at` (`said`): one of each revision, none at 0, each when it was last
 * said, when the first source that had it came, and when the last read that had it was sent.
 */
const withPlanSeen = (
  seen: ReadonlyArray<PlanSeen>,
  plan: CardPlan | null,
  at: number,
  said: Said,
): ReadonlyArray<PlanSeen> => {
  const revision = plan?.revision ?? 0
  const kept = seen.find((each) => (each.plan?.revision ?? 0) === revision)
  const last = Math.max(kept?.at ?? at, at)
  const came = either(kept?.came, said.came, Math.min)
  const sent = either(kept?.sent, said.sent, Math.max)
  if (kept !== undefined && kept.at === last && kept.came === came && kept.sent === sent) {
    return seen
  }
  return [
    ...seen.filter((each) => each !== kept),
    {
      plan: kept?.plan ?? plan,
      at: last,
      ...(came === undefined ? {} : { came }),
      ...(sent === undefined ? {} : { sent }),
    },
  ]
}

/**
 * Keeps each plan of `answered`, which the server said at `at`, that is later than the one kept of
 * its issue (`laterPlan`, `keepNewestPlans`), and every plan and none it said (`withPlanSeen`): a
 * write's answer, which came at `at`, by default, and a read's by when it was sent and came.
 */
const learnPlans = (
  queryClient: QueryClient,
  org: string,
  answered: Iterable<IssueIdentity & { readonly plan: CardPlan | null }>,
  at: number,
  times: Said = { came: at },
) => {
  const orgs = newestPlans.get(queryClient)
  const seenBy = plansSeen.get(queryClient)
  if (orgs === undefined || seenBy === undefined) return
  const name = orgKey(org)
  const kept = orgs.get(name) ?? new Map<string, CardPlan>()
  const seen = seenBy.get(name) ?? NO_PLANS_SEEN
  let learnt: Map<string, CardPlan> | undefined
  let said: Map<string, ReadonlyArray<PlanSeen>> | undefined
  for (const answer of answered) {
    const { plan } = answer
    if (answer.repoId === null) continue
    const id = identityOf(answer)
    const had = (said ?? seen).get(id) ?? []
    const now = withPlanSeen(had, plan, at, times)
    if (now !== had) {
      said ??= new Map(seen)
      said.set(id, now)
    }
    if (plan === null) continue
    const known = (learnt ?? kept).get(id)
    if (known !== undefined && !laterPlan(plan, known)) continue
    learnt ??= new Map(kept)
    learnt.set(id, plan)
  }
  if (learnt !== undefined) orgs.set(name, learnt)
  if (said !== undefined) seenBy.set(name, said)
}

const NO_PLANS: ReadonlyMap<string, CardPlan> = new Map()

/** The newest plan the server answered of each issue of `org` this session (`keepNewestPlans`). */
const knownPlans = (queryClient: QueryClient, org: string): ReadonlyMap<string, CardPlan> =>
  newestPlans.get(queryClient)?.get(orgKey(org)) ?? NO_PLANS

/**
 * By query client, organization, and issue identity, when the latest board or plan read that
 * listed the issue this session was sent (`keepNewestPlans`). Each organization's map is replaced,
 * never changed, so a view can tell whether it is the one it projected from.
 */
const latestListings = new WeakMap<QueryClient, Map<string, ReadonlyMap<string, number>>>()

/** Keeps `sentAt` for each issue `listed` names, when it is later than the one kept. */
const learnListed = (
  queryClient: QueryClient,
  org: string,
  listed: Iterable<IssueIdentity>,
  sentAt: number,
) => {
  const orgs = latestListings.get(queryClient)
  if (orgs === undefined) return
  const name = orgKey(org)
  const kept = orgs.get(name) ?? new Map<string, number>()
  let learnt: Map<string, number> | undefined
  for (const issue of listed) {
    if (issue.repoId === null) continue
    const id = identityOf(issue)
    if (((learnt ?? kept).get(id) ?? Number.NEGATIVE_INFINITY) >= sentAt) continue
    learnt ??= new Map(kept)
    learnt.set(id, sentAt)
  }
  if (learnt !== undefined) orgs.set(name, learnt)
}

const NO_LISTINGS: ReadonlyMap<string, number> = new Map()

/** When the latest read that listed each issue of `org` this session was sent (`keepNewestPlans`). */
const latestListed = (queryClient: QueryClient, org: string): ReadonlyMap<string, number> =>
  latestListings.get(queryClient)?.get(orgKey(org)) ?? NO_LISTINGS

/**
 * What the page knew of each issue of an organization at a moment (`at`, on the clock that dates
 * reads): its newest plan and every plan it learned of it (`keepNewestPlans`), whose maps are
 * replaced, never changed.
 */
type KnownPlans = {
  readonly plans: ReadonlyMap<string, CardPlan>
  readonly seen: ReadonlyMap<string, ReadonlyArray<PlanSeen>>
  readonly at: number
}

/**
 * By a deletion's or close's answer, what the page knew of each issue when it was sent
 * (`sprintWrites`), which `storeSprintEnded` takes as what it knew before the close.
 */
const knownWhenSent = new WeakMap<object, KnownPlans>()

const knownNow = (queryClient: QueryClient, org: string): KnownPlans => ({
  plans: knownPlans(queryClient, org),
  seen: plansSeenOf(queryClient, org),
  at: readClock(),
})

/**
 * By query client and organization (`orgKey`), until when a read was on its way with a close of the
 * member's, on the clock that dates reads: for ever while one is on its way, and then until its
 * answer or failure came (`closing`).
 */
const closingUntil = new WeakMap<QueryClient, Map<string, number>>()

/** Takes a close of `org`'s on its way until `until`, for ever while it is (`closingUntil`). */
const closing = (queryClient: QueryClient, org: string, until: number) => {
  const orgs = closingUntil.get(queryClient) ?? new Map<string, number>()
  closingUntil.set(queryClient, orgs.set(orgKey(org), until))
}

/**
 * By query client and organization (`orgKey`), each board and plan read's own answer that was on
 * its way with a close of the member's (`ReadBatch`, `keepNewestPlans`), in the order they came. An
 * organization's list is replaced, never changed.
 */
const readBatches = new WeakMap<QueryClient, Map<string, ReadonlyArray<ReadBatch>>>()

const NO_BATCHES: ReadonlyArray<ReadBatch> = []

/**
 * What a read sent at `times` found of sprints (`SprintsSeen`) with `plans`, which name their
 * sprints open and their issues' revisions, and the rest of `found`: the active sprint of each board
 * it found one of, none null (`active`), the sprints it found planned (`planned`), and each sprint's
 * version it found, of the sprints it read whole (`versions`).
 */
const sprintsFound = (
  times: ReadTimes,
  plans: Iterable<IssueIdentity & { readonly plan: CardPlan | null }>,
  found: Pick<SprintsSeen, "active"> &
    Partial<Omit<SprintsSeen, "sentAt" | "landedAt" | "open" | "revisions">>,
): SprintsSeen => {
  const { active, planned = [], versions = [] } = found
  const open = new Set<number>()
  for (const { sprint } of active) if (sprint !== null) open.add(sprint)
  for (const { sprint } of planned) open.add(sprint)
  const revisions = new Map<string, number>()
  for (const each of plans) {
    if (each.plan?.sprint != null) open.add(each.plan.sprint)
    if (each.repoId !== null) revisions.set(identityOf(each), each.plan?.revision ?? 0)
  }
  const { sentAt, landedAt } = times
  return { ...found, sentAt, landedAt, open: [...open], active, planned, versions, revisions }
}

/**
 * What the answer to a saved add, change, or start of a sprint, sent at `sentAt` and come at
 * `landedAt`, says of it at the moment the server wrote it (`SprintsSeen`): open, its board's
 * active sprint when active, since a board has one, planned when planned, and at its version.
 */
const sprintWritten = (sprint: Sprint, sentAt: number, landedAt: number): SprintsSeen => {
  const { id, board, state } = sprint
  return sprintsFound({ sentAt, landedAt }, [], {
    active: state === "active" ? [{ board, sprint: id }] : [],
    planned: state === "planned" ? [{ board, sprint: id }] : [],
    versions: versionsOf([sprint]),
  })
}

/** The version of each of `sprints`, as one read found them (`SprintsSeen.versions`). */
const versionsOf = (sprints: ReadonlyArray<Pick<Sprint, "id" | "version">>) =>
  sprints.map(({ id: sprint, version }) => ({ sprint, version }))

/**
 * Keeps the batch a read read its plans in (`found`) when it was on its way with a close of the
 * member's (`closingUntil`): one sent after the last close's answer came, or that came before the
 * next was sent, tells nothing of the issues the page does not know of when it was sent
 * (`RolledUnnamed.knew`) or of a read sent after its answer came (`PlanSeen.at`); what every read
 * found the page keeps apart (`keepSprintsSeen`).
 */
const keepBatch = (queryClient: QueryClient, org: string, found: SprintsSeen) => {
  const name = orgKey(org)
  const batches = readBatches.get(queryClient)
  const until = closingUntil.get(queryClient)?.get(name)
  if (batches === undefined || until === undefined || until <= found.sentAt) return
  batches.set(name, [...(batches.get(name) ?? NO_BATCHES), found])
}

/**
 * By query client, the lowest id of a sprint the member's saved add made this session, of any
 * organization, since sprints' ids grow table-wide as they are made (`AUTOINCREMENT`).
 */
const addedFrom = new WeakMap<QueryClient, number>()

/** Keeps that the member's saved add made Sprint `made` this session (`addedFrom`). */
const keepMadeFrom = (queryClient: QueryClient, made: number) => {
  addedFrom.set(queryClient, Math.min(addedFrom.get(queryClient) ?? made, made))
}

/** Of how many sets of facts the page keeps reads (`keepSprintsSeen`), the newest. */
const MAX_SPRINT_FACTS = 32

/**
 * By query client and organization (`orgKey`), what the board and plan reads' own answers found of
 * sprints and issues' revisions (`SprintsSeen`), by the facts they found at each of their moments
 * (`earlier`), the newest last: of each set of facts, the read whose answer came first and the one
 * sent last, which order the most moments before and after them (`closeOrder`); of each fact of a
 * sprint's life alone, whichever sets they were found in, the same two, for the session
 * (`lifeFacts`, `life`); and all of them in a list that is replaced, never changed (`list`).
 */
const sprintsSeenBy = new WeakMap<
  QueryClient,
  Map<
    string,
    {
      readonly facts: ReadonlyMap<string, readonly [SprintsSeen, SprintsSeen]>
      readonly life: ReadonlyMap<string, readonly [SprintsSeen, SprintsSeen]>
      readonly list: ReadonlyArray<SprintsSeen>
    }
  >
>()

/**
 * Each fact of a sprint's life that `found` holds, at each of its moments (`earlier`): which sprint
 * was a board's active one, or none; that a sprint was planned or open; every open sprint of a
 * board (`openOf`); and a sprint's version.
 */
const lifeFacts = (found: SprintsSeen | undefined): ReadonlyArray<string> =>
  found === undefined
    ? []
    : [
        ...found.active.map(({ board, sprint }) => `active ${board} ${sprint}`),
        ...found.planned.map(({ sprint }) => `planned ${sprint}`),
        ...found.open.map((sprint) => `open ${sprint}`),
        ...(found.openOf === undefined
          ? []
          : [`open of ${found.openOf} ${[...found.open].sort((a, b) => a - b).join(",")}`]),
        ...found.versions.map(({ sprint, version }) => `version ${sprint} ${version}`),
        ...(found.ended ?? []).map(({ sprint }) => `ended ${sprint}`),
        ...(found.closedOf === undefined
          ? []
          : [
              `closed of ${found.closedOf} ${(found.ended ?? [])
                .map(({ sprint }) => sprint)
                .sort((a, b) => a - b)
                .join(",")}`,
            ]),
        ...(found.boards ?? []).map(({ board, sprint }) => `board ${board} ${sprint}`),
        ...lifeFacts(found.earlier).map((fact) => `earlier ${fact}`),
      ]

/**
 * `kept`, the reads whose answer came first and that was sent last of one fact, with `found` in
 * their place where it came earlier or was sent later.
 */
const firstAndLast = (
  kept: readonly [SprintsSeen, SprintsSeen] | undefined,
  found: SprintsSeen,
): readonly [SprintsSeen, SprintsSeen] => {
  const [first, last] = kept ?? [found, found]
  return [
    found.landedAt < first.landedAt ? found : first,
    found.sentAt > last.sentAt ? found : last,
  ]
}

const NO_SPRINTS_SEEN: ReadonlyArray<SprintsSeen> = []

/** Keeps what a read found of sprints (`found`) for the session (`sprintsSeenBy`). */
const keepSprintsSeen = (queryClient: QueryClient, org: string, found: SprintsSeen) => {
  const orgs = sprintsSeenBy.get(queryClient)
  if (orgs === undefined) return
  const name = orgKey(org)
  const sorted = <A>(each: ReadonlyArray<A>) => each.map((one) => JSON.stringify(one)).sort()
  const factsOf = (each: SprintsSeen | undefined): unknown =>
    each && [
      sorted(each.active),
      sorted(each.planned),
      sorted(each.open),
      sorted(each.versions),
      sorted([...each.revisions]),
      sorted(each.ended ?? []),
      sorted(each.boards ?? []),
      each.openOf ?? null,
      each.closedOf ?? null,
      factsOf(each.earlier),
    ]
  const key = JSON.stringify(factsOf(found))
  const kept = orgs.get(name)
  const before = kept?.facts ?? new Map<string, readonly [SprintsSeen, SprintsSeen]>()
  const facts = new Map([...before].filter(([each]) => each !== key))
  facts.set(key, firstAndLast(before.get(key), found))
  for (const [each] of facts) {
    if (facts.size <= MAX_SPRINT_FACTS) break
    facts.delete(each)
  }
  const life = new Map(kept?.life)
  for (const fact of lifeFacts(found)) life.set(fact, firstAndLast(life.get(fact), found))
  const list = [...new Set([...facts.values(), ...life.values()].flat())]
  orgs.set(name, { facts, life, list })
}

/**
 * Keeps, for the session, the newest plan the server answered of each issue of every organization,
 * by its identity: the plan of the highest revision, as every view orders plans (`laterPlan`); of
 * one revision it keeps the one it has, since every write of a plan raises it. It only grows:
 * every answer the cache takes counts, a read's or a write's stored answer, which each `store`
 * function also keeps when no cache lists its issue under its key, and one that a later read of its
 * view replaced still does. Every view shows an issue with that plan unless a read that lists it
 * has one as late (`OrgReads.known`, `newestCards`), so a read that no longer lists an issue does
 * not take its newest plan away. It also keeps, by identity, when the latest board or plan read that
 * listed each issue was sent (`OrgReads.listed`), as `orgReads` dates the read, also once the cache
 * lets that read go, as when its board answers 404 (`dropBoardReads`); every plan it learned of each
 * issue, one of each revision, and none for one it saw without a plan, each with when it was last
 * said (`withPlanSeen`), and the plan a deletion's or close's answer shows an issue had right before
 * among them (`OrgReads.history`, `storeSprintEnded`); and each read's own answer, never a store's
 * edit (`manual`), that was on its way with a close of the member's, as the one batch it read its
 * plans in (`keepBatch`, `OrgReads.batches`), by which a close's issues rolled over unnamed are
 * told, and what every read's own answer found of sprints (`keepSprintsSeen`,
 * `OrgReads.sprintsSeen`). It lives as long as `queryClient`, whose cache nothing clears; answers
 * what stops it.
 */
export const keepNewestPlans = (queryClient: QueryClient) => {
  if (!newestPlans.has(queryClient)) newestPlans.set(queryClient, new Map())
  if (!plansSeen.has(queryClient)) plansSeen.set(queryClient, new Map())
  if (!readBatches.has(queryClient)) readBatches.set(queryClient, new Map())
  if (!sprintsSeenBy.has(queryClient)) sprintsSeenBy.set(queryClient, new Map())
  if (!latestListings.has(queryClient)) latestListings.set(queryClient, new Map())
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    const { queryKey, queryHash, state } = event.query
    const [scope, org] = queryKey
    if (scope !== BOARD_READ || typeof org !== "string" || state.data === undefined) return
    const id = String(queryKey.at(-1))
    const times = readTimesOf(state.data)
    const sentAt = times?.sentAt ?? state.dataUpdatedAt
    // Only a read's own answer is one batch; a store's edit (`manual`) keeps the read's times.
    const batch = event.action.manual === true ? undefined : times
    const said = { came: batch?.landedAt, sent: batch?.sentAt }
    if (queryHash === hashKey(boardQueryKey(org, id))) {
      const { board, cards, sprint } = state.data as Board
      learnPlans(queryClient, org, cards, sentAt, said)
      learnListed(queryClient, org, cards, sentAt)
      if (batch === undefined) return
      const found = sprintsFound(batch, cards, {
        active: [{ board: board.id, sprint: sprint?.id ?? null }],
        versions: versionsOf(sprint === null ? [] : [sprint]),
      })
      keepSprintsSeen(queryClient, org, found)
      keepBatch(queryClient, org, found)
    } else if (queryHash === hashKey(planQueryKey(org, id))) {
      const { board, items, otherSprints, sprints } = state.data as Plan
      learnPlans(queryClient, org, items, sentAt, said)
      learnListed(queryClient, org, items, sentAt)
      if (batch === undefined) return
      // Its own board's open sprints, every one, which `loadPlan` read before its items' plans.
      const own = (state: Sprint["state"]) =>
        sprints.flatMap((each) => (each.state === state ? [each.id] : []))
      const ownFound = sprintsFound(batch, [], {
        active: [{ board: board.id, sprint: own("active")[0] ?? null }],
        planned: own("planned").map((sprint) => ({ board: board.id, sprint })),
        versions: versionsOf(sprints),
        openOf: board.id,
      })
      // The other boards' sprints its items are in, which it read with their plans; every other
      // sprint an item is in is its own board's.
      const others = new Set(otherSprints.map(({ id: sprint }) => sprint))
      const ownSprints = new Set(
        items.flatMap(({ plan }) =>
          plan?.sprint != null && !others.has(plan.sprint) ? [plan.sprint] : [],
        ),
      )
      const found = sprintsFound(batch, items, {
        active: otherSprints.flatMap(({ id: sprint, board, state }) =>
          state === "active" ? [{ board, sprint }] : [],
        ),
        planned: otherSprints.flatMap(({ id: sprint, board, state }) =>
          state === "planned" ? [{ board, sprint }] : [],
        ),
        versions: versionsOf(otherSprints),
        boards: [...ownSprints].map((sprint) => ({ board: board.id, sprint })),
        earlier: ownFound,
      })
      keepSprintsSeen(queryClient, org, found)
      keepBatch(queryClient, org, found)
    } else if (queryHash === hashKey(historyQueryKey(org, id))) {
      if (batch === undefined) return
      // Every open sprint of its board and its newest closed ones, which the server reads at once.
      const { sprints, closed } = state.data as BoardSprintList
      const open = (state: Sprint["state"]) =>
        sprints.flatMap((each) => (each.state === state ? [each.id] : []))
      keepSprintsSeen(
        queryClient,
        org,
        sprintsFound(batch, [], {
          active: [{ board: id, sprint: open("active")[0] ?? null }],
          planned: open("planned").map((sprint) => ({ board: id, sprint })),
          ended: closed.map(({ id: sprint }) => ({ board: id, sprint })),
          versions: versionsOf([...sprints, ...closed]),
          openOf: id,
          // Fewer than the latest it lists are every closed sprint of the board.
          ...(closed.length < MAX_SPRINT_HISTORY ? { closedOf: id } : {}),
        }),
      )
    }
  })
}

/**
 * What the reads and answers of an organization said this session of each issue, by its identity
 * (`identityOf`): each listing of it that may still be its newest, a read's or an answer's that no
 * other was both sent and answered after (`cards`); of each card a listing had, the listing sent
 * last that had it, also once a read let go of it, so every read that leaves the issue out where it
 * would show that card says so again (`places`); for each listing a read sent after its answer came
 * left out where it would show it, when that listing's read and the one that left it out were
 * sent, so that every listing sent no later and answered before says no more of where it is
 * (`dead`); whether each repository is archived, by its id, as the newest read or answer that
 * had any issue of it had it (`archived`), which no omission takes away; each status a read or
 * answer had each issue at, with when the last such read was sent or answer came (`states`); the
 * layout of each board's and plan's read (`layouts`, `LayoutsSeen`); and the labels the newest read
 * of each repository's options listed, by the repository's id (`options`) (`keepLastSeen`).
 */
type Sightings = {
  readonly cards: ReadonlyMap<string, ReadonlyArray<Sighting>>
  readonly places: ReadonlyMap<string, ReadonlyArray<Placed>>
  readonly dead: ReadonlyMap<string, ReadonlyArray<LeftOut>>
  readonly archived: ReadonlyMap<number, ArchivedAsSeen>
  readonly states: ReadonlyMap<string, StatesSeen>
  readonly layouts: LayoutsSeen
  readonly options: ReadonlyMap<number, ReadonlyArray<OptionLabel>>
}

/**
 * A card a listing of an issue had (`place`, the card as JSON), and the listing sent last that had
 * it, by which a read that leaves the issue out where it would show the card refutes it
 * (`refutedBy`). An earlier listing of the card adds nothing: a listing it would refute and the
 * last does not is no newer than the last, sent and answered, so the last's own death refutes it.
 */
type Placed = { readonly place: string; readonly listing: Sighting }

/**
 * By query client and organization (`orgKey`), what the session's reads and answers said of each
 * issue (`keepLastSeen`). Each organization's maps are replaced, never changed, as the newest plans
 * are.
 */
const lastSeen = new WeakMap<QueryClient, Map<string, Sightings>>()

const NOTHING_SEEN: Sightings = {
  cards: new Map(),
  places: new Map(),
  dead: new Map(),
  archived: new Map(),
  states: new Map(),
  layouts: [],
  options: new Map(),
}

const listedAt = ({ readAt, landedAt = readAt }: Sighting): ListedAt => ({ readAt, landedAt })

/** Whether `a` and `b` are one read's listing, or one answer's, which an edit may have changed. */
const sameListing = (a: Sighting, b: Sighting) =>
  a.readAt === b.readAt &&
  listedAt(a).landedAt === listedAt(b).landedAt &&
  a.from?.kind === b.from?.kind &&
  a.from?.board === b.from?.board

/**
 * Whether every listing `a` says no more of, with whatever plan, `b` says no more of too
 * (`refutedBy`, `leftOutWith`).
 */
const coveredBy = (a: LeftOut, b: LeftOut) =>
  a.readAt <= b.readAt && a.leftAt <= b.leftAt && within(a.ifIn, b.ifIn)

/** Whether every sprint of `a` is one of `b`, null being every list (`LeftOut.ifIn`). */
const within = (a: ReadonlyArray<number> | null, b: ReadonlyArray<number> | null) =>
  b === null || (a?.every((sprint) => b.includes(sprint)) ?? false)

/** Whether `death` says no more of a listing it refutes, whatever the issue's plan. */
const whateverPlan = (death: LeftOut) => death.ifIn === null

/** A plan's stand-in in a card a read is asked about by its sprint alone (`inSprint`). */
const UNPLANNED: CardPlan = {
  rank: "",
  sprint: null,
  points: null,
  epic: null,
  listChanges: 0,
  revision: 0,
}

/** `data` as a read would list it with a plan that has it in `sprint`, the backlog when null. */
const inSprint = (data: BoardCard, sprint: number | null): BoardCard => ({
  ...data,
  plan: { ...(data.plan ?? UNPLANNED), sprint },
})

/**
 * What a read that would show a card as `view` says, and lists a closed issue by its sprint, says
 * of a card it leaves out (`LeftOut.ifIn`): null when it would show it in any list, the sprints it
 * would show it in otherwise, and undefined when in none. A read shows an issue in a sprint it does
 * not name only as in the backlog, and in every list once in the backlog.
 */
const leftOutIf = (view: ShownAs, data: BoardCard) => {
  if (view.shows(inSprint(data, null))) return null
  const sprints = view.sprints.filter((sprint) => view.shows(inSprint(data, sprint)))
  return sprints.length === 0 ? undefined : sprints
}

/** How a read shows a card (`showsCard`, `listsCard`), and the sprints it names. */
type ShownAs = {
  readonly shows: (card: BoardCard) => boolean
  readonly sprints: ReadonlyArray<number>
}

/** Of `deaths`, each that no other covers or, once, equals (`coveredBy`). */
const latestDeaths = (deaths: ReadonlyArray<LeftOut>) =>
  deaths.filter(
    (each, index) =>
      !deaths.some(
        (other, at) =>
          at !== index && coveredBy(each, other) && (at < index || !coveredBy(other, each)),
      ),
  )

/**
 * Keeps each of `cards`, and whether its repository is archived, as a read of the view `at.from`
 * sent `at.readAt` and answered `at.landedAt`, or an answer that came then, had it, beside every
 * listing of its issue kept that it is not newer than, sent and answered, and in place of those it
 * is newer than; an edit of a read kept, of the same times, replaces its card. None that a read
 * that left out a listing since says no more of (`dead`, `refutedBy`). Each card is also kept as
 * one its issue had, unless a listing sent later had it (`places`). And, for a read, which would
 * show a card as `view` says, each card an issue had that it leaves the issue out where it would
 * show with some plan, or under whose name it lists another repository's issue, if it was sent
 * after the answer of the listing sent last that had it came, as `keptGone` decides: the session
 * keeps when that listing's read and this one were sent, and the sprints the issue's plan must have
 * it in for this read to show it (`leftOutIf`), which the views take by its newest plan
 * (`leftOutWith`); and lets go of every listing kept of the issue sent no later than that listing
 * and answered before this read was sent, whatever its plan (`keepLastSeen`).
 */
const learnSeen = (
  queryClient: QueryClient,
  org: string,
  cards: ReadonlyArray<BoardCard>,
  at: ListedAt & { readonly from?: ReadRef },
  view?: ShownAs,
) => {
  const orgs = lastSeen.get(queryClient)
  if (orgs === undefined) return
  const name = orgKey(org)
  const kept = orgs.get(name) ?? NOTHING_SEEN
  let seen: Map<string, ReadonlyArray<Sighting>> | undefined
  let places: Map<string, ReadonlyArray<Placed>> | undefined
  let dead: Map<string, ReadonlyArray<LeftOut>> | undefined
  let archived: Map<number, ArchivedAsSeen> | undefined
  let states: Map<string, StatesSeen> | undefined
  for (const data of cards) {
    const repo = (archived ?? kept.archived).get(data.repoId)
    if (repo === undefined || repo.readAt < at.readAt) {
      archived ??= new Map(kept.archived)
      archived.set(data.repoId, { archived: data.readOnlyReason !== null, readAt: at.readAt })
    }
    const id = identityOf(data)
    const statuses = (states ?? kept.states).get(id) ?? []
    const status = statuses.find((each) => sameStatus(each, data))
    if ((status?.at ?? Number.NEGATIVE_INFINITY) < at.readAt) {
      states ??= new Map(kept.states)
      const { state, labels } = data
      const others = statuses.filter((each) => each !== status)
      states.set(id, [...others, { state, labels, at: at.readAt }])
    }
    const listing: Sighting = { data, ...at }
    const place = JSON.stringify(data)
    const placed = (places ?? kept.places).get(id) ?? []
    const there = placed.find((each) => each.place === place)
    if (there === undefined || there.listing.readAt < at.readAt) {
      places ??= new Map(kept.places)
      places.set(id, [...placed.filter((each) => each !== there), { place, listing }])
    }
    const deaths = (dead ?? kept.dead).get(id) ?? []
    if (deaths.some((death) => whateverPlan(death) && refutedBy(at, death))) continue
    const known = (seen ?? kept.cards).get(id) ?? []
    const same = known.find((each) => sameListing(each, listing))
    if (same?.data === data) continue
    if (same === undefined && known.some((each) => noNewerThan(at, listedAt(each)))) continue
    seen ??= new Map(kept.cards)
    seen.set(id, [...known.filter((each) => !noNewerThan(listedAt(each), at)), listing])
  }
  if (view !== undefined) {
    const listed = new Set(cards.map(identityOf))
    const keys = new Set(cards.map((card) => card.key))
    for (const [id, placed] of places ?? kept.places) {
      if (listed.has(id)) continue
      const refuted = placed.flatMap(({ listing: { data, readAt, landedAt = readAt } }) => {
        if (at.readAt <= landedAt) return []
        const ifIn = keys.has(data.key) ? null : leftOutIf(view, data)
        return ifIn === undefined ? [] : [{ readAt, leftAt: at.readAt, ifIn }]
      })
      if (refuted.length === 0) continue
      const before = (dead ?? kept.dead).get(id) ?? []
      const deaths = latestDeaths([...before, ...refuted])
      if (
        deaths.length === before.length &&
        deaths.every((death, index) => death === before[index])
      ) {
        continue
      }
      dead ??= new Map(kept.dead)
      dead.set(id, deaths)
      // Those it left out whatever the plan go, and with them every listing sent no later and
      // answered before it was sent, which is older; the views judge the rest by the newest plan.
      const sightings = (seen ?? kept.cards).get(id) ?? []
      const alive = sightings.filter((each) =>
        deaths.every((death) => !whateverPlan(death) || !refutedBy(listedAt(each), death)),
      )
      if (alive.length === sightings.length) continue
      seen ??= new Map(kept.cards)
      if (alive.length === 0) seen.delete(id)
      else seen.set(id, alive)
    }
  }
  if (
    seen !== undefined ||
    places !== undefined ||
    dead !== undefined ||
    archived !== undefined ||
    states !== undefined
  ) {
    orgs.set(name, {
      cards: seen ?? kept.cards,
      places: places ?? kept.places,
      dead: dead ?? kept.dead,
      archived: archived ?? kept.archived,
      states: states ?? kept.states,
      layouts: kept.layouts,
      options: kept.options,
    })
  }
}

/**
 * Counts a comment the member added to `issue` on each listing the session keeps of it
 * (`keepLastSeen`), which keeps its dates and the view it was read from, so a read the cache
 * replaced still shows it as the newest read of the issue. A cached read of the same time that
 * counts it too replaces that listing as it has it, once.
 */
const countSeenComment = (queryClient: QueryClient, org: string, issue: IssueIdentity) => {
  const orgs = lastSeen.get(queryClient)
  const name = orgKey(org)
  const kept = orgs?.get(name)
  const id = identityOf(issue)
  const sightings = kept?.cards.get(id)
  if (orgs === undefined || kept === undefined || sightings === undefined) return
  const counted = sightings.map((each) => ({
    ...each,
    data: { ...each.data, comments: each.data.comments + 1 },
  }))
  orgs.set(name, { ...kept, cards: new Map(kept.cards).set(id, counted) })
}

/**
 * Keeps the layout of a board's or plan's read of `org` sent at `readAt`, every column of the
 * organization's status labels, hidden ones too (`LayoutsSeen`).
 */
const learnLayout = (
  queryClient: QueryClient,
  org: string,
  columns: ReadonlyArray<BoardColumn>,
  readAt: number,
) => {
  const orgs = lastSeen.get(queryClient)
  if (orgs === undefined) return
  const name = orgKey(org)
  const kept = orgs.get(name) ?? NOTHING_SEEN
  const layouts = withLayoutSeen(kept.layouts, layoutOf(columns, readAt))
  if (layouts !== kept.layouts) orgs.set(name, { ...kept, layouts })
}

/**
 * Keeps the labels a card panel's read of the options of `org`'s repository `repoId` answered
 * (`optionsRead`), in place of those an older one did.
 */
const learnOptions = (
  queryClient: QueryClient,
  org: string,
  repoId: number,
  labels: ReadonlyArray<OptionLabel>,
) => {
  const orgs = lastSeen.get(queryClient)
  if (orgs === undefined) return
  const name = orgKey(org)
  const kept = orgs.get(name) ?? NOTHING_SEEN
  if (kept.options.get(repoId) === labels) return
  orgs.set(name, { ...kept, options: new Map(kept.options).set(repoId, labels) })
}

/** What the session's reads and answers said of each issue of `org` (`keepLastSeen`). */
const seenIssues = (queryClient: QueryClient, org: string): Sightings =>
  lastSeen.get(queryClient)?.get(orgKey(org)) ?? NOTHING_SEEN

/**
 * Keeps, for the session, each listing of every organization's issues that may still be the
 * issue's newest, by its identity: a board's or plan's read, dated by when it was sent and its
 * answer came, and the answer to a move, new issue, or card edit (`storeBoardCard`), dated by when
 * it came, that no other was both sent and answered after. A read that no longer lists the issue,
 * as once its repository's listing failed, does not take it away, so the page still knows where
 * the server has it (`OrgReads.seen`); only a read sent after a listing's answer came that leaves
 * the issue out where it would show it does, and with it every listing of the issue sent no later
 * and answered before that read was sent, which the session keeps too (`dead`), so a read that
 * replaces that one, as once its repository's listing failed, does not bring it back. It also
 * keeps each read's layout (`learnLayout`), whatever later reads show, and the labels of each
 * card panel's read of a repository's options (`learnOptions`). It lives as long as `queryClient`.
 */
export const keepLastSeen = (queryClient: QueryClient) => {
  if (!lastSeen.has(queryClient)) lastSeen.set(queryClient, new Map())
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    const { queryKey, queryHash, state } = event.query
    const [scope, org] = queryKey
    if (scope === ISSUE_OPTIONS) {
      const [, repoId, owner] = queryKey
      const options = state.data as IssueOptions | undefined
      if (typeof repoId === "number" && typeof owner === "string" && options !== undefined) {
        learnOptions(queryClient, owner, repoId, options.labels)
      }
      return
    }
    if (scope !== BOARD_READ || typeof org !== "string" || !isAnswer(state.data)) return
    const times = readTimesOf(state.data)
    const at = {
      readAt: times?.sentAt ?? state.dataUpdatedAt,
      landedAt: times?.landedAt ?? state.dataUpdatedAt,
    }
    const id = String(queryKey.at(-1))
    if (queryHash === hashKey(boardQueryKey(org, id))) {
      const board = state.data as Board
      const from = { kind: "board", board: id } as const
      learnLayout(queryClient, org, board.allColumns, at.readAt)
      learnSeen(
        queryClient,
        org,
        board.cards,
        { ...at, from },
        {
          shows: (card) => showsCard(board, card),
          sprints: board.sprint === null ? [] : [board.sprint.id],
        },
      )
    } else if (queryHash === hashKey(planQueryKey(org, id))) {
      const plan = state.data as CachedPlan
      const from = { kind: "plan", board: id } as const
      learnLayout(queryClient, org, plan.columns, at.readAt)
      learnSeen(
        queryClient,
        org,
        plan.items,
        { ...at, from },
        {
          shows: (card) => listsCard(plan, card),
          sprints: plan.sprints.map(({ id }) => id),
        },
      )
    }
  })
}

/**
 * By query client, organization (`orgKey`), and board id, what the session knows of the board and
 * each sprint of it (`KnownBoard`, `keepKnownSprints`). Each organization's map is replaced, never
 * changed, so a view can tell whether it is the one it projected from.
 */
const sessionSprints = new WeakMap<QueryClient, Map<string, ReadonlyMap<string, KnownBoard>>>()

const NO_KNOWN_SPRINTS: ReadonlyMap<string, KnownBoard> = new Map()

/** What the session knows of the sprints of each board of `org` (`keepKnownSprints`). */
const knownSprints = (queryClient: QueryClient, org: string) =>
  sessionSprints.get(queryClient)?.get(orgKey(org)) ?? NO_KNOWN_SPRINTS

/** Whether the session learned that the server deleted `org`'s board `board` (`KnownBoard.gone`). */
export const boardKnownGone = (queryClient: QueryClient, org: string, board: string) =>
  (knownSprints(queryClient, org).get(board)?.gone ?? null) !== null

/**
 * How `org`'s board `board`'s sprint `sprint` ended, as the facts of every read and answer this
 * session decide it (`BoardFacts.endOf`), or closed once a source named it closed at any version
 * (`KnownSprint.said`), which the server never undoes, though no source tells its rollover; null
 * while they cannot tell.
 */
export const knownSprintEnd = (
  queryClient: QueryClient,
  org: string,
  board: string,
  sprint: number,
): KnownEnd["_tag"] | null => {
  const end = everyBoardFacts(orgReads(queryClient, org)).get(board)?.endOf(sprint)
  if (end != null) return end._tag
  const known = knownSprints(queryClient, org).get(board)?.sprints.get(sprint)
  const named = [...(known?.said.values() ?? []), ...(known?.sprint == null ? [] : [known.sprint])]
  return named.some(({ state }) => state === "closed") ? "closed" : null
}

/**
 * Learns what `seen` says of the sprints of `org`'s board `board`, as the page learns it now
 * (`withSprintsSaid`), when `keepKnownSprints` keeps them for `queryClient`. Once the newest record
 * of one of them that has not ended falls behind the server's (`recordBehind`), as behind its start
 * or a refusal of a change of it as changed, the board's plan and History read again, whichever a
 * page shows, for its record as the server has it, which the member's writes of it name
 * (`knownSprintRefusal`).
 */
const learnSprints = (queryClient: QueryClient, org: string, board: string, seen: SprintsSaid) => {
  const orgs = sessionSprints.get(queryClient)
  if (orgs === undefined) return
  const kept = knownSprints(queryClient, org)
  const known = kept.get(board) ?? UNKNOWN_BOARD
  const learned = withSprintsSaid(known, board, readClock(), seen)
  if (learned === known) return
  orgs.set(orgKey(org), new Map(kept).set(board, learned))
  const behind = (sprint: KnownSprint | undefined) =>
    sprint !== undefined && !sprint.ended && recordBehind(sprint)
  const fellBehind = [...learned.sprints].some(
    ([id, sprint]) => behind(sprint) && !behind(known.sprints.get(id)),
  )
  if (!fellBehind) return
  for (const queryKey of [planQueryKey(org, board), historyQueryKey(org, board)]) {
    void queryClient.invalidateQueries({ queryKey, exact: true })
  }
}

/**
 * Learns that the sprint `sprint` of `org`'s board `board` ended: closed, so it started before;
 * ended, closed or deleted, which says nothing of a start; or gone, as the server answered it has
 * no such sprint, which `withSprintsSaid` takes as deleted once the page knows the board outlived
 * that answer (`goneEnded`); and how, when the source tells (`by`), with the answer of the member's
 * saved deletion or close of it (`answer`): a close's record of the sprint, closed, and the answer
 * itself, which shows of an issue it does not name whether the sprint held it (`KnownSprint.answer`,
 * `heldNever`).
 */
const learnEnded = (
  queryClient: QueryClient,
  org: string,
  board: string,
  sprint: number,
  how: "closed" | "ended" | "gone",
  by?: SprintEndedBy,
  answer?: SprintEnded,
) =>
  learnSprints(queryClient, org, board, {
    open: [],
    started: [],
    closed: how === "closed" ? [sprint] : [],
    ended: how === "ended" ? [sprint] : [],
    gone: how === "gone" ? [sprint] : [],
    endedBy: by === undefined ? [] : [{ id: sprint, by }],
    whole: answer === undefined || !("sprint" in answer) ? [] : [answer.sprint],
    answers: answer === undefined ? [] : [{ id: sprint, answer }],
  })

/**
 * Learns that `org`'s board `board` is gone, as a 404 `board_not_found` to a read or write of it, or
 * the server's answer to the member's deletion of it, says, so every sprint of it the page knows of,
 * or learns of since, ended, and every issue one held went to the backlog (`KnownBoard.gone`).
 */
const learnBoardGone = (queryClient: QueryClient, org: string, board: string) =>
  learnSprints(queryClient, org, board, { open: [], started: [], ended: [], boardGone: true })

/**
 * Learns that `org`'s board `board` was there after `sentAt`, when a write the server saved on it
 * was sent (`sendTo`): a move, new issue, placement, settings save, or deletion of the board found
 * it, and a sprint write found a sprint of it open, or added one to it, which a board has only
 * while it is there.
 */
const learnBoardShown = (queryClient: QueryClient, org: string, board: string, sentAt: number) =>
  learnSprints(queryClient, org, board, { open: [], started: [], ended: [], shows: sentAt })

/** The issues a board or plan read lists, by identity, as `learnListed` keeps them. */
const listingOf = (cards: ReadonlyArray<BoardCard>) =>
  cards.flatMap((card) => (card.repoId === null ? [] : [identityOf(card)]))

/** The ids of `sprints`, of one read of their board, it names active and planned. */
const byState = (sprints: ReadonlyArray<Sprint>) => ({
  started: sprints.flatMap((sprint) => (sprint.state === "active" ? [sprint.id] : [])),
  planned: sprints.flatMap((sprint) => (sprint.state === "planned" ? [sprint.id] : [])),
})

/**
 * What each source says of the sprints of its board (`SprintsSaid`), each field of a read or answer
 * that names a sprint, by board id; the clock's time is added as it is learnt (`learnSprints`).
 * `sentAt` is when the read or write was sent. A source that names a sprint open names it so as the
 * server had it after then (`shows`), and one that names a board's active sprint names that so
 * (`namedActive`), as one that names none does only when it says so: a board, plan, or History
 * read.
 */
const sprintsSaidIn = {
  /** A board read: its active sprint, or that it has none. */
  board: (id: string, { sprint, cards }: Board, sentAt: number) =>
    new Map([
      [
        id,
        {
          open: sprint === null ? [] : [sprint.id],
          started: sprint === null ? [] : [sprint.id],
          ended: [],
          whole: sprint === null ? [] : [sprint],
          namedActive: sentAt,
          listing: listingOf(cards),
          shows: sentAt,
        },
      ],
    ]),
  /**
   * A plan read: every open sprint of its board, the active one among them, and the other boards'
   * open sprints its issues are in (`otherSprints`), which are not each board's every one, but name
   * its active sprint when they name one active, and each one's version, state, and name, as the
   * read of their plans found them.
   */
  plan: (id: string, { sprints, otherSprints, items }: Plan, sentAt: number) => {
    const listing = listingOf(items)
    const seen = new Map<string, SprintsSaid>([
      [
        id,
        {
          open: sprints.map((sprint) => sprint.id),
          ...byState(sprints),
          ended: [],
          whole: sprints,
          listedAll: sentAt,
          namedActive: sentAt,
          listing,
          shows: sentAt,
        },
      ],
    ])
    for (const sprint of otherSprints) {
      const known = seen.get(sprint.board) ?? {
        open: [],
        started: [],
        planned: [],
        ended: [],
        listing,
      }
      const active = sprint.state === "active"
      seen.set(sprint.board, {
        ...known,
        open: [...known.open, sprint.id],
        started: active ? [...known.started, sprint.id] : known.started,
        planned: active ? known.planned : [...(known.planned ?? []), sprint.id],
        versions: [...(known.versions ?? []), sprint],
        namedActive: active ? sentAt : known.namedActive,
        shows: sentAt,
      })
    }
    return seen
  },
  /**
   * A History read: every open sprint of its board, the active one among them, and the closed ones,
   * which each started before it closed, every one when it lists fewer than `MAX_SPRINT_HISTORY`.
   */
  history: (id: string, { sprints, closed }: BoardSprintList, sentAt: number) =>
    new Map([
      [
        id,
        {
          open: sprints.map((sprint) => sprint.id),
          ...byState(sprints),
          closed: closed.map((sprint) => sprint.id),
          ended: [],
          whole: [...sprints, ...closed],
          listedAll: sentAt,
          namedActive: sentAt,
          closedWhole: closed.length < MAX_SPRINT_HISTORY,
          shows: sentAt,
        },
      ],
    ]),
  /**
   * A sprint write's answer, on the sprint's board: the sprint as the server saved it, which is the
   * board's active sprint once it is active.
   */
  answered: (sprint: Sprint, sentAt: number) => {
    const active = sprint.state === "active"
    return new Map([
      [
        sprint.board,
        {
          open: sprint.state === "closed" ? [] : [sprint.id],
          started: active ? [sprint.id] : [],
          planned: sprint.state === "planned" ? [sprint.id] : [],
          closed: sprint.state === "closed" ? [sprint.id] : [],
          ended: [],
          whole: [sprint],
          namedActive: active ? sentAt : undefined,
          shows: sentAt,
        },
      ],
    ])
  },
  /**
   * A new issue's answer, on the board the request named: the state of the sprint its plan joined,
   * and the board's active sprint as the write of its plan read it, in one batch, or none once that
   * write saved the plan (`orderSaved`); null says nothing otherwise, since no write of the plan may
   * have answered.
   */
  created: (
    id: string,
    { card, orderSaved, sprintState, activeSprint }: CreateCardResult,
    sentAt: number,
  ) => {
    const joined = sprintState === null ? null : (card.plan?.sprint ?? null)
    const open = [...(joined === null ? [] : [joined]), ...(activeSprint ? [activeSprint.id] : [])]
    const started = [
      ...(joined !== null && sprintState === "active" ? [joined] : []),
      ...(activeSprint ? [activeSprint.id] : []),
    ]
    const planned = joined !== null && sprintState === "planned" ? [joined] : []
    return new Map([
      [
        id,
        {
          open,
          started,
          planned,
          ended: [],
          namedActive: orderSaved || started.length > 0 ? sentAt : undefined,
          shows: sentAt,
        },
      ],
    ])
  },
}

/** Learns what `seen` says of the sprints of each board of `org`, by board id. */
const learnSaid = (
  queryClient: QueryClient,
  org: string,
  seen: ReadonlyMap<string, SprintsSaid>,
) => {
  for (const [board, each] of seen) learnSprints(queryClient, org, board, each)
}

/**
 * Keeps, for the session, what every source says of each board's sprints (`KnownSprint`), by board
 * id (`sprintsSaidIn`): each read of the board, of its plan, and of its History, once, as its
 * answer lands; each other board's sprint a plan read names (`Plan.otherSprints`); each sprint
 * write's answer (`sprintWrites`) and each new issue's (`createWrites`); each placement the server
 * refused as `sprint_closed`, into a sprint of the plan it was made on, as ended, and as
 * `sprint_not_found` so, as gone (`placeWrites`), each sprint write it refused as 404
 * `sprint_not_found`, as gone, and each change or deletion of a sprint it refused as 409
 * `plan_changed` (`sprintWrites`); each deletion or close of the member's it saved
 * (`storeSprintEnded`); and each write it saved, which shows its board was there after it was sent
 * (`sendTo`, `learnBoardShown`). Only a read is a snapshot of its board, which
 * `sentRead` dates as its answer comes (`ReadTimes`): a store's edit mixes one write's answer into
 * an older read, keeping that read's times (`editCached`), so it tells nothing here, and the
 * write's answer tells what it says itself. A sprint ended once the server said so, and started too
 * once it said the sprint closed (History, `sprint_closed`, a saved close), or a read or write sent
 * after the page knew of it, or knew it started, says otherwise (`withSprintsSaid`), also once no
 * read the cache holds shows it so, as when a read replaced the one that did while another still
 * lists it open (`OrgReads.knownSprints`, `BoardFacts.ended`). The facts take each sprint at the
 * newest version any source answered. An issue's plan names its sprint but not its board, so tells
 * nothing of it here. A read of a board, its plan, or its History that answers 404
 * `board_not_found` says the board is gone (`learnBoardGone`), as `dropBoardReads` learns of a
 * write's. It only grows, and lives as long as `queryClient`, whose cache nothing clears; answers
 * what stops it.
 */
export const keepKnownSprints = (queryClient: QueryClient) => {
  if (!sessionSprints.has(queryClient)) sessionSprints.set(queryClient, new Map())
  // The reads learnt so far, by their times, which every edit of one keeps.
  const learnt = new WeakSet<ReadTimes>()
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return
    const { queryKey, queryHash, state } = event.query
    const [scope, org] = queryKey
    if (scope !== BOARD_READ || typeof org !== "string") return
    if (event.action.type === "error") {
      const id = String(queryKey.at(-1))
      const ofBoard = [boardQueryKey, planQueryKey, historyQueryKey].some(
        (key) => queryHash === hashKey(key(org, id)),
      )
      if (ofBoard && boardGone(event.action.error)) learnBoardGone(queryClient, org, id)
      return
    }
    if (event.action.type !== "success" || !isAnswer(state.data)) return
    const times = readTimesOf(state.data)
    if (times === undefined || learnt.has(times)) return
    learnt.add(times)
    const id = String(queryKey.at(-1))
    const { sentAt } = times
    const seen =
      queryHash === hashKey(boardQueryKey(org, id))
        ? sprintsSaidIn.board(id, state.data as Board, sentAt)
        : queryHash === hashKey(planQueryKey(org, id))
          ? sprintsSaidIn.plan(id, state.data as Plan, sentAt)
          : queryHash === hashKey(historyQueryKey(org, id))
            ? sprintsSaidIn.history(id, state.data as BoardSprintList, sentAt)
            : undefined
    if (seen !== undefined) learnSaid(queryClient, org, seen)
  })
}

/** Whether `error` is the server's refusal of a write because its sprint is closed or gone. */
const sprintRefused = (error: unknown, codes: ReadonlyArray<string>, status: number) =>
  error instanceof RequestFailed &&
  error.status === status &&
  error.code !== undefined &&
  codes.includes(error.code)

/**
 * By query client and organization (`orgKey`), which repository has each name and which name each
 * repository has, by the newest claims the server answered this session (`keepNameOwners`). Each
 * organization's claims, and the map of them, are replaced, never changed, so a view can tell
 * whether they are the ones it projected from, and a page that names repositories of any
 * organization whether any changed (`sessionNameOwners`).
 */
const nameOwners = new WeakMap<QueryClient, ReadonlyMap<string, NameOwners>>()

// Who hears of each change of the claims of each query client (`subscribeNameClaims`).
const claimListeners = new WeakMap<QueryClient, Set<() => void>>()

/**
 * Keeps each of `said`'s names, by organization (`orgKey`), said `at`, newer than the claim kept of
 * its name or of its repository in that organization (`withNameClaims`), and tells each listener
 * when any changed (`subscribeNameClaims`).
 */
const learnNames = (
  queryClient: QueryClient,
  said: ReadonlyMap<string, ReadonlyArray<RepoName>>,
  at: number,
) => {
  const orgs = nameOwners.get(queryClient)
  if (orgs === undefined) return
  let learnt: Map<string, NameOwners> | undefined
  for (const [org, named] of said) {
    const kept = orgs.get(org) ?? NO_NAME_CLAIMS
    const owners = withNameClaims(kept, named, at)
    if (owners === kept) continue
    learnt ??= new Map(orgs)
    learnt.set(org, owners)
  }
  if (learnt === undefined) return
  nameOwners.set(queryClient, learnt)
  tellClaims(queryClient)
}

/** Tells each listener that the session's word of names changed (`subscribeNameClaims`). */
const tellClaims = (queryClient: QueryClient) => {
  for (const listener of claimListeners.get(queryClient) ?? []) listener()
}

/**
 * Calls `listener` whenever the session's claims of any organization's names change
 * (`sessionNameOwners`), or the server's refusals of names it heard (`refusalsOf`), which an answer
 * heard past the caches, as the settings dialog's read of a board after a conflict, or a panel's
 * read the cache stopped, changes without a change of either cache. Answers what stops it.
 */
export const subscribeNameClaims = (queryClient: QueryClient, listener: () => void) => {
  const listeners = claimListeners.get(queryClient) ?? new Set()
  claimListeners.set(queryClient, listeners)
  listeners.add(listener)
  const refusals = subscribeRefusals(queryClient, listener)
  return () => {
    listeners.delete(listener)
    refusals()
  }
}

/**
 * Keeps what `heard`, one answer's, says of names (`HeardNames`), said `heard.at`: each repository
 * it names by the name it named it under, in the organization its `owner/name` names (`orgKey`).
 * The server read a write's answer in the organization its request named, so one that names an
 * issue under another organization, as after a transfer, says its repository has that name there,
 * which it takes from any repository an older read of that organization listed under it, and no
 * name of the request's, which takes every name of that one from it and gives none to another
 * repository (`RepoName`). Each name it claims unambiguously (`saidAtOnce`) is the server's word,
 * as of when its request was sent, that the repository has it, which the session's refusals go by
 * (`learnHeld`).
 */
const learnHeard = (queryClient: QueryClient, { named, at, sentAt, writtenIn }: HeardNames) => {
  const said = new Map<string, Array<RepoName>>()
  const say = (org: string, name: RepoName) => {
    const names = said.get(org) ?? []
    names.push(name)
    said.set(org, names)
  }
  for (const { repo, repoId } of named) {
    const slash = repo.indexOf("/")
    const owner = orgKey(repo.slice(0, slash))
    say(owner, { repo: repo.slice(slash + 1), repoId })
    if (writtenIn !== null && owner !== orgKey(writtenIn)) {
      say(orgKey(writtenIn), { repo: null, repoId })
    }
  }
  learnNames(queryClient, said, at)
  learnHeld(
    queryClient,
    [...said].flatMap(([org, names]) =>
      saidAtOnce(names, at).claims.flatMap(({ repo, repoId }) =>
        repo === null ? [] : [{ repo: `${org}/${repo}`, repoId }],
      ),
    ),
    sentAt,
  )
}

/**
 * Which repository has each name of `org`, and which name each repository has, by the newest
 * claims this session (`keepNameOwners`).
 */
const knownOwners = (queryClient: QueryClient, org: string): NameOwners =>
  sessionNameOwners(queryClient).get(orgKey(org)) ?? NO_NAME_CLAIMS

const NO_ORGANIZATIONS: ReadonlyMap<string, NameOwners> = new Map()

/**
 * Which repository has each name of every organization, and which name each repository has, by the
 * newest claims this session (`keepNameOwners`), by organization (`orgKey`): a new map whenever an
 * organization's claims change, so every Forgejo link, which may name a repository of any
 * organization, follows them (`useForgejoLinks`).
 */
export const sessionNameOwners = (queryClient: QueryClient) =>
  nameOwners.get(queryClient) ?? NO_ORGANIZATIONS

/**
 * The ids of the repositories that may have the name `repo`, an `owner/name` in any case, by the
 * newest word of the name this session in the organization its owner names, whatever the spelling
 * (`keepNameOwners`, `ownerIds`): its newest claim's, or each a newer read or answer named under it;
 * none for a name the server said nothing of.
 */
export const claimedOwnerIds = (queryClient: QueryClient, repo: string) => {
  const org = repo.slice(0, repo.indexOf("/"))
  return ownerIds(org, knownOwners(queryClient, org), repo)
}

/**
 * Keeps, for the session, which repository has each name of every organization and which name each
 * repository has: the newest claim of the name, and of the repository, the server answered
 * (`withNameClaims`), by which every view shows issues and every page links them to Forgejo
 * (`OrgReads.owners`, `hasName`, `claimedTaken`). It hears every answer that names repositories by
 * the name Forgejo gave them and their Forgejo id as it comes (`hearNames`, `NAMING_ANSWERS`),
 * whatever the page does with it then, one the cache drops or never holds included, as the settings
 * dialog's read of a board after a conflict: a read's said when it was sent (`heardRead`), a
 * write's when its answer came (`heardWrite`), never when a store took it in, so a read sent after
 * a write's answer came, as the reads `readBoardsAgain` makes before the answer is stored, is
 * newer, and one sent before, which the write stops if it is still on its way
 * (`syncBoardsWithWrites`), says nothing newer (`learnHeard`). An answer the page did not read,
 * as a test's or a store's edit of a cached one, says nothing. It hears so
 * too, as it comes, the server's refusal of a request as another repository has the name the
 * request named its repository by, and each read's answer under that name (`learnAsked`). The
 * organization's repository listing, which the composer's refusals compare with
 * (`newIssueRepos`), keeps the date of its newest read also when its answer equals the one
 * before, which the cache keeps in its place (`sharedAsRead`). A claim keeps its name and its
 * repository until a newer one: neither a read that replaces the one that claimed it, nor one that
 * no longer reads the name, nor a board that is gone, gives the name back to a repository an older
 * read listed under it, or a repository back a name an older read listed it under, nor does a read
 * sent before the claim, however late it lands. It lives as long as `queryClient`.
 */
export const keepNameOwners = (queryClient: QueryClient) => {
  if (!nameOwners.has(queryClient)) nameOwners.set(queryClient, new Map())
  queryClient.setQueryDefaults(["org-repos"], { structuralSharing: sharedAsRead })
  hearNames(queryClient, {
    names: (heard) => learnHeard(queryClient, heard),
    asked: (heard) => learnAsked(queryClient, heard),
  })
}

/**
 * Makes every mutation keyed under `boardWriteKey(org)` a board write. When one starts, it stops
 * the organization's board reads in flight, whose answers predate it, as its request does again
 * (`onItsWay`). When the organization's last pending write ends, it stops the reads that started
 * meanwhile and reads the boards again, once, however many writes ended with it, and lets go of
 * the writes that ended, which the writes that the board's moves, new issues, and placements keep
 * (`KEPT_WRITES`), unless a view a drag held may show what predates them (`letGoOfEnded`). A
 * board's first read would otherwise not restart: the read again joins a read in flight while the
 * board has no answer yet.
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
    // A view a drag holds still is read as the drag ends (`holdForDrag`).
    void queryClient.invalidateQueries({
      ...boards,
      predicate: (query) => !heldByDrag(queryClient, query.queryHash),
    })
    const owing = owedReads.get(queryClient)
    for (const [hash, owed] of owing ?? []) {
      if (owed.queryKey[1] !== boards.queryKey[1]) continue
      if (heldByDrag(queryClient, hash)) owing?.delete(hash)
      else void readOwed(queryClient, hash, owed)
    }
    letGoOfEnded(queryClient, org)
  })
}

/**
 * Reads again, once, the views of two reads of an organization that were on their way together and
 * disagree about an issue, one leaving it out or saying otherwise of what Forgejo decides than the
 * newest read that lists it (`overlappingReads`): either may have reached the server last, so the
 * views show the issue as the newest read that lists it has it until reads that overlap neither
 * land. It reads the other read's view first, then the newest one's, one after the other, so the
 * two new reads do not overlap; a read that lands meanwhile is looked at once they did. So too a
 * view whose answer says otherwise than the answer before it, whose read was on its way with its
 * own (`overlapped`), since the earlier may have landed last. It reads nothing while a write of the
 * organization is pending, whose end reads the boards and plans again, and then reads such a view
 * that no page shows any more too; nor does it read a view no page read itself.
 */
export const settleOverlappingReads = (queryClient: QueryClient) => {
  const settling = new Set<string>()
  // When each view's read the last settling started from was sent, by query.
  const settled = new Map<string, number | undefined>()
  const settle = async (org: string) => {
    if (settling.has(org) || writingBoards(queryClient, org)) return
    const cache = queryClient.getQueryCache()
    const reads = orgReads(queryClient, org)
    const views = new Map<
      string,
      { readonly queryKey: QueryKey; readonly sentAt: number | undefined }
    >()
    const fresh = (queryKey: QueryKey, sentAt: number | undefined) =>
      settled.get(hashKey(queryKey)) !== sentAt
    const view = (ref: ReadRef) => ({
      queryKey: ref.kind === "board" ? boardQueryKey(org, ref.board) : planQueryKey(org, ref.board),
      sentAt: (ref.kind === "board" ? reads.boards : reads.plans).get(ref.board)?.readAt,
    })
    // A view a drag holds still is read as the drag ends (`holdForDrag`), and settles nothing
    // until then.
    const free = (queryKey: QueryKey) => !heldByDrag(queryClient, hashKey(queryKey))
    for (const pair of overlappingReads(reads)) {
      const pairViews = [view(pair.other), view(pair.newest)].filter((each) => free(each.queryKey))
      if (pairViews.some((each) => fresh(each.queryKey, each.sentAt))) {
        for (const each of pairViews) views.set(hashKey(each.queryKey), each)
      }
    }
    for (const query of cache.findAll({ queryKey: everyBoardQueryKey(org) })) {
      const data = query.state.data
      if (!isAnswer(data) || !overlapped.has(data)) continue
      const sentAt = readTimesOf(data)?.sentAt
      if (fresh(query.queryKey, sentAt) && free(query.queryKey)) {
        views.set(query.queryHash, { queryKey: query.queryKey, sentAt })
      }
    }
    if (views.size === 0) return
    settling.add(org)
    try {
      // A write that starts meanwhile stops the reads on their way; its end settles the rest.
      for (const [hash, { queryKey, sentAt }] of views) {
        if (writingBoards(queryClient, org)) break
        // A drag that started meanwhile holds the view still, and reads it again as it ends.
        if (heldByDrag(queryClient, hash)) continue
        const query = cache.find({ queryKey, exact: true })
        // A read on its way, as the one a write's end starts, serves, and so does one that landed
        // since this settling began, which the next one looks at.
        const data = query?.state.data
        if (isAnswer(data) && readTimesOf(data)?.sentAt !== sentAt) continue
        settled.set(hash, sentAt)
        if (query?.options.queryFn === undefined) continue
        const errors = query.state.errorUpdateCount
        // Read through the query, which `refetchQueries` skips when every page that keeps it has
        // it disabled. Offline, settling waits for the read until the connection is back, so the
        // reads stay one after the other.
        await query.fetch(undefined, { cancelRefetch: false }).catch(() => undefined)
        // A read stopped before it landed, as by a write or a drag, leaves the view to settle.
        const now = query.state
        const landed = !isAnswer(now.data) || readTimesOf(now.data)?.sentAt !== sentAt
        if (!landed && now.errorUpdateCount === errors) settled.delete(hash)
      }
    } finally {
      settling.delete(org)
    }
    if (!writingBoards(queryClient, org)) return settle(org)
  }
  const reads = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    const [scope, org] = event.query.queryKey
    if (scope === BOARD_READ && typeof org === "string") void settle(org)
  })
  const writes = queryClient.getMutationCache().subscribe((event) => {
    if (event.type !== "updated") return
    if (event.action.type !== "success" && event.action.type !== "error") return
    const [scope, org] = event.mutation.options.mutationKey ?? []
    if (scope === BOARD_WRITE && typeof org === "string") void settle(org)
  })
  return () => {
    reads()
    writes()
  }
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
 * Shows a board move, new issue, or card edit as the server answered it (`answer`'s card) on every
 * cached plan and board of the organization: in its column and at its rank on every board read
 * that shows that column and its repository, by the settings it was listed under or by the board's newest
 * settings, and off every other. A read so keeps every card its own settings show, or the views
 * would take the card for one someone moved since (`project`), and a board whose newest settings
 * read a repository that its read did not still holds the card, as a closed one that no plan
 * lists. A read that has a later plan of the issue than the answer (`laterPlan`) was made after
 * it, and keeps its plan. A move on its way shows on them by the same rules (`project`). A card
 * answered under another organization (`cardOfOrg`), whose repository was transferred there, goes
 * on none of them, as a board read leaves a transferred repository out, but its plan is still
 * `org`'s, which the server read there, so the session keeps it (`learnPlans`). Either way the issue
 * leaves every read that lists it under another name (`withoutOtherNames`), which a rename or
 * transfer that the answer follows took from it, so no read shows it twice, and one that reads only
 * that name shows it no longer, as its next read would. A plan that then lists it nowhere keeps it
 * among the issues answers took off it, and so another repository's issue that it listed under
 * the answer's key, which the answer takes, each with its own plan (`withTakenOff`, `newestOf`),
 * never one older than it kept, and lets go of one it lists again; the views count each once in its
 * sprint (`project`). A plan whose read counted the issue without naming it keeps the sprint it
 * counted it in (`withUnnamed`), which the views count it out of, and a new issue is none of the
 * issues a close stored before it rolled over unnamed (`RolledUnnamed.noneOf`). The plan's counts
 * stay the server's, which its next read replaces with the record.
 */
export const storeBoardCard = (
  queryClient: QueryClient,
  org: string,
  answer: { readonly card: BoardCard },
) => {
  const { card } = answer
  const ours = cardOfOrg(org, card)
  const before = knownPlans(queryClient, org).get(identityOf(card)) ?? null
  const came = answeredAt(answer) ?? readClock()
  // The server read the plan in `org`, whatever organization has the issue now.
  learnPlans(queryClient, org, [card], came)
  // The issue is where the answer says, whatever read lists it, also when none can take it.
  if (ours) learnSeen(queryClient, org, [card], { readAt: came, landedAt: came })
  /** The answer as a read that lists `cards` takes it, under whichever name it lists the issue. */
  const keepingLaterPlan = (cards: ReadonlyArray<BoardCard>) => {
    const cached = cards.find((each) => sameIssue(each, card))
    return cached !== undefined && laterPlan(cached.plan, card.plan)
      ? { ...card, plan: cached.plan }
      : card
  }
  const known = knownPlans(queryClient, org)
  editEveryCached<CachedPlan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) => {
    const items = withoutOtherNames(plan.items, card)
    const listed = items === plan.items ? plan : { ...plan, items }
    const kept = keepingLaterPlan(plan.items)
    const stored = ours ? withBoardCard(listed, kept) : listed
    const taken = withTakenOff(stored, plan.items, newestOf(kept, known))
    const counted = withUnnamed(taken, card, before, card.plan)
    // Forgejo made a new issue the member made after every close stored so far, which then rolled
    // over none of its issues, whatever plan someone gave it meanwhile.
    return "planSaved" in answer && counted.rolledUnnamed !== undefined
      ? {
          ...counted,
          rolledUnnamed: counted.rolledUnnamed.map((rolled) => ({
            ...rolled,
            noneOf: [...rolled.noneOf, identityOf(card)],
          })),
        }
      : counted
  })
  const newest = newestBoardSettings(orgReads(queryClient, org))
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (read) => {
    let cards = withoutOtherNames(read.cards, card)
    if (ours) {
      const kept = keepingLaterPlan(read.cards)
      const shown = showsCard(read, kept) || showsCard(newest(read), kept)
      cards = withAnswers(cards, new Map([[kept.key, kept]]), () => shown)
    }
    return cards === read.cards ? read : { ...read, cards }
  })
  readAgainInFlight(queryClient, org)
}

/**
 * `cards` without the issue `card` (`sameIssue`) under any other key than `card`'s, the name its
 * repository had before a rename or transfer; `cards` itself when they have none.
 */
const withoutOtherNames = (cards: ReadonlyArray<BoardCard>, card: BoardCard) =>
  cards.some((each) => each.key !== card.key && sameIssue(each, card))
    ? cards.filter((each) => each.key === card.key || !sameIssue(each, card))
    : cards

/**
 * The plan of an issue a cached plan lists, by its identity: of the answer's issue, the answer's as
 * the read keeps it (`answer`); of another, the later of the read's and the newest the server
 * answered this session (`known`, `keepNewestPlans`). Never the plan of another issue under its key.
 */
const newestOf =
  (answer: BoardCard, known: ReadonlyMap<string, CardPlan>) =>
  (issue: BoardCard): CardPlan | null => {
    if (sameIssue(issue, answer)) return answer.plan
    const newest = known.get(identityOf(issue)) ?? null
    return laterPlan(newest, issue.plan) ? newest : issue.plan
  }

/**
 * Counts a comment the member added to `issue` on every cached plan and board of the
 * organization, which all show the issue as its newest read has it: on each card of the issue
 * (`sameIssue`), whatever name a read lists it under, and on no other repository's issue under its
 * name.
 */
export const storeComment = (queryClient: QueryClient, org: string, issue: IssueIdentity) => {
  countSeenComment(queryClient, org, issue)
  const counted = (cards: ReadonlyArray<BoardCard>) =>
    cards.some((card) => sameIssue(card, issue))
      ? cards.map((card) =>
          sameIssue(card, issue) ? { ...card, comments: card.comments + 1 } : card,
        )
      : cards
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) => {
    const items = counted(plan.items)
    return items === plan.items ? plan : { ...plan, items }
  })
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) => {
    const cards = counted(board.cards)
    return cards === board.cards ? board : { ...board, cards }
  })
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
 * the organization whose card of the key is the same issue (`sameIssue`). A plan whose read counted
 * the issue without naming it keeps the sprint it counted it in (`withUnnamed`).
 */
export const storePlan = (queryClient: QueryClient, org: string, result: PlanResult) => {
  const before = knownPlans(queryClient, org).get(identityOf(result)) ?? null
  learnPlans(queryClient, org, [result], answeredAt(result) ?? readClock())
  // A read that has a later plan of the issue than the answer was made after that save, and one
  // whose card of the key is another issue, of a repository renamed away since, lists none of it.
  const keeps = (cards: ReadonlyArray<BoardCard>) =>
    cards.some(
      (card) =>
        card.key === result.key && (!sameIssue(card, result) || laterPlan(card.plan, result.plan)),
    )
  editEveryCached<CachedPlan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    withUnnamed(keeps(plan.items) ? plan : placedPlan(plan, result), result, before, result.plan),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    keeps(board.cards) ? board : withCardPlan(board, result.key, result.plan),
  )
  readAgainInFlight(queryClient, org)
}

/**
 * Shows a sprint as the server answered a write of it on every cached plan of its board: added,
 * or in place of the sprint with its id, in the order the server answers sprints in; and on its
 * board's cached reads, which show it once it started and its changes while it is active
 * (`withActiveSprint`).
 */
export const storeSprint = (queryClient: QueryClient, org: string, sprint: Sprint) => {
  editEveryCached<Plan>(queryClient, { queryKey: planQueryKey(org, sprint.board) }, (plan) => ({
    ...plan,
    sprints: [...plan.sprints.filter((known) => known.id !== sprint.id), sprint].sort(
      compareSprints,
    ),
    unlisted: { [sprint.id]: 0, ...plan.unlisted },
  }))
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    withActiveSprint(board, sprint),
  )
  readAgainInFlight(queryClient, org)
}

/** Titles as people read them, case and accents aside, as the server orders open epics. */
const byTitle = new Intl.Collator("en", { sensitivity: "base" }).compare

/**
 * Stores what the server answered `write`, an epic record write, on the Epics page's read and the
 * pickers' open epics, so the next write of the epic the page makes names the version the server
 * has now: the epic as stored, `saved`, in place of the one with its id, or none after a deletion.
 * A cached epic of a later version, which a read since the write has, keeps it, and so do the open
 * epics then. An add shows in the pickers; the page lists it once it reads again.
 */
export const storeEpic = (
  queryClient: QueryClient,
  org: string,
  write: EpicRecordWrite,
  saved: EpicResult["epic"] | null,
) => {
  const id = write._tag === "EpicCreate" ? saved?.id : write.epic
  if (id === undefined) return
  const cached = queryClient
    .getQueryData<Epics>(epicsQueryKey(org))
    ?.epics.find((epic) => epic.id === id)
  if (saved !== null && cached !== undefined && cached.version > saved.version) return
  const stored = write._tag === "EpicDelete" ? null : saved
  editCached<Epics>(queryClient, epicsQueryKey(org), (data) => ({
    ...data,
    epics: data.epics.flatMap((epic) => {
      if (epic.id !== id) return [epic]
      return stored === null
        ? []
        : [{ ...epic, title: stored.title, state: stored.state, version: stored.version }]
    }),
  }))
  editCached<OpenEpics>(queryClient, openEpicsQueryKey(org), (data) => ({
    epics: [
      ...data.epics.filter((epic) => epic.id !== id),
      ...(stored?.state === "open" ? [{ id: stored.id, title: stored.title }] : []),
    ].sort((a, b) => byTitle(a.title, b.title) || a.id - b.id),
  }))
}

/**
 * By query client and sprint id, when `storeSprintEnded` took a sprint off the cached plans, on the
 * clock that dates reads. Its edit keeps each plan's read times (`editCached`), so only this says
 * since when a plan without the sprint shows it ended (`sprintTakenOffAt`).
 */
const sprintsTakenOff = new WeakMap<QueryClient, Map<number, number>>()

/**
 * When the answer to a deletion or close of `sprint`, or reads that decided one whose answer was
 * lost, took it off the cached plans (`storeSprintEnded`), on the clock that dates reads; undefined
 * when nothing did.
 */
export const sprintTakenOffAt = (queryClient: QueryClient, sprint: number) =>
  sprintsTakenOff.get(queryClient)?.get(sprint)

/**
 * Takes a sprint the server deleted or closed (`ended`) off every cached plan of the organization,
 * and puts the issues the answer names (`movedBy`) where it moved them on every cached plan and
 * board with the plan it answered, as the server did, one a cache has as New among them: on each
 * cached card of the issue by its identity (`identityOf`), whatever name a read lists it under,
 * and on no other repository's issue under its key, which the answer may name another issue under
 * too; a plan lists the closed ones in the backlog no more. An issue it does not name stays as cached until a read shows where it is
 * (`sprintWrites` reads again when a cache has one in the sprint), and so does one a cache has no
 * earlier plan of (`laterPlan`), as a read made after the write has. A close's rollover counts the
 * issues it rolled over without naming them among those its plan leaves out (`unlisted`), on a plan
 * that lists the sprint at the version the close named, so read before it; one read since counts
 * them already. The views may name one of them since, which they count where its newest plan has
 * it, so such a plan keeps, of each close apart, how many there were, the issues the answer named,
 * none of them, when its answer came, and what the page knew of each issue before
 * (`CachedPlan.rolledUnnamed`: its newest plan, or none for one the session saw only without one),
 * by which the views count the rollover at least once one may be such an issue
 * (`withUnnamedMoved`). Such a plan keeps each issue the answer names in the rollover that it names
 * nowhere (`CachedPlan.unnamed`): one of a repository its read failed to list, which it counted in
 * the closed sprint, and one that came since, which it counted in none, so the views count it in
 * the rollover. An
 * answer that was lost (undefined), once a read shows the write saved, names no issue. The board's
 * cached reads show no active sprint then, nor its issues closed before the Done window
 * (`withSprintEnded`). A saved deletion or close changes the board's sprint history, which reads
 * itself again.
 */
export const storeSprintEnded = (
  queryClient: QueryClient,
  org: string,
  ended: SprintEnd,
  answer: SprintEnded | undefined,
) => {
  const { sprint } = ended
  // Only an answer tells how the sprint ended: reads that decided a write whose answer was lost
  // tell it themselves, as History does, whichever way it ended.
  learnEnded(
    queryClient,
    org,
    ended.board,
    sprint,
    ended._tag === "SprintClose" ? "closed" : "ended",
    answer === undefined
      ? undefined
      : ended._tag === "SprintClose"
        ? { _tag: "closed", rollover: ended.rollover }
        : { _tag: "deleted" },
    answer,
  )
  // What the page knew of each issue when the close was sent, before the reads it made since
  // (`readBoardsAgain`) and its answer taught it more; an answer no close sent is stored as it came.
  const known =
    (answer === undefined ? undefined : knownWhenSent.get(answer)) ?? knownNow(queryClient, org)
  let knew: Record<string, CardPlan | null> | undefined
  const knewBefore = () => {
    knew ??= Object.fromEntries([
      ...[...known.seen].flatMap(([id, seen]) =>
        seen.some((each) => each.plan === null) ? [[id, null] as const] : [],
      ),
      ...known.plans,
    ])
    return knew
  }
  const came = (answer === undefined ? undefined : answeredAt(answer)) ?? readClock()
  const takenOff = sprintsTakenOff.get(queryClient) ?? new Map<number, number>()
  sprintsTakenOff.set(queryClient, takenOff.set(sprint, readClock()))
  const answered = answer === undefined ? [] : movedBy(answer)
  // Each issue the answer names was in the sprint right before, one list change and one revision
  // earlier, as the statement that moved it keeps its rank, points, and epic: a plan the server had
  // after every close stored before, which the writes reach one at a time.
  const was = answered.map((each) => ({
    ...each,
    plan: {
      ...each.plan,
      sprint,
      listChanges: each.plan.listChanges - 1,
      revision: each.plan.revision - 1,
    },
  }))
  learnPlans(queryClient, org, [...answered, ...was], came)
  const rollover = ended._tag === "SprintClose" ? ended.rollover : null
  const unnamed =
    answer !== undefined && "rolledOver" in answer
      ? answer.rolledOver - answered.filter((each) => each.plan.sprint === rollover).length
      : 0
  // By identity: the answer may name two repositories' issues under one key, and an issue under
  // another name than a cached read lists it under.
  const answers = new Map(answered.map((each) => [identityOf(each), each]))
  const returned = (card: BoardCard): BoardCard => {
    const answer = answers.get(identityOf(card))
    return answer === undefined || !laterPlan(answer.plan, card.plan)
      ? card
      : { ...card, plan: answer.plan }
  }
  editEveryCached<CachedPlan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) => {
    const { [sprint]: _, ...rest } = plan.unlisted
    // Only a plan read before the close, which lists the sprint as the close found it, counts the
    // issues it rolled over in the sprint still; one read since counts them in the rollover.
    const before = plan.sprints.some(
      (known) => known.id === sprint && known.version === ended.version,
    )
    const counts = before && rollover !== null && rest[rollover] !== undefined
    const unlisted =
      counts && rollover !== null ? { ...rest, [rollover]: (rest[rollover] ?? 0) + unnamed } : rest
    const kept = (plan.rolledUnnamed ?? []).filter((each) => each.sprint !== sprint)
    const rolledUnnamed =
      counts && rollover !== null && unnamed > 0
        ? [
            ...kept,
            {
              sprint: rollover,
              closed: sprint,
              board: plan.board.id,
              sent: known.at,
              at: came,
              count: unnamed,
              noneOf: answered.map((each) => identityOf(each)),
              moved: Object.fromEntries(
                answered.map((each) => [identityOf(each), each.plan.revision]),
              ),
              knew: knewBefore(),
            },
          ]
        : kept
    const { rolledUnnamed: _rolled, ...counted } = plan
    const without = {
      ...counted,
      ...(rolledUnnamed.length === 0 ? {} : { rolledUnnamed }),
      sprints: plan.sprints.filter((known) => known.id !== sprint),
      unlisted,
    }
    const cards = new Map(
      plan.items.flatMap((item) => {
        const card = returned(item)
        return card === item ? [] : [[item.key, card]]
      }),
    )
    const stored = withBoardCards(without, cards)
    if (!before || rollover === null || !Object.hasOwn(stored.unlisted, rollover)) return stored
    // Such a plan counted each issue it rolled over that the plan names nowhere in the sprint, as
    // one of a repository its read failed to list, or in none, as one that came since; the views
    // count it in the rollover (`CachedPlan.unnamed`, `withUnnamedMoved`).
    const named = [...stored.items, ...(stored.takenOff ?? []), ...(stored.unnamed ?? [])]
    const readIds = new Set(stored.readRepos.map((repo) => repo.repoId))
    const rolled = answered
      .filter(
        (issue) => issue.plan.sprint === rollover && !named.some((each) => sameIssue(each, issue)),
      )
      .map(({ repoId, number }) => ({
        repoId,
        number,
        sprint: readIds.has(repoId) ? null : sprint,
      }))
    return rolled.length === 0
      ? stored
      : { ...stored, unnamed: [...(stored.unnamed ?? []), ...rolled] }
  })
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) => {
    const cards = board.cards.map(returned)
    const answered = cards.every((card, index) => card === board.cards[index])
      ? board
      : { ...board, cards }
    return withSprintEnded(answered, sprint)
  })
  readAgainInFlight(queryClient, org)
  void queryClient.invalidateQueries({ queryKey: historyQueryKey(org, ended.board) })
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
  const plans = new Map<string, Read<CachedPlan>>()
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
      plans.set(id, { data: state.data as CachedPlan, ...read })
    } else if (queryHash === hashKey(savedBoardQueryKey(org, id))) {
      saved.set(id, { data: state.data as SavedBoard, ...read })
    }
  }
  const sightings = seenIssues(queryClient, org)
  // As the first request on its way was sent, while one is (`NamesAsSent`).
  const { names } = requestsOf(queryClient, org)
  return {
    boards,
    plans,
    saved,
    known: knownPlans(queryClient, org),
    listed: latestListed(queryClient, org),
    history: plansSeenOf(queryClient, org),
    batches: readBatches.get(queryClient)?.get(orgKey(org)) ?? NO_BATCHES,
    sprintsSeen: sprintsSeenBy.get(queryClient)?.get(orgKey(org))?.list ?? NO_SPRINTS_SEEN,
    seen: sightings.cards,
    dead: sightings.dead,
    archived: sightings.archived,
    states: sightings.states,
    layouts: sightings.layouts,
    options: sightings.options,
    owners: names?.owners ?? knownOwners(queryClient, org),
    knownSprints: knownSprints(queryClient, org),
    replaced: names?.replaced ?? refusalsOf(queryClient).names,
    // Only a close's issues rolled over unnamed are counted by it (`rolledBy`).
    ...([...plans.values()].some(({ data }) => (data.rolledUnnamed?.length ?? 0) > 0)
      ? madeFromOf(queryClient)
      : {}),
  }
}

/**
 * The lowest id of a sprint the session knows was made this session (`OrgReads.madeFrom`): one the
 * member's saved add made, or one a read of any organization found not made yet (`madeAmong`).
 */
const madeFromOf = (queryClient: QueryClient) => {
  const found = [...(sprintsSeenBy.get(queryClient)?.values() ?? [])].map(({ list }) =>
    madeAmong(list),
  )
  const from = [addedFrom.get(queryClient), ...found].filter((each) => each !== undefined)
  return from.length === 0 ? {} : { madeFrom: Math.min(...from) }
}

/**
 * What became of a sprint of the organization as the client holds it now (`SprintNow`): a deletion
 * or close of the member's on its way removes it from the plans, which waits before any write made
 * now, unless the page knows the server refuses it (`knownSprintRefusal`); no board's facts have it open
 * (`BoardFacts.sprints`), as once someone deleted or closed it, which the newer of a board's two
 * reads may show alone, or the server saved the member's deletion or close of it
 * (`storeSprintEnded`); or they do, as when a read of the board alone shows it started since its
 * plan's read.
 */
export const sprintNow = (queryClient: QueryClient, org: string) => {
  const facts = everyBoardFacts(orgReads(queryClient, org))
  const queue = orgQueue(queryClient, org)
  const ending = new Map(
    queue.changing.flatMap((change) =>
      change._tag === "Sprint" &&
      endsSprint(change.write) &&
      knownSprintRefusal(facts, change.write, queue.sent.get(change.write)) === undefined
        ? [[change.write.sprint, change.write._tag] as const]
        : [],
    ),
  )
  return (sprint: number): SprintNow => {
    const tag = ending.get(sprint)
    if (tag !== undefined) return tag === "SprintClose" ? "closing" : "deleting"
    return [...facts.values()].some(({ sprints }) => sprints.some((each) => each.id === sprint))
      ? "listed"
      : "gone"
  }
}

/**
 * How long a card move, new issue, placement, estimate, epic choice, settings save, or sprint write
 * stays in the mutation cache once it ends: until the organization's last pending write ends
 * (`syncBoardsWithWrites`). A write on its way rests on how each write made before it ended
 * (`orgQueue`), however long it waits, as offline.
 */
const KEPT_WRITES = { gcTime: Number.POSITIVE_INFINITY } as const

const isOrgWrite = (variables: unknown): variables is OrgWrite => {
  const tag = (variables as { readonly _tag?: unknown } | undefined)?._tag
  return tag === "Move" || tag === "Place" || tag === "Create" || tag === "Points" || tag === "Epic"
}

/**
 * By query client and organization (`orgKey`), the member's writes this session whose outcome no
 * read may tell yet (`OrgQueue.unsettled`): a new array for the organization each time one is.
 */
const unsettledWrites = new WeakMap<QueryClient, Map<string, ReadonlyArray<UnsettledWrite>>>()

const NO_UNSETTLED: ReadonlyArray<UnsettledWrite> = []

/** Keeps `write` for the session, whose outcome no read may tell yet (`UnsettledWrite`). */
const keepUnsettled = (queryClient: QueryClient, write: UnsettledWrite) => {
  const byOrg = unsettledWrites.get(queryClient) ?? new Map<string, ReadonlyArray<UnsettledWrite>>()
  unsettledWrites.set(queryClient, byOrg)
  const org = orgKey(write.org)
  byOrg.set(org, [...(byOrg.get(org) ?? []), write])
}

/**
 * When Forgejo had last closed each issue as the newest read or answer of it has it now, null for
 * one that has it open, by its identity: what a request sent now may read of them
 * (`UnsettledPlacement.closedWhenSent`, `OrgQueue.closedWhenSent`), since nothing the page learns
 * comes while a request is on its way (`onItsWay`), until a read or answer since says more
 * (`OrgReads.states`).
 */
const closedAsRead = (queryClient: QueryClient, org: string): ReadonlyMap<string, string | null> =>
  new Map(
    [...resolveListings(orgReads(queryClient, org)).byIssue].map(([id, { data }]) => [
      id,
      data.state === "closed" ? data.closedAt : null,
    ]),
  )

/**
 * The state and labels of the issue `id` as the newest read or answer of it has them now, null
 * while none has it, each label named as the page knows the labels now (`namedNow`), as
 * `columnLabelAsRead` takes them: what a move sent now may read of it (`MoveAsSent.status`), as
 * `closedAsRead` tells a placement's. A label renamed into the status scope since that read names a
 * column, which the move removes.
 */
const statusAsRead = (queryClient: QueryClient, org: string, id: string) => {
  const reads = orgReads(queryClient, org)
  const data = resolveListings(reads).byIssue.get(id)?.data
  return data === undefined
    ? null
    : namedNow({ state: data.state, labels: data.labels }, labelFactsFrom(reads))
}

/**
 * The organization's label that has the name `key` as the page knows the labels now
 * (`labelsNamed`), null for Todo, Done, or a column no label has: the label a move sent now into
 * `key` adds, by its id (`MoveAsSent.label`).
 */
const columnLabelAsRead = (queryClient: QueryClient, org: string, key: string) =>
  key === "todo" || key === "done"
    ? null
    : (labelsNamed(key, labelFactsFrom(orgReads(queryClient, org)))[0] ?? null)

/**
 * What `statusAsRead` and `columnLabelAsRead` answered as each move whose answer was lost was
 * sent, and when it went.
 */
const movesWhenSent = new WeakMap<MoveWrite, MoveAsSent>()

/**
 * What `closedAsRead` answered as each close was sent, and when a lost one was sent
 * (`OrgQueue.closedWhenSent`).
 */
const closesWhenSent = new WeakMap<SprintWrite, CloseAsSent>()

/** The lists each placement's request named its issue in, kept as it went (`OrgQueue.sentFrom`). */
const sentFroms = new WeakMap<PlaceWrite, ReadonlyArray<InList>>()

/**
 * The organization's writes as the mutation cache holds them, in the order made, and its writes
 * this session whose outcome no read may tell yet.
 */
export const orgQueue = (queryClient: QueryClient, org: string): OrgQueue => {
  const pending: Array<OrgWrite> = []
  const changing: Array<BoardChange> = []
  const failed = new Map<OrgWrite, Error>()
  const unplaced: Array<OrgWrite> = []
  const created = new Map<string, BoardCard>()
  const answers = new Map<OrgWrite, SavedAnswer>()
  const endings = new Map<SprintEnd, Error | SprintEnded>()
  const changedNothing = new Set<ListsChange>()
  const changedAsSent = new Set<ListsChange>()
  const sent = new Map<OrgWrite | ListsChange, number>()
  const sentFrom = new Map<PlaceWrite, ReadonlyArray<InList>>()
  const settings = hashKey(settingsMutationKey(org))
  const sprints = hashKey(sprintMutationKey(org))
  for (const { options, state } of queryClient
    .getMutationCache()
    .findAll({ mutationKey: boardWriteKey(org) })) {
    const { variables: write, status, error } = state
    const key = options.mutationKey
    const unsaved = status === "error" && error !== null && !mayHaveSaved(error)
    const sentAt = status === "pending" ? sentWrites.get(write as object) : undefined
    if (sentAt !== undefined) sent.set(write as OrgWrite | ListsChange, sentAt)
    if (key !== undefined && hashKey(key) === settings) {
      const request = write as UpdateBoardRequest
      if (status === "pending") changing.push({ _tag: "Settings", request, after: pending.length })
      else if (unsaved) changedNothing.add(request)
      else if (status === "success") changedAsSent.add(request)
    }
    // A mutation the cache has just added is idle, and has no write yet.
    if (key !== undefined && hashKey(key) === sprints && status !== "idle") {
      const sprint = write as SprintWrite
      if (status === "pending")
        changing.push({ _tag: "Sprint", write: sprint, after: pending.length })
      else if (endsSprint(sprint) && status === "success") {
        endings.set(sprint, state.data as SprintEnded)
      } else if (endsSprint(sprint) && error !== null) endings.set(sprint, error)
      if (unsaved) changedNothing.add(sprint)
      else if (status === "success") changedAsSent.add(sprint)
    }
    if (!isOrgWrite(write)) continue
    const from = write._tag === "Place" ? sentFroms.get(write) : undefined
    if (from !== undefined) sentFrom.set(write as PlaceWrite, from)
    if (status === "pending") pending.push(write)
    if (status === "error" && error !== null) failed.set(write, error)
    if (status !== "success") continue
    const answer = state.data as SavedAnswer & { readonly orderSaved?: boolean }
    answers.set(write, answer)
    if (answer.orderSaved === false) unplaced.push(write)
    if (write._tag === "Create" && "card" in answer) created.set(write.key, answer.card)
  }
  const unsettled = unsettledWrites.get(queryClient)?.get(orgKey(org)) ?? NO_UNSETTLED
  return {
    pending,
    changing,
    failed,
    unplaced,
    created,
    answers,
    endings,
    changedNothing,
    changedAsSent,
    unsettled,
    closedWhenSent: new Map(
      unsettled.flatMap((write) => {
        const closed = write._tag === "SprintClose" ? closesWhenSent.get(write) : undefined
        return closed === undefined ? [] : [[write, closed] as const]
      }),
    ),
    movesAsSent: new Map(
      unsettled.flatMap((write) => {
        const sent = write._tag === "Move" ? movesWhenSent.get(write) : undefined
        return sent === undefined ? [] : [[write, sent] as const]
      }),
    ),
    sent,
    sentFrom,
  }
}

/** The organization's writes on their way, in the order the member made them. */
export const pendingWrites = (queryClient: QueryClient, org: string): ReadonlyArray<OrgWrite> =>
  orgQueue(queryClient, org).pending

/**
 * Takes a board as gone, deleted or answered 404 `board_not_found` to a write or a read again:
 * every sprint of it ended, and sent the issues it held to the backlog (`learnBoardGone`), and its
 * cached reads go, so no page offers a write on it from a read that predates the deletion. A read
 * that a page shows is read again, and its 404 shows the missing board there and leaves it out of
 * every view (`orgReads`); one a drag holds still, as the drag ends (`holdForDrag`).
 */
export const dropBoardReads = (queryClient: QueryClient, org: string, board: string) => {
  learnBoardGone(queryClient, org, board)
  for (const queryKey of [
    boardQueryKey(org, board),
    planQueryKey(org, board),
    savedBoardQueryKey(org, board),
    historyQueryKey(org, board),
  ]) {
    queryClient.removeQueries({ queryKey, exact: true, type: "inactive" })
    void queryClient.invalidateQueries({
      queryKey,
      exact: true,
      predicate: (query) => !heldByDrag(queryClient, query.queryHash),
    })
  }
}

/**
 * Whether the server answered that the board is gone. Only its 404 says so: a gateway may answer
 * another status with any code, as after a write it saved.
 */
const boardGone = (error: unknown) =>
  error instanceof RequestFailed && error.status === 404 && error.code === "board_not_found"

/** When each write that names a board was sent, on the clock that dates reads (`sendTo`). */
const sentWrites = new WeakMap<object, number>()

/**
 * Sends a write, and lets go of the cached reads of the board it names when the server answers
 * that the board is gone (`boardGone`). A write the server saved shows the board was there after
 * it was sent (`learnBoardShown`). It keeps when it sent the write (`OrgQueue.sent`). A write on a
 * board the page knows is gone it does not send, and takes 404 `board_not_found` as the server's
 * answer to it (`refusedAsGone`): its outcome is known, so no lost answer keeps it as one that may
 * have been saved.
 */
const sendTo = async <A>(
  queryClient: QueryClient,
  write: { readonly org: string; readonly board: string },
  send: () => Promise<A>,
) => {
  const sentAt = readClock()
  try {
    const goneAt = knownSprints(queryClient, write.org).get(write.board)?.gone ?? null
    if (refusedAsGone(goneAt, sentAt)) throw boardGoneAnswer()
    sentWrites.set(write, sentAt)
    const answer = await onItsWay(queryClient, write.org, send)
    learnBoardShown(queryClient, write.org, write.board, sentAt)
    return answer
  } catch (error) {
    if (boardGone(error)) dropBoardReads(queryClient, write.org, write.board)
    throw error
  }
}

/** The organization's cached boards and plans as they show now, with every write on its way. */
export const orgViews = (queryClient: QueryClient, org: string): OrgViews =>
  project(orgReads(queryClient, org), orgQueue(queryClient, org))

/**
 * The member's writes of `org` that ended and that a view a drag held may not show, in the order
 * made: card writes that may have been saved (`mayHaveSaved`), and deletions and closes of sprints
 * that may have been saved or were, whose answer may leave an issue out (`endedAs`), each after the
 * card writes made before it.
 */
const unconfirmedWrites = (queryClient: QueryClient, org: string) => {
  const writes: Array<OrgWrite> = []
  const changing: Array<BoardChange> = []
  const sprints = hashKey(sprintMutationKey(org))
  for (const { options, state } of queryClient
    .getMutationCache()
    .findAll({ mutationKey: boardWriteKey(org) })) {
    const { variables: write, status, error } = state
    const unsure = status === "error" && error !== null && mayHaveSaved(error)
    if (unsure && isOrgWrite(write)) writes.push(write)
    const key = options.mutationKey
    if (
      (unsure || status === "success") &&
      key !== undefined &&
      hashKey(key) === sprints &&
      endsSprint(write as SprintWrite)
    ) {
      changing.push({ _tag: "Sprint", write: write as SprintWrite, after: writes.length })
    }
  }
  return { writes, changing }
}

/**
 * Each issue as the newest read that lists it has it, with its newest plan, by the key it shows
 * under (`Ahead.read`) and by its identity (`Ahead.byIssue`), which a drop made now on `reads`
 * keeps of its neighbours (`besideAs`), and where the ends of sprints that moved those plans on
 * send an issue on (`Ahead.pastEnds`), which a placement made now keeps (`PlaceWrite.pastEnds`).
 */
export const sightsAhead = (reads: OrgReads): Pick<Ahead, "read" | "byIssue" | "pastEnds"> => {
  const { shown, byIssue, pastEnds } = resolveListings(reads)
  return { read: shown, byIssue, pastEnds }
}

/**
 * The organization's writes on their way as the member makes a write now, and those that ended and
 * may have been saved while a view a drag held may not show them, which of them put each issue
 * where the pages show it, which a drop made now rests on, and each issue as the newest read that
 * lists it has it, which a drop made now keeps of its neighbours.
 */
export const writesAhead = (queryClient: QueryClient, org: string): Ahead => {
  const queue = orgQueue(queryClient, org)
  const reads = orgReads(queryClient, org)
  const views = project(reads, queue)
  // While a drag holds a view a read passed by, the view may still show an issue where it was
  // before a write that ended and may have been saved, whose read it owes (`letGoOfEnded`): a write
  // made now rests on how that one ended, as on a write on its way. Every write that ended was made
  // before every write on its way, which runs after it.
  const ended = readsOwed(queryClient, org)
    ? unconfirmedWrites(queryClient, org)
    : { writes: [], changing: [] }
  return {
    writes: [...ended.writes, ...queue.pending],
    unconfirmed: ended.writes.length,
    placedBy: views.placedBy,
    // The projection runs only the writes on their way. Of those that ended, an estimate or epic
    // choice moves no issue when it clears its field or the server answered its issue with a plan.
    movesNone: new Set([
      ...views.movesNone,
      ...ended.writes.filter(
        (write) => isFieldWrite(write) && fieldMovesNone(write, reads.known.has(identityOf(write))),
      ),
    ]),
    listedIn: views.listedIn,
    lost: stillUnsettled(reads, queue).unsettled,
    ...sightsAhead(reads),
    settings: new Map(
      [...views.boards, ...views.plans].map(([id, view]) => [id, view.board] as const),
    ),
    changing: [
      ...ended.changing,
      ...queue.changing.map((change) => ({ ...change, after: change.after + ended.writes.length })),
    ],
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
 * have been saved. The reads go past the query cache, which a drag's hold or a write's start would
 * stop, and past the gate (`sendAfterRequests`): they run in a write's turn in the organization's
 * queue, so no other write's request goes meanwhile. A read that fails leaves its board or plan as
 * it was.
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
        isFieldWrite(write)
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
  /**
   * Whether the cache still holds `query`, which `dropBoardReads` lets go of once its board is
   * gone.
   */
  const held = (query: Query) => cache.get(query.queryHash) === query
  // A view a drag holds still is read as the drag ends (`holdForDrag`), or the last write ends.
  const readAgain = async ({ query, read }: (typeof reading)[number]) => {
    if (!held(query) || heldByDrag(queryClient, query.queryHash)) return
    const board = String(query.queryKey.at(-1))
    try {
      const answer = await read(board)
      if (held(query) && !heldByDrag(queryClient, query.queryHash)) {
        queryClient.setQueryData(query.queryKey, answer)
      }
    } catch (error) {
      if (boardGone(error)) dropBoardReads(queryClient, org, board)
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
    return await onItsWay(queryClient, org, send)
  } catch (error) {
    if (failedRequestAs(error) === "unknown") {
      await readBoardsAgain(queryClient, org, reads, changed)
    }
    throw error
  }
}

/**
 * Whether `card`, an issue a cached read of `org` lists, is in the sprint `ended` deletes or
 * closes, which may move it: as the read has it, or as the newest plan the server answered of it
 * has it (`keepNewestPlans`), so a read that lists the issue in any list is read again.
 */
const inEnded = (queryClient: QueryClient, org: string, ended: SprintEnd) => (card: BoardCard) =>
  card.plan?.sprint === ended.sprint ||
  knownPlans(queryClient, org).get(identityOf(card))?.sprint === ended.sprint

/**
 * What every card move of the organization shares, wherever it is made: it waits for the writes
 * made before it, the Plan page's placements among them, then sends what the member made, never
 * read from a cache (`sentMove`). It is not sent when an earlier move of the same card was not
 * saved (`MoveSkipped`), or when it was dropped beside an issue whose move or placement made
 * before it was not saved (`NeighbourNotSaved`). `send` makes the request; its answer comes back
 * with the request, and says where the card was, which the move's Undo puts it back to. A move
 * that Forgejo applied only in part changed the issue in ways the client cannot tell, and one that
 * failed any other way but a refusal below 500 may have been saved (`failedRequestAs`), so every
 * cached board and plan of the organization that a page shows or a write on its way was made on is
 * read again with `reads` before the write queued behind it starts, and kept for the session
 * (`keepUnsettled`), since its request may still reach the server after those reads.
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
    const status = statusAsRead(queryClient, org, identityOf(write))
    const label = columnLabelAsRead(queryClient, org, write.cardMove.toColumn)
    try {
      const answer = await sendTo(queryClient, write, () => send(request))
      return keepAnswerTime(answer, { ...answer, request })
    } catch (error) {
      // Forgejo changed the issue under the name the move sent, or may have, which a read since may
      // list under its repository's new name, or another repository's issue may hold. Its request
      // may still reach the server after those reads.
      if (failedRequestAs(error) === "unknown") {
        // A request whose answer was lost went (`sendTo`).
        const went = sentWrites.get(write)
        if (went !== undefined) movesWhenSent.set(write, { status, label, sentAt: went })
        keepUnsettled(queryClient, write)
        await readBoardsAgain(
          queryClient,
          org,
          reads,
          (card) => card.key === write.cardMove.key || sameIssue(card, write),
        )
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
 * the member's placements of the issue and deletions and closes of sprints on their way then left
 * it by how each ended, and as those whose answer was lost may still move it (`placedFrom`,
 * `PlaceWrite.lost`), so the server refuses it only once someone else moved the issue since
 * or a neighbour is in another list. It is not sent when it was dropped beside an issue whose move
 * or placement made before it was not saved (`NeighbourNotSaved`). The lists its request names are
 * kept as it goes (`OrgQueue.sentFrom`), which its notice and Retry name should it fail. One that
 * may have been saved is read again with `reads` before the write queued behind it starts
 * (`readAgainUnlessNotSaved`), and kept for the session with the lists it named (`keepUnsettled`),
 * since its request may still reach the server after those reads. As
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
      async () => {
        const request = sentPlacement(write, orgQueue(queryClient, org))
        sentFroms.set(write, request.from)
        const closedWhenSent = closedAsRead(queryClient, org).get(identityOf(write.shown)) ?? null
        try {
          return await sendTo(queryClient, write, () => send(request))
        } catch (error) {
          // A request whose answer was lost went (`sendTo`).
          const sentAt = sentWrites.get(write)
          if (failedRequestAs(error) === "unknown" && sentAt !== undefined) {
            keepUnsettled(queryClient, {
              ...write,
              sent: request.from,
              made: write,
              sentAt,
              closedWhenSent,
            })
          }
          const { toSprint } = write.placement
          if (
            toSprint !== null &&
            write.sprints.some((sprint) => sprint.id === toSprint) &&
            sprintRefused(error, ["sprint_closed", "sprint_not_found"], 409)
          ) {
            const closed = sprintRefused(error, ["sprint_closed"], 409)
            learnEnded(queryClient, org, write.board, toSprint, closed ? "closed" : "gone")
          }
          throw error
        }
      },
    )
  },
})

/**
 * What every estimate of the organization shares: it waits for the writes made before it, the
 * board's moves and the Plan page's placements among them, then sends what the member set, never
 * read from a cache (`sentEstimate`). It names no neighbour, so nothing refuses it before it goes.
 * Its answer is stored (`storePlan`, in the page's `onSuccess`) before the write queued behind it
 * starts. One that may have been saved is read again with `reads` before the write queued behind
 * it starts (`readAgainUnlessNotSaved`). As it goes, `notices` learn the revision of the newest
 * plan of its issue the server answered, which a read after a lost answer must pass to show it
 * saved.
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
 * What every epic choice of the organization shares, as an estimate's (`pointsWrites`): it waits
 * for the writes made before it, then sends the epic the member chose, never read from a cache
 * (`sentEpic`). Its answer is stored (`storePlan`, in the page's `onSuccess`) before the write
 * queued behind it starts, and one that may have been saved is read again with `reads` first
 * (`readAgainUnlessNotSaved`). As it goes, `notices` learn the revision of the newest plan of its
 * issue the server answered, which a read after a lost answer must pass to show it saved.
 */
export const epicWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: SetEpicRequest) => Promise<PlanResult>,
  reads: BoardReads,
  notices: { readonly sent: (write: EpicWrite, revision: number) => void },
) => ({
  mutationKey: [...boardWriteKey(org), "plan-epic"],
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: (write: EpicWrite) => {
    notices.sent(write, knownPlans(queryClient, org).get(identityOf(write))?.revision ?? 0)
    return readAgainUnlessNotSaved(
      queryClient,
      org,
      reads,
      (card) => sameIssue(card, write),
      () => send(sentEpic(write)),
    )
  },
})

/** How an epic record write reaches the server, by what it does. */
export type EpicRecordSends = {
  readonly create: (request: CreateEpicRequest) => Promise<EpicResult["epic"]>
  readonly update: (request: UpdateEpicRequest) => Promise<EpicResult["epic"]>
  readonly delete: (request: DeleteEpicRequest) => Promise<unknown>
}

const sendEpicRecord = async (write: EpicRecordWrite, sends: EpicRecordSends) => {
  switch (write._tag) {
    case "EpicCreate":
      return sends.create({ org: write.org, title: write.title })
    case "EpicUpdate":
      return sends.update({
        org: write.org,
        epic: write.epic,
        version: write.version,
        title: write.title,
        state: write.state,
      })
    case "EpicDelete":
      await sends.delete({ org: write.org, epic: write.epic, version: write.version })
      return null
  }
}

/**
 * What every write of the organization's epics shares, the Epics page's and the tests' client's:
 * it goes in the organization's one queue, under `boardWriteKey(org)`, so once the last write ends
 * the Epics page, the plans, and the boards read themselves again (`syncBoardsWithWrites`); it
 * sends what the member made, never read from a cache, and is never sent again. A rename or
 * deletion changes the chip of each issue in the epic, which a cached read of a page no one shows
 * would show as it was, so once it was saved, or may have been (`readAgainUnlessNotSaved`), each
 * cached board and plan that lists an issue in the epic, as the read or the newest plan has it,
 * reads again before the next write starts (`readBoardsAgain`).
 */
export const epicRecordWrites = (
  queryClient: QueryClient,
  org: string,
  sends: EpicRecordSends,
  reads: BoardReads,
) => ({
  mutationKey: epicRecordMutationKey(org),
  scope: placeScope(org),
  mutationFn: async (write: EpicRecordWrite) => {
    if (!changesChips(write)) return onItsWay(queryClient, org, () => sendEpicRecord(write, sends))
    const changed = (card: BoardCard) =>
      card.plan?.epic?.id === write.epic ||
      knownPlans(queryClient, org).get(identityOf(card))?.epic?.id === write.epic
    const answer = await readAgainUnlessNotSaved(queryClient, org, reads, changed, () =>
      sendEpicRecord(write, sends),
    )
    await readBoardsAgain(queryClient, org, reads, changed)
    return answer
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
  ...KEPT_WRITES,
  mutationFn: (request: UpdateBoardRequest) => sendTo(queryClient, request, () => send(request)),
})

/** How a sprint write reaches the server, by what it does. */
export type SprintSends = {
  readonly create: (request: CreateSprintRequest) => Promise<Sprint>
  readonly update: (request: UpdateSprintRequest) => Promise<Sprint>
  readonly start: (request: SprintVersionRequest) => Promise<Sprint>
  readonly delete: (request: SprintVersionRequest) => Promise<SprintDeleted>
  readonly close: (request: CloseSprintRequest) => Promise<CloseSprintResult>
}

/**
 * What a sprint write sends: what the member made, never read from a cache. It answers the sprint
 * as stored, or for a deletion or close the issues it moved.
 */
const sendSprint = (write: SprintWrite, sends: SprintSends): Promise<Sprint | SprintEnded> => {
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
    case "SprintClose":
      return sends.close({ org, sprint, version: write.version, rollover: write.rollover })
  }
}

/**
 * Whether a cached board or plan of `org` has an issue in the sprint `ended` deleted or closed that
 * its answer does not name: the answer names only the issues the member can read that the server
 * checked, so the write may have moved it, and only a read tells.
 */
const leftOut = (queryClient: QueryClient, org: string, ended: SprintEnd, answer: SprintEnded) => {
  const { boards, plans } = orgReads(queryClient, org)
  const cards = [
    ...[...boards.values()].flatMap(({ data }) => data.cards),
    ...[...plans.values()].flatMap(({ data }) => data.items),
  ]
  const inSprint = inEnded(queryClient, org, ended)
  const moved = movedBy(answer)
  return cards.some((card) => inSprint(card) && !moved.some((each) => sameIssue(each, card)))
}

/**
 * What every sprint write shares: it goes in the organization's one queue with its moves, new
 * issues, placements, and estimates, so a placement the member makes after it reaches the server
 * once the sprint is saved, or failed. While it waits, the plan of its board shows it (`project`).
 * Its answer, the sprint as stored or the issues a delete or close moved, is stored (`storeSprint`,
 * `storeSprintEnded`, in the page's `onSuccess`) before the next write starts. A refusal is shown
 * and never sent again, and a board that is gone has its cached reads dropped (`dropBoardReads`).
 * A sprint write the page knows by its turn the server refuses, by any source
 * (`knownSprintRefusal`), is not sent, since the server would refuse it.
 * One that may have been saved is read again with `reads` before the next write starts
 * (`readAgainUnlessNotSaved`), and so is a saved deletion or close whose answer leaves out an issue a cache
 * has in its sprint (`leftOut`), so a placement the member makes once it ended names where the
 * issue is; one made while it waits names both lists (`endedAs`). Each is kept for the session
 * (`keepUnsettled`): one of an existing sprint that may have been saved, which may still apply
 * after any read, and such a deletion or close, which may have moved that issue where no read
 * since shows it.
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
    const refused = knownSprintRefusal(
      everyBoardFacts(orgReads(queryClient, org)),
      write,
      undefined,
    )
    if (refused !== undefined) {
      // As `sendTo` does on a board the page knows is gone.
      if (boardGone(refused)) dropBoardReads(queryClient, org, write.board)
      throw refused
    }
    // A deletion or close may have moved its sprint's issues; no other sprint write moves an issue.
    const changed = endsSprint(write) ? inEnded(queryClient, org, write) : () => false
    const closes = write._tag === "SprintClose"
    if (closes) closing(queryClient, org, Number.POSITIVE_INFINITY)
    const known = knownNow(queryClient, org)
    const closed = write._tag === "SprintClose" ? closedAsRead(queryClient, org) : undefined
    if (closed !== undefined) closesWhenSent.set(write, { closed })
    const sentAt = readClock()
    const answer = await readAgainUnlessNotSaved(queryClient, org, reads, changed, async () => {
      try {
        const saved = await sendTo(queryClient, write, () => sendSprint(write, sends))
        if ("state" in saved) learnSaid(queryClient, org, sprintsSaidIn.answered(saved, sentAt))
        return saved
      } catch (error) {
        if (write._tag !== "SprintCreate" && failedRequestAs(error) === "unknown") {
          // A request whose answer was lost went (`sendTo`).
          const went = sentWrites.get(write)
          if (closed !== undefined && went !== undefined) {
            closesWhenSent.set(write, { closed, sentAt: went })
          }
          keepUnsettled(queryClient, write)
        }
        if (write._tag !== "SprintCreate" && sprintRefused(error, ["sprint_not_found"], 404)) {
          learnEnded(queryClient, org, write.board, write.sprint, "gone")
        }
        // The server refuses a change, a deletion, or a close into the backlog as changed only
        // while it has the sprint at another version than the write's, or not open or active,
        // which also moved it on from the record the write was made from. A start or a close with a
        // rollover it may refuse so at that very version, for another active sprint or the
        // rollover, so neither tells the version passed.
        if (
          (write._tag === "SprintUpdate" ||
            write._tag === "SprintDelete" ||
            (write._tag === "SprintClose" && write.rollover === null)) &&
          sprintRefused(error, ["plan_changed"], 409)
        ) {
          learnSprints(queryClient, org, write.board, {
            open: [],
            started: [],
            ended: [],
            passed: [{ id: write.sprint, version: write.version }],
          })
        }
        throw error
      }
    }).finally(() => {
      if (closes) closing(queryClient, org, readClock())
    })
    if (!endsSprint(write)) {
      keepSprintsSeen(queryClient, org, sprintWritten(answer as Sprint, sentAt, readClock()))
    }
    if (write._tag === "SprintCreate") keepMadeFrom(queryClient, (answer as Sprint).id)
    if (endsSprint(write)) knownWhenSent.set(answer, known)
    if (endsSprint(write) && leftOut(queryClient, org, write, answer as SprintEnded)) {
      keepUnsettled(queryClient, write)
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
  mutationFn: async (write: CreateWrite) => {
    const sentAt = readClock()
    const answer = await sendTo(queryClient, write, () => send(sentCreate(write)))
    learnSaid(queryClient, org, sprintsSaidIn.created(write.board, answer, sentAt))
    return answer
  },
})

/** A card edit (`setAssignee`, `setLabel`, `setMilestone`): what sends it. */
export type CardEdit = { readonly run: () => Promise<CardUpdateResult> }

/**
 * What every card edit of the organization shares: it goes in the organization's one queue, after
 * the writes the member made before it, so Forgejo applies it after them, and its request goes
 * through `onItsWay`, so its answer, which the page stores on every board and plan
 * (`storeBoardCard`), never comes while another write's request is on its way.
 */
export const cardEdits = <E extends CardEdit>(queryClient: QueryClient, org: string) => ({
  mutationKey: [...boardWriteKey(org), "update"],
  scope: placeScope(org),
  mutationFn: ({ run }: E) => onItsWay(queryClient, org, run),
})
