import { type QueryClient, replaceEqualDeep } from "@tanstack/react-query"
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
  type OrgRepo,
  OrgRepos,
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
import { type NamedRepo, namedIn, namesRepositories, REQUEST_NAMES } from "./answer-names.ts"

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

/**
 * A decoder of an answer that names no repository by its Forgejo id (`namesRepositories`), or names
 * it only by the request's name (`REQUEST_NAMES`). Any other is heard as it comes (`heardRead`,
 * `heardWrite`), never decoded alone, so none escapes the name claims.
 */
const decodes = <S extends Schema.Decoder<unknown>>(schema: S) => {
  if (namesRepositories(schema) && !REQUEST_NAMES.has(schema)) {
    throw new Error("An answer that names repositories is heard (heardRead, heardWrite)")
  }
  return Schema.decodeUnknownPromise(schema)
}

const decodeUser = decodes(User)
const decodeOrgs = decodes(Schema.Array(Org))
const decodeBoardList = decodes(BoardList)
const decodeSavedBoardResult = decodes(SavedBoardResult)
const decodeOpenEpics = decodes(OpenEpics)
const decodeEpicResult = decodes(EpicResult)
const decodeIssueOptions = decodes(IssueOptions)
const decodeCardDetail = decodes(CardDetail)
const decodeAddCommentResult = decodes(AddCommentResult)
const decodeSprintResult = decodes(SprintResult)
const decodeBoardSprintList = decodes(BoardSprintList)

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

/** The member's dashboard, heard by the session of `client` (`heardRead`). */
export const fetchDashboard = (client: QueryClient): Promise<Dashboard> =>
  readHeard(client, Dashboard, "/api/dashboard")

export const fetchOrgs = async (): Promise<ReadonlyArray<Org>> =>
  decodeOrgs(await requestJson("/api/orgs"))

/** The organization's repository listing, heard by the session of `client` (`heardRead`). */
export const fetchOrgRepos = (client: QueryClient, org: string): Promise<ReadonlyArray<OrgRepo>> =>
  readHeard(client, OrgRepos, `/api/orgs/${encodeURIComponent(org)}/repos`)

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

/**
 * What one answer said of which repository has each name: each repository it names, by its
 * `owner/name` and Forgejo id (`namedIn`), said `at`, on the clock that dates reads, and of a write's
 * answer the organization its request named (`writtenIn`), in which an issue it names under another
 * organization's name, as after a transfer, has no name (`keepNameOwners`).
 */
export type HeardNames = {
  readonly named: ReadonlyArray<NamedRepo>
  readonly at: number
  readonly writtenIn: string | null
}

// What the session of each query client does with what an answer says of names (`hearNames`).
const hearers = new WeakMap<QueryClient, (heard: HeardNames) => void>()

/** Has the session of `client` take what each answer it hears says of names with `hear`. */
export const hearNames = (client: QueryClient, hear: (heard: HeardNames) => void) => {
  hearers.set(client, hear)
}

const hear = <A extends object>(
  client: QueryClient,
  schema: Schema.Decoder<A>,
  answer: A,
  at: number,
  writtenIn: string | null,
) => {
  const named = namedIn(schema, answer)
  if (named.length > 0) hearers.get(client)?.({ named, at, writtenIn })
  return answer
}

/**
 * `read`'s answer, of `schema`, dated as `sentRead` dates it, whose repositories (`namedIn`) the
 * session of `client` takes as of when the read was sent, as the answer comes, whatever the page
 * does with it then: the one way the page takes in a read's answer that names repositories, so
 * none escapes the name claims (`keepNameOwners`), a read past the cache's included.
 */
export const heardRead = async <A extends object>(
  client: QueryClient,
  schema: Schema.Decoder<A>,
  read: () => Promise<A>,
): Promise<A> => {
  const answer = await sentRead(read)
  return hear(client, schema, answer, readTimes.get(answer)?.sentAt ?? readClock(), null)
}

