import {
  type InList,
  type IssueIdentity,
  listMoved,
  MAX_FROM_LISTS,
  sameList,
} from "../../shared/api.ts"
import { endingLists, type PlaceWrite, type SprintEnd } from "./writes.ts"

// Where a placement says its issue is: every list, with its count of list changes, that the
// member's own writes can have left the issue in, which the server compares.

/**
 * How a write of the member's that may move an issue to another list ended for that issue, as far
 * as the client can tell: saved, with the list and count the server answered the issue in (`list`);
 * not saved, as a refusal below 500 says; or unknown, which may have moved it, as a saved deletion
 * or close of a sprint whose answer does not name the issue (`endedAs`).
 */
export type Ended =
  | { readonly _tag: "saved"; readonly list: InList }
  | { readonly _tag: "notSaved" }
  | { readonly _tag: "unknown" }

/** `lists` with those of `more` it does not hold, each once. */
const withLists = (lists: ReadonlyArray<InList>, more: ReadonlyArray<InList>) => {
  const all = [...lists]
  for (const each of more) if (!all.some((known) => sameList(known, each))) all.push(each)
  return all
}

/**
 * The lists a placement names as the ones its issue may be in, when its turn comes, each with the
 * count of list changes the issue has there (`InList`), which the server compares: the list the
 * newest read had the issue in when the member made it (`from`), as the member's writes on their
 * way then (`before`) left it, by how each `ended` for the issue.
 *
 * - A write that was saved answered where the issue was then: a placement its plan, a deletion or
 *   close of a sprint each issue it named among those it moved. That is newer than the read unless
 *   the read counts more list changes, which it then made after that save. A read whose count the
 *   page cannot tell names each count it may have (`planStays`), so a save that counts as many as
 *   the fewest of them, but fewer than the most, may be newer or older: the placement names both.
 * - A write that was not saved changed nothing.
 * - A placement that may have been saved moved the issue from each list its request named, which
 *   are at most `MAX_FROM_LISTS` of them (`namedLists`), or left it.
 * - A deletion that may have been saved, or that was saved and does not name the issue, returned it
 *   from that sprint to the backlog, one list change later, or left it: an answer names only the
 *   issues the member can read that the server checked, so it may leave out one it moved. A close
 *   moved it to its rollover or, when Forgejo had it closed, the backlog (`endingLists`). When
 *   another member moved the issue to that list at that count first, the server takes the
 *   placement from there, which is the same-count coincidence the spec accepts.
 *
 * So it names every list the member's own writes can have left the issue in, and the server
 * refuses it only when someone else moved the issue since, unless there are more than
 * `MAX_FROM_LISTS` of them: the request then names only some (`namedLists`), and a refusal may be
 * the member's own writes' doing, which its notice says. A list repeats when someone moves the
 * issue away and back, and a count never does, so no rule here weighs a read against a save by the
 * lists they name. `known` holds the lists of the placements worked out so far, which a caller
 * that asks for many placements keeps, since each one asks for those before it.
 */
export const placedFrom = (
  write: PlaceWrite,
  ended: (earlier: PlaceWrite | SprintEnd, issue: IssueIdentity) => Ended,
  known: Map<PlaceWrite, ReadonlyArray<InList>> = new Map(),
): ReadonlyArray<InList> => {
  const worked = known.get(write)
  if (worked !== undefined) return worked
  const counts = write.from.map((each) => each.listChanges)
  const [fewest, readChanges] = [Math.min(...counts), Math.max(...counts)]
  let lists = write.from
  for (const earlier of write.before) {
    const how = ended(earlier, write.shown)
    if (how._tag === "notSaved") continue
    if (how._tag === "saved") {
      if (how.list.listChanges >= readChanges) lists = [how.list]
      else if (how.list.listChanges >= fewest) lists = withLists(lists, [how.list])
      continue
    }
    if (earlier._tag === "Place") {
      const named = namedLists(placedFrom(earlier, ended, known))
      const taken = lists.filter((each) => named.some((list) => sameList(list, each)))
      lists = withLists(
        lists,
        taken.map((each) => listMoved(each, earlier.placement.toSprint)),
      )
      continue
    }
    const to = endingLists(earlier)
    lists = withLists(
      lists,
      lists
        .filter((each) => each.sprint === earlier.sprint)
        .flatMap((each) => to.map((sprint) => listMoved(each, sprint))),
    )
  }
  known.set(write, lists)
  return lists
}

/**
 * The lists a request names: `lists`, the ones with the most list changes when there are too many.
 */
export const namedLists = (lists: ReadonlyArray<InList>) =>
  lists.length <= MAX_FROM_LISTS
    ? lists
    : [...lists].sort((a, b) => b.listChanges - a.listChanges).slice(0, MAX_FROM_LISTS)
