import { Effect, Exit, Schema } from "effect"
import type {
  BoardColumn,
  BoardLabel,
  CreateCardRequest,
  CreateCardResult,
  MoveCardRequest,
  MoveCardResult,
} from "../shared/api.ts"
import { compareRanks } from "../shared/card-order.ts"
import {
  leftoversAfterAdd,
  misdirectedRemoval,
  moveRemovals,
  moveSteps,
  removedInstead,
} from "../shared/move-writes.ts"
import {
  answersAs,
  type BoardLayout,
  cardKey,
  DONE,
  findBoard,
  labelIdentifier,
  type Neighbour,
  type OpenedBoard,
  parseName,
  parseNeighbours,
  planIssueOf,
  readBoardCards,
  readBoardRecord,
  readShownIssue,
  removalRefused,
  type ShownIssue,
  shownSince,
  toAnsweredCard,
  toBoardCard,
} from "./board.ts"
import { readBoardRepos } from "./board-read.ts"
import { parseBoardId } from "./board-store.ts"
import {
  BoardChanged,
  BoardReadFailed,
  BoardRequestInvalid,
  BoardWriteForbidden,
  ColumnHidden,
  describeForgejoError,
  type ForgejoError,
  ForgejoForbidden,
  ForgejoMovePartlyApplied,
  IssueReplaced,
  OffBoard,
  PlanChanged,
  RepoReplaced,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type RepoRef } from "./forgejo/client.ts"
import type { ForgejoLabel, ForgejoRepoIssue } from "./forgejo/schemas.ts"
import {
  type PlanIssue,
  PlanStore,
  placeBounds,
  placementRank,
  planKey,
  type RankedNeighbour,
  type SprintId,
  SprintIdNumber,
  type SprintRecord,
  type StoredPlan,
  UNPLANNED,
} from "./plan-store.ts"

const toSprintId = Schema.decodeUnknownSync(SprintIdNumber)

// The board's writes that change the organization's one order: a card move and a new issue, and
// the checks every write that names a board makes before it writes.

/**
 * The board a write names, opened as `openBoard` opens every view of it. An unknown board answers
 * BoardNotFound, and a viewer who is not a member of the organization BoardWriteForbidden with
 * `message`. The answer is the board laid out, which fails as the organization's labels failed: a
 * write that names an issue's repository by id yields it only once it decided by that identity.
 */
export const openBoardToWrite = (token: AccessToken, org: string, id: string, message: string) =>
  Effect.gen(function* () {
    const found = yield* findBoard(token, { org, board: parseBoardId(id) })
    if (!found.viewerCanArrange) return yield* new BoardWriteForbidden({ message })
    return found.laidOut
  })

/**
 * Refuses a write that `opened` no longer takes: one in a repository the board does not read, or,
 * given a column, one to a column the board hides. The client showed the board with them, so a
 * settings save changed it since.
 */
export const boardTakes = (opened: OpenedBoard, repo: string, column?: BoardColumn) => {
  if (!opened.board.repos.includes(repo.toLowerCase())) return Effect.fail(new OffBoard({ repo }))
  if (column !== undefined && opened.layout.hidden.has(column.key)) {
    return Effect.fail(new ColumnHidden({ column: column.title }))
  }
  return Effect.void
}

/**
 * Refuses a write that puts an issue of `repo` in `sprint` when the sprint's board does not list
 * the repository, compared by name without regard to case: the board the write names, or another
 * board of the organization, whose repositories `loadBoard` would derive alike. The unchanged
 * default board lists the organization's repositories as the user reads them.
 */
export const sprintTakes = (
  token: AccessToken,
  org: string,
  opened: OpenedBoard,
  sprint: SprintRecord,
  repo: string,
) =>
  Effect.gen(function* () {
    const repos =
      sprint.board === opened.board.id
        ? opened.board.repos
        : yield* readBoardRecord(token, org, sprint.board).pipe(
            Effect.map(({ board }) => board.repos),
            Effect.catchTag("BoardNotFound", () => Effect.succeed([])),
          )
    if (!repos.includes(repo.toLowerCase())) {
      return yield* new BoardRequestInvalid({
        message: `${sprint.name} takes only issues of its board's repositories, which leave out ${repo}`,
      })
    }
  })

/**
 * A list of planned cards that a write can name an end of: a column of the board, its backlog, or
 * a planned or active sprint.
 */
