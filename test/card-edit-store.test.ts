import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { storeBoardCard } from "../src/client/board/board-sync.ts"
import { boardQueryKey, type ShownCard } from "../src/client/board/board-view.ts"
import { planQueryKey } from "../src/client/plan/plan-view.ts"
import {
  type Board,
  CardUpdateResult,
  type Plan,
  type SavedBoardResult,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"

// What the pages' caches keep of an issue once a card edit's answer names it under the new name
// its repository took as the edit wrote it.

beforeEach(() =>
  env.DB.batch(
    ["DELETE FROM sessions", "DELETE FROM oauth_states", "DELETE FROM boards"].map((sql) =>
      env.DB.prepare(sql),
    ),
  ),
)

/** The Forgejo ids of acme/api, whose issue #7 the member assigns, and of acme/service. */
const API = 11
const SERVICE = 12

/**
 * A member of acme whose default board reads api, and whose board Both reads api and service, each
 * read with its plan into the client's caches. Then service takes another name, and `assign`
 * assigns api#7 to the member, whose repository Forgejo renames to service as the edit writes it.
 * `reading.fails` makes a gateway fail every read the client sends.
 */
const setUp = async () => {
  let renaming = false
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 7)] }),
        boardRepo("service", { id: SERVICE }),
      ]),
    ],
    intercept: (method, path) => {
      if (renaming && `${method} ${path}` === "PATCH /api/v1/repos/acme/api/issues/7") {
        renaming = false
        forgejo.renameRepo("acme", "api", "service")
      }
      return undefined
    },
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const created = await postJson(call, cookie, "/api/boards", {
    org: "acme",
    name: "Both",
    repos: ["api", "service"],
  })
  expect(created.status).toBe(200)
  const both = ((await created.json()) as SavedBoardResult).board.id
  const reading = { fails: false }
  const client = orgClient(
    (path, init) =>
      (init?.method ?? "GET") === "GET" && reading.fails
        ? Promise.resolve(Response.json({ error: "Bad gateway" }, { status: 502 }))
        : call(path, init),
    cookie,
  )
  for (const board of ["default", both]) {
    await client.readBoard(board)
    await client.readPlan(board)
  }
  forgejo.renameRepo("acme", "service", "legacy")
  const assign = async () => {
    renaming = true
    const response = await postJson(call, cookie, "/api/board/assignees", {
      org: "acme",
      repo: "api",
      repoId: API,
      number: 7,
      login: "ada",
      assigned: true,
    })
    expect(renaming).toBe(false)
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(CardUpdateResult)(await response.json()).card
  }
  const cached = (board: string) => ({
    board: client.queryClient.getQueryData<Board>(boardQueryKey("acme", board))?.cards,
    plan: client.queryClient.getQueryData<Plan>(planQueryKey("acme", board))?.items,
  })
  return { client, both, assign, cached, reading }
}

/** The keys of the cards of issue #7 among `cards`. */
const sevens = (cards: ReadonlyArray<ShownCard> | undefined) =>
  cards?.filter((card) => card.number === 7).map((card) => card.key)

describe("a card edit answered under the name its repository took as it wrote", () => {
  it("shows the issue once, under the new name, on a board and plan that read both names", async () => {
    const { client, both, assign, cached } = await setUp()
    expect(sevens(cached(both).board)).toEqual(["acme/api#7"])

    const card = await assign()
    storeBoardCard(client.queryClient, "acme", card)

    expect(card).toMatchObject({ key: "acme/service#7", repoId: API })
    const { board, plan } = cached(both)
    expect(sevens(board)).toEqual(["acme/service#7"])
    expect(sevens(plan)).toEqual(["acme/service#7"])
    expect(board?.find((each) => each.number === 7)?.assignees).toEqual([
      expect.objectContaining({ login: "ada" }),
    ])
    const views = client.views()
    expect(sevens(views.boards.get(both)?.cards)).toEqual(["acme/service#7"])
    expect(sevens(views.plans.get(both)?.items)).toEqual(["acme/service#7"])
  })

  it("leaves a board and plan that read only the old name, whose refresh then fails", async () => {
    const { client, assign, cached, reading } = await setUp()
    expect(sevens(cached("default").board)).toEqual(["acme/api#7"])

    storeBoardCard(client.queryClient, "acme", await assign())
    reading.fails = true
    const refreshed = await (await client.open({ kind: "board", board: "default" })).refetch()

    expect(refreshed.isError).toBe(true)
    const { board, plan } = cached("default")
    expect(sevens(board)).toEqual([])
    expect(sevens(plan)).toEqual([])
    const views = client.views()
    expect(sevens(views.boards.get("default")?.cards)).toEqual([])
    expect(sevens(views.plans.get("default")?.items)).toEqual([])
  })
})
