import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import type {
  CardPlan,
  CloseSprintResult,
  EpicResult,
  OpenEpics,
  PlanItem,
  PlanResult,
  SprintDeleted,
} from "../src/shared/api.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { orgClient } from "./org-client.ts"
import {
  addSprint,
  backlogPlacement,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
  planOrg,
  renamedBetweenReads,
  session,
  sprintPlacement,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type Post = (path: string, body: unknown, cookie?: string) => Promise<Response>

/** Globex, a second organization of which ada and grace are members. */
const globex = () => ({ ...acme([boardRepo("ops")]), name: "globex", full_name: "Globex" })

const errorOf = async (response: Response) =>
  ({ status: response.status, ...((await response.json()) as object) }) as {
    status: number
    code?: string
    error?: string
  }

const epicRows = async () =>
  (
    await env.DB.prepare(
      "SELECT org, id, title, state, closed_at, issue_repo_id, issue_number, version, updated_by FROM epics ORDER BY id",
    ).all()
  ).results

/** Every row an epic write could change. */
const everyRow = async () => [await epicRows(), ...(await storedRows())]

const epicOf = async (response: Response) => {
  expect(response.status).toBe(200)
  return ((await response.json()) as EpicResult).epic
}

const addEpic = async (post: Post, title = "Checkout", org = "acme") =>
  epicOf(await post("/api/epics", { org, title }))

/**
 * Adds `count` epics to `org` straight to D1, open unless told otherwise: reaching a limit is the
 * only state these tests do not make over HTTP.
 */
const fillEpics = (count: number, state: "open" | "closed" = "open", org = "acme") =>
  env.DB.batch(
    Array.from({ length: count }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO epics (org, title, state, closed_at, version, updated_at, updated_by)
         VALUES (?1, ?2, ?3, ?4, 1, 0, 'ada')`,
      ).bind(org, `Filler ${index}`, state, state === "closed" ? 0 : null),
    ),
  )

/** Puts `count` issues of repository 99, which no fixture has, into `epic` straight in D1. */
const fillEpic = (epic: number, count: number) =>
  env.DB.batch(
    generateNKeysBetween(null, null, count).map((rank, index) =>
      env.DB.prepare(
        `INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
         VALUES ('acme', 99, ?1, ?2, ?3, 0, 'ada')`,
      ).bind(index + 1, rank, epic),
    ),
  )

/** The issue fields of a plan write of acme's `repo#number`, one of planOrg's issues. */
const pointsOf = (repo: string, number: number) => ({
  org: "acme",
  repo,
  number,
  repoId: PLAN_REPO_IDS[repo],
})

/** Waits until `parties` calls have come, then lets them all go. */
const barrier = (parties: number) => {
  let arrived = 0
  let release = () => {}
  const all = new Promise<void>((resolve) => {
    release = resolve
  })
  return () => {
    arrived += 1
    if (arrived === parties) release()
    return all
  }
}

/**
 * The test D1, on which a statement or batch that holds one of the statements `hold` names waits,
 * from that call on, until two of them have come. Each request then makes every read before
 * either writes, so the statements alone decide which write wins.
 */
const racingDb = () => {
  let held:
    | { readonly statements: ReadonlyArray<string>; readonly arrive: () => Promise<void> }
    | undefined
  const texts = new WeakMap<D1PreparedStatement, string>()
  const wait = async (sql: string) => {
    if (held?.statements.some((statement) => sql.includes(statement))) await held.arrive()
  }
  const statement = (prepared: D1PreparedStatement, sql: string): D1PreparedStatement => {
    texts.set(prepared, sql)
    const bind = prepared.bind.bind(prepared)
    const first = prepared.first.bind(prepared)
    return Object.assign(prepared, {
      bind: (...values: Array<unknown>) => statement(bind(...values), sql),
      first: async () => {
        await wait(sql)
        return first()
      },
    })
  }
  const db = new Proxy(env.DB, {
    get: (target, property) => {
      if (property === "prepare") return (sql: string) => statement(target.prepare(sql), sql)
      if (property === "batch") {
        return async (statements: Array<D1PreparedStatement>) => {
          await wait(statements.map((each) => texts.get(each) ?? "").join("\n"))
          return target.batch(statements)
        }
      }
      const value: unknown = Reflect.get(target, property)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const hold = (...statements: ReadonlyArray<string>) => {
    held = { statements, arrive: barrier(2) }
  }
  return { db, hold }
}

/**
 * A session whose organization also has the archived acme/old, whose `join` adds acme's
 * `repo#number` to `epic`, or takes it out with null, as ada unless told otherwise, and whose
 * `hold` races the next two writes that run one of the statements it names.
 */
const epics = async (orgs = [planOrg()]) => {
  orgs[0]?.repos.push(
    boardRepo("old", { archived: true, issues: [boardIssue("old", 7, { title: "Frozen" })] }),
  )
  const racing = racingDb()
  const context = await session({ orgs }, { DB: racing.db })
  const idOf = (repo: string, number: number) =>
    PLAN_REPO_IDS[repo] ?? context.forgejo.issue("acme", repo, number)?.repository.id
  const join = (repo: string, number: number, epic: unknown, cookie = context.cookies.ada) =>
    context.post(
      "/api/plan/epic",
      { org: "acme", repo, number, repoId: idOf(repo, number), epic },
      cookie,
    )
  const answered = async (response: Response) => {
    expect(response.status).toBe(200)
    return (await response.json()) as PlanResult
  }
  const placed = async (repo: string, number: number) => {
    const response = await context.post("/api/plan/place", backlogPlacement(repo, number))
    return (await answered(response)).plan as CardPlan
  }
  /** Each issue's plan as ada reads the plan and the default board. */
  const read = async () => {
    const answer = await plan(await context.get("/api/plan?org=acme"))
    const board = await context.get("/api/board?org=acme")
    expect(board.status).toBe(200)
    const { cards } = (await board.json()) as { cards: ReadonlyArray<PlanItem> }
    return {
      plans: new Map(answer.items.map((item) => [item.key, item.plan])),
      cards: new Map(cards.map((card) => [card.key, card.plan])),
    }
  }
  return { ...context, join, answered, placed, read, hold: racing.hold }
}

describe("POST /api/epics", () => {
  it("adds an open epic at version 1, which GET /api/epics/open lists", async () => {
    const { get, post } = await epics()

    const epic = await addEpic(post)

    expect(epic).toEqual({ id: expect.any(Number), title: "Checkout", state: "open", version: 1 })
    const listed = await get("/api/epics/open?org=acme")
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({ epics: [{ id: epic.id, title: "Checkout" }] })
    expect(await epicRows()).toEqual([
      {
        org: "acme",
        id: epic.id,
        title: "Checkout",
        state: "open",
        closed_at: null,
        issue_repo_id: null,
        issue_number: null,
        version: 1,
        updated_by: "ada",
      },
    ])
  })

  it("adds two epics of the same title, and names the organization in any case", async () => {
    const { get, post } = await epics()

    const first = await addEpic(post, "Checkout", "ACME")
    const second = await addEpic(post, "Checkout")

    expect(second.id).not.toBe(first.id)
    expect(await get("/api/epics/open?org=Acme").then((response) => response.json())).toEqual({
      epics: [
        { id: first.id, title: "Checkout" },
        { id: second.id, title: "Checkout" },
      ],
    })
    expect((await epicRows()).map((row) => row.org)).toEqual(["acme", "acme"])
  })

  it.each([
    ["an empty title", ""],
    ["a title with spaces around it", " Checkout"],
    ["a title of 256 characters", "x".repeat(256)],
    ["no title", undefined],
  ])("answers 400 to %s and adds nothing", async (_, title) => {
    const { post } = await epics()

    const response = await post("/api/epics", { org: "acme", title })

    expect(response.status).toBe(400)
    expect(await epicRows()).toEqual([])
  })

  it("takes a title of 255 characters", async () => {
    const { post } = await epics()

    expect((await addEpic(post, "x".repeat(255))).title).toHaveLength(255)
  })

  it("answers 400 to a 101st open epic, and adds the 100th beside closed ones", async () => {
    const { post } = await epics()
    await fillEpics(99)
    await fillEpics(5, "closed")

    const hundredth = await post("/api/epics", { org: "acme", title: "The hundredth" })
    const full = await post("/api/epics", { org: "acme", title: "One too many" })

    expect(hundredth.status).toBe(200)
    expect(await errorOf(full)).toEqual({
      status: 400,
      error: "An organization can have at most 100 open epics",
    })
    expect(await epicRows()).toHaveLength(105)
  })

  it("adds an epic to another organization while one has 100 open", async () => {
    const { post } = await epics([planOrg(), globex()])
    await fillEpics(100)

    const theirs = await addEpic(post, "Ops", "globex")

    expect(theirs.state).toBe("open")
  })

  it("lets only one of two members add the 100th open epic at the same moment", async () => {
    const { post, cookies, hold } = await epics()
    await fillEpics(99)
    hold(PLAN_SQL["epic-create"])

    const responses = await Promise.all([
      post("/api/epics", { org: "acme", title: "Ada's" }),
      post("/api/epics", { org: "acme", title: "Grace's" }, cookies.grace),
    ])

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400])
    expect((await epicRows()).filter((row) => row.state === "open")).toHaveLength(100)
  })

  it("answers 404 for an organization Forgejo does not show the user, and adds nothing", async () => {
    const { post } = await epics([
      planOrg(),
      { ...globex(), members: ["grace"], hiddenFrom: ["ada"] },
    ])

    const hidden = await post("/api/epics", { org: "globex", title: "Checkout" })

    expect(hidden.status).toBe(404)
    expect(await epicRows()).toEqual([])
  })
})

describe("POST /api/epics/import", () => {
  it("answers 404, reads nothing of Forgejo, and adds nothing", async () => {
    const { forgejo, post } = await epics()
    forgejo.requests.length = 0

    const response = await post("/api/epics/import", {
      org: "acme",
      repos: ["api", "web"],
      dryRun: false,
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error:
        "Tabulo does not answer this request; if this page was open across an update, reload it",
    })
    expect(forgejo.requests).toEqual([])
    expect(await everyRow()).toEqual([[], [], []])
  })
})

describe("an epic's title", () => {
  // Cutting the string splits its last character, which leaves a lone surrogate.
  const splitPair = `${"A".repeat(254)}🚀`.slice(0, 255)

  it.each([
    ["a lone surrogate at the limit", splitPair],
    ["a lone low surrogate", "A\udc00B"],
    ["a NUL first", "\u0000B"],
    ["a NUL inside", "A\u0000B"],
    ["256 emoji", "🚀".repeat(256)],
  ])("answers 400 to %s on both routes, and changes nothing", async (_, title) => {
    const { post } = await epics()
    const epic = await addEpic(post)
    const before = await epicRows()

    const created = await post("/api/epics", { org: "acme", title })
    const updated = await post("/api/epics/update", {
      org: "acme",
      epic: epic.id,
      version: 1,
      title,
      state: "open",
    })

    expect(created.status).toBe(400)
    expect(updated.status).toBe(400)
    expect(await epicRows()).toEqual(before)
  })

  it.each([
    ["255 characters, the last an emoji", `${"A".repeat(254)}🚀`],
    ["255 emoji", "🚀".repeat(255)],
    ["a tab inside", "Check\tout"],
  ])(
    "takes %s on both routes, answers it unchanged, and closes the epic with it",
    async (_, title) => {
      const { get, post } = await epics()
      const created = await addEpic(post, title)
      const other = await addEpic(post, "Checkout")
      const renamed = await epicOf(
        await post("/api/epics/update", {
          org: "acme",
          epic: other.id,
          version: 1,
          title,
          state: "open",
        }),
      )
      const listed = ((await (await get("/api/epics/open?org=acme")).json()) as OpenEpics).epics

      expect([created.title, renamed.title, ...listed.map((epic) => epic.title)]).toEqual(
        Array(4).fill(title),
      )
      for (const epic of listed) {
        const version = epic.id === created.id ? 1 : 2
        const closed = await post("/api/epics/update", {
          org: "acme",
          epic: epic.id,
          version,
          title: epic.title,
          state: "closed",
        })
        expect(await epicOf(closed)).toEqual({ ...epic, state: "closed", version: version + 1 })
      }
    },
  )
})

describe("GET /api/epics/open", () => {
  it("lists the open epics by title to anyone who can see the organization", async () => {
    const { get, post, cookies } = await epics()
    const zeta = await addEpic(post, "Zeta")
    const alpha = await addEpic(post, "Alpha")
    const gone = await addEpic(post, "Archived")
    await epicOf(
      await post("/api/epics/update", {
        org: "acme",
        epic: gone.id,
        version: 1,
        title: "Archived",
        state: "closed",
      }),
    )

    // Linus is no member of acme, which Forgejo shows him.
    const response = await get("/api/epics/open?org=acme", cookies.linus)

    expect(response.status).toBe(200)
    expect((await response.json()) as OpenEpics).toEqual({
      epics: [
        { id: alpha.id, title: "Alpha" },
        { id: zeta.id, title: "Zeta" },
      ],
    })
  })

  it("orders titles as people read them, case and accents aside, then by id", async () => {
    const { get, post } = await epics()
    const added = []
    for (const title of ["beta", "Zeta", "alpha", "Ärger", "Alpha"]) {
      added.push(await addEpic(post, title))
    }
    const [beta, zeta, alpha, arger, upperAlpha] = added

    const response = await get("/api/epics/open?org=acme")

    expect(((await response.json()) as OpenEpics).epics.map((epic) => epic.id)).toEqual(
      [alpha, upperAlpha, arger, beta, zeta].map((epic) => epic?.id),
    )
  })

  it("answers 404 for a hidden organization and 400 for no organization", async () => {
    const { get } = await epics([
      planOrg(),
      { ...globex(), members: ["grace"], hiddenFrom: ["ada"] },
    ])

    expect((await get("/api/epics/open?org=globex")).status).toBe(404)
    expect((await get("/api/epics/open")).status).toBe(400)
  })
})

describe("POST /api/epics/update", () => {
  const update = (epic: number, version: number, fields: Record<string, unknown> = {}) => ({
    org: "acme",
    epic,
    version,
    title: "Checkout",
    state: "open",
    ...fields,
  })

  it("renames and closes an epic at version 2, and keeps when it first closed", async () => {
    const { get, post } = await epics()
    const epic = await addEpic(post)

    const closed = await epicOf(
      await post("/api/epics/update", update(epic.id, 1, { title: "Payments", state: "closed" })),
    )
    await env.DB.prepare("UPDATE epics SET closed_at = 5").run()
    const renamed = await epicOf(
      await post("/api/epics/update", update(epic.id, 2, { title: "Billing", state: "closed" })),
    )

    expect(closed).toEqual({ id: epic.id, title: "Payments", state: "closed", version: 2 })
    expect(renamed).toEqual({ id: epic.id, title: "Billing", state: "closed", version: 3 })
    expect(await epicRows()).toMatchObject([{ closed_at: 5 }])
    expect(await get("/api/epics/open?org=acme").then((response) => response.json())).toEqual({
      epics: [],
    })
  })

  it("reopens a closed epic, which forgets when it closed", async () => {
    const { get, post } = await epics()
    const epic = await addEpic(post)
    await epicOf(await post("/api/epics/update", update(epic.id, 1, { state: "closed" })))

    const reopened = await epicOf(await post("/api/epics/update", update(epic.id, 2)))

    expect(reopened).toEqual({ ...epic, version: 3 })
    expect(await epicRows()).toMatchObject([{ state: "open", closed_at: null }])
    expect(await get("/api/epics/open?org=acme").then((response) => response.json())).toEqual({
      epics: [{ id: epic.id, title: "Checkout" }],
    })
  })

  it("answers 409 plan_changed at a stale version, and changes nothing", async () => {
    const { post } = await epics()
    const epic = await addEpic(post)
    await epicOf(await post("/api/epics/update", update(epic.id, 1, { title: "Payments" })))
    const before = await epicRows()

    const response = await post("/api/epics/update", update(epic.id, 1, { title: "Stale" }))

    expect(await errorOf(response)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await epicRows()).toEqual(before)
  })

  it("answers 400 to reopening an epic while 100 are open, and reopens it at 99", async () => {
    const { post } = await epics()
    const epic = await addEpic(post)
    await epicOf(await post("/api/epics/update", update(epic.id, 1, { state: "closed" })))
    await fillEpics(100)

    const full = await post("/api/epics/update", update(epic.id, 2))
    // Renaming it while it stays closed counts against no limit.
    const renamed = await post(
      "/api/epics/update",
      update(epic.id, 2, { title: "Payments", state: "closed" }),
    )
    await env.DB.prepare("DELETE FROM epics WHERE title = 'Filler 0'").run()
    const reopened = await post("/api/epics/update", update(epic.id, 3, { title: "Payments" }))

    expect(await errorOf(full)).toEqual({
      status: 400,
      error: "An organization can have at most 100 open epics",
    })
    expect(renamed.status).toBe(200)
    expect(await epicOf(reopened)).toMatchObject({ state: "open", version: 4 })
  })

  it("renames an open epic while 100 are open", async () => {
    const { post } = await epics()
    await fillEpics(99)
    const epic = await addEpic(post)

    const renamed = await epicOf(
      await post("/api/epics/update", update(epic.id, 1, { title: "Payments" })),
    )

    expect(renamed).toMatchObject({ title: "Payments", state: "open", version: 2 })
  })

  it("adds one to the revision of each of the epic's plans when it renames it, and changes nothing else", async () => {
    const { post, join, answered, placed, read } = await epics()
    const epic = await addEpic(post)
    const other = await addEpic(post, "Other")
    const sprint = await addSprint(post)
    await answered(await post("/api/plan/place", sprintPlacement("api", 1, sprint.id)))
    await answered(await post("/api/plan/points", { ...pointsOf("api", 1), points: 5 }))
    await answered(await join("api", 1, epic.id))
    await answered(await join("web", 9, epic.id))
    await answered(await join("api", 2, other.id))
    await placed("secret", 4)
    const [plans] = await storedRows()

    const renamed = await epicOf(
      await post("/api/epics/update", update(epic.id, 1, { title: "Payments" })),
    )

    expect(renamed).toMatchObject({ title: "Payments", version: 2 })
    const [after] = await storedRows()
    expect(after).toEqual(
      plans?.map((row) =>
        row.epic_id === epic.id ? { ...row, revision: Number(row.revision) + 1 } : row,
      ),
    )
    const { plans: listed, cards } = await read()
    for (const shown of [listed, cards]) {
      expect(shown.get("acme/api#1")).toEqual({
        rank: expect.any(String),
        sprint: sprint.id,
        points: 5,
        epic: { id: epic.id, title: "Payments" },
        listChanges: 1,
        revision: 4,
      })
      expect(shown.get("acme/web#9")).toMatchObject({ revision: 2, epic: { title: "Payments" } })
      expect(shown.get("acme/api#2")).toMatchObject({ revision: 1, epic: { title: "Other" } })
    }
  })

  it("keeps two answers of one revision the same plan: a join's answer and a read after a rename", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    const joined = (await answered(await join("api", 1, epic.id))).plan

    await epicOf(await post("/api/epics/update", update(epic.id, 1, { title: "Payments" })))

    const { plans } = await read()
    const now = plans.get("acme/api#1")
    expect(joined).toMatchObject({ revision: 1, epic: { title: "Checkout" } })
    expect(now).toMatchObject({ revision: 2, epic: { title: "Payments" } })
  })

  it("touches no plan on a change of state alone, an unchanged title, a stale version, or a refused reopening", async () => {
    const { post, join, answered } = await epics()
    const epic = await addEpic(post)
    await answered(await join("api", 1, epic.id))
    await answered(await join("web", 9, epic.id))
    const [plans] = await storedRows()

    const closed = await post("/api/epics/update", update(epic.id, 1, { state: "closed" }))
    const same = await post("/api/epics/update", update(epic.id, 2, { state: "closed" }))
    const stale = await post("/api/epics/update", update(epic.id, 1, { title: "Stale" }))
    await fillEpics(100)
    const full = await post("/api/epics/update", update(epic.id, 3, { title: "Payments" }))

    expect(await epicOf(closed)).toMatchObject({ title: "Checkout", version: 2 })
    expect(await epicOf(same)).toMatchObject({ title: "Checkout", version: 3 })
    expect(await errorOf(stale)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await errorOf(full)).toMatchObject({ status: 400 })
    expect((await storedRows())[0]).toEqual(plans)
    expect(await epicRows()).toContainEqual(
      expect.objectContaining({ id: epic.id, title: "Checkout", state: "closed", version: 3 }),
    )
  })

  it("answers 400 to an invalid title or state, and changes nothing", async () => {
    const { post } = await epics()
    const epic = await addEpic(post)
    const before = await epicRows()

    for (const fields of [{ title: "" }, { title: "x".repeat(256) }, { state: "done" }]) {
      expect((await post("/api/epics/update", update(epic.id, 1, fields))).status).toBe(400)
    }
    expect(await epicRows()).toEqual(before)
  })

  it("lets only one of two members change an epic from the same version", async () => {
    const { post, cookies, hold } = await epics()
    const epic = await addEpic(post)
    hold(PLAN_SQL["epic-update"])

    const responses = await Promise.all([
      post("/api/epics/update", update(epic.id, 1, { title: "Ada's" })),
      post("/api/epics/update", update(epic.id, 1, { title: "Grace's" }), cookies.grace),
    ])

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
    expect(await epicRows()).toMatchObject([{ version: 2 }])
  })

  it("lets only one of two members reopen an epic while 99 are open", async () => {
    const { post, cookies, hold } = await epics()
    const first = await addEpic(post, "First")
    const second = await addEpic(post, "Second")
    for (const epic of [first, second]) {
      await epicOf(
        await post("/api/epics/update", update(epic.id, 1, { title: epic.title, state: "closed" })),
      )
    }
    await fillEpics(99)
    hold(PLAN_SQL["epic-update"])

    const responses = await Promise.all([
      post("/api/epics/update", update(first.id, 2, { title: "First" })),
      post("/api/epics/update", update(second.id, 2, { title: "Second" }), cookies.grace),
    ])

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400])
    expect((await epicRows()).filter((row) => row.state === "open")).toHaveLength(100)
  })
})

describe("POST /api/epics/delete", () => {
  it("deletes an epic, whose issues keep their rank, sprint, estimate, and count of list changes", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    const other = await addEpic(post, "Other")
    const sprint = await addSprint(post)
    expect((await post("/api/plan/place", sprintPlacement("api", 1, sprint.id))).status).toBe(200)
    await answered(await post("/api/plan/points", { ...pointsOf("api", 1), points: 5 }))
    await answered(await join("api", 1, epic.id))
    await answered(await join("web", 9, epic.id))
    await answered(await join("api", 2, other.id))
    const [plans] = await storedRows()

    const response = await post("/api/epics/delete", { org: "acme", epic: epic.id, version: 1 })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({})
    expect(await epicRows()).toMatchObject([{ id: other.id }])
    const [after] = await storedRows()
    expect(after).toEqual(
      plans?.map((row) =>
        row.epic_id === epic.id
          ? {
              ...row,
              epic_id: null,
              revision: Number(row.revision) + 1,
              updated_at: expect.any(Number),
            }
          : row,
      ),
    )
    const { plans: listed, cards } = await read()
    for (const shown of [listed, cards]) {
      expect(shown.get("acme/api#1")).toMatchObject({ sprint: sprint.id, points: 5, epic: null })
      expect(shown.get("acme/web#9")).toMatchObject({ sprint: null, epic: null })
      expect(shown.get("acme/api#2")?.epic).toEqual({ id: other.id, title: "Other" })
    }
  })

  it("answers 409 plan_changed at a stale version, and changes nothing", async () => {
    const { post, join, answered } = await epics()
    const epic = await addEpic(post)
    await answered(await join("api", 1, epic.id))
    await epicOf(
      await post("/api/epics/update", {
        org: "acme",
        epic: epic.id,
        version: 1,
        title: "Payments",
        state: "open",
      }),
    )
    const before = await everyRow()

    const response = await post("/api/epics/delete", { org: "acme", epic: epic.id, version: 1 })

    expect(await errorOf(response)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await everyRow()).toEqual(before)
  })

  it("leaves an issue in the epic or out of it, whichever write comes first, when a member adds it while another deletes the epic", async () => {
    const { post, join, cookies, hold } = await epics()
    const epic = await addEpic(post)
    hold(PLAN_SQL["plan-epic"], PLAN_SQL["epic-delete-2"])

    const [joined, deleted] = await Promise.all([
      join("api", 1, epic.id),
      post("/api/epics/delete", { org: "acme", epic: epic.id, version: 1 }, cookies.grace),
    ])

    expect(deleted.status).toBe(200)
    expect([200, 404]).toContain(joined.status)
    expect(await epicRows()).toEqual([])
    // Either the deletion took the issue out of the epic, or the epic was gone when it came.
    const [plans] = await storedRows()
    expect(plans?.map((row) => row.epic_id)).toEqual(joined.status === 200 ? [null] : [])
  })
})

