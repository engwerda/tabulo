import { type InList, listMoved, MAX_FROM_LISTS, sameList } from "../../shared/api.ts"
import type { PlaceWrite, SprintDelete } from "./writes.ts"

// Where a placement says its issue is: every list, with its count of list changes, that the
// member's own writes can have left the issue in, which the server compares.

/**
 * How a write of the member's that may move an issue to another list ended, as far as the client
 * can tell: saved, a placement with the list the server answered its issue in (`list`); not saved,
 * as Tabulo said; or unknown, which may have been saved.
 */
export type Ended =
  | { readonly _tag: "saved"; readonly list?: InList }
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
 * way then (`before`) left it, by how each `ended`.
 *
 * - A placement that was saved answered where the issue was then. That is newer than the read
 *   unless the read counts more list changes, which it then made after that save.
 * - A placement that was not saved changed nothing.
 * - A placement that may have been saved moved the issue from each list it named, or left it.
 * - A deletion of a sprint that was saved returned the issue from that sprint to the backlog, one
 *   list change later; one that was not saved changed nothing; one that may have been did either.
 *
 * So it names every list the member's own writes can have left the issue in, and the server
 * refuses it only when someone else moved the issue since. A list repeats when someone moves the
 * issue away and back, and a count never does, so no rule here weighs a read against a save by the
 * lists they name. `known` holds the lists of the placements worked out so far, which a caller
 * that asks for many placements keeps, since each one asks for those before it.
 */
export const placedFrom = (
  write: PlaceWrite,
  ended: (earlier: PlaceWrite | SprintDelete) => Ended,
  known: Map<PlaceWrite, ReadonlyArray<InList>> = new Map(),
): ReadonlyArray<InList> => {
  const worked = known.get(write)
  if (worked !== undefined) return worked
  const readChanges = Math.max(...write.from.map((each) => each.listChanges))
  let lists = write.from
  for (const earlier of write.before) {
    const how = ended(earlier)
    if (how._tag === "notSaved") continue
    if (earlier._tag === "Place") {
      if (how._tag === "saved") {
        if (how.list !== undefined && how.list.listChanges >= readChanges) lists = [how.list]
        continue
      }
      const named = placedFrom(earlier, ended, known)
      const taken = lists.filter((each) => named.some((list) => sameList(list, each)))
      lists = withLists(
        lists,
        taken.map((each) => listMoved(each, earlier.placement.toSprint)),
      )
      continue
    }
    const returned = lists
      .filter((each) => each.sprint === earlier.sprint)
      .map((each) => listMoved(each, null))
    lists = withLists(
      how._tag === "saved" ? lists.filter((each) => each.sprint !== earlier.sprint) : lists,
      returned,
    )
  }
  known.set(write, lists)
  return lists
}

/** The lists a request names: `lists`, the ones with the most list changes when there are too many. */
export const namedLists = (lists: ReadonlyArray<InList>) =>
  lists.length <= MAX_FROM_LISTS
    ? lists
    : [...lists].sort((a, b) => b.listChanges - a.listChanges).slice(0, MAX_FROM_LISTS)
