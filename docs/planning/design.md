# Tabulo planning layer: backlog, sprints, and explicit epics

The goal is a lightweight project management loop on top of Forgejo: triage new issues, rank the
backlog, plan a sprint, work it on the board, close it and roll its open issues over, and see
progress. Forgejo keeps the work. Tabulo keeps the plan in D1.

The design in one paragraph: one table row per planned issue (`issue_plans`) holds the issue's
rank in the organization's one order, its estimate, its sprint, and its epic. The backlog, the
sprints, and the board's columns all show that order, so card order is the plan's rank and
`card_ranks` goes away. The row names the
issue by its repository's Forgejo id and the issue number. Sprints belong to a board, and an
issue without a row is New, which is the triage list. A closed sprint keeps the issues it
finished and stores their count and points, which gives the team its velocity. Epics become
Tabulo records; the current detector runs once as an importer and is then deleted. Every
invariant is a constraint or one conditional statement, checked by `sql/checks.sql` against the
exact statement text the stores run (`sql/statements/*.sql`). Every new read seeks an index or a
primary key and reads only rows for what is on screen.

This document is the design of milestone 5 (Plans). It is not the contract: `docs/spec.md` is.
Each issue in section 7 moves the spec text it implements from section 1 into `docs/spec.md`,
and the last issue deletes this folder.

Files beside this one:

- `sql/schema.sql` is `migrations/0005_plans.sql` with `migrations/0006_list_changes.sql`, which
  adds `issue_plans.list_changes`.
- `sql/statements/*.sql` is the SQL of `PlanStore` and the changed `BoardStore.remove`, one
  statement per file. An implementer copies them into the stores.
- `sql/checks.sql` exercises every invariant through those statements. `sql/run-checks.sh` runs
  it with `sqlite3` and foreign keys on, then fails if any statement reads all of a stored table or
  index:

  ```sh
  docs/planning/sql/run-checks.sh
  ```

Section 9 says how this design was chosen and what it rejected.

## 1. Spec changes

Replacement text for `docs/spec.md`. Section 7 says which issue lands which part.

### 1.1 Opening paragraph

