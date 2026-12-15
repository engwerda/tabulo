import { Schema, type SchemaAST } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { editCached, orgReads } from "../src/client/board/board-sync.ts"
import { everyBoardFacts, type KnownSprint } from "../src/client/board/projection.ts"
import { type SprintFields, SprintVersionPassed } from "../src/client/board/writes.ts"
import { historyQueryKey, planQueryKey } from "../src/client/plan/plan-view.ts"
import type { Plan, Sprint } from "../src/shared/api.ts"
import * as api from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeForgejoFixtures } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// Every field of the server's answers that names a sprint, what it says of each sprint it names,
// and what the session's store of each board's sprints takes from it (`keepKnownSprints`). The walk
// finds the fields in the schemas the client decodes answers with, so an answer that comes to name a
// sprint fails here until it says what it tells, or why it tells nothing of a board's sprints; and
// each fact a field says has a scenario here that shows the store takes it, and a record the facts
// every reader of a board's sprints takes (`everyBoardFacts`).

/**
 * What a source can say of a sprint it names: that it is open on its board (`open`), so after every
 * sprint of its board the page knew ended before the source was sent, which then took none of its
 * issues over (`outlives`); that it started (`started`), as one that closed did, since only an
 * active sprint closes; that it is planned, so it was answered before the sprint started, and once the page knows by any source that
 * it started, the source's record of it is behind the server's and every sprint the source names
 * active beside it ended (`planned`); that it is its board's active sprint, so every other the page
 * knew started before the source was sent ended (`active`); that its board has none active, so
 * every sprint the page knew started before the source was sent ended (`none`); that it lists every
 * open sprint of the board, so every other the page knew of before it was sent ended (`every`);
 * that it ended (`ended`); its whole record at a version (`record`), which every reader takes
 * once it is the newest the session knows; that the server had it at a version, without the rest
 * of its record, so every record of it at an older version is behind the server's until one at that
 * version or a later one comes (`version`); and that the server has it at a later version than the
 * one a write named, so every record of it at that version or an older one is behind the server's
 * until one at a later version comes (`passed`).
 */
type Fact =
  | "open"
  | "outlives"
  | "started"
  | "planned"
  | "active"
  | "none"
  | "every"
  | "ended"
  | "record"
  | "version"
  | "passed"

/** A plan names the sprint its issue is in, but not the sprint's board. */
const NO_BOARD = "an issue's plan, which names no board"
/** A schema that is part of the answers here, never an answer alone. */
const PART = "a part of the answers"

/** Each field of an answer that names a sprint, by path, and what it says of the sprints it names. */
const SAYS: Record<string, ReadonlyArray<Fact> | typeof NO_BOARD | typeof PART> = {
  // The board's active sprint, or that it has none; never a planned one.
  "Board.sprint": ["open", "outlives", "started", "active", "none", "record"],
  "Board.cards[].plan.sprint": NO_BOARD,
  // Every open sprint of the board, of one statement, and its active one or that it has none.
  "Plan.sprints": ["open", "outlives", "started", "planned", "active", "none", "every", "record"],
  "Plan.items[].plan.sprint": NO_BOARD,
  // Other boards' open sprints that its issues are in, each on its own board, of one statement:
  // never every one of a board, nor that one has none active, but its active one when it names one
  // so. No days, so no record, but the version the server had.
  "Plan.otherSprints": ["open", "outlives", "started", "planned", "active", "version"],
  "BoardSprintList.sprints": [
    "open",
    "outlives",
    "started",
    "planned",
    "active",
    "none",
    "every",
    "record",
  ],
  // A sprint closes only while active (`sprint-close-2.sql`), so a closed one started.
  "BoardSprintList.closed[]": ["started", "ended", "record"],
  // A sprint write's answer: the sprint as saved, its board's active sprint once it is active.
  "SprintResult.sprint": ["open", "outlives", "started", "planned", "active", "record"],
  "SprintDeleted.returned[].plan.sprint": NO_BOARD,
  // A saved close, of a sprint that was active, closed at the version the close gave it.
  "CloseSprintResult.sprint": ["started", "ended", "record"],
  "CloseSprintResult.moved[].plan.sprint": NO_BOARD,
  // The sprint a new issue joined and its state as the write of its plan read it, and the board's
  // active sprint then, of one batch (`PlanStore.create`); null says the board had none once the
  // plan was saved (`orderSaved`), and nothing otherwise, since no write of the plan may have
  // answered.
  "CreateCardResult.card.plan.sprint": ["open", "outlives", "started", "planned", "active"],
  "CreateCardResult.sprintState": ["open", "outlives", "started", "planned", "active"],
  "CreateCardResult.activeSprint": ["open", "outlives", "started", "active", "none"],
  "MoveCardResult.card.plan.sprint": NO_BOARD,
  "CardUpdateResult.card.plan.sprint": NO_BOARD,
  "PlanResult.plan.sprint": NO_BOARD,
  Sprint: PART,
  "CardPlan.sprint": PART,
  "BoardCard.plan.sprint": PART,
  "PlanItem.plan.sprint": PART,
  "MovedIssue.plan.sprint": PART,
  "InList.sprint": PART,
}

/**
 * Each refusal of a write that names a sprint, by the write and the answer's status and code
 * (`errorResponse`), and what it says of that sprint, or why it tells nothing of a board's sprints.
 * A sprint closes only while active, so one that closed started; one that is gone ended, started
 * or not: deleted, or closed and then deleted with its board, which the page tells apart only by
 * the board (`goneEnded`, "what the server answers of a sprint it has none of" below). A change or
 * deletion is refused as changed only once the server has the sprint at another version, or
 * closed, which a close moved on from the open record the write was made from (`sprint-update.sql`,
 * `sprint-delete-2.sql`, `sprintRefusal`), and so is a close into the backlog, which no rollover can
 * refuse (`closeSprint` in `sprints.ts`, `sprint-close-refusal.sql`).
 */
const REFUSED: Record<string, ReadonlyArray<Fact> | string> = {
  "placement 409 sprint_closed": ["started", "ended"],
  "placement 409 sprint_not_found": ["ended"],
  "placement 400 sprint_full": "open, as the plan the placement was made on listed it",
  "sprint write 404 sprint_not_found": ["ended"],
  "sprint update 409 plan_changed": ["passed"],
  "sprint deletion 409 plan_changed": ["passed"],
  "sprint start 409 plan_changed":
    "the board's other active sprint refuses it at the version it named (`sprint-start.sql`)",
  "sprint close into the backlog 409 plan_changed": ["passed"],
  "sprint close with a rollover 409 plan_changed":
    "a rollover that is no planned sprint of the board refuses it at the version it named (`sprint-close-refusal.sql`)",
  "board deletion 409 board_has_sprints": "a planned or active sprint of the board, by no id",
}

/** Whether `ast` is a sprint as an answer names it: a record with a sprint's state. */
const isSprint = (ast: SchemaAST.AST) =>
  ast._tag === "Objects" &&
  ast.propertySignatures.some(
    ({ name, type }) =>
      name === "state" &&
      type._tag === "Union" &&
      type.types.some((each) => each._tag === "Literal" && each.literal === "planned"),
  )

/** Whether a field of this name names a sprint: its id, its state, or the sprint. */
const namesSprint = (name: PropertyKey) =>
  typeof name === "string" && /^sprints?$|Sprints?$|^sprintState$/.test(name)

