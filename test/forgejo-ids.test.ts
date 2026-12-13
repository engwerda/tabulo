import { Effect, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import { makeForgejoClient } from "../src/worker/forgejo/client.ts"
import { pkceChallenge } from "../src/worker/token-crypto.ts"
import { createFakeForgejo, FORGEJO_URL } from "./fake-forgejo.ts"
import {
  acme,
  assignedIssue,
  boardIssue,
  boardRepo,
  grace,
  reviewRequestPull,
  unreadNotification,
} from "./fixtures.ts"

// A plan names an issue by its repository's Forgejo id, so the fake must keep ids as Forgejo does.

const setup = () => {
  const forgejo = createFakeForgejo({
    otherUsers: [grace],
    issues: { review_requested: [reviewRequestPull], assigned: [assignedIssue] },
    notifications: [unreadNotification],
    orgs: [
      acme([
        boardRepo("api", { issues: [boardIssue("api", 1)] }),
        boardRepo("web", { issues: [boardIssue("web", 3)] }),
        boardRepo("secret", { id: 40, hiddenFrom: ["grace"] }),
      ]),
    ],
  })
  const client = makeForgejoClient(
    {
      baseUrl: FORGEJO_URL,
      clientId: "test-client-id",
      clientSecret: Redacted.make("test-client-secret"),
      redirectUri: "https://tabulo.example/auth/callback",
    },
    forgejo.fetch,
  )
  const signIn = (login: string) =>
    Effect.gen(function* () {
      const verifier = "a-code-verifier-long-enough-for-pkce-0123456789"
      const code = forgejo.approve(yield* pkceChallenge(verifier), login)
      return (yield* client.exchangeCode(code, verifier)).accessToken
    })
  /** The repository ids a raw Forgejo answer names, by full name. */
  const repoIdsAt = async (token: Redacted.Redacted<string>, path: string) => {
    const response = await forgejo.fetch(
      new Request(`${FORGEJO_URL}/api/v1${path}`, {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }),
    )
    const items = (await response.json()) as ReadonlyArray<{
      repository: { id: number; full_name: string }
    }>
    return items.map(({ repository }) => [repository.full_name, repository.id])
  }
  return { forgejo, client, signIn, repoIdsAt }
}

describe("the fake Forgejo's repository ids", () => {
  it("gives each repository its own id, in its own payloads and its issues'", async () => {
    const { client, signIn } = setup()

    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const token = yield* signIn("ada")
        return {
          api: yield* client.repo(token, { owner: "acme", name: "api" }),
          web: yield* client.repo(token, { owner: "acme", name: "web" }),
          listed: yield* client.orgRepos(token, "acme"),
          apiIssue: yield* client.issue(token, { owner: "acme", name: "api" }, 1),
          webIssues: yield* client.repoIssues(
            token,
            { owner: "acme", name: "web" },
            { state: "open" },
            { changed: false },
          ),
        }
      }),
    )

    expect(read.api.id).not.toBe(read.web.id)
    expect(read.listed.map(({ name, id }) => ({ name, id }))).toEqual([
      { name: "api", id: read.api.id },
      { name: "web", id: read.web.id },
      { name: "secret", id: 40 },
    ])
    expect(read.apiIssue.repository.id).toBe(read.api.id)
    expect(read.webIssues.items.map((issue) => issue.repository.id)).toEqual([read.web.id])
  })

  it("give a repository the same id in the dashboard's searches and notifications", async () => {
    const { client, signIn, repoIdsAt } = setup()
    const token = await Effect.runPromise(signIn("ada"))
    const listed = await Effect.runPromise(client.orgRepos(token, "acme"))
    const idOf = (name: string) => listed.find((repo) => repo.name === name)?.id

    expect(await repoIdsAt(token, "/repos/issues/search?review_requested=true")).toEqual([
      ["acme/api", idOf("api")],
    ])
    expect(await repoIdsAt(token, "/repos/issues/search?assigned=true")).toEqual([
      ["acme/web", idOf("web")],
    ])
    expect(await repoIdsAt(token, "/notifications")).toEqual([["acme/api", idOf("api")]])
  })

  it("keep a repository's id when it is renamed, at its old path and by id", async () => {
    const { forgejo, client, signIn } = setup()
    const token = await Effect.runPromise(signIn("ada"))
    const before = await Effect.runPromise(client.repo(token, { owner: "acme", name: "web" }))

    // Forgejo matches names case-insensitively, so the old path may be spelled differently.
    forgejo.renameRepo("acme", "WEB", "site")
    const atOldPath = await Effect.runPromise(client.repo(token, { owner: "acme", name: "web" }))
    const byId = await Effect.runPromise(client.repoById(token, before.id))

    expect(atOldPath).toMatchObject({ id: before.id, full_name: "acme/site" })
    expect(byId).toMatchObject({ id: before.id, full_name: "acme/site" })
    const issue = await Effect.runPromise(client.issue(token, { owner: "acme", name: "site" }, 3))
    expect(issue.repository).toMatchObject({ id: before.id, full_name: "acme/site" })
    expect(issue.html_url).toBe(`${FORGEJO_URL}/acme/site/issues/3`)
  })

  it("show a renamed repository's new name and old id in searches and notifications", async () => {
    const { forgejo, client, signIn, repoIdsAt } = setup()
    const token = await Effect.runPromise(signIn("ada"))
    const before = await Effect.runPromise(client.repo(token, { owner: "acme", name: "api" }))

    forgejo.renameRepo("acme", "api", "backend")

    const renamed = [["acme/backend", before.id]]
    expect(await repoIdsAt(token, "/repos/issues/search?review_requested=true")).toEqual(renamed)
    expect(await repoIdsAt(token, "/repos/issues/search?q=rate&state=all")).toEqual(renamed)
    expect(await repoIdsAt(token, "/notifications")).toEqual(renamed)
    const links = await forgejo.fetch(
      new Request(`${FORGEJO_URL}/api/v1/notifications`, {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }),
    )
    expect(await links.json()).toMatchObject([
      { subject: { html_url: `${FORGEJO_URL}/acme/backend/pulls/42` } },
    ])
  })

  it("answer a repository by id only to a user who can read it", async () => {
    const { client, signIn } = setup()

    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const ada = yield* signIn("ada")
        const grace = yield* signIn("grace")
        return {
          ada: yield* client.repoById(ada, 40),
          grace: yield* Effect.flip(client.repoById(grace, 40)),
          unknown: yield* Effect.flip(client.repoById(ada, 999)),
        }
      }),
    )

    expect(read.ada).toMatchObject({ id: 40, full_name: "acme/secret" })
    expect(read.grace._tag).toBe("ForgejoNotFound")
    expect(read.unknown._tag).toBe("ForgejoNotFound")
  })
})
