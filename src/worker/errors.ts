import { Schema } from "effect"

export class ForgejoUnauthorized extends Schema.TaggedError<ForgejoUnauthorized>()(
  "ForgejoUnauthorized",
  {},
) {}

export class ForgejoRequestFailed extends Schema.TaggedError<ForgejoRequestFailed>()(
  "ForgejoRequestFailed",
  { status: Schema.Number },
) {}

/** Forgejo refused the request for this user, for example a write without push access. */
export class ForgejoForbidden extends Schema.TaggedError<ForgejoForbidden>()(
  "ForgejoForbidden",
  {},
) {}

/** The organization, repository, or issue does not exist or the user cannot see it. */
export class ForgejoNotFound extends Schema.TaggedError<ForgejoNotFound>()("ForgejoNotFound", {}) {}

export class ForgejoUnreachable extends Schema.TaggedError<ForgejoUnreachable>()(
  "ForgejoUnreachable",
  { message: Schema.String },
) {}

export class ForgejoDecodeFailed extends Schema.TaggedError<ForgejoDecodeFailed>()(
  "ForgejoDecodeFailed",
  { message: Schema.String },
) {}

/** The OAuth token endpoint rejected the code or refresh token itself (dead, expired, or already used). */
export class OAuthGrantRejected extends Schema.TaggedError<OAuthGrantRejected>()(
  "OAuthGrantRejected",
  {},
) {}

export class OAuthStateInvalid extends Schema.TaggedError<OAuthStateInvalid>()(
  "OAuthStateInvalid",
  {},
) {}

export class OAuthCallbackInvalid extends Schema.TaggedError<OAuthCallbackInvalid>()(
  "OAuthCallbackInvalid",
  { message: Schema.String },
) {}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()("SessionNotFound", {}) {}

export class BoardRequestInvalid extends Schema.TaggedError<BoardRequestInvalid>()(
  "BoardRequestInvalid",
  { message: Schema.String },
) {}

/** Tabulo refuses a board write before sending it: the viewer may not change this card. */
export class BoardWriteForbidden extends Schema.TaggedError<BoardWriteForbidden>()(
  "BoardWriteForbidden",
  { message: Schema.String },
) {}

/**
 * The user's board is out of date: the moved card left the column they saw, a move's neighbours
 * moved, a new card's column is gone, or a newer version of the board is stored.
 */
export class BoardChanged extends Schema.TaggedError<BoardChanged>()("BoardChanged", {}) {}

/**
 * The plan changed since the user loaded it: a placement's issue is in none of the lists the
 * placement names, so someone else moved it, a sprint is at another version or state than the one a
 * sprint write names, an epic is at another version than the one an epic write names, or the epic
 * an issue is added to is closed.
 */
export class PlanChanged extends Schema.TaggedError<PlanChanged>()("PlanChanged", {}) {}

/**
 * An issue a placement was dropped beside is no longer where the drop saw it: in another list,
 * closed, gone, or on the other side of the other issue the drop names.
 */
export class NeighbourMoved extends Schema.TaggedError<NeighbourMoved>()("NeighbourMoved", {}) {}

/**
 * An issue a placement was dropped beside shares its rank with another plan, which leaves no rank
 * between them.
 */
export class RankTie extends Schema.TaggedError<RankTie>()("RankTie", {}) {}

/** The sprint a placement puts an issue in closed since the page listed it. */
export class SprintClosed extends Schema.TaggedError<SprintClosed>()("SprintClosed", {}) {}

/**
 * The sprint a placement puts an issue in is gone: deleted since the page listed it, or never the
 * organization's. A conflict with the plan the member saw, unlike a sprint write's PlanNotFound.
 */
export class SprintGone extends Schema.TaggedError<SprintGone>()("SprintGone", {}) {}

/** The sprint a placement puts an issue in holds `MAX_SPRINT_ISSUES` other issues. */
export class SprintFull extends Schema.TaggedError<SprintFull>()("SprintFull", {
  message: Schema.String,
}) {}

/** The organization has no such sprint or epic: it never had one, or it was deleted. */
export class PlanNotFound extends Schema.TaggedError<PlanNotFound>()("PlanNotFound", {
  what: Schema.Literals(["sprint", "epic"]),
}) {}

/**
 * A plan write would pass a limit, such as a board's 20 open sprints, an organization's 100 open
 * epics, or an epic's 200 issues.
 */
export class PlanLimitReached extends Schema.TaggedError<PlanLimitReached>()("PlanLimitReached", {
  message: Schema.String,
}) {}

/** A board delete names a board that has a planned or active sprint. */
export class BoardHasSprints extends Schema.TaggedError<BoardHasSprints>()("BoardHasSprints", {}) {}

/**
 * A placement names an issue that is closed, as after someone closed it since the page listed it:
 * a plan places only open issues. `issue` names it as `repo#number`.
 */
export class IssueClosed extends Schema.TaggedError<IssueClosed>()("IssueClosed", {
  issue: Schema.String,
}) {}

