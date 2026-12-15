import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  NAMING_ANSWERS,
  namedIn,
  namesRepositories,
  REQUEST_NAMES,
  reachedFrom,
} from "../src/client/answer-names.ts"
import * as api from "../src/shared/api.ts"

// Every answer of the server that names a repository by its Forgejo id reaches the name claims
// (`NAMING_ANSWERS`), so no page links an issue by a name the page knows another repository took.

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