export type PlannedList =
  | { readonly _tag: "Column"; readonly column: string }
  | { readonly _tag: "Backlog" }
  | {
      readonly _tag: "Sprint"
      readonly sprint: SprintId
      /** Since when the sprint's board lists its closed issues (`sprintWindowStart`). */
      readonly closedSince: number
    }

/**
 * The planned issue at `end` of `list` on the board, as the user reads the board now, leaving out
 * `moved`: in a column, the cards the board shows there (`readBoardCards`), in Done those its
 * window shows, whatever their sprint; in the backlog, the open issues whose plan is in no sprint;
 * in a sprint, its open issues and those closed since the list's `closedSince`, as the board's plan
 * lists them. Null when the list has no planned issue. A repository of the board whose listing
 * fails or is cut short answers BoardReadFailed, since the end may be among its issues;
 * repositories the user cannot read do not count.
 */
export const plannedEnd = (
  token: AccessToken,
  org: string,
  opened: OpenedBoard,
  list: PlannedList,
  end: "top" | "bottom",
  moved: PlanIssue | null,
) =>
  Effect.gen(function* () {
    const movedKey = moved === null ? null : planKey(moved)
    const { results, planned } =
      list._tag === "Column"
        ? yield* columnPlanned(token, org, opened, list.column)
        : yield* listPlanned(token, org, opened, list)
    const failed = results.find((result) => result._tag === "Failed")
    if (failed !== undefined) {
      return yield* new BoardReadFailed({ repo: failed.name, message: failed.message })
    }
    const ordered = planned.filter((each) => planKey(each.issue) !== movedKey).sort(compareRanks)
    return (end === "top" ? ordered[0] : ordered.at(-1)) ?? null
  })

/** The planned cards the board shows in `column`, as `GET /api/board` reads them. */
const columnPlanned = (token: AccessToken, org: string, opened: OpenedBoard, column: string) =>
  Effect.map(readBoardCards(token, org, opened, column === DONE.key), ({ results, cards }) => ({
    results,
    planned: cards.flatMap(
      ({ issue, card }): Array<RankedNeighbour> =>
        card.column === column && card.plan !== null
          ? [{ key: card.key, issue: planIssueOf(issue), rank: card.plan.rank }]
          : [],
    ),
  }))

/** The planned issues of the backlog or a sprint on the board's plan. */
const listPlanned = (
  token: AccessToken,
  org: string,
  opened: OpenedBoard,
  list: Exclude<PlannedList, { readonly _tag: "Column" }>,
) =>
  Effect.gen(function* () {
    const closedSince = list._tag === "Sprint" ? list.closedSince : null
    const results = yield* readBoardRepos(
      token,
      org,
      opened.board.repos,
      closedSince === null ? null : new Date(closedSince).toISOString(),
      opened.listed,
    )
    const inList =
      closedSince === null
        ? (issue: ForgejoRepoIssue) => issue.state === "open"
        : shownSince(closedSince)
    const listed = results.flatMap((result) =>
      result._tag === "Loaded"
        ? result.issues.filter(inList).map((issue) => ({
            key: cardKey(org, result.repo.name, issue.number),
            issue: planIssueOf(issue),
          }))
        : [],
    )
    const plans = yield* PlanStore.use((store) =>
      store.plansOf(
        org,
        listed.map(({ issue }) => issue),
      ),
    )
    const sprint = list._tag === "Sprint" ? list.sprint : null
    return {
      results,
      planned: listed.flatMap((each): Array<RankedNeighbour> => {
        const plan = plans.get(planKey(each.issue))
        return plan !== undefined && plan.sprint === sprint ? [{ ...each, rank: plan.rank }] : []
      }),
    }
  })

/** The shown issue with its rank among `plans`, a `plansOf` answer; undefined without a plan. */
const rankedIn = (
  plans: ReadonlyMap<string, StoredPlan>,
  shown: ShownIssue,
): RankedNeighbour | undefined => {
  const plan = plans.get(planKey(shown.named))
  return plan === undefined ? undefined : { key: shown.key, issue: shown.named, rank: plan.rank }
}

/** A label as a move tells it apart, the one it adds among them. */
type LabelRef = Pick<ForgejoLabel, "id" | "name">

/**
 * The labels a move checks each removal by (`removedInstead`): the organization's, and the
 * repository's, which `moveCard` reads before any write when it predicts a removal, and otherwise
 * the first removal reads, once.
 */
