import { describe, expect, it } from "vitest"
import { type Ended, placedFrom } from "../src/client/board/placed-from.ts"
import type {
  PlaceWrite,
  SprintDelete,
  SprintEnd,
  WriteOfIssue,
} from "../src/client/board/writes.ts"
import { type InList, listMoved, sameList } from "../src/shared/api.ts"

// Every interleaving, up to a bound, of one member's placements of one issue and their deletion of
// a sprint, another member's moves of the issue and deletion of that sprint, the member's reads,
// and answers that arrive, fail before the server, or are lost. The server here is plan-place.sql
// and sprint-delete-1.sql for one issue: a placement is taken while the issue is in one of the
// lists it names at that count, and every change of list counts one. Each placement as it is sent
// must name exactly the stays the member's own writes can have left the issue at, worked out one
// history at a time (`ownReach`); the server must refuse it only once someone else moved the issue
// after the member's newest answer about it, and take it from no stay only someone else's move
// left the issue at, but where the member's own writes may have left it too.

const A = 1
const B = 2
const LISTS = [null, A, B] as const

type Made =
  | {
      readonly tag: "Place"
      readonly to: number | null
      readonly from: InList
      /** The count the issue had when the server last told the member where it is. */
      readonly seenAt: number
      readonly before: ReadonlyArray<number>
    }
  | { readonly tag: "Delete" }

/** What the server did with the request in flight. */
type Result = { readonly saved: boolean; readonly list?: InList }

type State = {
  /**
   * The server: the issue's list and count, whether sprint A exists, and the counts others made.
   */
  readonly server: InList
  readonly sprintA: boolean
  readonly foreign: ReadonlyArray<number>
  /** The client: the list its newest answer about the issue has, and its writes by id. */
  readonly cache: InList
  /**
   * The count of the last answer the cache has: a deletion's answer names only what it returned.
   */
  readonly seenAt: number
  readonly made: ReadonlyArray<Made>
  readonly pending: ReadonlyArray<number>
  readonly ended: Readonly<Record<number, Ended>>
  /** The lists each placement named as it was sent. */
  readonly named: Readonly<Record<number, ReadonlyArray<InList>>>
  readonly flight: { readonly stage: "sent" | "handled"; readonly result?: Result } | null
  readonly reads: number
  readonly moves: number
}

const START: State = {
  server: { sprint: null, listChanges: 0 },
  sprintA: true,
  foreign: [],
  cache: { sprint: null, listChanges: 0 },
  seenAt: 0,
  made: [],
  pending: [],
  ended: {},
  named: {},
  flight: null,
  reads: 0,
  moves: 0,
}

/** How many of each event a walk makes at most. */
type Bounds = {
  readonly places: number
  readonly deletes: number
  readonly reads: number
  readonly moves: number
}

/**
 * How the server compares a placement's stays: by list and count, or, as before it, by list alone.
 */
type Compare = "stays" | "lists"

/** The member's writes of `state` as `placedFrom` takes them, by id. */
const writesOf = (state: State) => {
  const writes: Array<PlaceWrite | SprintEnd> = []
  for (const each of state.made) {
    writes.push(
      each.tag === "Delete"
        ? ({ _tag: "SprintDelete", sprint: A } as SprintDelete)
        : ({
            _tag: "Place",
            placement: { toSprint: each.to },
            from: [each.from],
            before: each.before.map((id) => writes[id]),
            pastEnds: (list: InList) => [list],
            lost: [],
          } as unknown as PlaceWrite),
    )
  }
  return writes
}

const endedOf = (state: State, writes: ReadonlyArray<PlaceWrite | SprintEnd>) => {
  const ids = new Map<WriteOfIssue | SprintEnd, number>(writes.map((write, id) => [write, id]))
  return (earlier: WriteOfIssue | SprintEnd): Ended =>
    state.ended[ids.get(earlier) ?? -1] ?? { _tag: "unknown" }
}

const holds = (lists: ReadonlyArray<InList>, list: InList) =>
  lists.some((each) => sameList(each, list))

/**
 * The lists the member's own writes can have left the issue of placement `id` in, worked out one
 * history at a time: each of its earlier writes whose end the client cannot tell either was saved
 * or was not. Each earlier placement takes the issue only from a list it named as it was sent.
 */