/**
 * `write`'s answer, of `schema`, to a request that named the organization `org`, dated as
 * `sentWrite` dates it, whose repositories (`namedIn`) the session of `client` takes as of when it
 * came: the one way the page takes in a write's answer that names repositories (`heardRead`).
 */
export const heardWrite = async <A extends object>(
  client: QueryClient,
  org: string,
  schema: Schema.Decoder<A>,
  write: () => Promise<A>,
): Promise<A> => {
  const answer = await sentWrite(write)
  return hear(client, schema, answer, answerTimes.get(answer) ?? readClock(), org)
}

/** The answer to a read of `path`, of `schema`, heard by the session of `client` (`heardRead`). */
const readHeard = <A extends object>(
  client: QueryClient,
  schema: Schema.Decoder<A>,
  path: string,
  init?: RequestInit,
) =>
  heardRead(client, schema, async () =>
    Schema.decodeUnknownPromise(schema)(await requestJson(path, init)),
  )

/** `copy`, `answer` with more fields, dated as `answer` came (`answeredAt`). */
export const keepAnswerTime = <A extends object>(answer: object, copy: A): A => {
  const at = answerTimes.get(answer)
  if (at !== undefined) answerTimes.set(copy, at)
  return copy
}

/** The board `board` of `org`, heard by the session of `client` (`heardRead`). */
export const fetchBoard = (
  client: QueryClient,
  org: string,
  board = DEFAULT_BOARD_ID,
): Promise<Board> => readHeard(client, Board, `/api/board?${new URLSearchParams({ org, board })}`)

export const fetchBoards = async (org: string): Promise<BoardList> =>
  decodeBoardList(await requestJson(`/api/boards?${new URLSearchParams({ org })}`))

