import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { heardRead, heardWrite } from "../src/client/api.ts"
import { storeBoardCard } from "../src/client/board/board-sync.ts"
import { issueQueryKey, panelQuery } from "../src/client/issue/panel-issue.ts"
import { forgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import { CardPullRequests, CardUpdateResult, OrgRepos } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// Which Forgejo pages a page links by a repository's name, once a write's answer says another
// repository has that name in another organization than the one the page shows.

beforeEach(clearPlanTables)

const FORGEJO = "https://forgejo.example"

/** The Forgejo id of acme/api, which goes to globex under the name api. */
const API = 11

/** The Forgejo id of acme/service, whose #2 a pull request of globex/api references. */
const SERVICE = 12

/** The Forgejo id of globex/api, which gives its name up before acme/api arrives under it. */
const GLOBEX_API = 21

/** acme/service#2, whose panel lists the pull requests that reference it. */
const service = { owner: "acme", repo: "service", repoId: SERVICE, number: 2 }

/**
 * A member of acme and globex: acme has api, with #1, and service, with #2, which globex/api's
 * pull request #7 references.
 */
const setUp = async () => {
  const globexApi = { id: GLOBEX_API, name: "api", owner: "globex", full_name: "globex/api" }
  const pullUrl = `${FORGEJO}/globex/api/pulls/7`
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 1)] }),
        boardRepo("service", {
          id: SERVICE,
          issues: [
            boardIssue("service", 2, {
              id: 2002,
              timeline: [{ type: "pull_ref", from: { owner: "globex", repo: "api", number: 7 } }],
            }),
          ],
        }),
      ]),
      {
        ...acme([
          boardRepo("api", {
            id: GLOBEX_API,
            issues: [
              boardIssue("api", 7, {
                id: 5007,
                html_url: pullUrl,
                pull_request: { merged: false, draft: false, html_url: pullUrl },
                repository: globexApi,
              }),
            ],
          }),
        ]),
        name: "globex",
        full_name: "Globex",
      },
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const client = orgClient(call, cookie)
  /** service#2's pull requests, read into the cache as its panel reads them (`panelQuery`). */
  const readPulls = () =>
    client.queryClient.fetchQuery(
      panelQuery(client.queryClient, "issue-pulls", service, () =>
        heardRead(client.queryClient, CardPullRequests, async () => {
          const query = new URLSearchParams({
            org: "acme",
            repo: service.repo,
            repoId: String(SERVICE),
            number: String(service.number),
          })
          const response = await call(`/api/board/issue-pulls?${query}`, { headers: { cookie } })
          expect(response.status).toBe(200)
          return Schema.decodeUnknownSync(CardPullRequests)(await response.json())
        }),
      ),
    )
  /** Assigns the member to acme's api#1, as the card panel does, and answers as its edit does. */
  const assignOne = () =>
    heardWrite(client.queryClient, "acme", CardUpdateResult, async () => {
      const response = await postJson(call, cookie, "/api/board/assignees", {
        org: "acme",
        repo: "api",
        repoId: API,
        number: 1,
        login: "ada",
        assigned: true,
      })
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(CardUpdateResult)(await response.json())
    })
  /** globex's repository listing, heard as it comes, as a page reads it (`heardRead`). */
  const fetchGlobexRepos = () =>
    heardRead(client.queryClient, OrgRepos, async () => {
      const response = await call("/api/orgs/globex/repos", { headers: { cookie } })
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(OrgRepos)(await response.json())
    })
  return { forgejo, client, readPulls, assignOne, fetchGlobexRepos }
}

describe("a pull request of another organization a panel holds, once another repository takes its name", () => {
  it("links nothing to Forgejo by the name, on any page, whatever the page lists", async () => {
    const { forgejo, client, readPulls, assignOne, fetchGlobexRepos } = await setUp()
    const read = await readPulls()
    if ("_tag" in read) throw new Error("the pull requests read answered Replaced")
    const [pull] = read.pullRequests
    expect(read.pullRequests.map(({ repo, repoId, number }) => [repo, repoId, number])).toEqual([
      ["globex/api", GLOBEX_API, 7],
    ])
    if (pull === undefined) throw new Error("no pull request")
    const pullPage = forgejoPage(pull.repo, pull)
    expect(forgejoUrl(client.queryClient, pullPage)).toBe(`${FORGEJO}/globex/api/pulls/7`)
    // A page reads globex's listing, which names its api under the name.
    const stale = await fetchGlobexRepos()
    // globex's api takes another name, and acme's api goes to globex under the name api.
    forgejo.renameRepo("globex", "api", "legacy")
    forgejo.transferRepo("acme", "api", "globex")
    const answer = await assignOne()
    expect(answer.card).toMatchObject({ key: "globex/api#1", repoId: API })

    storeBoardCard(client.queryClient, "acme", answer)

    // The panel still holds its read, which names legacy's #7 under globex/api, whose #7 is api's
    // now: neither the board's nor the Plan page's panel, which list no globex issue, nor a page
    // whose listing still names legacy's issues under the name, links it, in any case.
    expect(client.queryClient.getQueryData(issueQueryKey("issue-pulls", service))).toBe(read)
    expect(forgejoUrl(client.queryClient, pullPage)).toBeNull()
    expect(forgejoUrl(client.queryClient, forgejoPage("GLOBEX/Api", pull))).toBeNull()
    client.queryClient.setQueryData(["org-repos", "globex"], stale)
    expect(forgejoUrl(client.queryClient, pullPage)).toBeNull()
    // Nor does a page of the repository without a number, as insights' repository rows link.
    const legacyRepo = forgejoPage("globex/api", {
      repoId: GLOBEX_API,
      number: null,
      url: `${FORGEJO}/globex/api`,
    })
    expect(forgejoUrl(client.queryClient, legacyRepo)).toBeNull()
    // The panel's issue, whose name no one took, and the repository that has the name now, link.
    const serviceUrl = `${FORGEJO}/acme/service/issues/2`
    expect(forgejoUrl(client.queryClient, { ...service, url: serviceUrl })).toBe(serviceUrl)
    const apiUrl = `${FORGEJO}/globex/api/issues/1`
    const apiIssue = forgejoPage("globex/api", { repoId: API, number: 1, url: apiUrl })
    expect(forgejoUrl(client.queryClient, apiIssue)).toBe(apiUrl)
  })
})