/**
 * A plan write names an issue, `issue` as `owner/repo#number`, whose repository now has another
 * Forgejo id than the one the member acted on: renamed away, and another repository took its name.
 */
export class IssueReplaced extends Schema.TaggedError<IssueReplaced>()("IssueReplaced", {
  issue: Schema.String,
}) {}

/** The board a write names no longer takes it: it does not read the issue's repository, `repo`. */
export class OffBoard extends Schema.TaggedError<OffBoard>()("OffBoard", {
  repo: Schema.String,
}) {}

/**
 * Forgejo answers the repository a write names by `repo` under another full name: renamed or
 * transferred since the page read it. A write that names a board answers OffBoard instead, since
 * the board no longer shows it under that name.
 */
export class RepoRenamed extends Schema.TaggedError<RepoRenamed>()("RepoRenamed", {
  repo: Schema.String,
}) {}

/** The board a move or new issue names hides the column it goes to, whose title is `column`. */
export class ColumnHidden extends Schema.TaggedError<ColumnHidden>()("ColumnHidden", {
  column: Schema.String,
}) {}

/**
 * A repository of the board failed to list while the server looked for an end of a column or of
 * the backlog, so it cannot tell where that end is.
 */
export class BoardReadFailed extends Schema.TaggedError<BoardReadFailed>()("BoardReadFailed", {
  repo: Schema.String,
  message: Schema.String,
}) {}

/**
 * A repository of the board failed to list its open issues while the server closed a sprint, so it
 * cannot tell which of the sprint's issues are finished: it failed (`cutShort` false), or its
 * listing needs more pages than a read takes (`cutShort`).
 */
export class CloseReadFailed extends Schema.TaggedError<CloseReadFailed>()("CloseReadFailed", {
  repo: Schema.String,
  message: Schema.String,
  cutShort: Schema.Boolean,
}) {}

export class BoardNotFound extends Schema.TaggedError<BoardNotFound>()("BoardNotFound", {}) {}

export class BoardLimitReached extends Schema.TaggedError<BoardLimitReached>()(
  "BoardLimitReached",
  {},
) {}

/** A move needed several Forgejo writes, and one failed after an earlier one succeeded. */
export class ForgejoMovePartlyApplied extends Schema.TaggedError<ForgejoMovePartlyApplied>()(
  "ForgejoMovePartlyApplied",
  { reason: Schema.String },
) {}

/**
 * The epic import could not read all that the parsed epics of its repositories need, so it writes
 * nothing: a read failed or ran out of pages (`unread`), or a repository's name changed hands
 * while it read, so an issue's address named two repositories (`renamed`).
 */
export class EpicImportIncomplete extends Schema.TaggedError<EpicImportIncomplete>()(
  "EpicImportIncomplete",
  { reason: Schema.Literals(["unread", "renamed"]) },
) {}

/**
 * The epic import names repositories of `org` that it cannot import from, each as the member sent
 * it: Forgejo answered 403 or 404 for those `unreadable`, so they do not exist or the user cannot
 * read them, and redirected those `moved` to another organization, whose references would not
 * mean what they say in `org`.
 */
export class EpicImportReposUnavailable extends Schema.TaggedError<EpicImportReposUnavailable>()(
  "EpicImportReposUnavailable",
  {
    org: Schema.String,
    unreadable: Schema.Array(Schema.String),
    moved: Schema.Array(Schema.String),
  },
) {}

/** A listing that the whole response depends on did not fit in the request's Forgejo pages. */
export class PageBudgetExhausted extends Schema.TaggedError<PageBudgetExhausted>()(
  "PageBudgetExhausted",
  {},
) {}

export class ConfigInvalid extends Schema.TaggedError<ConfigInvalid>()("ConfigInvalid", {
  message: Schema.String,
}) {}

export type ForgejoError =
  | ForgejoUnauthorized
  | ForgejoForbidden
  | ForgejoNotFound
  | ForgejoRequestFailed
  | ForgejoUnreachable
  | ForgejoDecodeFailed

/** Errors that leave Forgejo usable but one read failed; a dashboard section shows them. */
export type ForgejoReadError = Exclude<ForgejoError, ForgejoUnauthorized>

export const FORGEJO_READ_ERRORS = [
  "ForgejoForbidden",
  "ForgejoNotFound",
  "ForgejoRequestFailed",
  "ForgejoUnreachable",
  "ForgejoDecodeFailed",
] as const satisfies ReadonlyArray<ForgejoReadError["_tag"]>

export const describeForgejoError = (error: ForgejoError) => {
  switch (error._tag) {
    case "ForgejoUnauthorized":
      return "Forgejo did not accept your sign-in"
    case "ForgejoForbidden":
      return "Forgejo did not allow this"
    case "ForgejoNotFound":
      return "Not found in Forgejo, or you cannot see it"
    case "ForgejoRequestFailed":
      return `Forgejo had a problem (HTTP ${error.status}); try again in a moment`
    case "ForgejoUnreachable":
      return "Forgejo did not respond; try again in a moment"
    case "ForgejoDecodeFailed":
      return "Forgejo sent an answer Tabulo does not understand"
  }
}