/** Each path under `path` in `ast` whose value names a sprint, with the schema of that value. */
const sprintFields = (
  ast: SchemaAST.AST,
  path: string,
): ReadonlyArray<readonly [string, SchemaAST.AST]> => {
  if (isSprint(ast)) return [[path, ast]]
  switch (ast._tag) {
    case "Objects":
      return ast.propertySignatures.flatMap(({ name, type }) =>
        namesSprint(name)
          ? [[`${path}.${String(name)}`, type] as const]
          : sprintFields(type, `${path}.${String(name)}`),
      )
    case "Arrays":
      return [...ast.elements, ...ast.rest].flatMap((each) => sprintFields(each, `${path}[]`))
    case "Union":
      return ast.types.flatMap((each) => sprintFields(each, path))
    default:
      return []
  }
}

/** Whether a value of `ast` that names a sprint answers its version. */
const answersVersion = (ast: SchemaAST.AST): boolean => {
  switch (ast._tag) {
    case "Objects":
      return ast.propertySignatures.some(({ name }) => name === "version")
    case "Arrays":
      return [...ast.elements, ...ast.rest].some(answersVersion)
    case "Union":
      return ast.types.some(answersVersion)
    default:
      return false
  }
}

/** Each field of the server's answers that names a sprint, by path, with its schema. */
const answerFields = Object.entries(api).flatMap(([name, value]) =>
  name.endsWith("Request") || !Schema.isSchema(value) ? [] : sprintFields(value.ast, name),
)

describe("the fields of the server's answers that name a sprint", () => {
  it("each say what they tell of a board's sprints, or why they tell nothing", () => {
    const found = answerFields.map(([path]) => path)
    expect([...new Set(found)].sort()).toEqual(Object.keys(SAYS).sort())
  })

  it("each that answers a sprint's version say the facts take it, as a record or a version", () => {
    const versioned = [
      ...new Set(answerFields.flatMap(([path, ast]) => (answersVersion(ast) ? [path] : []))),
    ]
    expect(versioned).toContain("Plan.otherSprints")
    const ignored = versioned.filter((path) => {
      const says = SAYS[path]
      return (
        says !== PART &&
        (typeof says === "string" || !(says?.includes("record") || says?.includes("version")))
      )
    })
    expect(ignored).toEqual([])
  })
})

beforeEach(clearPlanTables)

const API = 11

/**
 * A member of acme whose default board, and the board Other, read api, holding api#1 and api#2,
 * with the default board's planned sprint `s` and Other's planned sprint `elsewhere`, which holds
 * api#1. Answers what someone else does: adds a sprint, moves its days a week on, starts it, closes
 * it into the backlog, deletes it, and puts api#1 in a sprint of Other from the backlog after `from`
 * changes of list, or api#2 in a sprint of a board from the backlog. `holdListing` holds the next
 * listing of api's issues, a read's, until it is released, and `whileReading` runs what someone
 * does while Forgejo answers the next read of a path, before it answers it. `answerOf` is the
 * status and code of the server's answer to a write.
 */
const session = async () => {
  let hold: { readonly reached: () => void; readonly gate: Promise<void> } | undefined
  let during: { readonly path: string; readonly run: () => Promise<unknown> } | undefined
  const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
    const hook = during
    if (hook !== undefined && method === "GET" && path === hook.path) {
      during = undefined
      await hook.run()
      return undefined
    }
    const held = hold
    if (held === undefined || method !== "GET" || path !== "/api/v1/repos/acme/api/issues") {
      return undefined
    }
    hold = undefined
    held.reached()
    await held.gate
    return undefined
  }
  const holdListing = () => {
    const reached = deferred()
    const gate = deferred()
    hold = { reached: reached.resolve, gate: gate.promise }
    return { reached: reached.promise, release: gate.resolve }
  }
  const whileReading = (path: string, run: () => Promise<unknown>) => {
    during = { path, run }
  }
  const forgejo = createFakeForgejo({
    orgs: [
      acme([boardRepo("api", { id: API, issues: [boardIssue("api", 1), boardIssue("api", 2)] })]),
    ],
    intercept,
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  const answerOf = async (path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    const { code } = (await response.json()) as { code?: string }
    return { status: response.status, code }
  }
  const answered = async (path: string, body: object) =>
    (await ok<{ sprint: Sprint }>(path, { org: "acme", ...body })).sprint
  const sprint = (board: string) =>
    answered("/api/sprints", {
      board,
      name: "Sprint",
      startsOn: "2026-11-09",
      endsOn: "2026-11-20",
    })
  const moveOn = (each: Sprint) =>
    answered("/api/sprints/update", {
      sprint: each.id,
      version: each.version,
      name: each.name,
      startsOn: "2026-11-16",
      endsOn: "2026-11-27",
    })
  const start = (planned: Sprint) =>
    answered("/api/sprints/start", { sprint: planned.id, version: planned.version })
  const close = (active: Sprint) =>
    ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: null,
    })
  const remove = (open: Sprint) =>
    ok("/api/sprints/delete", { org: "acme", sprint: open.id, version: open.version })
  const other = (
    await ok<{ board: { id: string } }>("/api/boards", {
      org: "acme",
      name: "Other",
      repos: ["api"],
    })
  ).board.id
  const placeOn = (board: string, number: number, toSprint: number, from: number) =>
    ok("/api/plan/place", {
      org: "acme",
      board,
      repo: "api",
      number,
      repoId: API,
      from: [stay(null, from)],
      toSprint,
      place: { _tag: "End", end: "bottom" },
    })
  const placeInOther = (toSprint: number, from: number) => placeOn(other, 1, toSprint, from)
  /** Puts api#2, in the backlog, in the sprint `toSprint` of `board`. */
  const placeSecond = (board: string, toSprint: number) => placeOn(board, 2, toSprint, 0)
  const s = await sprint("default")
  const elsewhere = await sprint(other)
  await placeInOther(elsewhere.id, 0)
  return {
    client: orgClient(call, cookie),
    other,
    s,
    elsewhere,
    sprint,
    moveOn,
    start,
    close,
    remove,
    placeInOther,
    placeSecond,
    holdListing,
    whileReading,
    ok,
    answerOf,
  }
}

type Setting = Awaited<ReturnType<typeof session>>

/** What the session knows of the sprint `id` of `board`. */
const known = (client: OrgClient, board: string, id: number): KnownSprint | undefined =>
  orgReads(client.queryClient, "acme").knownSprints.get(board)?.sprints.get(id)

/**
 * The record of the sprint `id` in the facts of `board` that every reader of its sprints takes
 * (`everyBoardFacts`): its open sprints, its active one, and the ended ones.
 */
const inFacts = (client: OrgClient, board: string, id: number) => {
  const facts = everyBoardFacts(orgReads(client.queryClient, "acme")).get(board)
  return {
    listed: facts?.sprints.find((each) => each.id === id),
    active: facts?.active?.id === id ? facts.active : undefined,
    behind: facts?.behind.has(id) === true,
    ended: facts?.ended.has(id) === true,
  }
}

const OPEN = { started: null, ended: false }
const STARTED = { started: expect.any(Number), ended: false }
const ENDED = { ended: true }
const CLOSED = { started: expect.any(Number), ended: true }
const GONE = { started: null, ended: true }
const BOTTOM = { _tag: "End", end: "bottom" } as const
const fulfilled = { status: "fulfilled" }

