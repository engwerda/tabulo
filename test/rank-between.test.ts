import { generateKeyBetween } from "fractional-indexing"
import { describe, expect, it } from "vitest"
import { optimisticRank, rankBetween, rankOrder, rankSuffix } from "../src/shared/card-order.ts"

/** A rank the plan stores: valid for fractional-indexing and for the schema's base 62 CHECK. */
const expectValidRank = (rank: string | undefined) => {
  expect(rank).toMatch(/^[0-9A-Za-z]+$/)
  // generateKeyBetween refuses a key that is not a valid fractional-indexing key.
  expect(() => generateKeyBetween(rank ?? null, null)).not.toThrow()
}

const api1 = { repoId: 11, number: 1 }
const web9 = { repoId: 12, number: 9 }

describe("rankBetween", () => {
  it.each([
    ["two ranks with room between", "a0", "a1"],
    ["a middle that is a prefix of the upper rank", "a0", "a1V"],
    ["a fractional middle that is a prefix of the upper rank", "a0", "a01V"],
    ["an open upper end", "a0", null],
    ["an open lower end", null, "a0"],
    ["no ranks", null, null],
  ])("ranks strictly between %s", (_, lower, upper) => {
    for (const issue of [api1, web9, { repoId: 3844, number: 238328 }]) {
      const rank = rankBetween(lower, upper, rankSuffix(issue))

      expectValidRank(rank)
      if (lower !== null) expect(lower < (rank ?? "")).toBe(true)
      if (upper !== null) expect((rank ?? "") < upper).toBe(true)
    }
  })

  it("gives two issues placed into the same gap different ranks", () => {
    const first = rankBetween("a0", "a1", rankSuffix(api1))
    const second = rankBetween("a0", "a1", rankSuffix(web9))

    expect(first).not.toBe(second)
  })

  it("finds no rank between neighbours of equal rank or in the wrong order", () => {
    expect(rankBetween("a0", "a0", rankSuffix(web9))).toBeUndefined()
    expect(rankBetween("a1", "a0", rankSuffix(web9))).toBeUndefined()
  })

  it("keeps ranking between a rank and its last neighbour", () => {
    let upper = "a1"
    for (let step = 0; step < 50; step++) {
      const rank = rankBetween("a0", upper, rankSuffix({ repoId: 11, number: step + 1 }))
      expectValidRank(rank)
      expect("a0" < (rank ?? "") && (rank ?? "") < upper).toBe(true)
      upper = rank ?? upper
    }
  })
})

describe("rankSuffix", () => {
  // Every digit count up to three, and the edges where a count grows.
  const values = [
    ...Array.from({ length: 130 }, (_, index) => index + 1),
    3843,
    3844,
    238327,
    238328,
    2 ** 31 - 1,
  ]
  const suffixes = values.flatMap((repoId) =>
    values.map((number) => rankSuffix({ repoId, number })),
  )

  it("is base 62 digits that do not end in 0", () => {
    for (const suffix of suffixes) expect(suffix).toMatch(/^[0-9A-Za-z]*[1-9A-Za-z]$/)
  })

  it("differs for every two issues", () => {
    expect(new Set(suffixes).size).toBe(values.length ** 2)
  })

  it("never ends another issue's suffix, so no two ranks of different issues are equal", () => {
    const all = new Set(suffixes)
    const ends = suffixes.flatMap((suffix) =>
      Array.from({ length: suffix.length - 1 }, (_, start) => suffix.slice(start + 1)),
    )

    expect(ends.filter((end) => all.has(end))).toEqual([])
  })
})

describe("optimisticRank of the rank Undo names", () => {
  const others = rankOrder([
    { key: "acme/api#1", rank: "a1" },
    { key: "acme/api#3", rank: "a3" },
  ])

  it("ranks between the plans at or below and at or above it, as placementRank does", () => {
    const rank = optimisticRank(others, { after: null, before: null, at: "a2", current: "a9" })
    expect("a1" < (rank ?? "") && (rank ?? "") < "a3").toBe(true)
    const first = optimisticRank(others, { after: null, before: null, at: "Zz", current: null })
    expect((first ?? "") < "a1").toBe(true)
  })

  it("finds no rank when another plan holds it, as the server then answers 409", () => {
    expect(optimisticRank(others, { after: null, before: null, at: "a3", current: null })).toBe(
      undefined,
    )
  })
})
