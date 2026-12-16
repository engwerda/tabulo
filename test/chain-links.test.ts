import { describe, expect, it } from "vitest"
import {
  type BoardFacts,
  chainLinks,
  everyBoardFacts,
  type KnownSprint,
  type SprintEndedBy,
} from "../src/client/board/projection.ts"
import type { SprintEnded } from "../src/client/board/writes.ts"

// The chain of rollovers a sprint's end may have taken an issue through (`chainLinks`), against
// every order of every set of a board's sprints, on small boards whose facts are drawn at random
// from a fixed seed: `chainLinks` answers every count of links of a chain the facts allow, which
// are one range from none while the page knows no sprint was made after the sprint ended, and may
// have gaps once it does (`BoardFacts.madeAfter`).

/** Deterministic integers below `n`, from `seed` (mulberry32). */
const randomFrom = (seed: number) => {
  let state = seed >>> 0
  return (n: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}

type Random = ReturnType<typeof randomFrom>

const someOf = (random: Random, items: ReadonlyArray<number>, oneIn: number) =>
  items.filter(() => random(oneIn) === 0)

const DELETED: SprintEnded = { returned: [] }

/**
 * A board of up to eight sprints, gone or not, each ended or not, with how it ended, the order its
 * sources gave it against the others, and the member's saved ends of it in the order they came,
 * each a close into a rollover among them, as only a saved close's answer tells.
 */
const randomBoard = (
  random: Random,
): { readonly facts: BoardFacts; readonly told: ReadonlyMap<number, KnownSprint> } => {
  const ids = Array.from({ length: 3 + random(6) }, (_, at) => at + 1)
  const gone = random(4) === 0
  let saved = 0
  const sprints = new Map<number, KnownSprint>()
  for (const id of ids) {
    const others = ids.filter((each) => each !== id)
    const ended = gone || random(10) < 7
    const kind = ended ? random(20) : 0
    const endedBy: SprintEndedBy | null =
      kind < 8
        ? null
        : kind < 11
          ? { _tag: "deleted" }
          : kind < 13
            ? { _tag: "notInHistory" }
            : kind < 15
              ? { _tag: "closed", rollover: null }
              : { _tag: "closed", rollover: others[random(others.length)] ?? null }
    const answered = endedBy?._tag === "closed" || (endedBy?._tag === "deleted" && random(2) === 0)
    if (answered) saved += 1 + random(3)
    sprints.set(id, {
      since: 0,
      started: random(2) === 0 ? 0 : null,
      ended,
      endedAt: ended ? 1 : null,
      sprint: null,
      passed: 0,
      said: new Map(),
      plannedBeside: someOf(random, others, 9),
      openPast: someOf(random, others, 9),
      listedEnded: new Set(),
      gone: ended && random(8) === 0 ? 1 : null,
      endedBy,
      answer: answered ? DELETED : null,
      savedAt: answered ? saved : null,
    })
  }
  const facts = everyBoardFacts({
    boards: new Map(),
    plans: new Map(),
    knownSprints: new Map([["board", { sprints, gone: gone ? 1 : null }]]),
  }).get("board")
  if (facts === undefined) throw new Error("no facts of the board")
  return { facts, told: sprints }
}

/**
 * `facts` with, of each sprint drawn, the lowest id of a sprint the page knows was made after it
 * ended, above its own (`BoardFacts.madeAfter`).
 */
const withMadeAfter = (random: Random, facts: BoardFacts): BoardFacts => {
  const ids = [...facts.known]
  const most = Math.max(...ids)
  const after = new Map(
    ids.flatMap((id) => (random(3) === 0 ? [] : [[id, id + 1 + random(most - id + 1)] as const])),
  )
  return { ...facts, madeAfter: (sprint) => after.get(sprint) ?? null }
}

/**
 * Every count of links of a chain the facts allow from `id` to `to`, found by walking every order of
 * every set of the board's sprints, by the rules alone: each link ended, of every sprint the page
 * knows once the board is gone or `id` is one the server has none of; none ended before a link
 * before it did, nor never held the issue; by how the facts decide each end (`BoardFacts.endOf`), a
 * known close goes on into its rollover alone, and a known deletion, as of a sprint that never
 * started, or close into the backlog, nowhere; and the last leaves the issue in `to`, which ended
 * before no link. Of the sprints made after `id` ended (`late`: an id as high as `madeAfter(id)`)
 * and those that ended before every one of them was made (`early`, `id` among them), but two the
 * order says otherwise of, which are neither, no late one follows an early one straight, `to` among
 * them, and every sprint ordered before an early one ended before every one ordered after a late
 * one did.
 */
const everyChain = (
  facts: BoardFacts,
  id: number,
  never: ReadonlySet<number>,
  to: number | null,
) => {
  const all = [...new Set([...facts.known, id, ...(to === null ? [] : [to])])]
  const since = facts.madeAfter(id)
  const madeLate = (sprint: number) => since !== null && sprint >= since
  const endedEarly = (sprint: number) => {
    const after = facts.madeAfter(sprint)
    return since !== null && after !== null && after <= since
  }
  const late = (sprint: number) =>
    madeLate(sprint) && !all.some((one) => endedEarly(one) && facts.endedBefore(one).has(sprint))
  const early = (sprint: number) =>
    endedEarly(sprint) && ![...facts.endedBefore(sprint)].some(madeLate)
  const lowered = all.filter(
    (each) => early(each) || all.some((one) => early(one) && facts.endedBefore(one).has(each)),
  )
  const raised = all.filter((each) => late(each) || [...facts.endedBefore(each)].some(late))
  const below = (sprint: number): ReadonlySet<number> =>
    raised.includes(sprint)
      ? new Set([...facts.endedBefore(sprint), ...lowered].filter((each) => each !== sprint))
      : facts.endedBefore(sprint)
  const boardGone = facts.goneAt !== null
  const linkable = boardGone || facts.gone.has(id) ? [...facts.known] : [...facts.ended.keys()]
  const sends = (sprint: number): number | "backlog" | "either" => {
    const end = facts.endOf(sprint)
    if (end === null) return "either"
    return end._tag === "closed" ? (end.rollover ?? "backlog") : "backlog"
  }
  const counts = new Set<number>()
  const walk = (chain: ReadonlyArray<number>) => {
    const last = chain.at(-1) ?? id
    const next = sends(last)
    const leaves =
      to === null
        ? next === "backlog" || next === "either"
        : (next === "either" || next === to) &&
          chain.every((each) => !below(each).has(to)) &&
          !(early(last) && late(to))
    if (leaves) counts.add(chain.length - 1)
    if (next === "backlog") return
    for (const each of linkable) {
      if (chain.includes(each) || never.has(each)) continue
      if (typeof next === "number" && each !== next) continue
      if (chain.some((link) => below(link).has(each))) continue
      if (early(last) && late(each)) continue
      walk([...chain, each])
    }
  }
  walk([id])
  return counts
}

describe("the chain of rollovers a sprint's end may have taken an issue through", () => {
  it("answers every count of links of a chain the facts allow, one range from none unless a sprint was made after the sprint ended, on random boards", () => {
    const random = randomFrom(28)
    const made = randomFrom(29)
    let cases = 0
    let none = 0
    let long = 0
    let closesInChain = 0
    let cyclic = 0
    let neverStartedCases = 0
    let gapped = 0
    let cut = 0
    let bridged = 0
    for (let board = 0; board < 1000; board += 1) {
      const { facts, told } = randomBoard(random)
      const later = withMadeAfter(made, facts)
      const boardGone = facts.goneAt !== null
      // A sprint the facts decide was deleted, as one that never started, though no source said so.
      const neverStarted = (sprint: number) => {
        const by = told.get(sprint)?.endedBy
        const said = by?._tag === "deleted" || (by?._tag === "notInHistory" && !boardGone)
        return !said && facts.endOf(sprint)?._tag === "deleted"
      }
      for (const id of facts.ended.keys()) {
        // A sprint ordered before `id` that `id` is ordered before.
        const first = (each: number) => facts.endedBefore(id).has(each)
        // `knownEndings` asks only of an end whose kind or rollover the page cannot tell.
        if (facts.endOf(id) !== null) continue
        const lists =
          boardGone || facts.gone.has(id)
            ? [null]
            : [null, ...[...facts.known].filter((each) => !facts.ended.has(each))]
        const others = [...facts.known].filter((each) => each !== id)
        for (const never of [new Set<number>(), new Set(someOf(random, others, 4))]) {
          for (const to of lists) {
            const counts = everyChain(facts, id, never, to)
            const most = counts.size === 0 ? null : Math.max(...counts)
            expect([...counts].sort((a, b) => a - b)).toEqual(
              most === null ? [] : Array.from({ length: most + 1 }, (_, at) => at),
            )
            const asked = JSON.stringify({ board, id, never: [...never], to })
            expect(chainLinks(facts, id, never, to), asked).toEqual(
              [...counts].sort((a, b) => a - b),
            )
            const madeCounts = [...everyChain(later, id, never, to)].sort((a, b) => a - b)
            expect(chainLinks(later, id, never, to), asked).toEqual(madeCounts)
            expect(madeCounts.every((count) => counts.has(count))).toBe(true)
            if (madeCounts.some((count, at) => at > 0 && count > (madeCounts[at - 1] ?? 0) + 1)) {
              gapped += 1
            }
            if (madeCounts.length !== counts.size) cut += 1
            if ((madeCounts[0] ?? 0) > 0) bridged += 1
            cases += 1
            if (most === null) none += 1
            if ((most ?? 0) >= 3) long += 1
            const sprints = [...facts.known]
            if (sprints.some((each) => facts.endOf(each)?._tag === "closed")) {
              closesInChain += 1
            }
            if (sprints.some((each) => facts.endedBefore(each).has(id) && first(each))) cyclic += 1
            if (sprints.some(neverStarted)) neverStartedCases += 1
          }
        }
      }
    }
    // The boards reach every kind of answer.
    expect(cases).toBeGreaterThan(5000)
    expect(none).toBeGreaterThan(800)
    expect(long).toBeGreaterThan(300)
    expect(closesInChain).toBeGreaterThan(3000)
    expect(cyclic).toBeGreaterThan(1200)
    expect(neverStartedCases).toBeGreaterThan(1500)
    // A sprint made after the sprint ended cuts counts, leaves gaps, and can rule out none.
    expect(cut).toBeGreaterThan(300)
    expect(gapped).toBeGreaterThan(4)
    expect(bridged).toBeGreaterThan(25)
  })
})
