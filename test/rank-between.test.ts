import { generateKeyBetween } from "fractional-indexing"
import { describe, expect, it } from "vitest"
import { rankBetween, rankSuffix } from "../src/shared/card-order.ts"

/** A rank the plan stores: valid for fractional-indexing and for the schema's base 62 CHECK. */
const expectValidRank = (rank: string | undefined) => {
  expect(rank).toMatch(/^[0-9A-Za-z]+$/)
  // generateKeyBetween refuses a key that is not a valid fractional-indexing key.
  expect(() => generateKeyBetween(rank ?? null, null)).not.toThrow()
}

describe("rankBetween", () => {
  it.each([
    ["two ranks with room between", "a0", "a1"],
    ["a middle that is a prefix of the upper rank", "a0", "a1V"],
    ["a fractional middle that is a prefix of the upper rank", "a0", "a01V"],
    ["an open upper end", "a0", null],
    ["an open lower end", null, "a0"],
    ["no ranks", null, null],
  ])("ranks strictly between %s", (_, lower, upper) => {
    for (const key of ["acme/api#1", "acme/web#9", "acme/secret#4"]) {
      const rank = rankBetween(lower, upper, rankSuffix(key))

      expectValidRank(rank)
      if (lower !== null) expect(lower < (rank ?? "")).toBe(true)
      if (upper !== null) expect((rank ?? "") < upper).toBe(true)
    }
  })

  it("gives two issues placed into the same gap different ranks", () => {
    const first = rankBetween("a0", "a1", rankSuffix("acme/api#1"))
    const second = rankBetween("a0", "a1", rankSuffix("acme/web#9"))

    expect(first).not.toBe(second)
  })

  it("finds no rank between neighbours of equal rank or in the wrong order", () => {
    expect(rankBetween("a0", "a0", rankSuffix("acme/web#9"))).toBeUndefined()
    expect(rankBetween("a1", "a0", rankSuffix("acme/web#9"))).toBeUndefined()
  })

  it("keeps ranking between a rank and its last neighbour", () => {
    let upper = "a1"
    for (let step = 0; step < 50; step++) {
      const rank = rankBetween("a0", upper, rankSuffix(`acme/api#${step}`))
      expectValidRank(rank)
      expect("a0" < (rank ?? "") && (rank ?? "") < upper).toBe(true)
      upper = rank ?? upper
    }
  })
})

describe("rankSuffix", () => {
  it("is four base 62 digits that do not end in 0, the same for the same key", () => {
    const suffixes = Array.from({ length: 500 }, (_, index) => rankSuffix(`acme/api#${index}`))

    for (const suffix of suffixes) expect(suffix).toMatch(/^[0-9A-Za-z]{3}[1-9A-Za-z]$/)
    expect(rankSuffix("acme/api#1")).toBe(rankSuffix("acme/api#1"))
    expect(new Set(suffixes).size).toBe(suffixes.length)
  })
})
