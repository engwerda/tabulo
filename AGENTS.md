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
| Production build | `npm run build` |
| Local D1 migrations | `npm run db:migrate:local` |
| Read-only check against a real Forgejo | `FORGEJO_URL=… FORGEJO_TOKEN=… npm run check:forgejo` |

Do not run `npm run deploy` or `wrangler deploy` unless the maintainer asks.

## Library versions

Tabulo uses Effect 4, TypeScript 7, Vite 8, vitest 4, and Tailwind CSS 4. Effect 4 changed
services (`Context.Service`), Schema, and errors (`Schema.TaggedError`) relative to Effect 3.
Read the installed declarations in `node_modules/effect/dist/*.d.ts` and
`node_modules/effect/AGENTS.md` before you use an API. Do not write from memory of an older
major version.

## Boundaries

- Hono is the HTTP layer. Effect runs the Forgejo client, session storage, crypto, and errors.
  Domain errors become HTTP responses only in `errorResponse` in `src/worker/app.ts`.
- Forgejo responses are decoded with Effect Schema in `src/worker/forgejo/`. Declare only the
  fields Tabulo reads. Code past the decoder trusts the decoded types.
- Outbound HTTP goes through the `fetch` passed to `createApp`. Tests pass the fake Forgejo
  from `test/fake-forgejo.ts`. Never mock Tabulo's own modules.
- Time comes from Effect's `Clock`. Tests that depend on time or waiting pass the fake clock
  from `test/fake-clock.ts` to `tabulo()`, never real sleeps or timeouts. The client's writes in
  `test/org-client.ts` run TanStack Query's timers only when a test calls `passTime`.
- `SessionStore` owns token encryption. Nothing else reads or writes token columns.
- `boardLayout(statusScope, orgLabels, plan)` in `src/worker/board.ts` is the one place that
  decides the columns and an issue's column. A board passes its column order and hidden keys as
  the plan, and so do moves, new issues, and placements, which name their board; card edits and
  issue options pass `UNORDERED`, and epics pass the default board's order without hiding
  anything. A board orders its cards by the plan:
  `loadBoard` reads one `plansOf` for the cards it answers and writes nothing, and `moveCard` and
  `createCard` place plans through `PlanStore`. `card_ranks` stays in the schema, unread and
  unwritten, until #29 drops it, because a migration runs before the Worker deploys.
- `parseEpicChildren` and `parseEpicParents` in `src/worker/epic-links.ts` own the epic link
  grammar; `referenceOf` is the only parser of a reference.
- `BoardStore` in `src/worker/board-store.ts` owns the `boards` table. Its writes compare and
  swap on the version the writer read, and its insert enforces the board limit. Board CRUD lives
  in `src/worker/boards.ts`, which checks membership and repository access and does every Forgejo
  read before the one D1 write. An answer never names a repository the user cannot read.
- `migrations/0005_plans.sql` holds the plan tables: `epics`, `sprints`, and `issue_plans`. A plan
  names an issue by its repository's Forgejo id (`ForgejoRepo.id`, `repository.id` on an issue)
  and its number, never by a name, so a rename keeps it; plans belong to an organization, so a
  transfer to another one does not take them along. `migrations/0006_list_changes.sql` adds
  `issue_plans.list_changes`, how many times the issue changed lists: each statement that changes
  `sprint_id` adds one (`plan-place.sql`, `sprint-delete-1.sql`, `sprint-close-1.sql`,
  `sprint-close-3.sql`), a new plan in a sprint starts at one, an issue without a plan is in the
  backlog at 0, and a move within a list, a board move, and an estimate add none. No statement
  deletes a plan row, so a count never starts again. `docs/planning/sql/schema.sql` is the schema
  after both migrations. Each invariant is a constraint or one conditional statement;
  `docs/planning/sql/checks.sql` exercises them, and `test/plan-schema.test.ts` proves the
  constraints on D1. The fake Forgejo keeps a repository's
  id across `renameRepo` and serves `GET /api/v1/repositories/{id}`.
- `PlanStore` in `src/worker/plan-store.ts` owns the plan tables; nothing else writes them. Its
  `PLAN_SQL` is the single copy of their SQL in code, keyed by the statement's file in
  `docs/planning/sql/statements/`. `test/plan-sql.test.ts` fails when a constant differs from
  its file outside comments, and `test/plan-queries.test.ts` fails when D1 runs one by reading
  all of a stored table or index, or every plan of an organization, except the foreign key check of
  `issue_plans` that D1 runs when a statement adds or deletes a sprint (`WRITES_A_SPRINT`). Change a
  statement's file and its constant together, and run `docs/planning/sql/run-checks.sh`.
