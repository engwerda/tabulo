import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import type { Sprint } from "../src/shared/api.ts"
import { acme, boardRepo } from "./fixtures.ts"
import { addSprint, clearPlanTables, planOrg, session, sprintRequest } from "./plan-session.ts"

beforeEach(clearPlanTables)

/** Globex, a second organization of which ada is a member, with a sprint of its own. */
const globex = () => ({ ...acme([boardRepo("ops")]), name: "globex", full_name: "Globex" })

const sprintRows = async () =>
  (await env.DB.prepare("SELECT * FROM sprints ORDER BY id").all()).results

/** A board ada adds with the given repositories, answered with its id. */
const addBoard = async (
  post: (path: string, body: unknown) => Promise<Response>,
  name: string,
  repos: ReadonlyArray<string>,
) => {
  const response = await post("/api/boards", { org: "acme", name, repos })
  expect(response.status).toBe(200)
  return ((await response.json()) as { board: { id: string; version: number } }).board
}

const sprintOf = async (response: Response) => {
  expect(response.status).toBe(200)
  return ((await response.json()) as { sprint: Sprint }).sprint
}

const errorOf = async (response: Response) =>
  ({ status: response.status, ...((await response.json()) as object) }) as {
    status: number
    code?: string
    error?: string
  }

describe("POST /api/sprints", () => {
  it("adds a planned sprint at version 1", async () => {
    const { post } = await session()

    const sprint = await sprintOf(await post("/api/sprints", sprintRequest()))

    expect(sprint).toEqual({
      id: expect.any(Number),
      board: "default",
      name: "Sprint 1",
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
      state: "planned",
      version: 1,
    })
  })

  it("answers 403 to a non-member, 404 for a hidden organization, and board_not_found for an unknown board", async () => {
    const { post, cookies } = await session({
      orgs: [planOrg(), { ...globex(), members: ["grace"], hiddenFrom: ["ada"] }],
    })

    const outsider = await post("/api/sprints", sprintRequest(), cookies.linus)
    const hidden = await post("/api/sprints", sprintRequest({ org: "globex" }))
    const unknown = await post("/api/sprints", sprintRequest({ board: "nosuch01" }))
    const malformed = await post("/api/sprints", sprintRequest({ board: "x" }))

    expect(outsider.status).toBe(403)
    expect(hidden.status).toBe(404)
    expect(await errorOf(unknown)).toMatchObject({ status: 404, code: "board_not_found" })
    expect(await errorOf(malformed)).toMatchObject({ status: 404, code: "board_not_found" })
    expect(await sprintRows()).toEqual([])
  })

  it.each([
    ["a day that is not on the calendar", { startsOn: "2026-02-30" }],
    ["a day that is not YYYY-MM-DD", { startsOn: "2026-3-1" }],
    ["a last day before the first", { startsOn: "2026-12-14", endsOn: "2026-12-01" }],
    ["an empty name", { name: "" }],
    ["a name of 61 characters", { name: "x".repeat(61) }],
    ["a name with spaces around it", { name: " Sprint 1" }],
  ])("answers 400 to %s and adds nothing", async (_, fields) => {
    const { post } = await session()

    const response = await post("/api/sprints", sprintRequest(fields))

    expect(response.status).toBe(400)
    expect(await sprintRows()).toEqual([])
  })

  it("takes a name of 60 characters and a sprint of one day", async () => {
    const { post } = await session()

    const sprint = await sprintOf(
      await post(
        "/api/sprints",
        sprintRequest({ name: "x".repeat(60), startsOn: "2028-02-29", endsOn: "2028-02-29" }),
      ),
    )

    expect(sprint).toMatchObject({ startsOn: "2028-02-29", endsOn: "2028-02-29" })
  })

  it("answers 400 to a board's 21st planned or active sprint, and adds one to another board", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    // 20 planned sprints reach the limit; inserting them is the only state not reached over HTTP.
    await env.DB.batch(
      Array.from({ length: 20 }, (_, index) =>
        env.DB.prepare(
          `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
           VALUES ('acme', 'default', ?1, '2027-01-01', '2027-01-14', 'planned', 1, 0, 'ada')`,
        ).bind(`Filler ${index}`),
      ),
    )

    const full = await post("/api/sprints", sprintRequest({ name: "One too many" }))
    const other = await post("/api/sprints", sprintRequest({ board: team.id }))

    expect(await errorOf(full)).toMatchObject({
      status: 400,
      error: "A board can have at most 20 planned or active sprints",
    })
    expect(other.status).toBe(200)
    expect(await sprintRows()).toHaveLength(21)
  })
})