> Tabulo is a lightweight project management tool for [Forgejo](https://forgejo.org). It gives a
> team a personal dashboard, boards, a backlog with sprints, and epics on top of Forgejo issues
> and pull requests. Forgejo keeps the issues; Tabulo keeps only the plan, which Forgejo has no
> place for.

### 1.2 Users

Replace the second bullet:

> - **Leads and product owners** want a board across repositories, a ranked backlog, sprints,
>   and the progress of epics.

### 1.3 Principles

Replace principles 1 and 3:

> 1. **Forgejo owns the work, Tabulo owns the plan.** An issue's title, description, state,
>    status column, assignees, labels, milestone, and comments live in Forgejo, and Tabulo never
>    copies them into its database. Epics, sprints, the backlog order, and estimates live in
>    Tabulo's database. An epic's title and a sprint's name are written in Tabulo and belong to
>    the organization: everyone who can see the organization reads them, as they read a board's
>    name. Removing Tabulo loses the plan, which orders the board's cards too, and boards.
>
> 3. **Instance specifics are configuration.** The Forgejo URL and the column labels are
>    settings. The code contains no organization names.

Until the epic parser is deleted (#29), principle 3 keeps "and epic marker".

### 1.4 Views table

> | View | Milestone | Contents |
> |---|---|---|
> | Board | 2, 4, 5 | Shared boards per organization, each with its own repositories, column order, and hidden columns. Columns come from exclusive scoped labels. A card drag changes the issue's status label or closes or reopens it. While the board has an active sprint, it shows that sprint. |
> | Plan | 5 | A board's new issues, ranked backlog, and sprints, with estimates. |
> | Epics | 3, 5 | The organization's epics, each with its issues and progress. |

The paragraph below the table changes its first two sentences:

> The board, plan, insights, and epics are views of one organization. Insights share its chosen
> repositories, which the address holds in `?repos=a,b`. A board stores its own repositories, so
> everyone who opens it or its plan sees the same issues.

### 1.5 Data rules

Replace **Card order** and **Epics**, and add three rules after **Boards**:

> - **Order.** Forgejo has no rank field, so Tabulo keeps one order of the organization's planned
>   issues. The board's columns, the backlog, and each sprint show their issues in that order:
>   planned issues by rank, then issues without a plan, most recently created first. The order
>   belongs to the organization, so everyone sees the same order on every board and page.
> - **Plans.** The plan of an issue is its place in the backlog order, its sprint, its estimate,
>   and its epic. Plans belong to the organization, so an issue has one plan whichever boards
>   show it. Tabulo names an issue in a plan by its repository's Forgejo id and its number, so a
>   rename or a transfer of the repository keeps the plan. Pull requests have no plan.
> - **Backlog.** An open issue without a plan is New. An open issue with a plan is in its sprint
>   while that sprint is planned or active, whichever board it belongs to, and in the backlog
>   otherwise.
> - **Sprints.** A sprint belongs to one board. A board has at most one active sprint. An issue
>   is done when Forgejo has it closed.
> - **Epics.** An epic is a Tabulo record of one organization: a title, open or closed, and its
>   issues. An issue belongs to at most one epic. Epics do not nest.

### 1.6 Architecture

> - D1 (SQLite) stores sessions, boards, and plans, and caches later. …

### 1.7 Board section additions

Add to **Boards**: "A board with a planned or active sprint cannot be deleted." Change the
sentence "Deleting a board deletes only the board; the card order stays." to "Deleting a board
deletes the board and its closed sprints; the plan stays."

Add to **Card column**: "A closed issue of the board's active sprint that was closed on or after
the sprint's first day (UTC) is in Done too, so the sprint's finished work stays on its board. The
board reads closed issues back to the earlier of the Done window's start and the sprint's first
day, and never more than 90 days back, so a sprint with a wrong year does not make every board
read list a year of closed issues."

Replace the **Card order** bullet:

> - **Card order.** A column shows its cards in the organization's one order (**Order** in the
>   data rules): planned cards by rank, compared by code unit and then by key, then cards without
>   a plan, most recently created first. Dragging a card places it in that order, as the Plan page
>   does, so a card without a plan gets one and leaves New. A drop among the cards without a plan
>   lands directly after the column's last planned card, because cards without a plan have no
>   place to drop between. Two moves that land in the same gap at the same moment can store equal
>   ranks; the key then orders them the same way for everyone. Ranks span repositories that
>   different users can read, so the ranks a user sees can show that cards they cannot read lie
>   between two of theirs, though never which issues those are.

Delete the paragraph that begins "Before it answers, it stores ranks in one D1 batch" with its
three bullets, and replace "Cards in hidden columns are ranked like the others, then left out of
the answer, so hiding a column never deletes a rank." with "A board read writes nothing, and
hiding a column changes no plan."

`POST /api/board/move` takes `{ org, board, repo, number, fromColumn, toColumn, place }`: `board`
names the board the move was made on, and `place` is `Between` (the planned cards shown directly
above and below the drop, either null but not both), `End` (`top` or `bottom` of the column's
planned cards, which the server finds; a drop among the cards without a plan sends the bottom), or
`Rank` (Undo). The server opens the board first: 404 `board_not_found` for an unknown board, 403 for
a non-member. It answers 409 `off_board` when the board does not read the card's repository and 409
`column_hidden` when it hides `toColumn`, naming what the board no longer shows. Step 2 answers 409
`board_changed` "if `afterKey` or `beforeKey` has no plan, is not in the destination column, or
names an issue the user cannot read". For an end, the server reads the board's repositories as
`GET /api/board` does and takes the first or last planned card it shows in the column, leaving out
the moved card; a repository whose listing fails or is cut short answers 503 `board_read_failed`.
Step 4 becomes: "Stores the moved card's rank by the **Order** rule of the plan, directly after
`afterKey` or the bottom card and before the next larger rank in the organization, or directly
before `beforeKey` or the top card, and keeps its sprint, points, and epic. A rank puts the card
where it sorts among the other plans. Cards the user cannot see keep their places. If D1 fails or
refuses the placement here, after the Forgejo write, it answers 200 with `orderSaved: false`." Every
check comes before the first write. The answer gains `was`, the column and rank the card had, which
Undo sends back.

`POST /api/board/issues` takes `{ org, board, repo, title, column }`. Before it creates anything, it
opens the board as a move does (404, 403, 409 `off_board` or `column_hidden`) and reads the column's
top on that board, answering 503 `board_read_failed` when a repository's listing fails. Step 4
becomes: "Gives the new issue a plan ranked directly before the column's first planned card on the
board, so it shows first in its column. When the column has none, or when Forgejo placed the created
issue in another column than `column`, as when it drops the status label, it ranks after every other
plan. If D1 fails here, it answers 200 with `orderSaved: false`." In the card edits, "with its
stored rank or the rank a board read would give it" becomes "with its plan". `BoardCard` loses
`rank` and gains `plan`.

Add a bullet after **Card order**:

> - **Sprint.** While the board has an active sprint, it shows only that sprint's issues, unless
>   the address has `sprint=all`. The filter bar switches between the two. The header names the
>   sprint, its days left, and its done and total points. A new issue made from the board while it
>   shows the sprint joins the sprint.

Add to the endpoint description of `GET /api/board`: "`sprint` is the board's active sprint or
null." Change `POST /api/board/issues`: "It takes an optional `sprint`. With it, the new issue's
plan is in that sprint, at the rank step 4 gives. When the sprint closed or holds 200 issues
meanwhile, the new issue gets a backlog plan at that rank, and the answer has `orderSaved: true`
and `planSaved: false`. It answers 400 and creates nothing when `sprint` belongs to a board that
does not list `repo`."

### 1.8 New section: Plan (after Board)

> ### Plan
>
> A board's plan is its New issues, its backlog, and its sprints. The Plan page lists the open
> issues of the board's repositories, whatever columns the board hides, and the closed issues of
> its planned and active sprints that the board lists, read back to the active sprint's first day
> and never more than 90 days. An issue in another board's sprint is in
> none of its lists, and the page says how many there are.
>
> - **New.** An open issue without a plan is New, most recently created first. Placing it here
>   or on a board, estimating it, adding it to an epic, or creating it on a board gives it a plan.
>   Nothing returns an issue to New.
> - **Order.** Every plan has a rank. Ranks are compared by code unit, then by card key. One
>   order spans the organization's backlog, sprints, and board columns, and each list shows its
>   issues in that order. Placing an issue gives it a rank directly after the issue shown above
>   the drop and before the next larger rank in the organization, so issues the user cannot see
>   keep their places. With no issue above, it ranks directly before the issue below and after the
>   next smaller rank. An estimate, an epic, or a new issue gives an issue without a plan a rank
>   after every other.
> - **Sprints.** A sprint has a name of 1 to 60 characters, a first and a last day as
>   `YYYY-MM-DD` with the last not before the first, and a state: planned, active, or closed. A
>   board has at most 20 planned or active sprints and at most one active sprint. A sprint holds
>   at most 200 issues, and takes only issues of its board's repositories. An issue whose
>   repository later leaves the board stays in the sprint, counts in `unlisted`, rolls over with
>   the others at a close, and shows again when the repository is back on the board. On an
>   unchanged default board of an organization with more than 20 repositories, which lists none, a
>   sprint can be added but takes no issues. Starting a sprint changes no dates. Days left count
>   from the browser's date. A closed sprint cannot change, start again, take issues, or be
>   deleted. Deleting a planned or active sprint returns its issues to the backlog.
> - **Closing.** Closing moves every issue the sprint did not finish to a planned sprint of the
>   same board or to the backlog, as the closer chooses, stores the sprint's totals (**History**),
>   and then takes the finished issues out of the sprint, so no plan names a closed sprint. A
>   finished issue keeps its rank and is Done because Forgejo has it closed. Tabulo reads
>   the open issues of the board's repositories as the closer, as the board does. An issue
>   finished when its repository was read to its end and the listing does not hold it. Every
>   other issue moves on, including one of a repository the board does not list or the closer
>   cannot read, because Tabulo cannot show that it is closed. A moved issue keeps its rank.
> - **History.** Closing stores the number of issues the sprint finished and the sum of their
>   points. Reopening, estimating, or planning those issues again later does not change it.
>   Deleting its board deletes it. The Plan page shows the board's latest closed
>   sprints with these totals, so a team sees its velocity.
> - **Estimates.** An estimate is a whole number of points from 0 to 100, or none. A sprint's
>   progress counts its listed issues and their points, done and in all, and the listed issues
>   without an estimate.
> - **Who plans.** Anyone who can see the organization in Forgejo can read its plans. Only its
>   members, as `/user/orgs` lists them for the user's token, can change them. A plan write reads
>   the issue as the user first, so a user plans only issues they can read.
> - **Address.** `/plan/<org>` opens the default board's plan and `/plan/<org>/<id>` another
>   board's. `item=<owner>/<repo>#<number>` opens the issue's preview, as on the dashboard, with
>   the issue's sprint, estimate, and epic beside its description.
>
> | Endpoint | Result |
> |---|---|
> | `GET /api/plan?org=&board=` | The board's plan: `board`, `viewerCanArrange`, `columns`, `sprints` (planned and active), `items`, `unlisted`, and `failedRepos`. |
> | `GET /api/sprints?org=&board=` | `{ sprints, closed }`: the board's planned and active sprints, the active one first and the others by first day, and its 12 latest closed sprints, latest first day first. |
> | `POST /api/sprints` | Adds a planned sprint and answers with `{ sprint }`. |
> | `POST /api/sprints/update` | Renames or redates a sprint and answers with `{ sprint }`. |
> | `POST /api/sprints/start` | Starts a planned sprint and answers with `{ sprint }`. |
> | `POST /api/sprints/close` | Closes the active sprint and answers with `{ sprint, rolledOver, kept }`. |
> | `POST /api/sprints/delete` | Deletes a sprint and answers with `{}`. |
> | `POST /api/plan/place` | Puts an issue in the backlog or a sprint, at a place in the order, and answers with `{ key, repoId, number, plan }`. |
> | `POST /api/plan/points` | Sets or clears an issue's estimate and answers with `{ key, repoId, number, plan }`. |
>
> A sprint in an answer is `{ id, board, name, startsOn, endsOn, state, version, done }`, where
> `done` is `{ issues, points }` for a closed sprint and null otherwise. A plan is
> `{ rank, sprint, points, epic }`, where `sprint` is the id of the planned or active sprint the
> issue is in, or null in the backlog, also after its sprint closed, and `epic` is
> `{ id, title }` or null. An item is a card without `rank`, with its `plan` or null. `unlisted`
> counts, by sprint id, the issues of each planned or active sprint that `items` leaves out:
> closed before the board's Done window and the sprint's start, in a repository the board does
> not list, or in one the user cannot read. It names none of them.
>
> `GET /api/plan` answers 404 when Forgejo does not show the organization to the user, and 404
> with the code `board_not_found` when the organization has no such board. It reads the board's
> repositories as `GET /api/board` does and answers `failedRepos` the same way. It writes
> nothing.
>
> `POST /api/sprints` takes `{ org, board, name, startsOn, endsOn }`.
> `POST /api/sprints/update` takes `{ org, sprint, version, name, startsOn, endsOn }`.
> `POST /api/sprints/start` and `POST /api/sprints/delete` take `{ org, sprint, version }`.
> `POST /api/sprints/close` takes `{ org, sprint, version, rollover }`, where `rollover` is a
> planned sprint's id or null for the backlog. The server:
>
> 1. Answers 400 to an invalid name or day and to a last day before the first.
> 2. Answers 403 unless the user is a member of the organization, and 404 with the code
>    `board_not_found` or `sprint_not_found` when the organization has no such board or sprint.
> 3. Answers 409 with the code `plan_changed` and changes nothing when `version` is not the
>    sprint's version, when it starts a sprint while the board has an active one, when the sprint
>    is not in the state the request needs (planned to start, active to close, not closed to
>    update or delete), or when `rollover` is not a planned sprint of the same board, whatever the
>    sprint's issues are. A new sprint starts at
>    version 1, and every change adds 1.
> 4. Answers 400 to a 21st planned or active sprint of a board, and to a close that would leave
>    `rollover` with more than 200 issues.
> 5. To close, reads the open issues of the board's repositories as the closer. It changes
>    nothing and answers 502 when one fails to load for a reason other than access, and 503 when
>    a listing needs more than 100 pages, because it cannot tell which issues are closed. A
>    repository the closer cannot read is no error; its issues move on. `rolledOver` counts the
>    issues it moved and `kept` the issues it left in the closed sprint, which are the sprint's
>    `done.issues`.
>
> `POST /api/boards/delete` answers 409 with the code `board_has_sprints` and changes nothing when
> the board has a planned or active sprint.
>
> `POST /api/plan/place` takes `{ org, board, repo, number, from, toSprint, place }`.
> `board` is the board whose plan the placement was made on. `from` names every list the issue may
> be in, as 1 to 128 pairs `{ sprint, listChanges }`: a planned or active sprint, or null for the
> backlog and New, and the issue's count of list changes there. `toSprint` is a planned
> or active sprint of the organization, or null for the backlog. `place` is `Between`, the card
> keys of the issues shown directly above and below the drop in the target list, either null but
> not both, or `End`, the `top` or `bottom` of the target list on the board's plan, which the
> server finds. The server:
>
> 1. Answers 400 to an invalid key or place or a pull request, 404 `board_not_found` for an
>    unknown board, and 403 unless the user is a member of the organization or when the
>    repository is archived. Forgejo answers 404 for an issue the user cannot read. It answers
>    409 `off_board` when the board does not read the issue's repository.
> 2. Answers 409 with the code `plan_changed` and changes nothing when the issue is in none of
>    the lists `from` names at its count, when `afterKey` or `beforeKey` names an issue that is
>    not in the target list or that the user cannot read, when `beforeKey` sorts before
>    `afterKey`, or when `toSprint` is closed or gone. A neighbour the user cannot read answers as
>    one that is not in the list, so the answer does not tell which issues the user cannot read
>    exist.
> 3. Answers 400 when `toSprint` belongs to a board that does not list the issue's repository,
>    and when `toSprint` holds 200 other issues.
> 4. For an end, reads the board's repositories as `GET /api/plan` does and takes the first or
>    last issue of the target list, leaving out the placed issue; a repository whose listing
>    fails or is cut short answers 503 `board_read_failed`. Then stores the plan with the rank
>    the **Order** rule gives. An end of an empty list keeps the issue's rank, or ranks it after
>    every other when it had no plan.
>
> `POST /api/plan/points` takes `{ org, repo, number, repoId, points }`, where `points` is a whole
> number from 0 to 100, or null to clear the estimate. Clearing the estimate of an issue without a
> plan changes nothing and answers `plan: null`, so the issue stays New. It answers as
> `POST /api/plan/place` does to an invalid key, a pull request, a non-member, an archived
> repository, and an issue the user cannot read.

### 1.9 Epics section (replaces the whole current section)

> ### Epics
>
> An epic is a Tabulo record of one organization: a title of 1 to 255 characters, with no space at
> either end, no NUL character, and no lone surrogate, open or closed, and its issues. An issue
> belongs to at most one epic, an epic holds at most 200 issues, and an organization has at most 100
> open epics. An epic is not an issue, so epics do not nest. An epic imported from a labeled issue
> names that issue, which describes it; only the import sets this link. That issue is not one of its
> issues unless it is added, and an issue describes at most one epic. An epic's title belongs to the
> organization: everyone who can see the organization reads it, also when it was copied from an
> issue they cannot read.
>
> - **Membership.** Only members of the organization add epics, change them, or change their
>   issues. Adding an issue to an epic moves it out of any other. A closed epic takes no issues.
>   Closing an epic changes none of its issues. Deleting an epic removes it from its issues and
>   keeps their other plans.
> - **Progress.** An epic's issues are in the column `boardLayout` gives them with the default
>   board's columns, hidden ones included, and every closed issue is Done. Progress reports
>   `total`, `done`, `byColumn`, and `points` as `{ total, done }`, the sums of the estimates. An
>   issue the user cannot read is `{ _tag: "Unavailable" }`, without its repository or number; it
>   counts in `total` and in no column.
> - **Reads.** The endpoint reads the organization's open epics and those closed within
>   `BOARD_DONE_DAYS` and their issues from D1, then the organization's labels and repositories.
>   For the 20 repositories that hold the most of these issues, it reads the open issues and the
>   issues closed within `BOARD_DONE_DAYS`. It reads every other issue on its own, at most four at
>   once and 200 per request, the issues that describe the shown epics included. A repository
>   that the organization's listing does not show is read
>   by its id, so an issue of a transferred repository still shows when the user can read it. The
>   reads share the 800-page budget, labels first. Issues that are not read count in
>   `incomplete.children`.
> - **Display.** Each epic shows its title, state, progress segments and legend, completion
>   percentage, points, and an expandable list of its issues in plan order. Search (`q`), state
>   (`state`), and sort (`sort`: `updated`, `progress`, `issues`) live in the address. The summary
>   covers the shown epics and marks open epics that have issues but none done as at risk. The
>   client refreshes every minute.
> - **Preview.** A plain click on an issue of an epic, or on the issue that describes an epic,
>   opens a preview as on the dashboard, and the address names it as `item=`. The preview shows the
>   issue's column, assignees, labels, estimate, and **Epic**, the epic it belongs to. **Open on
>   board** works as before.
>
> | Endpoint | Result |
> |---|---|
> | `GET /api/epics?org=` | `{ org, columns, epics, failedRepos, incomplete }`, with `incomplete` as `{ children }`. |
> | `GET /api/epics/open?org=` | `{ epics }`, the open epics as `{ id, title }` by title, case and accents aside, then by id, for pickers. |
> | `POST /api/epics` | Adds an open epic and answers with `{ epic }`. |
> | `POST /api/epics/update` | Renames, closes, or reopens an epic and answers with `{ epic }`. |
> | `POST /api/epics/delete` | Deletes an epic and answers with `{}`. |
> | `POST /api/plan/epic` | Adds an issue to an epic, or removes it with `epic: null`, and answers with `{ key, repoId, number, plan }`. |
>
> An epic in `GET /api/epics` is `{ id, title, state, version, updatedAt, issue, progress,
> issues }`. `issue` is null, `{ _tag: "Issue", key, repo, number, url }`, or
> `{ _tag: "Unavailable" }`. The epic writes answer `{ epic }` as `{ id, title, state, version }`.
> `POST /api/epics` takes `{ org, title }`. `POST /api/epics/update` takes
> `{ org, epic, version, title, state }` and keeps the link. `POST /api/epics/delete` takes
> `{ org, epic, version }`. `POST /api/plan/epic` takes `{ org, repo, number, repoId, epic }`, where
> `repoId` is the Forgejo id of the repository the member saw the issue in (409 with the code
> `issue_replaced` when another repository has its name now); removing the epic of an issue without
> a plan changes nothing and answers `plan: null`. The server answers 400 to an invalid title, 403
> to a non-member, 404 with the code `epic_not_found` for an epic the organization does not have,
> and 409 with the code `plan_changed` to a stale version and to adding an issue to a closed epic.
> It answers 400 to a 101st open epic, to reopening one when 100 are open, and to a 201st issue of
> an epic.

### 1.10 Importing parsed epics (temporary; #29 deletes it)

> ### Importing parsed epics
>
> Before epics were records, an epic was an issue with the `EPIC_LABEL` label, and Tabulo found
> its children in descriptions and timelines. `POST /api/epics/import` takes
> `{ org, repos, dryRun }`, 1 to 20 repository names, and runs that detector once as the user, a
> member, over those repositories. The rules below say what the detector finds.
>
> - With `dryRun: true` it writes nothing and answers `{ preview, unread }`: each epic it would
>   add as `{ title, private }`, where `private` says that the epic's issue is in a private
>   repository, and how many children it would skip unread. The import copies each title into
>   Tabulo, where everyone who can see the organization reads it, so the page shows the preview
>   and says so before the member imports.
> - A requested repository that does not exist, that the user cannot read, or that moved to
>   another organization answers 400 `repos_unavailable`, naming it as the member sent it: a
>   retry cannot change that, and a moved repository's short references would name issues of the
>   wrong organization. Every answer of a requested repository must name the organization: the
>   repository, each page of its listings, and its read after the detector (below). The 400 comes
>   before any 503 of the same import, by the answers the import holds: a listing whose later page
>   fails drops its earlier pages, so a move that only they showed answers 503, and the next run
>   400. Nothing is written.
> - Each epic it finds, open or closed within `BOARD_DONE_DAYS`, becomes an epic with the issue's
>   title, state, and closing time, describing that issue. An epic that already describes the
>   issue is kept, so the import can run again, for example over other repositories.
> - An epic takes the issue's title as the epic title rule takes it. Otherwise the title loses
>   its NUL characters, has each lone surrogate replaced by U+FFFD, is trimmed, and keeps its
>   first 255 characters, trimmed again; a title left empty becomes the issue's
>   `owner/repo#number`. The dry run shows the title the import stores.
> - Each child issue joins the epic. A child that several epics list joins the open one that was
>   updated last, and only that one. A child that already has an epic keeps it, and a child a
>   member removed from an imported epic joins it again when the import runs again. A child in
>   another organization's repository, whether the epic names it there, its repository moved
>   there, or it names the epic from there, joins the importing organization's plan by its
>   repository's id; the importing organization's boards do not show it. Pull requests leave
>   their epics, and children the user cannot read are skipped as unavailable. A new plan goes to
>   the end of the backlog.
> - The detector looks up at most 200 children that no listing or timeline holds, such as issues
>   closed before `BOARD_DONE_DAYS`. The import looks up the rest itself, from the pages left of
>   the request's 800, and skips the children no page is left for as unread. A reference no issue
>   can have, such as `#12345678901`, is unavailable. The import spends no lookup or page on it,
>   though among the detector's 200 the detector still looks it up once.
> - It names each epic and child by the repository Forgejo answered it with, so a child named by
>   its repository's old name joins the issue it names now. Every repository path it reads by,
>   ignoring case, must name one repository in all its answers: each requested repository's
>   listings, each epic's timeline and its referrers, and each child it looks up. A timeline does
>   not say which repository answered it, so the import reads each epic's repository once more
>   after the detector, outside the 800 pages, as each repository's own read is. When a path
>   names two repositories, a name passed to another repository while the import read, and it
>   writes nothing and answers 503 `import_incomplete`. A name that leaves its repository and
>   returns to it between two of those reads looks to the import like a name that never moved,
>   since Forgejo reads a timeline only by name. The import then takes the other repository's
>   timeline for the epic's. It answers 503 `import_incomplete` too when a read fails, or a
>   listing or timeline is cut short.
> - It writes nothing when the new open epics would pass 100, and adds children to an epic, in
>   the order above, only until it holds 200.
> - The answer is `{ epics, issues, skipped }`: the epics and issues it added, and the children it
>   skipped as `{ pulls, unavailable, unread, claimed, full }`. `claimed` counts children another
>   epic holds, and `full` children that hold no epic because the epic they join holds 200. A
>   child counts once for each epic that lists it and does not hold it.
>
> (The current **Children**, **Listed children**, **References**, **Linked children**, and the
> detector's **Reads** and **Page budget** bullets move here unchanged.)

### 1.11 Other sections

- **Keyboard shortcuts:** "`g` followed within a second by `d`, `b`, `p`, `i`, or `e` goes to the
  dashboard, board, plan, insights, or epics".
- **Configuration:** #29 deletes the `EPIC_LABEL` row.
- **Milestones:** add "5. **Plans.** Backlog, sprints, estimates, and epics as records."
- **Non-goals:** add "Custom fields, workflow rules, nested epics, estimation poker, time
  tracking, and roadmap timelines."

## 2. Data model

### 2.1 Migration

`migrations/0005_plans.sql`, with `migrations/0006_list_changes.sql`, is `sql/schema.sql`, which
is the only copy of the SQL; read it there.
It adds three tables:

| Table | One row per | Holds |
|---|---|---|
| `epics` | epic of an organization | title, open or closed, the optional issue that describes it, version |
| `sprints` | sprint of a board | name, first and last day, planned, active, or closed, version, and, once closed, `done_issues` and `done_points` |
| `issue_plans` | planned issue of an organization, `WITHOUT ROWID` | rank, points, sprint, epic, keyed by `(org, repo_id, number)` |

Three tables, one migration. All three land in #20, because `issue_plans` has foreign keys to
both others; `epics` stays empty until #26.

`date(x) IS x` accepts only canonical calendar days: SQLite rewrites `2026-02-30` to `2026-03-02`
and answers NULL for `2026-3-1`, so both fail the CHECK (checks S3). A foreign key with a NULL
column is not checked, so a plan without a sprint or epic needs no parent row. Foreign keys use the
default `NO ACTION`: a sprint or epic that an issue names cannot be deleted, so the store must
clear its issues in the same batch, and forgetting to fails loudly instead of leaving dangling ids.
`ON DELETE SET NULL` was not usable: on a composite key it would also null `org`, which is
`NOT NULL`.

### 2.2 How a plan names an issue

A plan names an issue by `(org, repo_id, number)`: the organization whose plan it is, the
repository's Forgejo id, and the issue number.

- **Renames and transfers.** Forgejo keeps a repository's id when it is renamed or transferred,
  and keeps an issue's number within its repository, so the plan follows the issue. A repository
  deleted and created again under the same name gets a new id, so old plans do not attach to its
  new issue #5, which a text key would do. `checks` cannot see Forgejo, so #21 has an HTTP
  test that renames a repository in the fake Forgejo and reads the same plan.
- **`card_ranks`.** #30 stops reading it, because the plan rank orders the board, and #29 drops
  it. Until then, both tables are read for the cards on screen, each by its own key, with no join
  in SQL; the board read already holds each card's repository (id and name) in memory.
- **The board's existing reads.** The board reads each repository (`GET /repos/{owner}/{repo}`)
  and its issues. Both payloads carry the id; the decoders declare `id` on `ForgejoRepo` and
  `repository.id` on `ForgejoRepoIssue`, which the plan code then reads. The board makes no new
  Forgejo request for plans.
- **Never naming an unreadable repository.** A plan row holds no name at all. A name reaches an
  answer only from a Forgejo read made with the user's token, so an issue the user cannot read
  can only be counted (`unlisted`, `{ _tag: "Unavailable" }`), never named. A text key would
  store names and rely on every reader filtering them.
- **`org` in the key.** Plans are the organization's: sprints and epics are. If a repository
  moves to another organization, the old plan stays with the old organization's history and the
  new organization plans the issue afresh. The composite foreign keys keep a plan's sprint and
  epic in the plan's organization.
- **Not the global issue id.** Forgejo has no endpoint that reads an issue by its global id, and
  no listing filters by ids, so a sprint issue outside the board's listings could not be read.

### 2.3 Invariants

Each row names what enforces it; the ids match the check names that `sql/run-checks.sh` prints.

| Id | Invariant | Enforced by |
|---|---|---|
| P1 | An issue has one plan per organization. | `PRIMARY KEY (org, repo_id, number)` |
| P2 | An issue is in at most one sprint and one epic. | `sprint_id` and `epic_id` are single columns |
| P3 | A plan's sprint and epic belong to the plan's organization. | `FOREIGN KEY (org, sprint_id)` and `(org, epic_id)` to `UNIQUE (org, id)` |
| P4 | A rank is a non-empty base-62 key. | `CHECK` on `rank` |
| P5 | An estimate is a whole number from 0 to 100, or none; ids are whole numbers. | `CHECK` on `points`, `repo_id`, `number` |
| P6 | A placement does not undo a concurrent one: it applies only while the issue is in a list the client names, at the count of list changes it has there. | `plan-place.sql`: the `?6` test in the `SELECT` and in `DO UPDATE ... WHERE` |
| P7 | An issue joins only a planned or active sprint of its organization. | `plan-place.sql` and `plan-create.sql`: `EXISTS (... state <> 'closed')` |
| P8 | A sprint holds at most 200 issues. | `plan-place.sql` and `plan-create.sql` count; `sprint-close-1.sql` count of the target plus the sprint's issues outside `?4` |
| P9 | An issue joins only an open epic of its organization. | `plan-epic.sql`: `EXISTS (... state = 'open')`; `plan-epic-refusal.sql` in the same batch tells a gone, closed, or full epic apart |
| P10 | An epic holds at most 200 issues. | `plan-epic.sql` count of the epic's other issues; `epic-import-2.sql` counts each epic's issues once, then each child it adds, in order, across parts |
| L | Every change of an issue's list adds one to its `list_changes`, and nothing else changes it; no statement deletes a plan. | `plan-place.sql`, `sprint-delete-1.sql`, `sprint-close-1.sql`, `sprint-close-3.sql` add one where `sprint_id` changes; no `DELETE FROM issue_plans` |
| P11 | Clearing an estimate or an epic gives an issue without a plan none; it stays New. | `plan-points.sql`: insert only when the points are not NULL; `plan-points-clear.sql`: an `UPDATE`, which inserts nothing; `plan-epic-clear.sql`: an `UPDATE`, which inserts nothing |
| P12 | A new issue's first plan does not replace a plan saved for it meanwhile. | `plan-create.sql`: `ON CONFLICT ... DO NOTHING` |
| S1 | A sprint's board exists. | `sprint-create.sql`: `default` or `EXISTS` in `boards` |
| S2 | A board has at most 20 planned or active sprints. | `sprint-create.sql` count |
| S3 | A sprint's name has 1 to 60 characters, its days are calendar days, the last not before the first, and its board id is well formed. | `CHECK`s on `sprints` |
| S4 | A sprint is planned, active, or closed, with `closed_at`, `done_issues`, and `done_points` set exactly when closed. The totals are whole numbers from 0. | `CHECK`s on `sprints` |
| S5 | A board has at most one active sprint. | `sprints_active` partial unique index; `sprint-start.sql` `NOT EXISTS` answers it without an error |
| S6 | A sprint goes only planned, active, closed; a closed sprint does not change and is deleted only after its board. | `WHERE state = 'planned'` (start), `'active'` (close), `<> 'closed'` (update, `sprint-delete-1/2.sql`); `board-delete-sprints.sql` (S13) |
| S7 | Sprint writes compare and swap on the version the writer read. | `WHERE version = ?` in update, start, close (statements 1 and 2; statement 3 on `version = ?7 + 1`), and delete |
| S8 | A sprint is deleted only together with clearing its issues. | `NO ACTION` foreign key; `sprint-delete-1/2.sql` in one batch, both guarded by the version and `state <> 'closed'` |
| S9 | Closing moves every issue of the sprint that the closer did not see finished to a planned sprint of the same board or to the backlog, and closes only when none of them is left and the rollover is valid. | `sprint-close-1.sql`: `(repo_id, number) NOT IN (?4)` with the version, rollover, and board guards; `sprint-close-2.sql`: `NOT EXISTS` of a sprint issue outside `?4`, and the same rollover guard (`?3 IS NULL OR` a planned sprint of the same board) |
| S11 | A closed sprint's totals are the issues it kept and the sum of their points, an issue without an estimate counting 0. The write that closes the sprint sets them, and nothing changes them afterwards. | `sprint-close-2.sql`: `(done_issues, done_points) = (SELECT count(*), coalesce(sum(points), 0) ...)`, run after statement 1 and before statement 3 in the same batch; S6 keeps a closed sprint unchanged |
| S10 | A board with a planned or active sprint is not deleted. | `board-delete.sql` `NOT EXISTS` |
| S12 | No issue names a closed sprint: the batch that closes a sprint returns the issues it kept to the backlog after freezing their totals. | `sprint-close-3.sql`, guarded on the sprint being closed at version `?7 + 1`; P7 keeps issues out afterwards |
| S13 | A deleted board's closed sprints are deleted after it; the default board's never are. | `board-delete-sprints.sql`: `state = 'closed'`, `NOT EXISTS` in `boards`, `?2 <> 'default'` |
| E1 | An epic's title has 1 to 255 characters, `closed_at` is set exactly when closed, and a link has both parts. | `CHECK`s on `epics` |
| E2 | An organization has at most 100 open epics. | Counts in `epic-create.sql`, `epic-update.sql` (reopen), `epic-import-1.sql` (all or none, across parts, by every parsed epic in `?5`; `epic-import-2.sql` adds no child unless every parsed epic exists, and `epic-import-preview.sql` tells the refusal) |
| E3 | An issue describes at most one epic of an organization. | `epics_by_issue` partial unique index; `NOT EXISTS` in `epic-import-1.sql`, the only statement that sets a link |
| E4 | Epic writes compare and swap on the version. | `WHERE version = ?` in `epic-rename.sql`, `epic-update.sql`, and `epic-delete-1/2.sql`; `epic-refusal.sql` in the same batch tells a gone epic, another version, and a reopening past 100 apart |
| E5 | An epic is deleted only together with clearing its issues. | `NO ACTION` foreign key; `epic-delete-1/2.sql` in one batch |
| E6 | The import can rerun: it adds only epics no epic describes yet, and an issue keeps an epic it has, its rank, sprint, estimate, and list changes. | `epic-import-1.sql` `NOT EXISTS`; `epic-import-2.sql` `DO UPDATE SET epic_id ... WHERE epic_id IS NULL`, which adds one to the revision |
| E7 | A plan's answer carries its epic's title, so a rename adds one to the revision of each of the epic's plans and writes nothing else of them; no other epic update touches a plan. | `epic-rename.sql`, first in `updateEpic`'s batch, under `epic-update.sql`'s guards and `title <> ?3`, naming the plans through `issue_plans_by_epic` |

Two SQLite facts the counts rely on, both checked: an uncorrelated subquery in an `UPDATE` is
evaluated once, before the first row changes, and `INSERT ... SELECT` that reads its own table
evaluates the whole `SELECT` before it inserts. So "count plus incoming at most 200" sees the
table as it was before the statement (checks S9 and P10 in the import).

Ranks are the one place that reads before it writes: the store reads the neighbouring ranks
(`read-rank-above.sql`, `read-rank-below.sql`, `read-last-rank.sql`) and then writes, and the
import reads the last rank once for all its new plans. That is the
rule card order has always had. A rank ends in a suffix that encodes the issue's repository id
and number (`rankSuffix`), which no other issue's suffix ends, so two placements, or two imports, at once
store different ranks. Equal ranks can still exist; the key orders
them the same way for everyone, and a placement that would need a rank between two equal ranks
answers 409 `plan_changed`. Order is not an invariant; nothing else reads first.

### 2.4 Running the checks

```sh
docs/planning/sql/run-checks.sh
```

It feeds `sqlite3` with `PRAGMA foreign_keys = ON;`, `migrations/0004_boards.sql`, `schema.sql`,
and `checks.sql`, then runs `EXPLAIN QUERY PLAN` on every file in `statements/` and fails when
one scans `boards`, `sprints`, `epics`, or `issue_plans`, or seeks `issue_plans` by `org` alone,
which reads every plan of the organization. The scans it allows are of `json_each`, the list of
issues the worker passes in; `read-last-rank.sql` may seek by `org` because it reads one entry.
The second guard exists because `WITHOUT ROWID` made SQLite prefer a primary key range over the
organization to an index that then needs a lookup. So `points` is the last column of the sprint
and epic indexes, and the delete and close statements name issues by key, which keeps every read
on an index. It also fails when `issue_plans` is read through an index that does not cover the
read, on a parse error or an `Error:` line, and when fewer results are recorded than there are
checks, and it exits 1 on any failure. The run reports 170 checks, 0 failed.

Replacing guards with wrong versions makes checks fail and the script exit 1, so the checks bite:
22 of 23 mutations did (a missing rollover, version, or state guard in the close, a delete
without `state <> 'closed'`, an insert on NULL points, the old epic index, among others). The
one that did not, `read-epic-issues.sql` without `ORDER BY`, cannot fail while the index returns
rank order. #20 runs the same must-fail
statements against the test D1 in workerd, so the constraints are proven on D1 as well.

## 3. Worker

### 3.1 Modules and ownership

| Module | Owns |
|---|---|
| `src/worker/plan-store.ts` (new) | `PlanStore`: the `epics`, `sprints`, and `issue_plans` tables, and every statement in `statements/` except `board-delete.sql`. Nothing else writes these tables. |
| `src/worker/board-store.ts` | `BoardStore.remove` gains the `NOT EXISTS` sprint guard (`board-delete.sql`) and a third refusal, `BoardHasSprints`. Guards may read another store's table; only the owner writes it. |
| `src/worker/board-read.ts` (new, #20) | `readBoardRepos`: the per-repository reads of a board, moved out of `loadBoard` unchanged, so `loadBoard`, `loadPlan`, and `closeSprint` read a board the same way. |
| `src/worker/board.ts` | `boardLayout` stays the only code that decides columns. `loadBoard` sorts each column by the cards' plans and stops writing ranks (#30), then adds the active sprint and the longer closed listing (#25). `refuseArchived` is exported for plan writes. |
| `src/worker/plan.ts` (new) | `loadPlan`, `placeIssue`, `setPoints`, and (#26) `setEpic`. `planTarget` is the one check every plan write makes before it writes. |
| `src/worker/sprints.ts` (new) | The sprint endpoints, like `boards.ts` for boards: membership, validation, and the close flow. |
| `src/worker/epics.ts` | #26 moves today's file to `parsed-epics.ts` and starts this one with epic CRUD; #28 adds the explicit `loadEpics`. |
| `src/worker/epic-import.ts` (#27) | The one-time importer: it runs `loadEpics` through a Forgejo client that keeps each answer's repository id and the repository each path named, looks up the children the detector left, picks each child's epic, and writes through `PlanStore.importEpics`. #29 deletes it with `parsed-epics.ts` and `epic-links.ts`. |
| `src/shared/card-order.ts` | Gains `rankBetween(lower, upper, suffix)` and `rankSuffix(issue)`, the rank the server stores and the client's optimistic placement shows; the client, which knows no repository ids, passes any suffix that does not end in 0. `compareCardOrder` sorts planned cards by rank and key, then cards without a plan newest first, for the board and the plan alike. |
| `src/worker/card-ranks.ts` | #30 deletes it, and #29 drops the `card_ranks` table; `loadBoard`, `moveCard`, and `createCard` read and write the plan through `PlanStore`. |

### 3.2 Types

```ts
// src/worker/plan-store.ts
const RepoIdNumber = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("RepoId"))
export type RepoId = typeof RepoIdNumber.Type
export const SprintIdNumber = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("SprintId"))
export type SprintId = typeof SprintIdNumber.Type
export const EpicIdNumber = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("EpicId"))
export type EpicId = typeof EpicIdNumber.Type

/** An issue as a plan names it. */
export type PlanIssue = { readonly repoId: RepoId; readonly number: number }

export type StoredPlan = {
  readonly rank: string
  readonly sprint: SprintId | null
  readonly points: number | null
  readonly epic: { readonly id: EpicId; readonly title: string } | null
}

export type SprintState = "planned" | "active" | "closed"

export type SprintRecord = {
  readonly id: SprintId
  readonly board: BoardId
  readonly name: string
  /** `YYYY-MM-DD`. */
  readonly startsOn: string
  readonly endsOn: string
  readonly state: SprintState
  readonly version: number
}

/** What a closed sprint finished, stored when it closed. */
export type SprintTotals = { readonly issues: number; readonly points: number }

export type SprintFields = Pick<SprintRecord, "name" | "startsOn" | "endsOn">
export type Versioned<Id> = { readonly id: Id; readonly version: number }

export type EpicRecord = {
  readonly id: EpicId
  readonly title: string
  readonly state: "open" | "closed"
  readonly issue: PlanIssue | null
  readonly version: number
}

/** Where a placement puts the issue: a planned or active sprint, or null for the backlog. */
export type Placement = {
  readonly to: SprintId | null
  /** Where the client showed it, for the compare and swap (P6). */
  readonly from: SprintId | null
  readonly rank: string
}
```

Rows decode with Effect Schema in the store, as `BoardStore` does: only `PlanStore` writes the
tables, so a row that does not decode is a defect.

### 3.3 PlanStore

```ts
export class PlanStore extends Context.Service<
  PlanStore,
  {
    // Reads. Each one seeks an index or primary key (`sql/statements/read-*.sql`).
    readonly openSprints: (org: string, board: BoardId) => Effect.Effect<ReadonlyArray<SprintRecord>>
    readonly activeSprint: (org: string, board: BoardId) => Effect.Effect<SprintRecord | undefined>
    readonly sprint: (org: string, id: SprintId) => Effect.Effect<SprintRecord | undefined>
    /**
     * The plans of the given issues, by `planKey`; issues without a plan are absent. One
     * `read-plans.sql` statement per repository and per 98 issues, with the numbers as bound
     * parameters, all in one `db.batch`, which D1 counts as one query. Each is a primary key
     * probe per issue with no join; a correlated subquery reads the title of the plan's epic
     * in the same statement, one row per plan in an epic, so a plan and its title are of one
     * moment. Then one row per distinct sprint (`read-sprint-states.sql`). A plan whose sprint
     * is closed answers `sprint: null`, as the backlog.
     */
    readonly plansOf: (
      org: string,
      issues: ReadonlyArray<PlanIssue>,
    ) => Effect.Effect<ReadonlyMap<string, StoredPlan>>
    /**
     * The board's planned and active sprints, as `openSprints` orders them, and its latest `limit`
     * closed sprints with their totals, latest first day first, read in one batch, so a close
     * meanwhile never shows a sprint in both.
     */
    readonly boardSprints: (
      org: string,
      board: BoardId,
      limit: number,
    ) => Effect.Effect<{
      readonly open: ReadonlyArray<SprintRecord>
      readonly closed: ReadonlyArray<SprintRecord & { readonly done: SprintTotals }>
    }>
    readonly sprintIssues: (
      org: string,
      sprints: ReadonlyArray<SprintId>,
    ) => Effect.Effect<ReadonlyArray<PlanIssue & { readonly sprint: SprintId }>>
    /**
     * The nearest rank of another plan at or above, or at or below, the seek's issue, skipping
     * `moved` and the seek's own issue, or the organization's last rank. A rank equal to the
     * seek's is a tie, which the caller refuses. `RankSeek` is
     * `{ above: RankedIssue } | { below: RankedIssue } | "last"`, with
     * `RankedIssue = { issue: PlanIssue; rank: string }`.
     */
    readonly neighbourRank: (
      org: string,
      moved: PlanIssue,
      seek: RankSeek,
    ) => Effect.Effect<string | null>

    // Sprint writes. A statement that returns no row is followed by one read that tells why.
    readonly createSprint: (
      org: string,
      board: BoardId,
      fields: SprintFields,
      updatedBy: string,
    ) => Effect.Effect<SprintRecord, BoardNotFound | PlanLimitReached>
    readonly updateSprint: (
      org: string,
      current: Versioned<SprintId>,
      fields: SprintFields,
      updatedBy: string,
    ) => Effect.Effect<SprintRecord, PlanChanged | PlanNotFound>
    readonly startSprint: (
      org: string,
      current: Versioned<SprintId>,
      updatedBy: string,
    ) => Effect.Effect<SprintRecord, PlanChanged | PlanNotFound>
    /**
     * One batch: `sprint-close-1.sql` moves every issue of the sprint that is not in `finished`,
     * `sprint-close-2.sql` closes the sprint and stores the totals of the issues left, and
     * `sprint-close-3.sql` takes those issues out of the sprint.
     */
    readonly closeSprint: (
      org: string,
      current: Versioned<SprintId>,
      rollover: SprintId | null,
      finished: ReadonlyArray<PlanIssue>,
      updatedBy: string,
    ) => Effect.Effect<
      SprintRecord & { readonly done: SprintTotals },
      PlanChanged | PlanNotFound | PlanLimitReached
    >
    /**
     * One batch: `sprint-delete-1.sql`, then `sprint-delete-2.sql`. Answers each issue it returned
     * to the backlog, with its count of list changes.
     */
    readonly deleteSprint: (
      org: string,
      current: Versioned<SprintId>,
      updatedBy: string,
    ) => Effect.Effect<ReadonlyArray<PlanIssue & { readonly listChanges: number }>, PlanChanged | PlanNotFound>

    // Plan writes. `newRank` is the rank an issue without a plan gets.
    readonly place: (
      org: string,
      issue: PlanIssue,
      placement: Placement,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan, PlanChanged | PlanNotFound | SprintClosed | SprintFull>
    readonly setPoints: (
      org: string,
      issue: PlanIssue,
      points: number,
      newRank: string,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan>
    /** `plan-points-clear.sql`: null for an issue without a plan. Clearing needs no rank. */
    readonly clearPoints: (
      org: string,
      issue: PlanIssue,
      updatedBy: string,
    ) => Effect.Effect<StoredPlan | null>
    /** `board-delete-sprints.sql`: the closed sprints of a board that no longer exists. */
    readonly deleteBoardSprints: (org: string, board: BoardId) => Effect.Effect<void>
    // Epic writes (#26): createEpic, updateEpic, deleteEpic, setEpic, and clearEpic, each one
    // statement or one batch with its refusal read, and openEpics. #28 adds shownEpics and
    // epicIssues. Every statement that returns a plan reads its epic's title too, and a rename
    // adds one to the revision of each of the epic's plans (E7).
    // The import (#27, deleted by #29): newEpics, the parsed epics no epic describes
    // (`epic-import-preview.sql`), and importEpics, one batch of `epic-import-1.sql`,
    // `epic-import-2.sql`, and `epic-import-3.sql`, each once per part of at most 500,000 bytes of
    // its list, then `epic-import-preview.sql`, whose rows tell that statement 1 refused (E2).
  }
>()("tabulo/PlanStore") {}

/** The map key of a plan: `${repoId}#${number}`. */
export const planKey = (issue: PlanIssue) => `${issue.repoId}#${issue.number}`
```

`app.ts` provides it next to `BoardStore` with `makePlanStore(c.env.DB)`. Like the other stores, D1
failures are defects (`Effect.promise`), not domain errors.

### 3.4 Errors

In `src/worker/errors.ts`, mapped in `errorResponse` only:

| Error | Response |
|---|---|
| `PlanChanged` | 409 `{ error: "The plan changed since it was loaded", code: "plan_changed" }` |
| `PlanNotFound { what: "sprint" \| "epic" }` | 404 `{ error, code: "sprint_not_found" \| "epic_not_found" }` |
| `SprintGone` (a placement's sprint is gone) | 409 `{ error, code: "sprint_not_found" }` |
| `SprintFull { message }` | 400 `{ error: message, code: "sprint_full" }` |
| `PlanLimitReached { message }` | 400 `{ error: message }` |
| `BoardHasSprints` | 409 `{ error: "Close or delete this board's sprints first", code: "board_has_sprints" }` |
| `EpicImportIncomplete { reason: "unread" \| "renamed" }` (#27) | 503 `{ error, code: "import_incomplete" }` |
| `EpicImportReposUnavailable { org, unreadable, moved }` (#27) | 400 `{ error, code: "repos_unavailable" }`, naming the repositories as the member sent them |

### 3.5 Flows

```ts
// src/worker/board-read.ts: the per-repository reads that loadBoard makes today, unchanged.
export type RepoIssues =
  | { readonly _tag: "Loaded"; readonly repo: ForgejoRepo; readonly issues: ReadonlyArray<ForgejoRepoIssue>; readonly complete: boolean }
  | { readonly _tag: "Failed"; readonly name: string; readonly message: string }
  | { readonly _tag: "Unreadable" }
/**
 * `closedSince` null reads only open issues, as closing a sprint needs. `listed` is the
 * organization's repository listing when the caller has read it already (the unchanged default
 * board), so a repository whose access is unknown costs no second listing.
 */
export const readBoardRepos: (
  token: AccessToken,
  org: string,
  repos: ReadonlyArray<string>,
  closedSince: string | null,
  listed?: ReadonlyArray<ForgejoRepo>,
) => Effect.Effect<ReadonlyArray<RepoIssues>, ForgejoError, ForgejoClient>

// src/worker/plan.ts

/**
 * The issue a plan write names, read as the user, and the board whose plan it was made on. It opens
 * that board first (`openBoardToWrite`: 404 `board_not_found` for an unknown board, 403 for a
 * non-member), then reads the repository and the issue. It answers 409 `off_board` when the
 * repository's full name is not `<org>/<repo>` (renamed or transferred, which the board no longer
 * shows under that name), before it passes on a failed issue read, and then 404 when the issue's
 * repository id or full name differs from the repository read. Only then does it refuse a pull
 * request, an archived repository, and a repository the board does not read (409 `off_board`,
 * `boardTakes`). Forgejo answers 404 for an issue the user cannot read. Every plan write calls it,
 * so the order holds for all of them.
 */
const planTarget: (
  token: AccessToken,
  request: {
    readonly org: string
    readonly board: string
    readonly repo: string
    readonly number: number
  },
) => Effect.Effect<
  {
    readonly org: string
    readonly opened: OpenedBoard
    readonly key: string
    readonly issue: PlanIssue
  },
  BoardNotFound | BoardRequestInvalid | BoardWriteForbidden | OffBoard | ForgejoError,
  BoardConfig | BoardStore | ForgejoClient
>

export const loadPlan: (
  token: AccessToken,
  login: string,
  query: { readonly org: string; readonly board: BoardId | null },
) => Effect.Effect<Plan, AppError, BoardConfig | BoardStore | PlanStore | ForgejoClient | Clock>

export const placeIssue: (token: AccessToken, login: string, request: PlaceIssueRequest) =>
  Effect.Effect<PlanResult, AppError, ForgejoClient | PlanStore>
export const setPoints: (token: AccessToken, login: string, request: SetPointsRequest) =>
  Effect.Effect<PlanResult, AppError, ForgejoClient | PlanStore>
```

- **`loadPlan`.** Reads the stored board (or the unchanged default), the organization's labels,
  membership, the open sprints, and `readBoardRepos` with closed issues since the earlier of the
  Done window and the active sprint's first day. Then one `plansOf` for every listed issue and
  one `sprintIssues` for the open sprints. Items are the open issues and the closed issues of
  open sprints; `unlisted` is each open sprint's issues minus its listed ones.
- **`placeIssue`.** `planTarget` opens the board the request names (`openBoardToWrite`: 404,
  403), reads the moved issue, and answers 409 `off_board` when the board does not read its
  repository. A closed issue answers 409 `issue_closed`: only open issues are placed, though a
  neighbour may be closed where the target list holds closed issues, as a sprint's does. The neighbours of a `Between` are read as the user, as `moveCard` reads them (a
  neighbour that answers 403 or 404 counts as not in the list). Their `repository.id` gives their
  `PlanIssue`. One `plansOf` for the three; 409 unless each neighbour has a plan whose `sprint` is
  `to` (null for the backlog, which `plansOf` also answers for a closed sprint) and `beforeKey`
  sorts after `afterKey`. An `End` takes its neighbour from `plannedEnd` in `board-write.ts`, which
  lists the board's repositories with `readBoardRepos` and answers 503 when one fails. When `to`
  is a sprint, `sprintBoardRepos` reads it (`PlanStore.sprint`) and its board's repositories
  (`BoardStore.find`, or the organization's listing for the unchanged default board, as
  `loadBoard` derives them), and the write answers 400 unless they include the issue's
  repository, compared by name without regard to case. Then `neighbourRank` and
  `rankBetween(lower, upper, suffix)`, then `PlanStore.place`, whose statement is the guard (P6, P7, P8).
  `plan-place-refusal.sql` runs in the same batch, so when the guard returns no row, it reads why
  from the plan the guard saw: a gone, closed, or full sprint, or else a stale `from`.
  The board check is a rule of the worker, not an invariant of the database: `issue_plans` names
  repositories by id and `boards` by name, and the default board has no row. A member who drops
  the repository from the board after the check leaves the issue in the sprint, where it counts
  in `unlisted`, as any issue of a repository that leaves the board does.
- **`closeSprint`** (in `sprints.ts`). Reads the sprint (404, 409 if not active at `version`),
  its issues (`sprintIssues`), the board, and `readBoardRepos` with only the open listing. A
  failed repository answers 502, an incomplete listing 503; an unreadable one is no error. The
  finished issues are the sprint's issues of a `Loaded` repository, matched by its id, that its
  complete open listing does not hold. Every other issue, including one of an unreadable
  repository or of one the board no longer lists, is not finished. Then
  `PlanStore.closeSprint` with the finished issues; its three statements decide. `deleteBoard`
  in `boards.ts` calls `PlanStore.deleteBoardSprints` after the board's own delete succeeded;
  a failure there is logged and leaves rows that nothing reads, and the statement is safe to run
  again. The finished
  list holds decoded integers only: a pair with a NULL in it would make `NOT IN` match nothing
  and keep every issue in the closed sprint.
- **The board's order (#30).** `loadBoard` reads one `plansOf` for every card it answers, after the
  repository reads, and sorts each column with `compareCardOrder`; it writes nothing. `moveCard` and
  `createCard` open the board the request names with `openBoardToWrite`, which reads it as
  `openBoard` does and refuses a non-member, and `boardTakes` refuses a repository the board does
  not read (409 `off_board`) or a column it hides (409 `column_hidden`). `moveCard` keeps each
  neighbour's issue read, so the neighbour's column (`layout.columnOf`) and `repository.id`
  (declared in #20) cost no Forgejo request. It answers 409 when a neighbour is not in the
  destination column, then reads the moved card's and its neighbours' plans with one `plansOf`,
  answers 409 when a neighbour has none, and places the card with `PlanStore.place`, `from` and `to`
  both its current sprint, so a move never changes a sprint. An end, and a new issue's top, come
  from `plannedEnd`: `readBoardRepos` for the board's repositories, the planned issues it shows in
  the column (in Done, those closed within the window), the first or last of them; a failed or
  cut-short listing answers 503 `board_read_failed`. A `Between` move reads no listing. `createCard`
  places the new issue before the column's top the same way, with `from: null`.
- **The board's sprint (#25).** `loadBoard` adds `activeSprint` to its first parallel reads.
  The closed listing reads back to
  the earlier of the Done window and the active sprint's first day; the closed-in-window filter
  keeps a closed card also when it is in the active sprint and closed since its first day.
  `createCard` with `sprint`
  runs `sprintBoardRepos` before it creates the issue, so a sprint of a board without `repo`
  answers 400 and creates nothing, and its placement names the sprint as `to`; it answers
  `planSaved`.

### 3.6 Keeping reads bounded (D1 quota)

Every new statement seeks an index or a primary key; `run-checks.sh` proves it for the SQL as
written, and #21 adds a test that runs `EXPLAIN QUERY PLAN` on every `PlanStore` statement
against the migrated D1 and fails on a `SCAN` of a stored table, so a later edit cannot drop an
index silently. The store exports its SQL as constants so the test reads the same text.

Rows each request reads from the planning tables (upper bounds from the limits; the typical
numbers are inferred, not measured):

| Request | Statements | Rows read |
|---|---|---|
| `GET /api/board`, every refresh | `activeSprint`, `plansOf(cards)` | 1, plus one row per answered card, one more per card with a plan, one per card in an epic, and one per distinct sprint among them. A board of 300 cards with 60 planned in 2 sprints, 30 of them in epics, reads about 393; with all 300 planned and in epics, about 903. |
| `GET /api/plan` | `openSprints`, `plansOf(items)`, `sprintIssues(open sprints)` | At most 20 + 1 per item + 1 per planned item + 1 per item in an epic + distinct sprints + the open sprints' issues (at most 20 × 200; typically 2 sprints of 30). |
| `GET /api/sprints` | `boardSprints(12)`, one batch | At most 33, read with the plan, every minute while the Plan page shows. |
| `GET /api/epics`, every minute while open | `shownEpics`, `epicIssues` | The shown epics plus their issues: at most 100 × 200, typically 10 epics of 15 issues. |
| `POST /api/plan/place` | `plansOf(3)`, one rank seek, the upsert; for an end, also `plansOf` of the board's open issues | About 5 between issues, plus the target sprint's index entries counted by the 200 guard; an end adds one row per listed issue of the board. |
| `POST /api/sprints/close` | `sprint`, `sprintIssues`, two batch statements | About 3 × the sprint's issues. |
| `POST /api/epics/update`, a rename | `epic-rename`, `epic-update`, `epic-refusal`, one batch | The epic's plans through the epic index, at most 200 written: 804 rows read for 200 plans beside 2,000 others (measured). A change of state alone writes no plan. |
| `POST /api/epics/import` (#27) | the last rank, then one batch: statements 1 to 3 per part, and the preview | Measured for the largest, 100 epics of 200 new plans: about 162,000 rows read and 80,400 written, the same beside 2,000 other plans; running it again reads about 161,000 and writes none. It runs once per set of repositories. |

No read happens per issue the board does not show, and no read touches closed sprints' history:
`sprintIssues` and `plansOf` filter by sprint id and by the issues passed in. Plans are never
written during a read, unlike the card ranks they replace.

The board is the hot path. D1 counts the rows a statement visits. Measured on miniflare's D1
(the engine the tests run on), with planned and unplanned issues mixed in the same
repositories: `read-plans.sql` reads one row per issue passed plus one per plan found, so 300
issues with 60 plans read 360 rows, and 390 when 30 of the plans are in an epic (#26). A
repository without any plan costs almost nothing. Two other
shapes were measured for the same 300 issues: single-key lookups in one batch read only the 60
plans but took 650 ms against 11 ms in local miniflare, and an `OR` of key pairs read 2,800 rows.
The `IN` list stays for its speed; on Workers Paid rows read are cheap (25 billion a month are
included), and on Workers Free the read stays bounded by the cards on screen.

With ten people keeping one board of 300 cards open eight hours at one refresh a minute (4,800
refreshes a day), the plan reads add about 1.9 million rows a day with 60 planned, 30 of them in
epics (393 a refresh), and about 4.3 million with all 300 planned and in epics (903 a refresh),
inferred from the measured rule. Today's `CardRanks.forOrg` reads every rank of the organization
on every refresh, so for an organization whose one board ranks 300 cards it reads 300 rows a
refresh. The plan read can cost up to three times that for the same board, but it no longer grows
with the organization's other boards, and the board read stops writing. #30 deletes `forOrg`.
#21's tests hold `plansOf` to the measured rule with `meta.rows_read` on the test D1.

Forgejo requests do not change for the board. `GET /api/plan` makes the board's Forgejo
requests. Closing makes one open listing per board repository. `GET /api/epics` stays within
the 800-page budget, as today, and drops the timeline reads.

## 4. API

### 4.1 Schemas (`src/shared/api.ts`)

```ts
export const MAX_OPEN_SPRINTS = 20
export const MAX_SPRINT_ISSUES = 200
export const MAX_EPIC_ISSUES = 200
export const MAX_OPEN_EPICS = 100
export const MAX_POINTS = 100
export const MAX_SPRINT_NAME = 60
export const MAX_EPIC_TITLE = 255

/** `YYYY-MM-DD`; the server also refuses a day that is not on the calendar, such as 02-30. */
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))
const SprintName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(MAX_SPRINT_NAME),
)
/**
 * What D1 stores and answers unchanged, counted in code points as `length()` counts them.
 * Exported for the importer (#27), which gives every title it stores this rule.
 */
export const EpicTitle = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.makeFilter((title: string) => !/[\0\p{Cs}]/u.test(title)),
  Schema.makeFilter((title: string) => [...title].length <= MAX_EPIC_TITLE),
)
const PlanId = Schema.Int.check(Schema.isGreaterThan(0))
/** The version the client loaded; another answers 409 and changes nothing. */
const PlanVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Points = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(MAX_POINTS),
)