- Plan reads and writes live in `src/worker/plan.ts`. `readPlanIssue` is the one read of the issue a
  plan write names: as the user, by its repository's current name, never a pull request or an
  archived repository's issue. A placement first opens the board it names (`planTarget`: the board
  and membership before any other read, then that the board reads the repository) and refuses a
  closed issue (`issue_closed`); a neighbour counts by whether its list holds it, and a sprint's
  list also holds its issues closed within the plan's window (`readNeighbour`), as `loadPlan` lists
  them. A sprint takes only issues of its own board's repositories, which may be another board than
  the one the placement names (`sprintTakes`). An estimate names no board, so `setPoints` checks
  membership (`requireMember`) before `readPlanIssue`. Every Forgejo read comes before the one D1
  write. A placement says who refused it: 409 `plan_changed` only when the issue is in none of the
  lists `from` names, `neighbour_moved` when a neighbour is not in the target list or the two are out
  of order, `rank_tie` when no rank fits between them, `sprint_closed` and `sprint_not_found`
  (`SprintGone`) for its sprint, and 400 `sprint_full` (`PlanStore.place` tells the causes of a
  refused write apart by `plan-place-refusal.sql`, in the write's batch). A sprint write answers 404 `sprint_not_found` (`PlanNotFound`).
  `placementRank` in `src/worker/plan-store.ts` is the one rule that ranks a drop, for plan
  placements and board moves alike, and `readShownIssue` in `src/worker/board.ts` is the one read of
  a drop's neighbour.
- `src/worker/sprints.ts` holds the sprint writes: add, update, start, and delete. They read no
  issue: each checks its fields, then the organization and membership (`requireVisibleMember`), and
  makes one `PlanStore` write, whose statement decides the version, the state, the one active sprint
  of a board, and the limit of open sprints. A deletion first reads the sprint's issues and each of
  their repositories as the user (`issueReadableRepos`: by id, in the organization, and its issue
  listing), and answers each issue it returned to the backlog of a repository whose issues the user
  can read, with its plan (`SprintDeleted`, `sprint-delete-1.sql`'s `RETURNING`). `BoardStore`'s
  delete refuses a board with a planned or active sprint (`BoardHasSprints`, 409
  `board_has_sprints`).
- `openBoard` in `src/worker/board.ts` makes the reads every view of a board starts with, and
  `readBoardRepos` in `src/worker/board-read.ts` makes a board's per-repository reads, so every
  reader of a board treats renamed, unreadable, and failed repositories alike. A listing cut
  short by the page budget fails its repository, since the client takes a read to list every
  issue it would show (`goneIssues`).
- The writes that change the one order live in `src/worker/board-write.ts`. A move, new issue, or
  placement names the board it was made on, and sends an end of a list as an end. `openBoardToWrite`
  opens that board (404 `board_not_found`, 403 for a non-member) and `boardTakes` refuses a
  repository it does not read (409 `off_board`), which each write also answers for a repository
  renamed since, by its own read or the issue's (`answersAs`), or a column it hides (409
  `column_hidden`). A new issue Forgejo creates under the new name gets no plan. `plannedEnd` is the
  one rule that finds an end: the first or last planned issue of a column, the backlog, or a sprint
  that the board shows as the user reads it now, in Done within the Done window and in a sprint
  within the plan's window; a failed or cut-short listing answers 503 `board_read_failed`.
  `moveCard` makes every check, the identity of the issue's
  repository and the neighbours' plans included, before its first Forgejo write, reuses each
  neighbour's issue read for its column and repository id, stores the plan only after the Forgejo
  writes succeed, and answers where the card was (`was`), which Undo sends back. `createCard` finds
  its column's top before Forgejo creates the issue. The card edits (`setAssignee`, `setLabel`,
  `setMilestone`, `addComment`) in `src/worker/board.ts` refuse archived repositories and let
  Forgejo decide the rest.
- `src/shared/card-order.ts` owns the order rules that the server and the client share.
  `compareCardOrder` sorts a board column and a plan's lists. `rankBetween` and `rankSuffix` build
  a rank. `optimisticRank` ranks a drop on the client as `placementRank` ranks it on the server.