type MoveLabels = {
  readonly org: ReadonlyArray<ForgejoLabel>
  readonly repo: Effect.Effect<ReadonlyArray<ForgejoLabel>, ForgejoError>
}

/** Why a step of a move failed. */
type StepError = ForgejoError | BoardWriteForbidden | IssueReplaced | OffBoard

/** One Forgejo write of a move, given the issue as the previous write left it. */
type IssueWrite = (
  issue: ForgejoRepoIssue,
) => Effect.Effect<ForgejoRepoIssue, StepError | ForgejoMovePartlyApplied, ForgejoClient>

/** Why a step of a move failed, for the notice of a move left half done. */
const describeStepError = (error: StepError) =>
  error._tag === "IssueReplaced"
    ? "another repository took its repository's name meanwhile"
    : error._tag === "OffBoard"
      ? "its repository was renamed meanwhile"
      : error._tag === "BoardWriteForbidden"
        ? error.message
        : describeForgejoError(error)

/**
 * A step that runs after a write Forgejo already applied: its failure leaves the move half done.
 */
const afterApplied = <A, R>(step: Effect.Effect<A, StepError, R>) =>
  step.pipe(
    Effect.mapError((error) => new ForgejoMovePartlyApplied({ reason: describeStepError(error) })),
  )

/**
 * Fails unless `repo` still names the repository the member acted on, `moved.repoId`, under that
 * name: with OffBoard when it was renamed or transferred, as the move's first read answers, and
 * with IssueReplaced when another repository took the name. Forgejo writes an issue by its
 * repository's name, so a move reads its repository right before each write, its plan's included:
 * the name may have changed during the reads before, or between two writes. Only the moment
 * between this read and the write stays open, since Forgejo writes by no id.
 */
const stillNamed = (
  token: AccessToken,
  repo: RepoRef,
  moved: { readonly repoId: number; readonly key: string },
) =>
  Effect.gen(function* () {
    const now = yield* ForgejoClient.use((forgejo) => forgejo.repo(token, repo))
    if (!answersAs(now.full_name, repo)) return yield* new OffBoard({ repo: repo.name })
    if (now.id !== moved.repoId) return yield* new IssueReplaced({ issue: moved.key })
  })

/**
 * The repository `ref` names as the user reads it now, which must be the one the member chose,
 * `repoId`, under that name: fails with OffBoard once it was renamed or transferred, as a move
 * answers, and with RepoReplaced once another repository took the name. Forgejo creates an issue
 * by its repository's name, so a new issue reads its repository first and again right before the
 * creation; only the moment between that read and the creation stays open.
 */
const chosenRepo = (token: AccessToken, ref: RepoRef, repoId: number) =>
  Effect.gen(function* () {
    const repo = yield* ForgejoClient.use((forgejo) => forgejo.repo(token, ref))
    if (!answersAs(repo.full_name, ref)) return yield* new OffBoard({ repo: ref.name })
    if (repo.id !== repoId) return yield* new RepoReplaced({ repo: `${ref.owner}/${ref.name}` })
    return repo
  })

/**
 * The Forgejo writes that put the issue in `target`, as `moveSteps` orders them from the read
 * `issue`, and after an addition the removals `leftoversAfterAdd` decides by its answers, which a
 * move whose answer was lost replays on the client. Labels are added or removed one at a time,
 * never replaced as a set, so labels changed in Forgejo since Tabulo read the issue survive.
 * Forgejo writes an issue by its repository's name, so each write first reads the repository and
 * refuses one whose name another repository took since (`IssueReplaced`), and each answer of the
 * issue must be of the repository the member acted on, `moved.repoId`. Only the moment between
 * that read and the write stays open, since Forgejo writes by no id.
 */
