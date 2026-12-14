import { beforeEach, describe, expect, it } from "vitest"
import { NotSent } from "../src/client/api.ts"
import { orgReads } from "../src/client/board/board-sync.ts"
import { everyBoardFacts } from "../src/client/board/projection.ts"
import type { SprintFields, SprintWrite } from "../src/client/board/writes.ts"
import { sprintFailedNotice } from "../src/client/plan/plan-view.ts"
import type { Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// A sprint write names the version of the sprint the member saw, which the server compares. The
// page never sends one at a version it knows the server has passed, whichever source told it so,
// and while the newest record it has of a sprint is behind the server's, the sprint's menu offers
// no write of it until a read answers the sprint as the server has it. A write at the version the
// server has is sent.

beforeEach(clearPlanTables)

const API = 11
const BOTTOM = { _tag: "End", end: "bottom" } as const
const MOVED = { name: "Sprint 1", startsOn: "2026-11-16", endsOn: "2026-11-27" }

/**
 * A member of acme whose default board, and the board Other, read api. The default board's planned
 * sprint `s`, at version 1, holds api#1, and api#2 and api#3 are in the backlog. The page reads the
 * default board and its plan. Answers what someone else does: moves `s` a week on, starts it, and closes
 * it into the backlog; adds another sprint to the default board, starts one, and deletes one.
 */
const session = async () => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([boardRepo("api", { id: API, issues: [1, 2, 3].map((n) => boardIssue("api", n)) })]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const ok = async <A>(path: string, body: object) => {
    const response = await postJson(call, cookie, path, { org: "acme", ...body })
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  const answered = async (path: string, body: object) =>
    (await ok<{ sprint: Sprint }>(path, body)).sprint
  const other = (
    await ok<{ board: { id: string } }>("/api/boards", { name: "Other", repos: ["api"] })
  ).board.id
  const s = await answered("/api/sprints", {
    board: "default",
    name: "Sprint 1",
    startsOn: "2026-11-09",
    endsOn: "2026-11-20",
  })
  const place = (number: number, toSprint: number | null) =>
    ok("/api/plan/place", {
      board: "default",
      repo: "api",
      number,
      repoId: API,
      from: [stay(null, 0)],
      toSprint,
      place: BOTTOM,
    })
  await place(1, s.id)
  await place(2, null)
  await place(3, null)
  const client = orgClient(call, cookie)
  await client.readBoard("default")
  await client.readPlan("default")
  expect(client.views().plans.get("default")?.sprints).toEqual([s])
  let now = s
  const someone = {
    moveOn: async () => {
      now = await answered("/api/sprints/update", { sprint: s.id, version: now.version, ...MOVED })
    },
    start: async () => {
      now = await answered("/api/sprints/start", { sprint: s.id, version: now.version })
    },
    close: async () => {
      await ok("/api/sprints/close", { sprint: s.id, version: now.version, rollover: null })
    },
    add: () =>
      answered("/api/sprints", {
        board: "default",
        name: "Sprint 2",
        startsOn: "2026-11-23",
        endsOn: "2026-12-04",
      }),
    begin: (planned: Sprint) =>
      answered("/api/sprints/start", { sprint: planned.id, version: planned.version }),
    remove: async (open: Sprint) => {
      await ok("/api/sprints/delete", { sprint: open.id, version: open.version })
    },
  }
  return { client, other, s, someone }
}

type Setting = Awaited<ReturnType<typeof session>>

/**
 * A source that tells the page the server has passed version 1 of `s` once someone changed it: what
 * the member does on the page before the write of `s`, if anything (`first`), and what happens
 * after, before the write's turn (`meanwhile`); the wait the sprint's menu shows once the write
 * ended (`sprintWait`), undefined when its record is the server's, and null when the plan no
 * longer shows the sprint; and of one that leaves the menu reading, the state the plan's next read
 * then answers `s` in, at version 2 (`reads`).
 */
type Source = {
  readonly first?: (setting: Setting) => void | Promise<void>
  readonly meanwhile?: (setting: Setting) => Promise<void>
  readonly waits: "reading" | undefined | null
  readonly reads?: Sprint["state"]
}

/**
 * The member's `change` of `s` at version 1, which the server refuses as changed once someone moved
 * its days first. No read lands since, as when the plan's refresh fails.
 */
const refusedAsChanged =
  (change: "SprintDelete" | SprintFields) =>
  async ({ client, s, someone }: Setting) => {
    client.changeSprint("default", s.id, change)
    await someone.moveOn()
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
  }

const SOURCES: Record<string, Source> = {
  // Someone moves `s`'s days, and History lists it at version 2.
  "History lists it at a later version": {
    meanwhile: async ({ client, someone }) => {
      await someone.moveOn()
      await client.readHistory("default")
    },
    waits: undefined,
  },
  // Someone moves `s`'s days, and the plan's refresh lands with it at version 2.
  "the plan's read lists it at a later version": {
    meanwhile: async ({ client, someone }) => {
      await someone.moveOn()
      await client.readPlan("default")
    },
    waits: undefined,
  },
  // Someone starts `s`, and the board's read shows it active at version 2.
  "the board's read shows it started": {
    meanwhile: async ({ client, someone }) => {
      await someone.start()
      await client.readBoard("default")
    },
    waits: undefined,
  },
  // Someone starts `s`, and Other's plan, which lists api#1, names it active: no version.
  "another board's plan names it started": {
    meanwhile: async ({ client, other, someone }) => {
      await someone.start()
      await client.readPlan(other)
    },
    waits: "reading",
    reads: "active",
  },
  // The member adds an issue on the default board first; someone starts `s`, and the new issue's
  // answer names it the board's active sprint: no version.
  "a new issue's answer names it started": {
    first: ({ client }) => {
      client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
    },
    meanwhile: async ({ client, s, someone }) => {
      await someone.start()
      expect(await client.step()).toMatchObject({
        status: "fulfilled",
        value: { activeSprint: { id: s.id } },
      })
    },
    waits: "reading",
    reads: "active",
  },
  // The member puts api#2 in `s` first; someone starts `s` and closes it, and the server refuses
  // the placement as closed, so `s` started and ended.
  "a placement into it is refused as closed": {
    first: ({ client, s }) => {
      client.place("default", { key: "acme/api#2", toSprint: s.id, target: BOTTOM })
    },
    meanwhile: async ({ client, someone }) => {
      await someone.start()
      await someone.close()
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: "sprint_closed" },
      })
    },
    waits: null,
  },
  // The member renames `s` first, and the server refuses it as changed.
  "the server refuses a change of it as changed": {
    first: refusedAsChanged({ ...MOVED, name: "Renamed" }),
    waits: "reading",
    reads: "planned",
  },
  // The member deletes `s` first, and the server refuses it as changed.
  "the server refuses its deletion as changed": {
    first: refusedAsChanged("SprintDelete"),
    waits: "reading",
    reads: "planned",
  },
}