- `sprintWindowStart` in `src/worker/board.ts` is the one rule for how far back a plan lists its
  sprints' closed issues: the earlier of the Done window's start and the active sprint's first day,
  at most 90 days back. `loadPlan`, `readNeighbour`, and a sprint's end in `plannedEnd` use it. A
  board read names its Done window and a plan read its own (`closedSince`), and `listedSince` in
  `src/shared/closed-window.ts` decides by them whether a read lists a closed issue, on the server
  and the client (`showsCard`, `listsCard`) alike.
- `src/client/board/board-view.ts` owns the board's pure view logic: column order, filters, and
  where a dropped card lands. `columnLandings` is the one rule for a drop. The drag's gap, its
  announcements, its keyboard moves, and the drop all follow it, and a drop that leaves the card
  in place sends nothing. It reads the board once for every drop of a card in a column, and a
  drag keeps one (`dragLandings`). A drop names an end of a column, which the server finds, when
  it has no planned neighbour to name (`plannedMove`): the bottom among the cards without a plan,
  and the top at the top of a column with no planned card below the drop or directly above its
  first planned card with nothing filtered above it. The card menu and new issues go to the top,
  and Undo of a card without a plan to the bottom. `composerRepo` decides where a new issue goes:
  the repository the member chose on the page while the board takes it, and none once it leaves,
  so the composer asks. `withCards` is the one rule that places cards on a board, for an
  answer, a projected write, and the newest read of an issue alike: in its column on a board that
  shows the column and reads its repository (`showsCard`), and off any other. `heldBoard` and
  `nextHold` keep the layout still while the member uses the board, and hold nothing while a
  write is pending. `nextSeen` decides what screen readers hear. A new issue on its way has a key
  of its own (`isNewIssue`): `cardName` names it by its title, and the issue panel's previous and
  next skip it (`panelCards`).
- `src/client/board/board-settings.ts` owns the settings dialog's draft, its requests, and the
  rebase after a 409, and the column drag's order (`dropColumn`, `placeColumnAsIn`,
  `withColumnOrder`) and save (`columnSave`), which starts from the board's newest settings as the
  member sees them.
