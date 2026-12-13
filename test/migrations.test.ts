import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"

// The test D1 has run every migration in migrations/, as a deployment has before its Worker
// deploys.

/** Tables that D1 and SQLite keep for themselves. */
const isInternal = (name: string) => /^(_cf_|d1_|sqlite_)/.test(name)

describe("the migrated database", () => {
  it("has no card_ranks, since a board orders its cards by their plans, which stay", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all<{ readonly name: string }>()
    const tables = results.map(({ name }) => name).filter((name) => !isInternal(name))

    expect(tables).not.toContain("card_ranks")
    expect(tables).toEqual(expect.arrayContaining(["boards", "epics", "issue_plans", "sprints"]))
  })
})