type Read = (client: OrgClient) => Promise<unknown>
const boardRead: Read = (client) => client.readBoard("default")
const planRead: Read = (client) => client.readPlan("default")
const historyRead: Read = (client) => client.readHistory("default")

/** `read` lists `s`, which the store takes open. */
const opensBy =
  (read: Read) =>
  async ({ client, s }: Setting) => {
    await read(client)
    expect(known(client, "default", s.id)).toMatchObject(OPEN)
  }

/** Once someone starts `s`, `read` shows it active, which the store takes started. */
const startsBy =
  (read: Read) =>
  async ({ client, s, start }: Setting) => {
    await start(s)
    await read(client)
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
  }

/**
 * The board's read shows `s` active; someone closes it and starts another, which `read` shows
 * active, so `s` ended.
 */
const replacesBy =
  (read: Read) =>
  async ({ client, s, sprint, start, close }: Setting) => {
    const active = await start(s)
    await client.readBoard("default")
    await close(active)
    await start(await sprint("default"))
    await read(client)
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
    expect(inFacts(client, "default", s.id).ended).toBe(true)
  }

/**
 * The board's read shows `s` active; someone closes it, and `read` shows the board with no active
 * sprint, so `s` ended.
 */
const noneBy =
  (read: Read) =>
  async ({ client, s, start, close }: Setting) => {
    const active = await start(s)
    await client.readBoard("default")
    await close(active)
    await read(client)
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
    expect(inFacts(client, "default", s.id)).toMatchObject({ active: undefined, ended: true })
  }

/** The plan's read lists `s`; someone deletes it, and `read` lists it no more, so it ended. */
const leavesOutBy =
  (read: Read) =>
  async ({ client, s, remove }: Setting) => {
    await client.readPlan("default")
    await remove(s)
    await read(client)
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
  }

/**
 * The default board's sprint `a` is active and `s`, which holds api#2, planned. The page sends a
 * read of Other's plan, whose listing of api waits, so it reads its other sprints later; then
 * `read` lists `a` active and `s` planned. Someone closes `a` and starts `s`, and Other's plan goes
 * on, naming `s` active. It was sent before the page knew `a` started, so only `read` says `a`
 * ended: it listed `s` planned beside it. Its record of `s` is behind the server's, so the facts
 * take `s` active at no version a write may name.
 */
const outlivedBy =
  (read: Read) =>
  async ({ client, other, s, sprint, start, close, placeSecond, holdListing }: Setting) => {
    const a = await start(await sprint("default"))
    await placeSecond("default", s.id)
    const held = holdListing()
    const later = client.readPlan(other)
    await held.reached
    await read(client)
    await close(a)
    await start(s)
    held.release()
    expect((await later).otherSprints).toContainEqual(
      expect.objectContaining({ id: s.id, state: "active" }),
    )
    expect(known(client, "default", a.id)).toMatchObject(ENDED)
    expect(inFacts(client, "default", s.id)).toMatchObject({
      listed: { ...s, state: "active" },
      active: { ...s, state: "active" },
      behind: true,
    })
  }

/**
 * The plan's read lists the default board's sprint `a` active and `s` planned. Someone deletes `a`,
 * then starts `s` and closes it; `ended` is a source sent since that says `s` closed. It says `s`
 * started too, so `a` ended, as the plan listed `s` planned beside it, though no read since names
 * `a`.
 */
const closedAfter =
  (ended: (client: OrgClient, s: Sprint) => Promise<void>) =>
  async ({ client, s, sprint, start, remove, close }: Setting) => {
    const a = await start(await sprint("default"))
    await client.readPlan("default")
    await remove(a)
    await close(await start(s))
    await ended(client, s)
    expect(known(client, "default", s.id)).toMatchObject(CLOSED)
    expect(known(client, "default", a.id)).toMatchObject(ENDED)
    expect(inFacts(client, "default", a.id)).toMatchObject({ active: undefined, ended: true })
  }

/** The member's placement of api#2 into `s`, which the server refuses as closed. */
const placementRefusedClosed = closedAfter(async (client, s) => {
  client.place("default", { key: "acme/api#2", toSprint: s.id, target: BOTTOM })
  expect(await client.step()).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "sprint_closed" },
  })
})

/**
 * The plan's read lists `s` planned; the member puts api#2 in it, someone deletes it, and the
 * server refuses the placement as gone, which says nothing of whether `s` started.
 */
const placementRefusedGone = async ({ client, s, remove }: Setting) => {
  await client.readPlan("default")
  client.place("default", { key: "acme/api#2", toSprint: s.id, target: BOTTOM })
  await remove(s)
  expect(await client.step()).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "sprint_not_found" },
  })
  expect(known(client, "default", s.id)).toMatchObject(GONE)
}

/**
 * The plan's read lists `s` planned at version 1; the member makes `change` of it, someone moves its
 * days, and the server refuses the member's as changed. It has `s` at a later version, so the
 * plan's record of it is behind until History lists it at that one.
 */
const refusedChanged =
  (change: "SprintDelete" | SprintFields) =>
  async ({ client, s, moveOn }: Setting) => {
    await client.readPlan("default")
    client.changeSprint("default", s.id, change)
    const moved = await moveOn(s)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    expect(known(client, "default", s.id)).toMatchObject({ ...OPEN, passed: s.version })
    expect(inFacts(client, "default", s.id)).toMatchObject({ listed: s, behind: true })
    await client.readHistory("default")
    expect(inFacts(client, "default", s.id)).toMatchObject({ listed: moved, behind: false })
  }

/**
 * Someone starts `s`, which the plan's read lists active; the member closes it into the backlog,
 * someone moves its days, and the server refuses the close as changed. With no rollover only the
 * sprint's state or version refuses it, so the server has `s` at a later version, and the plan's
 * record of it is behind until History lists it at that one.
 */
const closeRefusedChanged = async ({ client, s, start, moveOn }: Setting) => {
  const active = await start(s)
  await client.readPlan("default")
  client.changeSprint("default", s.id, { rollover: null })
  const moved = await moveOn(active)
  expect(await client.step()).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "plan_changed" },
  })
  expect(known(client, "default", s.id)).toMatchObject({ ...STARTED, passed: active.version })
  expect(inFacts(client, "default", s.id)).toMatchObject({ listed: active, behind: true })
  await client.readHistory("default")
  expect(inFacts(client, "default", s.id)).toMatchObject({ listed: moved, behind: false })
}

/**
 * The page reads the plan of the board `board` names, which lists its sprint `t`, planned, beside
 * the one `names` names; the member deletes `t`, which the server saves, so the page knows it
 * ended. Then `names` sends a source, the first since, that names one of the board's sprints open,
 * and answers its id: that sprint was open after `t` ended, so no close of it rolled its issues over
 * into `t` (`KnownSprint.openPast`).
 */
const outlivesBy =
  (board: (setting: Setting) => string, names: (setting: Setting) => Promise<number>) =>
  async (setting: Setting) => {
    const { client, sprint } = setting
    const id = board(setting)
    const t = await sprint(id)
    await client.readPlan(id)
    client.changeSprint(id, t.id, "SprintDelete")
    expect(await client.step()).toMatchObject(fulfilled)
    expect(known(client, id, t.id)).toMatchObject(ENDED)
    const open = await names(setting)
    expect(known(client, id, open)?.openPast).toContain(t.id)
  }

const onDefault = () => "default"

/** `read` lists `s`, planned. */
const readsPlanned =
  (read: Read) =>
  async ({ client, s }: Setting) => {
    await read(client)
    return s.id
  }