describe("a non-member", () => {
  it("gets 403 from every epic write, before Tabulo reads an issue, and changes nothing", async () => {
    const { post, join, cookies, forgejo } = await epics()
    const epic = await addEpic(post)
    const before = await everyRow()
    const version = { org: "acme", epic: epic.id, version: 1 }

    const epicWrites = [
      await post("/api/epics", { org: "acme", title: "Mine" }, cookies.linus),
      await post("/api/epics/update", { ...version, title: "Mine", state: "open" }, cookies.linus),
      await post("/api/epics/delete", version, cookies.linus),
    ]
    const planWrites = [
      await join("api", 1, epic.id, cookies.linus),
      await join("api", 1, null, cookies.linus),
    ]

    for (const response of epicWrites) {
      expect(await errorOf(response)).toEqual({
        status: 403,
        error: "Only members of acme can change its epics",
      })
    }
    for (const response of planWrites) {
      expect(await errorOf(response)).toEqual({
        status: 403,
        error: "Only members of acme can change its plans",
      })
    }
    expect(forgejo.requests.filter(({ path }) => path.startsWith("/api/v1/repos/"))).toEqual([])
    expect(await everyRow()).toEqual(before)
  })
})

describe("an epic write of another organization's epic or none", () => {
  it("answers 404 epic_not_found to every write, and names nothing of the epic", async () => {
    const { post, join } = await epics([planOrg(), globex()])
    const theirs = await addEpic(post, "Globex secret", "globex")
    // A closed epic would answer 409 to a write in its own organization.
    await epicOf(
      await post("/api/epics/update", {
        org: "globex",
        epic: theirs.id,
        version: 1,
        title: "Globex secret",
        state: "closed",
      }),
    )
    const before = await everyRow()
    const version = { epic: theirs.id, version: 1 }

    const writes = [
      await join("api", 1, theirs.id),
      await join("api", 1, 999_999),
      await post("/api/epics/update", {
        org: "acme",
        ...version,
        title: "Mine now",
        state: "open",
      }),
      await post("/api/epics/delete", { org: "acme", ...version }),
    ]

    for (const response of writes) {
      expect(await errorOf(response)).toEqual({
        status: 404,
        code: "epic_not_found",
        error: "There is no such epic",
      })
    }
    expect(await everyRow()).toEqual(before)
  })
})

