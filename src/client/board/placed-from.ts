import {
  type InList,
  type IssueIdentity,
  listMoved,
  MAX_FROM_LISTS,
  sameIssue,
  sameList,
} from "../../shared/api.ts"
import {
  endingLists,
  endsSprint,
  type PlaceWrite,
  type SprintEnd,
  type UnsettledPlacement,
  type UnsettledWrite,
  type WriteOfIssue,
} from "./writes.ts"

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
 * The lists a placement whose request named its issue in `named` puts it in, `toSprint`'s, one
 * list change on from each of them the issue was in when the request came, should the issue be in
 * one of `lists` now: the server takes it from a list the request named, at that count, while the
 * issue is there, so from one of `lists`, or from one an end of a sprint (`pastEnds`) moved the
 * issue on from into them, since the request may have come before that end. The one rule by which
 * a request's lists (`movedOn`) and the projection's places (`unsettledFrom`, `writtenPlaces`)
 * land a placement of the member's.
 */
export const landsFrom = (
  named: ReadonlyArray<InList>,
  toSprint: number | null,
  lists: ReadonlyArray<InList>,
  pastEnds: (list: InList) => ReadonlyArray<InList>,
): ReadonlyArray<InList> =>
  named
    .filter((list) =>
      [list, ...pastEnds(list)].some((now) => lists.some((each) => sameList(each, now))),
    )
    .map((each) => listMoved(each, toSprint))

/**
 * The lists `earlier`, a write of the member's that may have moved `write`'s issue, sends it to
 * from `lists`, past each end of a sprint the page knew of when the member made `write`
 * (`PlaceWrite.pastEnds`), since it moved it only while that list's sprint was open: a placement
 * from a list its request named (`named`) while the issue was there, in one of `lists` or in one an
 * end the page knew of moved it on from into them (`landsFrom`); a deletion or close from its
 * sprint (`endingLists`).
 */
const movedOn = (
  write: PlaceWrite,
  earlier: PlaceWrite | SprintEnd,
  named: ReadonlyArray<InList>,
  lists: ReadonlyArray<InList>,
): ReadonlyArray<InList> =>
  earlier._tag === "Place"
    ? landsFrom(named, earlier.placement.toSprint, lists, write.pastEnds).flatMap(write.pastEnds)
    : lists
        .filter((each) => each.sprint === earlier.sprint)
        .flatMap((each) =>
          endingLists(earlier).flatMap((sprint) => write.pastEnds(listMoved(each, sprint))),
        )

/** A request of the member's that may still land, with the lists it named its issue in. */
type Landing = { readonly write: PlaceWrite | SprintEnd; readonly named: ReadonlyArray<InList> }

/**
 * `lists` with every list the member's writes whose answer was lost and that may still apply
 * (`lost`) may send `write`'s issue to from one of them, and from those in turn: a request of
 * theirs may reach the server after any read or answer, however late, and the server takes it
 * whenever its check passes (`movedOn`): a placement of the issue from a list its request named
 * (`UnsettledPlacement.sent`), and a deletion or close from its sprint. A move changes no list.
 */
const withLost = (
  write: PlaceWrite,
  lists: ReadonlyArray<InList>,
  lost: ReadonlyArray<UnsettledWrite>,
) => {
  const landing = lost.flatMap(
    (each): ReadonlyArray<Landing> =>
      each._tag === "Place"
        ? sameIssue(each.shown, write.shown)
          ? [{ write: each, named: each.sent }]
          : []
        : each._tag !== "Move" && endsSprint(each)
          ? [{ write: each, named: [] }]
          : [],
  )
  // Breadth first, from the lists each round found: a history lands each request once at most, so
  // every list one reaches is at most as many rounds away as there are requests.
  const all = [...lists]
  let found: ReadonlyArray<InList> = lists
  for (let round = 0; round < landing.length && found.length > 0; round += 1) {
    const from = found
    found = withLists(
      [],
      landing.flatMap((next) => movedOn(write, next.write, next.named, from)),
    ).filter((list) => !all.some((each) => sameList(each, list)))
    all.push(...found)
  }
  return all
}

/**
 * The lists a placement names as the ones its issue may be in, when its turn comes, each with the
 * count of list changes the issue has there (`InList`), which the server compares: the list the
 * newest read had the issue in when the member made it (`from`), as the member's writes on their
 * way then (`before`) left it, by how each `ended` for the issue.
 *
 * - A write that was saved answered where the issue was then: a placement, move, estimate, or
 *   epic choice its plan, a deletion or close of a sprint each issue it named among those it moved.
 *   That replaces every list before it, read or worked out, unless the read is newer (`afterSave`),
 *   but for what a write whose answer was lost may do after it.
 * - A write that was not saved changed nothing.
 * - A placement that may have been saved moved the issue from each list its request named, which
 *   are at most `MAX_FROM_LISTS` of them (`namedLists`), while the issue was there: in one of the
 *   lists so far, or in one an end of a sprint the page knew of moved it on from into them, since
 *   the placement may have come before that end (`landsFrom`). Or it left the issue.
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
 * - A placement, deletion, or close of the member's whose answer was lost may land after the read
 *   `write` was made on and after every answer, however late, since a gateway may answer while the
 *   worker goes on with the request: those the page knew may still apply when the member made
 *   `write` (`PlaceWrite.lost`), and each write of `before` whose answer was lost since (among
 *   `answerLost`), also once a read since tells one applies no more, since no read made after
 *   `write` names a list it sends. So after the read and after each write of `before`, the issue
 *   may also be wherever such a write sends it from there, as above, and from those in turn, each
 *   once (`withLost`).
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
  answerLost: ReadonlyArray<UnsettledWrite> = [],
  known: Map<PlaceWrite, ReadonlyArray<InList>> = new Map(),
): ReadonlyArray<InList> => {
  const worked = known.get(write)
  if (worked !== undefined) return worked
  const before = new Set<unknown>(write.before)
  const lost = [
    ...new Set([
      ...write.lost,
      ...answerLost.filter((each) => before.has(each._tag === "Place" ? each.made : each)),
    ]),
  ]
  let lists: ReadonlyArray<InList> = withLost(write, write.from, lost)
  for (const earlier of write.before) {
    const how = ended(earlier, write.shown)
    if (how._tag === "notSaved") continue
    if (how._tag === "saved") lists = afterSave(write, lists, how.list)
    else if (earlier._tag === "Place") {
      // One whose answer was lost named what its request did; one on its way names what it will.
      const named =
        lost.find(
          (each): each is UnsettledPlacement => each._tag === "Place" && each.made === earlier,
        )?.sent ?? namedLists(placedFrom(earlier, ended, answerLost, known))
      lists = withLists(lists, movedOn(write, earlier, named, lists))
    } else if (earlier._tag === "SprintDelete" || earlier._tag === "SprintClose") {
      lists = withLists(lists, movedOn(write, earlier, [], lists))
    } else continue
    lists = withLost(write, lists, lost)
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