/**
 * The page reads the default board and its plan, which list its sprints `t` and `s` planned. The
 * member deletes `t`, starts `s`, and adds an issue on the board, which joins `s`, as the board
 * shows it active. Someone adds another sprint and starts it, so the server saves the deletion,
 * refuses the start, and puts the new issue in `s` planned, and its answer names the other sprint
 * active. That answer is the first source since the deletion that names either open, so each was
 * open after `t` ended (`KnownSprint.openPast`).
 */
const createdOutlives = async ({ client, s, sprint, start }: Setting) => {
  const t = await sprint("default")
  await client.readBoard("default")
  await client.readPlan("default")
  client.changeSprint("default", t.id, "SprintDelete")
  client.changeSprint("default", s.id, "SprintStart")
  client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
  const other = await start(await sprint("default"))
  expect(await client.step()).toMatchObject(fulfilled)
  expect(known(client, "default", t.id)).toMatchObject(ENDED)
  expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  expect(await client.step()).toMatchObject({
    status: "fulfilled",
    value: {
      card: { plan: { sprint: s.id } },
      sprintState: "planned",
      activeSprint: { id: other.id },
    },
  })
  expect(known(client, "default", s.id)?.openPast).toContain(t.id)
  expect(known(client, "default", other.id)?.openPast).toContain(t.id)
}

/**
 * Each fact each field says, by path, and a scenario that shows the store takes it; a record, as
 * the newest version the session knows, also in the facts every reader takes.
 */