export const Sprint = Schema.Struct({
  id: Schema.Number,
  /** The board's id. */
  board: Schema.String,
  name: Schema.String,
  startsOn: Schema.String,
  endsOn: Schema.String,
  state: Schema.Literals(["planned", "active", "closed"]),
  version: Schema.Number,
  /** What a closed sprint finished, stored when it closed; null until then. */
  done: Schema.NullOr(Schema.Struct({ issues: Schema.Number, points: Schema.Number })),
})
export type Sprint = typeof Sprint.Type

export const SprintList = Schema.Struct({
  /** Planned and active, the active one first. */
  sprints: Schema.Array(Sprint),
  /** The 12 latest closed sprints, latest first day first. */
  closed: Schema.Array(Sprint),
})
export const SprintResult = Schema.Struct({ sprint: Sprint })

export const CreateSprintRequest = Schema.Struct({
  org: Schema.String,
  board: Schema.String,
  name: SprintName,
  startsOn: Day,
  endsOn: Day,
})
export const UpdateSprintRequest = Schema.Struct({
  org: Schema.String,
  sprint: PlanId,
  version: PlanVersion,
  name: SprintName,
  startsOn: Day,
  endsOn: Day,
})
/** Starts or deletes a sprint. */
export const SprintVersionRequest = Schema.Struct({
  org: Schema.String,
  sprint: PlanId,
  version: PlanVersion,
})
export const CloseSprintRequest = Schema.Struct({
  ...SprintVersionRequest.fields,
  /** A planned sprint of the same board, or null for the backlog. */
  rollover: Schema.NullOr(PlanId),
})
export const CloseSprintResult = Schema.Struct({
  sprint: Sprint,
  /** Issues moved to `rollover` or the backlog: every issue not seen finished. */
  rolledOver: Schema.Number,
  /** Issues left in the closed sprint: the finished ones, `sprint.done.issues`. */
  kept: Schema.Number,
})