describe("POST /api/plan/epic", () => {
  it("adds an issue to an epic, which GET /api/plan and GET /api/board show", async () => {
    const { post, join, answered, placed, read } = await epics()
    const epic = await addEpic(post)
    const before = await placed("api", 1)

    const answer = await answered(await join("api", 1, epic.id))

    expect(answer).toEqual({
      key: "acme/api#1",
      repoId: PLAN_REPO_IDS.api,
      number: 1,
      // Placed, then added to the epic: the second write of the plan, and no change of list.
      plan: { ...before, epic: { id: epic.id, title: "Checkout" }, revision: 2 },
    })
    const { plans, cards } = await read()
    expect(plans.get("acme/api#1")).toEqual(answer.plan)
    expect(cards.get("acme/api#1")).toEqual(answer.plan)
  })

  it("keeps an issue's rank, sprint, estimate, and count of list changes", async () => {
    const { post, join, answered } = await epics()
    const epic = await addEpic(post)
    const sprint = await addSprint(post)
    const placed = await answered(
      await post("/api/plan/place", sprintPlacement("api", 1, sprint.id)),
    )
    const estimated = await answered(
      await post("/api/plan/points", { ...pointsOf("api", 1), points: 8 }),
    )

    const answer = await answered(await join("api", 1, epic.id))

    expect(estimated.plan).toMatchObject({ sprint: sprint.id, points: 8, listChanges: 1 })
    expect(answer.plan).toEqual({
      ...estimated.plan,
      epic: { id: epic.id, title: "Checkout" },
      revision: Number(estimated.plan?.revision) + 1,
    })
    expect(answer.plan?.rank).toBe(placed.plan?.rank)
  })

  it("gives an issue without a plan one at the bottom of the backlog, after the plans the user cannot see", async () => {
    const { post, join, answered, placed, cookies, read } = await epics()
    const epic = await addEpic(post)
    await placed("api", 1)
    // Grace cannot read acme/secret, whose plan is the organization's last.
    const hidden = await placed("secret", 4)

    const answer = await answered(await join("web", 9, epic.id, cookies.grace))

    expect(answer.plan).toEqual({
      rank: expect.any(String),
      sprint: null,
      points: null,
      epic: { id: epic.id, title: "Checkout" },
      listChanges: 0,
      revision: 1,
    })
    expect((answer.plan?.rank ?? "") > hidden.rank).toBe(true)
    expect((await read()).plans.get("acme/web#9")).toEqual(answer.plan)
  })

  it("moves an issue out of the epic it was in", async () => {
    const { post, join, answered, read } = await epics()
    const first = await addEpic(post, "First")
    const second = await addEpic(post, "Second")
    await answered(await join("api", 1, first.id))

    const answer = await answered(await join("api", 1, second.id))

    expect(answer.plan?.epic).toEqual({ id: second.id, title: "Second" })
    expect(answer.plan?.revision).toBe(2)
    expect((await read()).plans.get("acme/api#1")?.epic).toEqual({ id: second.id, title: "Second" })
  })

  it("takes an issue out of its epic with null, and keeps the rest of its plan", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    const joined = await answered(await join("api", 1, epic.id))
    await answered(await post("/api/plan/points", { ...pointsOf("api", 1), points: 3 }))

    const answer = await answered(await join("api", 1, null))

    expect(answer.plan).toEqual({
      ...joined.plan,
      points: 3,
      epic: null,
      revision: 3,
    })
    const { plans, cards } = await read()
    expect(plans.get("acme/api#1")).toEqual(answer.plan)
    expect(cards.get("acme/api#1")).toEqual(answer.plan)
  })

  it("answers plan: null to null for an issue without a plan, and creates none", async () => {
    const { join, answered, read } = await epics()
    const before = await everyRow()

    const answer = await answered(await join("web", 9, null))

    expect(answer).toEqual({ key: "acme/web#9", repoId: PLAN_REPO_IDS.web, number: 9, plan: null })
    expect(await everyRow()).toEqual(before)
    expect((await read()).plans.get("acme/web#9")).toBeNull()
  })

  it("answers 409 plan_changed for a closed epic, and changes nothing", async () => {
    const { post, join, answered } = await epics()
    const epic = await addEpic(post)
    const other = await addEpic(post, "Payments")
    await answered(await join("web", 9, epic.id))
    // api#1 is in another, open epic, which a refused join must leave it in.
    await answered(await join("api", 1, other.id))
    await epicOf(
      await post("/api/epics/update", {
        org: "acme",
        epic: epic.id,
        version: 1,
        title: "Checkout",
        state: "closed",
      }),
    )
    const before = await everyRow()

    const planned = await join("api", 1, epic.id)
    const unplanned = await join("api", 2, epic.id)

    expect(await errorOf(planned)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await errorOf(unplanned)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await everyRow()).toEqual(before)
  })

  it("keeps a closed epic's issues in it, and takes one out with null", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    await answered(await join("api", 1, epic.id))
    await answered(await join("web", 9, epic.id))
    await epicOf(
      await post("/api/epics/update", {
        org: "acme",
        epic: epic.id,
        version: 1,
        title: "Shipped",
        state: "closed",
      }),
    )

    const out = await answered(await join("web", 9, null))

    expect(out.plan?.epic).toBeNull()
    expect((await read()).plans.get("acme/api#1")?.epic).toEqual({ id: epic.id, title: "Shipped" })
  })

  it("answers 400 to a 201st issue, takes the 200th, and keeps one already in the epic", async () => {
    const { post, join, answered } = await epics()
    const epic = await addEpic(post)
    await fillEpic(epic.id, 199)

    const hundredth = await join("api", 1, epic.id)
    const again = await join("api", 1, epic.id)
    const full = await join("web", 9, epic.id)

    expect((await answered(hundredth)).plan?.epic?.id).toBe(epic.id)
    expect((await answered(again)).plan?.revision).toBe(2)
    expect(await errorOf(full)).toEqual({
      status: 400,
      error: "An epic holds at most 200 issues",
    })
    expect((await storedRows())[0]?.filter((row) => row.epic_id === epic.id)).toHaveLength(200)
  })

  it("lets only one of two members add the 200th issue at the same moment", async () => {
    const { post, join, cookies, hold } = await epics()
    const epic = await addEpic(post)
    await fillEpic(epic.id, 199)
    hold(PLAN_SQL["plan-epic"])

    const responses = await Promise.all([
      join("api", 1, epic.id),
      join("web", 9, epic.id, cookies.grace),
    ])

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400])
    expect((await storedRows())[0]?.filter((row) => row.epic_id === epic.id)).toHaveLength(200)
  })

  it("answers 409 to an issue added while another member closes the epic, or adds it first", async () => {
    const { post, join, cookies, hold } = await epics()
    const epic = await addEpic(post)
    hold(PLAN_SQL["plan-epic"], PLAN_SQL["epic-update"])

    const [joined, closed] = await Promise.all([
      join("api", 1, epic.id),
      post(
        "/api/epics/update",
        { org: "acme", epic: epic.id, version: 1, title: "Checkout", state: "closed" },
        cookies.grace,
      ),
    ])

    expect(closed.status).toBe(200)
    expect([200, 409]).toContain(joined.status)
    const [plans] = await storedRows()
    expect(plans?.map((row) => row.epic_id)).toEqual(joined.status === 200 ? [epic.id] : [])
  })

  it.each([
    ["an archived repository", "old", 7, "ada", 403],
    ["a pull request", "api", 5, "ada", 400],
    ["an issue the user cannot read", "secret", 4, "grace", 404],
    ["an issue Forgejo does not have", "api", 99, "ada", 404],
    ["a repository name that is not one", "api#1", 1, "ada", 400],
  ] as const)("refuses %s and changes nothing", async (_, repo, number, user, status) => {
    const { post, join, cookies } = await epics()
    const epic = await addEpic(post)
    const before = await everyRow()

    const response = await join(repo, number, epic.id, cookies[user])

    expect(response.status).toBe(status)
    expect(await everyRow()).toEqual(before)
  })

  it.each([
    ["no epic", undefined],
    ["an epic of 0", 0],
    ["an epic named by a string", "1"],
  ])("answers 400 to %s, and changes nothing", async (_, value) => {
    const { join } = await epics()
    const before = await everyRow()

    expect((await join("api", 1, value)).status).toBe(400)
    expect(await everyRow()).toEqual(before)
  })

  it("answers 409 issue_replaced when another repository took the name since the member saw the issue", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, join, answered, forgejo } = await epics([org])
    const epic = await addEpic(post)
    await answered(await join("web", 9, epic.id))
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await everyRow()

    const response = await post("/api/plan/epic", {
      ...pointsOf("web", 9),
      epic: null,
    })

    expect(await errorOf(response)).toMatchObject({ status: 409, code: "issue_replaced" })
    expect(await everyRow()).toEqual(before)
  })

  it("answers 409 issue_replaced, not 404, when the repository that took the name has no such issue", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next"))
    const { post, forgejo } = await epics([org])
    const epic = await addEpic(post)
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const before = await everyRow()

    const response = await post("/api/plan/epic", { ...pointsOf("web", 9), epic: epic.id })

    expect(await errorOf(response)).toMatchObject({ status: 409, code: "issue_replaced" })
    expect(await everyRow()).toEqual(before)
  })

  it("answers 409 off_board when the repository is renamed between its reads, and writes nothing", async () => {
    const { post, rename } = await renamedBetweenReads("/api/v1/repos/acme/web/issues/9", [
      ["web", "site"],
    ])
    const epic = await addEpic(post)
    const before = await everyRow()
    rename()

    const response = await post("/api/plan/epic", { ...pointsOf("web", 9), epic: epic.id })

    expect(await errorOf(response)).toEqual({
      status: 409,
      code: "off_board",
      error: "web was renamed or transferred",
    })
    expect(await everyRow()).toEqual(before)
  })
})

