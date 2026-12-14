import { Schema, type SchemaAST } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { orgReads } from "../src/client/board/board-sync.ts"
import type { KnownSprint } from "../src/client/board/projection.ts"
import type { Sprint } from "../src/shared/api.ts"
import * as api from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// Every field of the server's answers that names a sprint, and what the session's store of each
// board's sprints takes from it (`keepKnownSprints`). The walk finds the fields in the schemas the
// client decodes answers with, so an answer that comes to name a sprint fails here until the store
// takes it, or it is said why it tells nothing of a board's sprints.

/** A plan names the sprint its issue is in, but not the sprint's board. */
const NO_BOARD = "an issue's plan, which names no board"
/** A schema that is part of the answers here, never an answer alone. */
const PART = "a part of the answers"

/** Each field of an answer that names a sprint, by path, and how the session takes it. */
const TAKEN: Record<string, string> = {
  "Board.sprint": "the board's active sprint, or that it has none (`sprintsSeenIn.board`)",
  "Board.cards[].plan.sprint": NO_BOARD,
  "Plan.sprints": "every open sprint of the board and its active one (`sprintsSeenIn.plan`)",
  "Plan.items[].plan.sprint": NO_BOARD,
  "Plan.otherSprints": "the other boards' open sprints its issues are in, each on its own board",
  "BoardSprintList.sprints":
    "every open sprint of the board and its active one (`sprintsSeenIn.history`)",
  "BoardSprintList.closed[]": "closed sprints of the board (`sprintsSeenIn.history`)",
  "SprintResult.sprint": "a sprint write's answer (`storeSprint`)",
  "SprintDeleted.returned[].plan.sprint": NO_BOARD,
  "CloseSprintResult.sprint": "a saved close (`storeSprintEnded`)",
  "CloseSprintResult.moved[].plan.sprint": NO_BOARD,
  "CreateCardResult.card.plan.sprint": "the sprint a new issue joined (`sprintsSeenIn.created`)",
  "CreateCardResult.sprintState":
    "the state of the sprint a new issue joined (`sprintsSeenIn.created`)",
  "CreateCardResult.activeSprint":
    "the board's active sprint as the write read it (`sprintsSeenIn.created`)",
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

/** Each path under `path` in `ast` whose value names a sprint. */
const sprintPaths = (ast: SchemaAST.AST, path: string): ReadonlyArray<string> => {
  if (isSprint(ast)) return [path]
  switch (ast._tag) {
    case "Objects":
      return ast.propertySignatures.flatMap(({ name, type }) =>
        namesSprint(name)
          ? [`${path}.${String(name)}`]
          : sprintPaths(type, `${path}.${String(name)}`),
      )
    case "Arrays":
      return [
        ...new Set(
          [...ast.elements, ...ast.rest].flatMap((each) => sprintPaths(each, `${path}[]`)),
        ),
      ]
    case "Union":
      return [...new Set(ast.types.flatMap((each) => sprintPaths(each, path)))]
    default:
      return []
  }
}

describe("the fields of the server's answers that name a sprint", () => {
  it("are each taken by the session's store of sprints, or said to tell nothing of a board's", () => {
    const found = Object.entries(api).flatMap(([name, value]) =>
      name.endsWith("Request") || !Schema.isSchema(value) ? [] : sprintPaths(value.ast, name),
    )
    expect([...new Set(found)].sort()).toEqual(Object.keys(TAKEN).sort())
  })
})

beforeEach(clearPlanTables)

const API = 11

/**
 * A member of acme whose default board, and the board Other, read api, holding api#1 and api#2,
 * with the default board's planned sprint `s` and Other's planned sprint `elsewhere`, which holds
 * api#1.
 */
const session = async () => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([boardRepo("api", { id: API, issues: [boardIssue("api", 1), boardIssue("api", 2)] })]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  const sprint = async (board: string) =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints", {
        org: "acme",
        board,
        name: "Sprint",
        startsOn: "2026-11-09",
        endsOn: "2026-11-20",
      })
    ).sprint
  const other = (
    await ok<{ board: { id: string } }>("/api/boards", {
      org: "acme",
      name: "Other",
      repos: ["api"],
    })
  ).board.id
  const s = await sprint("default")
  const elsewhere = await sprint(other)
  await ok("/api/plan/place", {
    org: "acme",
    board: other,
    repo: "api",
    number: 1,
    repoId: API,
    from: [stay(null, 0)],
    toSprint: elsewhere.id,
    place: { _tag: "End", end: "bottom" },
  })
  /** Starts `planned` as someone else does, and answers it started. */
  const start = async (planned: Sprint) =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints/start", {
        org: "acme",
        sprint: planned.id,
        version: planned.version,
      })
    ).sprint
  /** Closes `active` into the backlog as someone else does. */
  const close = (active: Sprint) =>
    ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: null,
    })
  return { client: orgClient(call, cookie), other, s, elsewhere, start, close }
}

/** What the session knows of the sprint `id` of `board`. */
const known = (client: OrgClient, board: string, id: number): KnownSprint | undefined =>
  orgReads(client.queryClient, "acme").knownSprints.get(board)?.get(id)

const OPEN = { started: null, ended: false }
const STARTED = { started: expect.any(Number), ended: false }
const ENDED = { ended: true }

describe("the session's store of each board's sprints", () => {
  it("takes a board read's active sprint, and ends it once a board read sent since names none", async () => {
    const { client, s, start, close } = await session()
    const active = await start(s)
    expect((await client.readBoard("default")).sprint?.id).toBe(s.id)
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
    await close(active)
    expect((await client.readBoard("default")).sprint).toBeNull()
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
  })

  it("takes a plan read's open sprints and its active one, and ends one a plan read sent since lists no more", async () => {
    const { client, s, start, close } = await session()
    await client.readPlan("default")
    expect(known(client, "default", s.id)).toMatchObject(OPEN)
    const active = await start(s)
    await client.readPlan("default")
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
    await close(active)
    await client.readPlan("default")
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
  })

  it("takes the other boards' sprints a plan read names, each on its board", async () => {
    const { client, other, elsewhere, start } = await session()
    expect((await client.readPlan("default")).otherSprints.map((each) => each.id)).toEqual([
      elsewhere.id,
    ])
    expect(known(client, other, elsewhere.id)).toMatchObject(OPEN)
    await start(elsewhere)
    await client.readPlan("default")
    expect(known(client, other, elsewhere.id)).toMatchObject(STARTED)
  })

  it("takes History's open sprints, its active one, and its closed ones", async () => {
    const { client, s, start, close } = await session()
    const active = await start(s)
    await client.readHistory("default")
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
    await close(active)
    await client.readHistory("default")
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
  })

  it("takes a sprint write's answer and a saved close's", async () => {
    const { client, s } = await session()
    await client.readPlan("default")
    client.changeSprint("default", s.id, "SprintStart")
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
    client.changeSprint("default", s.id, { rollover: null })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(known(client, "default", s.id)).toMatchObject(ENDED)
  })

  it("takes the board's active sprint as a new issue's write read it", async () => {
    const { client, s, start } = await session()
    expect((await client.readBoard("default")).sprint).toBeNull()
    await start(s)
    client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(known(client, "default", s.id)).toMatchObject(STARTED)
  })
})