const postJson = (path: string, body: unknown) =>
  requestJson(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

/**
 * A write's answer, of `schema`, to the request `body` of the organization it names, heard by the
 * session of `client` (`heardWrite`).
 */
const postHeard = <A extends object>(
  client: QueryClient,
  path: string,
  body: { readonly org: string },
  schema: Schema.Decoder<A>,
) =>
  heardWrite(client, body.org, schema, async () =>
    Schema.decodeUnknownPromise(schema)(await postJson(path, body)),
  )

export const createBoard = async (request: CreateBoardRequest): Promise<SavedBoard> =>
  (await decodeSavedBoardResult(await postJson("/api/boards", request))).board

export const updateBoard = async (request: UpdateBoardRequest): Promise<SavedBoard> =>
  (await decodeSavedBoardResult(await postJson("/api/boards/update", request))).board

export const deleteBoard = async (request: DeleteBoardRequest): Promise<void> => {
  await postJson("/api/boards/delete", request)
}

export const moveCard = (client: QueryClient, move: MoveCardRequest): Promise<MoveCardResult> =>
  postHeard(client, "/api/board/move", move, MoveCardResult)

export const createCard = (
  client: QueryClient,
  request: CreateCardRequest,
): Promise<CreateCardResult> => postHeard(client, "/api/board/issues", request, CreateCardResult)

export const setAssignee = (
  client: QueryClient,
  request: SetAssigneeRequest,
): Promise<CardUpdateResult> => postHeard(client, "/api/board/assignees", request, CardUpdateResult)

export const setLabel = (
  client: QueryClient,
  request: SetLabelRequest,
): Promise<CardUpdateResult> => postHeard(client, "/api/board/labels", request, CardUpdateResult)

export const setMilestone = (
  client: QueryClient,
  request: SetMilestoneRequest,
): Promise<CardUpdateResult> => postHeard(client, "/api/board/milestone", request, CardUpdateResult)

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

/** An issue's description and comments, which name its repository as the request did. */
export const fetchCardDetail = async (issue: IssueRef): Promise<CardDetail> =>
  decodeCardDetail(await requestJson(`/api/board/issue?${issueQuery(issue)}`))

/** The pull requests that reference an issue, heard by the session of `client` (`heardRead`). */
export const fetchCardPullRequests = (
  client: QueryClient,
  issue: IssueRef,
): Promise<CardPullRequests> =>
  readHeard(client, CardPullRequests, `/api/board/issue-pulls?${issueQuery(issue)}`)

/** The plan of the board `board` of `org`, heard by the session of `client` (`heardRead`). */
export const fetchPlan = (
  client: QueryClient,
  org: string,
  board = DEFAULT_BOARD_ID,
): Promise<Plan> => readHeard(client, Plan, `/api/plan?${new URLSearchParams({ org, board })}`)

/** The reads of a board and of its plan, heard by the session of `client` (`heardRead`). */
export const boardReads = (client: QueryClient) => ({
  board: (org: string, board: string) => fetchBoard(client, org, board),
  plan: (org: string, board: string) => fetchPlan(client, org, board),
})

export const placeIssue = (client: QueryClient, request: PlaceIssueRequest): Promise<PlanResult> =>
  postHeard(client, "/api/plan/place", request, PlanResult)

export const setPoints = (client: QueryClient, request: SetPointsRequest): Promise<PlanResult> =>
  postHeard(client, "/api/plan/points", request, PlanResult)

export const createSprint = async (request: CreateSprintRequest): Promise<Sprint> =>
  (await decodeSprintResult(await postJson("/api/sprints", request))).sprint

export const updateSprint = async (request: UpdateSprintRequest): Promise<Sprint> =>
  (await decodeSprintResult(await postJson("/api/sprints/update", request))).sprint

export const startSprint = async (request: SprintVersionRequest): Promise<Sprint> =>
  (await decodeSprintResult(await postJson("/api/sprints/start", request))).sprint

export const deleteSprint = (
  client: QueryClient,
  request: SprintVersionRequest,
): Promise<SprintDeleted> => postHeard(client, "/api/sprints/delete", request, SprintDeleted)

export const closeSprint = (
  client: QueryClient,
  request: CloseSprintRequest,
): Promise<CloseSprintResult> => postHeard(client, "/api/sprints/close", request, CloseSprintResult)

/** A board's open sprints and its latest closed ones with their totals. */
/** A board's sprints and history, dated as a plan is, which tells a close from a deletion. */
export const fetchSprints = (org: string, board: string): Promise<BoardSprintList> =>
  sentRead(async () =>
    decodeBoardSprintList(await requestJson(`/api/sprints?${new URLSearchParams({ org, board })}`)),
  )

/**
 * The organization's open epics and those closed within the Done window, with their issues, heard
 * by the session of `client` (`heardRead`).
 */
export const fetchEpics = (client: QueryClient, org: string): Promise<Epics> =>
  readHeard(client, Epics, `/api/epics?${new URLSearchParams({ org })}`)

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
export const setEpic = (client: QueryClient, request: SetEpicRequest): Promise<PlanResult> =>
  postHeard(client, "/api/plan/epic", request, PlanResult)

const decodeInstance = decodes(Instance)

/** The issues and pull requests matching `q`, heard by the session of `client` (`heardRead`). */
export const fetchSearch = (
  client: QueryClient,
  q: string,
  signal?: AbortSignal,
): Promise<SearchResults> =>
  readHeard(
    client,
    SearchResults,
    `/api/search?${new URLSearchParams({ q })}`,
    signal === undefined ? {} : { signal },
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

const decodeActivity = decodes(Activity)

/** The browser's IANA time zone, which buckets weeks and hours on the server. */
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/**
 * The insights of `repos`, narrowed to the person whose login is `user` unless it is null, heard by
 * the session of `client` (`heardRead`).
 */
export const fetchInsights = (
  client: QueryClient,
  org: string,
  repos: ReadonlyArray<string>,
  days: InsightDays,
  tz: string,
  user: string | null,
): Promise<Insights> =>
  readHeard(
    client,
    Insights,
    `/api/insights?${new URLSearchParams({
      org,
      repos: repos.join(","),
      days: String(days),
      tz,
      ...(user === null ? {} : { user }),
    })}`,
  )

export const fetchActivity = async (tz: string): Promise<Activity> =>
  decodeActivity(await requestJson(`/api/activity?${new URLSearchParams({ tz })}`))
