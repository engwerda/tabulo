import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { columnCards } from "../src/client/board/board-view.ts"
import type { OrgViews } from "../src/client/board/projection.ts"
import { planLists } from "../src/client/plan/plan-view.ts"
import type { Board, BoardCard, Plan } from "../src/shared/api.ts"
import { compareCardOrder } from "../src/shared/card-order.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, backlog, boardIssue, boardRepo, inProgress, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"

// Random boards over random repositories and hidden columns, random moves and placements queued on
// them, and the projection checked against the server at every step: what every board and plan
// shows while the writes wait, as each is confirmed, and once all are saved.

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

/** Deterministic numbers below `n`, from `seed`. */
const randomFrom = (seed: number) => {
  let state = seed
  return (n: number) => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state % n
  }
}

const REPOS = ["api", "mobile", "web", "docs"] as const
const COLUMNS = ["todo", backlog.name, inProgress.name, review.name, "done"] as const
const STATUS = { [backlog.name]: backlog, [inProgress.name]: inProgress, [review.name]: review }

const issueIn = (repo: string, number: number, column: string): FakeIssue => {
  const label = STATUS[column]
  return column === "done"
    ? boardIssue(repo, number, { state: "closed", closed_at: "2026-11-05T00:00:00Z" })
    : boardIssue(repo, number, { labels: label === undefined ? [] : [label] })
}

/** A board's cards by column, in order. */
const boardLayout = (board: Board) =>
  Object.fromEntries(
    board.columns.map((column) => [
      column.key,
      columnCards(board.cards, column.key).map((card) => card.key),
    ]),
  )

/** A plan's lists, in order. */
const planLayout = (plan: Plan) => {
  const lists = planLists(plan)
  return {
    backlog: lists.backlog.map((item) => item.key),
    fresh: lists.fresh.map((item) => item.key),
  }
}

const layouts = (views: OrgViews) => ({
  boards: Object.fromEntries([...views.boards].map(([id, board]) => [id, boardLayout(board)])),
  plans: Object.fromEntries([...views.plans].map(([id, plan]) => [id, planLayout(plan)])),
})

/**
 * That every board and plan shows the cards it shares with another in the same order and column.
 */
const expectAgreement = (views: OrgViews, step: string) => {
  const shown = [
    ...[...views.boards].map(([id, board]) => [`board ${id}`, board.cards] as const),
    ...[...views.plans].map(([id, plan]) => [`plan ${id}`, plan.items] as const),
  ]
  const order = (cards: ReadonlyArray<BoardCard>) =>
    cards
      .filter((card) => card.plan !== null)
      .sort(compareCardOrder)
      .map((card) => `${card.key} in ${card.column}`)
  for (const [name, cards] of shown) {
    for (const [otherName, others] of shown) {
      const keys = new Set(others.map((card) => card.key))
      const otherKeys = new Set(cards.map((card) => card.key))
      const mine = order(cards.filter((card) => keys.has(card.key)))
      const theirs = order(others.filter((card) => otherKeys.has(card.key)))
      expect(mine, `${step}: ${name} and ${otherName}`).toEqual(theirs)
    }
  }
}

/** One write the member makes on a random board or plan, as it shows now; none when it stays. */
const makeWrite = (client: OrgClient, random: (n: number) => number, boards: Array<string>) => {
  const views = client.views()
  const id = boards[random(boards.length)] ?? "default"
  if (random(10) < 6) {
    const board = views.boards.get(id)
    const card = board?.cards[random(board.cards.length)]
    const column = board?.columns[random(board.columns.length)]?.key
    if (board === undefined || card === undefined || column === undefined) return undefined
    if (random(4) === 0 && column !== card.column) {
      return client.move(id, {
        key: card.key,
        toColumn: column,
        target: { _tag: "End", end: "top" },
      })
    }
    const others = columnCards(board.cards, column).filter((each) => each.key !== card.key)
    const at = random(others.length + 1)
    return client.drop(id, {
      key: card.key,
      toColumn: column,
      afterKey: others[at - 1]?.key ?? null,
      beforeKey: others[at]?.key ?? null,
    })
  }
  const plan = views.plans.get(id)
  if (plan === undefined) return undefined
  const lists = planLists(plan)
  const items = [...lists.backlog, ...lists.fresh]
  const item = items[random(items.length)]
  if (item === undefined) return undefined
  const choice = random(3)
  if (choice < 2) {
    return client.place(id, {
      key: item.key,
      target: { _tag: "End", end: choice === 0 ? "top" : "bottom" },
    })
  }
  const others = lists.backlog.filter((each) => each.key !== item.key)
  const at = random(others.length + 1)
  return client.place(id, {
    key: item.key,
    target: {
      _tag: "Between",
      afterKey: others[at - 1]?.key ?? null,
      beforeKey: others[at]?.key ?? null,
    },
  })
}