/** Each write the member makes of `s` while it is planned, as its menu offers it. */
const WRITES: Record<string, (client: OrgClient, s: Sprint) => SprintWrite> = {
  update: (client, s) => client.changeSprint("default", s.id, MOVED),
  start: (client, s) => client.changeSprint("default", s.id, "SprintStart"),
  delete: (client, s) => client.changeSprint("default", s.id, "SprintDelete"),
}

/** The record of the sprint `id` that every reader of the default board's sprints takes. */
const record = (client: OrgClient, id: number) =>
  everyBoardFacts(orgReads(client.queryClient, "acme")).get("default")?.records.get(id)

/** The requests the member's sprint writes sent. */
const sprintRequests = (client: OrgClient) =>
  client.sent.filter(({ path }) => path.startsWith("/api/sprints"))

describe("a sprint write at a version the page knows the server passed", () => {
  const cases = Object.keys(SOURCES).flatMap((source) =>
    Object.keys(WRITES).map((write) => [source, write] as const),
  )

  it.each(cases)("is not sent once %s, and says so: %s", async (source, kind) => {
    const setting = await session()
    const { client, s } = setting
    const { first, meanwhile, waits } = SOURCES[source] as Source
    await first?.(setting)
    const before = sprintRequests(client).length
    const write = (WRITES[kind] as (typeof WRITES)[string])(client, s)
    expect(write).toMatchObject({ version: s.version })
    expect(client.sprintWait(s.id)).toBe("saving")
    await meanwhile?.(setting)

    const ended = await client.step()
    expect(ended).toMatchObject({ status: "rejected" })
    const reason = ended.status === "rejected" ? (ended.reason as Error) : undefined
    expect(reason).toBeInstanceOf(NotSent)
    expect(sprintRequests(client).slice(before)).toEqual([])
    expect(sprintFailedNotice(reason as Error, write, s.name)).toMatchObject({
      title: expect.stringMatching(/^Could not /),
      detail: "Someone changed it meanwhile. The plan shows it as it is now.",
    })
    const shown = client
      .views()
      .plans.get("default")
      ?.sprints.find((each) => each.id === s.id)
    if (waits === null) expect(shown).toBeUndefined()
    else {
      // The plan shows the record every reader of the board's sprints takes.
      expect(shown).toEqual(record(client, s.id))
      expect(client.sprintWait(s.id)).toBe(waits)
    }
  })

  it.each(Object.keys(SOURCES).filter((source) => SOURCES[source]?.waits === "reading"))(
    "is sent at the version a read answers once %s, and the server saves it",
    async (source) => {
      const setting = await session()
      const { client, s } = setting
      const { first, meanwhile, reads } = SOURCES[source] as Source
      await first?.(setting)
      await meanwhile?.(setting)
      expect(client.sprintWait(s.id)).toBe("reading")

      await client.readPlan("default")
      expect(client.sprintWait(s.id)).toBeUndefined()
      const shown = client
        .views()
        .plans.get("default")
        ?.sprints.find((each) => each.id === s.id)
      expect(shown).toMatchObject({ state: reads, version: 2 })
      expect(shown).toEqual(record(client, s.id))
      const before = sprintRequests(client).length
      // The write the sprint's menu offers in that state: a close of an active one, else a start.
      client.changeSprint("default", s.id, reads === "active" ? { rollover: null } : "SprintStart")
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(sprintRequests(client).slice(before)).toMatchObject([
        {
          path: reads === "active" ? "/api/sprints/close" : "/api/sprints/start",
          body: { sprint: s.id, version: 2 },
        },
      ])
    },
  )

  it.each(Object.keys(WRITES))(
    "is sent when nothing passed the version it names, and the server saves it: %s",
    async (kind) => {
      const { client, s } = await session()
      ;(WRITES[kind] as (typeof WRITES)[string])(client, s)
      // The plan's refresh lands before the write's turn, with the sprint as it was.
      await client.readPlan("default")

      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(sprintRequests(client)).toMatchObject([{ body: { sprint: s.id, version: 1 } }])
    },
  )
})