- `src/client/board/writes.ts` owns a write from when the member makes it to what it sends: card
  moves, new issues, Plan page placements, and estimates (`OrgWrite`), and sprint writes
  (`SprintWrite`: add, update, start, delete), which wait in the queue as settings saves do
  (`sprintSaving`) and are never sent again: a refusal shows, and any other failure says it could
  not be confirmed (`sprintFailedNotice`, `failedRequestAs`). A
  placement names its list and every list, with the issue's count of list changes there, that the
  member's own writes can have left its issue in (`from`, `InList`), which the server compares
  (`plan-place.sql`). A write keeps
  only the member's intent, such as a drop's neighbours or the top of a column, the board it was
  made on, the writes on their way when it was made (`ahead`), and of those the ones that put its
  neighbours where the page showed them then (`rests`), which `writesAhead` in `board-sync.ts` reads
  from the projection's `placedBy` as
  the member makes it. An estimate names no board and no neighbour (`PointsWrite`); it keeps whether
  the member saw its issue New (`fromNew`), since then it puts the issue in the backlog, and its
  notice offers no Retry. `sentMove`, `sentCreate`, `sentPlacement`, and `sentEstimate` build the
  request from the write and the keys new issues got, never from a cache: none takes a board or
  plan, and an end goes as an end, which the server finds. A move the member makes on the board
  after their own earlier move of the card names that move's column (`MoveOrigin`). Undo and Retry
  make their write from what their notice names (`IssueMove`, `IssuePlacement`, `IssueEstimate`),
  never from what the page shows or from a move of the card on its way, so they go whether or not
  the page shows the issue: Undo from the server's answer (`undoMove` of `was`), from the column the
  server put the card in, Retry from the failed write, from the column it went from. So the server
  refuses either once someone moved or closed the card since. Only a move the member makes on the
  board goes from the column the board shows the card in (`seenFrom`). A failed new issue goes again
  only from its composer, which keeps its title: its notice offers no Retry, the composer sends
  nothing while a new issue from its column of its board is on its way (`sendingFrom`), and a
  created issue clears the title only while the composer still holds it (`draftAfterCreate`).
  `refusal` is the one rule for a write that is not sent: a move made on the board after a failed
  move of its card (`MoveSkipped`), and a write dropped beside an issue when a write it rests on
  failed or was saved without its place (`NeighbourNotSaved`): the last write on its way that put
  the issue in its column and the last that ranked it, on a board and a plan alike, an estimate
  ranking only an issue it put in the backlog. A drop rests on no write that failed before it was
  made, since the page then showed the issue where the writes after it put it. A write to an end, a
  new issue, and an estimate rest on nothing, so they still go. `placedFrom` in
  `src/client/board/placed-from.ts` is the one rule for the lists a placement names, decided when
  its turn comes by how the member's earlier writes ended (`endedAs`, `Ended`), not by whether the
  page showed them. It starts from the list and count the newest read had the issue in when the
  member made the placement, or the page showed it in when none of the member's writes that may move
  it was on its way (`from`), and follows those writes on their way then (`before`: their placements
  of the issue and deletions of sprints, in the order made, each ended by its turn). A saved write
  put the issue where its answer says, a deletion only the issues it returned (`SprintDeleted`),
  unless the read counts more list changes, which it then made after that save. One refused below
  500, or never sent, changed nothing, and so did a deletion the Worker refused with 404
  `sprint_not_found`. Any other failure, Tabulo's own errors of 500 and above among them, since a
  gateway may answer the same after a save, may have moved the issue one list change on or left it:
  a placement from each list its request named (`namedLists`, at most `MAX_FROM_LISTS`, those with
  the most list changes), a deletion from its sprint. A list repeats when someone moves the issue
  away and back, and a count never does, so the server refuses with 409 `plan_changed` when someone
  else moved the issue since the newest answer the client had about it. It refuses for the member's
  own writes only in two cases: `plan_changed` when the request could not name every list, which
  the notice says (`capped`), and `neighbour_moved` when a neighbour is elsewhere because of a write
  of the member's whose end the client could not tell when they made the drop. A write of the
  member's whose end the client cannot tell and another member's single move that leave the issue in
  the same list at the same count are taken as either, by design. The projection asks for every
  placement on its way once per run (`known`). `orgQueue` keeps how each deletion of a sprint ended,
  its answer included (`deletions`), as long as it keeps the writes that ended. `placementOutcome`
  in `src/client/board/placement-outcome.ts` is the one rule for a failed placement's notice and
  Retry, which sends the request that failed again, from the lists it named, or
  nothing: only after a refusal below 500 (`failedRequestAs`), since the server could take one that
  may have been saved twice, and never after a refusal it would give again
  (`FINAL_REFUSALS`: `plan_changed`, `neighbour_moved`, `rank_tie`, `sprint_closed`, the board,
  repository, closed issue, or deleted sprint) or a drop beside a write not saved. A Retry rests on
  no write before it (`PlaceOrigin`), and sends nothing once the member placed its issue again,
  whose placement also takes back the notice (`placementNotices` in
  `src/client/plan/place-notices.ts`, which the Plan page and `test/org-client.ts` share, and which
  lets go of a notice once it leaves the page: toasts run `onDismiss`). A placement keeps
  the member's last placement of its issue on its way when it was made (`earlier`), wherever the
  page showed the issue, so its notice also tells that one's failure, which `placedAgain` silences,
  whatever this one failed for, and no earlier one's. A placement that may have been saved says it
  could not be confirmed, whatever code its answer carries, and the plan reads itself again to show
  where the issue is. `placementFailedNotice` in `src/client/plan/place-notices.ts` takes that
  outcome and says why in the server's terms: `plan_changed` that someone else changed the plan, or
  either when the request was capped, and each other code its own words. It names a sprint gone
  since as the page showed it when the member made the placements it tells (`PlaceWrite.sprints`),
  and offers no Retry into or out of a sprint that the cached plans no longer list or that a
  deletion of the member's on its way removes (`retryWithheld` of `sprintNow`), saying which
  (`SprintNow`: "was deleted" or "is being deleted").
  Every other refusal is the server's, which is never sent again. A write dropped beside a new issue
  on its way sends the number the server gave it, and so does its Retry after a failure
  (`retryMove`, `placementOutcome`), which the page makes as the write fails, since the queue lets
  go of that number once no write is pending.
