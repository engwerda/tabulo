import { replaceEqualDeep } from "@tanstack/react-query"
import { Schema } from "effect"
import {
  Activity,
  type AddCommentRequest,
  AddCommentResult,
  Board,
  BoardList,
  BoardSprintList,
  CardDetail,
  CardPullRequests,
  CardUpdateResult,
  type CloseSprintRequest,
  CloseSprintResult,
  type CreateBoardRequest,
  type CreateCardRequest,
  CreateCardResult,
  type CreateEpicRequest,
  type CreateSprintRequest,
  Dashboard,
  DEFAULT_BOARD_ID,
  type DeleteBoardRequest,
  type DeleteEpicRequest,
  EpicResult,
  Epics,
  type InsightDays,
  Insights,
  Instance,
  IssueOptions,
  type MarkNotificationReadRequest,
  type MoveCardRequest,
  MoveCardResult,
  OpenEpics,
  Org,
  OrgRepo,
  type PlaceIssueRequest,
  Plan,
  PlanResult,
  type SavedBoard,
  SavedBoardResult,
  SearchResults,
  type SetAssigneeRequest,
  type SetEpicRequest,
  type SetLabelRequest,
  type SetMilestoneRequest,
  type SetPointsRequest,
  type Sprint,
  SprintDeleted,
  SprintResult,
  type SprintVersionRequest,
  type UpdateBoardRequest,
  type UpdateEpicRequest,
  type UpdateSprintRequest,
  User,
} from "../shared/api.ts"

/** The server answered 401: there is no usable session. */
export class Unauthenticated extends Error {
  constructor() {
    super("Not signed in")
  }
}

export class RequestFailed extends Error {
  readonly status: number
  /** Set when the server names the failure, such as `board_changed`. */
  readonly code: string | undefined

  constructor(message: string, status: number, code: string | undefined) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const isNotFound = (error: unknown) => error instanceof RequestFailed && error.status === 404

/**
 * What a write's failed request says of whether the server saved it. Not saved: a
 * refusal below 500. Unknown: anything else, a network error or an answer of 500 and above,
 * Tabulo's own codes among them, since a gateway may answer any status and body after the server
 * saved the write.
 */
export const failedRequestAs = (error: unknown): "notSaved" | "unknown" =>
  error instanceof RequestFailed && error.status < 500 ? "notSaved" : "unknown"

const decodeUser = Schema.decodeUnknownPromise(User)
const decodeDashboard = Schema.decodeUnknownPromise(Dashboard)
const decodeOrgs = Schema.decodeUnknownPromise(Schema.Array(Org))
const decodeOrgRepos = Schema.decodeUnknownPromise(Schema.Array(OrgRepo))
const decodeBoard = Schema.decodeUnknownPromise(Board)
const decodeBoardList = Schema.decodeUnknownPromise(BoardList)
const decodeSavedBoardResult = Schema.decodeUnknownPromise(SavedBoardResult)
const decodeEpics = Schema.decodeUnknownPromise(Epics)
const decodeOpenEpics = Schema.decodeUnknownPromise(OpenEpics)
const decodeEpicResult = Schema.decodeUnknownPromise(EpicResult)
const decodeMoveCardResult = Schema.decodeUnknownPromise(MoveCardResult)
const decodeCreateCardResult = Schema.decodeUnknownPromise(CreateCardResult)
const decodeCardUpdateResult = Schema.decodeUnknownPromise(CardUpdateResult)
const decodeAddCommentResult = Schema.decodeUnknownPromise(AddCommentResult)
const decodeIssueOptions = Schema.decodeUnknownPromise(IssueOptions)
const decodeCardDetail = Schema.decodeUnknownPromise(CardDetail)
const decodeCardPullRequests = Schema.decodeUnknownPromise(CardPullRequests)
const decodePlan = Schema.decodeUnknownPromise(Plan)
const decodePlanResult = Schema.decodeUnknownPromise(PlanResult)
const decodeSprintResult = Schema.decodeUnknownPromise(SprintResult)
const decodeSprintDeleted = Schema.decodeUnknownPromise(SprintDeleted)
const decodeCloseSprintResult = Schema.decodeUnknownPromise(CloseSprintResult)
const decodeBoardSprintList = Schema.decodeUnknownPromise(BoardSprintList)

const requestJson = async (path: string, init?: RequestInit): Promise<unknown> => {
  const response = await fetch(path, {
    ...init,
    headers: { accept: "application/json", ...init?.headers },
  })
  if (response.status === 401) throw new Unauthenticated()
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown }
    throw new RequestFailed(
      typeof body.error === "string"
        ? body.error
        : response.status >= 500
          ? "Tabulo did not get an answer; try again in a moment"
          : `Something went wrong (HTTP ${response.status})`,
      response.status,
      typeof body.code === "string" ? body.code : undefined,
    )
  }
  return response.json()
}

