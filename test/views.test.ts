import { describe, expect, it } from "vitest"
import {
  boardIdFromPath,
  boardViewHref,
  canonicalBoardHref,
  ORG_VIEWS,
  orgDisplayName,
  orgViewHref,
} from "../src/client/scope/views.ts"

describe("board addresses", () => {
  it("names the default board by the organization alone and another board by its id", () => {
    expect(boardViewHref("board", "acme", "default")).toBe("/board/acme")
    expect(boardViewHref("board", "acme", "K3X9Q2M7")).toBe("/board/acme/k3x9q2m7")
    expect(
      boardViewHref("board", "Acme Corp", "k3x9q2m7", new URLSearchParams({ card: "web#12" })),
    ).toBe("/board/Acme%20Corp/k3x9q2m7?card=web%2312")
    expect(boardViewHref("board", "acme", "default", new URLSearchParams())).toBe("/board/acme")
  })

  it("names a board's plan the same way under /plan", () => {
    expect(boardViewHref("plan", "acme", "default")).toBe("/plan/acme")
    expect(boardViewHref("plan", "acme", "TEAM0001")).toBe("/plan/acme/team0001")
    expect(
      boardViewHref("plan", "acme", "team0001", new URLSearchParams({ item: "acme/api#3" })),
    ).toBe("/plan/acme/team0001?item=acme%2Fapi%233")
  })

  it("reads the board of an address without regard to case, the default board without an id", () => {
    expect(boardIdFromPath(undefined)).toBe("default")
    expect(boardIdFromPath("")).toBe("default")
    expect(boardIdFromPath("DEFAULT")).toBe("default")
    expect(boardIdFromPath("K3X9Q2M7")).toBe("k3x9q2m7")
  })
})

describe("canonicalBoardHref", () => {
  const params = (query = "") => new URLSearchParams(query)

  it("leaves a board's own address alone", () => {
    expect(canonicalBoardHref("board", "acme", undefined, params())).toBeNull()
    expect(
      canonicalBoardHref("board", "acme", "k3x9q2m7", params("q=login&card=web%2312")),
    ).toBeNull()
  })

  it("names the default board by the organization alone", () => {
    expect(canonicalBoardHref("board", "acme", "default", params())).toBe("/board/acme")
    expect(canonicalBoardHref("board", "acme", "Default", params("label=Kind%2FBug"))).toBe(
      "/board/acme?label=Kind%2FBug",
    )
  })

  it("lowercases a board id", () => {
    expect(canonicalBoardHref("board", "acme", "K3X9Q2M7", params())).toBe("/board/acme/k3x9q2m7")
  })

  it("names a plan's default board by the organization alone and lowercases another", () => {
    expect(canonicalBoardHref("plan", "acme", undefined, params("item=acme%2Fapi%233"))).toBeNull()
    expect(canonicalBoardHref("plan", "acme", "default", params())).toBe("/plan/acme")
    expect(canonicalBoardHref("plan", "acme", "TEAM0001", params("item=acme%2Fapi%233"))).toBe(
      "/plan/acme/team0001?item=acme%2Fapi%233",
    )
  })

  it("drops the repositories of the time before boards and keeps the other parameters", () => {
    expect(
      canonicalBoardHref(
        "board",
        "acme",
        undefined,
        params("repos=api,web&assignee=@me&card=api%2312"),
      ),
    ).toBe("/board/acme?assignee=%40me&card=api%2312")
    expect(canonicalBoardHref("board", "acme", "K3X9Q2M7", params("repos=api&q=crash"))).toBe(
      "/board/acme/k3x9q2m7?q=crash",
    )
  })
})

describe("orgViewHref", () => {
  it("lists the plan between the board and insights", () => {
    expect(ORG_VIEWS.map((view) => view.id)).toEqual(["board", "plan", "insights", "epics"])
  })

  it("opens an organization's board or plan, its insights with the chosen repositories, or its epics", () => {
    const scope = { org: "acme", repos: ["api", "web"], board: "k3x9q2m7" }
    expect(orgViewHref("board", scope)).toBe("/board/acme/k3x9q2m7")
    expect(orgViewHref("board", { org: "acme" })).toBe("/board/acme")
    expect(orgViewHref("plan", { org: "acme", board: "team0001" })).toBe("/plan/acme/team0001")
    expect(orgViewHref("plan", { org: "acme" })).toBe("/plan/acme")
    expect(orgViewHref("insights", scope)).toBe("/insights/acme?repos=api%2Cweb")
    expect(orgViewHref("epics", scope)).toBe("/epics/acme")
  })

  it("opens a view's organization picker without a scope", () => {
    expect(orgViewHref("board")).toBe("/board")
    expect(orgViewHref("plan")).toBe("/plan")
    expect(orgViewHref("insights")).toBe("/insights")
  })
})

describe("an organization's name", () => {
  it("shows its full name, and the name in its address while the full name is unknown or empty", () => {
    const orgs = [
      { name: "acme", fullName: "Acme Corporation", avatarUrl: "" },
      { name: "globex", fullName: "", avatarUrl: "" },
    ]
    expect(orgDisplayName(orgs, "ACME")).toBe("Acme Corporation")
    expect(orgDisplayName(orgs, "globex")).toBe("globex")
    expect(orgDisplayName(undefined, "acme")).toBe("acme")
  })
})