- `src/client/board/projection.ts` owns `project`, the one view of an organization's writes on their
  way, which every board and the Plan page show through `useOrgViews`. A board and its plan show by
  the board's newest settings, those of the highest version that a read of the board or its plan, or
  the server's answer to a save of them, has, and of those the latest answer, since the repositories
  an answer names are those the member could read then (`newestSettings`): repositories, columns,
  hidden columns, and failed repositories. A settings save on its way, a column drag's among them,
  shows from where the member made it among the writes, by the settings it sends, when it names the
  version the board has so far (`projectSave`). So the composer offers those repositories, and the
  settings dialog starts from them. Each read keeps the settings it was listed under, which say what
  it lists: a board read the open and recently closed issues of the repositories it reads in the
  columns it shows, a plan read the open issues of the repositories it reads. A board read also
  holds a saved card that only the board's newest settings show (`storeBoardCard`). A column whose
  cards the board's own read did not list, as one whose repository failed to list, says they have
  not loaded yet (`unloadedColumns`). Nothing a write sends comes from the projection's rules but
  where the page showed the issue, which a move made on the board names (`seenFrom`) and a placement
  made while none of the member's writes that may move its issue is on its way (`from`): a display
  rule that is wrong shows a wrong picture until the next read, or the write earns a refusal. Each
  issue shows on every board and plan as the newest read that lists it has it, placed by the rules
  that place an answer (`withCards`, `withBoardCards`): fields, column, and whether it shows at all,
  and its plan as the read with the latest plan of the same issue has it (`newestCards`,
  `laterPlan`: the most list changes, the newest read on a tie), since reads may land in another
  order than they were made. Plans are compared by the issue's identity (`sameIssue`: the card's
  `repoId` and number), never by its key, which names another issue once a repository takes the
  name of one renamed away. An
  issue that a newer read would show there but leaves out shows nowhere until a read
  lists it (`goneIssues`), so no write names it as a neighbour. Then each write, in the order made,
  names its neighbours on the board or plan it was made on, is ranked once among every plan the
  client knows, and goes on every board and plan by the functions that place an answer (`withCard`,
  `withBoardCard`, `placedPlan`, `withCardPlan`). An estimate sets the points of its issue's plan,
  and gives an issue without one a plan after every plan the client knows (`projectPoints`), as the
  server ranks it after every plan of the organization. A placement shows in its list while the
  page has its issue in a list its request names (`placedFrom`, `namedLists`), beside the issues it
  names as they show,
  and nowhere once one of them shows in another list, as the server refuses it then. The server
  reads a neighbour itself, wherever its repository is, so a move or placement keeps the newest read
  of each issue it names as of when the member made it (`beside`), and the server's answers to the
  writes it rests on saved since (`OrgQueue.answers`). When that is newer than every cached read
  that lists a neighbour, the projection finds the neighbour there, and it shows on no board or plan
  as kept (`keptNeighbours`). The kept neighbours are one map for every write on its way, by issue,
  not one per write, so a stale copy that one write kept can misplace the picture of another write
  on its way beside the same issue for one event; one a newer read that reads its
  repository leaves out is gone, and so is one whose repository the member lost access to: a newer
  read of the write's board under the settings version it was made on (`seenOn`) names the
  repository no more (`accessLost`). These rules decide only what shows while a write waits: the
  projection hides a placement by the lists `placedFrom` names, with a write still on its way taken
  as saved where it shows, and as one that may have been saved where it does not, since a read may
  already have it saved (`endsAs`). A sprint write shows on its board's plans where the member made
  it among the writes (`projectSprint`): a new sprint under an id below 0 until the server gives it
  one, and a delete returns the issues the plans show in the sprint to the backlog on every board
  and plan, as its answer will name them (`deleting`). A plan counts its sprints' issues it leaves out as the server will once a settings
  save on its way takes a repository off its board, and leaves out the count of a sprint whose
  issues of a repository the save puts back its read counted, until a read under those settings
  counts them (`withUnlistedOff`). The views also say which write on its way, as the member made it,
  put each issue in its column and which ranked it there (`placedBy`), which a drop rests on
  (`rests`): a write ranks its issue only where the server does (`givesRank`), so one to an end of a
  list where no other issue is planned leaves the rank to the write before it. A write that
  `refusal` refuses does not show, nor one that rests on such a write, which has failed by its turn,
  and neither does a move or new issue to a column or repository its board no longer takes, which
  the server refuses, nor an Undo or Retry from another column than the one the card is in so far. A
  move from a column its board hides since still shows, and so do a move and a placement beside an
  issue of a repository its board no longer reads, each found among every issue that shows, since
  the server takes it. A projected rank is compared only with ranks of the same run. No request,
  Undo, cache, or held board carries one.
