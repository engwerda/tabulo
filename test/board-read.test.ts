import { env } from "cloudflare:workers"
import { Cause, Clock, Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"
import { withAccessToken } from "../src/worker/auth/session.ts"
import { readBoardRepos } from "../src/worker/board-read.ts"
import { loadConfig } from "../src/worker/config.ts"
import { ForgejoClient, makeForgejoClient, type PageBudget } from "../src/worker/forgejo/client.ts"
import { makeSessionStore, SessionStore } from "../src/worker/session-store.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"

// `readBoardRepos` in-process, for what no route can show: how its reads spend a page pool.

/**
 * acme/api, whose issue 1 the open listing answers open and the closed listing closed, both
 * updated in the same second: no listing says which is newer, so the read asks for it again.
 */
const tiedOrg = () => {
  const open = boardIssue("api", 1, { updated_at: "2026-11-07T08:59:59Z" })
  const closed = { ...open, state: "closed" as const, closed_at: open.updated_at }
  return acme([boardRepo("api", { id: 1, issues: [open, closed] })])
}

const read = async (pool: PageBudget) => {
  const forgejo = createFakeForgejo({ orgs: [tiedOrg()] })
  const { clock } = createFakeClock()
  const call = tabulo(forgejo.fetch, { clock })
  const cookie = await signIn(call, forgejo)
  forgejo.requests.length = 0
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const config = yield* loadConfig(env)
      return yield* withAccessToken(cookie.slice(cookie.indexOf("=") + 1), (token) =>
        readBoardRepos(token, "acme", ["api"], "2026-10-01T00:00:00Z", undefined, pool),
      ).pipe(
        Effect.provideService(ForgejoClient, makeForgejoClient(config.forgejo, forgejo.fetch)),
        Effect.provideService(SessionStore, makeSessionStore(env.DB, config.tokenKey)),
      )
    }).pipe(Effect.provideService(Clock.Clock, clock)),
  )
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
  const rereads = forgejo.requests.filter(({ path }) => path === "/api/v1/repos/acme/api/issues/1")
  return { results: exit.value, rereads: rereads.length }
}

describe("readBoardRepos with a page pool", () => {
  it("takes a page of the pool to read again an issue its listings disagree on", async () => {
    const pool = { remaining: 3 }

    const { results, rereads } = await read(pool)

    expect(results).toEqual([expect.objectContaining({ _tag: "Loaded" })])
    expect(rereads).toBe(1)
    expect(pool.remaining).toBe(0)
  })

  it("fails the repository, cut short, when the pool has no page left for that read", async () => {
    const pool = { remaining: 2 }

    const { results, rereads } = await read(pool)

    expect(results).toEqual([expect.objectContaining({ _tag: "Failed", cutShort: true })])
    expect(rereads).toBe(0)
    expect(pool.remaining).toBe(0)
  })
})
