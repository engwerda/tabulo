// The client's write path against the worker: the board's and Plan page's caches in a QueryClient,
// writes queued in their shared scope with the mutation options the pages use, the projection the
// pages show, and requests that reach the worker over HTTP, where placementRank ranks on D1.

import {
  hashKey,
  MutationObserver,
  QueryClient,
  type QueryKey,
  QueryObserver,
  timeoutManager,
} from "@tanstack/react-query"
import { Schema } from "effect"
import {
  askedIn,
  heardRead,
  heardWrite,
  mayHaveSaved,
  RequestFailed,
  sentRead,
} from "../src/client/api.ts"
import {
  type BoardDraft,
  columnSave,
  draftOf,
  toUpdateRequest,
} from "../src/client/board/board-settings.ts"
import {
  boardDeletes,
  createWrites,
  dropBoardReads,
  enterOpenEpics,
  epicRecordWrites,
  epicWrites,
  keepBoardReads,
  keepKnownSprints,
  keepLastSeen,
  keepNameOwners,
  keepNewestPlans,
  moveWrites,
  orgQueue,
  orgReads,
  orgViews,
  pendingWrites,
  placeWrites,
  pointsWrites,
  requestsSettled,
  type SprintSends,
  settingsWrites,
  settleOverlappingReads,
  sprintNow,
  sprintWrites,
  storeBoardCard,
  storeEpic,
  storePlan,
  storeSavedBoard,
  storeSprint,
  storeSprintEnded,
  syncBoardsWithWrites,
  undoWhenSaved,
  writesAhead,
  writingBoards,
} from "../src/client/board/board-sync.ts"
import {
  type BoardFilters,
  boardQueryKey,
  boardWriteKey,
  type CardDrop,
  type CardMove,
  cardLanding,
  isAnswered,
  type ShownCard,
  shownSprint,
} from "../src/client/board/board-view.ts"
import { commentDraftKey, drafts, onDraftSent } from "../src/client/board/drafts.ts"
import { placementOutcome, retryWithheld } from "../src/client/board/placement-outcome.ts"
import { identityOf, ownerIds } from "../src/client/board/projection.ts"
import {
  boardMove,
  type ChosenEpic,
  type CreateWrite,
  type EpicWrite,
  endsSprint,
  type IssueMove,
  itemEpic,
  itemEstimate,
  type MoveOrigin,
  type MoveWrite,
  madeCreate,
  madeEpic,
  madeEstimate,
  madeMove,
  madePlacement,
  madeSprint,
  type OrgWrite,
  type PlaceWrite,
  type PointsWrite,
  pickedAs,
  pickerEnd,
  placedAgain,
  planPlacement,
  retryMove,
  type SprintCreate,
  type SprintEnd,
  type SprintEnded,
  type SprintFields,
  type SprintWrite,
  seenFrom,
  sprintWait,
  writtenKey,
} from "../src/client/board/writes.ts"
import type { EpicRecordWrite } from "../src/client/epics/epic-writes.ts"
import { epicsQueryKey } from "../src/client/epics/epics-view.ts"
import { commentOnItsWay, commentToSend, commentWrite } from "../src/client/issue/comment-write.ts"
import {
  issueOptionsQuery,
  issueRead,
  optionsRead,
  type PanelShown,
  panelMountKey,
  panelQuery,
  panelReads,
  panelRetry,
  panelShown,
  readAfterRefusals,
  refusalsOf,
} from "../src/client/issue/panel-issue.ts"
import { epicNotices } from "../src/client/plan/epic-notices.ts"
import { estimateNotices, estimateSavedNotice } from "../src/client/plan/estimate-notices.ts"
import {
  type PlacementNotice,
  placedIssue,
  placementFailedNotice,
  placementNotices,
  readPlansInto,
} from "../src/client/plan/place-notices.ts"
import {
  historyQueryKey,
  openEpicsRead,
  type PickedIssue,
  type Placement,
  planPageReads,
  planQueryKey,
  type SprintEndOutcome,
  settledAsRead,
} from "../src/client/plan/plan-view.ts"
import { lostSprintEnds } from "../src/client/plan/sprint-ends.ts"
import {
  type AddCommentRequest,
  AddCommentResult,
  Board,
  BoardSprintList,
  CardDetail,
  CardPullRequests,
  CardUpdateResult,
  CloseSprintResult,
  CreateCardResult,
  Dashboard,
  type DeleteBoardRequest,
  EpicResult,
  Epics,
  Insights,
  IssueOptions,
  MoveCardResult,
  OpenEpics,
  OrgRepos,
  Plan,
  PlanResult,
  type SavedBoard,
  SavedBoardResult,
  SearchResults,
  type SetLabelRequest,
  type Sprint,
  SprintDeleted,
  SprintResult,
  type UpdateBoardRequest,
} from "../src/shared/api.ts"
import { type Call, postJson } from "./harness.ts"

const MADE_AT = "2026-11-09T12:00:00Z"

/** An issue a panel shows, by its repository's name and Forgejo id, and its number (`IssueRef`). */
export type PanelRef = {
  readonly owner: string
  readonly repo: string
  readonly repoId: number
  readonly number: number
}

/** The query a panel's read of `issue` sends, as the page's does (`fetchCardDetail`). */
const issueParams = (issue: PanelRef) =>
  new URLSearchParams({
    org: issue.owner,
    repo: issue.repo,
    repoId: String(issue.repoId),
    number: String(issue.number),
  })

/** How long TanStack Query keeps a query or mutation that nothing observes in a browser. */
const BROWSER_GC_TIME = 5 * 60 * 1000

// TanStack Query's timers, which collect a query or mutation that nothing observes once its gcTime
// has passed, run only when a test lets the time pass (`passTime`), never in real time.
let tanstackNow = 0
let nextTimer = 1
const tanstackTimers = new Map<number, { readonly due: number; readonly run: () => void }>()
timeoutManager.setTimeoutProvider({
  setTimeout: (callback, delay) => {
    const id = nextTimer++
    tanstackTimers.set(id, { due: tanstackNow + delay, run: () => callback() })
    return id
  },
  clearTimeout: (id) => {
    tanstackTimers.delete(Number(id))
  },
  setInterval: (callback, delay) => {
    const id = nextTimer++
    const schedule = (from: number) =>
      tanstackTimers.set(id, {
        due: from + delay,
        run: () => {
          schedule(tanstackNow)
          callback()
        },
      })
    schedule(tanstackNow)
    return id
  },
  clearInterval: (id) => {
    tanstackTimers.delete(Number(id))
  },
})

/** Lets `ms` pass for TanStack Query's timers, which run those due by then, in order. */
const passTime = (ms: number) => {
  tanstackNow += ms
  for (;;) {
    const due = [...tanstackTimers]
      .filter(([, timer]) => timer.due <= tanstackNow)
      .sort(([a, x], [b, y]) => x.due - y.due || a - b)[0]
    if (due === undefined) return
    tanstackTimers.delete(due[0])
    due[1].run()
  }
}

/**
 * What a panel shows of a read, as a test compares it: the refusal the session keeps, with its
 * words, the failure, a read on its way, or the answer under `answer`, with the failure of the
 * read since, if one failed.
 */
const shownAs = <A>(answer: string, now: PanelShown<A>) => {
  switch (now.shows) {
    case "refused":
      return { refused: now.message }
    case "failed":
      return { failed: now.message }
    case "loading":
      return { loading: true }
    case "answer":
      return now.refreshFailed === null
        ? { [answer]: now.answer }
        : { [answer]: now.answer, refreshFailed: now.refreshFailed.message }
  }
}

/** The reads the Retry of the notice a panel shows of a read reads, if it shows one. */
const retryOffered = (now: PanelShown<unknown>) =>
  now.shows === "refused" || now.shows === "failed"
    ? now.retry
    : now.shows === "answer"
      ? now.refreshFailed?.retry
      : undefined

export type Settled =
  | { readonly status: "fulfilled"; readonly value: unknown }
  | { readonly status: "rejected"; readonly reason: unknown }

/** A promise and what settles it, for a test that holds a request until it lets it go. */
export const deferred = () => {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((ok) => {
    resolve = ok
  })
  return { promise, resolve }
}

/** A board, the plan of a board, or the board's sprint history, as a page reads it. */
export type ViewId = { readonly kind: "board" | "plan" | "history"; readonly board: string }