describe("a sprint another board's plan names active while the plan lists it planned", () => {
  it("offers no write of it until the plan's read answers it as the server has it, then closes it at that version", async () => {
    const { client, other, s, someone } = await session()
    await client.open({ kind: "plan", board: "default" })
    await client.land({ kind: "plan", board: "default" })
    await someone.start()
    await client.readPlan(other)

    expect(client.views().plans.get("default")?.sprints).toMatchObject([
      { id: s.id, state: "active", version: 1 },
    ])
    expect(client.sprintWait(s.id)).toBe("reading")
    expect(client.reading()).toContainEqual({ kind: "plan", board: "default" })
    await client.land({ kind: "plan", board: "default" })
    expect(client.sprintWait(s.id)).toBeUndefined()
    client.changeSprint("default", s.id, { rollover: null })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(sprintRequests(client)).toMatchObject([
      { path: "/api/sprints/close", body: { sprint: s.id, version: 2 } },
    ])
  })
})

describe("a sprint write the server refused at the version the server has", () => {
  it("leaves a start refused while another sprint is active at its version: a change of the sprint's days there is sent, and the server saves it", async () => {
    const { client, s, someone } = await session()
    client.changeSprint("default", s.id, "SprintStart")
    await someone.begin(await someone.add())
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })

    expect(client.sprintWait(s.id)).toBeUndefined()
    const before = sprintRequests(client).length
    client.changeSprint("default", s.id, MOVED)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(sprintRequests(client).slice(before)).toMatchObject([
      { path: "/api/sprints/update", body: { sprint: s.id, version: s.version } },
    ])
  })

  it("leaves a close refused for its rollover at its version: a close without one there is sent, and the server saves it", async () => {
    const { client, s, someone } = await session()
    await someone.start()
    const rollover = await someone.add()
    await client.readPlan("default")
    client.changeSprint("default", s.id, { rollover: rollover.id })
    await someone.remove(rollover)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })

    expect(client.sprintWait(s.id)).toBeUndefined()
    const before = sprintRequests(client).length
    client.changeSprint("default", s.id, { rollover: null })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(sprintRequests(client).slice(before)).toMatchObject([
      { path: "/api/sprints/close", body: { sprint: s.id, version: s.version + 1 } },
    ])
  })
})

describe("a sprint whose change the server refused as changed", () => {
  it("reads its plan again while the plan page shows it, and offers no write of it until a read answers it", async () => {
    const setting = await session()
    const { client, s } = setting
    await client.open({ kind: "plan", board: "default" })
    await client.land({ kind: "plan", board: "default" })
    await refusedAsChanged(MOVED)(setting)

    expect(client.sprintWait(s.id)).toBe("reading")
    expect(client.reading()).toContainEqual({ kind: "plan", board: "default" })
    await client.land({ kind: "plan", board: "default" })
    expect(client.sprintWait(s.id)).toBeUndefined()
    const before = sprintRequests(client).length
    client.changeSprint("default", s.id, "SprintDelete")
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(sprintRequests(client).slice(before)).toMatchObject([
      { path: "/api/sprints/delete", body: { sprint: s.id, version: 2 } },
    ])
  })

  it("still takes a placement into it, which the server saves there", async () => {
    const setting = await session()
    const { client, s } = setting
    await refusedAsChanged(MOVED)(setting)

    client.place("default", { key: "acme/api#2", toSprint: s.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const read = await client.readPlan("default")
    expect(read.items.find((item) => item.key === "acme/api#2")?.plan?.sprint).toBe(s.id)
  })
})