- `src/client/board/board-sync.ts` owns the organization's caches and the mutation options of its
  writes. Every board and plan read stays in the cache for the session, also once no page shows it
  (`keepBoardReads`, installed with `syncBoardsWithWrites` in `main.tsx`), since it may hold the
  newest facts of an issue or the newest settings of a board, which every board and plan shows. A
  board that is gone, deleted or answered 404 to a write, settings save, or delete, has its cached
  reads dropped (`dropBoardReads`). An organization has at most `MAX_BOARDS` boards. A write that
  changes what boards show (a card move, new issue, card edit, comment, board settings, board
  delete, placement, or estimate) runs under `boardWriteKey(org)`. When one starts,
  `syncBoardsWithWrites` stops the organization's reads in flight. When the last one ends, it stops
  the reads that started meanwhile and reads every board and plan again. `planQueryKey` sits under
  `everyBoardQueryKey(org)`, so the plans are among those reads. While `writingBoards` is true, a
  refresh of a loaded board or plan does nothing, and the settings dialog's 409 reload reads past
  the cache.
- The caches hold only what the server answered. A confirmed move, new issue, or card edit goes on
  every cached board and plan (`storeBoardCard`): on a board's read where the read's own settings or
  the board's newest settings show it, so a read keeps every card its own settings show, which
  `goneIssues` counts on, and a board holds a card of a repository that only its newest settings
  read. The plan the server stored for a placement or an estimate (`storePlan`) and a comment's
  count (`storeComment`) go on them too. No store replaces a cached plan with one of fewer list
  changes (`laterPlan`): that read was made after the answer, and a move's answer takes the rest.
  Nor does a store put a plan on a cached card of its key that is another issue (`sameIssue`).
  Each store runs in `onSuccess`, before the next write starts, since every board and plan shows an
  issue as its newest read has it. Moves, new issues, placements, and estimates start again the
  reads in flight, whose answers predate the write. A saved sprint goes on every cached plan of its
  board (`storeSprint`), and a deleted one leaves every cached plan, the issues its answer names
  back in the backlog with the plans it answered on every board and plan, one cached as New among
  them (`storeSprintDeleted`).
  A board or plan read is as new as when it was sent (`sentRead` in `src/client/api.ts`, which
  `fetchBoard` and `fetchPlan` use; `orgReads` reads it back), never when its answer landed.
  Structural sharing (`keepBoardReads`) and `editCached` keep that date, and the stores leave
  a board or plan that answered 404 alone, which would otherwise count as current again. A settings
  save, a column drag's among them, stores the server's answer apart from the board's read
  (`storeSavedBoard`, `savedBoardQueryKey`) in `onSuccess`, before the next write starts, so the
  read keeps the settings it was listed under, and a write made after the save reaches the server
  once the save is stored, or failed. No settings save edits a cache while it is on its way;
  `project` shows it.
- `moveWrites`, `createWrites`, `placeWrites`, `pointsWrites`, `settingsWrites`, `sprintWrites`, and
  `boardDeletes` in `board-sync.ts` share one mutation scope per organization (`placeScope`,
  whatever the spelling of its name), so the writes reach the server one at a time in the order
  made. `orgQueue` reads from the mutation cache the settings saves and sprint writes on their way,
  and the moves, new issues, placements, estimates, and sprint deletions, of which the cache keeps
  each one that ended, and how, until no write of the organization is pending (`KEPT_WRITES`),
  however long a write waits; `syncBoardsWithWrites` then lets them go. Undo and its Retry start
  only once no write is pending (`undoWhenSaved`). After a move that Forgejo
  applied in part, `moveWrites` reads again, before the next write, each cached board and plan that
  a page shows or that a write on its way was made on (`readBoardsAgain`), and so do `placeWrites`,
  `pointsWrites`, and `sprintWrites` after a write that may have been saved (`failedRequestAs`,
  `readAgainUnlessNotSaved`). A read that fails leaves its board or plan as it was, and the queue
  goes on. The others read themselves when a page shows them.
- `src/client/board/move-notices.ts` owns what the board says about a move that is saved or not, and
  `card-notices.tsx` shows it as a toast.
