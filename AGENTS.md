# Agent guide

Tabulo is a Cloudflare Worker (Hono API plus a React SPA) that reads Forgejo as the signed-in
user. [docs/spec.md](docs/spec.md) is the contract.

## Commands

| Task | Command |
|---|---|
| Dev server (Worker and SPA on port 5173) | `npm run dev` |
| Lint and format check (Biome) | `npm run lint` |
| Apply formatting | `npm run format` |
| Type check (regenerates `worker-configuration.d.ts` first) | `npm run typecheck` |
| Tests (vitest in workerd, real D1 with migrations) | `npm test` |
| Plan SQL checks (sqlite3) | `npm run check:sql` |
| Production build | `npm run build` |
| Local D1 migrations | `npm run db:migrate:local` |
| Read-only check against a real Forgejo | `FORGEJO_URL=… FORGEJO_TOKEN=… npm run check:forgejo` |

Do not run `npm run deploy` or `wrangler deploy` unless the maintainer asks.

## Library versions

Tabulo uses Effect 4, TypeScript 7, Vite 8, vitest 4, and Tailwind CSS 4. Effect 4 changed
services (`Context.Service`), Schema, and errors (`Schema.TaggedError`) since Effect 3.
Read the installed declarations in `node_modules/effect/dist/*.d.ts` and
`node_modules/effect/AGENTS.md` before using an API.

## Boundaries

- Hono is the HTTP layer. Effect runs the Forgejo client, session storage, crypto, and errors.
  Domain errors become HTTP responses only in `errorResponse` in `src/worker/app.ts`.
- Effect Schema decodes Forgejo responses in `src/worker/forgejo/`. Declare only the
  fields Tabulo reads. Code past the decoder trusts the decoded types.
- Outbound HTTP goes through the `fetch` passed to `createApp`. Tests pass the fake Forgejo
  from `test/fake-forgejo.ts`. Never mock Tabulo's own modules.
- Time comes from Effect's `Clock`. Tests of time or waiting pass the fake clock
  from `test/fake-clock.ts` to `tabulo()`, never real sleeps or timeouts. The client's writes in
  `test/org-client.ts` run TanStack Query's timers only when a test calls `passTime`.
- `SessionStore` owns token encryption. Nothing else reads or writes token columns.
- `boardLayout(statusScope, orgLabels, plan)` in `src/worker/board.ts` alone decides the columns and
  an issue's column. A board passes its column order and hidden keys as the plan, and so do moves,
  new issues, and placements, which name their board; card edits and issue options pass `UNORDERED`,
  and epics the default board's order, hiding nothing. A board orders its cards by the plan:
  `readBoardCards` reads their plans and the active sprint in one batch (`boardPlans`), writing
  nothing, and `moveCard` and `createCard` place plans through `PlanStore`.
- `BoardStore` in `src/worker/board-store.ts` owns the `boards` table. Its writes compare and
  swap on the version the writer read, and its insert enforces the board limit. Board CRUD lives
  in `src/worker/boards.ts`, which checks membership and repository access and does every Forgejo
  read before the one D1 write. An answer never names a repository the user cannot read.
- `migrations/0005_plans.sql` holds the plan tables: `epics`, `sprints`, and `issue_plans`. A plan
  names an issue by its repository's Forgejo id (`ForgejoRepo.id`, `repository.id` on an issue) and
  its number, never by a name, so a rename keeps it; plans belong to an organization, so a transfer
  leaves them. `migrations/0006_list_changes.sql` adds `issue_plans.list_changes`, how many times
  the issue changed lists: each statement that changes `sprint_id` adds one (`plan-place.sql`,
  `sprint-delete-1.sql`, `sprint-close-1.sql`, `sprint-close-3.sql`) and no other does, a new plan
  in a sprint starts at one, and an issue without a plan is in the backlog at 0. No statement
  deletes a plan row, so no count restarts. It also adds `issue_plans.revision`: every statement
  that writes a plan adds one, `epic-rename.sql` to each plan of a renamed epic, a new plan starts
  at 1, and an issue without one is at 0; `checks.sql` fails a statement that does not
  (`revision_faults`). `sql/plans/schema.sql` is the schema after both migrations. Each
  invariant is a constraint or one conditional statement; `sql/plans/checks.sql` exercises
  them, and `test/plan-schema.test.ts` proves the constraints on D1. The fake Forgejo keeps a
  repository's id across `renameRepo` and `transferRepo`, and serves
  `GET /api/v1/repositories/{id}`.
- `PlanStore` in `src/worker/plan-store.ts` owns the plan tables; nothing else writes them. Its
  `PLAN_SQL` is the single copy of their SQL in code, keyed by the statement's file in
  `sql/plans/statements/`. A plan, its epic's title, and its sprint's board, state, name, and version come
  from one statement, so a sprint that closes after a read's batch never shows a plan it read in
  the backlog.
  `test/plan-sql.test.ts` fails when a constant differs from its file outside comments, and
  `test/plan-queries.test.ts` fails when D1 runs one by reading all of a stored table or index, or
  every plan of an organization, except the foreign key check of `issue_plans` when a statement adds
  or deletes a sprint or an epic (`WRITES_A_PARENT`). Change a statement's file and its constant
  together, and run `npm run check:sql`.
- Plan reads and writes live in `src/worker/plan.ts`. Every Forgejo read comes before the one D1
  write.
  - `readPlanIssue` alone reads the issue a plan write names: as the user, by its
    repository's current name, never a pull request or an archived repository's issue, and only of
    the repository id the request names (409 `issue_replaced`, `IssueReplaced`).
  - A placement first opens the board it names (`planTarget`: the board and membership before any
    other read, then that the board reads the repository) and refuses a closed issue
    (`issue_closed`).
  - A neighbour counts by whether its list holds it; a sprint's list also holds its issues closed
    within the plan's window (`readNeighbour`), as `loadPlan` lists them.
  - A sprint takes only issues of its own board's repositories, whichever board the placement names
    (`sprintTakes`).
  - `setPoints` and `setEpic` name no board: they check membership (`requireMember`) before
    `readPlanIssue`, and write one field.
  - A placement's refusals: 409 `plan_changed` only when the issue is in none of the lists `from`
    names, `neighbour_moved` when a neighbour is not in the target list or the two are out of
    order, `rank_tie` when no rank fits between them, `sprint_closed` and `sprint_not_found`
    (`SprintGone`) for its sprint, and 400 `sprint_full`. `PlanStore.place` tells them apart by
    `plan-place-refusal.sql`, in the write's batch.
  - `PlanNotFound` answers 404 `sprint_not_found` or `epic_not_found`.
  - `placementRank` in `src/worker/plan-store.ts` alone ranks a drop, for plan placements and board
    moves alike; `readShownIssue` in `src/worker/board.ts` alone reads a drop's neighbour, and
    refuses another repository's issue than the id the request names for it (`afterRepoId`,
    `beforeRepoId`) or a repository another organization holds now, and takes one the
    organization renamed since, whose old name Forgejo redirects. A request names an id for every
    neighbour key (`NamedBetween` in `src/shared/api.ts`, 400 otherwise), which `parseNeighbours`
    reads for moves and placements alike, and refuses two of the issue and its neighbours that are
    one by repository id and number, under whatever names.
- `src/worker/sprints.ts` holds the sprint writes: add, update, start, close, and delete;
  `src/worker/epics.ts` the epic records' writes. Each checks its fields, then the organization and
  membership (`requireVisibleMember`), and makes one `PlanStore` write, whose statement decides the
  version, the state, the one active sprint of a board, and the limits. A deletion first reads the
  sprint's repositories as the user (`issueReadableRepos`: by id, in the organization, then one of
  its sprint issues by name, which must be of that id; at most `MAX_NAMED_REPOS`, most issues
  first), and answers each issue it returned to the backlog of a readable repository, with its plan
  (`SprintDeleted`, `sprint-delete-1.sql`'s `RETURNING`). A close lists the board's open issues as
  the user (`readBoardRepos`); a held issue of a loaded repository missing there is finished only
  when its own read answers it closed (`confirmIssue`), and rolls over unnamed when that read cannot
  confirm it. Listings and issue reads share one `PAGE_BUDGET` pool; a failure or overrun is
  `CloseReadFailed`. The answer names only loaded repositories' issues (`CloseSprintResult.moved`);
  `sprint-close-refusal.sql` tells its refusals apart. `BoardStore`'s delete refuses a board with a
  planned or active sprint (`BoardHasSprints`, 409 `board_has_sprints`); `deleteBoard` then deletes
  its closed sprints. History (`listSprints`) reads the board's sprints in one batch, then the
  board, and answers 404 `board_not_found` once it is gone, so an answer is the board at one
  moment: a board found after its sprints were read was there while they were, and lists every
  closed sprint it had then, up to `MAX_SPRINT_HISTORY`.
- `loadEpics` in `src/worker/epics.ts` reads epics and plans in one batch (`shownEpics`), then lists
  the `MAX_LISTED_REPOS` repositories holding most issues, reads each other repository by id
  (`MAX_REPO_LOOKUPS`), then each other issue of a readable one alone (`MAX_LOOKUPS`), all from the
  pool. An unreadable issue, a denied listing's included, is `Unavailable`, naming nothing; an
  unread one counts in `incomplete.children`.
- `openBoard` in `src/worker/board.ts` makes the reads every view of a board starts with, and
  `readBoardRepos` in `src/worker/board-read.ts` a board's per-repository reads, so every reader of
  a board treats renamed, unreadable, and failed repositories alike. A listing cut short by the page
  budget, its tie rereads included, fails its repository, since the client takes a read to list
  every issue it would show (`goneIssues`). A listing whose pages changed while it was read
  (`IssueListingRead.changed`) is read again with the other listing once, after the board's other
  repositories, and fails its repository when they change again.
- The writes that change the one order live in `src/worker/board-write.ts`. A move, new issue, or
  placement names the board it was made on, and sends an end of a list as an end. `openBoardToWrite`
  opens that board (404 `board_not_found`, 403 for a non-member) and answers it laid out, which a
  move or placement yields once it decided by the issue's identity (`findBoard`). `boardTakes`
  refuses a repository it does not read (409 `off_board`), which each write also answers for a
  repository renamed since, by its own read or the issue's (`answersAs`), or a column it hides (409
  `column_hidden`). A new issue Forgejo creates under the new name gets no plan. `plannedEnd` alone
  finds an end: the first or last planned issue of a column, the backlog, or a sprint the board
  shows as the user reads it now, in Done within the Done window and in a sprint within the plan's
  window; a failed or cut-short listing answers 503 `board_read_failed`. `moveCard` makes every
  check, the identity of the issue's repository and the neighbours' plans included, before its first
  Forgejo write, decides by that identity before any other read's failure, reads the repository
  again right before each Forgejo write and checks each answer of the issue, since Forgejo writes
  by name (`columnWrites`; a card edit before its write, `editCard`), reuses each
  neighbour's issue read for its column and repository id, stores the
  plan only after the Forgejo writes succeed, and answers where the card was (`was`), which Undo
  sends back. `createCard` finds its column's top, and checks that the sprint it names takes the
  repository (`sprintTakes`), before Forgejo creates the issue; it reads the repository first and
  again right before the creation, which must be the request's `repoId` under its name
  (`chosenRepo`: 409 `off_board`, or `repo_replaced` once another took the name), and an answer of
  another repository than that one gets no plan. A sprint gone, closed, or full gives
  a backlog plan (`planSaved`), and a plan saved meanwhile stays (`PlanStore.create`). The card
  edits (`setAssignee`, `setLabel`, `setMilestone`, `addComment`) in `src/worker/board.ts` refuse
  an issue of another repository than the request's `repoId` (`refuseReplaced`, 409
  `issue_replaced`, as a move does) and archived repositories, and let Forgejo decide the rest.
  An edit's card, and a new issue's that Forgejo created under another name, are named by the full
  name of Forgejo's answer to the write (`toAnsweredCard`), a rename's or transfer's since.
- `src/shared/card-order.ts` owns the order rules server and client share.
  `compareCardOrder` sorts a board column and a plan's lists. `rankBetween` and `rankSuffix` build
  a rank. `optimisticRank` ranks a drop on the client as `placementRank` ranks it on the server.
- `planWindowStart` in `src/shared/closed-window.ts` alone decides how far back a plan lists its
  sprints' closed issues, by a clock of the Done window's start and the 90-day limit
  (`WindowClock`) and the active sprint: the earlier of the Done window's start and the sprint's
  first day, at most 90 days back. The server applies it by its clock (`windowClock` in
  `src/worker/board.ts`: `loadPlan`; `sprintWindowStart`: `readNeighbour`, a sprint's end in
  `plannedEnd`), the client by a board's facts (`BoardFacts`: `planBy`, `planSinceIf`), so a plan
  read alone tells it. The board's, `boardListingStart` (`boardWindowStart`,
  `readBoardCards`; `boardWindowAt` on the client), reads the Done window whole, and the sprint's
  first day at most 90 days back. Each window only shrinks as time passes until the board's active
  sprint changes. A plan read names its window and clock (`closedSince`, `doneSince`,
  `sprintLimit`), and
  a board read the Done window, its active sprint, and since when Done shows that sprint's issues
  (`sprintSince`, from `sprintListedSince`); `listedSince` and `inBoardWindow` in
  `src/shared/closed-window.ts` decide by them whether a read lists a closed issue, on the server
  and the client (`listsCard`, `showsCard`), and `coversSprint` (`sprintLimit`) whether it lists
  all its sprint's. A read's window says what it listed; a view's, from its board's facts, what the
  server's would list when a later write comes.