describe("an issue's epic", () => {
  it("shows its new title in the next read of the plan and the board once renamed", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    await answered(await join("api", 1, epic.id))

    await epicOf(
      await post("/api/epics/update", {
        org: "acme",
        epic: epic.id,
        version: 1,
        title: "Payments",
        state: "open",
      }),
    )

    const { plans, cards } = await read()
    expect(plans.get("acme/api#1")?.epic).toEqual({ id: epic.id, title: "Payments" })
    expect(cards.get("acme/api#1")?.epic).toEqual({ id: epic.id, title: "Payments" })
    // A write's answer reads the title with the plan it wrote.
    const estimated = await answered(
      await post("/api/plan/points", { ...pointsOf("api", 1), points: 2 }),
    )
    expect(estimated.plan?.epic).toEqual({ id: epic.id, title: "Payments" })
  })

  it("shows its new title on the page once the plan reads it, beside a board read before the rename", async () => {
    const { call, cookies, post, join, answered } = await epics()
    const epic = await addEpic(post)
    await answered(await join("api", 1, epic.id))
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")

    await epicOf(
      await post("/api/epics/update", {
        org: "acme",
        epic: epic.id,
        version: 1,
        title: "Payments",
        state: "open",
      }),
    )
    // The Plan page reads again; the board's read stays cached from before the rename.
    await client.readPlan("default")

    const views = client.views()
    const shown = { id: epic.id, title: "Payments" }
    expect(
      views.plans.get("default")?.items.find((item) => item.key === "acme/api#1")?.plan?.epic,
    ).toEqual(shown)
    expect(
      views.boards.get("default")?.cards.find((card) => card.key === "acme/api#1")?.plan?.epic,
    ).toEqual(shown)
  })

  it("stays when its repository is renamed", async () => {
    const { post, join, answered, read, forgejo } = await epics()
    const epic = await addEpic(post)
    await answered(await join("web", 9, epic.id))

    forgejo.renameRepo("acme", "web", "site")

    expect((await read()).plans.get("acme/site#9")?.epic).toEqual({
      id: epic.id,
      title: "Checkout",
    })
  })

  it("stays when the card moves on the board", async () => {
    const { post, join, answered, placed, read, forgejo } = await epics()
    const epic = await addEpic(post)
    await placed("api", 2)
    await answered(await join("api", 1, epic.id))

    const moved = await post("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: forgejo.repoId("acme", "api"),
      number: 1,
      fromColumn: "todo",
      toColumn: "Status/In Progress",
      place: {
        _tag: "Between",
        afterKey: null,
        beforeKey: "acme/api#2",
        beforeRepoId: forgejo.repoId("acme", "api"),
      },
    })

    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({
      card: { key: "acme/api#1", plan: { epic: { id: epic.id, title: "Checkout" } } },
      orderSaved: true,
    })
    const { plans, cards } = await read()
    expect(plans.get("acme/api#1")?.epic?.id).toBe(epic.id)
    expect(cards.get("acme/api#1")?.epic?.id).toBe(epic.id)
  })

  it("stays when the issue is placed in the plan", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    const sprint = await addSprint(post)
    await answered(await join("api", 1, epic.id))

    const placed = await answered(
      await post("/api/plan/place", sprintPlacement("api", 1, sprint.id)),
    )

    expect(placed.plan).toMatchObject({
      sprint: sprint.id,
      epic: { id: epic.id, title: "Checkout" },
      listChanges: 1,
      revision: 2,
    })
    expect((await read()).plans.get("acme/api#1")).toEqual(placed.plan)
  })

  it("stays when the issue is estimated, and when its estimate is cleared", async () => {
    const { post, join, answered } = await epics()
    const epic = await addEpic(post)
    await answered(await join("api", 1, epic.id))
    const expected = { id: epic.id, title: "Checkout" }

    const estimated = await answered(
      await post("/api/plan/points", { ...pointsOf("api", 1), points: 5 }),
    )
    const cleared = await answered(
      await post("/api/plan/points", { ...pointsOf("api", 1), points: null }),
    )

    expect(estimated.plan?.epic).toEqual(expected)
    expect(cleared.plan?.epic).toEqual(expected)
  })

  it("stays when its sprint closes, and when its sprint is deleted", async () => {
    const { post, join, answered, read } = await epics()
    const epic = await addEpic(post)
    const expected = { id: epic.id, title: "Checkout" }
    const closing = await addSprint(post, { name: "Closing" })
    const deleting = await addSprint(post, { name: "Deleting" })
    for (const [repo, number, sprint] of [
      ["api", 1, closing.id],
      ["web", 9, deleting.id],
    ] as const) {
      await answered(await post("/api/plan/place", sprintPlacement(repo, number, sprint)))
      await answered(await join(repo, number, epic.id))
    }
    const started = await post("/api/sprints/start", {
      org: "acme",
      sprint: closing.id,
      version: 1,
    })
    expect(started.status).toBe(200)

    const closed = await post("/api/sprints/close", {
      org: "acme",
      sprint: closing.id,
      version: 2,
      rollover: null,
    })
    const deleted = await post("/api/sprints/delete", {
      org: "acme",
      sprint: deleting.id,
      version: 1,
    })

    expect(closed.status).toBe(200)
    expect(((await closed.json()) as CloseSprintResult).moved).toEqual([
      expect.objectContaining({
        key: "acme/api#1",
        plan: expect.objectContaining({ epic: expected }),
      }),
    ])
    expect(deleted.status).toBe(200)
    expect(((await deleted.json()) as SprintDeleted).returned).toEqual([
      expect.objectContaining({
        key: "acme/web#9",
        plan: expect.objectContaining({ epic: expected }),
      }),
    ])
    const { plans } = await read()
    expect(plans.get("acme/api#1")).toMatchObject({ sprint: null, epic: expected })
    expect(plans.get("acme/web#9")).toMatchObject({ sprint: null, epic: expected })
  })
})