const columnWrites = (
  token: AccessToken,
  layout: BoardLayout,
  labels: MoveLabels,
  repo: RepoRef,
  moved: { readonly repoId: number; readonly key: string },
  issue: ForgejoRepoIssue,
  target: BoardColumn,
): ReadonlyArray<IssueWrite> => {
  const { org: orgLabels } = labels
  const guard = stillNamed(token, repo, moved)
  // An answer of another repository's issue, or of the repository under another name since a
  // rename or transfer after the read before the write.
  const ofMoved = (
    answer: ForgejoRepoIssue,
  ): Effect.Effect<ForgejoRepoIssue, IssueReplaced | OffBoard> =>
    answer.repository.id !== moved.repoId
      ? Effect.fail(new IssueReplaced({ issue: moved.key }))
      : answersAs(answer.repository.full_name, repo)
        ? Effect.succeed(answer)
        : Effect.fail(new OffBoard({ repo: repo.name }))
  const setState =
    (state: "open" | "closed"): IssueWrite =>
    (current) =>
      guard.pipe(
        Effect.andThen(
          ForgejoClient.use((forgejo) => forgejo.setIssueState(token, repo, current.number, state)),
        ),
        Effect.flatMap((after) => afterApplied(ofMoved(after))),
      )
  const readBack = (number: number) =>
    ForgejoClient.use((forgejo) => forgejo.issue(token, repo, number)).pipe(Effect.flatMap(ofMoved))
  // Every removal of the move: none unless Forgejo takes each one's identifier as that label
  // (`removedInstead`), by the repository's labels `moveCard` read, else read now, and the
  // organization's; then each, one write at a time.
  const remove = (number: number, removals: ReadonlyArray<LabelRef>) =>
    Effect.gen(function* () {
      const among = { repo: yield* labels.repo, org: orgLabels }
      for (const label of removals) {
        const removed = { ...label, org: orgLabels.some((each) => each.id === label.id) }
        const instead = removedInstead(removed, among)
        if (instead !== undefined) {
          return yield* removalRefused(`${repo.owner}/${repo.name}`, { label: removed, instead })
        }
      }
      for (const label of removals) {
        yield* guard
        yield* ForgejoClient.use((forgejo) =>
          forgejo.removeIssueLabel(token, repo, number, labelIdentifier(orgLabels, label)),
        )
      }
    })
  // Forgejo answers 204 even when the identifier finds another label than the one named, as one
  // made since the check in `moveCard`, so the issue is read back, and a label still there is a
  // refusal.
  const removeColumnLabel =
    (label: LabelRef): IssueWrite =>
    (current) =>
      remove(current.number, [label]).pipe(
        Effect.andThen(afterApplied(readBack(current.number))),
        Effect.flatMap((after) =>
          after.labels.some((other) => other.id === label.id)
            ? Effect.fail(new ForgejoForbidden())
            : Effect.succeed(after),
        ),
      )
  // Adding a status label makes Forgejo drop the others only in its exclusive scope; a
  // repository's non-exclusive label with a column's name stays and is removed here. Forgejo
  // answers the labels alone, so the issue is read back to learn whose issue took the label. A
  // column label leaves only when both answers have it under the same name, and none once the
  // label added is gone, so a change someone made between the two stays, and the move answers
  // where the issue is.
  const addColumnLabel =
    (label: BoardLabel): IssueWrite =>
    (current) =>
      guard.pipe(
        Effect.andThen(
          ForgejoClient.use((forgejo) =>
            forgejo.addIssueLabels(token, repo, current.number, [label.id]),
          ),
        ),
        Effect.flatMap((added) =>
          afterApplied(readBack(current.number)).pipe(
            Effect.flatMap((after) => {
              const leftovers = leftoversAfterAdd<LabelRef>(
                label,
                added.filter(layout.isColumnLabel),
                after.labels.filter(layout.isColumnLabel),
                (one, other) => one.id === other.id && one.name === other.name,
              )
              return leftovers.length === 0
                ? Effect.succeed(after)
                : afterApplied(
                    remove(current.number, leftovers).pipe(
                      Effect.andThen(readBack(current.number)),
                    ),
                  )
            }),
          ),
        ),
      )
  return moveSteps(layout.statusOf(issue), target).map((step) =>
    step._tag === "Close"
      ? setState("closed")
      : step._tag === "Reopen"
        ? setState("open")
        : step._tag === "Remove"
          ? removeColumnLabel(step.label)
          : addColumnLabel(step.label),
  )
}

/**
 * Runs the writes in order and returns the issue as the last one left it. A failure after an
 * earlier write succeeded becomes ForgejoMovePartlyApplied, because Forgejo keeps that write.
 */
const applyWrites = (issue: ForgejoRepoIssue, writes: ReadonlyArray<IssueWrite>) =>
  Effect.gen(function* () {
    let current = issue
    for (const [index, write] of writes.entries()) {
      current = yield* index === 0
        ? write(current)
        : write(current).pipe(
            Effect.mapError((error) =>
              error._tag === "ForgejoMovePartlyApplied"
                ? error
                : new ForgejoMovePartlyApplied({ reason: describeStepError(error) }),
            ),
          )
    }
    return current
  })