/** The signed-in user, or `null` when the browser has no session. */
export const fetchSessionUser = async (): Promise<User | null> => {
  try {
    return await decodeUser(await requestJson("/api/me"))
  } catch (error) {
    if (error instanceof Unauthenticated) return null
    throw error
  }
}

/** The member's dashboard, dated by when its read was sent (`sentRead`). */
export const fetchDashboard = (): Promise<Dashboard> =>
  sentRead(async () => decodeDashboard(await requestJson("/api/dashboard")))

export const fetchOrgs = async (): Promise<ReadonlyArray<Org>> =>
  decodeOrgs(await requestJson("/api/orgs"))

/** The organization's repository listing, dated by when its read was sent (`sentRead`). */
export const fetchOrgRepos = (org: string): Promise<ReadonlyArray<OrgRepo>> =>
  sentRead(async () =>
    decodeOrgRepos(await requestJson(`/api/orgs/${encodeURIComponent(org)}/repos`)),
  )

/**
 * When the page sent a read of a board, a plan, or an issue panel's issue (`sentAt`) and when its
 * answer came (`landedAt`), on one clock that never goes back. The server read what it answered in
 * between, so a read sent after another's answer came says what the server had later, and two
 * reads on their way together may have reached the server in either order (`orgReads`,
 * `keepReplacedReads`).
 */
export type ReadTimes = { readonly sentAt: number; readonly landedAt: number }

// Each read's times, by its answer. The answer is the key, so a read whose fetch was cancelled and
// made again is dated by the fetch whose answer the page keeps.
const readTimes = new WeakMap<object, ReadTimes>()
let lastTick = 0
/** Now on the clock that dates reads (`ReadTimes`), later than every time it gave before. */
export const readClock = () => {
  lastTick = Math.max(Date.now(), lastTick + 0.001)
  return lastTick
}

/**
 * `read`'s answer, which keeps when it was sent, later than every read sent before it, and came.
 */
export const sentRead = async <A extends object>(read: () => Promise<A>): Promise<A> => {
  const sentAt = readClock()
  const answer = await read()
  readTimes.set(answer, { sentAt, landedAt: readClock() })
  return answer
}

/**
 * When the read whose answer `answer` is, or holds edited, was sent and came; none for no read's.
 */
export const readTimesOf = (answer: object) => readTimes.get(answer)

/** Dates `copy`, an edit or a structurally shared copy of `answer`, as the read of `answer`. */
export const keepReadTimes = (answer: object, copy: object) => {
  const times = readTimes.get(answer)
  if (times !== undefined) readTimes.set(copy, times)
}

/**
 * TanStack Query's structural sharing, which dates what it keeps by the read of `next`
 * (`readTimesOf`): `previous` itself, when the answers are equal, is now the newer read's.
 */
export const sharedAsRead = (previous: unknown, next: unknown) => {
  const shared = replaceEqualDeep(previous, next)
  if (typeof next === "object" && next !== null && typeof shared === "object" && shared !== null) {
    keepReadTimes(next, shared)
  }
  return shared
}

// When each write's answer came, by the answer, on the clock that dates reads (`readClock`).
const answerTimes = new WeakMap<object, number>()

/**
 * `write`'s answer, which keeps when it came (`answeredAt`), later than every read sent before:
 * the server read the names it answers before then, so only a read sent after it says what the
 * server had later.
 */
export const sentWrite = async <A extends object>(write: () => Promise<A>): Promise<A> => {
  const answer = await write()
  answerTimes.set(answer, readClock())
  return answer
}

/** When the answer `answer` to a write came (`sentWrite`, `keepAnswerTime`); none for no write's. */
export const answeredAt = (answer: object) => answerTimes.get(answer)

/** `copy`, `answer` with more fields, dated as `answer` came (`answeredAt`). */
export const keepAnswerTime = <A extends object>(answer: object, copy: A): A => {
  const at = answerTimes.get(answer)
  if (at !== undefined) answerTimes.set(copy, at)
  return copy
}