const ownReach = (state: State, id: number): ReadonlyArray<InList> => {
  const write = state.made[id]
  if (write?.tag !== "Place") return []
  const unknown = write.before.filter((each) => state.ended[each]?._tag === "unknown")
  const reached: Array<InList> = []
  for (let bits = 0; bits < 1 << unknown.length; bits += 1) {
    let at = write.from
    for (const each of write.before) {
      const how = state.ended[each] ?? { _tag: "unknown" }
      const earlier = state.made[each]
      const saved =
        how._tag === "saved" ||
        (how._tag === "unknown" && ((bits >> unknown.indexOf(each)) & 1) === 1)
      if (earlier === undefined || !saved) continue
      if (how._tag === "saved") {
        if (how.list.listChanges >= write.from.listChanges) at = how.list
      } else if (earlier.tag === "Delete") {
        if (at.sprint === A) at = listMoved(at, null)
      } else if (holds(state.named[each] ?? [], at)) {
        at = listMoved(at, earlier.to)
      }
    }
    if (!holds(reached, at)) reached.push(at)
  }
  return reached
}

type Found = { readonly what: string; readonly trail: ReadonlyArray<string> }

/** Every state one event after `state`, with what the event was. */
const steps = (
  state: State,
  bounds: Bounds,
  compare: Compare,
  problems: (what: string) => void,
) => {
  const next: Array<readonly [string, State]> = []
  const places = state.made.filter((each) => each.tag === "Place").length
  const deletes = state.made.length - places
  if (places < bounds.places) {
    for (const to of LISTS) {
      if (to === A && !state.sprintA && state.cache.sprint !== A) continue
      next.push([
        `make ${to}`,
        {
          ...state,
          made: [
            ...state.made,
            { tag: "Place", to, from: state.cache, seenAt: state.seenAt, before: state.pending },
          ],
          pending: [...state.pending, state.made.length],
        },
      ])
    }
  }
  if (deletes < bounds.deletes) {
    next.push([
      "make delete",
      {
        ...state,
        made: [...state.made, { tag: "Delete" }],
        pending: [...state.pending, state.made.length],
      },
    ])
  }
  if (state.reads < bounds.reads) {
    next.push([
      "read",
      { ...state, cache: state.server, seenAt: state.server.listChanges, reads: state.reads + 1 },
    ])
  }
  if (state.moves < bounds.moves) {
    const moved = (to: number | null, sprintA = state.sprintA): State => {
      const server = listMoved(state.server, to)
      return {
        ...state,
        server,
        sprintA,
        foreign: [...state.foreign, server.listChanges],
        moves: state.moves + 1,
      }
    }
    for (const to of LISTS) {
      if (to !== state.server.sprint && (to !== A || state.sprintA)) {
        next.push([`other moves to ${to}`, moved(to)])
      }
    }
    if (state.sprintA) {
      next.push([
        "other deletes A",
        state.server.sprint === A
          ? moved(null, false)
          : { ...state, sprintA: false, moves: state.moves + 1 },
      ])
    }
  }
  const id = state.pending[0]
  const write = id === undefined ? undefined : state.made[id]
  if (id === undefined || write === undefined) return next
  /** The write in flight ends as `how`: the client reads again unless it knows how it ended. */
  const ends = (how: Ended, cache = state.cache, seenAt = state.seenAt): State => ({
    ...state,
    cache: how._tag === "unknown" ? state.server : cache,
    seenAt: how._tag === "unknown" ? state.server.listChanges : seenAt,
    ended: { ...state.ended, [id]: how },
    pending: state.pending.slice(1),
    flight: null,
  })
  if (state.flight === null) {
    const writes = writesOf(state)
    const named =
      write.tag === "Place"
        ? placedFrom(writes[id] as PlaceWrite, endedOf(state, writes))
        : undefined
    if (named !== undefined) {
      const reach = ownReach(state, id)
      const same = named.length === reach.length && named.every((each) => holds(reach, each))
      if (!same) {
        problems(`names ${JSON.stringify(named)}, own writes reach ${JSON.stringify(reach)}`)
      }
    }
    next.push([
      "send",
      {
        ...state,
        named: named === undefined ? state.named : { ...state.named, [id]: named },
        flight: { stage: "sent" },
      },
    ])
    return next
  }
  if (state.flight.stage === "sent") {
    next.push(["fails before the server, as Tabulo says", ends({ _tag: "notSaved" })])
    next.push(["fails before the server at a gateway", ends({ _tag: "unknown" })])
    if (write.tag === "Delete") {
      if (!state.sprintA) {
        next.push([
          "server refuses: no such sprint",
          { ...state, flight: { stage: "handled", result: { saved: false } } },
        ])
        return next
      }
      // It answers the issue only when it returned it, and then only when the member can read it
      // and the server checked its repository, so it may also leave out one it returned.
      const returned = state.server.sprint === A
      const server = returned ? listMoved(state.server, null) : state.server
      const deleted = (result: Result): State => ({
        ...state,
        server,
        sprintA: false,
        flight: { stage: "handled", result },
      })
      next.push(["server deletes A", deleted({ saved: true })])
      if (returned) {
        next.push(["server deletes A and names the issue", deleted({ saved: true, list: server })])
      }
      return next
    }
    const named = state.named[id] ?? []
    const open = write.to !== A || state.sprintA
    const known = !state.foreign.some((count) => count > write.seenAt)
    // By list alone, the model must find overwrites.
    const taken =
      compare === "lists"
        ? named.some((each) => each.sprint === state.server.sprint)
        : holds(named, state.server)
    if (!taken && known) {
      problems(`refused at ${JSON.stringify(state.server)} though nobody else moved the issue`)
    }
    if (taken && !known && !holds(ownReach(state, id), state.server)) {
      problems(`taken at ${JSON.stringify(state.server)}, where only someone else put the issue`)
    }
    const server = taken && open ? listMoved(state.server, write.to) : state.server
    next.push([
      taken && open ? "server saves" : "server refuses",
      {
        ...state,
        server,
        flight: { stage: "handled", result: { saved: taken && open, list: server } },
      },
    ])
    return next
  }
  const { result } = state.flight
  next.push(["answer lost", ends({ _tag: "unknown" })])
  if (result?.saved !== true) {
    next.push(["refusal arrives", ends({ _tag: "notSaved" })])
  } else if (write.tag === "Delete" && result.list === undefined) {
    // Saved without naming the issue, which it may have moved: the client reads again only when its
    // cache has the issue in the deleted sprint (`sprintWrites`).
    const left = state.cache.sprint === A
    next.push([
      "answer arrives",
      left
        ? ends({ _tag: "unknown" })
        : { ...ends({ _tag: "unknown" }), cache: state.cache, seenAt: state.seenAt },
    ])
  } else {
    const list = result.list ?? state.server
    const newer = list.listChanges >= state.cache.listChanges ? list : undefined
    next.push([
      "answer arrives",
      ends({ _tag: "saved", list }, newer ?? state.cache, newer?.listChanges ?? state.seenAt),
    ])
  }
  return next
}