/**
 * Moves a card on the board the request names, as the user who owns `token`: changes the issue's
 * state and status label in Forgejo when the column changes, then places its plan in the
 * organization's one order, in the sprint it is in. Between two planned cards, it goes directly
 * after `afterKey` or before `beforeKey`. At an end, it goes before the first or after the last
 * planned card the board shows in the column as the server reads it now. At a rank, it goes where
 * the rank sorts among the other plans, as Undo puts a card back. A refused placement answers the
 * plan as stored. Only organization members may arrange cards, never those of an archived
 * repository, and only on a board that reads the card's repository and shows the column;
 * Forgejo decides each issue write. Every check comes before the first write, and no plan is
 * stored if a Forgejo write fails. The answer says where the card was, which Undo puts it back to.
 */
export const moveCard = (token: AccessToken, login: string, request: MoveCardRequest) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const repoRef = { owner: org, name: yield* parseName("repository", request.repo) }
    const movedKey = cardKey(org, repoRef.name, request.number)
    const { place } = request
    const around = yield* parseNeighbours(org, { ...request, key: movedKey }, place)

    const forgejo = yield* ForgejoClient
    const laidOut = yield* openBoardToWrite(
      token,
      org,
      request.board,
      `Only members of ${org} can arrange its board`,
    )
    const neighbour = (named: Neighbour | null) =>
      named === null ? Effect.succeed(null) : readShownIssue(token, named)
    // The other reads' failures wait for the repository's identity, which decides the answer
    // first: a repository that took the name may not have the issue at all.
    const [repo, issueRead, afterRead, beforeRead] = yield* Effect.all(
      [
        forgejo.repo(token, repoRef),
        Effect.exit(forgejo.issue(token, repoRef, request.number)),
        Effect.exit(neighbour(around.after)),
        Effect.exit(neighbour(around.before)),
      ],
      { concurrency: "unbounded" },
    )
    // A repository renamed or transferred since is no longer on the board under its name, whether
    // or not it is archived, as a placement answers: by the repository read, or by the issue read
    // when the rename came between the two.
    if (!answersAs(repo.full_name, repoRef)) return yield* new OffBoard({ repo: request.repo })
    // A repository that took the name of the one the member acted on since holds another issue.
    if (repo.id !== request.repoId) return yield* new IssueReplaced({ issue: movedKey })
    const issue = yield* issueRead
    if (!answersAs(issue.repository.full_name, repoRef)) {
      return yield* new OffBoard({ repo: request.repo })
    }
    // An issue of another repository than the one read means another repository was renamed into
    // the name between the two reads: the board the member saw is stale, whatever that issue is.
    if (issue.repository.id !== repo.id) return yield* new BoardChanged()
    const opened = yield* laidOut
    const { layout, orgLabels } = opened
    const [after, before] = [yield* afterRead, yield* beforeRead]
    if (issue.pull_request != null) {
      return yield* new BoardRequestInvalid({ message: "Pull requests are not on the board" })
    }
    if (repo.archived) {
      return yield* new BoardWriteForbidden({
        message: `${repo.full_name} is archived, so its issues cannot be moved`,
      })
    }
    const target = layout.column(request.toColumn)
    if (target === undefined) {
      return yield* new BoardRequestInvalid({ message: `There is no column ${request.toColumn}` })
    }
    yield* boardTakes(opened, repoRef.name, target)
    // A card that left the column the client saw was moved by someone else; acting on the
    // stale view would undo their status change in Forgejo.
    if (layout.columnOf(issue) !== request.fromColumn) return yield* new BoardChanged()
    // A neighbour the user cannot read answers as one in another column, so the answer does not
    // tell which issues of a repository they cannot read exist.
    if (after === undefined || before === undefined) return yield* new BoardChanged()
    const inTarget = (shown: ShownIssue | null) =>
      shown === null || layout.columnOf(shown.issue) === target.key
    if (!inTarget(after) || !inTarget(before)) return yield* new BoardChanged()

    const named = planIssueOf(issue)
    const store = yield* PlanStore
    const end =
      place._tag === "End"
        ? yield* plannedEnd(
            token,
            org,
            opened,
            { _tag: "Column", column: target.key },
            place.end,
            named,
          )
        : null
    const plans = yield* store.plansOf(
      org,
      [named, after?.named, before?.named].filter((each) => each !== undefined),
    )
    const current = plans.get(planKey(named))
    const { lower, upper } = placeBounds(place, end, { after, before }, (shown) =>
      rankedIn(plans, shown),
    )
    if (lower === undefined || upper === undefined) return yield* new BoardChanged()
    const rank = yield* placementRank(org, named, {
      lower,
      upper,
      at: place._tag === "Rank" ? place.rank : null,
      current: current?.rank ?? null,
    })
    if (rank === undefined) return yield* new BoardChanged()

    // Forgejo finds the label a removal names by name before id, the repository's before the
    // organization's, so a removal may remove another label, or nothing. A move whose read
    // predicts such a removal is refused before anything is written (`misdirectedRemoval`); one
    // found only after the addition, as a label someone gave the issue meanwhile leaves, fails
    // there (`columnWrites`).
    const status = layout.statusOf(issue)
    const repoLabels = yield* Effect.cached(forgejo.repoLabels(token, repoRef))
    if (moveRemovals(status, target).length > 0) {
      const read = yield* repoLabels
      const misdirected = misdirectedRemoval(status, target, { repo: read, org: orgLabels })
      if (misdirected !== undefined) return yield* removalRefused(repo.full_name, misdirected)
    }

    // Each write reads the repository first (`stillNamed`): another repository may have taken the
    // name during the reads above, or between two writes. A move within its column writes only its
    // plan, and reads it before that.
    const movedAs = { repoId: request.repoId, key: movedKey }
    const moved =
      layout.columnOf(issue) === target.key
        ? yield* stillNamed(token, repoRef, movedAs).pipe(Effect.as(issue))
        : yield* applyWrites(
            issue,
            columnWrites(
              token,
              layout,
              { org: orgLabels, repo: repoLabels },
              repoRef,
              movedAs,
              issue,
              target,
            ),
          )
    // Forgejo can leave a label in place without an error; a card answered in a column the
    // issue is not in would show there until the next board read.
    if (layout.columnOf(moved) !== target.key) {
      // Only column labels count: someone may have changed other labels meanwhile.
      const labelsOf = (candidate: ForgejoRepoIssue) =>
        candidate.labels
          .filter(layout.isColumnLabel)
          .map((label) => label.id)
          .sort()
          .join(",")
      return yield* moved.state === issue.state && labelsOf(moved) === labelsOf(issue)
        ? new ForgejoForbidden()
        : new ForgejoMovePartlyApplied({
            reason: `the issue is still in ${layout.column(layout.columnOf(moved))?.title ?? "another column"}`,
          })
    }

    // A move never changes the sprint: it places the plan in the one it is in. A placement the
    // statement refuses means the plan changed since it was read, so the answer reads it again.
    const from = current ?? UNPLANNED
    const saved = yield* Effect.exit(
      store.place(org, named, { from: [from], to: from.sprint, rank }, login).pipe(
        Effect.map((plan) => ({ plan, stored: true })),
        Effect.catchTag("PlanChanged", () =>
          Effect.map(store.plansOf(org, [named]), (plans) => ({
            plan: plans.get(planKey(named)),
            stored: false,
          })),
        ),
      ),
    )
    if (Exit.isFailure(saved)) console.error(`Storing the plan of ${movedKey} failed`, saved.cause)
    const { plan, stored } = Exit.isSuccess(saved) ? saved.value : { plan: current, stored: false }
    return {
      card: {
        ...toBoardCard(layout, org, repo, moved),
        plan: plan ?? null,
      },
      orderSaved: stored,
      was: { column: layout.columnOf(issue), rank: current?.rank ?? null },
    } satisfies MoveCardResult
  })