/** A write that waits for its turn in the organization's queue. */
export type QueuedWrite =
  | OrgWrite
  | UpdateBoardRequest
  | DeleteBoardRequest
  | SprintWrite
  | EpicRecordWrite

/** What a test does around a write's turn. */
export type TurnHooks = {
  /**
   * Runs as a write's turn comes, before it builds its request. What it returns runs as the
   * request goes, or as the write ends without one.
   */
  readonly turn?: () => () => void
  /** Runs as a write's request goes, after what `turn` returned. */
  readonly sending?: () => void
  /**
   * Runs once the request a write sent was answered, with the answer's status, and holds the
   * answer until what it returned settles, as a slow network does: the write is still on its way
   * meanwhile.
   */
  readonly answered?: (status: number) => void | Promise<void>
}

/**
 * A member of `org` signed in with `cookie`. `readBoard` and `readPlan` store what the worker
 * answers in the caches at once, each read later than the one before. `open` reads a board or plan
 * as its page does, through the query cache, and so does every read that the board writes' sync
 * starts: each takes the worker's answer when it starts and holds it until `land` lets it land.
 * Writes wait, as they do offline, until `step` lets the next one go, which then sends what the
 * member made, until `fail` lets it go to a request that Tabulo answers 502, `failAtGateway` to
 * one a gateway answers 502, `lose` to one whose answer a gateway replaces with its 502, or
 * `timeOut` to one a gateway answers 502 while the worker goes on with it, or
 * until `online` lets every one go at once, as TanStack Query does when the browser is back. No
 * page observes a write once it is made, as when the member made another or left the page, so
 * TanStack Query collects a write that ended once `passTime` passes its gcTime, and so a board or
 * plan that no page shows, as it does in a browser, unless Tabulo keeps it.
 */
