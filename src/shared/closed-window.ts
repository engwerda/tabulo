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