- `src/client/board/board-view.ts` owns the board's pure view logic: column order, filters, and
  where a dropped card lands. `columnLandings` alone decides a drop. Every part of a drag follows
  it, and a drop that leaves the card in place sends nothing. It reads the board once for all drops
  of a card in a column, which a drag keeps (`dragLandings`). A drop names an end of a column, which
  the server finds, when it has no planned neighbour to name (`plannedMove`): the bottom among the
  cards without a plan, and the top at the top of a column with no planned card below the drop or
  directly above its first planned card with nothing filtered above it. The card menu and new issues
  go to the top, and Undo of a card without a plan to the bottom. `creatableRepos` decides the
  repositories the composer offers, each with the id the organization's listing names it by,
  whatever the case, which
  a new issue sends (`CreateWrite.repoId`); `composerRepo` decides where a new
  issue goes, by name, whatever the case, and id together (`CreatableRepo`): the repository the member chose on the page
  or the composer showed when it opened, while the board takes it, and none once it leaves or the
  listing names it under another id or its id under another name, so the composer asks; a
  remembered one alike. A new issue sends the id the composer holds, never one looked up by name.
  `withCards` alone places cards on a board, for answers, projected
  writes, and an issue's newest read alike: in its column on a board that shows the column and reads
  its repository (`showsCard`), and off any other. `heldBoard` and `nextHold` keep the layout and
  active sprint still while the member uses the board (`VisibleOn`: each board by its own sprint),
  and hold nothing while a write is pending. `nextSeen` decides what screen readers hear. A new
  issue on its way has a key of its own (`isNewIssue`): `cardName` names it by its title, and the
  issue panel's previous and next skip it (`panelCards`). The board shows its active sprint's cards
  unless `sprint=all` (`matchesFilters`), which `shownSprint` names for a new issue to join;
  `withActiveSprint` and `withSprintEnded` show a sprint write's answer on a cached board read.
  `unloadedColumns` of the shown board, by the read its cards came from (`shownThrough`), decides
  empty columns and `sprintBar` (`board-sprint.ts`): Done by whether that read's closed listings
  reached back as far as the shown board's window.
- `src/client/board/board-settings.ts` owns the settings dialog's draft, its requests, the
  rebase after a 409, and what keeps it from sending, the reload after a 409 among them
  (`settingsBusy`), and the column drag's order (`dropColumn`, `placeColumnAsIn`,
  `withColumnOrder`) and save (`columnSave`), which starts from the newest settings the member sees.
- `src/client/board/writes.ts` owns a write from when the member makes it to what it sends: card
  moves, new issues, placements, estimates, and epic choices (`OrgWrite`), and sprint writes. A
  write keeps only the member's intent, its board, and the writes ahead of it (`ahead`, `rests`,
  which `writesAhead` in `board-sync.ts` reads from the projection's `placedBy` and `movesNone`); a
  placement names its lists (`from`, `InList`), and an estimate or epic choice (`FieldWrite`,
  `fromNew`) no board or neighbour. `sentMove`, `sentCreate`, `sentPlacement`, `sentEstimate`, and
  `sentEpic` build each request from the write and the numbers and repository ids new issues got
  (`Created`), never from a cache, board, or plan; a drop names each neighbour's repository id as
  the board or plan the member saw showed it (`seenBeside`, by `seenFrom` and `planPlacement`), or
  the new issue's answer had it (`savedNeighbours`), and the projection shows it nowhere beside
  another repository's issue under the key (`neighbourOf`), or once the newest claims give the
  key's name to another repository or the neighbour's repository no name in the organization
  (`OrgViews.owners`), or the session keeps a refusal of the name under the neighbour's repository
  id (`OrgReads.replaced`, `nameRefused`), whatever copy of the issue the write kept
  (`replacedBeside`). A write keeps each neighbour under the key it names (`SeenBeside`), found by
  its repository id and number among the newest listings, with its newest plan, whatever key they
  show under (`Ahead.byIssue`, `sightsAhead`), when it shows under the key no more, as a Retry
  after a rename, or another repository's issue shows there (`besideAs`). `refusal` alone decides a
  write not sent (`MoveSkipped`, `NeighbourNotSaved`), but for a Retry beside a new issue whose creation
  failed, which fails unsent as its request is built, since a request names every neighbour's
  repository id (`namedBetween`, `NeighbourUnknown`): a drop rests on its neighbours' writes
  (`rests`), and, for each neighbour's write that ranked it and each move or placement since that
  kept that rank (`PlacedBy.kept`) that went to an end of a list, on the writes before it that may
  have decided that end (`atEnd`,
  `atEndOf`, `decidedEnd`): each whose issue the projection may have had in that list just before
  or after it (`OrgViews.listedIn`, `ListedIn`, `listOn`, `endList`), each earlier write of the
  issue of one of those, and, for each of those to an end, the writes that may have decided its own
  list's end in turn; and every write when the projection could not show the write or its issue.
  Each keeps what the changes of boards on their way (`ListsChange`) must have done for it to
  decide that end (`AtEnd`'s `needs`, `Needs`): terms of each change saved or not
  (`ChangeOutcome`), what a change brings needing it saved and what it takes away needing it to
  change nothing, from where the reads have the issue whatever they do; both conditions for a
  write that decided the end of a write that decided this one's (`both`, `either`). Each end in the
  chain counts only the changes of boards made before its own write (`endOf`, `atTurn`). `refusal`
  judges them when the drop is sent (`holds`): a change that ended unsaved, refused below 500 or
  not sent, as one at a version the server passed, changed nothing (`OrgQueue.changedNothing`),
  one saved did what it sent (`OrgQueue.changedAsSent`), and one on its way or whose answer was
  lost may have done either. It rests on no write that
  decided the end of an issue it does not name, which may land on the other side of the drop. It
  rests on none of the issue's own, by its identity where both writes have one (`sameWritten`,
  `writtenIssue`: a move's by the repository id its request names, `MoveWrite.repoId`; a new issue
  on its way by its key), which each keeps (`AtEnd`'s `own`) so the notice names another issue's
  write before the issue's own and tells them apart (`NeighbourNotSaved.own`, `notSavedBeside`:
  another issue of the same name as "another issue previously named" it, or "another new issue" of
  that title), and a write that moves no issue (`movesNone`): one the projection will not send
  (`refusal`) or that the server refuses as its board is gone (`refusedAsGone`), an estimate or
  epic choice it found moves none, which `fromNew` cannot tell once an earlier write of the issue
  failed, and one that ended that clears its field or whose issue the server answered with a plan
  (`fieldMovesNone`, `writesAhead`). A move made on the board rests on the member's earlier moves
  of its card on their way but those the page then knew move no issue (`MoveWrite.ahead`, by
  `Ahead.movesNone`), which put the card nowhere the board showed it, so it starts where the board
  shows the card and goes whatever they do (`earlierMoves`, `sentFrom`, `MoveSkipped`). A move
  names where it goes from (`MoveOrigin`, `seenFrom`); Undo and Retry build only from their notice (`undoMove` of `was`,
  `IssueMove`, `IssuePlacement`, `retryMove`) and rest on no write on its way (`rests`, `atEnd`);
  a new issue goes again only from its composer (`sendingFrom`, `draftAfterCreate`). Sprint and
  epic record writes wait as settings saves do (`sprintWait`, `epicSaving`), a sprint's also while
  its record is behind (`OrgViews.behind`), and are never sent again (`sprintFailedNotice`).
- `placedFrom` in `src/client/board/placed-from.ts` decides the lists a placement names when its
  turn comes, by how the member's writes before it ended (`before`, `endedAs`, `Ended`,
  `namedLists`, `MAX_FROM_LISTS`); its doc comment gives the rules. `before` holds each write of
  the issue the server answers with its plan (`WriteOfIssue`), and the placement keeps where the
  ends of sprints the page knew of when the member made it send an issue on from a place
  (`PlaceWrite.pastEnds`, `Ahead.pastEnds`, `pastEndings` in `projection.ts`), since a saved
  answer replaces the read's lists unless the read is newer (`afterSave`), and a write that may
  have been saved left the issue in its lists or there. A placement, deletion, or close whose
  answer was lost may land after the read and after every answer, so the placement also names
  where each may move the issue from there (`withLost`): each the page knew may still apply when
  the member made it (`PlaceWrite.lost`, from `Ahead.lost`: `OrgQueue.unsettled` as
  `stillUnsettled` in `projection.ts` keeps it), also once a read since tells it applies no more,
  and each write of `before` whose answer was lost since (`answerLost` in `writes.ts`, not a saved
  deletion or close, which the request and the projection, `Projecting.answerLost`, pass alike);
  such a placement named the lists its request did (`UnsettledPlacement.sent`, found by `made`).
  A Retry takes none of them, nor any `before`: it names the failed request's lists unchanged.
  A saved deletion or close
  whose answer leaves no room for the issue changed nothing of it (`heldNever` in `writes.ts`).
  `orgQueue` keeps each ended deletion or close with its answer (`endings`).
- `placementOutcome` in `src/client/board/placement-outcome.ts` decides a failed placement's notice
  and Retry.
  - Retry sends the failed request again, from the lists it named, only after a refusal below 500
    (`failedRequestAs`), never after one the server would repeat (`FINAL_REFUSALS`) or beside a
    write not saved. `placeWrites` keeps those lists as the request goes (`OrgQueue.sentFrom`),
    which Retry and the notice (`retryWithheld`) read, never worked out again.
  - A Retry rests on no earlier write (`PlaceOrigin`) and sends nothing once the issue was placed
    again.
  - A placement keeps the member's last placement of its issue on its way (`earlier`); its notice
    also tells that one's failure unless `placedAgain` silences it, and no earlier one's.
  - One that may have been saved says it could not be confirmed, whatever its code, and the plan
    reads itself again.
- `src/client/plan/place-notices.ts` holds a failed placement's notice.
  - `placementNotices`, shared by `usePlanWrites` and `test/org-client.ts`, keeps each notice and
    its Retry by the issue's identity (`identityKey` in `src/shared/api.ts`, `placedIssue`), never
    its key: a new placement of the issue takes them back as `placeWrites` makes it (`onMutate`); a
    read of a plan closes one that could not be confirmed once it shows the issue where the member
    put it (`readPlansInto`, `placedAsRead`, its neighbours by repository id and number, as the
    server took it, with the keys and ids new issues got, `PlacementOutcome.saved`), and `placementFailedNotice` shows none when the read
    as it ended shows it so; a toast that leaves runs `onDismiss`, which lets it go.
  - `placementFailedNotice` words each code as the server means it: of `plan_changed`, neither who
    moved the issue nor when.
  - It names a sprint gone since as the page showed it then (`PlaceWrite.sprints`), and withholds
    Retry into or out of a sprint it then listed that no board's facts have open
    (`BoardFacts.sprints`) or a deletion or close on its way removes, but one the page knows
    the server refuses (`knownSprintRefusal`), and says which (`retryWithheld` of `sprintNow`,
    `SprintNow`).
