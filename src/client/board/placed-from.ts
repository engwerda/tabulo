import {
  type InList,
  type IssueIdentity,
  listMoved,
  MAX_FROM_LISTS,
  sameList,
} from "../../shared/api.ts"
import { endingLists, type PlaceWrite, type SprintEnd, type WriteOfIssue } from "./writes.ts"

// Where a placement says its issue is: every list, with its count of list changes, that the
// member's own writes can have left the issue in, which the server compares.

/**
 * How a write of the member's that may move an issue to another list ended for that issue, as far
 * as the client can tell: saved, with the list and count the server answered the issue in (`list`);
 * not saved, as a refusal below 500 says, or saved without moving the issue, as a deletion or close
 * whose answer leaves no room for it (`heldNever`); or unknown, which may have moved it, as a saved
 * deletion or close of a sprint whose answer does not name the issue but may have moved it
 * (`endedAs`).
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
 * The lists `write`'s issue may be in once a write of `before` was saved with the issue in `saved`,
 * when it was in one of `lists` before. The answer says where the issue was at that write's turn,
 * and every change of list counts one, so the read `write` was made on is newer only when it counts
 * more list changes than the answer, however few the ends of sprints the page knew of may have
 * taken (`from`): its lists stand. Otherwise the answer is newer than the read and every end of a
 * sprint that moved the issue before that turn, so the issue is where the answer has it, past each
 * end the page knew of when the member made `write` (`PlaceWrite.pastEnds`), as it goes past them
 * from a read: one of the answer's sprint ended after the answer, since an ended sprint holds no
 * issue, and before the member made `write`, so it moved the issue on, from that place and as the
 * page knew it then, along that sprint's own chain of ends, not the read's. An end the page learned
 * of only since is another member's change the member did not see, after which the server refuses
 * the placement as it refuses any (409 `plan_changed`).
 */
const afterSave = (write: PlaceWrite, lists: ReadonlyArray<InList>, saved: InList) =>
  write.from.every((each) => saved.listChanges < each.listChanges) ? lists : write.pastEnds(saved)

/**
 * The lists a placement names as the ones its issue may be in, when its turn comes, each with the
 * count of list changes the issue has there (`InList`), which the server compares: the list the
 * newest read had the issue in when the member made it (`from`), as the member's writes on their
 * way then (`before`) left it, by how each `ended` for the issue.
 *
 * - A write that was saved answered where the issue was then: a placement, move, estimate, or
 *   epic choice its plan, a deletion or close of a sprint each issue it named among those it moved.
 *   That replaces every list before it, read or worked out, unless the read is newer (`afterSave`).
 * - A write that was not saved changed nothing.
 * - A placement that may have been saved moved the issue from each list its request named, which
 *   are at most `MAX_FROM_LISTS` of them (`namedLists`), while the issue was there: in one of the
 *   lists so far, or in one an end of a sprint the page knew of moved it on from into them, since
 *   the placement may have come before that end. Or it left the issue.
 * - A deletion that may have been saved, or that was saved and does not name the issue while its
 *   answer leaves room for it, returned it from that sprint to the backlog, one list change later,
 *   or left it: an answer names only the issues the member can read that the server checked, so it
 *   may leave out one it moved. A close moved it to its rollover or, when Forgejo had it closed,
 *   the backlog (`endingLists`). An answer that leaves no room for it changed nothing. When
 *   another member moved the issue to that list at that count first, the server takes the
 *   placement from there, which is the same-count coincidence the spec accepts.
 * - Each list such a placement, deletion, or close may have moved the issue to, it moved it to
 *   while that list's sprint was open, since the server puts no issue in an ended sprint, so the
 *   issue is there or past each end of a sprint the page knew of when the member made `write`, as
 *   after a saved write (`PlaceWrite.pastEnds`). The lists the write may have left it in stay.
 * - A move, estimate, or epic choice that may have been saved changed no list.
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
  ended: (earlier: WriteOfIssue | SprintEnd, issue: IssueIdentity) => Ended,
  known: Map<PlaceWrite, ReadonlyArray<InList>> = new Map(),
): ReadonlyArray<InList> => {
  const worked = known.get(write)
  if (worked !== undefined) return worked
  let lists = write.from
  for (const earlier of write.before) {
    const how = ended(earlier, write.shown)
    if (how._tag === "notSaved") continue
    if (how._tag === "saved") {
      lists = afterSave(write, lists, how.list)
      continue
    }
    if (earlier._tag === "Place") {
      const taken = namedLists(placedFrom(earlier, ended, known)).filter((list) =>
        [list, ...write.pastEnds(list)].some((now) => lists.some((each) => sameList(each, now))),
      )
      lists = withLists(
        lists,
        taken.flatMap((each) => write.pastEnds(listMoved(each, earlier.placement.toSprint))),
      )
      continue
    }
    if (earlier._tag !== "SprintDelete" && earlier._tag !== "SprintClose") continue
    const to = endingLists(earlier)
    lists = withLists(
      lists,
      lists
        .filter((each) => each.sprint === earlier.sprint)
        .flatMap((each) => to.flatMap((sprint) => write.pastEnds(listMoved(each, sprint)))),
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
