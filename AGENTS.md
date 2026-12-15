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
  its closed sprints.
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
- `sprintWindowStart` in `src/worker/board.ts` alone decides how far back a plan lists its sprints'
  closed issues: the earlier of the Done window's start and the active sprint's first day, at most
  90 days back (`loadPlan`, `readNeighbour`, a sprint's end in `plannedEnd`). The board's,
  `boardWindowStart` (`readBoardCards`), reads the Done window whole, and the sprint's first day at
  most 90 days back. A plan read names its window (`closedSince`), and a board read the Done window,
  its active sprint, and since when Done shows that sprint's issues (`sprintSince`, from
  `sprintListedSince`); `listedSince` and `inBoardWindow` in `src/shared/closed-window.ts` decide by
  them whether a read lists a closed issue, on the server and the client (`listsCard`, `showsCard`),
  and `coversSprint` (`sprintLimit`) whether it lists all its sprint's.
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
  `withActiveSprint` and `withSprintEnded` show a sprint write on a board. `unloadedColumns` of the
  shown board, by the read its cards came from (`shownThrough`), decides empty columns and
  `sprintBar` (`board-sprint.ts`).
- `src/client/board/board-settings.ts` owns the settings dialog's draft, its requests, and the
  rebase after a 409, and the column drag's order (`dropColumn`, `placeColumnAsIn`,
  `withColumnOrder`) and save (`columnSave`), which starts from the newest settings the member sees.
- `src/client/board/writes.ts` owns a write from when the member makes it to what it sends: card
  moves, new issues, placements, estimates, and epic choices (`OrgWrite`), and sprint writes. A
  write keeps only the member's intent, its board, and the writes ahead of it (`ahead`, `rests`,
  which `writesAhead` in `board-sync.ts` reads from the projection's `placedBy`); a placement names
  its lists (`from`, `InList`), and an estimate or epic choice (`FieldWrite`, `fromNew`) no board or
  neighbour. `sentMove`, `sentCreate`, `sentPlacement`, `sentEstimate`, and `sentEpic` build each
  request from the write and the numbers and repository ids new issues got (`Created`), never from
  a cache, board, or plan; a drop names each neighbour's repository id as the board or plan the
  member saw showed it (`seenBeside`, by `seenFrom` and `planPlacement`), or the new issue's
  answer had it (`savedNeighbours`), and the projection shows it nowhere beside another
  repository's issue under the key, or once the newest claims give the key's name to another
  repository or the neighbour's repository no name in the organization (`OrgViews.owners`), or the
  session keeps a refusal of the name under the neighbour's repository id (`OrgReads.replaced`,
  `nameRefused`), whatever copy of the issue the write kept (`replacedBeside`). A
  write keeps each neighbour under the key it names (`SeenBeside`), found by its repository id and
  number among the newest listings, with its newest plan, whatever key they show under
  (`Ahead.byIssue`, `sightsAhead`), when it shows
  under the key no more, as a Retry after a rename, or another repository's issue shows there
  (`besideAs`).
  `refusal` alone decides a write not sent (`MoveSkipped`, `NeighbourNotSaved`), but for a Retry
  beside a new issue whose creation failed, which fails unsent as its request is built, since a
  request names every neighbour's repository id (`namedBetween`, `NeighbourUnknown`). A move names where
  it goes from (`MoveOrigin`, `seenFrom`); Undo and Retry build only from their notice (`undoMove`
  of `was`, `IssueMove`, `IssuePlacement`, `retryMove`) and rest on no write on its way (`rests`);
  a new issue goes again only from its
  composer (`sendingFrom`, `draftAfterCreate`). Sprint and epic record writes wait as settings saves
  do (`sprintSaving`, `epicSaving`) and are never sent again (`sprintFailedNotice`).
- `placedFrom` in `src/client/board/placed-from.ts` decides the lists a placement names when its
  turn comes, by how the member's writes before it ended (`before`, `endedAs`, `Ended`,
  `namedLists`, `MAX_FROM_LISTS`); its doc comment gives the rules. `orgQueue` keeps each ended
  deletion or close with its answer (`endings`).
