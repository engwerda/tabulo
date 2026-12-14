/**
 * Whether a read whose window of closed issues starts at `since` (epoch milliseconds or an ISO
 * time) lists an issue that is `state` and closed at `closedAt`: an open issue always, a closed one
 * when it closed since. The board's Done column and the plan's sprints each list closed issues by
 * their own window, which their answers name (`closedSince`).
 */
export const listedSince = (
  issue: { readonly state: string; readonly closedAt: string | null },
  since: number | string,
) =>
  issue.state === "open" ||
  (issue.closedAt !== null &&
    Date.parse(issue.closedAt) >= (typeof since === "number" ? since : Date.parse(since)))

/**
 * What a board read says of the closed issues it shows: Done shows those closed since
 * `closedSince`, the Done window's start, and those of the active sprint `sprint` closed since
 * `sprintSince`, the sprint's first day (UTC) or the start of the read's closed listings when that
 * is later, so the sprint's finished work stays on its board. Times are epoch milliseconds or ISO.
 */
export type BoardWindow = {
  readonly closedSince: number | string
  readonly sprint: { readonly id: number } | null
  readonly sprintSince: number | string | null
}

/**
 * Whether a board read by `window` shows an issue that is `state`, closed at `closedAt`, and in the
 * plan's `sprint`: an open issue always, a closed one within the Done window or, in the active
 * sprint, since `sprintSince`. The one rule for the server's board reads and ends and the client's
 * boards (`showsCard`).
 */
export const inBoardWindow = (
  issue: {
    readonly state: string
    readonly closedAt: string | null
    readonly plan: { readonly sprint: number | null } | null
  },
  { closedSince, sprint, sprintSince }: BoardWindow,
) =>
  listedSince(issue, closedSince) ||
  (sprint !== null &&
    sprintSince !== null &&
    issue.plan?.sprint === sprint.id &&
    listedSince(issue, sprintSince))

/** The first moment of `day`, `YYYY-MM-DD`, in UTC, in epoch milliseconds. */
export const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`)

/**
 * A board read's `sprintSince` for an active sprint that starts on `startsOn`, given `listedFrom`,
 * the start of the read's closed listings: the sprint's first day, or `listedFrom` when that is
 * later, since the read lists no issue closed before it. An ISO time.
 */
export const sprintListedSince = (listedFrom: number | string, startsOn: string) =>
  new Date(
    Math.max(
      typeof listedFrom === "number" ? listedFrom : Date.parse(listedFrom),
      dayStart(startsOn),
    ),
  ).toISOString()

/**
 * When the server's windows of closed issues start by its clock, in epoch milliseconds: the Done
 * window's, `BOARD_DONE_DAYS` back, and the limit of a sprint's, 90 days back. Both move later as
 * time passes, so a window only shrinks until the board's active sprint changes.
 */
export type WindowClock = { readonly doneSince: number; readonly sprintLimit: number }

/** A sprint's first day, which decides how far back its board's windows reach while it is active. */
type ActiveSprint = { readonly startsOn: string }

/**
 * Since when a board's plan lists its sprints' closed issues, by `clock`, given its active sprint:
 * the earlier of the Done window's start and the active sprint's first day (UTC), so the sprint's
 * finished work stays in it, though never past the limit, so neither a sprint with a wrong year nor
 * a long Done window lists a year of closed issues. The one rule for the server's plans
 * (`sprintWindowStart`) and the client's (`withPlanWindow`, `planSinceIf`).
 */
export const planWindowStart = (clock: WindowClock, active: ActiveSprint | null | undefined) =>
  Math.max(
    active == null ? clock.doneSince : Math.min(clock.doneSince, dayStart(active.startsOn)),
    clock.sprintLimit,
  )

/**
 * Since when a board lists closed issues, by `clock`, given its active sprint: the earlier of the
 * Done window's start, which it reads whole however long it is, and the active sprint's first day
 * (UTC), which reaches back no further than the limit. The one rule for the server's board reads
 * (`boardWindowStart`) and the client's (`boardWindowAt`).
 */
export const boardListingStart = (clock: WindowClock, active: ActiveSprint | null | undefined) =>
  active == null
    ? clock.doneSince
    : Math.min(clock.doneSince, Math.max(dayStart(active.startsOn), clock.sprintLimit))

/**
 * The window a board read by `clock` shows closed issues by while `active` is its active sprint:
 * Done's, and since when the sprint's own show (`sprintListedSince` of `boardListingStart`).
 */
export const boardWindowAt = (
  clock: WindowClock,
  active: (ActiveSprint & { readonly id: number }) | null,
): BoardWindow => ({
  closedSince: clock.doneSince,
  sprint: active,
  sprintSince:
    active === null ? null : sprintListedSince(boardListingStart(clock, active), active.startsOn),
})

/**
 * Whether a board read by `window` lists every closed issue of its active sprint that Done shows:
 * its closed listings reached back to the sprint's first day, or to `sprintLimit`, 90 days back,
 * when the sprint began earlier. A sprint that started or moved its first day earlier while the
 * board read, or since, as a write on its way, may have finished work the read did not list.
 * Without an active sprint, it does.
 */
export const coversSprint = ({
  sprint,
  sprintSince,
  sprintLimit,
}: {
  readonly sprint: { readonly startsOn: string } | null
  readonly sprintSince: string | null
  readonly sprintLimit: string
}) =>
  sprint === null ||
  (sprintSince !== null &&
    Date.parse(sprintSince) <= Math.max(dayStart(sprint.startsOn), Date.parse(sprintLimit)))