const SEEDS = Array.from({ length: 12 }, (_, index) => index * 7919 + 17)
const WRITES = 8

describe("the projection of an organization's writes on their way", () => {
  it.each(SEEDS)("matches the server at every step (seed %i)", async (seed) => {
    const random = randomFrom(seed)
    const forgejo = createFakeForgejo({
      orgs: [
        acme(
          REPOS.map((repo) =>
            boardRepo(repo, {
              issues: Array.from({ length: 3 + random(3) }, (_, index) =>
                issueIn(repo, index + 1, COLUMNS[random(COLUMNS.length)] ?? "todo"),
              ),
            }),
          ),
        ),
      ],
    })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const cookie = await signIn(call, forgejo)
    const ok = async (path: string, body: unknown) => {
      const response = await postJson(call, cookie, path, body)
      expect(response.status, path).toBe(200)
      return (await response.json()) as { board: { id: string; version: number } }
    }
    await defaultBoardRepos(call, "acme")(cookie, [...REPOS])
    const boards = ["default"]
    for (const name of ["One", "Two"]) {
      const repos = REPOS.filter(() => random(2) === 0)
      const created = await ok("/api/boards", {
        org: "acme",
        name,
        repos: repos.length === 0 ? ["web"] : repos,
      })
      const hidden = COLUMNS.filter(() => random(4) === 0).slice(0, 2)
      await ok("/api/boards/update", {
        org: "acme",
        board: created.board.id,
        version: created.board.version,
        name,
        repos: repos.length === 0 ? ["web"] : repos,
        columns: [],
        hidden,
        dropUnreadable: false,
      })
      boards.push(created.board.id)
    }
    const client = orgClient(call, cookie)
    // Some issues start with a plan, in a random order; the rest are New.
    const everything = await client.fetchBoard("default")
    for (const card of everything.cards) {
      if (random(3) === 0) continue
      await ok("/api/board/move", {
        org: "acme",
        repo: card.repo,
        number: card.number,
        fromColumn: card.column,
        toColumn: card.column,
        afterKey: null,
        beforeKey: null,
      })
    }
    for (const id of boards) {
      await client.readBoard(id)
      await client.readPlan(id)
    }

    // Offline, the member makes writes on random boards and plans, each as it shows them then.
    let made = 0
    for (let attempt = 0; made < WRITES && attempt < WRITES * 4; attempt += 1) {
      if (makeWrite(client, random, boards) === undefined) continue
      made += 1
      expectAgreement(client.views(), `after write ${made}`)
    }
    expect(client.waiting()).toHaveLength(made)

    // Back online, each write goes in turn; no board or plan changes as it is confirmed.
    for (let confirmed = 1; confirmed <= made; confirmed += 1) {
      const shown = layouts(client.views())
      const ended = await client.step()
      expect(ended, `write ${confirmed}`).toMatchObject({ status: "fulfilled" })
      expect(layouts(client.views()), `write ${confirmed} confirmed`).toEqual(shown)
      expectAgreement(client.views(), `write ${confirmed} confirmed`)
    }

    // Once all are saved, every board and plan is what the server answers.
    const saved = client.views()
    for (const id of boards) {
      const ranks = (cards: ReadonlyArray<BoardCard>) =>
        Object.fromEntries(cards.map((card) => [card.key, card.plan?.rank ?? null]))
      const board = await client.fetchBoard(id)
      const plan = await client.fetchPlan(id)
      const cachedBoard = saved.boards.get(id)
      const cachedPlan = saved.plans.get(id)
      if (cachedBoard === undefined || cachedPlan === undefined) throw new Error(`${id} left`)
      expect(boardLayout(cachedBoard), `board ${id}`).toEqual(boardLayout(board))
      expect(ranks(cachedBoard.cards), `board ${id}`).toEqual(ranks(board.cards))
      expect(planLayout(cachedPlan), `plan ${id}`).toEqual(planLayout(plan))
    }
  })
})