const SCENARIOS: Record<string, Partial<Record<Fact, (setting: Setting) => Promise<void>>>> = {
  "Board.sprint": {
    open: startsBy(boardRead),
    // Someone starts `s`, which the board's read shows active.
    outlives: outlivesBy(onDefault, async ({ client, s, start }) => {
      await start(s)
      await client.readBoard("default")
      return s.id
    }),
    started: startsBy(boardRead),
    active: replacesBy(boardRead),
    none: noneBy(boardRead),
    // The plan read lists `s` active; someone moves its days, and the board's read shows that.
    record: async ({ client, s, start, moveOn }) => {
      const active = await start(s)
      await client.readPlan("default")
      const moved = await moveOn(active)
      await client.readBoard("default")
      expect(known(client, "default", s.id)?.sprint).toEqual(moved)
      expect(inFacts(client, "default", s.id)).toMatchObject({ listed: moved, active: moved })
      expect(client.views().plans.get("default")?.sprints).toContainEqual(moved)
    },
  },
  "Plan.sprints": {
    open: opensBy(planRead),
    outlives: outlivesBy(onDefault, readsPlanned(planRead)),
    started: startsBy(planRead),
    planned: outlivedBy(planRead),
    active: replacesBy(planRead),
    none: noneBy(planRead),
    every: leavesOutBy(planRead),
    // The board's read shows `s` active; someone moves its days, and the plan's read lists that.
    record: async ({ client, s, start, moveOn }) => {
      const active = await start(s)
      await client.readBoard("default")
      const moved = await moveOn(active)
      await client.readPlan("default")
      expect(known(client, "default", s.id)?.sprint).toEqual(moved)
      expect(inFacts(client, "default", s.id)).toMatchObject({ listed: moved, active: moved })
      expect(client.views().boards.get("default")?.sprint).toEqual(moved)
    },
  },
  "Plan.otherSprints": {
    open: async ({ client, other, elsewhere }) => {
      await client.readPlan("default")
      expect(known(client, other, elsewhere.id)).toMatchObject(OPEN)
    },
    // The default board's plan names Other's `elsewhere` planned.
    outlives: outlivesBy(
      ({ other }) => other,
      async ({ client, elsewhere }) => {
        expect((await client.readPlan("default")).otherSprints).toMatchObject([
          { id: elsewhere.id, state: "planned" },
        ])
        return elsewhere.id
      },
    ),
    started: async ({ client, other, elsewhere, start }) => {
      await start(elsewhere)
      await client.readPlan("default")
      expect(known(client, other, elsewhere.id)).toMatchObject(STARTED)
    },
    // Other's sprint `beside` is active, holding api#2. The page sends a read of Other's board,
    // whose listing of api waits; then the default plan's read names `elsewhere` planned and
    // `beside` active. Someone closes `beside` and starts `elsewhere`, which Other's board read
    // then shows active, so `beside` ended, though that read was sent before the page knew it
    // started.
    planned: async ({
      client,
      other,
      elsewhere,
      sprint,
      start,
      close,
      placeSecond,
      holdListing,
    }) => {
      const beside = await start(await sprint(other))
      await placeSecond(other, beside.id)
      const held = holdListing()
      const later = client.readBoard(other)
      await held.reached
      expect((await client.readPlan("default")).otherSprints).toMatchObject([
        { id: elsewhere.id, board: other, state: "planned" },
        { id: beside.id, board: other, state: "active" },
      ])
      await close(beside)
      await start(elsewhere)
      held.release()
      expect((await later).sprint?.id).toBe(elsewhere.id)
      expect(known(client, other, beside.id)).toMatchObject(ENDED)
      expect(inFacts(client, other, elsewhere.id).active).toMatchObject({ state: "active" })
    },
    // Other's plan read lists `elsewhere` at its first version; someone moves its days, and the
    // default plan's read names it at the second, so every record of the first is behind the
    // server's: the member's deletion at it is not sent, and Other's plan reads again.
    version: async ({ client, other, elsewhere, moveOn }) => {
      await client.readPlan(other)
      await moveOn(elsewhere)
      expect((await client.readPlan("default")).otherSprints).toMatchObject([
        { id: elsewhere.id, board: other, version: elsewhere.version + 1 },
      ])
      expect(known(client, other, elsewhere.id)).toMatchObject({
        ...OPEN,
        sprint: elsewhere,
        passed: elsewhere.version,
      })
      expect(inFacts(client, other, elsewhere.id)).toMatchObject({
        listed: elsewhere,
        behind: true,
      })
      expect(client.queryClient.getQueryState(planQueryKey("acme", other))?.isInvalidated).toBe(
        true,
      )
      client.changeSprint(other, elsewhere.id, "SprintDelete")
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: expect.any(SprintVersionPassed),
      })
      await client.readPlan(other)
      expect(inFacts(client, other, elsewhere.id)).toMatchObject({
        listed: { version: elsewhere.version + 1 },
        behind: false,
      })
    },
    // Other's plan read shows `elsewhere` active; someone closes it, puts api#1 in another of
    // Other's sprints, and starts that, which the default plan's read names active.
    active: async ({ client, other, elsewhere, sprint, start, close, placeInOther }) => {
      const active = await start(elsewhere)
      await client.readPlan(other)
      await close(active)
      const next = await sprint(other)
      await placeInOther(next.id, 2)
      await start(next)
      expect((await client.readPlan("default")).otherSprints).toMatchObject([
        { id: next.id, board: other, state: "active" },
      ])
      expect(known(client, other, elsewhere.id)).toMatchObject(ENDED)
      expect(inFacts(client, other, elsewhere.id).ended).toBe(true)
    },
  },
  "BoardSprintList.sprints": {
    open: opensBy(historyRead),
    outlives: outlivesBy(onDefault, readsPlanned(historyRead)),
    started: startsBy(historyRead),
    planned: outlivedBy(historyRead),
    active: replacesBy(historyRead),
    none: noneBy(historyRead),
    every: leavesOutBy(historyRead),
    // The plan's read lists `s` planned; someone moves its days, and History lists that.
    record: async ({ client, s, moveOn }) => {
      await client.readPlan("default")
      const moved = await moveOn(s)
      await client.readHistory("default")
      expect(known(client, "default", s.id)?.sprint).toEqual(moved)
      expect(inFacts(client, "default", s.id).listed).toEqual(moved)
      expect(client.views().plans.get("default")?.sprints).toEqual([moved])
    },
  },
  "BoardSprintList.closed[]": {
    started: closedAfter(async (client) => {
      await client.readHistory("default")
    }),
    ended: async ({ client, s, start, close }) => {
      await client.readPlan("default")
      await close(await start(s))
      await client.readHistory("default")
      expect(known(client, "default", s.id)).toMatchObject(ENDED)
    },
    record: async ({ client, s, start, close }) => {
      await close(await start(s))
      const { closed } = await client.readHistory("default")
      expect(known(client, "default", s.id)?.sprint).toEqual(closed[0])
      expect(inFacts(client, "default", s.id)).toMatchObject({ listed: undefined, ended: true })
    },
  },
  "SprintResult.sprint": {
    // The member adds a sprint, which the answer has planned; someone puts api#2 in it and starts
    // it, which Other's plan read names active, so the answer's record of it is behind.
    planned: async ({ client, other, start, placeSecond }) => {
      await client.readPlan("default")
      client.addSprint("default", { name: "Added", startsOn: "2026-11-23", endsOn: "2026-12-04" })
      expect(await client.step()).toMatchObject(fulfilled)
      const [id] = client.addedSprints("default")
      const added = id === undefined ? undefined : known(client, "default", id)?.sprint
      if (added == null) throw new Error("the add was not saved")
      await placeSecond("default", added.id)
      await start(added)
      await client.readPlan(other)
      expect(inFacts(client, "default", added.id)).toMatchObject({
        listed: { ...added, state: "active" },
        behind: true,
      })
    },
    open: async ({ client }) => {
      await client.readPlan("default")
      client.addSprint("default", { name: "Added", startsOn: "2026-11-23", endsOn: "2026-12-04" })
      expect(await client.step()).toMatchObject(fulfilled)
      const [added] = client.addedSprints("default")
      expect(added === undefined ? undefined : known(client, "default", added)).toMatchObject(OPEN)
    },
    // The member moves the days of `s`, which the answer has planned.
    outlives: outlivesBy(onDefault, async ({ client, s }) => {
      client.changeSprint("default", s.id, {
        name: s.name,
        startsOn: "2026-11-16",
        endsOn: "2026-11-27",
      })
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { state: "planned" },
      })
      return s.id
    }),
    started: async ({ client, s }) => {
      await client.readPlan("default")
      client.changeSprint("default", s.id, "SprintStart")
      expect(await client.step()).toMatchObject(fulfilled)
      expect(known(client, "default", s.id)).toMatchObject(STARTED)
    },
    // The plan's read lists another sprint active; the member starts `s`, which the server takes
    // once someone closed that one.
    active: async ({ client, s, sprint, start, close }) => {
      const before = await start(await sprint("default"))
      await client.readPlan("default")
      client.changeSprint("default", s.id, "SprintStart")
      await close(before)
      expect(await client.step()).toMatchObject(fulfilled)
      expect(known(client, "default", before.id)).toMatchObject(ENDED)
      expect(inFacts(client, "default", s.id).active).toMatchObject({ state: "active" })
    },
    record: async ({ client, s }) => {
      await client.readPlan("default")
      client.changeSprint("default", s.id, {
        name: s.name,
        startsOn: "2026-11-16",
        endsOn: "2026-11-27",
      })
      expect(await client.step()).toMatchObject(fulfilled)
      const saved = known(client, "default", s.id)?.sprint
      expect(saved).toMatchObject({ version: s.version + 1, startsOn: "2026-11-16" })
      expect(inFacts(client, "default", s.id).listed).toEqual(saved)
    },
  },
  "CloseSprintResult.sprint": {
    // Someone starts `s`, which the plan's read lists active; the member closes it.
    started: async ({ client, s, start }) => {
      await start(s)
      await client.readPlan("default")
      client.changeSprint("default", s.id, { rollover: null })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(known(client, "default", s.id)).toMatchObject(CLOSED)
    },
    ended: async ({ client, s }) => {
      await client.readPlan("default")
      client.changeSprint("default", s.id, "SprintStart")
      expect(await client.step()).toMatchObject(fulfilled)
      client.changeSprint("default", s.id, { rollover: null })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(known(client, "default", s.id)).toMatchObject(ENDED)
    },
    // The member starts `s` and closes it; the answer has it closed at the version the close gave.
    record: async ({ client, s }) => {
      await client.readPlan("default")
      client.changeSprint("default", s.id, "SprintStart")
      expect(await client.step()).toMatchObject(fulfilled)
      client.changeSprint("default", s.id, { rollover: null })
      const closed = await client.step()
      expect(closed).toMatchObject({
        status: "fulfilled",
        value: { sprint: { id: s.id, state: "closed", version: s.version + 2 } },
      })
      const { sprint } = (closed as { value: { sprint: Sprint } }).value
      expect(known(client, "default", s.id)?.sprint).toEqual(sprint)
      expect(inFacts(client, "default", s.id)).toMatchObject({ listed: undefined, ended: true })
    },
  },
  "placement 409 sprint_closed": {
    started: placementRefusedClosed,
    ended: placementRefusedClosed,
  },
  "placement 409 sprint_not_found": { ended: placementRefusedGone },
  // The plan's read lists `s` planned; the member starts it, someone deletes it, and the server
  // answers the start 404.
  "sprint write 404 sprint_not_found": {
    ended: async ({ client, s, remove }) => {
      await client.readPlan("default")
      client.changeSprint("default", s.id, "SprintStart")
      await remove(s)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 404, code: "sprint_not_found" },
      })
      expect(known(client, "default", s.id)).toMatchObject(GONE)
    },
  },
  "sprint update 409 plan_changed": {
    passed: refusedChanged({ name: "Renamed", startsOn: "2026-11-09", endsOn: "2026-11-20" }),
  },
  "sprint deletion 409 plan_changed": { passed: refusedChanged("SprintDelete") },
  "sprint close into the backlog 409 plan_changed": { passed: closeRefusedChanged },
}

/**
 * The board's read shows no active sprint, or `s` active with `startFirst`. Someone then starts
 * `s`, or closes it and starts another; the member adds an issue on the board, which joins the
 * sprint the board shows, as the page knows it, and the answer names the board's active sprint.
 */
const createdWith = (startFirst: boolean) => async (setting: Setting) => {
  const { client, s, sprint, start, close } = setting
  const shown = startFirst ? await start(s) : null
  await client.readBoard("default")
  if (shown !== null) await close(shown)
  const now = await start(shown === null ? s : await sprint("default"))
  client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
  expect(await client.step()).toMatchObject(fulfilled)
  expect(known(client, "default", now.id)).toMatchObject(STARTED)
  if (shown !== null) expect(known(client, "default", shown.id)).toMatchObject(ENDED)
}