- `src/client/board/composer.ts` owns the new-issue composer's state that outlives the board page:
  the titles typed, by board and column (`composerTitles`), which also take once a title a tab kept
  by organization and column before drafts named their board (`columnDraftKey`), the notices of new
  issues that failed (`createFailedNotice`, `keepCreateFailure`), and Edit, which takes the member
  back to the board a failed new issue was made on and opens that column's composer with its title
  and the repository it went to (`ComposerRequest`, `askComposer`, `takeComposerRequest`,
  `editOnBoard`), or says why it cannot (`afterCreateFailure`). The composer then asks for a
  repository when the board no longer takes that one, whatever another composer remembers.
  `useComposer` in `src/client/board/use-composer.tsx` holds the rest for `BoardPage`: the open
  column, the chosen and remembered repository, and the create mutation.
- `src/client/board/page-parts.tsx` holds what the board and the Plan page share around their
  contents: the notices, the empty and missing states, the options menu, `useNow`, and
  `useOnline`. `BoardSwitcher` takes the view its links open, so switching boards stays on the
  page.
- `src/client/board/use-held-board.ts` wires the hold into `BoardPage`. The board may show a held
  board, so writes build from the projection (`orgViews`). Only a move's `fromColumn` comes from
  the shown board, so the server refuses a move made on a stale layout.
- `src/client/board/BoardColumns.tsx` runs card and column drags in one `DndContext`, because the
  cards' context must wrap every column. Each kind's collisions, keyboard moves, announcements,
  drag-over, drop, and overlay are its entry in a `Record<DragKind, DragBehaviour>`. While a card
  is held, the columns are not drop targets. Each column's sorting strategy opens the gap at
  `landingSlot`, not at the pointer. The dividers are sortable items that collisions and keyboard
  moves skip. A new issue on its way is a card that nothing opens or drags.
- `src/client/plan/plan-view.ts` owns the Plan page's pure logic: its lists (`planLists`: the
  board's sprints, the backlog, New, and how many issues are in other boards' sprints), how many
  issues a sprint holds, or null while the page cannot count those it leaves out (`sprintIssues`), a
  drop's place and neighbours (`dropIndex`, `dropNeighbours`, `dropPlace`, `resolvePlace`), where a
  drop with a neighbour on one side only names the end of its list, since the page hides no issue
  beyond it, the menu's moves to another list (`moveTargets`, `moveEnd`), a sprint's days, days
  left, and progress from an injected today (`dayRange`, `daysLeftLabel`, `sprintProgress`), the
  add dialog's defaults and checks (`nextSprintDraft`, `sprintDraftErrors`), whether Start asks
  first (`startsLater`), what a sprint write that was not saved says and whether it offers Retry
  (`sprintFailedNotice`, `unconfirmedAdd`), also of another add of a sprint the plan lists
  (`listedForAnotherAdd`), and what a saved deletion says (`sprintDeletedNotice`,
  from the issues its answer returned, and of those of a lost answer nothing), what `?item=` names
  (`findPlanPreview`), the estimate
  picker's rules (`COMMON_POINTS`, `parsePoints`, `pointsStep`), and what a screen reader hears of
  an estimate (`estimateSaid`), which the page says from the estimate's outcome in that issue's
  preview, so the picker and Retry alike are heard, and of a saved one only while the issue shows
  its points; `PlanPage` keeps that news by issue beside `failedEstimates`, since a notice's Retry
  outlives the page that showed it.
  `PlanProperties` in `src/client/plan/PlanProperties.tsx` is the plan's own properties in an
  issue's preview: its sprint and its estimate. `PlanSection.tsx` is a list's frame and drop target,
  `SprintSection.tsx` a sprint's header, menu, progress, and empty state, the New sprint button,
  and the sprints a plan with no issues to list still shows (`BoardSprints`), and
  `SprintDialog.tsx` the add, edit, start, and delete dialogs. `useSprintWrites` in
  `src/client/plan/use-sprint-writes.tsx` holds the rest for `PlanPage`: the sprint mutation, its
  notices, the dialogs' state, the fields of an add that failed on its way, which the board's next
  add dialog starts from until the member adds or cancels or a read of the plan shows that add
  saved, the notices of sprint writes whose answer was lost, each of which goes once a read of the
  plan shows it saved: the add's sprint listed, the started one active, the saved one changed, the
  deleted one not (`savedAsRead`), and none shows when the read made before the write ended shows
  it so already, and where focus goes once a sprint write shows. An add's sprint is one with its
  name and days that the page did not know when the member made the add (`known`) and that no
  other add of the member's was saved as (`addedAs`): the page keeps, by board, the ids of the
  sprints the member's adds were saved as, each entered as the server answers an add or a read
  shows one saved (`settledAsRead`), so a sprint settles at most one add. An add of the same name
  and days takes away the warning of an add whose answer was lost (`addsAgain`). The worker
  tsconfig includes the client's pure modules so tests can import them.