/** An issue's place in the plan. */
export const CardPlan = Schema.Struct({
  /** Position in the organization's one plan order; sort with compareCardOrder. */
  rank: Schema.String,
  /** The planned or active sprint the issue is in, on any board; null in the backlog. */
  sprint: Schema.NullOr(Schema.Number),
  points: Schema.NullOr(Schema.Number),
  /** #26 adds this field. */
  epic: Schema.NullOr(Schema.Struct({ id: Schema.Number, title: Schema.String })),
})
export type CardPlan = typeof CardPlan.Type

// BoardCard (#30) loses `rank` and gains: plan: Schema.NullOr(CardPlan)
// MoveCardRequest (#30) gains board: Schema.String and replaces afterKey, beforeKey, and rank
//   with place: MovePlace (Between | End | Rank); MoveCardResult gains was: { column, rank }
// CreateCardRequest (#30) gains: board: Schema.String
// Board (#25) gains: sprint: Schema.NullOr(Sprint)

/** A card on the Plan page is a board card: its plan, or null for a New issue. */
export const PlanItem = BoardCard
export type PlanItem = BoardCard

export const Plan = Schema.Struct({
  org: Schema.String,
  board: SavedBoard,
  viewerCanArrange: Schema.Boolean,
  /** Every column in the board's order, hidden ones included. */
  columns: Schema.Array(BoardColumn),
  /** The board's active sprint first, then its planned sprints by first day. */
  sprints: Schema.Array(Sprint),
  /** Open issues of the board's repositories, and listed closed issues of the open sprints. */
  items: Schema.Array(PlanItem),
  /** By sprint id: issues of each open sprint that `items` leaves out, never named. */
  unlisted: Schema.Record(Schema.String, Schema.Number),
  failedRepos: Schema.Array(Schema.Struct({ repo: Schema.String, message: Schema.String })),
})
export type Plan = typeof Plan.Type

