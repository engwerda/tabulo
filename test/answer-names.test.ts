import { QueryClient } from "@tanstack/react-query"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  NAMING_ANSWERS,
  namedIn,
  namesRepositories,
  REQUEST_NAMES,
  reachedFrom,
} from "../src/client/answer-names.ts"
import { askedIn, heardRead, heardWrite, RequestFailed, refusedAsTaken } from "../src/client/api.ts"
import * as api from "../src/shared/api.ts"

// Every answer of the server that names a repository by its Forgejo id reaches the name claims
// (`NAMING_ANSWERS`), and every refusal of a request as another repository has the name it named
// its repository by reaches the session as it comes (`heardRead`, `heardWrite`), so no page links
// an issue by a name the page knows another repository took.

/** Each schema `src/shared/api.ts` exports, by its name. */
const SCHEMAS = Object.entries(api).flatMap(([name, value]) =>
  Schema.isSchema(value) ? [{ name, schema: value }] : [],
)

/** The schemas of requests, which the page sends and never hears; a pull request's is an answer's. */
const REQUESTS = SCHEMAS.filter(({ name }) => /(?<!Pull)Request$/.test(name))

describe("the answers that name repositories", () => {
  it("are each heard, a part of one heard, a request's, or of a name the request named", () => {
    const covering = [
      ...NAMING_ANSWERS.keys(),
      ...REQUEST_NAMES,
      ...REQUESTS.map(({ schema }) => schema),
    ].flatMap((schema) => (Schema.isSchema(schema) ? [reachedFrom(schema.ast)] : []))
    const unheard = SCHEMAS.filter(
      ({ schema }) =>
        namesRepositories(schema) && !covering.some((reached) => reached.has(schema.ast)),
    ).map(({ name }) => name)
    expect(unheard).toEqual([])
  })

  it("are found among the schemas of the API, which the walk reads into", () => {
    const naming = SCHEMAS.filter(({ schema }) => namesRepositories(schema)).map(({ name }) => name)
    expect(naming).toEqual(
      expect.arrayContaining(["Board", "Plan", "OrgRepos", "Dashboard", "CardPullRequests"]),
    )
    expect(naming).not.toContain("User")
    expect(REQUESTS.map(({ name }) => name)).not.toContain("CardPullRequest")
    for (const schema of NAMING_ANSWERS.keys()) {
      expect(Schema.isSchema(schema) && namesRepositories(schema)).toBe(true)
    }
  })

  it("names every repository a pull requests answer names, by its name and id", () => {
    const pull = {
      key: "globex/api#7",
      repo: "globex/api",
      repoId: 21,
      number: 7,
      title: "Fix",
      url: "https://forgejo.example/globex/api/pulls/7",
      state: "open",
      reference: "mentions",
    } as const
    expect(
      namedIn(api.CardPullRequests, { key: "acme/api#1", pullRequests: [pull], complete: true }),
    ).toEqual([{ repo: "globex/api", repoId: 21 }])
  })

  it("refuses an answer that names repositories and has no entry", () => {
    const listing = Schema.Struct({ items: Schema.Array(api.OrgRepo) })
    expect(() => namedIn(listing, { items: [] })).toThrow(/NAMING_ANSWERS/)
  })
})

describe("the requests that name a repository by its id", () => {
  /** The top-level fields of `schema`'s requests. */
  const fieldsOf = (schema: Schema.Top) =>
    schema.ast._tag === "Objects" ? schema.ast.propertySignatures.map(({ name }) => name) : []

  it("each name it by its organization and name, by which the session hears their refusal", () => {
    const asking = REQUESTS.filter(({ schema }) => namesRepositories(schema))
    expect(asking.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["MoveCardRequest", "CreateCardRequest", "AddCommentRequest"]),
    )
    const unnamed = asking
      .filter(({ schema }) => !["org", "repo", "repoId"].every((f) => fieldsOf(schema).includes(f)))
      .map(({ name }) => name)
    expect(unnamed).toEqual([])
  })

  it("name the repository, and the issue, as a query's or a body's fields say", () => {
    expect(askedIn({ org: "acme", repo: "web", repoId: "12", number: "9" })).toEqual({
      repo: "acme/web",
      repoId: 12,
      number: 9,
    })
    expect(askedIn({ org: "acme", repo: "web", repoId: 12, title: "Fix" })).toEqual({
      repo: "acme/web",
      repoId: 12,
      number: null,
    })
    expect(askedIn({ org: "acme", board: "default" })).toBeNull()
    expect(() => askedIn({ org: "acme", repoId: 12 })).toThrow(/name/)
  })
})

describe("a refusal that another repository has the name a request named", () => {
  const web = askedIn({ org: "acme", repo: "web", repoId: 12, number: 9 })
  const refused = () => new RequestFailed("acme/web#9 is now another issue", 409, "issue_replaced")

  it("is read only once the session heard it as it came", async () => {
    const queryClient = new QueryClient()
    const read = refused()
    const write = refused()
    expect(() => refusedAsTaken(read)).toThrow(/heard/)

    await expect(
      heardRead(queryClient, api.CardDetail, () => Promise.reject(read), web),
    ).rejects.toBe(read)
    await expect(
      heardWrite(queryClient, "acme", api.PlanResult, () => Promise.reject(write), web),
    ).rejects.toBe(write)

    expect(refusedAsTaken(read)).toBe(true)
    expect(refusedAsTaken(write)).toBe(true)
  })

  it("is not heard of a request that named no repository by its id", async () => {
    const queryClient = new QueryClient()
    const error = refused()

    await expect(heardRead(queryClient, api.CardDetail, () => Promise.reject(error))).rejects.toBe(
      error,
    )

    expect(() => refusedAsTaken(error)).toThrow(/heard/)
  })

  it.each([
    ["another refusal", new RequestFailed("The board no longer shows web", 409, "off_board")],
    ["a gateway's answer", new RequestFailed("Bad gateway", 502, "issue_replaced")],
  ])("is not %s", (_, error) => {
    expect(refusedAsTaken(error)).toBe(false)
  })
})