/**
 * The page reads the default board and its plan, with no active sprint. Offline, the member starts
 * `s` and adds an issue on the board, which joins `s`, as the board shows it active. Someone adds
 * another sprint and starts it, so the server refuses the start, and the page sends a read of the
 * board, whose listing of api waits. The new issue joins `s` planned, and its answer names the
 * other sprint active. Someone closes that one and starts `s`, which the board's read then shows
 * active, so the other ended, though that read was sent before the page knew it started.
 */
const createdPlanned = async ({ client, s, sprint, start, close, holdListing }: Setting) => {
  await client.readBoard("default")
  await client.readPlan("default")
  client.changeSprint("default", s.id, "SprintStart")
  client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
  const other = await start(await sprint("default"))
  const held = holdListing()
  const later = client.readBoard("default")
  await held.reached
  expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409 } })
  expect(await client.step()).toMatchObject({
    status: "fulfilled",
    value: {
      card: { plan: { sprint: s.id } },
      sprintState: "planned",
      activeSprint: { id: other.id },
    },
  })
  expect(known(client, "default", other.id)).toMatchObject(STARTED)
  await close(other)
  await start(s)
  held.release()
  expect((await later).sprint?.id).toBe(s.id)
  expect(known(client, "default", other.id)).toMatchObject(ENDED)
}

/**
 * The board's read shows `s` active; someone closes it, and the member adds an issue on the board,
 * which joins `s` as the board shows it. The server saves its plan in the backlog, and the batch
 * that saved it found the board with no active sprint, so `s` ended.
 */
const createdWithNone = async ({ client, s, start, close }: Setting) => {
  const active = await start(s)
  await client.readBoard("default")
  await close(active)
  client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
  expect(await client.step()).toMatchObject({
    status: "fulfilled",
    value: { orderSaved: true, sprintState: null, activeSprint: null },
  })
  expect(known(client, "default", s.id)).toMatchObject(ENDED)
  expect(inFacts(client, "default", s.id)).toMatchObject({ active: undefined, ended: true })
}

for (const path of [
  "CreateCardResult.card.plan.sprint",
  "CreateCardResult.sprintState",
  "CreateCardResult.activeSprint",
]) {
  SCENARIOS[path] = {
    open: createdWith(false),
    outlives: createdOutlives,
    started: createdWith(false),
    active: createdWith(true),
    ...(path === "CreateCardResult.activeSprint"
      ? { none: createdWithNone }
      : { planned: createdPlanned }),
  }
}

describe("the session's store of each board's sprints", () => {
  const claims = Object.entries({ ...SAYS, ...REFUSED }).flatMap(([path, says]) =>
    typeof says === "string" ? [] : says.map((fact) => [path, fact] as const),
  )

  it.each(claims)("takes what %s says: %s", async (path, fact) => {
    const scenario = SCENARIOS[path]?.[fact]
    expect(scenario, `a scenario of what ${path} says: ${fact}`).toBeDefined()
    await scenario?.(await session())
  })

  it("has every field that names a sprint open say that it outlived the sprints that ended before", () => {
    const open = Object.entries(SAYS).flatMap(([path, says]) =>
      typeof says !== "string" && says.includes("open") ? [[path, says] as const] : [],
    )
    expect(open.length).toBeGreaterThan(0)
    expect(open.filter(([, says]) => !says.includes("outlives")).map(([path]) => path)).toEqual([])
  })

  it("has a scenario only of what a field says", () => {
    const said = new Set(claims.map(([path, fact]) => `${path} ${fact}`))
    const shown = Object.entries(SCENARIOS).flatMap(([path, facts]) =>
      Object.keys(facts).map((fact) => `${path} ${fact}`),
    )
    expect(shown.filter((each) => !said.has(each))).toEqual([])
  })
})

describe("a store's edit of a cached read", () => {
  /**
   * The plan's read lists `s` and `t` planned. Someone starts `t` and closes it, which History's
   * read lists, with `s` planned, and the member starts `s`. Its answer shows on the plan's cached
   * read beside `t` as that read listed it, planned (`storeSprint`): no read the server answered
   * named `s` active beside `t` planned.
   */
  const startedBesideOlder = async (setting: Setting) => {
    const { client, s, sprint, start, close } = setting
    const t = await sprint("default")
    await client.readPlan("default")
    await close(await start(t))
    await client.readHistory("default")
    client.changeSprint("default", s.id, "SprintStart")
    expect(await client.step()).toMatchObject(fulfilled)
    expect(
      client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.sprints,
    ).toMatchObject([
      { id: s.id, state: "active" },
      { id: t.id, state: "planned" },
    ])
    return t
  }

  it("ends no sprint: the member starts one beside a sprint an older read lists planned, and closes it at the version the start saved", async () => {
    const setting = await session()
    const { client, s } = setting
    await startedBesideOlder(setting)

    const started = { ...s, state: "active", version: s.version + 1 }
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
    expect(inFacts(client, "default", s.id)).toMatchObject({
      listed: started,
      active: started,
      behind: false,
      ended: false,
    })
    expect(client.sprintWait(s.id)).toBeUndefined()
    client.changeSprint("default", s.id, { rollover: null })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.sent.at(-1)).toMatchObject({
      path: "/api/sprints/close",
      body: { sprint: s.id, version: s.version + 1 },
    })
  })

  it("leaves a placement into the sprint the member started to be sent, and the server puts the issue there", async () => {
    const setting = await session()
    const { client, s } = setting
    await startedBesideOlder(setting)

    client.place("default", { key: "acme/api#2", toSprint: s.id, target: BOTTOM })
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.readPlan("default")
    expect(read.items.find((item) => item.key === "acme/api#2")?.plan?.sprint).toBe(s.id)
    expect(
      client
        .views()
        .plans.get("default")
        ?.items.find((item) => item.key === "acme/api#2")?.plan?.sprint,
    ).toBe(s.id)
  })

  it("teaches the session nothing of the board's sprints, whatever it shows", async () => {
    const { client, s } = await session()
    await client.readPlan("default")
    const before = orgReads(client.queryClient, "acme").knownSprints

    editCached<Plan>(client.queryClient, planQueryKey("acme", "default"), (plan) => ({
      ...plan,
      sprints: plan.sprints.map((each) => ({ ...each, state: "active" as const, version: 9 })),
      otherSprints: [],
    }))

    expect(orgReads(client.queryClient, "acme").knownSprints).toBe(before)
    expect(known(client, "default", s.id)).toMatchObject({ ...OPEN, sprint: s })
  })
})