/** #30: between the issues shown around a drop, or an end of the target list. */
export const BacklogPlace = Schema.Union([Between, End])

export const PlaceIssueRequest = Schema.Struct({
  ...IssueRef,
  /** Every list, with its count of list changes, the member's own writes can have left it in. */
  from: Schema.Array(InList).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_FROM_LISTS)),
  /** The open sprint to put it in, or null for the backlog. */
  toSprint: Schema.NullOr(PlanId),
  /** The board whose plan the placement was made on (#30). */
  board: Schema.String,
  /** Between the issues shown around the drop, or an end of the target list (#30). */
  place: BacklogPlace,
})
/** The issue, also by its repository's Forgejo id, which `readPlanIssue` checks. */
export const SetPointsRequest = Schema.Struct({
  ...IssueRef,
  repoId: Schema.Int.check(Schema.isGreaterThan(0)),
  points: Schema.NullOr(Points),
})
/** The issue, also by its repository's Forgejo id, which `readPlanIssue` checks (#26). */
export const SetEpicRequest = Schema.Struct({
  ...IssueRef,
  repoId: Schema.Int.check(Schema.isGreaterThan(0)),
  epic: Schema.NullOr(PlanId),
})
/** The issue's plan after the write; null when clearing left an issue without a plan. */
export const PlanResult = Schema.Struct({
  key: Schema.String,
  repoId: Schema.Number,
  number: Schema.Number,
  plan: Schema.NullOr(CardPlan),
})

// CreateCardRequest (#25) gains: sprint: Schema.optionalKey(Schema.NullOr(PlanId))
// CreateCardResult (#25) gains: planSaved: Schema.Boolean

// Epics (#26 for the writes, #28 for the read).

export const EpicLink = Schema.Union([
  Schema.TaggedStruct("Issue", {
    key: Schema.String,
    repo: Schema.String,
    number: Schema.Number,
    url: Schema.String,
  }),
  Schema.TaggedStruct("Unavailable", {}),
])

export const EpicIssue = Schema.Union([
  Schema.TaggedStruct("Issue", {
    key: Schema.String,
    /** `owner/repo`, as the user can read it now. */
    repo: Schema.String,
    number: Schema.Number,
    title: Schema.String,
    url: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    column: Schema.String,
    assignees: BoardCard.fields.assignees,
    points: Schema.NullOr(Schema.Number),
    rank: Schema.String,
  }),
  /** An issue the user cannot read, or one Tabulo did not read; it names nothing. */
  Schema.TaggedStruct("Unavailable", {}),
])

export const Epic = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  version: Schema.Number,
  updatedAt: Schema.String,
  issue: Schema.NullOr(EpicLink),
  progress: Schema.Struct({
    total: Schema.Number,
    done: Schema.Number,
    byColumn: Schema.Record(Schema.String, Schema.Number),
    points: Schema.Struct({ total: Schema.Number, done: Schema.Number }),
  }),
  issues: Schema.Array(EpicIssue),
})

export const Epics = Schema.Struct({
  org: Schema.String,
  columns: Schema.Array(BoardColumn),
  epics: Schema.Array(Epic),
  failedRepos: Schema.Array(Schema.Struct({ repo: Schema.String, message: Schema.String })),
  incomplete: Schema.Struct({ children: Schema.Number }),
})

export const OpenEpics = Schema.Struct({
  epics: Schema.Array(Schema.Struct({ id: Schema.Number, title: Schema.String })),
})
/** What an epic write answers: the record, without reading Forgejo again. */
export const EpicResult = Schema.Struct({
  epic: Schema.Struct({
    id: Schema.Number,
    title: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    version: Schema.Number,
  }),
})
export const CreateEpicRequest = Schema.Struct({ org: Schema.String, title: EpicTitle })
export const UpdateEpicRequest = Schema.Struct({
  org: Schema.String,
  epic: PlanId,
  version: PlanVersion,
  title: EpicTitle,
  state: Schema.Literals(["open", "closed"]),
})
export const DeleteEpicRequest = Schema.Struct({
  org: Schema.String,
  epic: PlanId,
  version: PlanVersion,
})

// #27, deleted by #29.
export const ImportEpicsRequest = Schema.Struct({
  org: Schema.String,
  repos: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_REPOS)),
  /** True answers the preview and writes nothing. */
  dryRun: Schema.Boolean,
})
export const ImportEpicsPreview = Schema.Struct({
  preview: Schema.Array(Schema.Struct({ title: Schema.String, private: Schema.Boolean })),
  /** Children the import would skip unread, as `skipped.unread`. */
  unread: Schema.Number,
})
export const ImportEpicsResult = Schema.Struct({
  epics: Schema.Number,
  issues: Schema.Number,
  /** Each child once for every epic that lists it and does not hold it. */
  skipped: Schema.Struct({
    pulls: Schema.Number,
    /** Children the user cannot read, or that no issue can be. */
    unavailable: Schema.Number,
    /** Children no page was left to look up. */
    unread: Schema.Number,
    /** Children another epic of the import, or an explicit epic, holds. */
    claimed: Schema.Number,
    /** Children that hold no epic, since the epic they join holds 200. */
    full: Schema.Number,
  }),
})
```

An epic write answers the record only; the client then reads `GET /api/epics` again, as board
writes make the board read again.

### 4.2 Routes, permissions, statuses

All writes pass the existing origin, content type, and body size checks, and decode the body with
the schema above (400 on failure). "Member" means `requireMember`; "visible" means
`requireOrgVisible`.

| Route | Who | Statuses besides 200 |
|---|---|---|
| `GET /api/plan?org=&board=` | visible | 404, 404 `board_not_found`, 503 too many label pages |
| `GET /api/sprints?org=&board=` | visible | 404, 404 `board_not_found` |
| `POST /api/sprints` | member | 400 name, day, 21st sprint; 403; 404 `board_not_found` |
| `POST /api/sprints/update` | member | 400; 403; 404 `sprint_not_found`; 409 `plan_changed` |
| `POST /api/sprints/start` | member | 403; 404 `sprint_not_found`; 409 `plan_changed` (stale, not planned, another active) |
| `POST /api/sprints/close` | member | 400 rollover full; 403; 404; 409 `plan_changed`; 502 repository failed; 503 listing too long |
| `POST /api/sprints/delete` | member | 403; 404; 409 `plan_changed` |
| `POST /api/board/move` (#30) | member | 400 key, place, column; 403 non-member, archived; 404 `board_not_found`; 409 `off_board`, `column_hidden`, `board_changed`; 502 partly applied; 503 `board_read_failed` for an end |
| `POST /api/board/issues` (#30) | member | 400 title, Done; 403; 404 `board_not_found`; 409 `off_board`, `column_hidden`, `board_changed`; 503 `board_read_failed` |
| `POST /api/plan/place` | member, issue readable | 400 key, place, pull request, sprint full, repository not on the sprint's board; 403 non-member, archived; 404 `board_not_found`, issue; 409 `off_board`, `plan_changed`; 503 `board_read_failed` for an end |
| `POST /api/plan/points` | member, issue readable | 400; 403; 404 |
| `POST /api/boards/delete` | member | adds 409 `board_has_sprints` |
| `GET /api/epics?org=` | visible | 404, 503 |
| `GET /api/epics/open?org=` | visible | 404 |
| `POST /api/epics`, `/update`, `/delete` | visible, member | 400 title, 101st open, reopening past 100; 403; 404, 404 `epic_not_found`; 409 `plan_changed` |
| `POST /api/plan/epic` | member, issue readable | 400 201st issue, pull request; 403 non-member, archived; 404 `epic_not_found`, issue; 409 `plan_changed` (closed epic), `issue_replaced`, `off_board` |
| `POST /api/epics/import` | member | 400 0 or 21 repositories, 101st open epic, `repos_unavailable` (before any 503 of the answers it holds); 403; 404; 503 `import_incomplete` |

A Forgejo read failure in any route answers as today (`errorResponse`), and an expired token
refreshes and reruns the whole route; every route does its Forgejo reads before its one D1 write
or batch, so a rerun writes once.

## 5. Client

### 5.1 Routes and views

- **Plan view.** `ORG_VIEWS` in `src/client/scope/views.ts` gains
  `{ id: "plan", path: "/plan", route: "/:org/:board?", label: "Plan", icon: "plan" }` between
  board and insights, so the header shows it and `ORG_VIEW_PAGES` in `App.tsx` requires
  `PlanPage`. `boardHref` becomes `boardViewHref(view: "board" | "plan", org, board, params?)`;
  `orgViewHref("plan", { org, board })` and `canonicalBoardHref` use it, and `useLastBoard` serves
  both. `src/client/palette/shortcuts.ts` gains `g p`, and the palette's view group lists Plan.
- **Plan page** (`/plan/<org>/<board?>`). The header composes `OrgSwitcher` and `BoardSwitcher`
  as the board's does; `BoardSwitcher` takes a `view` prop so its links stay on the Plan page.
  On a wide screen the body has two panes: the active sprint (name, days, days left, progress bar
  of issues and points done, "N more not listed" from `unlisted`, Close), each planned sprint
  (Start, Edit, Delete), and the backlog, with New beside them, which stays in view while they
  scroll. On a narrow screen the lists stack in that order, the backlog before New. A member drags
  rows between and within lists; a non-member sees the same lists without handles. "New sprint"
  opens a dialog with the name and days. **History** lists the board's closed sprints from
  `GET /api/sprints`, read when it opens, with the issues and points each finished as a
  `BarList`, which is the team's velocity.
- **Board.** The filter bar gains a sprint switch (the active sprint's name, or "All issues"),
  stored as `sprint=all` in the address. Cards show their points. The header shows the sprint's
  name, days left, and points done of total. The new-issue composer passes the active sprint
  while the board shows it.
- **Epics page** (#28). The `ScopeBar` loses its repository picker for this view (a
  `repoSelection` of `undefined`), because epics are records of the organization. The page lists
  epics with progress segments (reused from `EpicCard`), points, and their issues; a member adds,
  renames, closes, reopens, and deletes epics from the card's menu. While the importer exists, the
  page offers "Import from labels", a dialog that reuses `RepoPicker` for at most 20
  repositories, shows the dry run's titles, and says that a title from a private repository
  becomes readable to everyone who can see the organization before the member imports.

### 5.2 Components reused and added

| Piece | Reuse |
|---|---|
| `PlanRow` (new) | Composes `RepoIssueRef`, `LabelName`, `ColumnDot`, and `Avatar` from `BoardCardView.tsx`; a row, not a card, so the backlog stays dense. |
| Drag and drop | dnd-kit's `SortableContext` per list in one `DndContext`, with the keyboard sensor and announcements set up as `BoardColumns.tsx` sets up cards. Lists are vertical, so there is no column drag and no `DragKind` table. |
| `PlanPanel` (new) | `IssuePanel` with `properties` from `PlanProperties`, opened through `useIssuePreview` (`?item=`), as `DashboardPanel` and `EpicPanel` do. |
| `PlanProperties` (new) | Sprint, points, and (#28) epic pickers built from `MenuOption`/`Popover` in `primitives.tsx`, used by `PlanPanel` and by the board's `CardPanel` (#25). The sprint picker offers only the planned and active sprints of the board on screen. |
| Sprint dialogs (new) | `SprintDialog` (add, edit) and `CloseSprintDialog` (rollover choice), modelled on `BoardSettingsDialog`'s frame. |
| Writes | Every plan, sprint, and epic write runs under `boardWriteKey(org)`, and the Plan page's query key is `[...everyBoardQueryKey(org), "plan", board]`, so `syncBoardsWithWrites` cancels and refreshes the plan and every board of the organization with no new code. Toasts and 409 handling follow `use-board-writes.ts`. |
| Epics | `EpicCard`'s progress segments and legend, `EpicPanel` with "Epic" in place of "Part of", `epics-view.ts` filters and summary with `children` renamed `issues`. |

### 5.3 Pure logic for worker tests

New pure modules, added to the `include` list of `tsconfig.worker.json` so `test/` imports them:

```ts
// src/client/plan/plan-view.ts
export type PlanLists = {
  readonly active: SprintList | null
  readonly planned: ReadonlyArray<SprintList>
  readonly backlog: ReadonlyArray<PlanItem>
  /** Open issues without a plan, most recently created first. */
  readonly fresh: ReadonlyArray<PlanItem>
  /** Items in a planned or active sprint of another board; the page shows only the count. */
  readonly elsewhere: number
}
export type SprintList = { readonly sprint: Sprint; readonly items: ReadonlyArray<PlanItem> }