- `placementOutcome` in `src/client/board/placement-outcome.ts` decides a failed placement's notice
  and Retry.
  - Retry sends the failed request again, from the lists it named, only after a refusal below 500
    (`failedRequestAs`), never after one the server would repeat (`FINAL_REFUSALS`) or beside a
    write not saved.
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
    Retry into or out of a sprint it then listed that the cached plans no longer list or a deletion
    or close on its way removes, and says which (`retryWithheld` of `sprintNow`, `SprintNow`).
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
    reads on either side of its rename still overlap; the same listing with that read's own plan
    (`sighted`), in which `keptNeighbours` finds a kept neighbour by its identity; each key's newest
    listing, whichever issue (`byKey`), by which `keptNeighbours` tells that a newer read lists
    another repository's issue under a kept neighbour's key; and each issue's newest listing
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
  - Writes, in the order made: `withCard`, `withBoardCard`, `placedPlan`, `withCardPlan`,
    `projectField`, `projectSprint` (`ending`; a close finishes only an issue closed under a name
    its board names, whatever the plan's read of it did, `movedTo`, and rolls every other over, one under no key among them, as the
    server does; each write's kept copy by its own state and name, never by another repository's
    issue a read lists under its key), a placement by `placedFrom` and `endsAs` (once
    per run, `known`), `keptNeighbours`, each write's own (`beside`, `OrgQueue.answers`,
    `answeredLater`, `endings`, `seenOn`, `accessLost`, `keptGone`, `lost`; a copy a read left out
    since is older than a listing that read does not refute, `newerCopy`; a neighbour it kept no
    copy of is found by the repository id and number it names, `namedBeside`, and lost as a copy
    is, by the name the drop names it by too; each copy takes the issue's newest plan once the
    answers decided, since the server finds the issue there; a copy of an issue that shows under
    another key is no plan of its own, which only `moveCopies` moves), and `placedBy` with
    `givesRank`. A write whose request names its issue's repository by a name the newest word says
    it no longer has (`namedBy`, `holdsName`: the claims and the refusals) is refused there, and so
    is a drop beside an issue the server reads under its key as another repository's
    (`replacedBeside`), and so is a write the projection shows nowhere because the server refuses
    it (`Refused`, which `projectMove`, `projectCreate`, `projectPlacement`, and `projectField`
    answer: a board's settings that do not name the repository, `namesRepo`, whatever its read
    did, or that hide a new issue's column, a card not in the column the move goes from,
    `sentFrom`, a repository the newest read or answer this session of any of its issues shows
    archived, by the write's repository id, also for an issue no read shows (`Projecting.archived`
    by `archivedRepos`, of the listings and `OrgReads.archived`), or a sprint the page knows is full, `knownFull` of the counts so
    far, `Projecting.counted`; not one on a board or plan no read shows; a move or placement of
    an issue no read shows is checked as one of an issue that shows, by the issue as the page
    knows it, where a write so far put it, else as the newest of the drops' copies and the
    newest read or answer this session that had it has it (`OrgReads.seen`), unless a read since
    left it out where it would show it with its newest plan (`keptGone`, also by `OrgReads.dead`),
    with its newest
    plan and rank (`Projecting.hidden`), each drop's copy of it as the newer of that and the drop's
    own (`keptNeighbours`), and every write ranked among it (`Projecting.hiddenIssues`,
    `projectedRank`), as an estimate or epic choice of it leaves its plan, its first among
    them, though it shows nowhere (`Projecting.unseen`), and among the newest plan of every other
    issue the page knows one of, one a read left out since among them (`Projecting.planned`); every end of a column or list counts each issue the
    server lists there that the view does not show, one no read shows or one other reads show of
    a repository whose read on the view failed (`unshownCards`, `unshownItems`); a plan whose read
    of the repository failed takes the issue as other reads show it), and every write that rests
    on any of them. A plan counts
    each issue its read counted without naming it (its repository not in `readRepos`, or closed
    before its window, the issue named nowhere), in the sprint its plan has it in now and out of
    the one the read counted it in: the one an answer stored since found it in
    (`CachedPlan.unnamed`), else its newest plan's before the writes on their way; and each issue
    it names nowhere that came since, a new issue on its way among them, in its sprint, each
    sprint at least as many distinct issues the view does not list as the page knows in it now,
    those its read lists and one known only by its newest plan among them (`withUnnamedMoved`,
    `plannedIssues`), also one whose count the page cannot tell, which holds at least them, and a
    close's rollover at least the issues it held (`ShownPlan.undercounted`). A new issue on its
    way into a sprint full at its turn shows there, and the writes after it count it and find it as a neighbour or end in the backlog, where the
    server saves it (`Projecting.backlogged`, `asSaved`, `counted`'s `saved`); one that no rank
    fits above its column's first planned issue shows without a plan, as the server creates it
    (`projectCreate`).
  - A projected rank is compared only within its run; no request, Undo, cache, or held board
    carries one.
- `src/client/board/board-sync.ts` owns the organization's caches and its writes' mutation
  options. Every board and plan read stays cached for the session, shown or not
  (`keepBoardReads`, installed with `syncBoardsWithWrites` in `main.tsx`), since it may hold an
  issue's newest facts or a board's newest settings. A gone board's cached reads are dropped
  (`dropBoardReads`) on a 404 `board_not_found` only (`boardGone`), since a gateway may answer
  another status with any code. Every write that changes what boards, plans, or epics show runs under
  `boardWriteKey(org)`. `syncBoardsWithWrites` stops the organization's reads in flight when one
  starts, and when the last ends stops those started meanwhile and reads every board and plan again.
  `planQueryKey`, `historyQueryKey`, and `epicsQueryKey` sit under `everyBoardQueryKey(org)`, so
  plans, histories, and epics are among those reads. While `writingBoards` is true, a refresh of a
  loaded board or plan does nothing, and the settings dialog's 409 reload reads past the cache.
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
  (`closingUntil`, set by `sprintWrites`), as the one batch the server read its plans in: each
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
  for the session (`lifeFacts`) (`SprintsSeen`, `keepSprintsSeen`). `orgReads` answers it (`known`,
  `history`, `batches`, `sprintsSeen`), `newestCards` prefers it only when
  later, and `inEnded` tests it. `keepLastSeen`, installed beside it, keeps, by identity, each listing of an issue that may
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
  which no omission of that issue takes away, and every card of it shows so (`withRepoState`).
  `orgReads` answers them (`seen`, `dead`, `archived`), and `project` finds there each issue no
  read shows (`Projecting.hidden`). `useOrgViews` projects again whenever any part of `OrgReads`
  or the queue changes (`nextOrgViews` in `org-views.ts`, whose `SAME_READS` names each part).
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
  `sprintWrites`, `epicRecordWrites`, and `boardDeletes` in `board-sync.ts` share one mutation scope
  per organization (`placeScope`, whatever the spelling of its name), so the writes reach the server
  one at a time, in order. `orgQueue` reads from the mutation cache the settings saves and sprint
  writes on their way, and each `OrgWrite` and sprint deletion and close, kept with how it ended
  until no write of the organization is pending (`KEPT_WRITES`), however long a write waits;
  `syncBoardsWithWrites` then lets them go. Undo and its Retry start only once no write is pending
  (`undoWhenSaved`). After a move, plan, or sprint write that may have been saved
  (`failedRequestAs`, `readAgainUnlessNotSaved`), a move Forgejo applied in part among them, an epic
  rename or deletion
  (`changesChips`), or a saved deletion or close whose answer leaves out an issue a cache has in its
  sprint (`leftOut`), `readBoardsAgain` reads again before the next write, `READS_AT_ONCE` at a
  time, each cached board and plan a page shows, that a write on its way was made on, or that lists
  an issue the write may have changed, under its name or by its identity. A read that fails leaves
  its board or plan as it was. The others read themselves when a page shows them.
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
  it (`sprintEndAsRead`).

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
  (`mayHaveSaved` in `writes.ts`, which a write not sent never is).
- Deployment values (hosts, the OAuth client ID, the D1 `database_id`) go in the gitignored
  `wrangler.deploy.jsonc`, never in the public `wrangler.jsonc`.
  `vite.config.ts` merges it into the build.
- Imports use explicit `.ts` extensions so `scripts/` runs under Node without a build step.
