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