/** Splits the items into lists; a plan without a sprint is in the backlog. */
export const planLists: (plan: Plan) => PlanLists
/** Issues and points, done and in all, of a sprint's listed items, and those without points. */
export const sprintProgress: (items: ReadonlyArray<PlanItem>) => {
  readonly issues: { readonly done: number; readonly total: number }
  readonly points: { readonly done: number; readonly total: number }
  readonly unestimated: number
}
/** Points finished per closed sprint, oldest first, and their mean: the team's velocity. */
export const velocity: (closed: ReadonlyArray<Sprint>) => {
  readonly sprints: ReadonlyArray<{ readonly name: string; readonly points: number }>
  readonly mean: number | null
}
/** Whole days from `today` to the sprint's last day, 0 on the last day; negative when over. */
export const daysLeft: (sprint: Sprint, today: string) => number
/** The add dialog's defaults: the day after the last open sprint ends, the same length or 14 days. */
export const nextSprintDraft: (sprints: ReadonlyArray<Sprint>, today: string) => SprintFieldsDraft
/** The keys shown directly above and below a drop at `index` of `list`, without the dragged one. */
export const dropNeighbours: (list: ReadonlyArray<PlanItem>, dragged: string, index: number) =>
  { readonly afterKey: string | null; readonly beforeKey: string | null }
```

In #30, `board-view.ts` builds a drop's neighbours from planned cards only: a drop among the
cards without a plan sends the bottom of the column, and the optimistic update places the card
after the column's last planned card with `rankBetween`, as the server will. A write sends the
member's intent and the board it was made on, never a place read from a cache: `sentMove`,
`sentCreate`, and `sentPlacement` take the write and the keys new issues got, and no board or
plan. #30 also replaces the Plan page's own projection of its placements (#23's `applyPlace` and
`queuedPlans`) with one projection of the organization's moves and placements on their way, which
every board and plan shows:

```ts
// src/client/board/projection.ts
/**
 * Every cached board and plan of the organization as it shows: each write, in the order made,
 * names its neighbours on the board or plan it was made on and is ranked once among every plan
 * the client knows, as placementRank ranks it among every plan of the organization.
 */