- `src/client/issue/IssuePanel.tsx` is the shared issue panel: the frame, the description and
  comments, the comment box, and the pull requests that reference an issue. The board's `CardPanel`
  composes it with the status menu, the pickers, and previous and next; the dashboard's
  `DashboardPanel` composes it with read-only properties and Mark read; the Epics page's `EpicPanel`
  composes it with read-only properties, Part of, and Open on board; the Plan page's `PlanPanel`
  composes it with the issue's place in the plan, Add to backlog, its estimate (`PlanProperties`),
  read-only properties, and Open on board. All four read the same `issue-detail` and `issue-pulls`
  queries and keep the same comment draft.
- `useIssuePreview` in `src/client/issue/use-issue-preview.tsx` owns the preview that `?item=`
  names on the dashboard, the Plan page, and the Epics page: the address, the history entry, the
  preview it holds when a refresh no longer lists the issue, the notice for an address the page
  does not list, `O` and `Escape`, and where focus returns. Its pure rules, `focusAfterPreview`
  among them, are in `src/client/issue/preview.ts`. Rows open a preview through `previewLink`,
  inside elements marked with `previewSection`. A page gives the hook its finder, whether its
  read is current, its miss notice, the section a preview without an opener belongs to, its
  panel, and its own keys for the shortcut list. The board keeps its own `?card=` history.
- `src/client/dashboard-preview.ts` owns the dashboard's side of the preview: `findPreview` finds
  what `?item=` names in the loaded sections, `notificationRef` decides which notifications open
  a preview, and `notificationState` says whether Mark read applies. `findEpicPreview`,
  `epicPreviewMiss`, and `epicPreviewHome` in `src/client/epics/epics-view.ts` are the Epics
  page's side. `PanelIssue` and `panelIssue` live in `src/client/issue/panel-issue.ts`, so the
  worker tsconfig can compile these modules for tests without React.
- `src/client/scope/` owns the organization scope of the org-level views: `ORG_VIEWS` in
  `views.ts` lists them with their routes, `orgViewHref` builds every link to a view,
  `useRepoSelection` owns the `?repos=` of insights and epics, `remembered.ts` owns the remembered
  repositories, last board, and last organization, and `ScopeBar` is the heading of insights and
  epics. The board's header composes the same `OrgSwitcher` with `BoardSwitcher`. A view added to
  `ORG_VIEWS` appears in the header, and `ORG_VIEW_PAGES` in `src/client/App.tsx` then requires
  its page.
- `browserStorage` in `src/client/stored-data.ts` reads and writes what the board and the scope keep
  in the page's storage: drafts, remembered repositories and boards, and collapsed columns. A storage
  that is missing or refuses answers null and keeps nothing.
- `src/client/theme.ts` owns the light, dark, and system theme. `public/theme-init.js` applies
  it before first paint with the same storage key. Chart colors are the `--chart-*` properties
  in `src/client/styles.css`.
- `buildInsights` in `src/worker/insights.ts` computes every insights aggregate from decoded
  Forgejo data, with no Effect services; `src/worker/load-insights.ts` only reads. The client's
  charts in `src/client/charts/` are hand-built SVG and color from the `--chart-*` tokens.
- `src/shared/api.ts` holds the API payload schemas. The client decodes responses with them.
  `failedRequestAs` in `src/client/api.ts` takes a plan or sprint write's failure as not saved
  only for a refusal below 500. Any other failure, Tabulo's own errors of 500 and above among
  them, may follow a saved write, since a gateway can answer any status and body after a save.
- Deployment values (hosts, the OAuth client ID, the D1 `database_id`) go in the gitignored
  `wrangler.deploy.jsonc`, never in `wrangler.jsonc`, which is the public template.
  `vite.config.ts` merges it into the build.
- Imports use explicit `.ts` extensions so `scripts/` runs under Node without a build step.