- `src/client/board/projection.ts` owns `project`, the one view of an organization's writes on their
  way, which every board, the Plan page, and the palette's cards of the board on screen show
  (`useOrgViews`; `cardItems` in `src/client/palette/issues.ts`), so no reader of the board and plan
  caches lists an issue the views do not. The spec says what it shows (Newest
  reads, Newest settings, Writes on their way, Plan); nothing a write sends comes
  from it but where the page showed the issue (`seenFrom`, `from`).
  - Settings: `newestSettings`, `projectSave`, `unloadedColumns`, `withUnlistedOff`.
  - Issues: `withCards`, `withBoardCards`, and `newestCards` by `laterPlan`, matched by `sameIssue`
    and never by key, as a write's issue is (`PlaceWrite.shown`), and `goneIssues`, which compares
    two reads' Forgejo facts of an issue by its identity, its name among them, and still by key for
    another repository's issue under it (`Overlap`), also by a read the cache replaced since
    (`OrgReads.dead`). `resolveListings` resolves every cached listing, and each listing the session
    keeps of a read the cache replaced since or of an answer (`OrgReads.seen`, `Sighting.from`), once, by which repository has each name and which name each repository has
    (`OrgReads.owners`, `keepNameOwners`, `hasName`) and which names under a repository's id the
    session keeps a refusal of (`OrgReads.replaced`, `nameRefused`), and each
    consumer takes one of its maps (`newestListings`): each issue's newest listing across
    all reads (`byIssue`), which `goneIssues` and `overlappingReads` compare, so a displaced issue's
    reads on either side of its rename still overlap; each key's newest listing, whichever issue
    (`byKey`), which `keptNeighbours` compares a kept neighbour with; and each issue's newest listing
    under a name its repository has (`shown`, which `newestCards` answers), the only map the views
    show from (`renamedIn`, `identities`, the projection's plans by key). An issue whose newest
    listing is under a name another repository has, or under a name its repository had before a
    newer one, is under no key, and `project`
    drops every other key of it from each board and plan before `withCards` places it,
    counting it in a plan's sprint that no longer lists it by its own newest plan, also when it is
    under no key, and so every issue a plan's read lists that the plan shows nowhere, as once a
    newer read left it out (`renamedIn`, `newestPlans`, `withUnlistedOff`, `withLeftCounted`), and each
    issue a stored answer took off a plan (`CachedPlan.takenOff`) the same way. A plan read answers
    the repositories whose issues it listed, by name and id (`Plan.readRepos`, from `loadPlan`'s
    loaded reads, never a failed one's), so `countedUnnamed` drops the nonzero counts, as a save
    that adds a repository does, while the page names a planned issue of any other repository,
    which the read may have counted unnamed: one the view lists, as once that repository took a
    name the board reads, one an answer stored on the read, or one in its `takenOff`. The rule reads
    only the view and the read, so no later step clears it before a new read. The server
    answers every card with its `repoId`; only a new issue on its way, which the client shows before
    the answer, has none (`NewIssueCard`, `ShownCard`, `isAnswered` in `board-view.ts`).
  - Writes, in the order made, none whose request names its issue's repository, or a new issue's,
    by a name the repository no longer has by the newest word (`namedBy`, `holdsName`: the claims
    and the refusals; `namesItsRepo`: `hasName` on `OrgReads.owners`, also for a placement of a new
    issue the server has not answered), which shows nowhere and gives no rank, since the server
    follows no rename of the issue a write writes (409 `off_board`, `issue_replaced`,
    `repo_replaced`), and no move whose card is so
    far in another column than its request names (`sentFrom`: the column the member's last earlier
    move of the card on its way puts it in, else the one the move names), which the server refuses
    (409 `board_changed`), and none, a settings save or sprint write among them, on a board the
    page knows is gone, not sent yet or sent since (`refusedAsGone`: `BoardFacts.goneAt`,
    `OrgQueue.sent`), which the server refuses as 404 `board_not_found`: it shows, ranks, decides,
    and changes nothing, moves no issue (`movesNone`), and a write that rests on it is refused as
    on a write not saved (`BOARD_GONE`); `sendTo` does not send it and takes that answer as the
    server's (`boardGoneAnswer`), so no write sent after the page knew its board gone ends as one
    that may have been saved; one sent before the page knew may have been saved, and shows:
    `withCard`, `withBoardCard`,
    `placedPlan`, `withCardPlan`, `projectField`, `projectSprint` (`ending`; a close finishes only an issue closed under a name
    its board names, whatever the plan's read of it did, `movedTo`, and rolls every other over, one under no key among them, as the
    server does; a kept neighbour's one plan by the last drop's copy of it, never by another
    repository's issue a read lists under its key), a placement by `placedFrom` and `endsAs` (once per run, `known`), of the issue
    under the key it names alone, so none once a newer read lists it under its repository's new
    name, `keptNeighbours`, each write's own (`beside`, `OrgQueue.answers`,
    `answeredLater`, `endings`, `seenOn`, `accessLost`, `keptGone`, `lost`, a newer read as it has
    it, `Listings.sighted`; a copy a read left out since is older than a listing that read does not
    refute, `newerCopy`; a neighbour it kept no copy of is found by the repository id and number it
    names, `namedBeside`, and lost as a copy is, by the name the drop names it by too; each copy
    takes the issue's newest plan once the answers decided, since the server finds the issue there;
    a copy is no plan of its own, and only `moveCopies` moves it; the server takes a neighbour whose
    repository the organization renamed since, whose old name Forgejo redirects), `placedBy`
    (`placedAt`: by
    the key the write shows the issue under, its column, every move and placement since the last write that ranked it that kept the rank
    (`kept`),
    and its rank as `rankedBy` has it), `movesNone`: the writes it leaves out as not sent
    (`refusal`), and the estimates and epic choices of an issue with a plan as the writes before
    them leave it, or that clear their field (`fieldMovesNone`), and `listedIn`: the lists each
    write that shows may have had its issue in, just before and after it, when a later write comes,
    on each board whose settings may read its repository (`listedOn`, of the issue `writtenShown`
    finds under the write's key or by its identity), each with what the changes of boards on their
    way must do for the issue to be there (`ListedIn`), never as the projection shows them so far:
    a board reads a repository as its newest settings before the saves on their way do, and as each
    save names it once saved (`repoReads`); the issue is in each place a fold in the order made
    leaves it (`Place`, `Places`, `placesNow`, by `rankRef`), each in its list with the count of
    list changes the server has it at there (`InList`), which a move to another list raises by one
    (`listMoved`): from where the reads have it (`Projecting.start`), a new issue puts it in its
    list, a placement moves each place it takes the issue from to its list, as saved, since its own
    lists hold where it was should it be refused, a move puts the card of each place it takes the
    issue from in its column, and an estimate or epic choice moves it nowhere (`writtenPlaces`);
    each deletion or close of a place's sprint leaves it there should it change nothing, and sends
    it where it sends the issue as that place has it, open or closed, at that change's turn, its
    board reading a repository as the saves of its settings made before it leave them
    (`Projecting.closingReads`, `repoReads`), should the server take it by its board's checks
    (`afterChange`, `Projecting.taken`); and after each, every unsettled write may apply beside it,
    from each place it takes the issue from, the places it leaves included (`withUnsettled`). The
    server makes some checks as it reads the issue and the rest as it writes. One rule says which
    places a write takes the issue from, on its way or unsettled, by the checks it makes as it
    writes (`takesIssue`): a move a card in the column its request names (`sentFrom`), and a
    deletion or close an issue in its sprint, never one a known end of that sprint moved on, since a
    sprint ends once. One rule, `mayHaveRead`, says whether a request may have read its issue open,
    and closed: one not sent yet or on its way as the views have it, since nothing the page learns
    comes while a request is on its way; one whose answer was lost at any moment since it was sent
    (`readSince`), so as the reads had it as it went (`UnsettledPlacement.closedWhenSent`,
    `CloseAsSent`, `closedAsRead` in `board-sync.ts`), as every read sent and answer that came since
    had it (`OrgReads.states`), and as the views have it now, and open also unless the issue is
    still closed at the close the reads had as it went, since Forgejo dates each close anew; a saved
    close counts no read since, as it read its issues before its answer came. A placement places only
    an issue it may have read open, and an issue someone closed since stays closed in its list, which
    a sprint lists by its window; a close finishes one it may have read closed (`endingSends`). A
    card's status is `IssueStatus` in `src/shared/move-writes.ts`: the issue's state and every
    label of it once, in Forgejo's order, each with its id, name, color, exclusivity, whether it is
    the organization's, and whether the layout the worker read it by counts it as a column's
    (`BoardCard.labels`, `CardLabel`, `boardLayout`'s `statusOf`, filled by `toBoardCard`); its
    column is `statusColumn` of its column labels (`columnLabelsOf`), which `columnOf` takes too,
    and a card shows the rest as chips (`chipLabels`, also the worker's `cardLabels`). `moveSteps` there alone orders the
    Forgejo writes a move makes from its read, none within its column, and `leftoversAfterAdd` the
    removals after an addition by its answers: the worker writes by them (`columnWrites`).
    `moveRemovals` there alone decides, from a read and a target, the labels a move removes: into
    Todo each column label, into a status column each that Forgejo's addition (`withLabelAdded`)
    leaves beside it under another name, as one of another exclusive scope. `removedInstead` alone
    decides whether Forgejo removes another label for a removal's identifier
    (`removalIdentifier`: an organization label's name, a repository label's id; the worker's
    `labelIdentifier`), as Forgejo 15+ finds it: a name among the repository's labels, then the
    organization's, then a repository label's id. `misdirectedRemoval` takes the first removal of a
    move it says so of, which the worker refuses before any write (403, `removalRefused`, reading
    the repository's labels whenever a move removes one). Every removal the worker makes, each
    leftover after an addition included, goes through `columnWrites`' `remove`, which checks each
    by `removedInstead` against the organization's labels and the repository's (`MoveLabels`,
    read then if the move did not before) and removes none when one would hit another label,
    which after the addition fails as partly applied (`ForgejoMovePartlyApplied`). The
    projection refuses a move by the labels the page
    knows (`removalRefuses`, `misdirects` of `knownLabels`), each under the newest name a card or
    layout had it under (`LabelFacts.seen`), whatever a later layout leaves out, and those of each
    card panel's newest read of a repository's options, by whose each is (`IssueOptions`' `org`,
    `OrgReads.options`, `learnOptions` in `keepLastSeen`); a lost move's replay drops each read
    it refuses, and after an addition removes any set of the leftovers it would have at any status
    the page knows since the move went with the label added, since the answer and the read back the
    worker takes them from may each be of a moment the page never saw (`removableAfter`); of those
    sets, exponentially many, a move to Todo's removals among them, it takes for each column one
    may leave first the status without the fewest of them, of every read's and target's writes
    together (`Writes`, `reachable`, `lostMoveStatuses`), each
    label as it is now once per `LabelFacts`, from the labels that had its name (`once`,
    `columnNamedBy`, and `orgNamedSince` in `label-facts.ts`); the card label edit
    refuses a removal by
    `removedInstead` alike (`setLabel`). A lost move replays each other removal as any label it
    may stand for (`removedBy`), so it may rest a drop on a status the server never left. `src/client/board/move-replay.ts` applies a move's writes to a status as Forgejo makes them, adding and
    removing by id (`applied`), and every projected move takes its status from it, its column
    following (`withStatus` in `board-view.ts`): a move on its way, saved or not, all its writes
    (`movedStatus`, `movedCard`), and one whose answer was lost any run of them
    (`lostMoveStatuses`, `lostMoveLeaves`). `src/client/board/label-facts.ts` alone says what the
    page knows of a label, by its id, and of a name (`LabelFacts`, `labelFactsFrom` in
    `projection.ts`): each board's and plan's read's layout, every status label of the
    organization, hidden ones too, each with whether it is exclusive (`ColumnLabel`), kept for the
    session (`LayoutsSeen`, `learnLayout` in `keepLastSeen`, `OrgReads.layouts`), which keys
    exactly the names it lists and gives a fact of each organization label the page knows, a
    column's under its name for each it lists and none for each it leaves out; and every label of
    each status a read or answer had (`OrgReads.states`), a fact of each, with its name, whether it
    is exclusive, whether that name keyed a column then, a fact of the name whoever's the label is,
    and whose it is, which stays for its id (`org`, `repoOf`). As of a moment each fact comes from
    the newest source by then that states it: a label's name and exclusivity by its id
    (`LabelFacts.seen`), and whether a name keys a column by the name (`keyedAt`), so a card's
    `column: false` ends an older layout's column; when it keys one, so does its holder
    (`holdersAt`): the organization label whose newest fact names it so, the newest such, unless a
    fact of the name since said it keyed none, which a repository label's or another card's fact
    that it keys one never does; none once each such label is renamed since; with no such label,
    as when a fact said the name keyed none since and only a repository's label said it keys one
    again, it keys one whose holder the page knows not (`unreadLabel`,
    `UNREAD_LABEL`, negative; `sameLabel` in `src/shared/move-writes.ts` alone compares labels,
    one by id and such a label by its name too, for `withLabelAdded`, `leftoversAfterAdd`,
    `removedByName`, the replay, and each dedupe of labels). A label is a
    column's while its name keys one, whoever's it is, so one renamed into the status scope counts.
    A write not sent yet or on its way takes the newest facts: a card's labels and
    column from all its labels (`namedNow`, `columnNow`), before a move's writes
    and after (`movedCard`), in every check the worker makes of a column as it reads the issue,
    the column a move goes from (`sentFrom`), its neighbours' and the end it goes to
    (`inColumnNow`), `takesIssue`, `unshownCards`, and `listedOn`, also for a copy no read shows;
    and the organization's label a name stands for (`labelsNamed`, of every organization label the
    page knows, a layout's or a card's), as the worker takes a column's
    key when it lays the board out and Forgejo an organization label's removal by name when it
    comes (`labelIdentifier`): the one that holds it now (`columnTarget`, `createdStatus`,
    `movedStatus`, and `MoveAsSent.label` by `columnLabelAsRead` in `board-sync.ts`), one the page
    knows not when it cannot tell which, whose removal by name takes the label removed for a move
    on its way (`removedBy`), and none when the newest facts key none. A lost move also takes the
    one that held it as it went and each a read since had under it (`removedBy`, and
    `columnLabelsMaybe`, which takes each label the page cannot tell from it where it knows none
    or one it knows not), and its addition under each name its label
    had since it went and the one it had then (`namesSince`), since the worker may have laid out the
    board before the rename and then refuse the result, leaving the plan. The board the move was
    made on still decides whether it shows the column; places compare labels by id (`whereOf`). A
    new issue's status is the column's label alone (`createdStatus`). A move whose answer was lost read its card once, in the column it
    names: at the status the page knew as it went (`MoveAsSent`, `statusAsRead` in
    `board-sync.ts`, named by the facts then) or one a read sent or answer that came since had
    (`OrgReads.states`, `statusesSince`), each also named by the newest facts (`namedNow`), so a
    drop may rest on a status the server never left, or, where the page knows of none there, one with every column label the card
    has now after that column's; from the issue as the views have it, it may make any run of one
    read's writes in order, from any write to any later one, either branch after an addition, whose
    answers may have had the issue at any status it had since, each applied to the issue as it is
    then. One rule, `foundIn` in
    `projection.ts`, says
    which lists a placement of the member's, unsettled or on its way, finds the issue in at a
    place the views have it in, and `landsIn` where it puts it (`unsettledFrom`, `writtenPlaces`,
    `projectPlacement`): an issue's places are its newest read's or answer's own and each one a
    sprint end the boards' facts know moved it on to (`pastEndings`' `chain`). A request finds the
    issue at a place while it came before every end that moved it on from there, which it did only
    when it was sent (`OrgQueue.sent`, `UnsettledPlacement.sentAt`) before any source the page
    learnt that end from answered (`BoardFacts.endedAt`), so one not sent yet finds it only where
    the views have it now; and, when that place is one of the issue's places, at each earlier one on
    the same terms, never before the read's own. It takes the issue from a list its request names, at
    the count it names there (`Projecting.named` on its way, `UnsettledPlacement.sent` unsettled),
    into its list one list change on from that one. A placement's own lists (`movedOn` in
    `placed-from.ts`) take it from a list an end the page knew of moved it on from, whenever the
    earlier placement came, which may name a list the issue never had but never too few, since the
    server takes it only from a list it is in. One rule says where the end of a sprint sends an issue
    of it (`endingSends`, of an `Ending`), which every reader that moves an issue out of an ended
    sprint calls (`afterEndings`, `afterChange`, `unsettledFrom`, `projectPlacement`,
    `projectSprint`'s `movedTo`, `project`'s `planOf`, `withOpenSprints`): a deletion to the
    backlog; a close an open issue to its rollover, and a closed one also to the backlog where its
    board may read the issue's repository at the close's turn, as the server finishes, to the
    backlog, only a closed issue of a repository the board reads, once its own read answers it
    closed (`confirmIssue`), and rolls every other
    over; a sprint the server answered it has none of, whose kind the page cannot tell, and every
    sprint of a board the page knows is gone, to the backlog (`EndingTo`); and any other end whose
    kind or rollover the page cannot tell to the backlog or any open sprint of its board a chain of
    rollovers may leave it in (`chainLinks`). One rule
    says how many list changes an end took toward each list (`endedIn`, of `Ending.changes`): one
    for a deletion or a close the page knows, else one more than the links of each chain of
    rollovers the sprints of its board the page knows of allow that leaves the issue in that list,
    none when no chain does (`chainLinks`, which finds them exactly, without a search): a close
    rolls over only into a sprint made already, so no link the page knows ended before a sprint of
    an id as low as one made after the sprint ended (`early`) goes straight into one of an id that
    high (`late`; `BoardFacts.madeAfter`, from `CloseOrder.madeAfter`: a moment that found the link
    ended, or one after it, had not made that id yet, and ids grow table-wide); the chains with no
    late link, into a list not late, have every count from none to the most, as a shorter chain
    goes from the sprint straight into any later link of a longer one, and every other holds a link
    neither early nor late that each early link and each link the facts order before it or an early
    one comes before, and each late one and each ordered after it or a late one after, whose chains
    have every count from its own unit's to the most; a close rolls over only into a planned sprint
    of its board, so each
    link ended after the one before it, and is none the facts order before that one or an earlier
    link by any chain of them, closed once per board (`BoardFacts.endedBefore`, `endedBeforeOf`):
    one that ended while another was open (`KnownSprint.openPast`) or that a close rolled over from
    ended before that other did, one a source named active while it named another planned
    (`KnownSprint.plannedBeside`) was active before that other ended, so ended before a link
    started, since a board has one active sprint, only an active sprint closes, and an ended sprint
    never opens again, and the member's saved deletions and closes ended in the order the page
    stored their answers (`KnownSprint.savedAt`), as the member's writes reach the server one at a
    time; a link the page knows was deleted or closed into the backlog ends the chain, and one it
    knows closed into a rollover goes on only into that one (`BoardFacts.endOf`), though either may
    still have held the
    issue, since an answer names no issue of a repository its write did not read; a sprint whose
    saved deletion or close by the member answered no room for the issue is no link (`heldNever`,
    `BoardFacts.answers`), so the count is the issue's, by its identity (`Ending.changes`). A
    rollover the page never heard of is
    someone else's change, which the server refuses a placement after (409 `plan_changed`). A plan
    the page cannot tell the count of names its range (`CountedPlan.listChangesUpTo`) and each
    count in it no chain gives (`CountedPlan.listChangesSkipped`), and every
    reader of the count takes each in it (`planStays`): the places a write takes the issue from, a
    placement's `from`, and `placedFrom`. In each place the issue
    is in its column, and its sprint or the backlog, and of a closed issue no backlog, Done only as a
    window the board may then have shows it (`doneMayShow`, `boardWindowAt`), and a sprint only
    from the earliest its plan's window may then start on (`planSinceIf`), always without a read of
    the board or plan. A move on its way or unsettled closes an open card when the server takes it,
    no earlier than the latest start of a window any board's clock gives, whatever its `madeAt`
    (`closesAt`, `Projecting.closesFrom`), as `projectMove` shows it and `listedOn` lists it.
    The windows it may have are each board's `BoardWindows` (`boardWindows`):
    its facts' clock, which only shrinks, and every sprint that may then be active
    (`MayBeActive`), its facts' and each a start or change of the member's on its way or unsettled
    makes active or moves, one on its way only once saved and the sprint as before should it change
    nothing, one unsettled before or after any on its way, and a deletion or close, on its way or
    unsettled, leaves it active no more once saved; each only of the sprint at the version it names,
    which it raises, so of two at one version only the first the server takes applies
    (`SprintRecord`, `written`); and each record a write left only where the server's check of its
    board's other sprints passes when it comes (`boardChecks`), one rule for each, on its way or
    unsettled: the page does not know the server refuses the write (`knownSprintRefusal`), and a
    start finds every other sprint of its board not active, as the server starts none beside
    another: where one of each other sprint's records that is not active holds, as once a deletion
    or close of the active one is saved first, at the turn of the write that finds it (`atTurn`).
    What each write of a sprint, on its way or unsettled, needs to have been taken is that of the
    records it left that `boardChecks` keeps (`Projecting.taken`), which the windows,
    `afterChange`, and `unsettledFrom` all read.
    An unsettled write (`OrgQueue.unsettled`) may also have put issues where no read since shows
    them (`elsewhereBy`, `Elsewhere`), each only from a place it takes the issue from
    (`unsettledFrom`, `takesIssue`, `mayHaveRead`, `landsIn`, `lostMoveLeaves`): a move where
    `lostMoveLeaves` says, a placement in its list, and a deletion or close where it sends the issue as it may
    have read it, open or closed, its board reading
    any repository, since the page keeps none of its settings from when it came (`endingSends`),
    each a list change later when it moves the issue to another list (`listMoved`). An unsettled move or
    write of a sprint had one outcome,
    which every place and window it makes names (`Outcome`, `Maybe`): each record at the version it
    names has it not applied, and the record it leaves has it applied, and every other unsettled
    write at that version not; a place it sends the issue to has it applied, once (no term that
    already has it applied sends on), with what that took of the windows' writes
    (`Elsewhere.applies`: what it needs to have been taken, `Projecting.taken`, so not once a write
    of its sprint at its version on its way is saved, or itself alone where no record has its
    version). A list
    holds the issue only where a place and a window agree on each such outcome (`listedOn`, `both`),
    which it then drops (`settled`), since no read tells it and no turn of a later write judges it.
    A placement names none: the count it raises keeps it from every list it named, and a list the
    issue reaches at a later count it named is one the writes before it may have left the issue in
    (`placedFrom`); naming it would keep every order of the placements apart, exponentially many.
    Each counts while it may still apply (`mayStillApply`), since its request may come after any
    read: a move for the session, since the server applies it whenever the card is in the column it
    names, also one on a board the page knows is gone, which the page sent before it knew
    (`sendTo`), since the server opens the board once, before its writes; a placement for
    the session, since each place it may apply from has the count the server
    checks, but, into a sprint the page knows ended (`BoardFacts.endedAt`), only until a read since
    the end lists the issue: one sent since, whether or not the cache still holds it
    (`OrgReads.listed`), or one that itself shows the end (`BoardFacts.listedEnded`). That read has
    it where every request of the placement left it, since the server takes none into an ended
    sprint. A write of a sprint counts until its board's facts know its version passed
    (`versionPassed`) or it ended, or the page knows the server refuses it.
    `knownSprintRefusal` alone decides that the page knows the server refuses a write of a sprint
    of the member's, not sent yet, sent and on its way (`OrgQueue.sent`), or whose answer was lost,
    by each check of the server's that fails for good once it fails, whoever writes after: its
    board is gone (`refusedAsGone`), it names a version the server passed (`versionPassed`), or it
    is a close whose rollover was no planned sprint of its board when it came
    (`rolloverMayBePlanned`). A start beside another active sprint and a close into a full rollover
    may pass once someone ends that sprint or takes issues out, so no fact decides them, and
    `boardChecks` shows where a start may be taken. `sprintWrites` sends no write it refuses
    (`SprintVersionPassed`, `SprintRolloverLeft`, each a `NotSent`, or 404 `board_not_found`), and
    `project` takes one on its way that it refuses as ended so: it changed nothing (its
    `changedNothing`, for `refusal`; no list in `projectSprint`, no record in `boardChecks`), and a
    deletion or close moved no issue (its `endings`, for `endedAs`, so `placedFrom` and `endsAs`
    take no list from it); `sprintNow` takes no sprint as ended by it, and `mayStillApply` keeps no
    unsettled one.
    One already sent passed those checks on what the page knew then, and the server may have taken
    it before any source learned since. Its version passed only where the facts cannot follow from
    it (`BoardFacts.followsFrom`): what every source named of the sprint at each version, not only
    its newest record (`KnownSprint.said`, `SprintAt`), a version, state, and name alone among them
    (`Plan.otherSprints`). A rollover only leaves planned, as it starts or ends: a close not sent
    comes after every source the facts have, so it is refused once they have the rollover ended or
    active, and a sent one may have come while the rollover was planned, so only once the facts
    order the rollover's end before the closing sprint's (`BoardFacts.endedBefore`). A deletion or
    close sent that it does not refuse, whose sprint the facts show ended so, still sends its
    issues where its answer will, a close into a rollover the plan shows open, started since or
    not, or one whose end since the facts tell (`BoardFacts.endOf`), and on past each sprint end
    they tell, as a read's plan goes (`pastEndedPlan`, also `project`'s `planOf`), but none into
    a rollover whose end they cannot tell (`Projecting.selfEnded`, `projectSprint`).
    Every reader of a board's sprints takes them from its facts (`BoardFacts`, `boardFacts`),
    never from one read, and `everyBoardFacts` builds them for every board the session knows of:
    each it holds a read of, of its plan, or knows a sprint of by any source
    (`OrgReads.knownSprints`), as its History alone or another board's plan. They are the later
    clock of its board's read and its plan's read, which each name one (`Board.closedSince`,
    `Plan.doneSince`, with their `sprintLimit`; `laterClock`); each sprint at the newest version a
    read or the session has of it (`records`, `KnownSprint.sprint`), whichever source answered it,
    as History's of one the plan's read lists at an older version, and active at a version the page
    does not have once that record has it planned while the session knows it started; each whose
    record is so behind, open while the session knows it ended, or at a version the server refused
    a change, deletion, or close into the backlog of it at as changed, or an older one, until a
    record at a later version comes (`KnownSprint.passed`) (`behind`, `recordBehind`), which no
    write of it on its way changes
    (`projectSprint`), and whose version has passed, as every version older than a record's has
    (`versionPassed`); its active sprint,
    of those that have not ended: the one the read sent later shows, else the other's, else the one
    the session knew started latest, as History's; the board's open sprints, its plan read's as
    that active sprint leaves them (`openSprints`); each sprint that ended, with when the page
    first knew of it (`ended`, `KnownSprint`, `keepKnownSprints`), and of the sprints the two reads
    show active, each not taken, since the server has one; and of each sprint, those of its board
    the facts order before its end (`endedBefore`), the issues a read that itself
    shows it ended listed (`listedEnded`), and how it ended, as the facts decide (`endOf`,
    `KnownEnd`), which every reader of a sprint's end takes (`knownEndings`, `chainLinks`,
    `sprintEndNow`): as a source told (`endedBy`, below, `notInHistory` among them); or deleted, as
    a sprint that never started (`neverStartedOf`): of two
    sprints each ordered before the other, one the page does not know started never did once it
    knows the other did, since each order is a moment when the first had started or ended and the
    other had not ended, so ended planned, by its deletion, as only an active sprint closes. The
    board's sprint and windows
    (`boardBy`),
    the plan's sprints (`withOpenSprints`) and window (`planBy`), so the ends of every column and list
    and the sprints a placement may name (`takesPlacement`), `boardWindows`, `mayStillApply`, and
    whether a Retry's sprint is there (`sprintNow`) all take them (`showByFacts`), and after each
    sprint write on its way the active sprint it leaves the plan with (`showActiveOf`). An issue
    whose plan has it in an ended sprint, which no read lists since, is where its end sent it, as
    the facts tell how it ended (`knownEndings`, `endingSends`). A deletion's is in the backlog and
    a saved close's in its rollover, since its answer names every issue it finished, and a gone
    sprint's and every sprint's of a gone board in the backlog, since a close rolls over only into
    a planned sprint of its board, and the server deletes a planned or active sprint only by its
    own deletion, which returns its issues to the backlog, and a board only once it has no open
    sprint, its closed ones with it; each at its rank, one revision on, at each count of list
    changes the end may have taken (`endedIn`), and on again once that list's sprint ended so too,
    as a rollover deleted since: `afterEndings` in `resolveListings` puts each newest plan there
    once, before any reader takes it, so every board and plan, every end, neighbour, and count, and
    the writes ahead (`Ahead.read`) have it there. Any other end's is in the backlog or any open
    sprint of the board, since the page tells neither a deletion from a close nor a close's
    rollover, so its plan stays as read and the readers that move it take each list
    (`Projecting.ended`): `unsettledFrom` counts it in each, and a placement on its way that names
    none of those, as one from that sprint alone, shows nowhere (`projectPlacement`). The plan counts the issues of no sprint any end may have sent one to
    while an ended sprint that may have ended after its read was answered held any
    (`withOpenSprints`: one the read lists, or one the page first knew of only after it sent the
    read): one its plan read counted unlisted, or one a plan the session knows has in it
    (`newestPlans`: every read's as it lists it, `takenOff`, and answers, before any end), never as
    a view shows it. They decide which issues a list holds, of those any read lists;
    whether the reads listed every one is apart: `unloadedColumns` compares the board's read with
    the shown window, and the plan counts a sprint's issues unknown once it lists one its read
    counted unnamed (`countedUnnamed`), and counts those its window leaves out
    (`withUnlistedOff`).
  - A write whose request names its issue's repository by a name the newest word says it no
    longer has (`namedBy`, `holdsName`) is refused there, and so is a drop beside an issue the
    server reads under its key as another repository's (`replacedBeside`), and so is a write the
    projection shows nowhere because the server refuses it (`Shown`, which `projectMove`,
    `projectCreate`, `projectPlacement`, and `projectField` answer: a board's settings that do not
    name the repository, `namesRepo`, whatever its read did, or that hide a new issue's column, a
    new issue's column whose key no organization label has now, `columnTarget`, a card not in the
    column the move goes from by its labels now, `sentFrom`, a move `misdirectedRemoval` refuses
    by the labels now and every label of its repository and organization the page knows of,
    `removalRefuses`, which `takesIssue` keeps too, a placement that names none of the lists
    its issue may be in, a repository the newest read or answer this session of any of its issues
    shows archived, by the write's repository id, also for an issue no read shows
    (`Projecting.archived` by `archivedRepos`, of the listings and `OrgReads.archived`), or a
    sprint the page knows is full, `knownFull` of the counts so far, `Projecting.counted`; not one
    on a board or plan no read shows; a move or placement of an issue no read shows is checked as
    one of an issue that shows, by the issue as the page knows it, where a write so far put it,
    else as the newest of the drops' copies and the newest read or answer this session that had it
    has it (`OrgReads.seen`), unless a read since left it out where it would show it with its
    newest plan (`keptGone`, also by `OrgReads.dead`), with its newest plan and rank
    (`Projecting.hidden`), each drop's copy of it as the newer of that and the drop's own
    (`keptNeighbours`), and every write ranked among it, as among every plan the client knows
    (`Projecting.plans`), as an estimate or epic choice of it leaves its plan, its first among
    them, though it shows nowhere (`Projecting.unseen`); every end of a column or list counts each
    issue the server lists there that the view does not show, one no read shows or one other reads
    show of a repository whose read on the view failed (`unshownCards`, `unshownItems`); a plan
    whose read of the repository failed takes the issue as other reads show it), and every write
    that rests on any of them. A plan counts each issue its read counted without naming it (its
    repository not in `readRepos`, or closed before its window, the issue named nowhere), in the
    sprint its plan has it in now and out of the one the read counted it in: the one an answer
    stored since found it in (`CachedPlan.unnamed`), else its newest plan's before the writes on
    their way; and each issue it names nowhere that came since, a new issue on its way among them,
    in its sprint, each sprint at least as many distinct issues the view does not list as the page
    knows in it now, those its read lists and one known only by its newest plan among them
    (`withUnnamedMoved`, `plannedIssues`), also one whose count the page cannot tell, which holds
    at least them, and a close's rollover at least the issues it held (`ShownPlan.undercounted`).
    A new issue on its way into a sprint full at its turn shows there, and the writes after it
    count it and find it as a neighbour or end in the backlog, where the server saves it
    (`Projecting.backlogged`, `asSaved`, `counted`'s `saved`); one that no rank fits above its
    column's first planned issue shows without a plan, as the server creates it (`projectCreate`).
  - `Projecting.plans` keeps each issue's plan so far by `rankRef` (`PlannedAs`, with the key it
    last showed under), so a write plans the issue whatever key shows it, or none, and later writes
    rank around and keep that plan (`projectedRank`, `projectField`). It starts from every
    plan the client knows (`everyPlan`), each issue's of the highest revision (`laterPlan`, as
    `keepNewestPlans` keeps it) among the issues the views show, every write's kept neighbour
    whether or not the drop may still name it (eligibility is `lost`'s alone), and the newest plan
    a read or answer had (`newestPlans`), an issue under no key's too, so an issue that lost its
    name to another repository keeps its rank; `rankedBy` is its issues with a plan. Which plan an
    issue has now is `plans`'s alone, which `projectedRank` ranks among and `neighbourOf` gives each
    drop's neighbour, so the drop is checked in its list and in order, and ranked, as the server
    does when it comes; a drop's own copy (`Projecting.kept`) only says which issue it names under
    each key, and its Forgejo facts, which a move on its way changes (`placeCard`).
  - `Projecting.rankedBy` alone says whether an issue has a plan so far and which write gave it the
    rank it has, by its identity (`rankRef`; a new issue on its way by its key), whatever name a
    page shows it under or whether one does: a read or the server's answer this session
    (`OrgReads.known`), a write that shows and ranks it (`givesRank`), or the first that will be
    sent, names its repository by its name now (`namedBy`, `namesItsRepo`), is not one the server
    refuses (`Shown`), and gives it a plan, shown or not
    (`plannedBy`, by the issue `writtenIssue` names, as
    `sameWritten` does, never by a drop's kept neighbours, which `identities` holds only to tell whose a key's neighbour or plan is). A write that ranks nothing leaves the
    rank to that one, so a drop beside the issue rests on it.
  - A projected rank is compared only within its run; no request, Undo, cache, or held board
    carries one.
- `src/client/board/board-sync.ts` owns the organization's caches and its writes' mutation
  options. Every board and plan read stays cached for the session, shown or not
  (`keepBoardReads`, installed with `syncBoardsWithWrites` in `main.tsx`), since it may hold an
  issue's newest facts or a board's newest settings. A gone board's cached reads are dropped
  (`dropBoardReads`) on a 404 `board_not_found` to a write or a read again only (`boardGone`),
  since a gateway may answer another status with any code, and on the member's saved deletion of
  it; each also ends every sprint of it (`learnBoardGone`). Every write that changes what boards, plans, or epics show runs under
  `boardWriteKey(org)`. `syncBoardsWithWrites` stops the organization's reads in flight when one
  starts, and when the last ends stops those started meanwhile and reads every board and plan again.
  `planQueryKey`, `historyQueryKey`, and `epicsQueryKey` sit under `everyBoardQueryKey(org)`, so
  plans, histories, and epics are among those reads. No such read is sent, and no answer that the
  views show comes, while a write's request is on its way (**Writes on their way**): every write
  whose answer feeds the views is in the queue (`placeScope`), card edits (`cardEdits`) and comments
  (`commentWrite`) among them, and each request goes through `onItsWay` (`sendTo`,
  `readAgainUnlessNotSaved`, an epic record's, a card edit's, a comment's), which stops those reads
  in flight; each read, the cache's through the `afterRequests` persister of `keepBoardReads` (with
  `networkMode: "online"`, since a persister would otherwise send it offline) and the settings
  dialog's 409 reload past the cache (`readAfterRequests`, which sends it again once a request
  stopped it) alike, goes through `sendAfterRequests`, which sends it only while no request is on
  its way, with a signal the next request aborts and each read hands to its fetch, so the session
  never hears a stopped read (`heardRead`); `readBoardsAgain` reads past the cache within a
  write's turn in the queue, when no request can go; and the views take names as the session had
  them when the first request on its way was sent (`NamesAsSent`), since any other read's word of names, a
  panel's, the dashboard's, or the palette's, may come meanwhile. So the projection takes every
  write on its way to come after every read and answer. While
  `writingBoards` is true, a refresh of a loaded board or plan does nothing. `test/org-client.ts`'s
  reads wait alike (`requestsSettled`).
- The caches hold only what the server answered, each store run in `onSuccess` before the next write
  starts: `storeBoardCard`, `storePlan`, `storeComment`, `storeSprint`, `storeSprintEnded`,
  `storeEpic`, and `storeSavedBoard`, which keeps a save's answer apart from the board's read
  (`savedBoardQueryKey`), so the read keeps the settings it was listed under. `storeBoardCard`
  stores no card answered under another organization (`cardOfOrg`), as after a transfer, but keeps
  its plan, which the server read in the request's organization (`learnPlans`), and takes
  the answered issue off every read that lists it under another key (`withoutOtherNames`), the name
  its repository had before a rename or transfer, so no read shows it twice. A plan that then
  lists it nowhere keeps it among the issues answers took off it (`CachedPlan.takenOff`,
  `withTakenOff` in `plan-view.ts`), once, with its own newest plan (`newestOf`), never one older
  than it kept (`laterPlan`), and so another
  repository's issue the answer takes the key of, and lets go of one it lists again; the plan's
  `unlisted` stays the server's, and only `project` counts them (`withUnlistedOff`,
  `withLeftCounted`), so an issue that leaves, comes back, or changes sprints counts once, where its
  plan now has it, and one under no key moves with a sprint's deletion or close on its way. A plan
  whose read counted the answered issue without naming it keeps the sprint it counted it in
  (`CachedPlan.unnamed`, `withUnnamed` in `storePlan` and `storeBoardCard`); a plan read before a
  saved close keeps so each issue the close names in its rollover that the plan names nowhere, one
  of a repository its read failed to list with the closed sprint, one that came since with none
  (`storeSprintEnded`), and counts in the rollover the issues the close rolled over unnamed,
  keeping, of each close apart, how many, the issues it named and the new issues the member made
  since (`storeBoardCard`), whatever plan their answers have, when its answer came, and what the
  page knew of each issue when the close was sent, before the reads it made since: its newest plan,
  or none for one the session saw only without one (`CachedPlan.rolledUnnamed`,
  `RolledUnnamed.knew`, `knownWhenSent`), and the revision it gave each issue it named
  (`RolledUnnamed.moved`). An issue may be one of them, or of several closes' into
  one sprint, only on one path of list changes through the plans the session learned of it, in the
  order of their revisions, each a state the server had (`OrgReads.history`, `PlanSeen`): each
  close came after the plan the page knew when it was sent, every plan in its closed sprint, which
  takes no issue once closed, and the plan of each read the server read before it, and before the
  first plan a read sent, or an answer that came, after its answer came, and the plan of each read
  the server read after it, of which there must be one learned after its answer came or of a read
  the server read after it whichever way the other reads came (`CloseSides.proven`), and a plan
  learned between may be from either side. Each close and each read on its way with it (`OrgReads.batches`) is one moment of
  the server's, and `closeOrder` orders them by every chain of what the page knows: one's answer
  came before the other was sent; one found a sprint at a lower version, which every change of it
  raises, than the other (`SprintsSeen.versions`: a board read's active sprint, a plan read's own
  `sprints` and its `otherSprints`); one found a sprint at an earlier phase of its life, not made
  yet, planned, active, closed, or deleted, which only goes forward, a deleted sprint never closed,
  and a sprint is made after every sprint of a lower id, than the other (`Moment.phases`: a
  plan's sprint is open, a board read's own active sprint, a plan read's `otherSprints` and own
  `sprints`, and a History read's open and closed sprints say which is active, planned, or closed, the own `sprints` every open sprint of its board, so
  one they leave out was not made yet or had ended, `SprintsSeen.openOf`, at a moment before its
  items' plans, `SprintsSeen.earlier`, an item's sprint its `otherSprints` leave out of that board,
  `SprintsSeen.boards`, and fewer than 12 closed sprints every closed one of History's board, so
  one it leaves out was not closed, `SprintsSeen.closedOf`, of every read this session and every answer to the
  member's saved add, change, or start of a sprint, `sprintWritten`, `OrgReads.sprintsSeen`, a board has one
  active sprint, and a close is its sprint's last active moment, after the read the page took its
  version from), each order narrowing the phases a moment between, before, or after others may
  have had, until neither changes; a read had an issue the close named before or
  at the revision the close gave it, or an issue before the page knew it when the close was sent;
  or two reads, any read this session among them, had an issue at two revisions. A read the page
  cannot place puts
  each issue it shows on one side of the close for all of them together, so the closes' counts hold
  the most of them that any one way the reads came among the closes allows (`mostHeld`, of the
  issues that may be one of the closes' with every unplaced read on neither side and the reads that
  show them: it places the reads one at a time, and follows no way whose count with the rest on
  neither side, which bounds every way it leads to, is no more than the most found yet; past
  `MAX_WORLDS` ways weighed, a way not followed counts its bound). Each change adds one list change and one revision,
  and an issue came into a sprint made this session, or one of a higher id, made later, since ids
  grow table-wide, by one, so a close of it moved the issue at its second change at the soonest
  (`OrgReads.madeFrom`: the member's saved adds of any organization, `keepMadeFrom`, and each
  sprint a read of any organization this session had not made yet by every order the page knows of
  the reads, `madeAmong` of `closeOrder`'s phases), where an older sprint may hold one placed
  before list changes were counted, at none;
  and each
  rank, points, or epic a close kept that the next plan has otherwise one write more (`rolledBy`,
  `holdsCloses`, `rewrites`). Every issue the page knows may be one of them, wherever it is now,
  and the views count the
  sprint as many fewer as the closes' counts can hold of them, an issue once for each close of a
  set it may have been one of together, but one of the set when the view counts it there besides
  the closes once fewer than it is there (`lessOne`), only at least (`withUnnamedMoved`,
  `assigned`).
  The
  projection's own
  rule (`newestCards`) does not replace it: the answer is newer than every read, but the reads it
  goes on keep their dates. No store lowers a
  plan's revision (`laterPlan`), puts a plan or comment on another issue's card (`sameIssue`), or
  touches a board or plan that answered 404. Moves, new issues, placements, and estimates restart the reads in
  flight. A read is dated by when it was sent and when its answer came (`ReadTimes`, `sentRead` in
  `src/client/api.ts`, read back by `orgReads`), which order only Forgejo's facts, `goneIssues`, and
  lost sprint ends (`sprintEndNow`); `keepBoardReads` and `editCached` keep those dates. A read
  leaves an issue out only when it was sent after the listing read's answer came; two reads on their
  way together that disagree overlap (`overlappingReads`), about an issue or about which repository
  has a name or which name a repository has, whatever issues they list (`readRepos`,
  `nameOverlaps`), and `settleOverlappingReads`, installed
  in `main.tsx`, reads both views again, once, one after the other, and once a view whose answer
  says otherwise than the one before it, whose read was on its way with its own (`overlapped`, by
  `sharedAsSent`). No settings save edits a cache
  on its way; `project` shows it.
- `keepNewestPlans` in `board-sync.ts`, installed in `main.tsx` before the cache's other readers,
  keeps for the session each issue's plan of the highest revision the server answered, by identity
  (`identityOf`), the first of one revision; every cache update and store feeds it. It also keeps
  every plan it learned of each issue, one of each revision, and none for one it saw without a
  plan, each with when a read that said so was last sent or an answer came, when the first source
  that had it came, and when the last read that had it, by its own answer, was sent (`PlanSeen`,
  `withPlanSeen`): the issue had that revision at every moment between, so the views take where a
  plan read counted an issue it did not name from a revision it had before the read was sent and
  after its answer came (`withUnnamedMoved`), before an answer's kept sprint or its newest plan;
  and of each issue a deletion's or close's answer names, the plan it had in that
  sprint right before, one list change and one revision fewer (`storeSprintEnded`). It keeps each
  read's own answer, never a store's edit, that was on its way with a close of the member's
  (`closingUntil`, set by `sprintWrites`; since no read goes while its request does, only the reads
  `readBoardsAgain` makes once its answer was lost, which test/board-sync.test.ts sends past the
  gate, `pastTheGate`), as the one batch the server read its plans in: each
  issue's revision, the sprints open, as its plans named them or as a board's active one, the
  active sprint it found of each board, a board read's own and each of a plan read's `otherSprints`
  it found active, each of those it found planned, and the version of each sprint it read whole, a
  board read's active one and a plan read's own and `otherSprints` (`ReadBatch`, `keepBatch`). What every read's
  own answer found of sprints, with each issue's revision, it keeps for the session apart, as
  `sprintWrites` does each saved add's, change's, or start's answer (`sprintWritten`), a plan
  read's own `sprints` as the
  moment before its items' (`earlier`): of each set of facts the read whose answer came first and
  the one sent last,
  of the `MAX_SPRINT_FACTS` newest sets, and of each fact of a sprint's life alone the same two
  for the session (`lifeFacts`) (`SprintsSeen`, `keepSprintsSeen`). It also keeps, by identity,
  when the latest board or plan read that listed each issue was sent, as `orgReads` dates the read,
  also once the cache lets that read go, as `dropBoardReads` does (`listed`, `OrgReads.listed`),
  which `mayStillApply` takes. `orgReads` answers it (`known`, `history`, `batches`, `sprintsSeen`,
  `listed`), `newestCards` prefers it only when later, and `inEnded` tests it. `keepLastSeen`, installed beside it, keeps, by identity, each listing of an issue that may
  still be its newest: each board or plan read's, dated by when it was sent and its answer came,
  and each answer's to a move, new issue, or card edit, dated by when it came (`storeBoardCard`),
  that no other was both sent and answered after (`noNewerThan`), so a read that no longer lists
  the issue, as once its repository's listing failed, does not take away where the server has it,
  nor one on its way with a read sent later. A read sent after a listing's answer came that leaves
  the issue out where it would show it lets go of it, and the session keeps when that listing's
  read and the one that left it out were sent (`dead`, `learnSeen`), so a read that replaces that
  read does not bring it back: every listing of the issue sent no later than that listing and
  answered before that read was sent says no more of where it is (`refutedBy`, `deadIn`), and the
  issue shows as its newest listing that is not so (`newestListings`' `leftOut`), an answer's among
  them. It keeps, of each card a listing of the issue had, the listing sent last that had it, also
  once it let go of that listing (`places`), so every later read that leaves the issue out where
  it would show that card says so again, with the sprints the issue's plan must have it in for that
  read to show it (`leftOutIf`, `LeftOut.ifIn`), since a read lists a closed issue by its sprint:
  the views take it by the issue's newest plan, also one that came after that read (`leftOutWith`,
  `deadIn`), and the session lets go of a listing only for a read that would show it whatever its
  plan.
  A newer read dates the issue anew, also when the cache kept the card it had, and an edit keeps
  its date; `storeComment` counts a saved comment on each listing kept (`countSeenComment`). It also keeps whether each
  repository is archived as the newest read or answer of any issue of it had it (`archived`),
  which no omission of that issue takes away, and every card of it shows so (`withRepoState`),
  and each status, state and labels, a read or answer had each issue at, with when the
  last such read was sent or answer came (`states`), which `mayHaveRead` and `lostMoveLeaves` take. `orgReads` answers them (`seen`, `dead`, `archived`,
  `states`), and `project` finds there each issue no read shows (`Projecting.hidden`). `useOrgViews` projects again whenever any part of `OrgReads`
  or the queue changes (`nextOrgViews` in `org-views.ts`, whose `SAME_READS` names each part).
- `keepKnownSprints` in `board-sync.ts`, installed beside `keepNewestPlans`, keeps for the session,
  by board id, what every source says of each sprint (`KnownSprint`, `withSprintsSaid`): when the
  page first knew of it, when it first knew it started, its newest version answered whole, whether
  it ended and when it first knew so (`endedAt`), so every read sent since reached the server after
  it ended, the highest version the page knows the server passed (`passed`): each a refusal of a
  change of it named, and the one below each version a source answers of it, whole or alone
  (`SprintsSaid.versions`, as a plan read's `otherSprints`), the sprints of its board a source named planned while it named this one active (`plannedBeside`), those of its
  board that had ended when a source named this one open (`openPast`): each the page knew ended
  before the source was sent, and each the source itself shows ended, so this one had not closed by
  then, of every source that names it open, each of which says when it was sent
  (`SprintsSaid.shows`, which the type requires of a source that names a sprint open); and the
  issues a board or plan read listed that itself shows this one ended, sent before the
  page knew it did (`listedEnded`, by `SprintsSaid.listing`): a board read reads its cards' plans
  and its active sprint in one batch, and a plan read its plans after its sprints, so it had them
  where they were after the end, as a read sent since does; the answer to the member's saved
  deletion or close of it (`answer`); and how it ended, the first a source
  tells (`endedBy`, `SprintEndedBy`): deleted or closed into its rollover, as the answer to the
  member's saved deletion or close says (`storeSprintEnded`, never for one whose answer was lost,
  which reads decide), or deleted, once History lists fewer than `MAX_SPRINT_HISTORY` closed
  sprints, so every one (`closedWhole`), and leaves out one the page knew of before it was sent,
  since History is the board at one moment (`listSprints`): when it lists an open sprint of the
  board, since the server deletes no board with an open sprint and adds none to a gone one, so it
  read them while the board stood; else (`notInHistory`) while the page does not know the board is
  gone, and once it does, that omission ends the sprint as the board's deletion does, since a
  History an older server answered may have read the sprints after the board went, until the board
  outlived History's answer as below (`goneEnded`); or
  deleted, once the server answered it has no such sprint (`KnownSprint.gone`) and the board
  outlived that answer (`goneEnded`): the default board, which the server never deletes, or one a
  source sent after the answer came shows (`SprintsSaid.shows`), each read of the board, each
  source that names a sprint of it open, since the server deletes no board with an open sprint,
  and each write the server saved on it (`sendTo`, `learnBoardShown`); until then the page tells a
  deletion from a close and the board's deletion by nothing, since both answer alike. It keeps whether each board is gone (`KnownBoard.gone`): a
  read of it, its plan, or its History, or a write on it, answered 404 `board_not_found`, or the
  server saved the member's deletion of it (`learnBoardGone`), which ends every sprint of it the
  page knows of or learns of since. Each read feeds
  it once, as its answer lands, by the times `sentRead` gave it (`ReadTimes`), and a store's edit of
  a read, which keeps them (`editCached`), never does: it shows one write's answer on an older read,
  which is then no snapshot of the board, and the answer feeds what it says itself. Each field that
  names a sprint feeds it (`sprintsSaidIn`): a board read's active sprint, or none; a plan read's
  and a History read's open sprints and active one, and History's closed ones; a plan read's other
  boards' sprints (`otherSprints`), each on its own board, which are not that board's every one,
  with the version each had; a sprint write's answer (`sprintWrites`); a new issue's sprint and the board's active sprint as its
  write read them, or none once it saved the issue's plan in that batch (`createWrites`,
  `CreateCardResult.orderSaved`); as ended, each placement the server refused as `sprint_closed`
  into a sprint of the plan it was made on, and each deletion or close it saved, with a close's
  record of the sprint and the issues a deletion named (`storeSprintEnded`); as gone, each placement it refused so as `sprint_not_found`
  (`placeWrites`) and each sprint write it refused as 404 `sprint_not_found` (`sprintWrites`),
  which a placement answers also once a board deleted while it read Forgejo deleted the sprint, so
  it shows no board; and as passed at the version the write named (`passed`), each change,
  deletion, or close into the backlog it refused as 409 `plan_changed` (`sprintWrites`), which the
  server answers only once it has the sprint at another version, or not open or active, which moved
  it on from the record the write was made from (a close with no rollover has no other reason,
  `closeSprint`, `sprint-close-refusal.sql`); it refuses a start or a close with a rollover so at
  the version it has too, for another active sprint or the rollover, which tells nothing. Only `sprint-close-2.sql` closes a sprint, and only an
  active one, so a source that says one closed says it started (`SprintsSaid.closed`): History's
  closed ones, a `sprint_closed` refusal, and a saved close; a deletion, `sprint_not_found`, or a
  sprint a read leaves out says nothing of a start (`learnEnded`). An issue's plan names a sprint
  but not its board, so tells it nothing. One rule ends a sprint: a source the server answered after
  one that showed it open says otherwise of it. A sprint only moves forward, planned, active, ended,
  and its board has at most one active, so two facts order sources, whenever each was sent or
  landed. One sent after the page learned a fact of the sprint was answered after the server stored
  it: a plan or History read, which lists every open sprint of the board, that leaves out one the
  page knew of before it was sent ends it, and so does one that names the board's active sprint,
  another or none, once the page knew before it was sent that the sprint started (`namedActive`): a
  board, plan, or History read, which also says when it has none, as a new issue's that saved its
  plan does, and an entry of a plan read's other sprints, a sprint write's answer, or another new
  issue's that names one active, which say nothing by naming none. One sent before tells nothing of
  it, however late it lands. And one that names a sprint planned was answered before it started, so
  each sprint it named active beside it, of one statement or batch of the board (`Plan.sprints`,
  History's, an entry of a plan read's other sprints, a new issue's), ended once the page knows by
  any source that the planned one started (`plannedBeside`); its record of the planned one is then
  behind (`recordBehind`), and once a record falls behind, the board's plan and History read again
  for the sprint as the server has it (`learnSprints`). `test/sprint-sources.test.ts` walks the
  answer schemas in `src/shared/api.ts` and fails on a field that names a sprint unless it says what
  the field tells of the sprints it names (`SAYS`: open, outlives, started, planned, active, none,
  every, ended, record, version), every field that says open also outlives, every field that
  answers a sprint's version a record or the version, or why it tells nothing, and
  each refusal that names one alike (`REFUSED`, passed too), and runs a scenario for each fact each
  field tells, a record's in the facts every reader takes. `orgReads` answers it (`knownSprints`).
- `keepNameOwners` in `board-sync.ts`, installed beside `keepNewestPlans`, keeps for the session
  which repository has each name of an organization and which name each repository has: the
  newest claim of each name and of each repository (`withNameClaims`, `NameClaim`, `RepoClaim`,
  and `NameOwners` in `projection.ts`). A listing shows under its name only while both agree
  (`hasName`), so a repository's newer name takes the older one from it, also once no read the
  cache holds lists it under the newer. It hears each answer that names repositories by the name
  Forgejo gave them and their Forgejo id as the answer comes, whatever the page does with it then,
  one no cache holds included, as the settings dialog's board read after a conflict (`hearNames`).
  `heardRead` and `heardWrite` in `src/client/api.ts` are the one way the page takes such an answer
  in, and every function there that reads or writes one takes the query client whose session hears
  it; `NAMING_ANSWERS` in `src/client/answer-names.ts` names each such schema and what its answer
  names. `decodes` refuses any other schema that names a repository by its id
  (`namesRepositories`), hearing one without an entry throws, and `test/answer-names.test.ts`
  fails when an exported schema that does is neither in `NAMING_ANSWERS`, a part of one, a
  request's, nor one of `REQUEST_NAMES`: the issue detail's and a new comment's answers, which echo
  the name the request read the issue by, which Forgejo answers by redirect after a rename too, so
  they claim nothing. A read's names are dated by when it was sent (`sentRead`), a write's by when
  its answer came (`sentWrite`, `answeredAt`), never when a store took it in, so a read sent after
  the answer came, as `readBoardsAgain` makes before a sprint deletion's answer is stored, is
  newer. A request that names a repository by its name and id (`askedIn`: a body's or query's
  `org`, `repo`, and `repoId`, and an issue's `number`) goes through them too, with that repository
  (`asked`), and `requestJson` and `postJson` refuse to send one; `test/answer-names.test.ts` fails
  when a request schema names a repository by its id other than so. Each tells the session as its
  answer comes, whatever the cache does with it, a request the cache stopped included
  (`HeardAsked`): the server's 409 `issue_replaced` or `repo_replaced`, never a gateway's, dated
  when it came, or an answer under that name and id, dated when its request was sent.
  `learnAsked` in `panel-issue.ts` keeps them (`refusalsOf`): a refusal the name and id, and the
  issue the request named, and for the session when the last refusal under the name and id came
  (`refusedAt`). `learnHeld` alone lets one go, by one rule: the answer to a read or write sent
  after the refusal came that says the repository has the name, an answer under that name and id
  or an answer's claim of it (`learnHeard`, by `saidAtOnce` and `HeardNames.sentAt`), clears the
  name and every issue under it, however late the answer to a request sent before lands, and an
  answer the cache is given, as a stored comment's, says nothing; each change tells
  `subscribeRefusals`' listeners. Every reader of such a refusal goes by what `learnAsked` keeps,
  never by a request's failure, which shows only while it keeps it (`shownFailure`, by the request
  `refusedAsk` says the failure refused), nor by a claim: an issue panel (`panelRefusal`), a panel
  read's notice, the views (`nameRefused`), and every Forgejo link (`nameReplaced`). The test
  client's reads and writes hear their answers so too.
  A page's edit of a read, as Mark read's, and an answer a test stores itself say nothing. Each name
  is a claim of the organization its `owner/name` names (`learnHeard`, by `orgKey`): a write's
  answer that names an issue under another organization than its request's, as after a transfer,
  claims its repository has that name there, which takes it from any repository an older read of
  that organization listed under it, and no name of the request's (`RepoName` of `repo` null),
  which takes every name of that one from it until a newer read or answer names it there again,
  and gives none to another repository; a board or plan read never names a repository so, since
  the server takes a transferred repository's old name as unreadable (`readBoardRepos`). The
  organization's listing keeps the date of its newest read also when its answer equals the one
  before (`sharedAsRead`, which `keepNameOwners` installs for `org-repos`). One answer claims only
  what it says unambiguously (`saidAtOnce`): a name it names under two repositories or more, or of
  a repository it names under another name too, or none, claims nothing, so the views keep going by
  the claims kept (`hasName`), and is contested as of the answer (`NameOwners.contested`): only the
  repositories it named under the name may have it for a Forgejo link (`ownerIds`), since each had
  it at some moment of the answer, until a newer claim of the name; a contest older than the
  name's claim, or than a contest kept, is none. `storeSprintEnded` finds each issue it answers by
  its identity, never by its key. A claim stands until a newer one: a read that replaces the one
  that claimed it, or no longer reads the name, or was sent before it and lands late, gives no
  name back, to a repository or a repository's older name. `orgReads` answers it (`owners`), and
  `project` passes it on (`OrgViews.owners`); `sessionNameOwners` answers every organization's, a
  new map whenever one changes, which every Forgejo link follows (`claimedOwnerIds`,
  `forgejoUrl`); `subscribeNameClaims` tells of each change of the claims or, through
  `subscribeRefusals`, the refusals, which
  `useNameClaims` and `useOrgViews` in `use-org-views.ts` follow besides the caches, and so
  `useForgejoLinks`. The refusals serve every page's Forgejo links and views (`OrgReads.replaced`),
  by full name and id of any owner, and say only which repository does not have a name.
- `moveWrites`, `createWrites`, `placeWrites`, `pointsWrites`, `epicWrites`, `settingsWrites`,
  `sprintWrites`, `epicRecordWrites`, `boardDeletes`, and `cardEdits` in `board-sync.ts`, and
  `commentWrite` in `src/client/issue/comment-write.ts`, share one mutation scope per organization (`placeScope`, whatever the spelling of its name), so the writes reach the server
  one at a time, in order. `orgQueue` reads from the mutation cache the settings saves and sprint
  writes on their way, and each `OrgWrite`, settings save, and sprint write, kept with how it ended
  until no write of the organization is pending (`KEPT_WRITES`), however long a write waits: a
  deletion or close with its answer (`endings`), and each settings save and sprint write that ended
  unsaved (`changedNothing`) or saved (`changedAsSent`); `syncBoardsWithWrites` then lets them
  go. A write whose outcome no read may tell yet is kept for the session instead (`keepUnsettled`, `UnsettledWrite`): a move, a
  placement with the lists its request named, and a start, change, deletion, or close of a sprint,
  whose answer was lost, and a saved deletion or close whose answer leaves out an issue a cache has
  in its sprint (`leftOut`). None was sent after the page knew its board gone, since `sendTo`
  sends none, and neither was any that a drag's view may not show (`unconfirmedWrites`).
  Undo and its Retry start only once no write is pending (`undoWhenSaved`). After a move, plan, or
  sprint write that may have been saved (`failedRequestAs`, `readAgainUnlessNotSaved`), a move
  Forgejo applied in part among them, an epic rename or deletion (`changesChips`), or a saved
  deletion or close whose answer leaves out an issue a cache has in its sprint (`leftOut`),
  `readBoardsAgain` reads again before the next write, `READS_AT_ONCE` at a time, each cached board
  and plan a page shows, that a write on its way was made on, or that lists an issue the write may
  have changed, under its name or by its identity. A read that fails leaves its board or plan as it
  was. The others read themselves when a page shows them.
- `src/client/board/move-notices.ts` words a saved or failed move, and offers Retry only after a
  refusal below 500 (`failedRequestAs`); `card-notices.tsx` toasts it.
- `src/client/board/composer.ts` owns the new-issue composer's state that outlives the board page:
  the titles typed, by board and column (`composerTitles`, `newIssueDraftKey`), and the repository
  each was typed for or chosen in its composer, kept with its title in one draft, the only one a
  kept title goes to, and none, so the composer asks, when it has none, as a title kept alone
  before (`titleDraftKey`, `columnDraftKey`), whatever its text (`draftRepos`,
  `composerHolds`; the composer opens holding it, `openedRepo`),
  the notices of new
  issues that failed (`createFailedNotice`, `keepCreateFailure`), and Edit, which reopens a failed
  new issue's composer, on its board and column, with its title, which keeps its repository, so
  Edit names none (`ComposerRequest`, `composerOf`, `askComposer`, `takeComposerRequest`,
  `editOnBoard`), or says why
  it cannot (`afterCreateFailure`). The composer then asks for a repository when the board no longer
  takes that one, or another has its name, whatever another composer remembers. The remembered
  repository keeps its name and id (`rememberedComposerRepo`); a name kept without an id is none,
  and one the organization's listing renamed, on the board or not, asks, held or remembered
  (`composerRepo`'s `listed`). A title kept alone stays in storage until its draft is kept
  (`takenFrom`). The organization's listing comes whole, as Forgejo paged it; the composer and
  the palette offer only the repositories it names once (`onceListed` in
  `src/client/issue/repo-ids.ts`), and judge names and ids by all of it. A new issue whose answer was
  lost, offline or of 500 and above, whatever its code, may have been created: its notice says it
  could not be confirmed and quotes nothing (`createFailedNotice`). A new issue refused as
  `repo_replaced` or `off_board`, below 500 (`failedRequestAs`), as its notice tells only such a
  refusal, stops the listing's reads on their way and reads it again, and the
  board takes no new issue of that repository by its name and id until a listing read sent since
  answers (`refuseRepo`, `offeredRepos`), in every control that adds one and in the composer
  (`newIssueRepos`, BoardPage's `canCreate`). The refusal and each listing answer are dated on the
  clock that dates reads (`readClock`, `fetchOrgRepos` by `heardRead`), and an answer equal to the
  one before keeps the newer read's date (`sharedAsRead`, which `keepNameOwners` installs). An Edit waits while a read of the listing is on its way, or none
  answered, before it says the board takes no issues (`editOnBoard`'s `Waiting`, `listingRead`).
  `useComposer` in `src/client/board/use-composer.tsx` holds the rest for `BoardPage`: the open
  column, the chosen, opened, and remembered repository, and the create mutation.
- `src/client/board/page-parts.tsx` holds what the board and Plan page share around them: notices,
  empty and missing states, the options menu, `useNow`, and `useOnline`. `BoardSwitcher` takes the
  view its links open, so switching boards stays on the page.
- `src/client/board/use-held-board.ts` wires the hold into `BoardPage`. Writes build from the
  projection (`orgViews`), not a held board, but a move's `fromColumn` and `repoId` from the shown
  board, and a drag's `repoId` from the card it picked up at the press, a card menu's or panel's
  from the card it was chosen on, and its `fromColumn` too when the board shows another
  repository's issue under the key (`pickCard`, `seenFrom`), so
  the server refuses a move
  made on a stale layout or of an issue another repository's replaced under its key. Cards mount by
  `cardMountKey`, and every issue panel, the card panel's included, and its comment box by
  `panelMountKey` in `src/client/issue/panel-issue.ts`, the repository's id and number: a
  replacement closes a menu or picker opened on the first, and a rename keeps a notice the panel
  shows and the text its comment box holds.
- `src/client/board/BoardColumns.tsx` runs card and column drags in one `DndContext`, which must
  wrap every column, each kind's handling an entry of `Record<DragKind, DragBehaviour>`. While a
  card is held, the columns are not drop targets. Each column's sorting strategy opens the gap at
  `landingSlot`, not at the pointer. The dividers are sortable items that collisions and keyboard
  moves skip. A new issue on its way is a card that nothing opens or drags.
- `src/client/plan/plan-view.ts` owns the Plan page's pure logic.
  - Lists (`planLists`): the board's sprints, the backlog, New, and how many issues are in other
    boards' sprints. `sprintIssues` counts a sprint's issues, or null while the page cannot count
    those it leaves out, and `sprintFullNote` says a full one takes no issue until one leaves,
    which `knownFull` decides by the issues it lists, and those it leaves out when it counts them,
    else those it knows it leaves out (`SprintList.leastUnlisted`).
  - A drop's place and neighbours (`dropIndex`, `dropNeighbours`, `dropPlace`, `resolvePlace`): a
    drop with a neighbour on one side only names the end of its list, since the page hides no issue
    beyond it. A row menu's moves, keyed by where each goes: `rowMoves`, `moveEnd`, `sprintHints`.
  - A sprint's days, days left, and progress from an injected today (`dayRange`, `daysLeftLabel`,
    `sprintProgress`); the add dialog's defaults and checks (`nextSprintDraft`,
    `sprintDraftErrors`); whether Start asks first (`startsLater`).
  - What a sprint write that was not saved says, with no Retry (`sprintFailedNotice`), an add whose
    answer was lost (`unconfirmedAdd`), and another add of a sprint the plan lists
    (`listedForAnotherAdd`).
  - What a saved deletion or close says of the issues it moved (`sprintDeletedNotice`,
    `sprintClosedNotice`), and of a lost answer nothing.
  - A close's preview (`closePreview`, `rolloverMayOverflow`) and `velocity`; `planPageReads`
    reads History with the plan (`historyView`).
  - What `?item=` names (`findPlanPreview`, of the row's repository id, by its number under any
    name when no list has the address's); the estimate picker's rules (`COMMON_POINTS`,
    `parsePoints`, `pointsStep`).
  - What a screen reader hears of an estimate in that issue's preview (`estimateSaid`): of a saved
    one only while the issue shows its points, and of a lost answer until a read shows them saved
    (`newsAsRead`).
- `estimateNotices` in `src/client/plan/estimate-notices.ts`, shared by `usePlanWrites` and
  `test/org-client.ts`, keeps each estimate's news and failed notice by the issue's identity, since
  an estimate may end after its page is gone. A saved estimate of the issue closes its notice. A
  lost one is saved before its notice when the newest plan (`known`) has its points and is later
  than the one known when it was sent (`estimatedAsRead`), and after when a plan read shows them
  (`readPlansInto`). `epicNotices` (`epic-notices.ts`) keeps epic choices' notices alike
  (`epicChosenAsRead`).
- `PickedIssue` in `src/client/plan/plan-view.ts` is the issue the member picked up: a drag keeps
  it from the press (`pickIssue`), and a row's menu and a preview's pickers from their opening.
  `pickedAs` in `src/client/board/writes.ts` finds it by key and identity; a placement
  (`planPlacement`), estimate, or epic choice sends nothing when it misses, which the page says
  (`didNotMoveNotice`).
  The Sprint picker's end comes from the plan now (`pickerEnd`). `usePlanWrites` in
  `src/client/plan/use-plan-writes.tsx` makes them for the Plan page and the board's card panel.
- `src/client/plan/PlanProperties.tsx` is an issue preview's sprint, estimate, and epic
  (`EpicPicker`, whose list `epicChoices` decides and `openEpicsRead` refreshes); `EpicChip` an
  epic on cards and rows.
  `PlanSection.tsx` is a list's frame and drop target, `SprintSection.tsx` a sprint's header, menu,
  progress, and empty state, the New sprint button, and the sprints a plan with no issues to list
  still shows (`BoardSprints`), `SprintDialog.tsx` and `CloseSprintDialog.tsx` the sprint dialogs,
  and `SprintHistory.tsx` the History section.
- `useSprintWrites` in `src/client/plan/use-sprint-writes.tsx` holds the rest of the sprint writes
  for `PlanPage`: the mutation, its notices, the dialogs, focus once a write shows, the fields of
  an add that failed, which the board's next add dialog starts from, and the notices of writes whose
  answer was lost, each gone once a read shows it saved (`savedAsRead`, `settledAsRead`, `addedAs`,
  `known`, `addsAgain`). `lostSprintEnds` (`sprint-ends.ts`, shared with `test/org-client.ts`)
  keeps a lost deletion or close until History, read after a plan read without its sprint, decides
  it (`sprintEndAsRead`), or the page knows its board is gone (`boardKnownGone`), which ended it
  in a way no read tells any more (`boardDeleted`); where those cannot tell a deletion from a close
  (`undecided`, `boardDeleted`), the board's facts decide when they can (`sprintEndNow`,
  `knownSprintEnd`: `BoardFacts.endOf`, or closed once any source named it closed).

- `src/client/issue/IssuePanel.tsx` is the shared issue panel: the frame, the description and
  comments, the comment box, and the pull requests that reference an issue. The board's `CardPanel`
  adds the status menu, the pickers, `PlanProperties` as the plan now lists the issue, under any
  name by its identity (`cardPlan`: another board's sprint by `otherSprints`, else unavailable),
  previous and next, and links to Forgejo as the card does (`SortableCardProps.linked`), by
  `forgejoUrl` alone, whose claims take a name from a held board's card that a newer read read as
  another repository's; the
  dashboard's `DashboardPanel` read-only properties and Mark read; the Epics page's `EpicPanel`
  read-only properties, Epic, Describes, and Open on board; the Plan page's `PlanPanel` the issue's
  place in the plan, Add to backlog, `PlanProperties`, read-only properties, and Open on board. All
  four share the `issue-detail` and `issue-pulls` queries (`issueQueryKey`), which name the issue's
  repository id (`IssueRef` in `src/client/api.ts`) so the server refuses another repository's issue
  under the name; the cache holds only the issue's answers, never a refusal. While `learnAsked`
  keeps the server's refusal of a request of the issue, or of any request under its repository's
  name and id (`panelRefusal`, through `useRefusals`), every answer the cache holds of the issue is
  older than it: the panel shows the refusal, with the words of the issue's own, in place of the
  description, comments, comment box, and pull requests, its Retry reads again each read the panel
  makes (`panelReads`: a pull request's detail alone; its `issue-pulls` read is disabled), and the
  panel and `O` link nothing to Forgejo. `panelShown` in `panel-issue.ts` alone decides what a panel shows of
  each read, the description and comments, the pull requests, and a card panel's options alike, by
  the record, the answer the cache keeps under the key the panel reads now (`ShownRead`:
  `issueRead`, `optionsRead`), comments stored on it since included, and the session's record of
  that read (`ReadRecord`), never TanStack Query's error or dates, which a stored comment's
  `setQueriesData` clears: a refusal `learnAsked` keeps of what the read asks (`refusalOf`)
  shows first, whatever answer the cache keeps; the failure of the newest read the cache took
  (`TakenRead`) shows with Retry, beside the kept answer when there is one, dated when the newest
  answer the cache took came, so a failed refresh keeps its warning through a comment stored since,
  and with no kept answer as a read on its way while one is; a read's own refusal no longer
  kept (`shownFailure`) shows the read as on its way, or its kept answer. A picker offers choices
  only from the answer the options read shows (`Choices` in `CardPanel.tsx`): none while a refusal
  stands or the read failed without one, and the kept ones beside a failed refresh's warning.
  Retry is the member's (`panelRetry`, one `usePanelRetry` per panel): it reads each read its
  notice names again, stopping one on its way first, which TanStack Query would join (`readAgain`),
  and a notice's Retry is disabled only while a read a press sent of a key the notice names now is
  on its way, by the key's hash, whatever other read is: another key's of the same press, or a
  press's read of a key the panel no longer reads, as after a rename that kept the panel's mount
  (`panelMountKey`). Each key's read ends apart, as TanStack Query has it (`Query.promise`): with
  its answer, its failure, or once anything stops it, a read that replaces it included, and only
  the newest press's read of a key ends its mark. Every panel read is built by `panelReadQuery`
  (`panelQuery`, `issueOptionsQuery`), which keeps when it sent each request, and measures how long
  its answer stays fresh from when the newest answer the cache took came (`TakenRead.loadedAt`),
  never from TanStack Query's date, which a stored comment moves; and
  `readAfterRefusals`, installed in `main.tsx`, keeps of each the newest read the cache took, as
  the cache's events of reads say, never a stored comment's. By that record alone it reads again
  each panel read a page shows whose newest read the cache took was sent before the last refusal
  under its name (`refusedAt`, `readBehind`), once none of it is on its way (`owesRead`): as the
  cache takes a read, and as the session lets go of a refusal, whatever the cache holds of it, a
  comment stored since included. While a refusal still covers it, only an answer that came after
  the refusal says the name may be the repository's again, so a read refused again while the name
  stays taken reads nothing more; a read sent after the last refusal is not read again, whatever it
  answered. Such a read is stale, as every panel read is while a refusal of it stands, so a panel
  that opens on it reads it again. A panel never waits on a read sent before the last refusal
  under its name: one opening on such a read on its way stops it in the cache, its request still
  heard as it comes (`heardRead`). A refusal coming stops no read on its way, since a stopped
  read's own refusal would stop its replacement in turn. They share the comment draft, kept by the issue's
  repository id and
  number (`commentDraftKey`). Each rendered text's links into its repository carry the name Forgejo
  rendered it under, the description the name the panel reads the issue by and a comment its own
  (`CardComment.repo` and `repoId`, `RenderedUnder`), and `unlinkedIn` decides each link into a
  page of the repository by that name, on the Forgejo the panel issue's address names its
  repository on (`linkedRepoPage`), by that name and id alone, whichever name the panel shows.
  Once `forgejoUrl` links nothing to that page,
  as for any other link to it, the link shows as text. A comment is the write `commentWrite` in
  `src/client/issue/comment-write.ts` makes, for `CommentBox` and `test/org-client.ts` alike, keyed
  by the issue's repository id and number. The mutation cache alone says whether one is on its way
  (`commentsOnTheirWay`), never a box's own state: a box a refusal or failure hid, or a panel
  closed, shows its draft as on its way whenever it shows again, under any name, and sends nothing
  meanwhile (`commentToSend`). Once saved, before it ends, the comment shows on every detail read
  of the issue, whatever name it was read under, with the name it was rendered under, a read of one
  on its way going again after it (`storeDetailComment`), and empties every box of the issue that
  still shows its text (`clearSentDraft`, `onDraftSent`).
- `src/shared/forgejo-address.ts` alone reads a Forgejo address, on the server and the client, by
  its path alone, never its query or fragment: Forgejo's own origin and path, which Forgejo builds
  each address from, so they are what comes before a known page's path in the address Forgejo gave
  of that page, whatever that path names (`forgejoBase`), and after them a repository's
  `owner/name` and the page it opens (`forgejoAddress`): an issue's or pull request's by its number,
  its own page or one under it (`IssuePage.own`), else another page of the repository. Every
  repository or number taken out of an address comes from it: a notification's, past its
  repository's address, on the server (`toNotificationItem`, `NotificationItem.issue`), which
  `notificationRef`, `notificationPage`, `isAbout`, and `NotificationRow` take; and a rendered
  link's, past the panel issue's own address by its name, kind, and number, read as the parser
  reads one (`issuePageBase`, `linkedRepoPage`). An
  attention item names its issue's number (`AttentionItem.number`), never read from its address.
  A notification opens a preview only for an issue's or pull request's own page, the one the
  preview shows.
- `forgejoUrl` in `src/client/issue/preview.ts` alone decides a Forgejo address, which names an
  issue's, a pull request's, or another page's repository by name: the address, or null while the
  session keeps the server's refusal of a request under that name and id, of any issue of the
  repository or of none (`nameReplaced`, `learnHeld`), or the newest claim of the
  name this session, in the organization the address names, whatever its spelling and whichever
  organization the page shows (`claimedTaken`: `claimedOwnerIds`, `ownerIds` of
  `sessionNameOwners` by `orgKey`), gives it to another repository or contests it, as for a pull
  request of another organization or a transferred repository's issue. Components ask through
  `useForgejoLinks()` in
  `src/client/issue/use-forgejo-links.ts`, which subscribes to the refusals (`useRefusals`:
  `refusalsOf`, by `subscribeNameClaims`) and the claims (`useNameClaims`), so the page renders
  again when the session keeps or lets go of a refusal or a claim changes, and the function is a
  new one, which a memo follows. Every
  Forgejo link, Copy issue link, Open in Forgejo, and `O` takes its address from it: the board,
  the dashboard, Plan, and Epics rows (`useIssuePreview`'s `forgejoLink`),
  `IssuePanel` and its pull requests, insights' attention rows and summary (`attentionPage`, by the
  item's `fullName`), repository health rows (`repoPage`, by `RepoInsight.fullName`,
  no number) and milestones (`milestonePage`, by `MilestoneInsight.fullName`, no number), and the
  palette (cards, work, and search results), its repository commands
  included (`repositoryLinks` in
  `src/client/palette/repositories.ts`, a repository's address with no number, each remembered by
  its repository's id). A memoized row takes
  the address as a `string | null` prop, never the function. No page decides a name by what it
  lists: every answer that names repositories claims them as it comes (`keepNameOwners`), so the claims decide,
  also once a refresh no longer lists the name. Without an address, a menu or palette item
  offers no Forgejo action, a row or palette item that only opened Forgejo links or lists nothing,
  and a row link that opens a preview links the page itself (`href=""`).
- `useIssuePreview` in `src/client/issue/use-issue-preview.tsx` owns the preview that `?item=` names
  on the dashboard, the Plan page, and the Epics page: the address, the history entry, which keeps
  the repository id of the row that opened it (`previewedRepoId`), the preview it holds with the
  address it was found for (`HeldPreview`, `previewNow`), which keeps the address on that issue's
  repository id through renames and shows it when a refresh no longer lists the issue, the Forgejo
  address of the preview and the page's rows (`forgejoLink`, by `forgejoUrl`), the notice for an
  address the page does not list, `O` and
  `Escape`, and where focus returns, to a row of the issue's repository id and number, whatever
  name it lists the issue under (`rowPreviews`). Its pure
  rules, `focusAfterPreview` among them, are in `src/client/issue/preview.ts`. Rows open a preview through `previewLink`, inside elements
  marked with `previewSection`. The board's `?card=` address names the card's repository too
  (`cardRepo=`, `withCardParams`, `cardRepoId`), as every link to a card does (`boardCardHref`);
  `panelCard` in `board-view.ts` keeps the panel on that issue, under any name by that id and the
  address's number. Saving marks, focus, and notices
  follow a card by `cardMountKey` (`writtenCard`, `aboutCard`).
- `src/client/dashboard-preview.ts` owns the dashboard's side of the preview: `findPreview` finds
  what `?item=` names in the loaded sections, in page order (`SECTION_ORDER`, which the page's
  columns take too), of that repository id when the entry has one, under
  any name by that id and number when no section lists it under the address's name, and
  its item and notification by that issue's repository id and number (a notification about its
  own page or a page under it, `isAbout`, so Mark read applies; a preview the page holds takes
  the newest read's, `withNotificationNow`), `notificationRef` decides
  which notifications open a preview, `notificationPage` the page a notification's row links,
  `notificationState` says
  whether Mark read applies, and `homeSections` which section shows an item in full, by its
  repository's id and number. `findEpicPreview` (of the row's repository id, by its number under
  any name when the answer has the address's name nowhere), `epicPreviewMiss`, and
  `epicPreviewHome` in `src/client/epics/epics-view.ts` are the Epics page's side. `epic-writes.ts` holds the epic record writes and a rename's rebase after a 409
  (`rebaseRename`), and `useEpicWrites` their mutation and dialogs.
  `PanelIssue` and `panelIssue` live in `src/client/issue/panel-issue.ts`, so the worker tsconfig,
  which includes the client's pure modules for tests, compiles them without React.
- `src/client/scope/` owns the org-level views' organization scope: `ORG_VIEWS` in
  `views.ts` lists them with their routes, `orgViewHref` builds every link to a view,
  `useRepoSelection` owns the `?repos=` of insights, `remembered.ts` the remembered
  repositories, last board, and last organization, and `ScopeBar` is the heading of insights and
  epics, with a repository picker given `repoSelection`. The board's header composes the same
  `OrgSwitcher` with `BoardSwitcher`. A view added to `ORG_VIEWS` appears in the header, and
  `ORG_VIEW_PAGES` in `src/client/App.tsx` then requires its page.
- `browserStorage` in `src/client/stored-data.ts` holds what the board and the scope keep in the
  page's storage: drafts, remembered repositories and boards, and collapsed columns. A storage that
  is missing or refuses answers null and keeps nothing.
- `src/client/theme.ts` owns the light, dark, and system theme. `public/theme-init.js` applies
  it before first paint with the same storage key.
- `buildInsights` in `src/worker/insights.ts` computes every insights aggregate from decoded
  Forgejo data, with no Effect services, each repository once by its id and each issue once by
  its repository's id and number, for its own repository when read, and otherwise counted for its
  listing's but in no attention row; `src/worker/load-insights.ts`
  only reads, and names each repository by its last read to answer, in any chosen name, a failed
  one's included, builds its issues' and runs' pages from that read's address, and fails one whose
  name a later read answered as another repository (`asLastRead`); an attention item names that
  read's `owner/name` (`AttentionItem.fullName`), a transfer's new owner included, and so do a
  repository's row (`RepoInsight.fullName`) and a milestone (`MilestoneInsight.fullName`). The
  client's
  charts in `src/client/charts/` are hand-built SVG colored by the `--chart-*` properties in
  `src/client/styles.css`.
- `src/shared/api.ts` holds the API payload schemas the client decodes responses with.
  `failedRequestAs` in `src/client/api.ts` takes a write's failure as not saved only for a
  refusal below 500. Any other failure, Tabulo's own errors of 500 and above among them, may
  follow a saved write, since a gateway can answer any status and body after a save
  (`mayHaveSaved`, beside it, which a write not sent, a `NotSent`, never is).
- Deployment values (hosts, the OAuth client ID, the D1 `database_id`) go in the gitignored
  `wrangler.deploy.jsonc`, never in the public `wrangler.jsonc`.
  `vite.config.ts` merges it into the build.
- Imports use explicit `.ts` extensions so `scripts/` runs under Node without a build step.
