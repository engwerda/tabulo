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
import { type NamedRepo, namedIn, namesRepositories } from "./answer-names.ts"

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
 * A write of the member's that the page did not send when its turn came, since it knew the server
 * would not save it as the member made it: beside a write not saved or an issue never created,
 * after a move of its card not saved, or of a sprint at a version the server passed.
 */
export class NotSent extends Error {}

/**
 * Whether a write of the member's that failed with `error` may have been saved: it was sent, and
 * its answer does not say the server refused it (`failedRequestAs`). One not sent (`NotSent`) was
 * not. The one rule for a failed write's notice, its Retry, and its end, which the member's later
 * writes rest on (`endedAs`, `placementOutcome`).
 */
export const mayHaveSaved = (error: Error) =>
  !(error instanceof NotSent) && failedRequestAs(error) === "unknown"

/**
 * A decoder of an answer that names no repository by its Forgejo id (`namesRepositories`). Any
 * other is heard as it comes (`heardRead`, `heardWrite`), never decoded alone, so none escapes the
 * name claims.
 */
const decodes = <S extends Schema.Decoder<unknown>>(schema: S) => {
  if (namesRepositories(schema)) {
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
const decodeSprintResult = decodes(SprintResult)
const decodeBoardSprintList = decodes(BoardSprintList)

/**
 * The repository a request names by its `owner/name` and Forgejo id, and the number of the issue
 * it names, if any: the server checks that the name is that repository's, and refuses the request
 * (409 `issue_replaced` or `repo_replaced`) once another repository has it.
 */
export type AskedRepo = NamedRepo & { readonly number: number | null }

/**
 * The repository the request `fields`, a request's body or query, names by its organization, name,
 * and Forgejo id (`AskedRepo`); none for a request that names no repository by its id.
 */
export const askedIn = (fields: object): AskedRepo | null => {
  const { org, repo, repoId, number } = fields as Record<string, unknown>
  if (repoId === undefined) return null
  if (typeof org !== "string" || typeof repo !== "string") {
    throw new Error("A request that names a repository by its id names its organization and name")
  }
  return {
    repo: `${org}/${repo}`,
    repoId: Number(repoId),
    number: number === undefined ? null : Number(number),
  }
}

/** The fields of the query of `path`. */
const queryOf = (path: string) => {
  const start = path.indexOf("?")
  return start < 0 ? {} : Object.fromEntries(new URLSearchParams(path.slice(start + 1)))
}

const postInit = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const fetchJson = async (path: string, init?: RequestInit): Promise<unknown> => {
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

/** Refuses to send a request that names a repository by its id past the hearing (`heardRead`). */
const unasked = (fields: object) => {
  if (askedIn(fields) !== null) {
    throw new Error("A request that names a repository by its id is heard (heardRead, heardWrite)")
  }
}

/**
 * The answer to a read of `path`, which names no repository by its id: one that does is sent heard
 * (`readHeard`), so the session hears the server's word of the name it names as it comes.
 */
const requestJson = (path: string, init?: RequestInit) => {
  unasked(queryOf(path))
  return fetchJson(path, init)
}

/** The answer to a write of `body` to `path`, which names no repository by its id (`postHeard`). */
const postJson = (path: string, body: object) => {
  unasked(body)
  return fetchJson(path, postInit(body))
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
 * `learnAsked`).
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
 * organization's name, as after a transfer, has no name (`keepNameOwners`). `sentAt` is when its
 * request was sent, a read's `at`: the server read the names at some moment after then, so only a
 * refusal that came before then no longer holds against them (`learnHeld`).
 */
export type HeardNames = {
  readonly named: ReadonlyArray<NamedRepo>
  readonly at: number
  readonly sentAt: number
  readonly writtenIn: string | null
}

/**
 * What the server said of the name a request named its repository by (`AskedRepo`), `at` on the
 * clock that dates reads: that another repository has it now (`refused`, the server's words), as of
 * when that refusal came; or, by its answer (`refused` null), that the server took the repository
 * by it, which it checks of every read and write that names a repository by its name and id, as of
 * when the request was sent, which a refusal that came before then no longer holds against
 * (`learnHeld`).
 */
export type HeardAsked = {
  readonly asked: AskedRepo
  readonly refused: string | null
  readonly at: number
}

/** What the session of a query client does with what each answer it hears says of names. */
export type Hearing = {
  /** What an answer's repositories say of which repository has each name (`HeardNames`). */
  readonly names: (heard: HeardNames) => void
  /** What the server said of the name a request named its repository by (`HeardAsked`). */
  readonly asked: (heard: HeardAsked) => void
}

// What the session of each query client does with what an answer says of names (`hearNames`).
const hearers = new WeakMap<QueryClient, Hearing>()

/** Has the session of `client` take what each answer it hears says of names with `hearing`. */
export const hearNames = (client: QueryClient, hearing: Hearing) => {
  hearers.set(client, hearing)
}

const hear = <A extends object>(
  client: QueryClient,
  schema: Schema.Decoder<A>,
  answer: A,
  at: number,
  sentAt: number,
  writtenIn: string | null,
) => {
  const named = namedIn(schema, answer)
  if (named.length > 0) hearers.get(client)?.names({ named, at, sentAt, writtenIn })
  return answer
}

/** Whether `error` is the server's 409 `issue_replaced` or `repo_replaced`: a gateway's is not. */
const nameTaken = (error: unknown): error is RequestFailed =>
  error instanceof RequestFailed &&
  error.status === 409 &&
  (error.code === "issue_replaced" || error.code === "repo_replaced")

// What each failure the session heard as the server's refusal of a name asked (`refusal`).
const refusedAsks = new WeakMap<object, AskedRepo>()

/**
 * `error`, a request's failure, which the session of `client` hears as it comes when it is the
 * server's refusal of the name the request named its repository by, `asked`, as another
 * repository's (`HeardAsked`), dated as it came.
 */
const refusal = (client: QueryClient, asked: AskedRepo | null, error: unknown) => {
  if (asked !== null && nameTaken(error)) {
    refusedAsks.set(error, asked)
    hearers.get(client)?.asked({ asked, refused: error.message, at: readClock() })
  }
  return error
}

/**
 * What the request that failed with `error` asked (`AskedRepo`), when the session heard that
 * failure as the server's refusal of the name it named its repository by (`heardRead`,
 * `heardWrite`); undefined for any other failure.
 */
export const refusedAsk = (error: unknown): AskedRepo | undefined =>
  typeof error === "object" && error !== null ? refusedAsks.get(error) : undefined

/**
 * `read`'s answer, of `schema`, dated as `sentRead` dates it, whose repositories (`namedIn`) the
 * session of `client` takes as of when the read was sent, as the answer comes, whatever the page
 * does with it then: the one way the page takes in a read's answer that names repositories, so
 * none escapes the name claims (`keepNameOwners`), a read past the cache's included. A read that
 * names a repository by its name and id, `asked`, tells the session too, as its answer comes, that
 * the server read it by that name, or its refusal that another repository has the name
 * (`HeardAsked`), a read the cache stopped included. A read whose `signal` aborted before its
 * answer is taken in, as a board write's request aborts a board read's (`sendAfterRequests`), is
 * never heard: it rejects with the signal's reason, whenever its answer came.
 */
export const heardRead = async <A extends object>(
  client: QueryClient,
  schema: Schema.Decoder<A>,
  read: () => Promise<A>,
  asked: AskedRepo | null = null,
  signal?: AbortSignal,
): Promise<A> => {
  const answer = await sentRead(read).catch((error: unknown) => {
    throw refusal(client, asked, error)
  })
  signal?.throwIfAborted()
  const at = readTimes.get(answer)?.sentAt ?? readClock()
  if (asked !== null) hearers.get(client)?.asked({ asked, refused: null, at })
  return hear(client, schema, answer, at, at, null)
}

/**
 * `write`'s answer, of `schema`, to a request that named the organization `org`, dated as
 * `sentWrite` dates it, whose repositories (`namedIn`) the session of `client` takes as of when it
 * came: the one way the page takes in a write's answer that names repositories (`heardRead`). A
 * write that names a repository by its name and id, `asked`, tells the session too, as its answer
 * comes, that the server took the repository by that name, as of when the write was sent, or its
 * refusal that another repository has the name (`HeardAsked`).
 */
export const heardWrite = async <A extends object>(
  client: QueryClient,
  org: string,
  schema: Schema.Decoder<A>,
  write: () => Promise<A>,
  asked: AskedRepo | null = null,
): Promise<A> => {
  const sentAt = readClock()
  const answer = await sentWrite(write).catch((error: unknown) => {
    throw refusal(client, asked, error)
  })
  if (asked !== null) hearers.get(client)?.asked({ asked, refused: null, at: sentAt })
  return hear(client, schema, answer, answerTimes.get(answer) ?? readClock(), sentAt, org)
}

/**
 * The answer to a read of `path`, of `schema`, heard by the session of `client` (`heardRead`), of
 * the repository its query names by its name and id, if any (`askedIn`).
 */
const readHeard = <A extends object>(
  client: QueryClient,
  schema: Schema.Decoder<A>,
  path: string,
  init?: RequestInit,
) =>
  heardRead(
    client,
    schema,
    async () => Schema.decodeUnknownPromise(schema)(await fetchJson(path, init)),
    askedIn(queryOf(path)),
    init?.signal ?? undefined,
  )

/** `copy`, `answer` with more fields, dated as `answer` came (`answeredAt`). */
export const keepAnswerTime = <A extends object>(answer: object, copy: A): A => {
  const at = answerTimes.get(answer)
  if (at !== undefined) answerTimes.set(copy, at)
  return copy
}

/**
 * The board `board` of `org`, heard by the session of `client` (`heardRead`) unless `signal` aborts
 * first, as a board write's request aborts it (`sendAfterRequests`).
 */
export const fetchBoard = (
  client: QueryClient,
  org: string,
  board = DEFAULT_BOARD_ID,
  signal?: AbortSignal,
): Promise<Board> =>
  readHeard(client, Board, `/api/board?${new URLSearchParams({ org, board })}`, {
    signal: signal ?? null,
  })

export const fetchBoards = async (org: string): Promise<BoardList> =>
  decodeBoardList(await requestJson(`/api/boards?${new URLSearchParams({ org })}`))

/**
 * A write's answer, of `schema`, to the request `body` of the organization it names, heard by the
 * session of `client` (`heardWrite`), of the repository it names by its name and id, if any
 * (`askedIn`).
 */
const postHeard = <A extends object>(
  client: QueryClient,
  path: string,
  body: { readonly org: string },
  schema: Schema.Decoder<A>,
) =>
  heardWrite(
    client,
    body.org,
    schema,
    async () => Schema.decodeUnknownPromise(schema)(await fetchJson(path, postInit(body))),
    askedIn(body),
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

/** The member's comment, heard by the session of `client` (`heardWrite`). */
export const addComment = (
  client: QueryClient,
  request: AddCommentRequest,
): Promise<AddCommentResult> => postHeard(client, "/api/board/comment", request, AddCommentResult)

export const markNotificationRead = async (id: number): Promise<void> => {
  await postJson("/api/notifications/read", { id } satisfies MarkNotificationReadRequest)
}

/**
 * The options of the repository `repo`, which the server refuses unless it has the id `repoId`,
 * heard by the session of `client` (`heardRead`).
 */
export const fetchIssueOptions = (
  client: QueryClient,
  org: string,
  repo: string,
  repoId: number,
): Promise<IssueOptions> =>
  readHeard(
    client,
    IssueOptions,
    `/api/board/issue-options?${new URLSearchParams({ org, repo, repoId: String(repoId) })}`,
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

/**
 * An issue's description and comments, which name its repository as the request did, heard by the
 * session of `client` (`heardRead`).
 */
export const fetchCardDetail = (client: QueryClient, issue: IssueRef): Promise<CardDetail> =>
  readHeard(client, CardDetail, `/api/board/issue?${issueQuery(issue)}`)

/** The pull requests that reference an issue, heard by the session of `client` (`heardRead`). */
export const fetchCardPullRequests = (
  client: QueryClient,
  issue: IssueRef,
): Promise<CardPullRequests> =>
  readHeard(client, CardPullRequests, `/api/board/issue-pulls?${issueQuery(issue)}`)

/**
 * The plan of the board `board` of `org`, heard by the session of `client` (`heardRead`) unless
 * `signal` aborts first (`fetchBoard`).
 */
export const fetchPlan = (
  client: QueryClient,
  org: string,
  board = DEFAULT_BOARD_ID,
  signal?: AbortSignal,
): Promise<Plan> =>
  readHeard(client, Plan, `/api/plan?${new URLSearchParams({ org, board })}`, {
    signal: signal ?? null,
  })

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
/**
 * A board's sprints and history, dated as a plan is, which tells a close from a deletion; stopped
 * when `signal` aborts (`fetchBoard`).
 */
export const fetchSprints = (
  org: string,
  board: string,
  signal?: AbortSignal,
): Promise<BoardSprintList> =>
  sentRead(async () =>
    decodeBoardSprintList(
      await requestJson(`/api/sprints?${new URLSearchParams({ org, board })}`, {
        signal: signal ?? null,
      }),
    ),
  )

/**
 * The organization's open epics and those closed within the Done window, with their issues, heard
 * by the session of `client` (`heardRead`) unless `signal` aborts first (`fetchBoard`).
 */
export const fetchEpics = (
  client: QueryClient,
  org: string,
  signal?: AbortSignal,
): Promise<Epics> =>
  readHeard(client, Epics, `/api/epics?${new URLSearchParams({ org })}`, { signal: signal ?? null })

/** The organization's open epics by title, which an epic picker offers; stopped as `fetchBoard`. */
export const fetchOpenEpics = async (org: string, signal?: AbortSignal): Promise<OpenEpics> =>
  decodeOpenEpics(
    await requestJson(`/api/epics/open?${new URLSearchParams({ org })}`, {
      signal: signal ?? null,
    }),
  )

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