/**
 * Creates an issue in a column of the board the request names, as the user who owns `token`, then
 * gives it a plan ranked directly before the first planned card the board shows in the column as
 * the server reads it now, so it shows first there, or after every plan when the column has none.
 * Only organization members may add cards, never to an archived repository, and only on a board
 * that reads the repository and shows the column, and only in the repository the member chose,
 * `repoId`, which the server reads again right before the creation (`chosenRepo`). Every check,
 * and the read of the column's top, comes before Forgejo creates the issue. An issue Forgejo
 * created in another repository than that one, under another name or one that took the name since
 * that read, gets no plan. Forgejo drops the status label when the user cannot
 * write the repository's issues, and the card then lands in Todo, after every plan. With `sprint`,
 * the plan is in that sprint, which must belong to a board that lists the repository; when the
 * sprint closed, went, or holds 200 issues by then, the plan is in the backlog at the same rank,
 * and `planSaved` is false. A plan someone else saved for the new issue meanwhile stays, and the
 * answer names it, with `orderSaved` and `planSaved` false. `sprintState` is the state of the sprint
 * the new plan joined, and `activeSprint` the board's active sprint, as the plan's write read them.
 */
export const createCard = (token: AccessToken, login: string, request: CreateCardRequest) =>
  Effect.gen(function* () {
    const org = yield* parseName("org", request.org)
    const repoRef = { owner: org, name: yield* parseName("repository", request.repo) }
    const forgejo = yield* ForgejoClient
    const opened = yield* yield* openBoardToWrite(
      token,
      org,
      request.board,
      `Only members of ${org} can add cards to its board`,
    )
    // A repository renamed or transferred since is no longer on the board under its name, whether
    // or not it is archived, as a move and a placement answer, and one that took the name since is
    // not the one the member chose.
    const repo = yield* chosenRepo(token, repoRef, request.repoId)
    if (repo.archived) {
      return yield* new BoardWriteForbidden({
        message: `${repo.full_name} is archived, so it takes no new issues`,
      })
    }
    if (request.column === DONE.key) {
      return yield* new BoardRequestInvalid({ message: "A new card cannot start in Done" })
    }
    // Todo and Done always exist, so an unknown column is a status label removed since the
    // user's board was loaded.
    const column = opened.layout.column(request.column)
    if (column === undefined) return yield* new BoardChanged()
    yield* boardTakes(opened, repoRef.name, column)
    const store = yield* PlanStore
    // A sprint that went is no refusal: the issue goes to the backlog, as for one that closed.
    const sprint =
      request.sprint == null ? undefined : yield* store.sprint(org, toSprintId(request.sprint))
    if (sprint !== undefined) yield* sprintTakes(token, org, opened, sprint, repoRef.name)
    const top = yield* plannedEnd(
      token,
      org,
      opened,
      { _tag: "Column", column: column.key },
      "top",
      null,
    )

    // The reads of the column's top take a while, and another repository may take the name
    // meanwhile.
    yield* chosenRepo(token, repoRef, request.repoId)
    const created = yield* forgejo.createIssue(token, repoRef, {
      title: request.title,
      labelIds: column._tag === "Status" ? [column.label.id] : [],
    })
    // Forgejo follows a rename or transfer since the read and creates the issue under the
    // repository's new name, which the board does not read, or creates it in a repository that
    // took the name since: the answer names the issue where Forgejo created it and stores no plan
    // for it, as for any write the board does not take.
    if (created.repository.id !== repo.id || !answersAs(created.repository.full_name, repoRef)) {
      return {
        card: { ...toAnsweredCard(opened.layout, repo, created), plan: null },
        orderSaved: false,
        planSaved: false,
        sprintState: null,
        activeSprint: null,
      } satisfies CreateCardResult
    }
    const card = toBoardCard(opened.layout, org, repo, created)
    const named = planIssueOf(created)
    const saved = yield* Effect.exit(
      Effect.gen(function* () {
        const rank = yield* placementRank(org, named, {
          lower: null,
          upper: card.column === column.key ? top : null,
          current: null,
        })
        if (rank === undefined) return yield* new PlanChanged()
        const create = (to: SprintId | null) =>
          store.create(org, opened.board.id, named, { to, rank }, login)
        return sprint === undefined || sprint.state === "closed"
          ? yield* create(null)
          : yield* create(sprint.id).pipe(
              Effect.catchTag(["SprintGone", "SprintClosed", "SprintFull"], () => create(null)),
            )
      }),
    )
    if (Exit.isFailure(saved)) console.error(`Storing the plan of ${card.key} failed`, saved.cause)
    // A plan someone else saved for the issue meanwhile stays, and the answer names it.
    const stored = Exit.isSuccess(saved) ? saved.value : undefined
    const plan = stored?.plan ?? null
    const planned = stored?.created === true
    const active = stored?.active
    return {
      card: { ...card, plan },
      orderSaved: planned,
      planSaved: planned && plan?.sprint === (request.sprint ?? null),
      sprintState: stored?.created === true ? stored.joined : null,
      activeSprint: active === undefined ? null : { id: active.id, name: active.name },
    } satisfies CreateCardResult
  })