describe("what the server answers of a sprint it has none of", () => {
  /** api#1, which `elsewhere` held, as the server plans it now. */
  const planOfFirst = async ({ client }: Setting) =>
    (await client.fetchPlan("default")).items.find((item) => item.key === "acme/api#1")?.plan

  /** Each write that names a sprint, of `sprint` as the page last read it, on the board Other. */
  const WRITES = {
    "a placement into it on its board": (setting: Setting, sprint: Sprint) =>
      setting.answerOf("/api/plan/place", {
        org: "acme",
        board: setting.other,
        repo: "api",
        number: 2,
        repoId: API,
        from: [stay(null, 0)],
        toSprint: sprint.id,
        place: BOTTOM,
      }),
    "a placement into it on the default board": (setting: Setting, sprint: Sprint) =>
      setting.answerOf("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number: 2,
        repoId: API,
        from: [stay(null, 0)],
        toSprint: sprint.id,
        place: BOTTOM,
      }),
    "a rename": (setting: Setting, sprint: Sprint) =>
      setting.answerOf("/api/sprints/update", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version,
        name: "Renamed",
        startsOn: sprint.startsOn,
        endsOn: sprint.endsOn,
      }),
    "a start": (setting: Setting, sprint: Sprint) =>
      setting.answerOf("/api/sprints/start", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version,
      }),
    "a deletion": (setting: Setting, sprint: Sprint) =>
      setting.answerOf("/api/sprints/delete", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version,
      }),
    "a close": (setting: Setting, sprint: Sprint) =>
      setting.answerOf("/api/sprints/close", {
        org: "acme",
        sprint: sprint.id,
        version: sprint.version,
        rollover: null,
      }),
  } as const
  type Write = keyof typeof WRITES

  /**
   * Someone ends Other's sprint `elsewhere`, which holds api#1, one list change on: deletes it,
   * which returns api#1 to the backlog; or starts it, closes it into the planned rollover, deletes
   * the rollover, and deletes Other, which the server then lets go of, and its closed sprints with
   * it. Answers `elsewhere` as the page last read it, before the end.
   */
  const endElsewhere = async (
    setting: Setting,
    how: "deleted" | "closed, then its board deleted",
  ) => {
    const { elsewhere, other, sprint, start, ok, remove } = setting
    if (how === "deleted") {
      await remove(elsewhere)
      return elsewhere
    }
    const active = await start(elsewhere)
    const rollover = await sprint(other)
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: rollover.id,
    })
    await remove(rollover)
    await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    return active
  }

  it.each([
    ["a placement into it on its board", { status: 409, code: "sprint_not_found" }],
    ["a placement into it on the default board", { status: 409, code: "sprint_not_found" }],
    ["a rename", { status: 404, code: "sprint_not_found" }],
    ["a start", { status: 404, code: "sprint_not_found" }],
    ["a deletion", { status: 404, code: "sprint_not_found" }],
    ["a close", { status: 404, code: "sprint_not_found" }],
  ] as const)(
    "refuses %s as gone once someone deleted the sprint, which returned its issues to the backlog one list change on",
    async (write: Write, refused) => {
      const setting = await session()
      const ended = await endElsewhere(setting, "deleted")

      expect(await WRITES[write](setting, ended)).toEqual(refused)
      expect(await planOfFirst(setting)).toMatchObject({ sprint: null, listChanges: 2 })
    },
  )

  it.each([
    ["a placement into it on its board", { status: 404, code: "board_not_found" }],
    ["a placement into it on the default board", { status: 409, code: "sprint_not_found" }],
    ["a rename", { status: 404, code: "sprint_not_found" }],
    ["a start", { status: 404, code: "sprint_not_found" }],
    ["a deletion", { status: 404, code: "sprint_not_found" }],
    ["a close", { status: 404, code: "sprint_not_found" }],
  ] as const)(
    "answers %s alike once someone closed the sprint into a rollover, which went too, and deleted its board, which sent its issues to the backlog two list changes on",
    async (write: Write, refused) => {
      const setting = await session()
      const ended = await endElsewhere(setting, "closed, then its board deleted")

      expect(await WRITES[write](setting, ended)).toEqual(refused)
      expect(await planOfFirst(setting)).toMatchObject({ sprint: null, listChanges: 3 })
    },
  )

  it("refuses a placement on the sprint's board as gone, though it opened the board, once someone deleted the board after a close while the placement read Forgejo", async () => {
    const setting = await session()
    const { elsewhere, other, start, close, ok, whileReading } = setting
    await close(await start(elsewhere))
    whileReading("/api/v1/repos/acme/api/issues/2", () =>
      ok("/api/boards/delete", { org: "acme", board: other, version: 1 }),
    )

    expect(await WRITES["a placement into it on its board"](setting, elsewhere)).toEqual({
      status: 409,
      code: "sprint_not_found",
    })
    expect(
      await setting.answerOf("/api/boards/delete", { org: "acme", board: other, version: 1 }),
    ).toMatchObject({ status: 404, code: "board_not_found" })
  })

  it("never deletes the default board, nor a closed sprint of it, whose writes it refuses as changed or closed, never as gone", async () => {
    const setting = await session()
    const { s, start, close } = setting
    expect(
      await setting.answerOf("/api/boards/delete", { org: "acme", board: "default", version: 1 }),
    ).toMatchObject({ status: 400 })
    const active = await start(s)
    await close(active)

    for (const write of ["a rename", "a start", "a deletion", "a close"] as const) {
      expect(await WRITES[write](setting, active)).toEqual({ status: 409, code: "plan_changed" })
    }
    expect(
      await setting.answerOf("/api/plan/place", {
        org: "acme",
        board: "default",
        repo: "api",
        number: 2,
        repoId: API,
        from: [stay(null, 0)],
        toSprint: active.id,
        place: BOTTOM,
      }),
    ).toEqual({ status: 409, code: "sprint_closed" })
  })

  it("refuses a deletion of a board while it has a planned or active sprint", async () => {
    const setting = await session()
    expect(
      await setting.answerOf("/api/boards/delete", {
        org: "acme",
        board: setting.other,
        version: 1,
      }),
    ).toEqual({ status: 409, code: "board_has_sprints" })
  })
})