export const orgClient = (call: Call, cookie: string, org = "acme", hooks: TurnHooks = {}) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      // TanStack Query takes the worker for a server, which keeps every query and mutation.
      queries: { retry: false, gcTime: BROWSER_GC_TIME },
      mutations: { gcTime: BROWSER_GC_TIME },
    },
  })
  keepBoardReads(queryClient)
  keepNewestPlans(queryClient)
  keepLastSeen(queryClient)
  keepNameOwners(queryClient)
  keepKnownSprints(queryClient)
  readAfterRefusals(queryClient)
  syncBoardsWithWrites(queryClient)
  settleOverlappingReads(queryClient)
  let clock = 1
  /** The hold of the next read's answer, which `holdNextRead` set (`get`). */
  let nextHeld: { readonly answered: () => void; readonly landed: Promise<void> } | null = null
  /**
   * Holds the answer of the next read the page makes, of any view or page, until `land` lets the
   * page have it, as a slow network brings it late: `answered` settles once the worker answered.
   */
  const holdNextRead = () => {
    const answered = deferred()
    const landed = deferred()
    nextHeld = { answered: answered.resolve, landed: landed.promise }
    return { answered: answered.promise, land: landed.resolve }
  }
  /** Whether the browser is offline: each read the page sends then fails, as its fetch does. */
  let offline = false
  const get = async <A>(path: string, schema: Schema.Decoder<A>) => {
    if (offline) throw new TypeError("Failed to fetch")
    const held = nextHeld
    nextHeld = null
    const response = await call(path, { headers: { cookie } })
    if (held !== null) {
      held.answered()
      await held.landed
    }
    const json = (await response.json()) as { error?: string; code?: string }
    if (response.status !== 200) {
      throw new RequestFailed(
        json.error ?? `${path} answered ${response.status}`,
        response.status,
        json.code,
      )
    }
    return Schema.decodeUnknownSync(schema)(json)
  }
  const query = (board: string) => new URLSearchParams({ org, board })
  // Each read is dated by when it was sent, as the page's are (`sentRead`), and one that names
  // repositories is heard as it comes, as the page hears it (`heardRead`).
  const fetchBoard = (_: string, board: string) =>
    heardRead(queryClient, Board, () => get(`/api/board?${query(board)}`, Board))
  const fetchPlan = (_: string, board: string) =>
    heardRead(queryClient, Plan, () => get(`/api/plan?${query(board)}`, Plan))
  const fetchHistory = (_: string, board: string) =>
    sentRead(() => get(`/api/sprints?${query(board)}`, BoardSprintList))
  // A page's read of a board, plan, history, or epics goes only while no request of the
  // organization's board writes is on its way, as the page's cache sends it (`requestsSettled`).
  const readBoard = async (board: string) => {
    await requestsSettled(queryClient, org)
    const read = await fetchBoard(org, board)
    queryClient.setQueryData(boardQueryKey(org, board), read, { updatedAt: clock++ })
    return read
  }
  const readPlan = async (board: string) => {
    await requestsSettled(queryClient, org)
    const read = await fetchPlan(org, board)
    queryClient.setQueryData(planQueryKey(org, board), read, { updatedAt: clock++ })
    return read
  }
  /** The Epics page's read, as the page holds it, dated by when it was sent (`fetchEpics`). */
  const readEpics = async () => {
    await requestsSettled(queryClient, org)
    const read = await heardRead(queryClient, Epics, () =>
      get(`/api/epics?${new URLSearchParams({ org })}`, Epics),
    )
    queryClient.setQueryData(epicsQueryKey(org), read, { updatedAt: clock++ })
    return read
  }
  /** The organization's repository listing, which the board's composer offers repositories by. */
  const readRepos = () =>
    heardRead(queryClient, OrgRepos, () =>
      get(`/api/orgs/${encodeURIComponent(org)}/repos`, OrgRepos),
    )
  /**
   * A read of a page that names repositories by name and id, as its page makes it: sent now, and
   * dated so and heard as it comes (`heardRead`), and `land` keeps it in the cache under the page's
   * key.
   */
  const pageRead = <A extends object>(
    queryKey: () => QueryKey,
    path: () => string,
    schema: Schema.Decoder<A>,
  ) => {
    const fetch = () => heardRead(queryClient, schema, () => get(path(), schema))
    const land = (read: A) => {
      queryClient.setQueryData(queryKey(), read, { updatedAt: clock++ })
      return read
    }
    return { fetch, land, read: async () => land(await fetch()) }
  }
  /** The organization's repository listing, as every page that offers its repositories keeps it. */
  const listing = pageRead(
    () => ["org-repos", org],
    () => `/api/orgs/${encodeURIComponent(org)}/repos`,
    OrgRepos,
  )
  /** The member's dashboard, as the dashboard and the palette keep it (`fetchDashboard`). */
  const dashboard = pageRead(
    () => ["dashboard"],
    () => "/api/dashboard",
    Dashboard,
  )
  /** The palette's search for `q` (`fetchSearch`). */
  const search = (q: string) =>
    pageRead(
      () => ["search", q],
      () => `/api/search?${new URLSearchParams({ q })}`,
      SearchResults,
    ).read()
  /** Insights of the organization's repositories `repos` over 30 days (`fetchInsights`). */
  const readInsights = (repos: ReadonlyArray<string>) =>
    pageRead(
      () => ["insights", org, repos.join(","), 30, "UTC", null],
      () => `/api/insights?${new URLSearchParams({ org, repos: repos.join(","), days: "30" })}`,
      Insights,
    ).read()
  const readHistory = async (board: string) => {
    await requestsSettled(queryClient, org)
    const read = await fetchHistory(org, board)
    queryClient.setQueryData(historyQueryKey(org, board), read, { updatedAt: clock++ })
    return read
  }

  // Reads as the pages make them. Each read takes the worker's answer when it starts, then waits
  // for `land`; a read started again replaces the one it stopped.
  const viewKey = ({ kind, board }: ViewId): QueryKey =>
    kind === "board"
      ? boardQueryKey(org, board)
      : kind === "plan"
        ? planQueryKey(org, board)
        : historyQueryKey(org, board)
  const readOf = { board: fetchBoard, plan: fetchPlan, history: fetchHistory }
  const holding = new Map<string, { readonly view: ViewId; readonly land: () => void }>()
  const answering = new Set<Promise<unknown>>()
  const readFn = (view: ViewId) => async () => {
    const held = deferred()
    holding.set(hashKey(viewKey(view)), { view, land: () => held.resolve() })
    const answer: Promise<unknown> = readOf[view.kind](org, view.board)
    answering.add(answer)
    const data = await answer.finally(() => answering.delete(answer))
    await held.promise
    return data
  }
  /** Waits until every read started so far has the worker's answer in hand. */
  const answered = async () => {
    while (answering.size > 0) await Promise.allSettled([...answering])
  }
  const opened = new Map<string, () => void>()
  /** Opens a board or plan as its page does, which reads it, and refreshes it as `refresh` says. */
  const open = async (view: ViewId, refresh: object = {}) => {
    const key = viewKey(view)
    if (opened.has(hashKey(key))) throw new Error(`${view.kind} ${view.board} is open`)
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: readFn(view),
      ...refresh,
    })
    opened.set(
      hashKey(key),
      observer.subscribe(() => {}),
    )
    await answered()
    return observer
  }
  /**
   * Opens the Plan page of `board` as it reads (`planPageReads`): its plan and the board's sprint
   * history, each refreshing as the page's reads do, settled while no write is pending, as the page
   * renders again when a write starts or ends. The client is mounted as the page's is, so focus and
   * reconnecting refresh them. TanStack Query runs no refetch interval outside a browser
   * (`isServer`), so each read's interval runs on the fake timers here, as it would there. While it
   * is open, each read of either that lands may decide a deletion or close whose answer was lost
   * (`lostSprintEnds`). The page's address may spell the organization otherwise (`spelling`).
   */
  const openPlanPage = async (board: string, spelling = org) => {
    queryClient.mount()
    const pageReads = () =>
      planPageReads(org, board, !writingBoards(queryClient, org), {
        plan: readFn({ kind: "plan", board }),
        history: readFn({ kind: "history", board }),
      })
    const { plan, history } = pageReads()
    const observers = [
      { observer: await open({ kind: "plan", board }, plan), interval: undefined as unknown },
      { observer: await open({ kind: "history", board }, history), interval: undefined as unknown },
    ]
    const render = () => {
      const reads = pageReads()
      for (const [index, page] of observers.entries()) {
        const { refetchInterval, ...options } = index === 0 ? reads.plan : reads.history
        page.observer.setOptions({ ...page.observer.options, ...options, refetchInterval })
        timeoutManager.clearInterval(page.interval as number)
        page.interval =
          refetchInterval === false
            ? undefined
            : timeoutManager.setInterval(() => void page.observer.refetch(), refetchInterval)
      }
    }
    render()
    const rendered = queryClient.getMutationCache().subscribe(render)
    const watched = lostEnds.watch(queryClient, spelling, board, tellEnded)
    opened.set(`page:${board}`, () => {
      rendered()
      watched()
      for (const { interval } of observers) timeoutManager.clearInterval(interval as number)
    })
  }
  /**
   * Opens an issue's epic picker as a page shows it: its open epics (`openEpicsRead`), read as it
   * opens and refreshing as the picker's read does, settled while no write of the organization is
   * pending, as the page renders again when a write starts or ends. TanStack Query runs no refetch
   * interval outside a browser, so the interval runs on the fake timers here (`passTime`). `reads`
   * counts its reads, and `settle` waits for the one in flight.
   */
  const openEpicPicker = async () => {
    queryClient.mount()
    let reads = 0
    const read = () => {
      reads += 1
      return get(`/api/epics/open?${new URLSearchParams({ org })}`, OpenEpics)
    }
    // The picker's click enters its query, as the page's does, before its observer mounts.
    enterOpenEpics(queryClient, org, read)
    const options = () => openEpicsRead(org, !writingBoards(queryClient, org), read)
    const observer = new QueryObserver(queryClient, options())
    const unsubscribe = observer.subscribe(() => {})
    let interval: unknown
    const render = () => {
      const { refetchInterval = false, ...next } = options() as ReturnType<typeof options> & {
        readonly refetchInterval?: number | false
      }
      observer.setOptions({ ...observer.options, ...next, refetchInterval })
      timeoutManager.clearInterval(interval as number)
      interval =
        refetchInterval === false
          ? undefined
          : timeoutManager.setInterval(() => void observer.refetch(), refetchInterval)
    }
    render()
    const rendered = queryClient.getMutationCache().subscribe(render)
    const settle = async () => {
      for (
        let tick = 0;
        tick < 100 && observer.getCurrentResult().fetchStatus === "fetching";
        tick += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }
    await settle()
    return {
      titles: () => observer.getCurrentResult().data?.epics.map(({ title }) => title),
      reads: () => reads,
      settle,
      close: () => {
        rendered()
        unsubscribe()
        timeoutManager.clearInterval(interval as number)
      },
    }
  }
  /** Leaves the Plan page of `board`, whose plan and history stay in the cache. */
  const leavePlanPage = (board: string) => {
    close({ kind: "plan", board })
    close({ kind: "history", board })
    opened.get(`page:${board}`)?.()
    opened.delete(`page:${board}`)
  }
  /** Closes a board or plan, which stays in the cache as long as one that no page shows does. */
  const close = (view: ViewId) => {
    const key = viewKey(view)
    opened.get(hashKey(key))?.()
    opened.delete(hashKey(key))
  }
  /** Reads an open board or plan again, as its page's refresh does. */
  const refresh = async (view: ViewId) => {
    void queryClient.refetchQueries({ queryKey: viewKey(view), exact: true })
    await answered()
  }
  /** The reads in flight, each holding the answer it took. */
  const reading = (): ReadonlyArray<ViewId> =>
    [...holding].flatMap(([hash, { view }]) =>
      queryClient.getQueryCache().get(hash)?.state.fetchStatus === "fetching" ? [view] : [],
    )
  /** Lets the read in flight of `view` land, and waits until the cache has its answer. */
  const land = async (view: ViewId) => {
    const hash = hashKey(viewKey(view))
    const held = holding.get(hash)
    const cached = queryClient.getQueryCache().get(hash)
    if (held === undefined || cached?.state.fetchStatus !== "fetching") {
      throw new Error(`no read of ${view.kind} ${view.board} is in flight`)
    }
    holding.delete(hash)
    held.land()
    for (let tick = 0; tick < 100 && cached?.state.fetchStatus === "fetching"; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await answered()
  }

  /**
   * Lets every read in flight land, one at a time, and each read a landing starts, as the reads of
   * two views that overlapped (`settleOverlappingReads`), until no read is in flight.
   */
  const landAll = async () => {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      const [view] = reading()
      if (view === undefined) return
      await land(view)
    }
  }

  const gates = new Map<object, ReturnType<typeof deferred>>()
  const queue: Array<{ readonly write: QueuedWrite; readonly result: Promise<Settled> }> = []
  /** Every request each write sent that reached the worker, in order. */
  const sent: Array<{ readonly path: string; readonly body: unknown }> = []
  /** Every request each write sent that answered 502 before it reached the worker, in order. */
  const failedRequests: Array<{ readonly path: string; readonly body: unknown }> = []
  /** What the worker answered each request whose answer a gateway lost (`lose`), in order. */
  const lostAnswers: Array<{
    readonly path: string
    readonly status: number
    readonly json: { readonly error?: string; readonly code?: string }
  }> = []
  /**
   * What the worker answered, or will, each request a gateway gave up on (`timeOut`), in order.
   */
  const lateAnswers: Array<Promise<Response>> = []
  /**
   * How the next request a write sends ends: at the worker; with Tabulo's 502 as when Forgejo does
   * not answer, before the worker writes anything; with a gateway's 502 before it reaches the
   * worker, or its 403 refusal; at the worker, whose answer a gateway replaces with its 502; or
   * with a gateway's 502 once `gaveUp` settles, while the worker goes on with the request.
   */
  let ending: "worker" | "forgejo" | "gateway" | "refused" | "lost" | "timedOut" = "worker"
  let gaveUp: Promise<unknown> = Promise.resolve()
  /** A gateway's 502, which carries no code of Tabulo's, though it may carry one of its own. */
  const gatewayAnswer = (body: { readonly error: string; readonly code?: string }) =>
    new Response(JSON.stringify(body), { status: 502 })
  let next = 0
  /** What undoes the turn hook of the write whose turn it is, until its request goes. */
  let endTurnHook: (() => void) | null = null
  const runEndTurnHook = () => {
    const end = endTurnHook
    endTurnHook = null
    end?.()
  }
  /** What a write's request to `path` answers, ending as `ending` says. */
  const answerTo =
    <A>(path: string, schema: Schema.Decoder<A>) =>
    async (body: unknown): Promise<A> => {
      runEndTurnHook()
      hooks.sending?.()
      const how = ending
      ending = "worker"
      const reaches = how === "worker" || how === "lost" || how === "timedOut"
      ;(reaches ? sent : failedRequests).push({ path, body })
      const request = reaches ? postJson(call, cookie, path, body) : undefined
      if (how === "timedOut" && request !== undefined) {
        lateAnswers.push(request)
        await gaveUp
      }
      const answer = how === "timedOut" ? undefined : await request
      if (how === "lost" && answer !== undefined) {
        lostAnswers.push({ path, status: answer.status, json: await answer.clone().json() })
      }
      const response =
        answer !== undefined && how === "worker"
          ? answer
          : how === "forgejo"
            ? new Response(
                JSON.stringify({ error: "Forgejo did not answer", code: "forgejo_failed" }),
                { status: 502 },
              )
            : how === "refused"
              ? Response.json(
                  { error: "Gateway refused the request", code: "proxy_refusal" },
                  { status: 403 },
                )
              : gatewayAnswer(
                  how === "lost" || how === "timedOut"
                    ? { error: "Upstream response lost", code: "UPSTREAM_TIMEOUT" }
                    : { error: "Bad gateway" },
                )
      await hooks.answered?.(response.status)
      const json = (await response.json()) as { error?: string; code?: string }
      if (response.status !== 200) {
        throw new RequestFailed(json.error ?? path, response.status, json.code)
      }
      return Schema.decodeUnknownSync(schema)(json)
    }
  // A write's answer, dated by when it came and heard so, as the page's are (`heardWrite`), with
  // the server's refusal of the name it names its issue's repository by.
  const sending =
    <A extends object>(path: string, schema: Schema.Decoder<A>) =>
    (body: { readonly org: string }): Promise<A> =>
      heardWrite(queryClient, body.org, schema, () => answerTo(path, schema)(body), askedIn(body))
  const enqueue = <W extends QueuedWrite, R>(
    options: { readonly mutationFn: (write: W) => Promise<R> } & object,
    write: W,
  ) => {
    const held = deferred()
    gates.set(write, held)
    const observer = new MutationObserver(queryClient, {
      ...options,
      mutationFn: async (variables: W) => {
        await held.promise
        endTurnHook = hooks.turn?.() ?? null
        try {
          return await options.mutationFn(variables)
        } finally {
          runEndTurnHook()
        }
      },
    })
    const result = observer.mutate(write).then(
      (value): Settled => ({ status: "fulfilled", value }),
      (reason): Settled => ({ status: "rejected", reason }),
    )
    observer.reset()
    queue.push({ write, result })
    return write
  }

  // What each failed move's Retry makes again, as its page's notice offers it.
  const moveRetries = new Map<MoveWrite, IssueMove>()
  // What each failed placement's notice says, with the Retry it offers, kept as the Plan page keeps
  // them (`placementNotices`): the member's next placement of the issue takes the notice back
  // (`placeWrites`), and so does a read of its plan that shows a placement it could not confirm
  // saved, as each plan the Plan page shows reads it.
  const placeNotices = placementNotices<PlacementNotice>(() => {})
  // How each estimate went, and the notice of each that failed, kept as the Plan page keeps them
  // (`estimateNotices`): what the notice says of it, and whether it is still shown.
  const estimateNews = estimateNotices<"failed" | "unknown">(() => {})
  // What the Plan page says of each estimate the server saved (`estimateSavedNotice`).
  const savedEstimates = new Map<PointsWrite, ReturnType<typeof estimateSavedNotice>>()
  // How each epic choice that failed is told, kept as the Plan page keeps it (`epicNotices`).
  const epicNews = epicNotices<"failed" | "unknown">(() => {})
  readPlansInto(queryClient, org, placeNotices, estimateNews, epicNews)
  const placing = (write: PlaceWrite) => enqueue(placements, write)
  const reads = { board: fetchBoard, plan: fetchPlan }
  const moves = {
    ...moveWrites(queryClient, org, sending("/api/board/move", MoveCardResult), reads),
    onSuccess: (answer: MoveCardResult) => storeBoardCard(queryClient, org, answer),
    onError: (error: Error, write: MoveWrite) =>
      moveRetries.set(write, retryMove(write, error, orgQueue(queryClient, org).created)),
  }
  const placements = {
    ...placeWrites(queryClient, org, sending("/api/plan/place", PlanResult), reads, placeNotices),
    onSuccess: (result: PlanResult) => storePlan(queryClient, org, result),
    // The notice the page shows and the Retry it offers, for no placement a later placement of
    // the same issue on its way decides.
    onError: (error: Error, write: PlaceWrite) => {
      if (placedAgain(write, pendingWrites(queryClient, org))) return
      const queue = orgQueue(queryClient, org)
      const now = sprintNow(queryClient, org)
      const sprints = views().plans.get(write.board)?.sprints ?? []
      const read = queryClient.getQueryData<Plan>(planQueryKey(org, write.board))
      const outcome = placementOutcome({ write, error }, queue)
      const notice = placementFailedNotice(outcome, sprints, now, read)
      if (notice !== undefined) placeNotices.shown(placedIssue(write), notice, outcome)
    },
  }
  const estimates = {
    ...pointsWrites(queryClient, org, sending("/api/plan/points", PlanResult), reads, estimateNews),
    onSuccess: (result: PlanResult, write: PointsWrite) => {
      storePlan(queryClient, org, result)
      estimateNews.saved(write, pendingWrites(queryClient, org))
      savedEstimates.set(write, estimateSavedNotice(write, result.plan))
    },
    onError: (error: Error, write: PointsWrite) => {
      const newest = orgReads(queryClient, org).known.get(identityOf(write))
      const outcome = estimateNews.failed(write, error, pendingWrites(queryClient, org), newest)
      if (outcome !== undefined) estimateNews.shown(write, outcome)
    },
  }
  const epicChoices = {
    ...epicWrites(queryClient, org, sending("/api/plan/epic", PlanResult), reads, epicNews),
    onSuccess: (result: PlanResult, write: EpicWrite) => {
      storePlan(queryClient, org, result)
      epicNews.saved(write)
    },
    onError: (error: Error, write: EpicWrite) => {
      const newest = orgReads(queryClient, org).known.get(identityOf(write))
      const outcome = epicNews.failed(write, error, pendingWrites(queryClient, org), newest)
      if (outcome !== undefined) epicNews.shown(write, outcome, outcome)
    },
  }
  const epicRecords = {
    ...epicRecordWrites(
      queryClient,
      org,
      {
        create: async (request) => (await sending("/api/epics", EpicResult)(request)).epic,
        update: async (request) => (await sending("/api/epics/update", EpicResult)(request)).epic,
        delete: answerTo("/api/epics/delete", Schema.Unknown),
      },
      reads,
    ),
    onSuccess: (saved: EpicResult["epic"] | null, write: EpicRecordWrite) =>
      storeEpic(queryClient, org, write, saved),
  }
  const creates = {
    ...createWrites(queryClient, org, sending("/api/board/issues", CreateCardResult)),
    onSuccess: (answer: CreateCardResult) => storeBoardCard(queryClient, org, answer),
  }
  const saveRequest = sending("/api/boards/update", SavedBoardResult)
  const settings = {
    ...settingsWrites(queryClient, org, async (request) => (await saveRequest(request)).board),
    onSuccess: (saved: SavedBoard) => storeSavedBoard(queryClient, org, saved),
  }
  const sprintSends: SprintSends = {
    create: async (request) => (await sending("/api/sprints", SprintResult)(request)).sprint,
    update: async (request) => (await sending("/api/sprints/update", SprintResult)(request)).sprint,
    start: async (request) => (await sending("/api/sprints/start", SprintResult)(request)).sprint,
    delete: sending("/api/sprints/delete", SprintDeleted),
    close: sending("/api/sprints/close", CloseSprintResult),
  }
  /**
   * By board, the ids of the sprints the member's adds were saved as, as the Plan page keeps them:
   * each enters as the server answers an add, or as `settles` shows an add saved.
   */
  const savedAdds = new Map<string, ReadonlySet<number>>()
  /**
   * The member's deletions and closes whose answer was lost, as the Plan page keeps them, and what
   * the page said of each once reads decided it, in order.
   */
  const lostEnds = lostSprintEnds<SprintEnd>(() => {})
  const endsTold: Array<{ readonly write: SprintEnd; readonly outcome: SprintEndOutcome }> = []
  const tellEnded = (write: SprintEnd, outcome: SprintEndOutcome) => {
    endsTold.push({ write, outcome })
  }
  const sprints = {
    ...sprintWrites(queryClient, org, sprintSends, reads),
    onSuccess: (sprint: Sprint | SprintEnded, write: SprintWrite) => {
      lostEnds.saved(write)
      if (endsSprint(write)) {
        storeSprintEnded(queryClient, org, write, sprint as SprintEnded)
        return
      }
      sprint = sprint as Sprint
      storeSprint(queryClient, org, sprint)
      if (write._tag === "SprintCreate") {
        savedAdds.set(write.board, new Set([...(savedAdds.get(write.board) ?? []), sprint.id]))
      }
    },
    onError: async (error: Error, write: SprintWrite) => {
      if (endsSprint(write) && mayHaveSaved(error)) {
        await lostEnds.failed(queryClient, write, fetchHistory, () => write, tellEnded)
      }
    },
  }
  /**
   * Whether a read's `sprints` show a sprint write that failed saved, as the Plan page judges it
   * (`settledAsRead`): an add it shows saved takes the sprint it was saved as.
   */
  const settles = (error: Error, write: SprintWrite, sprints: ReadonlyArray<Sprint>) => {
    // The page decides a deletion or close by the board's history too (`lostSprintEnds`).
    if (endsSprint(write)) return false
    const taken = settledAsRead(error, write, sprints, savedAdds.get(write.board) ?? new Set())
    if (taken === undefined) return false
    savedAdds.set(write.board, taken)
    return true
  }
  /** The ids of the sprints of `board` the member's adds were saved as (`settles`). */
  const addedSprints = (board: string): ReadonlySet<number> => savedAdds.get(board) ?? new Set()
  const deleteRequest = answerTo("/api/boards/delete", Schema.Unknown)
  const deletes = {
    ...boardDeletes(queryClient, org, async (request: DeleteBoardRequest) => {
      await deleteRequest(request)
    }),
    onSuccess: (_: unknown, { board }: DeleteBoardRequest) =>
      dropBoardReads(queryClient, org, board),
  }

  const views = () => orgViews(queryClient, org)
  const shownBoard = (board: string) => {
    const shown = views().boards.get(board)
    if (shown === undefined) throw new Error(`board ${board} is not cached`)
    return shown
  }

  /**
   * `issueMove` queued behind the writes on their way, from the column it names, as the board
   * sends it: Undo and Retry name their own.
   */
  const send = (issueMove: IssueMove, origin: MoveOrigin): MoveWrite =>
    enqueue(
      moves,
      madeMove(issueMove, { ahead: writesAhead(queryClient, org), origin, madeAt: MADE_AT }),
    )

  /**
   * A move made on `board` as it shows now, queued behind the writes on their way, from the column
   * the board shows the card in. No hold keeps an older layout here.
   */
  const move = (board: string, cardMove: CardMove): MoveWrite => {
    const shown = shownBoard(board)
    const issueMove = boardMove(shown, cardMove)
    if (issueMove === undefined) throw new Error(`board ${board} does not show ${cardMove.key}`)
    return send(seenFrom(issueMove, shown), "board")
  }

  /**
   * A drop on `board` as it shows now to a member whose filters show the cards `visible` passes,
   * as the board turns it into a move; none when it stays.
   */
  const drop = (
    board: string,
    at: CardDrop,
    visible: (card: ShownCard) => boolean = () => true,
  ): MoveWrite | undefined => {
    const landing = cardLanding(shownBoard(board).cards, visible, at)
    return landing.move === null ? undefined : move(board, landing.move)
  }

  /**
   * Undo of a move, or its Retry, as the board starts it: once no write of the organization is
   * pending, whether or not its board shows the card. Answers the Undo, or undefined when it waits.
   */
  const undo = (issueMove: IssueMove): MoveWrite | undefined => {
    let made: MoveWrite | undefined
    undoWhenSaved(
      queryClient,
      org,
      () => {
        made = send(issueMove, "undo")
      },
      () => {},
    )
    return made
  }

  /** A placement made on the plan of `board` as it shows now. */
  const place = (board: string, placement: Placement, picked?: PickedIssue): PlaceWrite => {
    const shown = views().plans.get(board)
    if (shown === undefined) throw new Error(`the plan of ${board} is not cached`)
    const issue =
      picked ?? shown.items.filter(isAnswered).find((item) => item.key === placement.key)
    if (issue === undefined) throw new Error(`the plan of ${board} does not list ${placement.key}`)
    const made = planPlacement(shown, placement, issue)
    if (made === undefined) throw new Error(`the placement of ${placement.key} does not fit`)
    return placing(madePlacement(made, writesAhead(queryClient, org)))
  }

  /**
   * A choice of `sprint`, or the backlog for null, in the Sprint picker of the preview of the issue
   * `key` on the plan of `board` as it shows now: of `picked`, the issue the picker was opened on,
   * by default the one the plan lists under the key now. As on the Plan page, it goes to the end
   * the issue as the plan shows it now takes (`pickerEnd`).
   */
  const pickSprint = (
    board: string,
    key: string,
    sprint: number | null,
    picked?: PickedIssue,
  ): PlaceWrite => {
    const shown = views().plans.get(board)
    if (shown === undefined) throw new Error(`the plan of ${board} is not cached`)
    const issue = picked ?? shown.items.filter(isAnswered).find((item) => item.key === key)
    if (issue === undefined) throw new Error(`the plan of ${board} does not list ${key}`)
    const end = pickerEnd(shown, issue, sprint)
    return place(board, { key, toSprint: sprint, target: { _tag: "End", end } }, issue)
  }

  /**
   * An estimate of `points` for the issue `key`, set in its preview on the plan of `board` as it
   * shows now, and queued behind the writes on their way: of `picked`, the issue the preview's
   * picker was opened on, by default the one the plan lists under the key now. As on the Plan page,
   * nothing goes when the plan no longer lists that issue under its key (`pickedAs`).
   */
  const estimate = (
    board: string,
    key: string,
    points: number | null,
    picked?: PickedIssue,
  ): PointsWrite => {
    const shown = views().plans.get(board)
    const listed = shown?.items.find((each) => each.key === key)
    const issue = picked ?? (listed !== undefined && isAnswered(listed) ? listed : undefined)
    if (shown === undefined || issue === undefined) {
      throw new Error(`the plan of ${board} does not list ${key} as an issue the server answered`)
    }
    const item = pickedAs(shown, issue)
    if (item === undefined) throw new Error(`the plan of ${board} lists ${key} as another issue`)
    const made = madeEstimate(itemEstimate(org, item, points))
    estimateNews.saving(made)
    return enqueue(estimates, made)
  }

  /**
   * The member's choice of `epic` for the issue `key`, or of none for null, made in its preview on
   * the plan of `board` as it shows now, and queued behind the writes on their way: of `picked`,
   * the issue the picker was opened on, by default the one the plan lists under the key now.
   */
  const chooseEpic = (
    board: string,
    key: string,
    epic: ChosenEpic | null,
    picked?: PickedIssue,
  ): EpicWrite => {
    const shown = views().plans.get(board)
    const listed = shown?.items.find((each) => each.key === key)
    const issue = picked ?? (listed !== undefined && isAnswered(listed) ? listed : undefined)
    if (shown === undefined || issue === undefined) {
      throw new Error(`the plan of ${board} does not list ${key} as an issue the server answered`)
    }
    const item = pickedAs(shown, issue)
    if (item === undefined) throw new Error(`the plan of ${board} lists ${key} as another issue`)
    return enqueue(epicChoices, madeEpic(itemEpic(org, item, epic)))
  }

  /**
   * A write of an epic of the organization, as the Epics page makes it from the epic as the member
   * saw it (`version`), queued behind the writes on their way: a rename, a close, a reopen, or a
   * delete, or with no epic an add.
   */
  const writeEpic = (write: EpicRecordWrite) => enqueue(epicRecords, write)

  /**
   * Retry of a move or placement that failed, made as its notice makes it, whether or not its board
   * or plan shows the issue. Retry of an Undo waits as Undo does, until no write of the
   * organization is pending, and answers undefined meanwhile. A placement whose notice offers no
   * Retry, or whose Retry would go into or out of a sprint the plans no longer list, and an
   * estimate or epic choice, whose notice never offers one, make nothing and answer null.
   */
  const retry = (write: Exclude<OrgWrite, CreateWrite>): OrgWrite | undefined | null => {
    if (write._tag === "Move") {
      const again = moveRetries.get(write)
      if (again !== undefined) return write.origin === "undo" ? undo(again) : send(again, "retry")
    } else if (write._tag === "Place") {
      const again = placeNotices.retries(write)?.retry
      if (again === undefined || retryWithheld(again, sprintNow(queryClient, org)) !== undefined) {
        return null
      }
      return placing(madePlacement(again, writesAhead(queryClient, org), "retry"))
    } else {
      return null
    }
    throw new Error(`no Retry of ${writtenKey(write)} was offered`)
  }

  /**
   * A save of `change` to the settings of `board`, made as its settings dialog makes it from the
   * board as it shows now, and queued behind the writes on their way. The dialog stores the
   * server's answer.
   */
  const saveSettings = (
    board: string,
    change: Partial<Pick<UpdateBoardRequest, "repos" | "columns" | "hidden">>,
  ): UpdateBoardRequest => {
    const shown = shownBoard(board)
    return enqueue(settings, { ...toUpdateRequest(org, shown, draftOf(shown)), ...change })
  }

  /** A column drag on `board` as it shows now, whose save the board makes as a settings save. */
  const arrangeColumns = (board: string, arrange: (draft: BoardDraft) => BoardDraft) => {
    const save = columnSave(org, shownBoard(board), arrange)
    if (save === undefined) throw new Error(`the drag on ${board} moves no column`)
    return enqueue(settings, save.request)
  }

  /** A deletion of `board`, made from its settings dialog as the board shows now. */
  const deleteBoard = (board: string): DeleteBoardRequest =>
    enqueue(deletes, { org, board, version: shownBoard(board).board.version })

  /** A sprint the member adds to `board` with the dialog, as its plan shows now. */
  const addSprint = (board: string, fields: SprintFields): SprintCreate => {
    const read = queryClient.getQueryData<Plan>(planQueryKey(org, board))
    const shown = views().plans.get(board)
    return enqueue(
      sprints,
      madeSprint(org, board, fields, [...(read?.sprints ?? []), ...(shown?.sprints ?? [])]),
    )
  }

  /**
   * A change of the sprint `id` as the plan of `board` shows it now, at the version it shows: a
   * rename or redate with `fields`, a close that rolls its unfinished issues over to `rollover`,
   * otherwise a start or a delete, from a page whose address spells the organization `spelling`.
   */
  const changeSprint = (
    board: string,
    id: number,
    change: "SprintStart" | "SprintDelete" | { readonly rollover: number | null } | SprintFields,
    spelling = org,
  ): SprintWrite => {
    const shown = views()
      .plans.get(board)
      ?.sprints.find((sprint) => sprint.id === id)
    if (shown === undefined) throw new Error(`the plan of ${board} does not show sprint ${id}`)
    const named = { org: spelling, board, sprint: id, version: shown.version }
    return enqueue(
      sprints,
      change === "SprintStart"
        ? { ...named, _tag: change }
        : change === "SprintDelete"
          ? { ...named, _tag: change }
          : "rollover" in change
            ? { ...named, _tag: "SprintClose", rollover: change.rollover }
            : { ...named, _tag: "SprintUpdate", fields: change },
    )
  }

  /**
   * A new issue made with the composer of a column on `board` as it shows now, which joins the
   * sprint the board shows (`shownSprint`) unless the address shows all issues (`sprint`). It names
   * the repository the member chose by `repoId`, which the page takes from the organization's
   * listing (`creatableRepos`), or else by the one id of the cards of `repo` the board shows.
   */
  const create = (
    board: string,
    issue: {
      readonly repo: string
      readonly repoId?: number | undefined
      readonly title: string
      readonly column: string
    },
    sprint: BoardFilters["sprint"] = null,
  ): CreateWrite => {
    const shown = shownBoard(board)
    const joins = shownSprint(shown, sprint)?.id ?? null
    const shownIds = ownerIds(org, views().owners, `${org}/${issue.repo}`)
    const repoId = issue.repoId ?? (shownIds.length === 1 ? shownIds[0] : undefined)
    if (repoId === undefined) {
      throw new Error(`board ${board} shows no one repository ${issue.repo}: name its repoId`)
    }
    return enqueue(
      creates,
      madeCreate({ org, board }, { ...issue, repoId, sprint: joins }, MADE_AT),
    )
  }

  const turn = () => {
    const write = queue[next]
    next += 1
    const held = write === undefined ? undefined : gates.get(write.write)
    if (write === undefined || held === undefined) throw new Error("no write waits")
    return { write, held }
  }
  /** Lets the next write go, and answers how it ended once the reads it started have answers. */
  const step = async () => {
    const { write, held } = turn()
    held.resolve()
    const settled = await write.result
    await answered()
    return settled
  }
  /** Lets the next write go, and makes the request it sends, if it sends one, end as `how` says. */
  const endAs = async (how: typeof ending) => {
    const { write, held } = turn()
    ending = how
    held.resolve()
    const settled = await write.result
    ending = "worker"
    await answered()
    return settled
  }
  /**
   * Lets the next write go, and makes the request it sends, if it sends one, answer Tabulo's 502
   * without reaching the worker, as when Forgejo does not answer. A gateway may answer the same
   * after a save, so the client takes it as one that may have been saved (`failedRequestAs`): its
   * notice says it could not be confirmed and offers no Retry, and the member's placements after it
   * take it as either (`endedAs`).
   */
  const fail = () => endAs("forgejo")
  /**
   * Lets the next write go, and makes the request it sends, if it sends one, answer a gateway's 403
   * before it reaches the worker: a refusal below 500, so the client knows it was not saved.
   */
  const refuse = () => endAs("refused")
  /**
   * Lets the next write go, and makes the request it sends, if it sends one, answer a gateway's 502
   * before it reaches the worker: the client cannot tell whether it was saved.
   */
  const failAtGateway = () => endAs("gateway")
  /**
   * Lets the next write go to the worker, and replaces the worker's answer with a gateway's 502
   * that carries a code of the gateway's own: the client cannot tell whether it was saved.
   */
  const lose = () => endAs("lost")
  /**
   * Lets the next write go to the worker, and answers a gateway's 502 that carries a code of the
   * gateway's own once `until` settles, as a gateway that times out does, while the worker goes on
   * with the request, which may write after any read made since (`lateAnswers`): the client cannot
   * tell whether it was saved, or when.
   */
  const timeOut = (until: Promise<unknown>) => {
    gaveUp = until
    return endAs("timedOut")
  }
  /**
   * Lets every write that waits go at once, as TanStack Query resumes every paused write when the
   * browser is back online, and answers how each ended, in the order made, once the reads they
   * started have answers.
   */
  const online = async () => {
    const waiting = queue.slice(next)
    next = queue.length
    for (const { write } of waiting) gates.get(write)?.resolve()
    const ended = await Promise.all(waiting.map(({ result }) => result))
    await answered()
    return ended
  }
  /** Lets every write go, in turn. */
  const settle = async () => {
    const ended: Array<Settled> = []
    while (next < queue.length) ended.push(await step())
    return ended
  }
  const waiting = (): ReadonlyArray<OrgWrite> => pendingWrites(queryClient, org)
  /** The writes made so far that have not had their turn, in order. */
  const queued = () => queue.slice(next).map(({ write }) => write)

  /** The request of each panel read on its way, which `panelReadsHeard` waits for. */
  const panelRequests = new Set<Promise<unknown>>()
  /** `request`, a panel read's, counted on its way until it settles, also once the cache stopped it. */
  const tracked = <A>(request: Promise<A>) => {
    panelRequests.add(request)
    const done = () => panelRequests.delete(request)
    void request.then(done, done)
    return request
  }
  /** Waits until each of `requests` has its answer, and the page took it in. */
  const settled = async (requests: Iterable<Promise<unknown>>) => {
    await Promise.allSettled(requests)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  /** Waits until every panel read sent so far has its answer, and the page took it in. */
  const panelReadsHeard = async () => {
    while (panelRequests.size > 0) await settled([...panelRequests])
  }
  /**
   * A panel's read of `issue`, by its repository's name and id, of `path` and `schema`, heard as it
   * comes, as the page hears it (`heardRead`), and counted on its way (`tracked`).
   */
  const panelGet = <A extends object>(issue: PanelRef, path: string, schema: Schema.Decoder<A>) => {
    const query = issueParams(issue)
    return tracked(
      heardRead(
        queryClient,
        schema,
        () => get(`${path}?${query}`, schema),
        askedIn(Object.fromEntries(query)),
      ),
    )
  }
  /**
   * A card panel's read of the options of `repo`, by its name and id, heard as it comes, as the page
   * hears it (`fetchIssueOptions`), and counted on its way (`tracked`).
   */
  const readOptions = (repo: string, repoId: number) => {
    const query = new URLSearchParams({ org, repo, repoId: String(repoId) })
    return tracked(
      heardRead(
        queryClient,
        IssueOptions,
        () => get(`/api/board/issue-options?${query}`, IssueOptions),
        askedIn(Object.fromEntries(query)),
      ),
    )
  }
  /**
   * Shows a card panel's choices of the repository `repo` by its id, as `CardPanel` reads them
   * (`issueOptionsQuery`): `shows` is what its pickers show (`shownAs`), `readsSent` how many reads
   * it sent, `landed` waits for them, and `refresh` reads them again, as a stale read does once a
   * panel shows it. `canRetry` is whether the pickers offer a Retry the member can press, and
   * `retry` presses it as `CardPanel` wires it, answering once each read it sent ended.
   */
  const showOptions = (repo: string, repoId: number) => {
    const reads: Array<Promise<unknown>> = []
    const observer = new QueryObserver(queryClient, {
      ...issueOptionsQuery(queryClient, { org, repo, repoId }, () => {
        const read = readOptions(repo, repoId)
        reads.push(read)
        return read
      }),
      retry: false,
    })
    const stop = observer.subscribe(() => {})
    const retry = panelRetry(queryClient, () => {})
    const now = () =>
      panelShown(
        refusalsOf(queryClient),
        queryClient,
        optionsRead({ org, repo, repoId }),
        observer.getCurrentResult().data,
      )
    /** The reads the pickers' Retry reads, while the member can press it. */
    const pressable = () => {
      const offered = retryOffered(now())
      return offered === undefined || retry.onItsWay(offered) ? undefined : offered
    }
    return {
      readsSent: () => reads.length,
      shows: () => shownAs("options", now()),
      landed: () => settled(reads),
      refresh: () => void observer.refetch(),
      canRetry: () => pressable() !== undefined,
      retry: () => {
        const offered = pressable()
        if (offered === undefined) throw new Error("No Retry to press")
        return retry.press(offered)
      },
      close: stop,
    }
  }
  /** Shows a card panel's choices of `repo` (`showOptions`), once its read has its answer. */
  const openOptions = async (repo: string, repoId: number) => {
    const options = showOptions(repo, repoId)
    await options.landed()
    return options
  }
  /** A panel's read of the detail of `issue`, by its repository's name and id (`fetchCardDetail`). */
  const readDetail = (issue: PanelRef) => panelGet(issue, "/api/board/issue", CardDetail)
  /** A panel's read of the pull requests that reference `issue` (`fetchCardPullRequests`). */
  const readIssuePulls = (issue: PanelRef) =>
    panelGet(issue, "/api/board/issue-pulls", CardPullRequests)
  /**
   * Shows an issue panel on `issue`, of `kind`, as `IssuePanel` reads it (`panelQuery`): its detail,
   * and for an issue the pull requests that reference it. `detail` and `pulls` are the reads as the
   * cache has them, `readsSent` how many reads the panel sent, `detailReadsSent` and
   * `pullsReadsSent` how many of them read the detail and the pull requests, `shows` what it shows
   * of the description and comments as `IssuePanel` decides it, and `showsPulls` of the pull requests
   * (`shownAs`). `landed` waits for every read it sent, or those from the `from`th up to the `to`th,
   * in the order it sent them, `refresh` reads the detail again, as the panel's refresh does, and
   * `refreshPulls` the pull requests. `canRetry` is whether the description and comments' notice
   * offers a Retry the member can press, and `retry` presses it as `IssuePanel` wires it, answering
   * once each read it sent ended; `canRetryPulls` and `retryPulls` are the pull requests' notice's,
   * and `retryRenders` how often the panel's Retry had it render again. `showAs` gives the panel the
   * issue as the page names it now, as a read gives it its repository's new name, keeping its mount,
   * and answers once the reads it sent then have their answers. `mountKey` is what the page mounts
   * the panel and its comment box by, and `commentDraft` the comment box's draft.
   */
  const showPanel = (issue: PanelRef, kind: "issue" | "pull" = "issue") => {
    const reads: Array<Promise<unknown>> = []
    const sentOf = { "issue-detail": 0, "issue-pulls": 0 }
    const sent = <A>(what: keyof typeof sentOf, read: Promise<A>) => {
      reads.push(read)
      sentOf[what] += 1
      return read
    }
    let shown = issue
    const pullsOf = (named: PanelRef) => ({
      ...panelQuery(queryClient, "issue-pulls", named, () =>
        sent("issue-pulls", readIssuePulls(named)),
      ),
      enabled: kind === "issue",
      retry: false,
    })
    const detailOf = (named: PanelRef) => ({
      ...panelQuery(queryClient, "issue-detail", named, () =>
        sent("issue-detail", readDetail(named)),
      ),
      retry: false,
    })
    // In `IssuePanel`'s order: the pull requests' read first.
    const pulls = new QueryObserver(queryClient, pullsOf(shown))
    const detail = new QueryObserver(queryClient, detailOf(shown))
    const stops = [pulls.subscribe(() => {}), detail.subscribe(() => {})]
    // As `IssuePanel` decides each read, under the key it has now, with one Retry for both notices.
    const body = () =>
      panelShown(
        refusalsOf(queryClient),
        queryClient,
        issueRead("issue-detail", shown),
        detail.getCurrentResult().data,
        panelReads({ ...shown, kind }),
      )
    const pullsNow = () =>
      panelShown(
        refusalsOf(queryClient),
        queryClient,
        issueRead("issue-pulls", shown),
        pulls.getCurrentResult().data,
      )
    let retryRenders = 0
    const retry = panelRetry(queryClient, () => {
      retryRenders += 1
    })
    /** The reads the Retry of the notice `now` shows reads, while the member can press it. */
    const pressable = (now: PanelShown<unknown>) => {
      const offered = retryOffered(now)
      return offered === undefined || retry.onItsWay(offered) ? undefined : offered
    }
    const press = (now: PanelShown<unknown>) => {
      const offered = pressable(now)
      if (offered === undefined) throw new Error("No Retry to press")
      return retry.press(offered)
    }
    return {
      detail: () => detail.getCurrentResult(),
      pulls: () => pulls.getCurrentResult(),
      readsSent: () => reads.length,
      detailReadsSent: () => sentOf["issue-detail"],
      pullsReadsSent: () => sentOf["issue-pulls"],
      shows: () => shownAs("detail", body()),
      showsPulls: () => shownAs("pulls", pullsNow()),
      landed: (from = 0, to?: number) => settled(reads.slice(from, to)),
      refresh: () => void detail.refetch(),
      refreshPulls: () => void pulls.refetch(),
      canRetry: () => pressable(body()) !== undefined,
      retry: () => press(body()),
      canRetryPulls: () => pressable(pullsNow()) !== undefined,
      retryPulls: () => press(pullsNow()),
      retryRenders: () => retryRenders,
      showAs: (named: PanelRef) => {
        const before = reads.length
        shown = named
        pulls.setOptions(pullsOf(named))
        detail.setOptions(detailOf(named))
        return settled(reads.slice(before))
      },
      mountKey: () => panelMountKey(shown),
      commentDraft: () => drafts.read(commentDraftKey(shown)),
      /**
       * Mounts the panel's comment box on the issue as the panel names it now, as `IssuePanel`
       * does while it shows the description and comments, or that they are on their way; it throws
       * while the panel shows a refusal or failure in their place, which hides the box. The box
       * decides as `CommentBox` does: `text` is what it shows, the issue's draft as it mounts
       * (`commentDraftKey`), what the member `type`s, and nothing once a comment saved from the
       * draft lets go of the text it still shows (`onDraftSent`); `sending` is whether it shows a
       * comment of the issue on its way, whichever box sent it (`commentOnItsWay`); and `send`
       * sends what it shows when the box would (`commentToSend`), once the comments have loaded,
       * answering the write's promise, or null when it sends nothing. `answered` holds the answer,
       * as `comment`'s does. `close` unmounts it.
       */
      commentBox: () => {
        const now = body()
        if (now.shows === "refused" || now.shows === "failed") {
          throw new Error("The panel shows no comment box")
        }
        const key = commentDraftKey(shown)
        let text = drafts.read(key)
        let mounted = true
        const stop = onDraftSent(key, (sent) => {
          if (text === sent) text = ""
        })
        const isMounted = () => {
          if (!mounted) throw new Error("The comment box is closed")
        }
        return {
          text: () => text,
          sending: () => {
            isMounted()
            return commentOnItsWay(queryClient, shown)
          },
          type: (typed: string) => {
            isMounted()
            text = typed
            drafts.write(key, typed)
          },
          send: (answered: () => void | Promise<void> = () => {}) => {
            isMounted()
            const send = commentToSend(queryClient, shown, text, body().shows === "answer")
            return send === null ? null : commentObserver(shown, answered).mutate(send)
          },
          close: () => {
            mounted = false
            stop()
          },
        }
      },
      close: () => {
        for (const stop of stops) stop()
      },
    }
  }
  /** Opens an issue panel on `issue` (`showPanel`), and answers once its reads have their answers. */
  const openPanel = async (issue: PanelRef, kind: "issue" | "pull" = "issue") => {
    const panel = showPanel(issue, kind)
    await panel.landed()
    return panel
  }
  /**
   * The write of the member's comments on `issue`, as a panel's comment box makes it
   * (`commentWrite`): a board write of the issue's organization, keyed by its repository's id and
   * number, stored on every cached detail of the issue once saved (`storeDetailComment`), whose
   * draft it then lets go of. It sends over HTTP, heard as the answer comes (`heardWrite`), and
   * `answered` runs as its answer comes, before the page takes it in, and holds the answer until
   * what it returns settles, as a slow network does.
   */
  const commentObserver = (issue: PanelRef, answered: () => void | Promise<void>) => {
    const send = async (request: AddCommentRequest) => {
      const response = await postJson(call, cookie, "/api/board/comment", request)
      await answered()
      const json = (await response.json()) as { error?: string; code?: string }
      if (response.status !== 200) {
        throw new RequestFailed(json.error ?? "comment", response.status, json.code)
      }
      return Schema.decodeUnknownSync(AddCommentResult)(json)
    }
    return new MutationObserver(
      queryClient,
      commentWrite(
        queryClient,
        issue,
        (request) =>
          heardWrite(
            queryClient,
            request.org,
            AddCommentResult,
            () => send(request),
            askedIn(request),
          ),
        () => {},
      ),
    )
  }
  /**
   * The member's comment `body` on `issue`, sent as a panel's comment box sends it
   * (`commentObserver`), whatever box shows.
   */
  const comment = (
    issue: PanelRef,
    body: string,
    answered: () => void | Promise<void> = () => {},
  ) =>
    commentObserver(issue, answered).mutate({
      request: {
        org: issue.owner,
        repo: issue.repo,
        repoId: issue.repoId,
        number: issue.number,
        body,
      },
      draft: body,
    })

  /**
   * The member's label `labelId` added to `issue`, or taken off it unless `present`, as the card
   * panel's picker sends it: a card edit, a board write of the issue's organization whose answer
   * goes on every board and plan once saved (`storeBoardCard`). `answered` runs as its answer
   * comes, before the page takes it in, and holds the answer until what it returns settles, as a
   * slow network does.
   */
  const label = (
    issue: PanelRef,
    labelId: number,
    present: boolean,
    answered: () => void | Promise<void> = () => {},
  ) => {
    const send = async (request: SetLabelRequest) => {
      const response = await postJson(call, cookie, "/api/board/labels", request)
      await answered()
      const json = (await response.json()) as { error?: string; code?: string }
      if (response.status !== 200) {
        throw new RequestFailed(json.error ?? "label", response.status, json.code)
      }
      return Schema.decodeUnknownSync(CardUpdateResult)(json)
    }
    const observer = new MutationObserver(queryClient, {
      mutationKey: [...boardWriteKey(issue.owner), "update"],
      mutationFn: (request: SetLabelRequest) =>
        heardWrite(
          queryClient,
          request.org,
          CardUpdateResult,
          () => send(request),
          askedIn(request),
        ),
      onSuccess: (answer) => storeBoardCard(queryClient, issue.owner, answer),
    })
    return observer.mutate({
      org: issue.owner,
      repo: issue.repo,
      repoId: issue.repoId,
      number: issue.number,
      labelId,
      present,
    })
  }

  return {
    queryClient,
    holdNextRead,
    readBoard,
    readPlan,
    readHistory,
    readEpics,
    readRepos,
    listing,
    dashboard,
    search,
    readInsights,
    /** A card panel's read of its repository's options, by its name and id, as the page makes it. */
    readIssueOptions: (repo: string, repoId: number) =>
      queryClient.fetchQuery({
        ...issueOptionsQuery(queryClient, { org, repo, repoId }, () => readOptions(repo, repoId)),
        retry: false,
      }),
    openOptions,
    /**
     * A panel's read of the pull requests that reference `issue`, by its repository's name and id,
     * as the page makes it (`panelQuery`).
     */
    readPulls: (issue: PanelRef) =>
      queryClient.fetchQuery({
        ...panelQuery(queryClient, "issue-pulls", issue, () => readIssuePulls(issue)),
        retry: false,
      }),
    fetchBoard: (board: string) => fetchBoard(org, board),
    fetchPlan: (board: string) => fetchPlan(org, board),
    showPanel,
    openPanel,
    comment,
    label,
    panelReadsHeard,
    /** Takes the browser offline: every read it sends from now on fails, as its fetch does. */
    goOffline: () => {
      offline = true
    },
    open,
    openPlanPage,
    leavePlanPage,
    close,
    refresh,
    reading,
    land,
    landAll,
    views,
    move,
    drop,
    undo,
    retry,
    /** The notice the Plan page shows for a placement that failed; none for one it silenced. */
    notice: (write: PlaceWrite) => placeNotices.retries(write),
    /**
     * What the notice the Plan page shows of `write`'s issue's failed estimate says, if one shows.
     */
    estimateNotice: (write: PointsWrite) => estimateNews.notice(write),
    /** What the Plan page says once the server saved `write`, if anything. */
    estimateSaved: (write: PointsWrite) => savedEstimates.get(write),
    /** How the member's latest estimate of each issue went, by its identity, as previews say it. */
    estimateNews: () => estimateNews.news(),
    /** The notice the page shows of `write`'s issue's failed epic choice, if one shows. */
    epicNotice: (write: EpicWrite) => epicNews.notice(write),
    place,
    pickSprint,
    estimate,
    chooseEpic,
    writeEpic,
    create,
    saveSettings,
    arrangeColumns,
    deleteBoard,
    addSprint,
    changeSprint,
    /**
     * Why the Plan page's menu of the sprint `id` offers no write of it now, if it waits
     * (`sprintWait`): a write of it on its way, or its record behind the server's.
     */
    sprintWait: (id: number) => sprintWait(id, orgQueue(queryClient, org).changing, views().behind),
    settles,
    /** The deletions and closes whose answer was lost that wait for reads to decide them. */
    lostEnds: () => lostEnds.waiting(),
    /** What the page said of each deletion or close whose answer was lost once reads decided it. */
    endsTold: (): ReadonlyArray<{
      readonly write: SprintEnd
      readonly outcome: SprintEndOutcome
    }> => [...endsTold],
    addedSprints,
    step,
    fail,
    failAtGateway,
    refuse,
    lose,
    timeOut,
    online,
    settle,
    waiting,
    queued,
    sent,
    failedRequests,
    lostAnswers,
    lateAnswers,
    passTime,
    openEpicPicker,
  }
}

export type OrgClient = ReturnType<typeof orgClient>