export const fetchBoard = (org: string, board = DEFAULT_BOARD_ID): Promise<Board> =>
  sentRead(async () =>
    decodeBoard(await requestJson(`/api/board?${new URLSearchParams({ org, board })}`)),
  )

export const fetchBoards = async (org: string): Promise<BoardList> =>
  decodeBoardList(await requestJson(`/api/boards?${new URLSearchParams({ org })}`))

const postJson = (path: string, body: unknown) =>
  requestJson(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

/** A write's answer as `decode` reads it, dated as it came (`sentWrite`). */
const postWrite = <A extends object>(
  path: string,
  body: unknown,
  decode: (json: unknown) => Promise<A>,
) => sentWrite(async () => decode(await postJson(path, body)))

export const createBoard = async (request: CreateBoardRequest): Promise<SavedBoard> =>
  (await decodeSavedBoardResult(await postJson("/api/boards", request))).board

export const updateBoard = async (request: UpdateBoardRequest): Promise<SavedBoard> =>
  (await decodeSavedBoardResult(await postJson("/api/boards/update", request))).board

export const deleteBoard = async (request: DeleteBoardRequest): Promise<void> => {
  await postJson("/api/boards/delete", request)
}

export const moveCard = (move: MoveCardRequest): Promise<MoveCardResult> =>
  postWrite("/api/board/move", move, decodeMoveCardResult)

export const createCard = (request: CreateCardRequest): Promise<CreateCardResult> =>
  postWrite("/api/board/issues", request, decodeCreateCardResult)

export const setAssignee = (request: SetAssigneeRequest): Promise<CardUpdateResult> =>
  postWrite("/api/board/assignees", request, decodeCardUpdateResult)

export const setLabel = (request: SetLabelRequest): Promise<CardUpdateResult> =>
  postWrite("/api/board/labels", request, decodeCardUpdateResult)

export const setMilestone = (request: SetMilestoneRequest): Promise<CardUpdateResult> =>
  postWrite("/api/board/milestone", request, decodeCardUpdateResult)

export const addComment = async (request: AddCommentRequest): Promise<AddCommentResult> =>
  decodeAddCommentResult(await postJson("/api/board/comment", request))

export const markNotificationRead = async (id: number): Promise<void> => {
  await postJson("/api/notifications/read", { id } satisfies MarkNotificationReadRequest)
}

/** The options of the repository `repo`, which the server refuses unless it has the id `repoId`. */
export const fetchIssueOptions = async (
  org: string,
  repo: string,
  repoId: number,
): Promise<IssueOptions> =>
  decodeIssueOptions(
    await requestJson(
      `/api/board/issue-options?${new URLSearchParams({ org, repo, repoId: String(repoId) })}`,
    ),
  )

/**
 * An issue a panel reads: by its repository's name and its number, and the Forgejo id of the
 * repository the member saw it in, so the server refuses (409 `issue_replaced`) an issue of
 * another repository that took the name since.
 */
export type IssueRef = {
  readonly owner: string
  readonly repo: string
  readonly repoId: number
  readonly number: number
}

const issueQuery = (issue: IssueRef) =>
  new URLSearchParams({
    org: issue.owner,
    repo: issue.repo,
    repoId: String(issue.repoId),
    number: String(issue.number),
  })

export const fetchCardDetail = async (issue: IssueRef): Promise<CardDetail> =>
  decodeCardDetail(await requestJson(`/api/board/issue?${issueQuery(issue)}`))

export const fetchCardPullRequests = async (issue: IssueRef): Promise<CardPullRequests> =>
  decodeCardPullRequests(await requestJson(`/api/board/issue-pulls?${issueQuery(issue)}`))

export const fetchPlan = (org: string, board = DEFAULT_BOARD_ID): Promise<Plan> =>
  sentRead(async () =>
    decodePlan(await requestJson(`/api/plan?${new URLSearchParams({ org, board })}`)),
  )

export const placeIssue = (request: PlaceIssueRequest): Promise<PlanResult> =>
  postWrite("/api/plan/place", request, decodePlanResult)

export const setPoints = (request: SetPointsRequest): Promise<PlanResult> =>
  postWrite("/api/plan/points", request, decodePlanResult)

export const createSprint = async (request: CreateSprintRequest): Promise<Sprint> =>
  (await decodeSprintResult(await postJson("/api/sprints", request))).sprint

export const updateSprint = async (request: UpdateSprintRequest): Promise<Sprint> =>
  (await decodeSprintResult(await postJson("/api/sprints/update", request))).sprint

export const startSprint = async (request: SprintVersionRequest): Promise<Sprint> =>
  (await decodeSprintResult(await postJson("/api/sprints/start", request))).sprint

export const deleteSprint = (request: SprintVersionRequest): Promise<SprintDeleted> =>
  postWrite("/api/sprints/delete", request, decodeSprintDeleted)

export const closeSprint = (request: CloseSprintRequest): Promise<CloseSprintResult> =>
  postWrite("/api/sprints/close", request, decodeCloseSprintResult)

/** A board's open sprints and its latest closed ones with their totals. */
/** A board's sprints and history, dated as a plan is, which tells a close from a deletion. */
export const fetchSprints = (org: string, board: string): Promise<BoardSprintList> =>
  sentRead(async () =>
    decodeBoardSprintList(await requestJson(`/api/sprints?${new URLSearchParams({ org, board })}`)),
  )

/**
 * The organization's open epics and those closed within the Done window, with their issues, dated
 * by when the read was sent (`sentRead`).
 */
export const fetchEpics = (org: string): Promise<Epics> =>
  sentRead(async () => decodeEpics(await requestJson(`/api/epics?${new URLSearchParams({ org })}`)))

/** The organization's open epics by title, which an epic picker offers. */
export const fetchOpenEpics = async (org: string): Promise<OpenEpics> =>
  decodeOpenEpics(await requestJson(`/api/epics/open?${new URLSearchParams({ org })}`))

export const createEpic = async (request: CreateEpicRequest): Promise<EpicResult["epic"]> =>
  (await decodeEpicResult(await postJson("/api/epics", request))).epic

export const updateEpic = async (request: UpdateEpicRequest): Promise<EpicResult["epic"]> =>
  (await decodeEpicResult(await postJson("/api/epics/update", request))).epic

export const deleteEpic = async (request: DeleteEpicRequest): Promise<void> => {
  await postJson("/api/epics/delete", request)
}

/** Adds an issue to an epic, or takes it out of its epic with `epic: null`. */
export const setEpic = (request: SetEpicRequest): Promise<PlanResult> =>
  postWrite("/api/plan/epic", request, decodePlanResult)

const decodeSearchResults = Schema.decodeUnknownPromise(SearchResults)
const decodeInstance = Schema.decodeUnknownPromise(Instance)

/** The issues and pull requests matching `q`, dated by when the read was sent (`sentRead`). */
export const fetchSearch = (q: string, signal?: AbortSignal): Promise<SearchResults> =>
  sentRead(async () =>
    decodeSearchResults(
      await requestJson(
        `/api/search?${new URLSearchParams({ q })}`,
        signal === undefined ? {} : { signal },
      ),
    ),
  )

export const fetchInstance = async (): Promise<Instance> =>
  decodeInstance(await requestJson("/api/instance"))

export const signOut = async (): Promise<void> => {
  const response = await fetch("/auth/logout", { method: "POST" })
  if (!response.ok) {
    throw new RequestFailed(
      `Sign-out failed with HTTP ${response.status}`,
      response.status,
      undefined,
    )
  }
}

// Insights and activity.

const decodeInsights = Schema.decodeUnknownPromise(Insights)
const decodeActivity = Schema.decodeUnknownPromise(Activity)

/** The browser's IANA time zone, which buckets weeks and hours on the server. */
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/**
 * The insights of `repos`, narrowed to the person whose login is `user` unless it is null, dated by
 * when the read was sent (`sentRead`).
 */
export const fetchInsights = (
  org: string,
  repos: ReadonlyArray<string>,
  days: InsightDays,
  tz: string,
  user: string | null,
): Promise<Insights> =>
  sentRead(async () =>
    decodeInsights(
      await requestJson(
        `/api/insights?${new URLSearchParams({
          org,
          repos: repos.join(","),
          days: String(days),
          tz,
          ...(user === null ? {} : { user }),
        })}`,
      ),
    ),
  )

export const fetchActivity = async (tz: string): Promise<Activity> =>
  decodeActivity(await requestJson(`/api/activity?${new URLSearchParams({ tz })}`))