describe("the sprint writes", () => {
  it("starts a planned sprint at version 2, and refuses a second active sprint of the board", async () => {
    const { post } = await session()
    const first = await addSprint(post)
    const second = await addSprint(post, { name: "Sprint 2" })

    const started = await sprintOf(
      await post("/api/sprints/start", { org: "acme", sprint: first.id, version: 1 }),
    )
    const again = await post("/api/sprints/start", { org: "acme", sprint: second.id, version: 1 })
    const restart = await post("/api/sprints/start", { org: "acme", sprint: first.id, version: 2 })

    expect(started).toEqual({ ...first, state: "active", version: 2 })
    expect(await errorOf(again)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await errorOf(restart)).toMatchObject({ status: 409, code: "plan_changed" })
  })

  it("starts a sprint of another board while the default board has an active one", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    const active = await addSprint(post)
    const other = await addSprint(post, { board: team.id })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: active.id, version: 1 }))

    const started = await sprintOf(
      await post("/api/sprints/start", { org: "acme", sprint: other.id, version: 1 }),
    )

    expect(started).toMatchObject({ board: team.id, state: "active", version: 2 })
  })

  it("renames and redates a sprint, also an active one, adding 1 to its version each time", async () => {
    const { post } = await session()
    const sprint = await addSprint(post)

    const renamed = await sprintOf(
      await post("/api/sprints/update", {
        org: "acme",
        sprint: sprint.id,
        version: 1,
        name: "Launch",
        startsOn: "2026-12-02",
        endsOn: "2026-12-20",
      }),
    )
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 2 }))
    const redated = await sprintOf(
      await post("/api/sprints/update", {
        org: "acme",
        sprint: sprint.id,
        version: 3,
        name: "Launch",
        startsOn: "2026-12-02",
        endsOn: "2026-12-22",
      }),
    )

    expect(renamed).toEqual({
      ...sprint,
      name: "Launch",
      endsOn: "2026-12-20",
      startsOn: "2026-12-02",
      version: 2,
    })
    expect(redated).toMatchObject({ state: "active", endsOn: "2026-12-22", version: 4 })
  })

  it("answers 409 to an update or delete at a stale version and changes nothing", async () => {
    const { post } = await session()
    const sprint = await addSprint(post)
    await sprintOf(
      await post("/api/sprints/update", {
        ...sprintRequest({ name: "New" }),
        sprint: sprint.id,
        version: 1,
      }),
    )
    const before = await sprintRows()

    const update = await post("/api/sprints/update", {
      ...sprintRequest({ name: "Stale" }),
      sprint: sprint.id,
      version: 1,
    })
    const remove = await post("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: 1 })

    expect(await errorOf(update)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await errorOf(remove)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await sprintRows()).toEqual(before)
  })

  it("answers 400 to an update with a day off the calendar or a last day before the first", async () => {
    const { post } = await session()
    const sprint = await addSprint(post)
    const update = (fields: Record<string, unknown>) =>
      post("/api/sprints/update", { ...sprintRequest(fields), sprint: sprint.id, version: 1 })

    expect((await update({ endsOn: "2026-11-31" })).status).toBe(400)
    expect((await update({ startsOn: "2026-12-15" })).status).toBe(400)
    expect(await sprintRows()).toMatchObject([{ version: 1, name: "Sprint 1" }])
  })

  it("answers sprint_not_found for a sprint of another organization or none, and 403 to a non-member", async () => {
    const { post, cookies } = await session({ orgs: [planOrg(), globex()] })
    const theirs = await addSprint(post, { org: "globex" })
    const ours = await addSprint(post)
    const version = { sprint: theirs.id, version: 1 }

    const writes = [
      await post("/api/sprints/update", { ...sprintRequest(), ...version }),
      await post("/api/sprints/start", { org: "acme", ...version }),
      await post("/api/sprints/delete", { org: "acme", ...version }),
      await post("/api/sprints/start", { org: "acme", sprint: 999_999, version: 1 }),
    ]
    const outsider = await post(
      "/api/sprints/start",
      { org: "acme", sprint: ours.id, version: 1 },
      cookies.linus,
    )

    for (const response of writes) {
      expect(await errorOf(response)).toMatchObject({ status: 404, code: "sprint_not_found" })
    }
    expect(outsider.status).toBe(403)
    expect(await sprintRows()).toMatchObject([
      { org: "globex", state: "planned", version: 1 },
      { org: "acme", state: "planned", version: 1 },
    ])
  })
})

describe("POST /api/boards/delete of a board with sprints", () => {
  it("answers board_has_sprints while the board has a planned sprint, and deletes it once the sprint is gone", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    const sprint = await addSprint(post, { board: team.id })

    const refused = await post("/api/boards/delete", { org: "acme", board: team.id, version: 1 })
    expect(await errorOf(refused)).toMatchObject({ status: 409, code: "board_has_sprints" })
    await post("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: 1 })
    const deleted = await post("/api/boards/delete", { org: "acme", board: team.id, version: 1 })

    expect(deleted.status).toBe(200)
  })

  it("answers board_has_sprints for an active sprint, and board_changed at a stale version", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    const sprint = await addSprint(post, { board: team.id })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }))

    const active = await post("/api/boards/delete", { org: "acme", board: team.id, version: 1 })
    const stale = await post("/api/boards/delete", { org: "acme", board: team.id, version: 2 })

    expect(await errorOf(active)).toMatchObject({ status: 409, code: "board_has_sprints" })
    expect(await errorOf(stale)).toMatchObject({ status: 409, code: "board_changed" })
  })
})