export const project: (reads: OrgReads, queue: OrgQueue) => OrgViews
``` In #25,
`board-view.ts` gains `sprint` in `BoardFilters` (`"active" | "all"`, from `sprint=all`), and
`matchesFilters` takes the board's active sprint, so `heldBoard` and `nextHold` treat a plan
change that takes a card out of the sprint like a label change that takes it out of a filter.
`epics-view.ts` changes with the payload in #28.

## 6. Epic migration

Four issues in one wave (#26 to #29, with #28 the switch), so users never see two epic models: the
explicit model has no UI until the Epics page switches, and the parser has no UI after it.

1. **#26** stores explicit epics and adds the write endpoints. No client change. Today's
   `src/worker/epics.ts` moves to `parsed-epics.ts` unchanged; `GET /api/epics` still answers
   parsed epics.
2. **#27** adds `POST /api/epics/import`. It runs `loadEpics` from `parsed-epics.ts`
   unchanged, as the user, over the requested repositories with the 800-page pool, through a
   Forgejo client that keeps, by issue address, the repository id each answer came with, and by
   path, ignoring case, the repository each read answered for. So each epic and child is named by
   the id of the very answer the detector built it from, never by a name resolved later, and a
   child named by a renamed or moved repository's old name lands on its issue. A requested
   repository Forgejo answers 403 or 404 for, or that any of its answers names another owner,
   answers 400, before any 503. The importer looks up the children past the detector's 200
   lookups from the pages left, then reads each epic's repository once more, outside the pool,
   since a timeline does not say which repository answered it.
   Two answers that give one path different ids mean a name changed hands while it read, and the
   import writes nothing (503). It assigns each child issue to one epic: with the epics ordered
   open first, then most recently updated, then by key, the first epic that lists a child takes
   it, and none when that epic holds 200. Pull request children and unavailable children are
   skipped. Each new plan gets a rank after the organization's last, in that order
   (`generateNKeysBetween`, ending in the issue's `rankSuffix`). One D1 batch runs `epic-import-1.sql`, `epic-import-2.sql`, and
   `epic-import-3.sql`, then `epic-import-preview.sql`; the counts come from their `RETURNING`
   rows and statement 3's counts, which it makes from every pair of an epic and a child it lists.
3. **#28** replaces `GET /api/epics` with the explicit read and switches the page, the
   pickers, and the chips. The Epics page shows "Import from labels" while the endpoint exists.
   The spec's Epics section is replaced, and the parser's grammar moves under "Importing parsed
   epics".
4. **The maintainer deploys #28 and runs the import** for each organization, over each set
   of at most 20 repositories that hold epics. Rerunning is safe (E6).
5. **#29** deletes, in one change: `src/worker/epic-links.ts`, `src/worker/parsed-epics.ts`,
   `src/worker/epic-import.ts`, the import route, schemas, client dialog and button,
   `EpicsConfig`, `EPIC_LABEL` (config, `wrangler.jsonc`, README, spec row), the
   `referencingIssues` client method and the `ForgejoEpicIssue`, `ForgejoReferringIssue.body`, and
   `repoEpicIssues` pieces only the parser read, `test/epic-parser.test.ts`, the parsed cases of
   `test/epics.test.ts`, the epic part of `scripts/check-forgejo.ts`, the `commonmark` and
   `@types/commonmark` dependencies, and the spec's "Importing parsed epics". The demo seeds in
   `scripts/dev-forgejo.ts` keep their issues; their epic bodies become plain descriptions.
   `referencingPulls` and the timeline reader it uses stay, because the issue panel lists pull
   requests.

A self-hosted Tabulo that updates past #29 without running the import loses its parsed
epics from Tabulo (the Forgejo issues and labels stay). #28's README note says so.

## 7. Issues

Ordered for landing. Each issue lands alone with `npm run lint`, `npm run typecheck`, `npm test`,
and `npm run build` green, moves the spec text it implements from section 1 into `docs/spec.md`,
and leaves no feature half visible: a user either cannot reach it yet or can use all of it. Tests
go through the HTTP interface against `test/fake-forgejo.ts`, as `CONTRIBUTING.md` asks; client
work adds worker tests for its pure modules and a browser check on the demo Forgejo. A test may
insert plan, sprint, or epic rows directly into the test D1 (`env.DB`) only to reach a limit,
such as a sprint's 200 issues; every other state goes through HTTP. Migration numbers are given
when a migration lands; this document calls the plan migration `0005_plans.sql`. Sizes: S is
about a day, M two or three, L four or five.

The SQL has one copy. `plan-store.ts` exports each statement of `sql/statements/` as a constant,
and `test/plan-sql.test.ts` (#21) imports each file with `?raw` and fails when a constant differs
from its file outside comments. An issue that adds or changes a statement changes the file and
the constant together, adds its checks to `sql/checks.sql`, and runs `sql/run-checks.sh`, which
exits 1 on any failure. #29 deletes the folder and that test.

The issues are filed on GitHub under the tracking issue #18 and land in this order, each after
the one before it, so every acceptance test can use what the earlier issues built. #19 was
superseded by #30.

```
#20 tables and ids → #21 plan API → #31 Plan page → #30 board order → #22 points → #23 sprints
→ #24 close and velocity → #25 board sprint → #26 epics → #27 import → #28 Epics page
→ #29 delete the parser
```

### #20 `feat(plan): add the planning tables and Forgejo ids`

Adds `migrations/0005_plans.sql` (`sql/schema.sql`) with all three tables, declares the ids the
plan needs, and moves the board's repository reads into `readBoardRepos`. Nothing a user sees
changes. Changes principle 1 and the Architecture line, and documents the plan tables in
`AGENTS.md`.

- **Spec:** 1.3 principle 1 in general words: Forgejo owns the work, Tabulo owns the plan, and
  sprints, the backlog order, and estimates live in Tabulo's database. #30 adds that the plan
  orders the board's cards, and #28 adds epics. 1.6 as "sessions, card order, boards, and
  plans"; #30 drops "card order".
- **Files:** `migrations/0005_plans.sql`, `src/worker/forgejo/schemas.ts` (`ForgejoRepo.id`,
  `ForgejoRepoIssue.repository.id`), `src/worker/forgejo/client.ts` (`repoById`),
  `src/worker/board-read.ts`, `src/worker/board.ts`, `test/fake-forgejo.ts` (an id per
  repository in every payload, `GET /api/v1/repositories/{id}`), `test/fixtures.ts`,
  `test/plan-schema.test.ts`, `docs/spec.md`, `AGENTS.md`.
- **Acceptance:**
  1. `test/plan-schema.test.ts` runs, against the migrated test D1 in workerd, the statements
     `sql/checks.sql` expects to fail: a rank that is not base 62, points of 101 and 2.5, a day
     of `2026-02-30`, a last day before the first, a second active sprint of a board, a plan
     whose sprint belongs to another organization, a closed sprint without totals. Each fails.
  2. Two repositories of the fake have different ids; after `renameRepo`, the old path answers
     the new `full_name` with the same id; `GET /api/v1/repositories/{id}` answers 404 to a user
     without access.
  3. Every existing test passes unchanged, and `GET /api/board` answers exactly as before.
- **Depends on:** nothing. **Size:** M.

### #21 `feat(plan): read and place the plan`

Adds `GET /api/plan`, `POST /api/plan/place` for the backlog (`toSprint: null`), `PlanStore` with
the reads and the placement, and `rankBetween` in `src/shared/card-order.ts`. No page yet: #31
adds it, so nothing a user sees changes. Starts the single copy of the SQL described above.

The payloads are those of section 4.1 with these first shapes, which later issues extend:

- `PlanItem` is `BoardCard`'s fields without `rank`, plus `plan`. #30 gives `BoardCard` its
  `plan` and makes `PlanItem` the same schema.
- `Plan` carries `sprints: []` and `unlisted: {}`, and `Sprint` is defined here without `done`.
  #23 fills them, and #24 adds `done`.
- `CardPlan.epic` is always null until #26.
- A non-null `toSprint` answers 409 `plan_changed`, because no sprint exists until #23.

`planTarget` refuses a repository that Forgejo answers under another full name than
`<org>/<repo>`, as `loadBoard` does for a renamed or transferred repository: the write answers
404 and changes nothing.

- **Spec:** 1.5 **Plans** and **Backlog**; 1.8 **Order**, **Who plans**, the `GET /api/plan`
  row and paragraph, the `POST /api/plan/place` row and its rules except the sprint parts, and
  the plan and item shapes.
- **Files:** `src/worker/plan-store.ts`, `src/worker/plan.ts`, `src/worker/board.ts` (export
  `refuseArchived`), `src/worker/errors.ts`, `src/worker/app.ts`, `src/shared/api.ts`,
  `src/shared/card-order.ts`, `test/env.d.ts` (`declare module "*.sql?raw"`),
  `test/plan.test.ts`, `test/plan-place.test.ts`, `test/plan-queries.test.ts`,
  `test/plan-sql.test.ts`, `docs/spec.md`, `AGENTS.md` (`PlanStore` owns the plan tables, and the
  single copy of the SQL).
- **Acceptance:**
  1. With no plans, `items` holds every open issue of the board's repositories with `plan: null`,
     including issues in columns the board hides, and no pull request and no closed issue.
  2. A repository the user cannot read adds no item, is named nowhere in the answer, and counts
     in `board.unreadableRepos`. A repository whose listing fails is in `failedRepos`, and the
     others' issues are items. A hidden organization answers 404, an unknown board 404
     `board_not_found`. `GET /api/plan` writes no row.
  3. Placing a New issue with no neighbours answers `plan: { sprint: null, points: null }`.
     With backlog issues A and B, placing C with `afterKey` A and `beforeKey` B gives a rank
     between theirs, and sorting with `compareCardOrder` gives A, C, B.
  4. Each answers 409 `plan_changed` and changes nothing: a `from` that names no list where the
     issue is at its count, an `afterKey` in another list, an `afterKey` in a repository the user
     cannot read, a `beforeKey` that sorts before `afterKey`, and a non-null `toSprint`.
  5. A non-member answers 403, an archived repository 403, a pull request 400, an issue the user
     cannot read 404, and a key of another organization 400.
  6. After the fake renames the repository and a member saves the board with the new name,
     `GET /api/plan` shows the issue with the same rank. A write that names the old name, which
     Forgejo answers with the renamed repository, answers 404 and writes nothing.
  7. `test/plan-queries.test.ts` runs `EXPLAIN QUERY PLAN` on every SQL constant
     `plan-store.ts` exports against the migrated D1 and fails on a `SCAN` of `boards`,
     `sprints`, `epics`, or `issue_plans`, and on a `SEARCH issue_plans` by `org` alone, except
     for `read-last-rank`.
  8. `test/plan-sql.test.ts` fails when a constant of `plan-store.ts` differs from its file in
     `docs/planning/sql/statements/` outside comments.
  9. With 300 issues of two repositories passed, planned and unplanned issues mixed in each, 60
     of them planned, `plansOf` answers the 60 plans and reads at most 360 rows, one per issue
     passed plus one per plan found, measured with `meta.rows_read` on the test D1.
- **Depends on:** #20. **Size:** M.

### #31 `feat(plan): add the Plan page with New and the backlog`

Adds the Plan view and page: the New and backlog lists, drag to rank with an optimistic placement
that leaves the queue when it fails, the issue panel opened by `?item=`, and `g p`. A member
triages by dragging a New issue into the backlog.

- **Spec:** 1.4 the Plan row and the first sentence of the paragraph below the table; 1.8 the
  intro, **New**, and **Address**, where the panel shows the issue's plan (#22, #23, and #28 add
  its fields); 1.11 keyboard shortcuts.
- **Files:** `src/client/scope/views.ts`, `src/client/App.tsx`, `src/client/api.ts`,
  `src/client/board/BoardSwitcher.tsx`, `src/client/board/use-last-board.ts`,
  `src/client/palette/shortcuts.ts`, `src/client/palette/icons.tsx`, `src/client/plan/*`,
  `tsconfig.worker.json`, `test/plan-view.test.ts`, `test/views.test.ts`, `docs/spec.md`,
  `AGENTS.md` (`plan-view.ts` in the worker tsconfig sentence).
- **Acceptance:**
  1. `ORG_VIEWS` lists plan between board and insights; `orgViewHref("plan", { org: "acme",
     board: "team0001" })` is `/plan/acme/team0001`; `g` then `p` resolves to the plan view.
  2. `planLists` lists New newest first and the backlog in plan order; `dropNeighbours`,
     `applyPlace`, and `queuedPlans` behave as section 5.3 says.
  3. In the browser on the demo Forgejo, a member drags a New issue into the backlog, reloads,
     and finds it there; a 409 restores the list and shows the reload notice; `?item=` opens the
     panel; a non-member sees the lists without drag handles.
- **Depends on:** #21. **Size:** M.

### #30 `refactor(board): order cards by plan rank and delete card_ranks`

The board's columns sort by the plan order, and a card drag or a new issue on the board writes
the plan rank, so the board and the Plan page show one order. Deletes the `card_ranks` table and
`CardRanks`. Every board read today reads every rank row of the organization, about 4.8 million
rows a day at 1,000 ranks and ten people, close to the 5 million a day that D1 allows on Workers
Free (inferred, not measured), and writes ranks for cards that have none. Afterwards a board read
reads one row per card plus one per planned card (section 3.6) and writes nothing. A move between
two cards needs no new Forgejo request: `moveCard` reads each neighbour's issue
(`readShownIssue` in `src/worker/board.ts`) and keeps that answer for the neighbour's column and
repository id (section 3.5). A move to an end of a column, a new issue, and a placement at an end
of the backlog read the board's repositories to find that end on the server, about the cost of a
board read. A write that names a repository Forgejo answers under another name, renamed or
transferred, answers 409 `off_board` alike for a move, a new issue, and a placement.
Existing card order is not migrated: `card_ranks` names issues by repository name, and the spec
treats card order as a saved view. The pull request and the README say the order starts over
once. The `card_ranks` table stays, unread, until #29 drops it: a migration runs before the new
Worker deploys, so dropping it here would break boards between the two steps.

- **Spec:** 1.3 principle 1's clause that the plan orders the board's cards; 1.5 **Order**; 1.6
  without "card order"; 1.7 the **Card order** bullet, the deleted rank paragraph, the
  `POST /api/board/move` and `POST /api/board/issues` rules, and the card edits sentence; 1.8
  **New** (the board part).
- **Files:** `src/worker/board.ts`, `src/worker/board-write.ts` (the board writes, moved out of
  `board.ts`), `src/worker/card-ranks.ts` (deleted), `src/worker/plan.ts`,
  `src/worker/plan-store.ts`, `src/worker/app.ts`, `src/shared/api.ts`,
  `src/shared/card-order.ts`, `src/client/board/board-view.ts`,
  `src/client/board/BoardColumns.tsx`, `src/client/board/use-board-writes.ts`,
  `src/client/board/CardComposer.tsx`, `test/board.test.ts`, `test/boards.test.ts`,
  `test/board-order.test.ts`, `test/board-concurrency.test.ts`, `test/board-drag.test.ts`,
  `test/board-rollback.test.ts`, `test/epics.test.ts`, `docs/spec.md`, `AGENTS.md`,
  `README.md`.
- **Acceptance:**
  1. `GET /api/board` answers each card with `plan` and without `rank`. A column lists its planned
     cards in plan order, then its cards without a plan, newest first. The read writes no D1 row.
  2. Dragging a card between planned cards A and B of a column (`Between` A, B) gives it a rank
     between theirs, and `GET /api/plan` shows A, the card, and B in the same order in their
     list.
  3. A drop among the cards without a plan sends the bottom of the column, and the card then
     shows directly after its last planned card. A card without a plan that is dragged gets a
     plan and leaves New.
  4. Each answers 409 with the code `board_changed` and changes nothing in Forgejo or D1: a
     neighbour without a plan, a neighbour in another column, a neighbour the user cannot read, a
     `beforeKey` that sorts before `afterKey`, and a card no longer in `fromColumn`. A move
     between cards reads no listing of the board: the fake Forgejo records one issue read per
     neighbour.
  5. A placement that D1 refuses after the Forgejo write, for example because the plan changed
     meanwhile, answers 200 with `orderSaved: false`, and the issue is in its new column.
  6. A move to the top or bottom of a column, a new issue, and a placement at an end of the
     backlog land first or last on the board they name as the server reads it then, across
     repositories, leaving out repositories the board does not read or the user cannot read. A
     repository whose listing fails or is cut short answers 503 `board_read_failed` and changes
     nothing. A deleted or unknown board answers 404 `board_not_found`, a repository the board
     no longer reads 409 `off_board`, and a column it hides 409 `column_hidden`, each before any
     write. The move's answer says where the card was (`was`), and Undo from it puts the card back.
  6a. The client sends what the member made, never read from a cache: no send function takes a
     board or plan, and the property test, run again with caches evicted or corrupted while each
     write builds its request, sends the same requests and ends with the same server order.
  7. `POST /api/board/move` and the card edits answer `card.plan` as stored.
  8. Reordering a column on one board shows on a second board over the same repositories.
  9. No code reads or writes `card_ranks`: `CardRanks`, `forOrg`, and `card-ranks.ts` are gone
     from `src` and `test`.
  10. In the browser, a member drags a card within a column and across columns, reloads, and finds
     the order kept, and the Plan page lists those issues in the same relative order.
- **Depends on:** #31. **Size:** L.

### #22 `feat(plan): estimate issues in points`

Adds `POST /api/plan/points`, the points field in the plan panel (`PlanProperties`), and a
points chip on plan rows.

- **Spec:** 1.8 **Estimates** and the `POST /api/plan/points` row and rule.
- **Files:** `src/worker/plan.ts`, `src/worker/plan-store.ts`, `src/shared/api.ts`,
  `src/worker/app.ts`, `src/client/plan/PlanProperties.tsx`, `src/client/plan/PlanPanel.tsx`,
  `src/client/plan/PlanRow.tsx`, `test/plan-points.test.ts`, `docs/spec.md`.
- **Acceptance:**
  1. `points: 5` on a New issue answers `plan.points` 5, and `GET /api/plan` shows it in the
     backlog after every other plan.
  2. `points: 3` on a planned issue keeps its rank; `points: null` clears it. `points: null` on
     an issue without a plan answers `plan: null` and creates no plan, so the issue stays New.
     Moving the card on the board keeps its points.
  3. 101, -1, 2.5, and `"5"` answer 400.
  4. A non-member 403, an archived repository 403, a pull request 400, an unreadable issue 404.
  5. In the browser, a member sets 3 points in the panel and the row shows 3.
- **Depends on:** #30. **Size:** S.

### #23 `feat(sprints): plan sprints on the Plan page`

Adds the sprint writes except close, placement into sprints, the Plan page's sprint lists with
the sprint dialog, Start, Edit, and Delete, and the sprint picker in `PlanProperties`, which
offers the planned and active sprints of the board on screen. Days left count from the browser's
date. A board with a planned or active sprint can no longer be deleted.

- **Spec:** 1.5 **Sprints**; 1.7 the **Boards** additions; 1.8 **Sprints**, the
  `POST /api/sprints`, `update`, `start`, and `delete` rows and rules 1 to 4, the sprint parts
  of the `POST /api/plan/place` rules, `unlisted`, the sprint shape sentence without `done`, and
  the `board_has_sprints` rule.
- **Files:** `src/worker/sprints.ts`, `src/worker/plan-store.ts`, `src/worker/plan.ts`,
  `src/worker/board-store.ts`, `src/worker/errors.ts`, `src/worker/app.ts`, `src/shared/api.ts`,
  `src/client/plan/*`, `test/sprints.test.ts`, `test/plan-place.test.ts`,
  `test/plan-view.test.ts`, `docs/spec.md`, `AGENTS.md` (`sprints.ts`).
- **Acceptance:**
  1. A member's `POST /api/sprints` with `{ org, board: "default", name: "Sprint 1",
     startsOn: "2026-12-01", endsOn: "2026-12-14" }` answers `state: "planned"` and
     `version: 1`, and `GET /api/plan` lists it in `sprints`.
  2. A non-member's write answers 403; a hidden organization 404; an unknown board 404
     `board_not_found`. `startsOn: "2026-02-30"`, a last day before the first, and an empty or
     61-character name answer 400 and add nothing. A 21st planned or active sprint answers 400.
  3. Start answers `state: "active"`, version 2. Starting a second sprint of the same board
     answers 409 `plan_changed`; a sprint of another board starts. An update or delete with a
     stale version answers 409; a sprint id of another organization answers 404
     `sprint_not_found`.
  4. Placing an issue into a planned sprint sets `plan.sprint`; placing within the sprint after
     another issue reorders it; placing into a deleted sprint answers 409; a sprint that holds
     200 issues answers 400 to a 201st and still reorders its own. Placing an issue of a
     repository the sprint's board does not list answers 400 and changes nothing, on a stored
     board and on the unchanged default board alike.
  5. Deleting a sprint returns its issues to the backlog with their ranks. Setting an issue's
     points, or moving its card on the board, keeps its sprint.
  6. An issue placed in a sprint whose repository then leaves the board is not an item and
     counts 1 in `unlisted[sprint]`. Two boards share a repository: an issue in board A's sprint
     counts in board B's `elsewhere` and is in none of B's lists.
  7. `POST /api/boards/delete` of a board with a planned sprint answers 409 `board_has_sprints`;
     after the sprint is deleted, the board deletes.
  8. In the browser, a member adds a sprint, drags issues into it, and starts it, and the lists
     update without a reload.
- **Depends on:** #22. **Size:** L.

### #24 `feat(sprints): close a sprint, roll over, and show velocity`

Adds `POST /api/sprints/close` with the stored totals, `GET /api/sprints` with the closed
sprints, the close dialog with the rollover choice, and the History section with velocity. The
close batch's third statement takes the finished issues out of the sprint once its totals are
stored, so no plan names a closed sprint. A closed sprint cannot be deleted, and deleting a
board deletes its closed sprints (`board-delete-sprints.sql`, run by `deleteBoard` after the
board's own delete).

- **Spec:** 1.7 the board delete sentence; 1.8 **Closing**, **History**, the `GET /api/sprints`
  and close rows, rule 5, and `done` in the sprint shape.
- **Files:** `src/worker/sprints.ts`, `src/worker/plan-store.ts`, `src/worker/boards.ts`,
  `src/shared/api.ts`,
  `src/worker/app.ts`, `src/client/plan/CloseSprintDialog.tsx`,
  `src/client/plan/SprintHistory.tsx`, `src/client/plan/plan-view.ts`,
  `test/sprint-close.test.ts`, `test/plan-view.test.ts`, `docs/spec.md`.
- **Acceptance:**
  1. An active sprint with open issues A and B and closed issue C of 3 points closes with
     `rollover` set to a planned sprint P: `state: "closed"`, `rolledOver: 2`, `kept: 1`, and
     `sprint.done` is `{ issues: 1, points: 3 }`. `GET /api/plan` shows A and B in P, and C is
     not an item. With `rollover: null`, A and B are in the backlog with their ranks. After the
     close, no plan names the closed sprint.
  2. A sprint issue of a repository the closer cannot read moves on and counts in `rolledOver`,
     and the answer names no repository.
  3. When Forgejo reopens C afterwards, `GET /api/plan` lists C in the backlog at its old rank;
     placing C in P and setting its points to 8 leaves the closed sprint's `done` at
     `{ issues: 1, points: 3 }` in `GET /api/sprints`.
  4. A `rollover` of another board answers 409, also when every issue of the sprint is
     finished; one that would pass 200 issues 400; a stale version 409; closing a planned sprint
     409; sending the same close twice answers 409 the second time. None of them changes
     anything.
  5. A board repository whose open listing fails answers 502, and the sprint stays active with
     all its issues.
  6. `GET /api/sprints` lists the closed sprint in `closed` with its `done`, latest first day
     first, at most 12. After the close, another sprint of the board starts. Deleting the closed
     sprint answers 409 `plan_changed`. A board whose sprints are all closed deletes, and its
     closed sprints are deleted with it.
  7. `velocity` gives points per closed sprint, oldest first, and their mean, or null without
     closed sprints.
  8. In the browser, a member closes a sprint into the next one and sees it in History.
- **Depends on:** #23. **Size:** M.

### #25 `feat(board): show the active sprint on the board`

The board answers its active sprint, keeps the sprint's finished work in Done, filters to the
sprint by default, shows points, and adds new issues to the sprint. The card panel gains
`PlanProperties`.

- **Spec:** 1.4 the Board row; 1.7 all of it.
- **Files:** `src/worker/board.ts`, `src/worker/plan-store.ts`, `src/shared/api.ts`,
  `src/client/board/board-view.ts`, `src/client/board/BoardFiltersBar.tsx`,
  `src/client/board/BoardPage.tsx`, `src/client/board/BoardCardView.tsx`,
  `src/client/board/CardPanel.tsx`, `src/client/board/CardComposer.tsx`,
  `test/board-sprint.test.ts`, `test/board-filters.test.ts`, `test/board-hold.test.ts`,
  `docs/spec.md`.
- **Acceptance:**
  1. `GET /api/board` answers `sprint`, the active sprint, or null.
  2. With `BOARD_DONE_DAYS` 14 and an active sprint that started 20 days ago, a sprint issue
     closed 18 days ago is in Done and an issue outside the sprint closed 18 days ago is absent.
     With an active sprint that started 200 days ago, the board's closed listings read back 90
     days, not 200 (the fake Forgejo records the `since` it was asked for).
  3. `POST /api/board/issues` with `sprint` answers `planSaved: true`, and `GET /api/plan` shows
     the issue in the sprint. With a sprint deleted meanwhile, the issue is created with a
     backlog plan at its rank: `orderSaved: true` and `planSaved: false`. With a sprint of a board
     that does not list `repo`, it answers 400 and the fake Forgejo records no issue created.
  4. `readFilters` reads `sprint=all`; `matchesFilters` leaves out a card outside the active
     sprint unless it is `all`; `heldBoard` holds a card whose plan leaves the sprint.
  5. In the browser, the board opens on the sprint, "All issues" shows the rest, and the card
     panel sets the sprint and points.
- **Depends on:** #24. **Size:** L.

### #26 `feat(epics): store epics and their issues`

Adds the epic writes and `POST /api/plan/epic`, and `epic` in every plan. No client change, and
`GET /api/epics` keeps answering parsed epics: today's `src/worker/epics.ts` moves to
`parsed-epics.ts` unchanged.

- **Spec:** none yet; #28 replaces the Epics section when the page switches. The pull
  request carries the rules this issue implements (1.9's limits and write rules).
- **Files:** `src/worker/epics.ts` (new), `src/worker/parsed-epics.ts` (moved),
  `src/worker/plan.ts`, `src/worker/plan-store.ts`, `src/worker/errors.ts`, `src/worker/app.ts`,
  `src/shared/api.ts`, `test/epic-records.test.ts`, `AGENTS.md` (the epic records and
  `parsed-epics.ts`).
- **Acceptance:**
  1. `POST /api/epics` with `{ org, title: "Checkout" }` answers an open epic at version 1, and
     `GET /api/epics/open` lists it.
  2. An update renames and closes at version 2; a stale version answers 409; reopening while 100
     epics are open answers 400.
  3. `POST /api/plan/epic` makes `plan.epic` `{ id, title }` in `GET /api/plan` and
     `GET /api/board`; a closed epic answers 409, another organization's epic id 404
     `epic_not_found`, a 201st issue 400, and `epic: null` removes it.
  4. `epic: null` on an issue without a plan answers `plan: null` and creates no plan. Moving
     the card on the board keeps its epic.
  5. Deleting an epic leaves its issues with `plan.epic: null` and their sprint and points.
  6. A 101st open epic answers 400; a non-member gets 403 from every write.
  7. The existing `GET /api/epics?org=&repos=` tests pass unchanged.
- **Depends on:** #25. **Size:** M.

### #27 `feat(epics): import parsed epics`

Adds `POST /api/epics/import`, which runs the current detector as the user and writes the result
in one batch. With `dryRun: true` it writes nothing and answers the epics it would add, so the
member sees the titles it will copy before they become readable to everyone who can see the
organization. No client change yet.

- **Spec:** none yet (1.10 lands with #28); the pull request carries 1.10's rules.
- **Files:** `src/worker/epic-import.ts`, `src/worker/plan-store.ts`, `src/worker/app.ts`,
  `src/worker/errors.ts`, `src/shared/api.ts`, `epic-import-1.sql` to `epic-import-3.sql` and
  `epic-import-preview.sql`, `checks.sql`, `test/epic-import.test.ts`, `test/fake-forgejo.ts`.
- **Acceptance:**
  1. With `web#1` labeled `Type/Epic` listing `- #2` and `- api#3`, and `web#4` whose
     description says `Part of #1`, importing `{ org, repos: ["web", "api"], dryRun: false }`
     answers `{ epics: 1, issues: 3 }`; `GET /api/epics/open` lists an epic titled as `web#1`,
     and `GET /api/plan` shows that epic on `#2`, `api#3`, and `#4`.
  2. Importing again answers `{ epics: 0, issues: 0 }` and changes no plan. With `dryRun: true`
     the answer lists each epic it would add as `{ title, private }`, where `private` says the
     issue's repository is private, and nothing is written.
  3. A parsed epic closed 5 days ago becomes a closed epic with that `closed_at`, not the time of
     the import. A child beyond an epic's 200 counts in `skipped.full`.
  4. An issue that two epics list joins the open one updated last, and `skipped.claimed` is 1.
     An issue with an explicit epic keeps it and counts in `claimed`.
  5. A pull request child counts in `skipped.pulls`; a child in a repository the user cannot read
     counts in `skipped.unavailable`, and the answer names no repository.
  6. A non-member gets 403, 21 repositories 400, a hidden organization 404.
- **Depends on:** #26. **Size:** M.

### #28 `feat(epics): show explicit epics on the Epics page`

Replaces `GET /api/epics` with the explicit read, rewrites the Epics page, adds the epic picker
to `PlanProperties` and epic chips to cards and plan rows, and offers "Import from labels". The
import dialog first shows the dry run's titles and says that a title from a private repository
becomes readable to everyone who can see the organization; the member then imports. The README
says to import before updating past #29, that pull request children leave their epics, and that
importing again adds back a child a member removed from an imported epic.

- **Spec:** 1.1, 1.2, 1.3 principle 1's epic clause and the sentence on epic titles, 1.4 the
  Epics row and the rest of the paragraph below the table (epics lose `?repos=`), 1.5 **Epics**,
  1.9, 1.10, 1.11 milestones and non-goals; remove the `GET /api/epics?org=&repos=a,b` row from
  the Board section's endpoint table.
- **Files:** `src/worker/epics.ts`, `src/worker/app.ts`, `src/shared/api.ts`,
  `src/client/epics/*`, `src/client/plan/PlanProperties.tsx`, `src/client/plan/PlanRow.tsx`,
  `src/client/board/BoardCardView.tsx`, `src/client/scope/ScopeBar.tsx`, `src/client/api.ts`,
  `test/epics.test.ts`, `test/epics-view.test.ts`, `test/fake-forgejo.ts` (a `transferRepo`
  helper beside `renameRepo`), `README.md`, `docs/spec.md`, `AGENTS.md` (the epic, `ScopeBar`,
  and `useRepoSelection` boundaries).
- **Acceptance:**
  1. `GET /api/epics?org=` lists open epics and an epic closed within `BOARD_DONE_DAYS`, not one
     closed earlier, each with its issues in plan order, `byColumn` by the default board's
     columns, and points done and in all.
  2. An epic issue closed 60 days ago, outside every listing, is read on its own and is Done.
  3. An issue in a repository the user cannot read is `{ _tag: "Unavailable" }`, counts in
     `total`, and its repository's name and number appear nowhere in the answer.
  4. An issue of a repository the fake transferred to another organization the user can read
     shows under its new `owner/repo`.
  5. With 201 issues outside the listings, `incomplete.children` is 1.
  6. A user who cannot read the repository of an imported epic's issue sees the epic with its
     title and `issue: { _tag: "Unavailable" }`.
  7. `epics-view` tests: search, state, and sort; the summary; the preview finder by an issue and
     by the issue that describes an epic.
  8. In the browser, a member creates an epic, adds an issue from the plan panel, sees the
     progress, and imports from labels on the demo Forgejo.
- **Depends on:** #27. **Size:** L.

### #29 `refactor(epics): delete the epic parser and EPIC_LABEL`

Deletes everything section 6 step 5 lists, after the maintainer has run the import in
production, and adds the migration that drops `card_ranks`, which nothing reads since #30. Then
deletes `docs/planning/` and `test/plan-sql.test.ts`, once `docs/spec.md` holds every rule of
section 1.

- **Spec:** 1.3 principle 3 as written; 1.10 deleted; 1.11 the `EPIC_LABEL` row deleted.
- **Files:** `src/worker/epic-links.ts`, `src/worker/parsed-epics.ts`,
  `src/worker/epic-import.ts`, `src/worker/config.ts`, `src/worker/app.ts`,
  `src/worker/forgejo/client.ts`, `src/worker/forgejo/schemas.ts`, `src/shared/api.ts`,
  `src/client/epics/*`, `scripts/check-forgejo.ts`, `scripts/dev-forgejo.ts`, `wrangler.jsonc`,
  `package.json`, `package-lock.json`, `tsconfig.node.json`, `test/epic-parser.test.ts`,
  `test/epic-import.test.ts`, `test/epics.test.ts`, `test/config.test.ts`,
  `test/plan-sql.test.ts`, a migration that drops `card_ranks`, `README.md`, `AGENTS.md`,
  `docs/spec.md`, `docs/planning/`.
- **Acceptance:**
  1. `POST /api/epics/import` answers 404.
  2. `GET /api/board/issue-pulls` still lists the pull requests that reference an issue.
  3. `npm ls commonmark` finds nothing, and `src`, `test`, `scripts`, `docs`, and `AGENTS.md`
     contain no `parseEpicChildren`, `parseEpicParents`, `EPIC_LABEL`, or `EpicsConfig`.
  4. The migrated test D1 has no `card_ranks` table.
  5. `docs/planning/` is gone, and every rule of its section 1 is in `docs/spec.md`.
- **Depends on:** #28 and the production import. **Size:** M.

## 8. Later

1. **Export the plan** as JSON: epics, sprints, and plans, with repository names as the
   exporting user reads them. This answers "removing Tabulo loses the plan".
2. **A burndown and a committed total,** which need the sprint's issues and points stored when
   it starts.
3. **Key Tabulo's data by repository and organization id,** so a rename keeps boards and
   plans; `boards.repos` still uses names.
4. **Back to New and bulk triage:** remove an issue's plan, and place several issues at once.
5. **Mirror the active sprint to Forgejo,** for example as a milestone, if people miss it on
   Forgejo's issue pages.

## 9. How this design was chosen

Three designs were written independently from the same brief (an Opus, a Fable, and a Sonnet
model), and a fourth model judged them against six criteria: state ownership and invariants, fit
with `AGENTS.md`, smallest surface, the issue breakdown, Forgejo and D1 realities, and the core
loop. This design is the first candidate's, which the judge and the author both picked, with these
changes taken from the others or from the judge's review:

- **Closing rolls over every issue it cannot show finished** and stores the finished issues and
  points on the sprint (the second and third candidates). The first candidate kept issues of
  unreadable repositories in the closed sprint, which would have counted them as done.
- **Closed sprint history and velocity** (the second candidate), with totals frozen at close
  (the third), so reopening an issue later does not rewrite history.
- **`issue_plans` is `WITHOUT ROWID` and the plan read has no joins** (the second candidate and
  the judge), so a planned card costs one row per board read instead of up to three.
- **Issues are vertical slices** (the third candidate): each lands its endpoint with its page,
  so no sprint exists that cannot hold issues.
- **The constraints are proven on D1 as well as on SQLite** (the second and third candidates).
- **A sprint takes only issues of its board's repositories** (the second candidate). The first
  candidate let any issue of the organization join any board's sprint, where it would count as
  unlisted from the start.
- **One order for the board and the plan** (decided with the maintainer while reviewing this
  design). The board's columns sort by the plan rank and a board drag sets it, so the board and
  the Plan page never disagree about what comes next. This deletes `card_ranks`, the rank writes
  every board read made, and the largest D1 read the board makes today.

A review of the finished design and issues by Fable 5.2 led to these changes:

- **The plan read's cost was corrected.** An earlier measurement put the unplanned issues in a
  repository without plans, which `IN` skips cheaply; with planned and unplanned issues mixed,
  the read costs one row per issue passed plus one per plan found.
- **The issues land in one order,** each after the one before it, so no acceptance test needs a
  feature its issue does not depend on, and each "keeps X" test moved to the issue that adds X.
  The plan's API (#21) and page (#31) are separate issues.
- **Epic titles belong to the organization,** and the import shows the titles it will copy
  before it copies them, because an imported title from a private repository becomes readable
  to everyone who can see the organization. Only the import links an epic to an issue.
- **The epic reads select `rank` and `updated_at`,** with `rank` in the epic index so the read
  stays on it.
- **Closing checks the rollover in every statement,** takes the finished issues out of the
  closed sprint, and a closed sprint can no longer be deleted; deleting a board deletes its
  closed sprints.
- **The board's closed listings read back at most 90 days,** placements refused after a Forgejo
  write answer `orderSaved: false`, clearing points or an epic no longer creates a plan, and a
  plan write refuses a renamed repository's old path.
- **The SQL has one copy** with a drift test, `run-checks.sh` exits 1 on a failure, and the
  query-plan test also fails on a seek by organization alone.
- **`card_ranks` is dropped in #29,** after the Worker that stopped reading it is deployed.

What was rejected, and why:

| Alternative | From | Why not |
|---|---|---|
| An epic is a Forgejo issue marked in Tabulo | second | Every cross-repository epic needs a home repository, marking reintroduces "which issue is an epic", and every epic list costs Forgejo reads. A record that may link the issue describing it keeps the description and comments in Forgejo without those costs. |
| A sprint's board is a foreign key, and adding a sprint stores the default board | second | Storing the default board freezes its repositories, which follow the organization's listing until a member changes them, and a cascade would delete closed sprints' history with the board. |
| At most one planned sprint per board | second | Simpler, but teams plan two sprints ahead; the limit of 20 is one count in one statement. |
| Forgejo's global issue id as the key | third | Forgejo cannot read an issue by it, so rows still need the repository id and number, and every drop would carry ids the client has no other use for. |
| The text key `owner/repo#number` | none | A rename or transfer orphans the plan, and stored names would make every answer depend on readers filtering them. |
| Single-key plan lookups in one batch | review | They read only the plans found, but took 650 ms for 300 issues in local miniflare against 11 ms for the `IN` list. |
| An import script that prints SQL | second, third | Works only for a deployment whose maintainer can run Wrangler against its D1. A temporary route works for every deployment, D1 or SQLite, and #29 deletes it. |
| A sprint filter the user turns on | second, third | The active sprint is the board filtered to it; a team running sprints opens the board to see the sprint, and `sprint=all` shows the rest. |
| Two orders: card order per column, and plan order | all three | The board and the Plan page could disagree about what comes next, and the board would keep a second rank scheme, keyed by repository name, that writes on every read. |
| One backlog order per board | first, third | Boards that share a repository would disagree about the same issue, and an issue moved from a sprint back to the backlog would need a new place. One order per organization, like card order, keeps it. |
| One table per relation (`sprint_issues`, `epic_issues`, estimates, ranks) | all considered | Four lookups per card and a unique index per table for "one sprint, one epic", where one row makes both the shape of the row. |