describe("how a sprint the server answered it has none of ended, as the page knows its board since", () => {
  /** The writes of the member's the server refuses as gone, of the sprint `id` of `board`. */
  const REFUSALS = {
    "a rename, 404": (client: OrgClient, board: string, id: number) => {
      const shown = client
        .views()
        .plans.get(board)
        ?.sprints.find((sprint) => sprint.id === id)
      client.changeSprint(board, id, {
        name: "Renamed",
        startsOn: shown?.startsOn ?? "",
        endsOn: shown?.endsOn ?? "",
      })
      return 404
    },
    "a placement into it, 409": (client: OrgClient, board: string, id: number) => {
      client.place(board, { key: "acme/api#2", toSprint: id, target: BOTTOM })
      return 409
    },
  } as const
  type Refusal = keyof typeof REFUSALS
  const refusals = Object.keys(REFUSALS) as ReadonlyArray<Refusal>

  /**
   * The page reads the plan of `board`, whose sprint `ended` is planned; the member's write of
   * `refusal` goes on its way; someone deletes the sprint; and the server refuses the write as
   * gone.
   */
  const refusedGone = async (setting: Setting, refusal: Refusal, board: string, ended: Sprint) => {
    const { client, remove } = setting
    await client.readPlan(board)
    const status = REFUSALS[refusal](client, board, ended.id)
    await remove(ended)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status, code: "sprint_not_found" },
    })
  }

  it.each(refusals)(
    "takes a sprint of the default board deleted once the server refused %s sprint_not_found, as no one deletes that board",
    async (refusal) => {
      const setting = await session()
      await refusedGone(setting, refusal, "default", setting.s)

      expect(known(setting.client, "default", setting.s.id)).toMatchObject({
        ...GONE,
        gone: expect.any(Number),
        endedBy: { _tag: "deleted" },
      })
    },
  )

  /** Each source the page has, sent after the refusal came, that shows the board Other there. */
  const SHOWN = {
    "a read of its board": (setting: Setting) => setting.client.readBoard(setting.other),
    "a read of its plan": (setting: Setting) => setting.client.readPlan(setting.other),
    "a read of its History": (setting: Setting) => setting.client.readHistory(setting.other),
    "another board's plan, which names an open sprint of it": async (setting: Setting) => {
      const named = await setting.client.readPlan("default")
      expect(named.otherSprints.map((each) => each.board)).toEqual([setting.other])
    },
    "the member's placement on it the server saved": async (setting: Setting) => {
      setting.client.place(setting.other, {
        key: "acme/api#2",
        toSprint: null,
        target: BOTTOM,
      })
      expect(await setting.client.step()).toMatchObject(fulfilled)
    },
  } as const

  it.each(
    refusals.flatMap((refusal) =>
      (Object.keys(SHOWN) as ReadonlyArray<keyof typeof SHOWN>).map(
        (shown) => [refusal, shown] as const,
      ),
    ),
  )(
    "takes a sprint of another board deleted once the server refused %s sprint_not_found, only when %s, sent since the refusal came, shows the board outlived it",
    async (refusal, shown) => {
      const setting = await session()
      const { client, other, sprint, placeSecond } = setting
      // Other's second sprint holds api#2, so the default board's plan names it open.
      const held = await sprint(other)
      await placeSecond(other, held.id)
      await refusedGone(setting, refusal, other, setting.elsewhere)
      expect(known(client, other, setting.elsewhere.id)).toMatchObject({ ...GONE, endedBy: null })

      await SHOWN[shown](setting)

      expect(known(client, other, setting.elsewhere.id)).toMatchObject({
        ...GONE,
        endedBy: { _tag: "deleted" },
      })
    },
  )

  it.each(refusals)(
    "keeps the end of a sprint of another board unknown once the server refused %s sprint_not_found, when a read of the board sent before the refusal came lands after it",
    async (refusal) => {
      const setting = await session()
      const { client, other, holdListing } = setting
      const held = holdListing()
      const earlier = client.readBoard(other)
      await held.reached
      await refusedGone(setting, refusal, other, setting.elsewhere)
      held.release()
      await earlier

      expect(known(client, other, setting.elsewhere.id)).toMatchObject({ ...GONE, endedBy: null })
    },
  )

  it("shows every issue a sprint of a board gone after a close held in the backlog, at each count of list changes the page cannot tell apart, which a placement names", async () => {
    // Other's sprint `elsewhere`, active, holds api#1, one list change on. The page reads the
    // default board's plan, which names it, and Other's plan; the member's rename of it goes on
    // its way. Someone closes it into Other's planned rollover, which takes api#1, deletes the
    // rollover, which returns api#1 to the backlog, and deletes Other, and its closed sprints with
    // it. The server refuses the rename as gone.
    const setting = await session()
    const { client, elsewhere, other, sprint, start, ok, remove } = setting
    const active = await start(elsewhere)
    const rollover = await sprint(other)
    await client.readPlan("default")
    await client.readPlan(other)
    REFUSALS["a rename, 404"](client, other, active.id)
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: rollover.id,
    })
    await remove(rollover)
    await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 404, code: "sprint_not_found" },
    })
    await expect(client.readHistory(other)).rejects.toMatchObject({ code: "board_not_found" })

    // The page cannot tell this from a deletion of the sprint, which would have returned api#1 to
    // the backlog one list change on, as the server's is three; either way it is in the backlog,
    // once History answered that Other is gone, at one list change on or one more for each other
    // sprint of Other the page knows of.
    expect(known(client, other, active.id)).toMatchObject({ ...CLOSED, endedBy: null })
    const shown = client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.key === "acme/api#1")?.plan
    expect(shown).toMatchObject({ sprint: null, listChanges: 2, listChangesUpTo: 3 })
    const read = (await client.fetchPlan("default")).items.find(
      (item) => item.key === "acme/api#1",
    )?.plan
    expect(read).toMatchObject({ sprint: null, listChanges: 3 })

    client.place("default", { key: "acme/api#1", toSprint: null, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 2), stay(null, 3)] })
    expect(
      (await client.fetchPlan("default")).items.find((item) => item.key === "acme/api#1")?.plan,
    ).toMatchObject({ sprint: null, listChanges: 3 })
  })

  /**
   * What History of Other, read while `elsewhere` held api#1 one list change on, showed of another
   * sprint of Other, `beside`, and how someone then ended `elsewhere` before deleting Other:
   * - "closed while it was open": `beside` was added, started, and closed before `elsewhere`
   *   started; History showed it closed and `elsewhere` active. Someone deletes `elsewhere`, which
   *   returns api#1 to the backlog two list changes on.
   * - "active while it was planned": `beside` was active, `elsewhere` planned. Someone closes
   *   `beside` and deletes `elsewhere`, two list changes on. A board has one active sprint, so
   *   `beside` ended before `elsewhere` could start, and only an active sprint closes.
   * - "planned while it was active": `elsewhere` was active and `beside` planned. Someone closes
   *   `elsewhere` into `beside` and deletes `beside`, three list changes on.
   * A close rolls over only into a planned sprint of its board, and an ended sprint never opens
   * again, so only the last may have taken `elsewhere`'s issues on: the page counts one list change
   * more for it alone (`upTo`).
   */
  const BESIDE = {
    "closed while it was open": { upTo: undefined, at: 2 },
    "active while it was planned": { upTo: undefined, at: 2 },
    "planned while it was active": { upTo: 3, at: 3 },
  } as const

  it.each(Object.keys(BESIDE) as ReadonlyArray<keyof typeof BESIDE>)(
    "counts no list change more for a sprint of a gone board History showed %s beside the sprint that held the issue, unless it may have taken a rollover of it",
    async (shown) => {
      const { upTo, at } = BESIDE[shown]
      const setting = await session()
      const { client, elsewhere, other, sprint, start, close, remove, ok } = setting
      if (shown === "closed while it was open") await close(await start(await sprint(other)))
      const beside =
        shown === "closed while it was open"
          ? undefined
          : shown === "active while it was planned"
            ? await start(await sprint(other))
            : await sprint(other)
      const held = shown === "active while it was planned" ? elsewhere : await start(elsewhere)
      await client.readPlan("default")
      const history = await client.readHistory(other)
      expect(history.sprints.map((each) => each.id)).toContain(held.id)
      expect(history.closed).toHaveLength(shown === "closed while it was open" ? 1 : 0)

      if (shown === "active while it was planned" && beside !== undefined) await close(beside)
      if (shown === "planned while it was active" && beside !== undefined) {
        await ok("/api/sprints/close", {
          org: "acme",
          sprint: held.id,
          version: held.version,
          rollover: beside.id,
        })
        await remove(beside)
      } else await remove(held)
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      // The page learns Other is gone as History's page reads it.
      await client.open({ kind: "history", board: other })
      await client.landAll()
      const read = client.queryClient.getQueryState(historyQueryKey("acme", other))
      expect(read?.error).toMatchObject({ status: 404, code: "board_not_found" })

      const plan = client
        .views()
        .plans.get("default")
        ?.items.find((item) => item.key === "acme/api#1")?.plan
      expect(plan).toMatchObject({ sprint: null, listChanges: 2 })
      if (upTo === undefined) expect(plan).not.toHaveProperty("listChangesUpTo")
      else expect(plan).toMatchObject({ listChangesUpTo: upTo })

      client.place("default", { key: "acme/api#1", toSprint: null, target: BOTTOM })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: upTo === undefined ? [stay(null, 2)] : [stay(null, 2), stay(null, 3)],
      })
      expect(
        (await client.fetchPlan("default")).items.find((item) => item.key === "acme/api#1")?.plan,
      ).toMatchObject({ sprint: null, listChanges: at })
    },
  )
})