/** A 53-bit hash of `text` (cyrb53), so a walk keeps a number for each state it saw. */
const hash = (text: string) => {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

/** Walks every state within `bounds`, and answers how many it saw and the first problems found. */
const walk = (bounds: Bounds, compare: Compare = "stays") => {
  const seen = new Set<number>()
  const found: Array<Found> = []
  const stack: Array<readonly [State, ReadonlyArray<string>]> = [[START, []]]
  while (stack.length > 0) {
    const [state, trail] = stack.pop() as readonly [State, ReadonlyArray<string>]
    const key = hash(JSON.stringify(state))
    if (seen.has(key)) continue
    seen.add(key)
    const reached = steps(state, bounds, compare, (what) => {
      if (found.length < 8) found.push({ what, trail })
    })
    for (const [event, next] of reached) stack.push([next, [...trail, event]])
  }
  return { states: seen.size, found }
}

describe("where a placement says its issue is, over every interleaving up to a bound", () => {
  it("names the stays the member's own writes can reach, and is refused only after someone else's move, with placements and another member's moves", () => {
    // As many states as the walk keyed by md5 saw, so no two of them shared a hash.
    expect(walk({ places: 2, deletes: 0, reads: 1, moves: 2 })).toEqual({
      states: 39190,
      found: [],
    })
  })

  it("does so with the member's deletion of a sprint and another member's", () => {
    expect(walk({ places: 2, deletes: 1, reads: 1, moves: 1 })).toEqual({
      states: 138118,
      found: [],
    })
  })

  it("finds the overwrite a server that compares lists alone lets through", () => {
    const { found } = walk({ places: 2, deletes: 0, reads: 1, moves: 2 }, "lists")
    expect(found.map(({ what }) => what)).toContain(
      'taken at {"sprint":null,"listChanges":2}, where only someone else put the issue',
    )
  })
})
