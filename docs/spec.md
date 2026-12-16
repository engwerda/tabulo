# Tabulo specification

Tabulo is a lightweight project management tool for [Forgejo](https://forgejo.org). It gives a
team a personal dashboard, boards, a backlog with sprints, and epics on top of Forgejo issues
and pull requests. Forgejo keeps the issues; Tabulo keeps only the plan, which Forgejo has no
place for.

## Users

- **Developers** want one page that lists their assignments, review requests, mentions, and
  unread notifications across every repository they can access.
- **Leads and product owners** want a board across repositories, a ranked backlog, sprints,
  and the progress of epics.
- **Forgejo administrators** want a tool that needs no Forgejo plugins, no admin rights, and no
  shared service account.

## Principles

1. **Forgejo owns the work, Tabulo owns the plan.** An issue's title, description, state, status
   column, assignees, labels, milestone, and comments live in Forgejo, and Tabulo never
   copies them into its database. Epics, sprints, the backlog order, and estimates live in
   Tabulo's database. An epic's title and a sprint's name are written in Tabulo and belong to
   the organization: everyone who can see the organization reads them, as they read a board's
   name. Removing Tabulo loses the plan, which orders the board's cards too, and boards.
2. **Act as the signed-in user.** Every Forgejo API call uses that user's OAuth token. Forgejo
   permissions apply unchanged, and the issue history attributes each change to the person who
   made it.
3. **Instance specifics are configuration.** The Forgejo URL and the column labels are settings.
   The code contains no organization names.
4. **The organization owns its labels.** Tabulo never creates, renames, or deletes a label. A
   board picks its columns from the status labels the organization already has, so the people
   who manage the organization in Forgejo decide how many labels there are.

## Views

| View | Milestone | Contents |
|---|---|---|
| My dashboard | 1 | My contribution calendar, review requests, open issues and pull requests assigned to me, mentions, items I created, and unread notifications. |
| Board | 2, 4, 5 | Shared boards per organization, each with its own repositories, column order, and hidden columns. Columns come from exclusive scoped labels. A card drag changes the issue's status label or closes or reopens it. While the board has an active sprint, it shows that sprint. |
| Plan | 5 | A board's new issues, its ranked backlog, and its sprints, with estimates. |
| Insights | 2 | Throughput, backlog, merge time, CI health, needs attention, and repository health for chosen repositories. |
| Epics | 3, 5 | The organization's epics, each with its issues and progress. |

The board, plan, insights, and epics are views of one organization. Insights share its chosen
repositories, which the address holds in `?repos=a,b`. A board stores its own repositories, so
everyone who opens it or its plan sees the same issues. The browser remembers each
organization's chosen repositories, its last board, and the last organization, so switching
views keeps them. An organization opened for the first time, with at most 20 repositories that
are not archived, starts with all of them chosen; clearing the choice is remembered too.
Browser storage records the Forgejo user id it belongs to. Signing out clears it, except the
theme and the address to return to after sign-in, and so does another user's sign-in in the same
browser; a tab whose session changes to another user reloads.

## Data rules

- **Columns.** An open issue belongs to the column of its exclusive status label. The default
  scope is `Status/`, so `Status/In Progress` maps to the "In Progress" column. An open issue
  without a status label is in "Todo". An issue closed within the last 14 days is in "Done".
  An issue's status is its state and its labels, in the order Forgejo answers them, each a
  Forgejo label by its id, with whose it is and whether it names a status column: a repository's
  label with a status label's name is another label than the organization's. A closed issue is
  in Done, and an open one in the column its first label that names a column names, else Todo.
- **Order.** Forgejo has no rank field, so Tabulo keeps one order of the organization's planned
  issues. The board's columns, the backlog, and each sprint show their issues in that order:
  planned issues by rank, then issues without a plan, most recently created first. The order
  belongs to the organization, so everyone sees the same order on every board and page.
- **Boards.** A board is a saved view of one organization: a name, at most 20 of its
  repositories, a column order, and the columns it hides. Every organization has a default
  board. Boards are shared, and any member of the organization may change them. Their cards
  stay Forgejo issues, and every board shows the same status labels as the same columns.
- **Plans.** The plan of an issue is its place in the backlog order, its sprint, its estimate, and
  its epic. Plans belong to the organization, so an issue has one plan whichever boards show it.
  Tabulo names an issue in a plan by its repository's Forgejo id and its number, so a rename of the
  repository keeps the plan. Every card and plan answer carries that identity (`repoId` and
  `number`), and the page compares and merges plans by it, never by the name in the card's key: once
  another repository takes the name of one renamed away, the key names another issue, which never
  shows the first one's plan. The page also matches the member's placements and estimates of an
  issue, their answers, and the issues a deletion of a sprint answers by it, and a placement or
  estimate, a card's move or edit, and a comment name it to the server, which refuses one whose
  name now names another issue. A new
  issue on its way has no repository id until the server answers it, so it is no issue a plan
  names. A transfer to another organization leaves the plan with the old
  organization, and the receiving organization plans the issue afresh. Pull requests have no plan.
- **Forgejo links.** A Forgejo address names its repository by name, which another repository may
  take once the first is renamed. A page knows another repository took an issue's name once the
  server refused a request that named the repository by that name and its id, as 409
  `issue_replaced` or `repo_replaced` (never another status, whatever its code, which a gateway may
  answer), since the server answers so when its read of the repository by that name answers
  another one: an issue panel's read of any issue of the repository, a card panel's read of its
  options, a write of one of its issues, or a comment. The page hears the refusal as it comes,
  whatever it then does with the request: one it stopped on its way, as a saved comment stops the
  panel's read of its issue, tells it too. This holds for the session, for the name and every issue
  of the repository under it, until the server answers a request sent after the refusal came that
  says the repository has the name: a read or write that named the repository by that name and id,
  a comment and one the page stopped among them, or a read or write whose answer names the
  repository under the name (**Newest reads** in the Board section). Only a request sent after the
  refusal came counts: one sent before, as a description that took long to render or a write whose
  answer came late, read the repository as it was then, however late its answer comes. It knows so
  too while the
  newest word of the server this session on which repository has the name names another
  repository, or names another beside it (**Newest reads** in the Board section): any read on any
  page whose answer names a repository under the name, as of when the read was sent, whatever the
  page keeps of it, or the answer to a write that names an issue under the name, as of when that
  answer came, also once no read the page keeps reads the name. Every page follows it, by the newest word of the organization the
  address names, whichever organization the page shows, as for a pull request of another
  organization that references an issue. It then
  neither links, copies, nor opens the issue's address, nor another page of its repository by that
  name, and the palette offers no command that opens that repository in Forgejo. The palette
  remembers a repository's command, as its recent commands, by the repository's id, so it opens
  that repository under its name now and never another that took the name.
  Tabulo reads an address by its path alone, never its query or fragment: Forgejo's own path,
  then a repository's `owner/name` and its page. Forgejo builds each address as its own followed
  by the page's path, so its own path is what comes before that page's path in an address Forgejo
  gave of a page Tabulo knows, whatever that path names and however the address writes the
  page's number (`/issues/+12`, `/issues/012`), as on a Forgejo served under
  `/acme/web/issues/42`: a notification's address is read past its repository's address, which
  Forgejo lists with it, and an issue panel's links past the issue's own address. The address of
  an issue's or pull request's own page (`/issues/12`, `/pulls/12`), or of any page under it
  (`/pulls/12/files`, `/pulls/12.diff`), is that issue's, and the address of any other page, such
  as a commit's or a file's, its repository's.
  The board, the dashboard, the Plan and Epics pages, insights' attention list, milestones,
  repository rows, and copied summary, every issue panel, and the palette follow it, an open menu
  or palette too, as soon as a panel answers. A menu or palette item then offers neither Copy
  issue link nor Open in Forgejo, a row or palette item that only opened Forgejo links or lists
  nothing, and a row link that opens a preview links the page itself, so a click with a modifier
  key or the middle button opens Tabulo.
- **Backlog.** An open issue without a plan is New. An open issue with a plan is in its sprint
  while that sprint is planned or active, whichever board it belongs to, and in the backlog
  otherwise.
- **Sprints.** A sprint belongs to one board. A board has at most one active sprint. An issue
  is done when Forgejo has it closed.
- **Epics.** An epic is a Tabulo record of one organization: a title, open or closed, and its
  issues. An issue belongs to at most one epic. Epics do not nest.

## Architecture

- One Cloudflare Worker serves the API and the React single-page app.
- The server uses Hono for HTTP and Effect for the Forgejo client, storage, and errors.
  Forgejo responses are decoded with Effect Schema at the boundary.
- When Forgejo fails, does not answer, or answers what Tabulo cannot decode, Tabulo answers 502
  with the code `forgejo_failed`. Every error Tabulo answers on purpose carries its message, and
  most a code. The client takes a refusal below 500 as a plan placement, estimate, or sprint write
  that was not saved, and any other failure, offline or an answer of 500 and above whatever its
  code, Tabulo's own among them, as no word on whether it was saved, since a gateway may answer
  any status and body after the server saved the write. A request to an `/api/` path that Tabulo
  does not answer, or with a method it does not answer there, such as one a page loaded before a
  deploy still makes, answers 404 with the message
  "Tabulo does not answer this request; if this page was open across an update, reload it".
- D1 (SQLite) stores sessions, boards, and plans, and caches later. D1 is strongly
  consistent, so a refreshed token is never read stale. A Docker build with a SQLite file can
  replace D1 later through the same storage service.
- The client uses React, TanStack Query, Tailwind CSS, wouter for routing, and dnd-kit for drag
  and drop.

### Sign-in

1. `GET /auth/login` stores a random `state` and a PKCE verifier, then redirects to Forgejo's
   authorize endpoint. It asks for the scopes `read:user read:organization read:repository
   write:issue write:notification read:misc`. Forgejo keeps the scopes of a user's first grant to
   the application, so a grant made before Tabulo asked for scopes keeps every scope, and one made
   before Tabulo asked for `write:notification` keeps `read:notification`. Marking a notification
   read then answers 403 until the user revokes Tabulo in Forgejo and grants it again.
2. `GET /auth/callback` checks that `state` is the one in the browser's state cookie before it
   uses the stored state up, exchanges the code for access and refresh tokens, reads the Forgejo
   user, and creates a session. It deletes the session the browser already had.
3. The session cookie is random, `HttpOnly`, `Secure`, and `SameSite=Lax`. The database stores
   only its SHA-256 hash.
4. Tokens are encrypted with AES-GCM before they reach the database. They never reach the browser.
5. An expired access token is refreshed with the refresh token. The session ends only when
   Forgejo rejects the refresh token itself (`invalid_grant` or `unauthorized_client`). Any other
   token endpoint failure, such as `invalid_client` or a rate limit, returns HTTP 502 and keeps
   the session. Forgejo can rotate refresh tokens, so when concurrent requests refresh the same
   session, the first stored tokens win and the other requests use them. After a refresh,
   Tabulo reads the user again and stores their current login, name, and avatar, so a rename
   reaches the session within one access token's lifetime.
6. `POST /auth/logout` deletes the session. Requests that change state must carry an `Origin`
   header equal to `APP_URL`, and a body only as `application/json` of at most 1 MB; others
   answer 403, 415, and 413. An HTML form can post from Tabulo's own origin but cannot send JSON.
   Organization and repository names in a request have at most 100 characters.
7. Every Worker response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
   and `Strict-Transport-Security`. The static assets carry the CSP from `vite.config.ts`, which
   allows no form submission and no framing.

### Dashboard

A plain click on an item of the review requests, assigned, mentions, or created sections, or on a
notification about an issue or pull request, opens a preview over the dashboard. A click with a
modifier key or the middle button still opens Forgejo in a new tab. A notification about a
commit or a repository, or whose address does not open an issue's or pull request's own page
(**Forgejo links**), as one of a pull request's files or diff, links to Forgejo only, since the
preview shows the description and conversation. The address names the preview as `item=<owner>/<repo>#<number>`, percent-encoded, so Back
closes it and a reload keeps it. The sections are read apart, so after another repository took a
repository's name they may list issues of both under one name. The history entry a click adds keeps
the Forgejo id of the row's repository, so the preview shows that row's issue. Its item and Mark
read are those of the same repository id and number, whatever name a section lists them under, as
before and after a rename; a row of another repository under the same name, clicked
while the preview is open, switches it to that row's issue. An address opened without that entry, in a new tab or
from a link, previews the first issue the sections list under the name, and keeps that issue's
repository while it stays open. An address that the dashboard does not list once a read since the
page opened has succeeded closes with a notice, unless a section failed to load. A preview keeps
showing its issue when a refresh no longer lists it, or lists another repository's issue under its
name, until it closes.

The preview reads the description, comments, and referencing pull requests through
`GET /api/board/issue` and `GET /api/board/issue-pulls`, with `org` set to the repository's
owner and `repoId` to the id of the repository of the row; both serve any repository the user can
read. It shows the item's labels, author, and
update time, and comments through `POST /api/board/comment`. A comment on its way keeps every
comment box of the issue from sending another until it ends, whichever box sent it: a box that
shows meanwhile, under any name, as once a refusal no longer hides it or the preview opens again,
shows the comment's text as being sent, and empties once the comment is saved; once it fails, the
box offers the text again. It does not change assignees,
labels, or the milestone. A pull request shows its description and conversation comments, but
not the pull requests that reference it, and links to Forgejo for its files, review comments,
and checks. Tabulo reads no branch, review state, or checks.

Opening a preview marks nothing read. When the notifications section lists an unread
notification about the issue, its own page's or a page under it, as a pull request's files, the
preview offers **Mark read**, which marks it read in Forgejo and drops it from the dashboard; a
notification about a page under the issue's opens Forgejo rather than a preview itself. A preview a row opened keeps its issue by the row's repository id
and number, so once a refresh lists the issue only under its repository's new name, the preview
shows it and its notification under that name, as it was: a comment on its way, Mark read's
confirmation, and focus stay, on every page's issue panel and the board's. A link, which names no row, shows the first issue
the page lists under its address, in page order, the notifications section in its place among the
others. A preview keeps the issue it first found for the
address it was opened with, whatever name later reads give it: a link opened before a rename stays
on that issue when another repository takes the name, and a preview whose issue a refresh no
longer lists keeps showing it, with the notification about it that the refresh lists, so Mark
read follows the newest read. When the newest word of the server on which repository has the
repository name of the issue a preview shows, in its organization, names another repository
(**Forgejo links**), as once a section lists an issue of another repository, of any number, under
it, also after a refresh no longer lists that issue, that issue's Forgejo address may open the other
one, so the preview links neither it nor its pull requests to Forgejo, nor the links of its
description and comments to pages of its repository by that name, `O` does nothing, and the
preview says why. A pull request that references the issue links nothing either while the newest
word of the pull request's own organization names another repository by its repository's name,
whichever organization the page shows. Forgejo
renders a description or comment under the name the read or the comment named the repository by,
and its links into the repository, such as a `#12` reference's, keep that name, so each link is
decided as that page's Forgejo address is anywhere on the page, by its text's own name and
repository id, whichever name the panel shows the issue under, when it opens a page of the
repository on the Forgejo the issue's own address is on (**Forgejo links**). A comment
saved from a panel that showed the repository's old name shows on every panel of the issue, and
once another repository has that name links nothing into it, also on a panel of the new name,
until a read renders it again under the new one. Every issue panel, the board's included, does the same while the page
knows the server refused a request of its issue, or any request under its repository's name and
id, as another repository's (**Forgejo links**): its own read of the description or pull
requests, a comment, a write, or another panel's read. The panel then shows that refusal, with the
server's words when it refused the issue itself, in place of the description, the comments, the
comment box, and the pull requests, whatever it read of them before, which the refusal came after,
with Retry, which reads again the issue's description and, for an issue, its pull requests. A
panel that opens, or opens again, on the issue meanwhile reads it again at once, also while a read
of it sent before the refusal came is still on its way; one sent since serves. It shows the issue
again once the page no longer knows so (**Forgejo links**): a request sent before the refusal
came, however late its answer lands, a failed read, and a panel closed and opened on the issue
again change nothing. A read sent before that answers the issue
while a panel shows the refusal, as one the panel waited on when the refusal came, is read again;
one answered with a refusal is not. Once the page no longer knows the refusal, a panel's read that
the server answered with it shows nothing of it: the panel shows that read as on its way, beside
what it read before, if anything. Every read of a panel whose newest answer or failure came of a
request sent before the last such refusal under the name is older than that refusal, whatever
comment was saved on it since: the panel reads it again once the page no longer knows the refusal,
or once it opens on it later, and waits on no read of it sent before that refusal still on its way.
A read sent since serves, whatever it answered; a read refused again while the name stays taken
shows the refusal, and is read no more. A card panel's pickers show the refusal
of their repository's name in place of their choices, with Retry, only while the page knows it,
also over choices they read before, and offer none meanwhile. Every other failure of a panel's read
shows with Retry, also beside what the read gave before, which stays: the description and
comments, the pull requests, or a picker's choices. A comment saved since neither takes the failure
away nor makes what the read gave before newer: once 30 seconds have passed since the answer its
description or pull requests last took came, a panel that opens on the issue reads them again, and
a card panel's pickers their choices once 5 minutes have, whenever a comment was saved. Retry is the member's: it reads again each
read its notice names, stopping first a read of one on its way, and is disabled only while a read
it sent of one its notice names now is on its way, which ends with its answer, its failure, or
once it is stopped or replaced, whatever other read of the panel is on its way: another the same
Retry sent, or one a Retry sent under the name the issue had before a rename. Another
status that names `issue_replaced`, as a gateway may answer, is a failed read. While a preview is open, `O` opens the issue in Forgejo and
`Escape` closes the preview.

| Endpoint | Result |
|---|---|
| `POST /api/notifications/read` | Marks one of the user's notifications read and answers with `{}`. |

`POST /api/notifications/read` takes `{ id }`, a positive integer, and answers 400 to anything
else. It sends `PATCH /api/v1/notifications/threads/{id}?to-status=read` as the user. Forgejo
answers 403 when the token lacks `write:notification` or the thread is another user's, and 404
when it has no such thread; Tabulo answers with the same status.

### Board

A board shows the issues of its repositories in one organization. Pull requests are not on
the board.

- **Boards.** Every organization has a default board with the id `default` and the name
  "Board". Until a member changes it, Tabulo stores nothing for it. Its columns then follow
  `BOARD_COLUMNS`, it hides none, and its repositories are the organization's repositories
  that are not archived when there are at most 20, and none otherwise. A board without
  repositories asks a member to choose them. A member may add up to 49 more boards. A new
  board's id is 8 random lowercase letters and digits, and it starts with the default board's
  column order and hidden columns. A name is trimmed text of 1 to 60 characters. The default
  board can be renamed but not deleted. A board with a planned or active sprint cannot be
  deleted: the settings dialog says to close or delete the active sprint and delete the planned
  ones on its Plan page first. Deleting a board deletes the board and its closed sprints; the plan
  stays. When the server refuses a save or deletion because someone changed the board since the
  dialog loaded it, the dialog loads the board again, says which fields the other member changed,
  and keeps the member's own changes on top; it sends nothing until that load lands, so the next
  save names the version the draft now rests on.
- **Columns.** The status labels are the organization's exclusive, non-archived labels whose
  name starts with `BOARD_STATUS_SCOPE`. The columns are Todo, the status labels, and Done, in
  the board's order. Status labels the order does not list come before Done in name order, so
  a label added in Forgejo shows on every board. A label in the order that the organization
  does not have is skipped. A board can hide any column, Todo and Done included. A hidden
  column's cards are left off that board, and nothing changes in Forgejo or in the plan.
  A member sets the column order and the hidden columns in the board's settings, or drags a
  column by the grip in its header to move it. Either way the order is saved for the board, for
  everyone. A drag moves the column among the columns the board shows, by its newest settings,
  and the board shows the new order while it is saved.
- **Card column.** A closed issue is in Done if it was closed within `BOARD_DONE_DAYS`, and is
  left off the board otherwise. A closed issue of the board's active sprint that was closed on or
  after the sprint's first day (UTC) is in Done too, so the sprint's finished work stays on its
  board. The board reads closed issues back to the earlier of the Done window's start and the
  sprint's first day. It reads the Done window whole, however long `BOARD_DONE_DAYS` makes it, but
  reaches back to the sprint's first day at most 90 days, so a sprint with a wrong year does not
  make every board read list a year of closed issues. An open issue with a label named like a status column is in
  that column, whether the label is the organization's or the repository's own. Every other
  open issue is in Todo. Such labels are hidden from the card; other labels in the scope, such
  as a repository's `Status/Abandoned`, show as ordinary labels. `boardLayout` in
  `src/worker/board.ts` is the only code that applies this rule.
- **Card order.** A column shows its cards in the organization's one order (**Order** in the data
  rules): planned cards by rank, compared as the plan's **Order** compares them, then cards without
  a plan, most recently created first. In a column with both, a line reading "Not in the plan yet,
  newest first" sits above the cards without a plan.
  - **Drops.** Dragging a card places it in that order, as the Plan page does, so a card without a
    plan gets one and leaves New. A drop among the cards without a plan lands directly after the
    column's last planned card. A drop directly above the column's first planned card, with no card
    that the filters hide above it, or at the top of a column with no planned card below it, goes
    to the top of the column. A drop between planned cards lands between them. A drop that leaves
    the card where it is sends nothing: dropped in its own place, or between the planned cards it
    already sits between. During a drag, the gap opens where the card will land, and screen readers
    hear that place, such as "in Todo, after api#12". With the keyboard, Up and Down go to the
    nearest place where the card lands elsewhere, so the cards without a plan count as one place;
    with no place left, the card stays and screen readers hear that it cannot go lower or higher.
    A card's menu moves it to the top of another column, before the column's first planned card
    whether or not a filter hides it, as a new issue goes.
  - **Undo.** The server's answer to a move says where the card was. Undo puts it back in that
    column at that rank, so it also gets back its place among the plans of other columns and the
    backlog. Nothing takes an issue out of the plan, so Undo of a move that gave a card its plan
    puts it at the bottom of its column's planned cards, and the notice says it stays in the plan.
    Undo, and Retry of an Undo, start only once none of the member's writes of the organization is
    on its way. Until then a notice offers Undo again: it says the board is still being saved, or,
    offline, that Undo works once the member is back online and the board is saved. Undo goes
    whether or not the board still shows the card, from the column the move put it in, so when
    someone moved or closed the card since, the server refuses it and a notice says the card was
    moved or closed since.
  - **Writes on their way.** The board sends a member's moves and new issues one at a time with
    their Plan page placements, estimates, and sprint changes, saves of board settings, deletions
    of boards, changes to a card's assignees, labels, or milestone, and comments on any page, in
    the order the member made them: a card change or comment made meanwhile waits behind the
    writes made before it, its controls or comment box showing it as being sent, and Forgejo
    applies it after them. Until the server answers, every board
    and plan of the organization that the page holds shows them as it will show the answers, in the
    same order on every board and plan: a moved card at the status all its move's writes leave it
    at, as below, and in that status's column, on a board that shows that column and its
    repository, also one that did not show the card before, and off a board that hides the
    column. A move into Done closes an open issue when the server takes it, after every read the
    page has, so the page shows it closed since no earlier than the start of any window of closed
    issues a read's clock gives, whatever earlier time the page's clock gave the move: in Done, and
    in each sprint list that holds it. A new issue on its way shows first in its column, marked
    Saving, and nothing opens, moves, or changes it until the server answers with its number; when
    no rank fits above the column's first planned issue, it shows among the cards without a plan,
    as the server creates it then with none; a card dropped beside it lands
    beside the issue it becomes. A board whose read of a repository failed shows no card of it
    until a read succeeds. A write names the repository of its issue, or of a new issue, by the
    name the member saw, and the server follows no rename: once the newest word the page has of
    that repository's name, from any read, any write's answer, or a refusal (**Newest reads**), is
    another, as once it was renamed or transferred or another repository took the name, the write
    shows nowhere and gives the issue no place in the order, a move, new issue, placement,
    estimate, and epic choice alike, as the server refuses it (409 `off_board`, `issue_replaced`,
    or for a new issue `repo_replaced`) and saves nothing; nor does a drop beside an issue the
    server reads under its key as another repository's (**Plan**). Nor does any write that rests on
    a write that shows nowhere because the server refuses it, by what the page knows, as one beside
    an issue a newer read shows in another column or list: the page does not send that write once
    the server refused the one it rests on. A drop on any board or plan saves what the member saw.
    What the pages
    show of writes on their way decides nothing a write sends but where the page showed the issue
    when the member made it, so a wrong picture lasts only until the next read, or the server
    refuses the write. The page sends no read of the organization's boards, plans, History, or
    epics while the request of one of these writes, or of an epic's record, is on its way: a read
    waits until its answer came or was lost, and the request stops every such read in flight, the
    settings dialog's reload after a refused save among them, which then goes again: the page takes
    in nothing a stopped read answers, so every read the page has was answered before the request
    went or sent after its answer came. No answer
    the boards and plans show comes meanwhile either, since every write whose answer they show is
    one of these, and they take which repository has each name as the page knew it when the first
    request on its way was sent, whatever another read, as a preview's, says meanwhile, until its
    answer came. So the pages take each write on its way to come after every read and answer. A
    page with no read yet shows that it is loading meanwhile, and the boards and plans read again
    once the last write ends.
  - **Newest reads.** Every board and plan shows an issue as the newest read of it has it, also
    one that another page made: its column, its labels, and whether it is open. Reads are ordered
    by when the page sent them, not when their answers landed, which may be in another order. A
    read sent later may still reach the server first, which the page cannot see, so that order is
    the page's best guess, and decides only what Forgejo says of an issue and which reads leave it
    out. A read stays the newest of an issue, and one that left it out where it would show it stays
    said, once a newer read of its board or plan replaces it, as when that read fails to list the
    issue's repository, and a read that finds the issue as before is newer still. A read that left
    an issue out, where it would show it with its newest plan, also one that came after it, says
    the same of every read of it sent no later than the one it left out, also one that an earlier
    read left out, and answered before it was sent; the issue then shows as the newest read of it that is not so has it, as one on its way with
    that one, also once that read was replaced, and a move, new issue, or card edit the server
    confirmed shows as its answer has it until a read sent after it came. A repository stays
    archived or open as the newest read of any of its issues has it, also once a read leaves that
    issue out, and every issue of it shows so. Its plan, its list, its place in the order, and its estimate, is the one of the highest
    revision the page was ever answered, by a read or a write, by the issue's repository id and
    number, also once no read the page keeps lists the issue: the server counts one for every write
    of a plan, so the plan of the higher revision is newer, whichever read reached the server
    first, and two plans of the same revision are the same plan: the page keeps the one it has.
    A plan in a sprint the page knows ended since is where that end sent it (**Failures**).
    An issue shows under one name, the one the newest read that lists it, by its repository id and
    number, has: a board or plan whose read lists it under the name its repository had before a
    rename or transfer shows it there no more, and under the new name only where it reads that name,
    and a plan that then lists it nowhere counts it in its sprint among the issues it leaves out,
    and so does a plan that lists it nowhere once a newer read left it out where it would show it,
    since no read leaving an issue out moves it out of its sprint.
    A plan whose read of an issue's repository failed counts the issue without naming it, so a
    write on its way or saved since that moves it to another list counts it there instead, and a
    new issue of that repository counts in the sprint it joins, until the plan's next read. So
    does a new issue on its way that the plan lists nowhere, as once a settings save takes its
    repository off the board. A sprint counts at least each issue the plan does not list that the
    page knows in it now, one the plan's read listed among them, as one another member put there after the plan's read, which a newer read
    of another board shows, since that read may have counted it in no sprint, also once no read
    lists it any more and the page knows it only by its newest plan, since no statement deletes a
    plan. That holds also while the page cannot count the sprint's other issues, as once a settings
    save on its way reads another repository, so a sprint it knows that many issues in is full. A
    close on its way that may roll issues the plan leaves out into a planned sprint leaves that
    sprint holding at least the issues it held, so one full before is still full.
    When the server said since that the name is another repository's, which a rename gave it, by
    a newer read that read it, whatever issues of it that read lists and whichever columns it
    shows, or by the answer to a write that names an issue under it, the issue shows under no
    name until a read lists it under its repository's name now, never again under a name its
    repository had before, also once that other repository moved on to another name, and a plan
    that listed it still counts it in its sprint by its own newest plan, not by the plan of an issue
    of the repository that took its name. A read says which repository it read under each name: a
    board or plan read each repository whose issues it read (`readRepos`), and every other read
    whose answer names repositories by the name Forgejo gave them and their Forgejo id, on any
    page, each it names, as its answer comes, whatever the page keeps of it, as of a board read the
    settings dialog makes after a conflict, which it keeps nowhere: the organization's repository
    listing, the dashboard's sections and notifications, the search's results, insights'
    repositories, attention items, and milestones, the Epics page's issues, and the pull requests
    an issue panel lists. An issue panel's description and comments, and a saved comment, name the
    repository by the name the panel read the issue by, which Forgejo answers by redirect after a
    rename too, so they say nothing. A page's own change to a read it keeps, as Mark read's, says
    nothing. A write's answer says so of the name of each issue it names. One read or answer that
    names a name under two repositories or more, or one repository under two names, a name of this
    organization and none among them, says nothing of either, since the server read them at
    different times, as a deletion of a sprint or the dashboard's sections do when another
    repository took the name of one between their reads of the two: the word before it stands for
    what the page shows until a read or answer says which. It does say that each repository it
    named under such a name had the name at some moment of it, though: no Forgejo address by the
    name links an issue of any other repository (**Forgejo links**), and so none for a name it
    named under two, until a read or answer newer than it names one repository under the name; none
    older, however late it lands, does, and one that names a name so says nothing of it once a
    newer word of the name came first. The page keeps
    the newest word of each name, and of each repository's name, for the session, a read's as of
    when it was sent and an answer's as of when it came, not when the page stores it, so a read
    sent after it came, as the reads the page makes when a deletion's answer leaves out an issue
    of the sprint, is newer, whichever read the answer goes on, also
    once no read it keeps says so, as once a board's settings no longer read the name: only a newer
    word changes it, never a read sent before it, however late it lands. An issue shows under a
    name only while both words agree: once the server said its repository has a newer name, by a
    read or an answer, it shows under no older one, also once no read the page keeps lists it
    under the newer, as once another repository took that one too. An answer that names an issue
    under another organization, as after a transfer, says its repository has no name in this one:
    none of its issues shows under a name it had here until a read or answer newer than that one
    names it here again, and it says nothing of which repository has the name it left. It also
    says the repository has that name in the other organization, as of when the answer came: no
    issue that an older read of that organization lists under the name shows there, nor opens in
    Forgejo by it, until a newer read or answer gives the name back. A refusal of a write or read
    under a name and a repository id as another repository's (409 `issue_replaced` or
    `repo_replaced`) is a word too, as of when it came, that the name is not that repository's: no
    issue of it shows under the name, and no write on its way of one, while the page knows it
    (**Forgejo links**), whatever newer word of the name the answer to a request sent before the
    refusal came gives, as a write's whose answer came late.
    When a read that the page sent after the answer of the newest read that lists an issue came
    leaves the issue out, though it would show it where the other pages have it, someone moved or
    closed it, and it shows on no board or plan until a read shows where it went. An older read
    that lands last hides nothing a newer one lists. Two reads on their way together may have
    reached the server in either order: when one lists an issue and the other leaves it out, the
    pages show the issue as the listing read has it, and the page reads the views of both again,
    once, the leaving one's first and then the other's, so it settles on reads that overlap neither.
    It reads both again the same way when both list an issue and differ in what Forgejo says of it:
    whether it is open, its title, labels (each by which label it is, the organization's or the
    repository's, and its name, color, and exclusivity), assignees, milestone, or comments, or,
    between a board and its own plan, its column. Two reads list the same issue by its repository id and number,
    whatever name each lists it under, so two on either side of a rename of its repository differ
    in its name, though neither reads the other's, also once a newer read gave the issue's newer
    name to another repository's issue; and one that lists another repository's issue under the
    issue's name differs in which issue has it. It reads both again the same way when they read
    one name as two repositories, or one repository under two names (`readRepos`), whatever issues
    either lists or columns either shows: either may have reached the server last, so the pages
    take the word of the one sent later until reads of both that overlap neither land. Two
    reads of one view on their way
    together keep only the one that lands last, which may be the one that reached the server
    first: when it says otherwise than the one before it of anything but the window it was read
    for, the page reads that view again, once. It reads none while a write of the member's waits,
    whose end reads every board and plan again, and then such a view that no page shows any more too. A drag
    holds its page's view still: it stops the view's reads on their way, and the page reads it no
    more until the drag ends, not even as a write ends or the member refreshes the page, so none
    lands mid-drag; a drag ends at the latest as its page closes, switches boards, or stops showing
    the cards or rows it drags, as under a filter that matches none. When it stopped one, or the view was to be read
    again meanwhile, the page reads it as the drag ends, or at the end of the write its drop makes,
    whether or not a page shows it by then, and again at the end of each later write that stops
    that read, until it or a read that replaced it, as the member's refresh, lands or fails, though
    it waits offline; one stopped otherwise goes again, and a view the cache let go owes none. Until
    then the page keeps the member's writes that ended, and a write made
    meanwhile rests on one that may have been saved, and on a sprint's deletion or close whose
    answer may leave its issue out, as on one still on its way, so a drop names every list that
    write may have left its issue in. So once every
    read has landed and no write waits, the page
    shows each board and plan as the server has it.
  - **Newest settings.** A board and its plan show by the newest settings of the board that the page
    has read, on the board or on the Plan page: its repositories, its columns, and those it hides,
    also for a card of a repository that only a newer read could read, once its move is saved. Of
    two reads of the same settings, the later one says which repositories the member can read. While
    the member's save of the settings is on its way, the board and its plan show by the settings it
    sends, the counts of each sprint's issues the plan leaves out among them.
    The new-issue composer offers those repositories that the organization's repository listing
    names, whatever the case, not archived, each with the Forgejo id the listing names it by, which the new issue
    sends; while the listing loads it offers none. Forgejo pages the listing, so a read across a
    rename may name a repository under two names, or give its name to another repository too; the
    composer and the palette offer no repository a listing names so, and take the whole listing as
    telling which name or id another repository has. Once the server refuses a new issue as its
    repository has another name now or another repository has its name, the page reads the
    listing again, and the board takes no new issue of that repository under that name until a
    read sent since answers, so while it is the board's only one, the board takes no new issues. A title it keeps, which the tab keeps together
    with its repository, goes only to the repository it
    was typed for or the member chose in that composer since, whatever the member chose in another,
    and the composer asks for one when the title has none, as one typed before composers kept it,
    whatever its text looks like, or begun while the composer asked; a repository chosen in a
    composer with no title, one of only spaces among them, stays with no title.
    With no title, it holds the repository the member chose, or
    the one it showed when it opened, and the one it remembers, by name, whatever the case, and id
    together: when that one leaves the board, or the listing names it under another id or its id
    under another name, as once it was renamed and another repository took its name, in any case,
    it asks for another
    rather than pick one or send the one that has the name now; so too when the listing names the
    one it holds or remembers so, though the board does not offer it, as once it was renamed while
    the board still names its old name. A title kept alone before stays in the tab until the tab
    keeps it with its repository. A column whose cards the board's own read did
    not list, as while a save that adds a repository waits, says that its cards have not loaded yet
    rather than that it has none; after a repository failed to list or was cut short, in the board's
    read or a newer read of its plan, it says that some cards could not load. A move, new issue, or
    placement names the board it was made on, and the server checks it against the board's settings
    when it comes: one made after a settings save comes once the save is answered. One in a
    repository the board no longer reads, or to a column it no longer shows, changes nothing, and a
    notice says what the board no longer shows. A move or new issue to such a column shows nowhere
    while it waits. A move from a column the board hides since it was made goes, and shows where it
    will land, and so does a move beside an issue of a repository the board no longer reads, and a
    move of a card whose repository the board's newest read failed to list, on every other board
    that shows the card, and so does a placement of such an issue. When no read shows the issue,
    the move or placement shows nowhere, but the page checks it as it checks one of an issue that
    shows, by where the page last knew the issue to be: as the newest read or answer this session
    that had it had it, until a read since leaves it out where it would show it, which a newer
    read that fails to list its repository does not undo, and as its writes since leave it; an
    estimate or epic choice that gives it its first plan puts it so at the bottom of the backlog.
    Every write is ranked among its plan, and a drop beside it is checked by where the page last
    knew it to be, though the drop saw it elsewhere. So a drop
    beside the issue or at an end of its column or list shows where the server puts it, and one
    from another column or list than that, beside an issue the page shows in another list, or into
    a full sprint, shows nowhere, with every write that rests on it. An end of a column or list is
    found among every issue the server lists there, also one the page shows only on another board
    or plan because the view's own read of its repository failed. A move or placement of an issue
    of a repository its board no longer reads shows nowhere, also once no read lists the issue, and
    so does a placement from another list into a sprint the page counts full, by its counts as the
    writes before it leave them, and a move, placement, or estimate of an issue, or a new issue,
    of a repository the newest read of any of its issues shows archived, also while no read
    shows the issue or once the newest read of the repository failed, and every write that rests
    on it. A repository the
    organization renamed since stays on its board under its new name, so a drop beside its issue
    still shows. One on
    a board that someone deleted changes nothing; a notice says so, the page shows the board
    missing, and the deleted board's other pages let go of what they had read. Once the page knows
    the board is gone, as a read of it, its plan, or its History, or a write on it, answered 404
    `board_not_found`, or the server saved the member's deletion of it, each write on it on its way
    that is not sent yet, a move, new issue, placement, settings save, or sprint write, shows
    nowhere and decides no place of another write, and a drop that rests on it is not sent, as one
    beside a write not saved. The page does not send it when its turn comes, since the server would
    refuse it 404 `board_not_found`, which the page takes as its answer, so no answer of it is ever
    lost. One sent before the page knew may have opened the board before the deletion, and shows
    until the server answers; once its answer was lost, it may still apply after any read, as
    every write whose answer was lost (below), since the server opens the board once, before the
    write's Forgejo writes and its plan, and checks it no more.
  - **Ends.** A move to the top of a column, a new issue, a drop among the cards without a plan or
    at the top with no planned card below it, Move to top or bottom on the Plan page, a move to
    another list from an issue's menu or its preview, a drag to the top or bottom of the backlog or
    a sprint, and Undo of a card without a plan name an end of a list, not a card. The server finds
    that end when the write comes, however long it waited and wherever in Tabulo the member went
    meanwhile: on the board the write was made on, as the board is then, among the issues the user
    can read of every repository it reads, in Done among those closed in its window, in the backlog
    among the open issues in no sprint, and in a sprint among its issues, open or closed in the Done
    window. So the member's writes made
    before it count, those made after it do not, and so do issues of a repository that a settings
    save added or that the user could read only since. When a repository of the board fails to list,
    or needs more than 100 pages, the server cannot tell where the end is: it changes nothing.
    Since a gateway may answer 503 after a save as well, a move's or placement's notice says it
    could not be confirmed and offers no Retry; a new issue's offers Edit, which
    takes the member back to its composer, as **Failures** says.
  - **Failures.** A drop beside an issue rests on the member's writes on their way that put that
    issue where the board showed it when the member made the drop: the last move or new issue that
    put it in its column, and the last move, placement, or estimate of a New issue that put it at
    its place in the order. When the server does not save one of those, or saves such a move without
    its place in the order, the drop is not sent, since the issue may not be where the board showed
    it. A placement or an estimate rests a drop on the issue's place only, since it does not set the
    column, and an estimate of a planned issue leaves its place to the writes before it: the drop
    rests on the one that gave the issue the rank it has, whatever name its repository had for that
    write, and also when the page could not show it, as an estimate made under a name the page no
    longer lists that gave the issue its first plan. If the issue already had a plan, a write to an
    end counts as its place only when the page showed another planned issue at that end, since the
    server otherwise keeps the issue's rank, as long as it finds no other issue at that end either.
    The server finds that end among the list's other planned issues when the write comes, so where it
    puts the issue depends on the writes made before it:
    when the write that gave the issue its rank, or any later move or placement of it that kept
    that rank, went to an end, as a move or placement to an end or a new issue does, the drop also
    rests, for each of those, on each of the member's writes on their way then that they made before
    that one whose issue may be in that list when it comes, since where the server put the issue at
    each such end is the rank every later one kept: one the page showed, just before or just after the write, in that
    column, or in that sprint or the backlog of the plan, of the board the write to an end was made
    on, as an issue of a repository the board's settings read, planned or New, whether or not a read
    of the board lists it. The backlog holds only open issues, Done also those the board shows,
    closed within the Done window or, of its active sprint, since that sprint's first day, and a
    sprint also those closed since the plan's window starts, as the server finds an end of each, so
    a closed issue in no sprint is in no list of the plan, and one only another board's sprint
    keeps in Done is in no other board's Done. A closed issue is in Done or a sprint whenever a
    window the server may have when the write to the end comes shows it, and always when the page
    holds no read of the board or of its plan: by the clock the board shows by (**Sprint**),
    whichever sprint may then be the board's active one, the one the page has active (**Sprint**)
    or one that a start or change of the member's makes active or moves, whose answer was lost, or
    that is on its way and was made before that end, since one made after it comes after it, or
    none, should a deletion or close of the member's, whose answer was lost or on its way, end it, each
    only should the sprint then be at the version it names, which it raises, so of two writes of
    one sprint at one version only the first the server takes applies, and a start only should no
    other sprint of the board then be active, since the server starts none beside another, as once
    a deletion or close of the member's ended the active one first. A
    write of the member's whose answer was lost may reach the server after any read sent since. The
    server checks some of it as it reads the issue, which may have been at any moment since the
    request was sent, and the rest as it writes, when the write comes. So an issue is also where such
    a write may still put it from any place the page has it in or another such write may put it in,
    whatever list a read shows it in, and only from where those checks may pass: a check made as it
    writes by the issue there, and a check made as it reads unless the page knows it failed at every
    moment since the request was sent: the issue was in a state that fails it as the request went,
    is now, and was in every read sent and answer that came since, each of which has the issue as
    it was at a moment since; or, for a check that needs the issue open, it was closed as the
    request went and is still closed at that close, since Forgejo dates each close anew. A saved write read its issue before its answer came, while no read went.
    Where a move of its card may still leave it, for the session: the move read the issue once, in
    the column it names, at its state and the labels that name a status column, in Forgejo's order,
    as the page had them as the move went or as a read sent or answer that came since had them
    there, each named as the page knew the labels then and as it knows them now, since a label
    may have been renamed into or out of the status scope before the request read it, so the page
    may take a label for a column's that the server read otherwise; or, where the page knows of
    none there, with every such label the issue has now after
    that column's; and it writes Forgejo by that read one write at a time: a move within its column
    writes only the plan, so the issue keeps every label; one into Done closes the issue; one to
    Todo removes each column label it read, in order; one into a status column adds the
    organization's label of that column, and none when its read had that label first, and then,
    unless the issue read back right after lacks that label, removes each other column label the
    answer had; and either opens an issue it read in Done, last. Forgejo adds a label by its id:
    nothing when the issue has that label, else it drops the issue's other labels of its exclusive
    scope and puts it last; and it removes the label it finds, keeping the rest in order. The
    request names the column by its key, a label's name, which the server takes for the
    organization's label of that name as it lays the board out, and adds by its id; it removes an
    organization's label by the name its read of the issue had, which Forgejo takes as the removal
    comes, a repository's label of that name first, and a repository's label by its id.
    Forgejo renames a label in place and keeps its id, and a label renamed out of the status scope,
    archived, or deleted names no column, and one renamed into it names one, so names change hands
    and labels start and stop being columns. The page knows each label by its id, and each name,
    from dated facts: each board's and plan's read this session lists every status label of the
    organization as a column under its name, with whether it is exclusive, hidden ones too, so it
    keys exactly the names it lists, and an organization label it leaves out is none as of that
    read; each status a read or answer had an issue at names every label of it then, whether it
    was exclusive, whether its name keyed a column then, whoever's the label is, and whose it is,
    which stays for the label's id. As of any moment, each fact comes from the newest source by
    then that states it: a label's name and whether it is exclusive by its id, and whether a name
    keys a column by the name, so a card whose label of a name keyed no column ends the column of
    an older read. When the name keys one, so does its holder: the organization label a read or
    answer last named under it as a column's, unless a fact of the name since said it keyed none;
    a repository's label of the name, or another card, saying it keys one leaves the holder as it
    was. Once a newer fact names that label otherwise, as once renamed, the name keys none; when
    no such label is known, as when the name keyed none since and only a repository's label of it
    said it keys one again, it keys one whose label the page does not know. A label is a column's
    while its name keys one, whoever's it is. A write not sent yet or on its way comes after every
    read, so the
    page checks it by the newest facts: the column the server reads its card in, which a move's
    request names, its neighbours' and the end it goes to, each card's labels before and after a
    move's writes, and a column's key, which the server takes for the organization's label that
    holds that name as it lays the board out, of every organization label the page knows, or one
    it does not know, which it adds and removes by the name, and which names no column when the
    name keys none now. A move that would remove a label that Forgejo finds another label for (step 5
    of `POST /api/board/move`), a label of its repository or organization the page knows of, the
    issue's own, another card's or layout's, or one a card panel's read of a repository's options
    listed, the repository's own of that repository and the organization's of any, under the newest
    name a card or layout had it under, whether or not it is a column's then, with the name the
    removal names, shows nowhere, and
    the writes that rest on it as they would on any refused one, since the server refuses it before
    any write. Labels the page knows not may take the removal too, so the server may refuse a move
    the page shows. One whose answer was lost
    may come at any moment since it went, so a name also stands for the label that held it as the
    move went and each one a read or answer since had under it; where the page knows none, or
    knows not which, for each label it cannot tell from it. The board the move was made on still decides whether it shows
    the column. A new issue on its way into a column whose key keys no column now shows nowhere,
    since the server refuses it. A lost move's addition may find its label under any name it had
    since the move went, or the one it had then, since the server may have laid the board out before the rename, and then, finding the
    issue in another column than the one the move names, answers that the move applied in part and
    leaves its plan as it was. A status the request may have read the issue at where the server
    refuses the move so, by the labels the page knows, writes nothing, so when every one is so, the
    move left the issue where it was. After the addition the move removes each other column label
    both its answer and the issue read back have, and the server stops when it would refuse to
    remove one of them so, one the read lacked included. Either may be of a moment the page never
    saw, so the page takes any set of the column labels the issue had beside the one added at any
    status it knows since the move went: it may wait on a status the server never left, and misses
    no column the labels it has seen allow. Of those sets, exponentially many, it keeps for each
    column one may leave the issue in the status with the fewest of them removed, and so for a move
    to Todo's removals, of the writes of every status the request may have read the issue at
    together. The page
    cannot tell how far the move got, nor where it stops, and a request may reach the server
    between two of its writes, so from the issue as the views have it, the move may still make any
    run of those writes in order, from any of them to any later one, each applied to the issue as
    it is then; and when the move closes the open issue, in Done and each
    sprint it may be in by every window, since the issue closes when the move comes (**Writes on
    their way**), which may be just before that later write; in the sprint or backlog of a
    placement of it, while the placement may have read the issue open and the issue is in one of the
    lists the placement named, at the count of list changes it named there, which every move of the
    issue to another list raises by one, that placement's own among them, since the server places
    only an issue it read open, and only from one of those at that count as it writes, where the
    request finds the issue as it comes (below), an issue someone closed since staying closed in
    that list, which its sprint lists by its window,
    or, into a sprint the page knows ended (**Sprint**), until a read
    since the end lists the issue, any read this session, also one of a board since gone: one sent
    after the page knew of the end, or one that itself shows the end, as a plan read that no longer
    lists the sprint, since the server places no issue into an ended sprint, so that read has the
    issue where every request of the placement left it;
    and, while the page has it in a
    sprint, where a deletion or close of that sprint sends it as it may have read it, open or closed
    (below),
    with the board reading any repository, since the page keeps none of its settings from when the
    write came, until the page has the sprint at a later version or ended (**Sprint**), since the server applies a
    sprint write only to an open sprint at the version it names, and a close also until the page
    knows its rollover ended or started and a read or answer has the closing sprint open after the
    rollover ended, one sent after the page knew of that end or one that itself shows it, since the
    server closes a sprint only into a planned rollover, so that close did not come before. The page
    has an issue where the newest read or answer had it, and where each sprint end the page knows
    moved it on to from there, the last of which it shows. A request came before an end only when it
    was sent before any source the page learnt of that end from answered, so one sent since, and one
    not sent yet, came after it. So a placement takes the issue from one of the lists it named where
    the page has it, while the request came before every end that moved it on from there, and from
    each earlier list of the issue's on those terms, never one before the newest read's or answer's,
    which no end moved it to. Where the outcome turns on whether the request came before an end, the
    page has the issue where the placement put it and where the end left it. A later placement's own
    lists may name more (**Plan**). The server
    applied each write whose answer was lost once or never, so the page takes it one way throughout:
    it put the issue somewhere only should it have applied as the member's writes on their way at
    its version let it, so a deletion or close whose answer was lost moves no issue should a change
    of that sprint at that version on its way be saved, and a window shows the issue there only
    should it agree, so an issue that a close whose answer was lost rolled over is in no list that
    only the closed sprint's window shows. An issue
    the page has in a sprint that ended since (**Sprint**), closed or deleted by anyone, is where
    that end sent it until a read lists it: in the backlog once the page knows the sprint was
    deleted, by the member's saved deletion; by History, which lists every closed sprint of the
    board while it lists fewer than 12 (with 12 it tells nothing of one it leaves out, whatever first
    day the page knows of it, since a planned or active sprint's first day may change before it
    closes), and never a deleted one, so a sprint that ended before it
    was sent and that it does not list was deleted, while the page does not know the board is gone,
    once History itself lists an open sprint of the board, as the server deletes no board with an
    open sprint and adds none to a gone one, so History read the board's sprints while the board
    stood, or once the board outlived History's answer, as below, since a History that a server
    before this one answered may have read the board's sprints after the board was deleted; or by
    the server's refusal of a write as gone,
    once the page knows the board outlived that answer: the default board, which is never deleted,
    or another that a read, or a write the server saved, sent after that answer came found, since
    the server deletes a closed sprint only with its board; or because the sprint never started, as
    below, since only an active sprint closes; in the rollover of the member's saved
    close, or the backlog for a close without one, since its answer names every issue it finished,
    so it rolled over each the answer leaves out. It is in the backlog too when the server refused a
    write as gone, and once the page knows the sprint's board is gone, as a read of the board, its
    plan, or its History, or a write on it, answered 404 `board_not_found`, or the server saved the
    member's deletion of it, since a close rolls over only into a planned sprint of its board, and
    the server deletes a planned or active sprint only by its own deletion, which returns its issues
    to the backlog, and a board only once it has no open sprint, its closed ones with it. There
    every board and plan shows it, at its rank, one list change on for each such end, so on again
    through a rollover deleted since, and every end of a list, neighbour, count, and placement takes
    it there. Of the end of a gone sprint or board, which may have been a close that rolled the
    issue over into another sprint of the board, and a close of that one into another in turn, each
    ended since, the page cannot tell how many list changes it took: one, or one more for each
    sprint of any such chain the sprints of the board the page knows of allow, and a placement of
    the issue names each of those. A close rolls over only into a sprint made already, so no sprint
    of a chain that ended before a read or answer found a sprint not made yet goes straight into
    one made after the gone sprint ended, as the read found, since ids grow: then a count may be
    skipped, which no placement names. A close rolls over only into a planned sprint of its
    board, so each sprint of a chain ended after the one before it, and is none the page can tell
    ended before that one or one before it did, through any number of other sprints of the board:
    one a read or answer showed ended while another was open, or that a close rolled over from,
    ended before that other did, and one a read showed active while another was planned was active
    before that other ended; and a sprint active before one that closed ended had ended before that
    one started, since a board has one active sprint, only an active sprint closes, and an ended
    sprint never opens again; and the member's deletions and closes the server saved ended in the
    order their answers came, since the member's writes reach it one at a time. Of two sprints the
    page can tell each ended, or was active, before the other ended, one never started, and once
    the page knows the other started, that one did not: it ended planned, by its deletion, so the
    page knows it was deleted. One the page knows was deleted or closed into the backlog ends the
    chain, and one it knows closed into a rollover goes on only into that one, though either may
    have held the issue, since an answer names no issue of a repository the server did not read
    for it. A sprint the member deleted or closed is no link of the chain when the answer leaves no
    room for the issue, as a placement takes it (**Plan**), since the sprint never held it. One
    through a sprint the page
    never knew of is someone else's change, which the server refuses as it refuses any. Otherwise
    it is in the
    backlog, or in any open sprint of that board such a chain may have left it in, since the page
    can tell neither a deletion from a close, nor a close's rollover. A placement on
    its way that names none of those lists, as one from that sprint alone, shows nowhere, since the
    server refuses it.
    Ranks are shared by every list, so a placement or an estimate of an issue
    in that column counts as well, and an estimate that gives a New issue its first plan puts it among
    the planned issues of its column and of the backlog. So does every earlier write of an issue one
    of those writes is of, since had that one failed, the issue would be elsewhere, and a later write
    of it that kept its rank keeps the rank the earlier one gave. A write the page could not show, or
    of an issue it showed nowhere, as one that ended while a drag held the view, may be in any list,
    and so may every write when the page does not show the board of that end. The saves of a board's
    settings and the writes of sprints that the member made before that end put issues in a list or
    take them out with no write of theirs, so the page has an issue there as the board's settings
    and its plan were before those changes, should each of them change nothing, and as each leaves
    it, should it be saved: a save that names the issue's repository puts it in the board's lists,
    and one that no longer names it takes it out; a deletion of the sprint its plan has it in sends it
    to the backlog, and a close an open issue to the sprint it rolls over to, and a closed one there,
    or to the backlog should the board read the issue's repository at the close's turn, as the saves
    of its settings made before the close leave them, since the server finishes only a closed issue
    of a repository the board reads, once its own read of the issue answers it closed, and rolls
    every other over, unless the page knows the rollover ended or started, since the server closes a
    sprint only into a planned rollover. Each does so by the issue's list and state at its own turn: as the
    member's writes of the issue made before it leave them, should each be saved or not, and as each
    write whose answer was lost may, since that one may reach the server before or after it. A
    write of the issue on its way leaves it as one whose answer was lost does, only from where the
    server's check of it passes: a move from the column its request names, and a placement an open
    issue from a list it names, at the count it names there, which it finds by when its request
    was sent, as one whose answer was lost does. So a close finishes an issue
    the member reopens only after it, and rolls over one the member closes only after it, and a
    deletion or close may send on an issue that a placement whose answer was lost put in its sprint.
    One made after that end comes after it, so changed nothing then. The drop rests on such a
    write only by those changes of the member's as they ended by the time the drop is sent, which the
    page may learn only after the drop was made: a save of settings or a write of a sprint that ended
    without being saved, refused below 500 or not sent, as one the page knows the server refuses
    (**Sprint**), changed no list and gave no window, one that was saved did what it sent, and one on
    its way, or whose answer was lost, may have done either. A window that only starts and changes
    on their way give, as a change of a sprint's days and the start that makes it active, shows a
    closed issue only should each of them come and be saved, and one of a sprint that a deletion or
    close on its way ends only should that change nothing. A write that decided the end of another write to an end, which decided the drop's,
    decided the drop's only should both hold. Of those, it rests
    on none of the issue's
    own, whatever name its repository had for each, and an estimate or epic that moves no issue: one
    that clears it, or one of an issue that has a plan as the writes before it leave it, however the
    page showed the issue when the member made it, since one made for an issue an earlier write
    gave a plan gives it its first once that earlier one fails. An issue the server answered with a
    plan this session has one, though no read lists it now, since no plan is ever deleted, and so
    does one that an earlier write of it on its way gives a plan, though no page shows the issue: a
    placement, a move, or an estimate or epic that sets a value, unless that write will not be
    sent. A move gives its plan to the card the member moved, by its repository id and number,
    which its request names, as the server moves that issue or none, never to another repository's
    issue under its card's name.
    Of the member's writes that ended, which the page keeps while a drag holds its view,
    an estimate or epic moves no issue when it clears it or the server answered its issue with a plan this session,
    since the page cannot tell what the writes before it left. Each
    write to an end among those had its end found the same way, in its own list, by the saves of
    settings and the writes of sprints the member made before it, never one made after it, so the
    drop also rests on the writes made before it that may have decided that end, which may be the
    issue's own.
    A write of another issue that the page showed in none of those lists, as a reorder within
    another column, decides none of them, so its failure leaves the drop to go. A write on its way
    that will not be sent, since a write it rests on already was not saved, as a move after a move of
    its card that failed, decides no end, since the server never gets it. This holds for each issue
    the drop names. When the server does not save one of those, or saves such a move without
    its place, the drop is not sent either, since the server may have found another end and the drop
    would land beside the issue past issues nobody moved. An issue the drop does not name decides
    none of this, since the server ranks the drop directly beside the issues it names: when that
    issue's own write to an end finds another end, as once a write that decided that end was not
    saved, or once someone else changed the issue at that end, as by closing the card at the top of
    the column a new issue goes to, it may land on the other side of the drop than the page showed
    it, and the drop goes all the same. A write
    that failed before the member made the drop counts for nothing, since the board then showed the
    issue where the writes after it put it. The dropped card shows where
    it stays once the write it rests on ends, and a notice says it did not move, naming the issue
    it was placed next to and whether that issue's write failed, could not be confirmed, as when
    its answer was lost, or was saved without its place, or that its place at the end of its list
    depended on an earlier write that did, its own, under any name, or another issue's, which it
    names as another issue previously named so when that issue had the same name, and as another
    new issue of that title when both are new issues of the same title. A drop to an end of a column
    still goes. A move saved without its place keeps its new column, and a notice says
    that others may see the card elsewhere in the column. A move the member makes on the board while
    an earlier move of the same card is on its way starts where the earlier move puts the card,
    unless the page then knew that move changes nothing, as one it will not send since it was
    dropped beside an issue whose write already failed, or one on a board the page knows is gone:
    then it starts where the board shows the card, and goes whatever becomes of that move. When
    an earlier move it starts from is not saved, the later one is not sent, and one notice says
    why and offers Retry of the later move, unless the earlier move could not be confirmed. Of several earlier
    moves of the card that were not saved, it names one that could not be confirmed before one the
    server refused, whose Retry could undo it. When a move may have
    been saved (below), as when Forgejo applied it in part, the board reads again every board and
    plan that a page shows, that a write on its way was made on, or that the client keeps a read of
    that lists the card, before it sends the next write. A move
    placed beside a card that moved since the board read it, by someone else or after the member's
    own earlier write failed, changes nothing: a notice says the board changed before it was saved,
    and the board reads itself again.
    A write the server refuses is not sent again, and the writes made after it still go. A move
    offers Retry only once the server refused it below 500. A move that failed any other way,
    offline or with an answer of 500 and above, Tabulo's own among them, as when a gateway lost the
    answer, may have been saved, and someone may have moved the card back since, which a Retry would
    undo: its notice says the move could not be confirmed, quoting no answer, such as "Could not
    confirm the move of api#1. It may have been saved, so check the card before moving it again.",
    and offers no Retry, whatever code the answer carries, since a gateway may answer any status
    with any code and any text, `move_partly_applied` among them. A later move of the card, not
    sent behind it, says the earlier move could not be confirmed, quoting no answer either.
    Likewise only a 404 `board_not_found` lets the page drop a board's cached reads as gone.
    A later move of the card not sent behind an earlier one that was itself not sent, as one
    dropped beside an issue whose write failed, says neither was sent, and offers no Retry. Retry sends a failed move or placement again as the member made it, also when the board or plan no longer shows the issue, as after its repository failed
    to list, and the server decides: it rests on no write on its way when it is made, so none that
    fails keeps it from being sent. A move's Retry
    goes from the column the failed move went from, never the one the board shows now or one that a
    move of the card on its way takes it to, so the server refuses it when the card moved or closed
    since, also by the member's own later move. Undo likewise goes from the column its notice names.
    While any move waits, an Undo or Retry among them, the boards and plans show it only when they
    have the card in the column it goes from (`fromColumn` of `POST /api/board/move`), as the newest
    read and the member's earlier writes leave it, its labels as the page knows them now; otherwise, as once a newer read shows that
    someone moved or closed the card since, the card stays where it is until the server answers,
    which refuses the move, and so does a drop beside the card that rests on it.
    A new issue whose answer was lost, offline or of 500 and above, whatever its code, may have
    been created: its notice says it could not be confirmed and that the member should check the
    board before adding it again, quotes no message, since a gateway can send any code and text,
    and offers Edit as below. The boards read themselves again once no write is on its way.
    A new issue that was not created keeps its title in the composer of the column and board it was
    made in, the one place that sends it again; another board's composer does not show it. Its
    notice never offers a Retry of its own: it offers Edit, which takes the member back to that
    board from wherever they went meanwhile and opens the column's composer with the title, focused,
    and the repository the title keeps: the one the issue went to, by name and id, or the one the
    member chose in that composer since, whatever the member chose in another. When the board no
    longer takes that repository, or another has its name, the composer asks for one. Edit waits
    for the organization's repository listing, while a read of it is on its way, before it says the
    board takes no new issues. When
    that board no longer shows the column, or is gone, or the server refused the issue because the board hides its
    column, the notice says so and offers no Edit. Sending from the composer, or discarding its
    title, takes the notice away. While a new issue from a composer is on its way, the composer
    cannot discard the title: its Discard button becomes Close, which closes it and keeps the title,
    as Escape does.
  - **Privacy.** Ranks span repositories that different users can read, so the ranks a user sees
    can show that cards they cannot read lie between two of theirs, though never which issues
    those are.
- **Sprint.** While the board has an active sprint, it shows only that sprint's issues, unless
  the address has `sprint=all`. Above the columns, the board names the sprint, its days, and its
  days left, with a bar of its issues on the board done, by points when they have estimates, with
  how many have none, such as "3 of 8 points done on this board, 2 issues not estimated", and by
  count otherwise, and a switch between "Sprint" and "All issues", which adds an address entry, so
  Back goes back to the other; Clear keeps the choice. While a repository's read failed or was cut
  short, in the board's read or a newer read of its plan, a column the board shows has not
  loaded, or the closed listings did not reach back to the sprint's first day, or 90 days when it
  began earlier, as after it started while the board read, the bar counts the sprint's cards that
  loaded and says so, or, with none of them, says its progress is unknown and why, and neither the
  board nor a column says the sprint has no issues. Once the board read them all and the sprint has
  no issues on it, a notice links to the Plan page and offers to show
  all issues, and an empty column says "No sprint issues". A card shows its estimate as a quiet badge. A new issue made from the board while
  it shows the sprint joins the sprint, which its composer says: it sends the sprint the board
  showed when the member made it, and shows in that sprint until the server answers while the
  board shows the sprint active or its plan lists it not closed, a start of it that was refused
  included, unless a close or deletion of the sprint made before it, or a read since, takes the
  sprint off the board. When the sprint closed, was deleted, or holds 200 issues when the server
  creates the issue, the issue gets a backlog plan at the same place, and its notice says it is in
  the backlog; when someone else planned the issue first, it stays where they put it, and its
  notice says so. When the sprint it joined is not the board's active one by then, its notice names
  it, and says it has not started only when the answer read it planned (`sprintState`), never by
  what the page read before: "It is in Sprint 4, which has not started". A new issue made while the
  board showed every issue goes to the backlog; when the board has an active sprint by the time it
  is created (`activeSprint`), as after a sprint started meanwhile, which the page may read only
  later, and the page does not show all issues, its notice says "It is in the backlog; the board
  now shows Sprint 4", with Open. The card panel shows and
  sets the issue's sprint and estimate as the board's plan, which the page reads while a panel is
  open, lists the issue now, whatever a held board shows, under its repository's new name too,
  by its repository's id and number, never another repository's issue under the card's; until
  then it shows them as the board read them, and a sprint the plan does not name, as one a newer
  read of the board put the issue in, as unavailable, never none or another board's. An issue in another board's sprint shows that sprint,
  by name and board as the board's plan names them, which every read of the plan renews, and only
  that board's Plan page, which the panel links to, moves it; its estimate stays the panel's to set.
  A card the member moves out of the sprint leaves the sprint's view at once, as the member's own
  writes show; the panel stays open on it and says it is not in the sprint, at every width, which
  screen readers hear. A panel that closes puts focus on its card, or, when the board no longer
  shows the card, on the sprint switch, or else on its column's heading. A change by someone else
  that takes a card into or out of the sprint, or starts, closes, or deletes it, waits while the
  member uses the board, as a change into or out of the filters does (**Refresh**), though no card
  changed; meanwhile the board, its header, and an open composer keep the sprint they showed. A new
  issue sent then goes to that sprint: the server puts it there while the sprint is not closed,
  planned included, and in the backlog once it closed or was deleted, and its notice says where it
  went. A start, change, close, or deletion of the member's own shows on the board at once, and a
  close or deletion takes the sprint's issues closed before the Done window out of Done, as a later
  first day takes out those closed before both. A board and its plan show by the newest word the
  page has of the board, from either read, never by what one read alone listed: the later clock of
  the two, which each names (`closedSince` of the board's and `doneSince` of the plan's, with their
  `sprintLimit`), since a window only shrinks as time passes, and the active sprint of the read
  the page sent later, else the other read's, else the one the page last learned started this
  session, as from History, whichever has not ended, as the member's writes on their way change it.
  Each sprint shows as the newest version the page has of it from any read or answer, as History's
  of one the cached plan lists at an older version, so a write of it names that version. A sprint
  the page knows started, by anything it learned this session, while the newest version it has of
  the sprint is
  planned, as a plan read's from before another board's plan named it active, shows active, and the
  page reads the board's plan and History again for the sprint as the server has it; its start
  moved it to a later version than that one, as an end moves a sprint the page knows ended while
  the newest version it has of it is open, and as the server's refusal of the member's change,
  deletion, or close into the backlog of the sprint as changed (409) says it has the sprint at a
  later version than the one the write named, or not open or active, until the page has a later
  version of it. So does every version a read or answer gives of a sprint, with the rest of the
  sprint or without, as another board's plan names the sprints its issues are in: the server had
  the sprint at that version, so every older version the page has of it is behind, and the page
  reads the sprint's board's plan and History again. A refused start or close with a rollover says nothing of the version, since
  another active sprint or the rollover refuses one at the version the server has. The page knows
  the server refuses a write of a sprint by each check that fails for good once it fails, whoever
  writes after: its board is gone; it names a version older than the newest the page has, or that
  one of such a sprint; or it is a close whose rollover was no longer planned when the close came.
  A start beside another active sprint and a close into a full rollover may pass once someone ends
  that sprint or takes issues out first, so the page never knows the server refuses one so. A
  write the page knows refused shows nowhere and changes nothing meanwhile, neither a list nor a
  sprint a Retry goes into or out of, nor a list a placement after it names, may not still apply
  once its answer was lost, and is not sent when its turn comes: its notice says someone deleted
  the board, changed the sprint, or started or deleted the sprint it rolls over to meanwhile, and
  the plan shows it as it is now. A close not sent yet comes after all the page knows, so it is
  refused once the page knows its rollover started or ended. One the
  page already sent may itself have moved the sprint on, since the server may have taken it before
  every read or answer the page had since, so the page takes it as refused only where what it
  knows of the sprint cannot follow from that write and the server's writes after it, and a close
  only once the page knows its rollover ended before the closing sprint did. It knows
  what every read or answer named of the sprint at each version, also one that named only its
  version, state, and name, as another board's plan names a sprint its issues are in: a close
  leaves the sprint closed at the next version, for good, so no version past that one and none
  open; a deletion leaves no version, so none past the one it named, and the sprint neither closed
  nor started from planned; a start leaves it active, and no later version planned; and a change
  leaves its name, days, and state at the next version, not closed. Otherwise a deletion or close
  sent shows its issues where its answer will have them, though the page knows its sprint ended,
  and a close into a rollover the plan shows open, though a read since shows it started: the close
  may have come while it was planned, as one whose answer was lost may have. A rollover that ended
  since, as the page knows how, sent the close's issues on as it sent its own: a deletion to the
  backlog, one list change on, where the page shows them; one whose end it cannot tell, as another
  member's close, leaves them shown nowhere. Until the
  page has such a sprint as it is now, its menu offers no change and the sprint is marked
  Reloading. So a sprint that a read of
  either view, or History, shows started, changed, or ended since the other's read shows so on
  both. The page knows a board's sprints from
  its board's, plan's, and History's reads, the answers to sprint writes and new issues, and the
  sprints of other boards that a plan read names for its issues, which are not that board's every
  sprint, so the page knows the sprints of a board it has only History of, or no read of at all. A
  read tells them as the server answered it, never as the page shows a write's answer on it since,
  which tells only what that answer says. Each that names a sprint open says it was open after
  every sprint of its board the page knew ended before it was sent, as the server read it after
  then. A
  sprint has ended, closed or deleted, once anything the page learned this session says so, also
  once a later read replaced the one that did, since the server never makes an active sprint
  planned again nor opens one it closed or deleted: a read of the board, its plan, or its History,
  sent after the page knew the sprint started, names another active sprint or none, or another
  board's plan read, a sprint write, or a new issue sent then answers another active, which none of
  those tells by naming none but a new issue the server saved with its plan, which read the board's
  active sprint as it saved it; a read or answer named it active beside a sprint of its board
  planned, once anything the page learned says the planned one started, whenever either was sent
  or landed, since the board had no active sprint then; History listed
  it closed, the server refused a placement into it as closed, or it saved the member's close of
  it, each of which also says it started, since only an active sprint closes; a read of the plan
  or of History, which each list every open sprint of the board, sent after the page first knew of
  the sprint, lists it no more; the server refused a placement
  into it as gone, or a write of it as gone (404); or it saved the member's deletion of it, none of
  which says it had started. A read sent before the page knew those facts tells nothing of them,
  however late it lands, and a plan read that no longer names another board's sprint tells nothing
  of it. Of
  the sprints the board's and the plan's reads show active, at their newest versions, that have not
  ended so, only one is: the read sent later's. An
  issue's plan names its sprint but not the sprint's board. An ended sprint
  leaves the Plan page and takes no placement, and while one that may have ended after the plan's
  read was answered held any issue, the Plan page counts no sprint's issues, since a close may have
  rolled them over to any of them. One may have when the plan's read lists it, or when the page
  first knew of it only after it sent that read, as of a sprint someone added, started, and closed
  since; one the page knew of before, which the read leaves out, had ended before. It held one when
  the plan's read counted one it left out, or when any plan the page has of an issue, from a read
  as it listed the issue or from the server's answer to a write, has the issue in it, whatever name
  the issue shows under now, or none. Everything the page
  decides of the board's sprints goes by that word too, never by one read: which sprints a
  placement or its Retry may go into, each sprint's newest version, and which ended
  (**Failures**). Done shows a closed issue, and a sprint of the
  plan lists one, whenever the server's window by that clock and that sprint would when a later
  write comes, whichever read lists the issue, and the ends of the columns and lists are found
  among those: a later clock, or a close or deletion, takes out of Done and the plan's sprints
  those closed before their windows, also when the page holds no read of the board, and the plan
  counts them among the issues it leaves out; a start, or an earlier first day, shows in Done and
  the sprint those closed since its first day that either read lists. Whether the reads listed
  every such issue is apart: Done says its cards have not all loaded while the board's read did
  not reach back that far, and the Plan page does not count a sprint's issues once it lists one
  that its read counted among those it left out. Without an
  active sprint, the board shows every issue, offers no switch, and says nothing of
  sprints.
- **Refresh.** The board reads itself again every minute and when the window gets focus. A change to
  a card's title, labels, assignees, milestone, comments, or plan other than its rank shows at once,
  unless it takes the card into or out of the active filters. That, and a change to the layout, a
  card added, removed, moved, or reordered, another repository's issue in a card's place under its
  name, or a column added, removed, or moved, wait while the user uses the board: while a mouse or
  pen is over the columns or a card's menu, for a second after a touch or a scroll in them, while
  the new-issue composer shows, and during a drag. Focus does not count, and a change only to cards
  the filters hide never waits. Meanwhile the header shows a
  "Changes waiting" button, and the layout lands once the use ends. Until then the board says of
  its cards what the read they came from says: which repositories failed, whether a column or the
  sprint has no issues, and how much of the sprint is done. The user's own writes, the read
  that follows them, the user's filter changes, Refresh (`R`), and the button show at once.
  Once the user's last pending write of the organization ends, every board and plan of it is
  read again, also one first opened while the write was saving, so none keeps an answer read
  before the write. A read in flight when one of the user's writes is saved starts again, so it
  never shows the write's issue where it was.
  A dropped card that is no longer on the board does not move, and a notice says so. A column
  dropped while the column order waits does not move, and a notice says to try again. Either
  way, what waits lands. When a layout change lands that the user did not make, Refresh's
  included, screen readers hear one line such as "Board updated: 2 added, 1 moved", counting
  the cards the filters show, each board by its own active sprint, and another repository's issue
  in a card's place under its name as one removed and one added, though not for the board's
  first successful read after it opens,
  even when a hold delays it. Keyboard focus on a card that changed column follows the card.
- **Who arranges.** Only members of the organization may move, reorder, or add cards, and add,
  change, or delete boards, as `/user/orgs` lists them for the user's token. Anyone
  may change a card's labels, milestone, or assignees, or comment; Forgejo decides. Forgejo
  authorizes each issue write as the user, so Tabulo does not check push access. Cards of
  archived repositories cannot be moved, added, edited, or commented on.
- **Repository access.** Forgejo decides which of a board's repositories each user can read. A
  repository the user cannot read is left out of the board without being named, so a board
  does not reveal the names of private repositories, only how many it leaves out. A change to
  a board keeps the stored repositories the user cannot read, so members with different access
  can share one board, unless the member asks to drop them. Only users who can see the
  organization in Forgejo can list or read its boards.
- **Address.** `/board/<org>` opens the default board and `/board/<org>/<id>` another board.
  An address with the old `repos` parameter opens the board and ignores it. Both take the
  client-side filters `q` (title words, or `#number` for one issue number), `assignee` (a
  login, `@me` for the viewer, or `@none`), `label` (a full label name or `@none`), and
  `milestone` (a title or `@none`). `assignee` and `label` can repeat; a card matches any of
  their values. `sprint=all` shows every issue of a board with an active sprint (**Sprint**).
  `card=<repo>#<number>` opens that card's details, and `cardRepo=<id>`, the Forgejo id of its
  repository, which every link to a card names, keeps them on that issue, in a new tab and after
  Back and Forward too, and once a read lists it under its repository's new name. While the board
  holds still and a newer read of any board or plan read the name a card shows as another
  repository's, the card and its details link nothing to Forgejo (**Forgejo links**). An address without `cardRepo` gets the id of the card it first shows. When a board read sent since the
  address named the card lists the name only as another repository's issue, as after a rename,
  and no write of the member's is on its way, the details close with a notice ("web#9 is now
  another issue"); a cached board that does not list the issue reads itself again before it says
  so. When such a read does not list the issue at all, the details close with a notice that it is
  not on this board, unless the read failed to load its repository: the one `cardRepo` names, under
  the newest name the server gave it this session (`panelRepoFailed`), else the address's name.
  The details then stay open on the card as they last showed it (`panelCardNow`). While the board
  as it is now does not have the issue, by its identity, also while a held layout still shows it,
  the details offer no move, previous, or next, and the columns mark no card as open, whatever card
  the board lists under its key (`panelOnBoard`, `panelCards`).
  The board as it is now decides, not as the page holds it while the member uses it. Logins cannot contain `@`; a milestone titled `@none` cannot be
  chosen by name.

| Endpoint | Result |
|---|---|
| `GET /api/orgs` | The organizations the user belongs to. |
| `GET /api/orgs/:org/repos` | The organization's repositories the user can see, each with its Forgejo id, `repoId`, which a rename keeps, and `archived`. |
| `GET /api/boards?org=` | The organization's boards, `{ boards }`, each with `id` and `name`, the default board first and the others by name. |
| `POST /api/boards` | Adds a board and answers with `{ board }`. |
| `POST /api/boards/update` | Changes a board and answers with `{ board }`. |
| `POST /api/boards/delete` | Deletes a board and answers with `{}`. |
| `GET /api/board?org=&board=` | The board, `columns` (the shown columns), `allColumns` (every column in the board's order), cards, `viewerCanArrange`, `failedRepos`, `readRepos` (the repositories whose issues the read listed, `[{ repo, repoId }]`: each of the board's repositories it read under that name, with its Forgejo id, whatever columns it shows, never one in `failedRepos`), `closedSince` (the start of the Done window, as an ISO time), `sprint` (the board's active sprint, or null), `sprintSince` (since when Done shows the sprint's closed issues, as an ISO time, or null without a sprint), and `sprintLimit` (how far back a read lists a sprint's closed issues at most: 90 days before it, as an ISO time). `board` is a board id and defaults to `default`. |
| `POST /api/board/move` | Moves one card and answers with `{ card, orderSaved, was }`. |
| `POST /api/board/issues` | Creates an issue in a column and answers with `{ card, orderSaved, planSaved, sprintState, activeSprint }`. |
| `POST /api/board/assignees` | Adds or removes one assignee and answers with `{ card }`. |
| `POST /api/board/labels` | Adds or removes one label and answers with `{ card }`. |
| `POST /api/board/milestone` | Sets or clears the milestone and answers with `{ card }`. |
| `POST /api/board/comment` | Comments on the issue and answers with `{ comment }`. |
| `GET /api/board/issue?org=&repo=&repoId=&number=` | The card's description and latest 20 comments as HTML, `{ key, bodyHtml, comments, commentCount }`. |
| `GET /api/board/issue-pulls?org=&repo=&repoId=&number=` | The pull requests that reference the card's issue, `{ key, pullRequests, complete }`. |
| `GET /api/board/issue-options?org=&repo=&repoId=` | The labels, open milestones, and assignable users a card of the repository can take, `{ labels, milestones, assignees }`. Each label is `{ id, name, color, org }`, `org` true for the organization's and false for the repository's. 409 `repo_replaced` when the repository, read before and after them, has another id than `repoId`. |

A column in an answer, of a board's `columns` and `allColumns` and a plan's `columns`, is
`{ _tag, key, title }`: Todo, Done, or a Status column, whose `label` is the organization's status
label of its key, `{ id, name, color, exclusive }`, with whether it is exclusive as the server read
it.

A card in an answer names its issue's labels in `labels`: every label once, in the order Forgejo
answers them, each `{ id, name, color, exclusive, org, column }`, where `org` says whether it is
the organization's, else the issue's repository's, and `column` whether the board layout the
server read the issue by counts it as a status column's label, which goes by its name alone. With
`state` they are the issue's status, and `column` names the column of the first label that is a
column's, else Todo, or Done for a closed issue. A card shows the others as chips.

A board in an answer is `{ id, name, repos, unreadableRepos, columns, hidden, version }`.
`repos` holds only the repositories the user can read, and `unreadableRepos` counts the others
without naming them. `columns` is the stored column order as column keys, and `hidden` the
keys of the hidden columns. Board ids are compared without regard to case; text that cannot be
a board id names no board.

`POST /api/boards` takes `{ org, name, repos }`. `POST /api/boards/update` takes
`{ org, board, version, name, repos, columns, hidden, dropUnreadable }` and replaces those
fields. `POST /api/boards/delete` takes `{ org, board, version }`. `repos` is 1 to 20
repository names without duplicates, compared without regard to case. `columns` and `hidden`
are column keys without duplicates, at most 200 characters each; a key the organization has no
column for is kept and skipped when the board is read. The server:

1. Answers 400 to an invalid name, repository name, or key, and to deleting the default board.
2. Answers 403 unless the user is a member of the organization, and 404 with the code
   `board_not_found` when the organization has no such board.
3. Answers 409 and changes nothing when `version` is not the board's current version, because
   someone changed the board since the user loaded it. The default board's version is 0 until
   it is first stored. A new board starts at 1, and every change adds 1.
4. Answers 400 when `repos` names a repository the user cannot read, so a board never stores a
   name that its author could not see, and to a 51st board of the organization.
5. Keeps, in an update, the stored repositories the user cannot read, in addition to `repos`,
   and answers 400 when the two together are more than 20. With `dropUnreadable: true` it
   stores only `repos`. A repository that was deleted, renamed, or transferred is unreadable
   to everyone under its stored name, so this is the way to free its place.

`GET /api/boards` and `GET /api/board` answer 404 when Forgejo does not show the organization
to the user, and `GET /api/board` also, with the code `board_not_found`, when Forgejo shows the
organization but it has no such board. It reads the
board, the organization's labels, and whether the user is a member, then for each of the
board's repositories the repository, its open issues, and the issues closed since the start of
the Done window, or since the active sprint's first day, at most 90 days back, when that is
earlier. An issue that closes or reopens between the two listings is in both, and is a
card once, as the listing that Forgejo updated it in last has it. Forgejo keeps that time to the
second, so when both listings have the same time and differ in state, the issue is read once more,
and that read decides; when it fails, the repository fails to load. A repository the user cannot
read is left out, unnamed, and so is one whose
issue listings list an issue of another repository than its own read answered, and two whose
own reads answered the same repository, because a rename between the reads moved a name. Another
repository that fails to load is listed in `failedRepos` with a message, and the other
repositories still show. So is a repository whose open issues, or issues closed since the start
of the Done window, need more than 100 pages, with the message "Too many open issues for Tabulo
to read in one request" or "Too many recently closed issues for Tabulo to read in one request",
and none of its issues is a card, because part of them would show the others as moved or
closed. Forgejo pages a listing by position, so an issue that closes or reopens while Tabulo reads
the pages moves the issues after it: one is then missed or read twice. When a page counts a
different total than another or repeats an issue, Tabulo reads no further page of either listing
and reads both again once, after the board's other repositories, so the second read
cannot take the requests theirs need; when they
change again, the repository is listed with the message "The repository's issues changed while
Tabulo read them", and none of its issues is a card. When the repository's own read fails, the
user can read it only if the organization's repository listing shows it. If that listing fails
too, the board answers with the listing's error instead of guessing. The columns depend on every label, so when the labels
need more than 100 pages, the board and `POST /api/board/move` answer HTTP 503 with
`{ error: "Too many Forgejo pages for one request; choose fewer repositories", code:
"page_budget_exhausted" }` instead of using part of them. It then reads the plans of the cards it
answers, and the board's active sprint with them in one D1 batch, so a card's sprint and the
board's agree: a closed card shows when it closed within the Done window, or is in that sprint and
closed since `sprintSince`, the sprint's first day or the start of the closed listings when that
is later, so a sprint that started while the board read shows only the closed issues the listings
reached, which the page tells by `sprintLimit`. Each card carries its `plan`, as the Plan section
describes it, or null for a New issue, and the cards come in the order **Card order** gives. A
board read writes nothing, and hiding a column changes no plan.
Moves and new issues name the board they were made on; card edits do not. A move changes the
issue's column on every board.

`POST /api/board/move` takes `{ org, board, repo, repoId, number, fromColumn, toColumn, place }`.
`board` is the board the move was made on, and `repoId` the Forgejo id of the card's repository as
the member saw it (`repoId` of the card), for a drag as the board showed the card when the member
pressed it. `fromColumn` is the column the client showed the card in, or, for a move made on the
board while the member's earlier moves of the issue were on their way, the column the last of them
moves it to, by the issue's repository id and number, whatever name each move named it by; for a
drag whose board shows another repository's issue under the key by the drop, the column the board
showed the pressed card in. An issue of another repository that a read shows under the same key since is another
issue: a move rests on none of its moves, and the boards show no move of the first issue on it. Undo and Retry send the column their notice names. `place` is one of:

- `{ _tag: "Between", afterKey, afterRepoId, beforeKey, beforeRepoId }`: the planned cards
  shown directly above and below the drop. Either key may be null, not both. Keys are
  `owner/repo#number`, lowercased, in the request's organization, at most 200 characters. Each key
  that is not null comes with its id, the repository id the page showed that neighbour with, and a
  null key with none; the server answers 400 to a neighbour without its id, and takes an issue of
  another repository under the key, or of a repository another organization holds now, as a
  neighbour that is no longer there. A repository the organization renamed since answers the key
  with the issue the page showed, since Forgejo redirects its old name, so that neighbour stands
  wherever its issue is now. The page names the id of each neighbour as the board the member
  dropped on showed it, a held one included, and of a new
  issue once the server answered it; Retry names the ids the failed move named, and a Retry beside
  a new issue whose creation failed is not sent. While the move waits, the board shows it nowhere
  when it has another repository's issue under a neighbour's key, or the newest word the page has
  of the key's repository name gives it to another repository or of the neighbour's repository
  puts it in another organization, whatever copy of the issue the move kept (Plan), since the
  server reads the neighbour by that key. A refusal of a write or read under that name and the
  neighbour's repository id as another repository's (409 `issue_replaced` or `repo_replaced`) is
  such a word while the page knows it (**Forgejo links**).
- `{ _tag: "End", end }`: the `top` or `bottom` of the column's planned cards, which the server
  finds. A drop among the cards without a plan sends the bottom, and a drop at the top of the
  column with no planned card below it sends the top.
- `{ _tag: "Rank", rank }`: the rank the card had before a move that Undo takes back, up to 4,096
  base 62 digits. The limit holds for requests only, not for the ranks the plan stores; ranks grow
  a digit or two as drops narrow a gap, so Tabulo's own stay far below it.

The server makes every check before it writes anything:

1. Answers 400 to an invalid name, key, rank, or place, a neighbour without its repository id
   among them, and a place whose two keys, or a key and the card, name one issue by repository id
   and number, as under a renamed repository's old and new names, 404 with the code
   `board_not_found` when the organization has no such board, and 403 unless the user is a member of the organization or
   if the repository is archived.
2. Answers 409 with the code `off_board` when the board does not read the card's repository, as
   after a settings save since the move was made, or when Forgejo answers the repository under
   another full name, because it was renamed or transferred, so the board no longer shows it under
   that name, and 409 with the code `column_hidden` when the board hides `toColumn`. The name
   counts in the read of the repository and in the read of the issue, which a rename between the
   two gives the new name. The message names the repository or the column. It answers 409 with
   the code `issue_replaced` when the repository read answers another id than `repoId`: the
   repository the member saw was renamed away and another took its name, so the number names
   another issue, also when the issue read, a neighbour's read, the organization's labels, or the
   listing of its repositories for the unchanged default board fail, since the other repository may
   not have the issue. Forgejo writes an issue by its repository's name, so a move reads the repository again
   right before each of its Forgejo writes and, when it writes nothing in Forgejo because the card
   stays in its column, before it stores the plan. It checks that each answer and read back of the
   issue is of `repoId`, and reads the issue back after adding a label, since Forgejo answers that
   write with the labels alone. It then removes another column's label only when both answers have
   it under the same name and the label added is still there, so a change someone made in between
   stays. When another repository took the name during the move, it answers
   `issue_replaced` before its first write, and when the repository was renamed or transferred,
   `off_board`; once Forgejo applied a write, either answers 502 `move_partly_applied`. Only the moment between such a read and the write stays open. Each such read is one
   Forgejo request a move makes beyond its reads of the board, the issue, and its neighbours. The
   server checks the repository's name and id, and the name and repository id the issue read
   answers (`board_changed` for an issue of another repository than the one read, as in 3), before
   a neighbour's read, the organization's labels, or the unchanged default board's listing fail,
   and before whether the issue is a pull request or the repository is archived, as a placement
   does.
3. Checks that the user's board is current. If the issue read names another repository id than
   the repository read, because another repository was renamed into the name between the two
   reads, if Forgejo has the card in another column than `fromColumn`, if `afterKey` or
   `beforeKey` has no plan, is not in the destination column,
   names an issue the user cannot read, or names one of another repository than its id or of a
   repository of another organization now, or if `beforeKey` sorts before `afterKey`, it answers
   409 with the code `board_changed` and changes nothing in Forgejo or in the plan. It answers
   the same when another plan has the rank of the neighbour the drop starts from, or `rank`
   itself, because no rank fits between equal ranks. Acting on the stale view could undo someone
   else's change. A neighbour the user cannot read answers as one that is not in the column, so
   the answer does not tell which issues of a repository they cannot read exist. It reads each
   neighbour's issue once, and that read gives its column and its repository's id.
4. For an end, reads the board's repositories as `GET /api/board` does and takes the first or last
   planned card it shows in `toColumn`, leaving out the moved card. When a repository's listing
   fails or needs more than 100 pages, it answers 503 with the code `board_read_failed` and
   changes nothing, since the end may be among that repository's issues. A repository the user
   cannot read does not count.
5. If the column changes, writes to Forgejo as the user. To a status column it adds that label, and
   Forgejo removes the issue's other labels in the same exclusive scope; Tabulo then removes any
   other label named like a column that is left, such as a repository's non-exclusive one. To Todo
   it removes each status column label. To Done it closes the issue. From Done it changes the labels
   first, then reopens the issue. It never replaces the whole label set, so labels changed in
   Forgejo meanwhile survive. Tabulo removes an organization label by its name and a repository
   label by its id. Forgejo 15 and later find the label a removal names as a name among the
   repository's labels, then among the organization's, and only then as a repository label's id,
   so a repository label of an organization label's name, or a label of either named a repository
   label's id, takes the removal. Tabulo reads the repository's labels whenever a move removes one,
   and refuses with 403 before writing anything a move that would remove a label Forgejo finds
   another label for: to Todo, each column label it removes; to a status column, each the addition
   leaves, as one of another exclusive scope. The refusal says `<owner/repo> has its own label named
   <name>`, or `<org> has a label named <name>` for the organization's, `which Forgejo removes in
   place of the organization's` for a removal by name, or `in place of <label>, whose id is <id>`
   for one by id, `so Tabulo cannot remove it. Rename one of them in Forgejo`. The `labels` card
   edit refuses a removal so too. Tabulo checks every removal so right before it, each label the
   addition leaves included, as one someone gave the issue after Tabulo read it, reading the
   repository's labels then if it had not; when one would remove another label, it removes none
   and answers 502 saying Forgejo applied part of the move, with the refusal's words.
   It also reads the issue back after each removal and treats a label still there as a refusal. A
   Forgejo refusal of the first write answers with its status and changes nothing; a failure after
   an earlier write answers 502 saying Forgejo applied part of the move. A move that leaves the
   issue in another column stores no plan.
6. Stores the moved card's rank by the plan's **Order** rule, directly after `afterKey` or the
   bottom card and before the next larger rank in the organization, or directly before
   `beforeKey` or the top card, and keeps its sprint, estimate, and epic. A rank puts the card where
   that rank sorts among the other plans. An end of a column without planned cards keeps a
   planned card's rank and ranks a card without a plan after every other plan. Cards the user
   cannot see keep their places. If D1 fails or refuses the placement here, after the Forgejo
   write, it answers 200 with `orderSaved: false`. The answer's card has its plan as stored;
   after a refusal the server reads it again, since someone else changed it. The answer's `was`
   holds the column and the rank, or null, the card had before the move, which Undo sends back.

`POST /api/board/issues` takes `{ org, board, repo, repoId, title, column }` and an optional
`sprint`, the id of the sprint the issue joins. `repoId` is the Forgejo id of the repository the
member chose, as the organization's repository listing named it. The title is trimmed text of 1 to
255 characters. A new issue shows first in its column on the board it was made on, so it
ranks before a card the filters hide too, which keeps it first once the filters change. The
server makes every check, and reads the column's top, before Forgejo creates the issue:

1. Answers 400 to an invalid name or title, 404 with the code `board_not_found` when the
   organization has no such board, and 403 unless the user is a member of the organization or if
   the repository is archived.
2. Answers 400 if `column` is Done, and 409 with the code `board_changed` if it is no current
   column, such as a status label removed since the user's board was loaded.
3. Answers 409 with the code `off_board` when the board does not read the repository, or when
   Forgejo answers the repository under another full name, and `column_hidden` when the board
   hides `column`, as a move does. It answers 409 with the code `repo_replaced` when the
   repository read answers another id than `repoId`: the repository the member chose was renamed
   away and another took its name, which a new issue names as `GET /api/board/issue-options`
   does, since it names no issue yet. Only the repository's name and id are checked before
   whether the repository is archived; the rest comes after step 2. With a `sprint` of the organization that
   belongs to a board that does not list the repository, it answers 400. A sprint that is gone is
   no refusal.
4. Reads the board's repositories and takes the first planned card it shows in `column`, as a move
   to the top does, and answers 503 with the code `board_read_failed` when a repository's listing
   fails or needs more than 100 pages.
5. Reads the repository again right before it creates the issue, since the reads of step 4 take
   a while and Forgejo creates an issue by its repository's name, and answers `off_board` or
   `repo_replaced` as in step 3, creating nothing. Only the moment between that read and the
   creation stays open. Creates the issue in Forgejo as the user, with the column's status label
   for a status column. Forgejo drops the label without an error when the user cannot write the
   repository's issues; the card then lands in Todo. A Forgejo refusal answers with its status.
   Forgejo follows a rename or transfer of the repository since that read to its new name and
   creates the issue there. The answer's card then names the issue there, which the board shows
   only when it reads that name too, as once another of its repositories was renamed away and this
   one took its name, and the issue gets no plan, with `orderSaved: false`; the notice names where
   it is and claims nothing of the board; the page puts a card of another
   organization on none of its boards and plans, as for a card edit. An issue Forgejo answers in
   another repository than `repoId`, one that took the name in that moment, gets no plan either;
   the answer's card names it under that repository's id, and the notice says it went to another
   repository than the one chosen, the one that took the name when the answer names it so, before
   it says what any rename would.
6. Gives the new issue a plan ranked directly before that card, so it shows first in its column.
   When the column has no planned card, or the issue landed in another column, it ranks after
   every other plan, which shows it first in a column without planned cards. With `sprint`, the
   plan is in that sprint; when the sprint closed, was deleted, or holds 200 issues by then, the
   plan is in the backlog at the same rank. The write only inserts: a plan someone saved for the
   new issue meanwhile, as an Add to backlog of it as New, stays, and the answer's card has that
   plan, with `orderSaved` and `planSaved` false. If D1 fails or refuses the placement here, it
   answers 200 with `orderSaved: false` and a card without a plan. `planSaved` says whether the
   plan Tabulo created is in the list the request named: the sprint, or the backlog without one.
   `sprintState` is the state of the sprint that plan joined, `planned` or `active`, as the write
   that saved it read it, and null for a plan in no sprint or none saved. `activeSprint` is the
   board's active sprint, its `id` and `name`, as the write of the plan read it, and null when the
   board had none or no write of the plan answered.

The card edits `POST /api/board/assignees`, `labels`, `milestone`, and `comment` take
`{ org, repo, repoId, number }` and their own fields, where `repoId` is the Forgejo id of the
repository the member saw the issue in. Each answers 400 to an invalid name, number, or field,
409 with the code `issue_replaced` when the repository's read answers another repository id than
`repoId`, and 403 if the repository is archived, before it writes. A comment reads the repository
right before its write. The assignee, label, and milestone edits also read the issue, and answer
409 `issue_replaced` when it is of another repository, also when the issue read fails after the
repository's answered another id, and 400 to a pull request. Such an edit that finds the issue
already as asked writes nothing. One that writes reads the repository once more right before its
write, one Forgejo request beyond its reads of the repository and the issue, and answers 409
`issue_replaced` when that read answers another id, or when the issue Forgejo answers to its
write, or reads back after it, is of another repository: another repository took the name in the
moment between that read and the write, so the write may have changed that repository's issue, and
no card is answered. A label edit that adds a label reads the issue back, since Forgejo answers
that write with the labels alone. A rename that keeps the repository's id changes nothing: Forgejo redirects
the old name to the repository. A Forgejo refusal answers with its status. Forgejo ignores some writes without an error when the user may not make
them; when the issue is still not as asked after the write, Tabulo answers 403. Every edit but
`comment` answers with the card as the board shows it, with its plan, named by the repository's
full name in the issue Forgejo answered the write with: its key, `repo`, and `url` name the
repository Forgejo wrote, also after a rename or transfer that kept its id in the moment before
the write. The page puts a card answered under another organization, as after a transfer, on
none of that organization's boards and plans, as a board read leaves out a repository that
answers under another full name, nor any other issue of its repository under the name it had there
(**Newest reads**), and a card under a new name only on the boards that read it.
Either way it takes the issue, by its repository id and number, off every board and plan that
lists it under the name it had before, so no board shows it twice, and one that reads only that
name shows it no more, as its next read would, also while that read fails. A plan that then lists
the issue nowhere, while it is in one of the board's sprints, counts it among that sprint's issues
the plan leaves out (`unlisted`), as the server does, until the plan's next read counts them. So
does a plan that listed another repository's issue under the card's name, which the card takes:
each issue counts by its own newest plan, never by the plan of the issue that took its name. It
counts once however often answers take it off and put it back, none while the plan lists it again
under any name, as once its repository took its old name back, and in the sprint its plan has now,
also the one a deletion or close of its sprint on its way moves it to. The card's plan is the
plan of the organization the request named, where the server read it, also when the card is
answered under another organization: the page keeps it as the issue's newest plan there
(**Newest reads**), and a plan that listed the issue keeps counting it by the latest plan it was
answered, never by an answer that came later with an older one.

- `assignees` takes `{ login, assigned }`. Forgejo has no endpoint that adds a single
  assignee, so Tabulo reads the assignees and writes the whole list with the login added or
  removed. An assignee change made by someone else between the read and the write is lost.
  Forgejo ignores the list when the user cannot write the repository's issues.
- `labels` takes `{ labelId, present }` and adds or removes that one label, never the set. A
  status column label answers 400, because a card changes column only through a move. Forgejo
  ignores a label id it does not know. A removal that Forgejo would find another label for answers
  403 before any write, as a move's does (step 5 of `POST /api/board/move`).
- `milestone` takes `{ milestoneId }`, a milestone id or null. Null sends `milestone: 0`,
  which clears it. Forgejo answers 403 when the user cannot write the repository's issues and
  500 (Tabulo answers 502) for a milestone the repository does not have.
- `comment` takes `{ body }`, trimmed text of 1 to 65,535 characters, and answers with the new
  comment, its body rendered as in `GET /api/board/issue`, under the name the request named the
  repository by. When the render fails after the
  comment is posted, the answer carries the comment's text as escaped HTML instead, so that a
  token refresh does not post it twice. Anyone who can read the repository
  may comment unless Forgejo has locked the issue.

`GET /api/board/issue` and `GET /api/board/issue-pulls` take `repoId`, the Forgejo id of the
repository the member saw the issue in, and answer 400 without it. Forgejo reads an issue by its
repository's name, so each reads the repository's id before and after the rest: `issue` reads the
repository, the comments, then the issue, and `issue-pulls` the repository, the timeline, then the
repository again. Each answers 409 with the code `issue_replaced` when either read answers another
repository id than `repoId`, since another repository took the name and the number names another
issue, which that repository may not have: when the issue read fails, `issue` reads the repository
for its id, and a failed read answers only once the id is `repoId`. A panel that asks while another
repository has the name is refused, though the name comes back before the last read. Only a name
that moved away and back between the first read and the last goes unseen.

`GET /api/board/issue` reads the issue's description and its comments and has Forgejo render
them (`POST /api/v1/markdown` in `comment` mode, as Forgejo shows an issue), at most four at
once. Forgejo does not page an issue's comments, so Tabulo reads them all and answers the
latest 20, oldest first, with `commentCount` for all of them. Each comment is
`{ id, author, createdAt, bodyHtml, repo, repoId }`: `repo` is the `owner/name` Forgejo rendered
it under, the name the request named the repository by, which its links into the repository
carry, and `repoId` that repository's id. Empty text answers `""` without
a render. Anyone who can read the repository may ask; Forgejo
answers 404 for an issue the user cannot see. The client sanitizes the HTML again before
showing it.

The card's details list the pull requests whose title or description references the issue, so
a lead can see whether work on it is in flight. Pull requests stay off the board itself.
`GET /api/board/issue-pulls` reads them from the issue's timeline, where Forgejo records a
`pull_ref` event for each such reference and leaves out pull requests the user cannot read.
Issues and comments that reference the issue do not count. It is a separate route from
`GET /api/board/issue`, so a timeline failure leaves the description and comments in place.
Anyone who can read the repository may ask; Forgejo answers 404 for an issue the user cannot
see. Each entry of `pullRequests` is `{ key, repo, repoId, number, title, url, state, reference }`:

- `key` is `owner/repo#number`, lowercased like a card key, `repo` is `owner/repo`, and
  `repoId` the Forgejo id of that repository.
- `state` is `merged` for a merged pull request, `closed` for one closed without merging,
  `draft` for an open draft, and `open` otherwise.
- `reference` is `closes` when a reference uses a closing keyword, such as `Closes #12`, and
  `mentions` otherwise. Forgejo closes the issue only when the pull request merges into the
  default branch. Tabulo does not read each pull request's base branch, which would cost a
  request per pull request, so `closes` says only that the keyword is there.
- A reference that a later edit removed is neutered in Forgejo and does not count. A pull
  request that references the issue more than once has one entry, `closes` if any of its
  references closes, and otherwise as its latest reference has it. Entries are told apart by
  `repoId` and number, so the pull requests of two repositories that held one name while the
  timeline was read keep one entry each. Tabulo names each pull request, key and link, as its
  repository is named now, changing only the repository's name before `/pulls/` in the link, and
  writing its number as Forgejo does: the issue's own repository as Tabulo read it after the
  timeline, and each other one read by its id. A pull request whose repository Tabulo did not
  read, or that read does not answer, or whose link is not an `http` or `https` one, or has a path
  that does not end in its repository's name, `/pulls/`, and its number, read as Forgejo reads one
  (`+10` and `010` are 10), or has a query or fragment, leaves the list, and so do those of two
  repositories read under one name; `complete` is then false. Forgejo's rejection of the token on
  any of these reads reads them all again with a refreshed one.
- Open pull requests come first, then drafts, merged, and closed ones, each by repository
  and number.

Tabulo reads at most 20 timeline pages (1,000 events) and repositories by id, together, and the
repository once, so with one token refresh a request makes at most 44 Forgejo requests. `complete`
is false when Tabulo stops at the 20th page before the timeline's end, or leaves out a pull request
as above, so Forgejo may list more pull requests; the panel then says Tabulo could not read every
pull request that references the issue. Forgejo drops references the user cannot
read after it cuts a page, so a page made only of such references comes back empty and ends the
read early, and `complete` does not say so. The panel
shows the section between the card's properties and its description, and only when a pull request
references the issue, when the read fails, or when `complete` is false; while the read is in flight
it shows nothing. It writes the reference as `#12` in the card's repository, `repo#12` in another
repository of the organization, and `owner/repo#12` beyond it.

### Plan

A board's plan is its New issues, its backlog, and its sprints. The Plan page lists the open issues
of the board's repositories, whatever columns the board hides, and the issues of its planned and
active sprints that closed within the plan's window: since the earlier of the Done window's start
and the active sprint's first day (UTC), so the sprint's finished work stays in it, and never more
than 90 days back, so neither a sprint with a wrong year nor a long Done window lists a year of
closed issues; the board's Done column keeps its own window. The board's sprints, the active one
first and then the planned ones by first day, sit above the backlog in plan order, beside New on a
wide screen and above it on a narrow one. An issue in another board's sprint
is in none of the lists, and a line below the backlog says how many there are. A member drags an
issue from New into the backlog or a sprint, or within or between them, to place it there, by
pointer or by keyboard; the arrow keys move it through the rows of every list in turn, and the
announcements name the list and the place, such as 2 of 3 in Sprint 1. A drop places the issue the
member picked up, by its repository's id and number: when the plan no longer lists that issue under
the key it had then, as when a read during the drag gave the key to an issue whose repository took
the name, nothing is sent and the page says "web#9 did not move. It changed while you moved it, so
nothing was saved. Move it again.", or "It is no longer in this plan, so nothing was saved." when
the plan lists that issue under no key. A move from an issue's menu places the issue the menu was
opened on, alike, and so do the preview's Sprint and Points pickers, which close when the preview
shows another issue under the name; an estimate that does not reach the issue the picker was opened
on sends nothing, and the page says "The estimate of web#9 was not saved. It changed while you
estimated it, so nothing was saved. Estimate it again." An issue's menu puts it at
the top or the bottom of its list, moves it to the top of the backlog or the bottom of another
sprint, or, for a New issue, adds it at either end of the backlog or the bottom of a sprint, and a
New issue's row also adds it at the bottom of the backlog with one press. Where a menu or a picker
offers sprints that share a name, each says its days, after its place among those that share them
too, such as "2 of 2 · Dec 15 – 28", and a hint too long for its menu wraps. The preview says
where the plan has the issue: its list and place, such as In Sprint 1, 3 of 12, or New, with Add to backlog, which adds it at the bottom; focus
on the button moves to the issue's new place, and back to the button when the server refuses the
add. Beneath it, **Sprint** shows the issue's sprint while it has one or the board has sprints, and
a member picks another sprint or the backlog there, which puts the issue at the bottom of a sprint,
and at the top of the backlog, or its bottom for a New issue, whose picker marks no choice as its
own, so None puts it in the backlog as Add to backlog does. The issue is New or planned as the
preview shows it when the member chooses, as the picker marks it, also when a refresh while the
picker was open planned it. Beneath that, **Points** shows the issue's estimate, and a member sets
it there: a picker takes a typed whole number from 0 to 100 with Enter or its return button, or one
of the common estimates 0, 1, 2, 3, 5, 8, 13, 20, 40, and 100 with one press, and Clear estimate
removes it. Enter on an empty field clears it too. Anything else typed, such as 2.5, 101, or a word,
keeps the picker open with a hint that an estimate is a whole number, and sends nothing. The arrow
keys move from the field through the common estimates, and down from the last row to Clear estimate
when there is one. A digit pressed on the closed picker opens it with the digit typed, and one
pressed on a common estimate goes on in the field after what was typed. On a touch screen the picker
opens on the chosen estimate, or the first, so no keyboard covers them. The picker says that an
estimate puts a New issue at the bottom of the backlog, and the page says the issue was added when
the server answers the plan the estimate gave it, new in the backlog; an issue someone placed before
the estimate came keeps that place, and the page says only that it was estimated, such as "Estimated
api#1 at 5 points. It keeps its place in the plan." For a screen reader the issue's preview says
that the estimate is saving, names the points once the server saved them while the issue shows them,
says that they were not saved, or, when the answer was lost, that the estimate could not be
confirmed until a read of the plan shows the issue with those points, and then names them as saved;
it says so also once the member left the page and came back to the preview, and another issue's
preview says nothing of it, also one whose repository took the estimated issue's name since: the
page keeps the news by the issue's repository id and number. Beneath **Points**, **Epic** shows the
issue's epic, and a member picks another there, or None, which takes the issue out of its epic. The
picker lists the organization's open epics by title, which a search field narrows, read as it
opens and every minute while it stays open. While a write of the organization is on its way it
reads nothing, also when it opens then, with nothing read before or with the epics it read last
time, and offers no retry of a failed read; the write's end reads them, so an epic renamed
meanwhile shows its new title in the picker as on the issue. It shows an epic's id after its
title when another open epic has that title, case and accents aside, as the server orders titles;
the Epics page shows a card's id alike when
another listed epic has its title. The issue's epic, when the open epics leave it out, shows as
chosen, as not among the open epics, and cannot be chosen. An epic puts a New issue at the bottom of
the backlog, which the picker says, and the page then says "Added api#1 to the backlog", or, when
someone placed it first, "Added api#1 to “Checkout”. It keeps its place in the plan." A choice the
server refused says only why it was not saved, such as “The epic is closed, and a closed epic takes
no issue.” One whose answer was lost says that it could not be confirmed, quoting no answer, until
a read of the plan shows the issue in that epic. No choice is sent again. Each row of a backlog
issue with an estimate shows it at its end, in a slot that rows without one keep empty, so the
assignees line up, and its link names the estimate. **Open on board** goes to the issue's card on
the board while the board shows its repository and column. When a refresh no longer lists the issue,
the preview says it is no longer in this plan, or, when its repository failed to load, that its
place could not be refreshed and why, and offers neither Add to backlog, an estimate to change, nor
Open on board. A non-member sees the same lists and estimates, without drag handles or any way to
place or estimate an issue. The page shows a placement or an estimate at once, and the member's
board moves and new issues on their way too, as every board shows them, so the plan and the boards
show the issues they share in one order. A new issue on its way shows in the backlog marked Saving,
and nothing opens or moves it until the server answers. It sends the organization's placements and
estimates one at a time with the board's moves and new issues, in the order the member made them,
and names each one's neighbours from the plan of the board it was made on as the writes before it
left it, so a placement can name an issue that an earlier one put in the backlog, and an issue's
last move lands last. A placement at an end of a list goes to that end of the plan as the server
lists it by the board's newest settings, also before the page shows the issues of a repository that
a settings save added, or that the member could not read when the plan was read: the plan is read
first. When the server refuses a placement, its issue goes back. A placement of an issue that
someone closed after the page listed it changes nothing, Retry's included, and the page says the
issue is closed. A drag to the top or bottom of the backlog, beside an issue on one side only, goes
to that end, as Move to top or bottom does, since the page hides no issue beyond it, and a later
placement at an end still goes to that end. A drop beside an issue rests on the member's writes on
their way that put the issue at its place when the member made the drop, as on the board: the last
board move or new issue that put it in its column, and the last placement, board move, new issue, or
estimate of it while New that gave it a rank, since one to an end where no other issue is planned
keeps the rank it had, as long as the server finds no other issue at that end either. When the
write that gave the issue its rank, or any later board move or placement of it that kept that rank,
went to an end of a list, it also rests on the member's writes on their way made before each such
one that may have decided its end, as on the board, since the server finds that end when that write
comes, and every later write that kept the rank keeps where it put the issue. When the server does not
save one of those writes, or saves such a move without its place, the drop is not sent, and the
page says the issue did not move, naming the issue it was placed next to. A drop beside an issue that is in another
list than the drop's, as after the member's placement of that issue there or deletion of its sprint
failed, goes all the same, and the server refuses it, as below. An estimate
the server refused says so and that the issue keeps the estimate it had, or stays New. One that
failed any other way may have been saved, and the boards and plans that list the issue read
themselves again before the page says anything: when the newest plan of the issue the page was then
ever answered, by its repository id and number, has those points and a higher revision than the
newest the server had answered when the estimate was sent, once the member's writes before it
ended, the estimate was saved, and the page says so. Where the page showed the issue meanwhile
counts for nothing, as when it showed a placement ahead of the estimate that the server then
refused. Otherwise its notice says it could not be confirmed, and "Refreshing the plan…" while the
plan reads itself again, and it closes once a read of a plan shows the issue with those points.
Neither offers Retry: the server refuses a refused estimate again, and one sent again after a save
could undo another member's estimate since. A failed estimate says nothing while a later estimate of
the same issue is on its way, and a stored estimate takes back every earlier notice that one failed.
After a 409 the page reads the plan again and says so, and it never sends a refused placement again
by itself, because the same placement can answer 409 again. A refused placement says nothing while a
later placement of the same issue is on its way, which decides where the issue ends, and a placement
the member makes takes back an earlier notice that its issue did not move, with its Retry, on
whichever board's plan either was made. The page keeps a notice and its Retry by the issue's
repository id and number, never its name: a placement of the issue under a new name since its
repository was renamed takes them back, and one of another issue that took the name takes back
nothing. A Retry chosen after the member placed its issue again sends nothing, since that placement
decides where the issue ends.

A placement's Retry sends the request that failed again: from the lists it named, as the request
went, whatever the page learned since, to the same place, and its notice judges a Retry into or out
of a sprint by those lists. Only the server knows where the issue is once another member may have
moved it, so no other list is safe. When the member's last placement of the issue that was on its way when they made this one
failed too, wherever the page showed the issue, one notice says both, since a later placement of an
issue silences the notice of the one before it: this one's reason first when the two differ, such as
"Could not move api#2 to Sprint 2. Its place in the plan no longer matches the move. Its move to
Sprint 1, which is full, was not saved: a sprint holds at most 200 issues." When that one failed in
a way that says nothing of whether it was saved, the notice says it may not have been saved after
the placement's own reason, such as "Sprint 2 is full: a sprint holds at most 200 issues. Its move
to Sprint 1 may not have been saved." It says so whatever this one failed for, as when the server
refused it for its board, its closed issue, or a deleted sprint, or the page did not send it beside
a write that was not saved, such as "It was closed after the plan listed it, so it did not move. Its
move to Sprint 1 may not have been saved." A notice tells only that placement's failure, not those
of the member's placements before it. The server refuses a placement with `plan_changed` when its
issue is in none of the lists it names, and the notice says only that the issue's place no longer
matches the move: not who moved it, which the page cannot tell (below), nor when, since a Retry
names the lists the failed placement named, from before the page's last read. It says "api#2 did not
move. Its place in the plan no longer matches the move. Refreshing the plan…", also after a
placement of the member's that may not have been saved, such as "Could not move api#2 to Sprint 2.
Its place in the plan no longer matches the move. Its move to Sprint 1 may not have been saved.
Refreshing the plan…" The server says, and the notice with it, when an issue the placement was
dropped beside moved ("An issue it was dropped beside moved meanwhile."), when two issues where it
was dropped share a place in the order ("Two issues where it was dropped share a place in the
order.": the two it was dropped between, or one of them and the issue next to it), and when the
sprint it goes to closed ("Sprint 2 closed meanwhile.") or is full ("Sprint 2 is full: a sprint
holds at most 200 issues. Move an issue out of Sprint 2, then Retry.", the last sentence only while
it offers Retry, and right after the placement's own reason, before what the notice says of the
member's placement before it). A notice names a sprint deleted since as the page showed it when the
member made the move it tells. Retry goes only once the server refused the placement below 500. A
placement that failed any other way, offline or with an answer of 500 and above, Tabulo's own among
them, as when a gateway lost the answer, may have been saved, and another member may have moved the
issue back or reordered the list since, so the server would take it twice: its notice offers no
Retry and says the move could not be confirmed, such as "Could not confirm the move of api#1.
Upstream response lost. Refreshing the plan…" It says so whatever code the answer carries, since a
gateway may answer any status with any code. As for sprint writes, the notice closes once a read of
the plan it was made on shows the issue where the member put it: in the list, at the end or between
the issues it was dropped between where the read lists them there, written since the member saw it.
Each of those is the issue of the repository id the drop named, under any name, and a new issue the
key and id it got, so neither a rename nor another repository's issue under the name misleads it.
None shows when the plan, read again as the placement ended, shows it so already. The server refuses
a Retry when the issue is in none of the lists it names, as once someone else moved it. A placement
the server refused with `plan_changed` offers no Retry, since it would be refused again, and neither
does one refused because an issue it was dropped beside moved or shares its place, or for its board,
repository, closed issue, or closed or deleted sprint. One refused because its sprint is full offers
Retry. A Retry into or out of a sprint known to have ended, which the page listed when the member
made the placement and neither read of its board shows open now (**Sprint**), as once someone deleted
or closed it, which a read of the board alone may show, or that a deletion or close of the member's
on its way removes, unless the page will not send that one (**Sprint**), is not offered, and the
notice says which: "The sprint
was deleted or closed meanwhile, so Retry would change nothing.", "The sprint is being deleted, so
Retry would change nothing.", or "The sprint is being closed, so Retry would change nothing." A
sprint the page never listed, as another board's, is not known to have ended: the notice says the
server's refusal, and the server decides a Retry. When the sprint goes after the notice showed,
Retry sends nothing and says so.

A sprint's header names it, says whether it is active or planned, and gives its days, such as Dec 11
– 24, with the years only when they are not all this year's, and its days left, such as 13 days
left, Starts in 14 days, Last day, or Ended 2 days ago, counted from the browser's date. A planned
sprint's header adds its points, and an active sprint with issues shows its progress below the
header: its listed issues done and in all, and their points, with how many issues have no estimate,
such as 2 issues not estimated, while some have points. A closed issue in a sprint shows as
done and keeps its place: it neither drags nor moves from its menu, and a drop beside it counts it
as a neighbour. A member adds a sprint with New sprint in the backlog's header, which a board with
20 planned or active sprints no longer offers, saying why. Whatever else the page shows, it shows
the sprints the plan answers with their menus, and New sprint, so a member can always clear what
keeps the board from being deleted. A plan with no issues to list, as when the member can read none
of the board's repositories or the board has no open issues, says so and offers New sprint below,
and shows the board's sprints beneath, each saying how many issues it holds that the plan does not
list; a sprint that lists none of its issues shows no count in its header. A plan whose repositories
all failed to load shows the error with Retry, New sprint, and the board's sprints in the same way.
A board with no repositories at all offers Open the board instead of New sprint, as its plan has no
issues to put in a sprint, and still shows its sprints. The dialog proposes the next number after
the board's sprints, such as Sprint 3, from the day after the last of them ends for as many days, or
from today for 14 days when the board has none. It says what is wrong with the name or a day once
the member tries to save, and focuses that field; an edit that changes nothing sends nothing. A
sprint's menu starts it while the board has no active sprint, and otherwise says which sprint is
active, so no other starts; before the sprint's first day, Start asks first, focused on Not yet
("Sprint 3 starts Jan 8. Start it now?"), and a sprint started early keeps its days. The menu edits
the sprint's name and days, and deletes the sprint after a confirmation, focused on Keep it, that
says how many issues go back to the backlog in their order and that this cannot be undone; once
deleted, a notice says so, and that its issues are back in the backlog unless the deletion returned
none, as when someone moved them out first, or its answer was lost. The active sprint's menu closes
it after a confirmation, focused on Keep it open, that says how many of its listed issues Forgejo
has closed and their points, which count in History, and how many open ones move on, and asks where.
When the plan leaves out an issue of the sprint, as one closed before the plan's window, or cannot
count those it leaves out, the confirmation promises no totals: it says what the issues listed
finished and how many listed open issues move on, and that the close counts the rest as Forgejo has
them, so History may show more. It asks:
to a planned sprint of the board, the next one by default, each with its days, after its place among
those that share its name and days, as a menu says it, or to the backlog, in their place. A board
without a planned sprint sends them to the backlog and says so. When someone deletes or starts the
chosen sprint while the confirmation is open, it chooses the next planned sprint then, or the
backlog without one, and says so ("Sprint 3 is no longer planned, so unfinished issues now go to
Sprint 2."), as screen readers hear it too, with focus where it was, or on the new choice when the
option that had it is gone, or on Keep it open when no planned sprint is left; the close sends what
it shows. The confirmation says how many issues of the sprint the plan does not list, which move
on too unless finished, and, when the sprint they go to may lack room, by the issues the page
knows it holds at least, that the server refuses a close that would pass 200 issues there. Once closed,
a notice says how many unfinished issues moved and where, and what the sprint finished, such as
"Closed Sprint 1. 2 unfinished issues moved to Sprint 2. It finished 1 issue for 3 points, which
History keeps.", or, when its answer was lost, only that it closed. A close on its way shows at
once: the sprint leaves the plan, and its issues show in the list each goes to, the closed ones
under a name the board reads off the plan and every other in the sprint they roll over to, open or
closed as the member's moves on their way before it leave them, since the server reads
Forgejo after those, and otherwise as the newest read has them. The server finishes only the closed
issues of the repositories it reads under the board's names, so a closed issue whose repository took
a name the board does not read rolls over, and so does one the page shows under no name. It reads
each of them again as it closes, so a closed issue of a repository the board names whose read on
the plan failed is finished too: a close whose read of it fails again changes nothing. Once the
close is saved, an issue it rolled over counts in the sprint it rolled over to, whether its answer
names the issue or not, also one of a repository whose read on the plan failed and one made since
the plan's read, and once: once the page counts an issue in that sprint by itself, or knows one
elsewhere, that the answer does not name, whose plan a read sent since the close's answer came, a
read the page can tell the server read after the close (below), or the answer to a later write,
has shown (a later deletion's or close's answer also shows the plan the
issue had in its sprint right before), and that the close could have rolled over without naming
it on a path through every plan the page learned of it, in the order the server wrote them, from
what the page last knew of it on any board or plan when the close was sent (a plan a read on its
way with the close showed may be from either side of it, unless it is in the closed sprint, which
takes no issue once closed, or the page can tell which side the server read it on: a read takes
its plans, and a board read its active sprint, at one moment, which came before the close when the
read had an issue the close named before the revision the close gave it, or had an issue before
the page knew it when the close was sent, and after the close when it had an issue the close named
at that revision or later; a read whose answer came before another was sent, that had an issue
before another read had it, or that found a sprint at a lower version than another, since every
change of a sprint raises its version, came before it; and a sprint is made planned and goes on to active and
to closed, or is deleted, never back, and a deleted sprint is never closed, after every sprint of a lower id was made, a board has one active sprint, and a close is its sprint's last active moment, after
the read the page took the close's version from, so a read that found a sprint at an earlier point
of its life than another moment, any read of a board, plan, or History this session, or answer to the
member's saved add, change, or start of a sprint, among them (a plan read
finds every open sprint of its own board at a moment before its issues' plans, so a sprint of that
board it leaves out had not been made yet or had ended, and a sprint an issue is in that it names
among no other board's is of that board; History finds every open sprint of its board, and every
closed one when it lists fewer than its 12 latest, so a sprint it leaves out was not open, or not
closed), came before it, as one that found the closed sprint still open came before the
close, and one that found another sprint of the closing board active, or none, after a moment that
found the closed sprint active came after the close; a read the page cannot place came on one side of the close for every issue it shows,
so the close could have rolled over only the issues of one way the reads came), the page counts
that sprint only at least until the plan reads itself again. An issue two closes into the sprint could both have
rolled over on one path counts once for each. An issue came into a sprint made this session, as one
the member made in any organization, or one a read of any organization this session found not made
yet, by every order the page knows of the reads, or into one made after it, by a change of list, so a close of it moved the issue
at its second change at the soonest; an older sprint may hold one placed before changes of list were
counted. A
close keeps an issue's rank, points, and epic, so
a plan that has any of them otherwise takes one write more for each. An issue that could not, as
one the member placed there from New, or from another sprint someone else put it in, one a read
since the close showed without a plan or in another sprint with too few changes, one whose first
plan came since, one at another rank with no revision left for the placement that gave it, or a
new issue the member made, whatever plan someone gave it before its answer came, counts in full. A new sprint shows at once, marked Saving, and takes no issues until
the server answers; a change, start, or deletion of a sprint shows at once too, and while it is on
its way the sprint is marked Saving and its menu offers no other change. Focus stays on the sprint's
menu after a start or a save, and on New sprint after an add; after a deletion it goes to the
heading of the list below, or to New sprint or Open the board when no list is below, and after a
close to the heading of the list its unfinished issues went to. A sprint whose issues the plan
leaves out, as when they closed before the plan's window or their repository is not on the board,
says how many. A settings save on its way that takes a repository off the board counts the sprint's
issues there at once. One that puts a repository on the board lists at once those of its issues that
another board's read lists, and the others once the plan reads itself again. The plan counted that
repository's issues without naming them, so until that read a sprint it counted any issues of shows
no count of those it leaves out, and its deletion's confirmation says its issues go back to the
backlog without a number. The same holds once the plan lists an issue with a plan of a repository
whose issues the plan's read did not list (`readRepos`), as once that repository took a name the
board reads and a newer read or an answer lists its issue under it, and while an answer since took
such an issue off the plan, as once its repository took yet another name, until the plan reads
itself again: the plan counted that issue without naming it, in the sprint it was in then. A sprint write goes in turn with the organization's other writes. When the
server refuses one, as after someone deleted or changed the sprint, or started another sprint of the
board, or changed the sprint a close's issues were to roll over to, a notice says what happened and
the plan shows the sprint as it is now; the page never sends the write again. No sprint write's
notice offers Retry. Any other failure, offline or with an answer of 500 and above, Tabulo's own
among them, says nothing of whether the write was saved, and it may have been: sent again, an add
would make a second sprint, and a save or start could undo another member's change since. Before the
next write goes, the page then reads again every board and plan that it shows or that a write on its
way was made on, and for a deletion or a close every one the client keeps a read of that has an
issue in the sprint, so it shows what the server has; when that read fails, the board or plan stays
as it was and the next write goes all the same. A save or start that failed so says the page could
not confirm it, unless the read before the next write already shows it saved: the sprint active, or
with the save's name and days at a later version, when the page says nothing. The notice goes away
once a later read of the plan shows it so. A deletion or close that failed so says the page could
not confirm it, and that the plan no longer shows the sprint once it reloads if it was; it promises
nothing of History. A plan lists no closed sprint, and neither a deletion nor a close is ever
undone, so once a read of the plan lists the sprint no more, a read of the board's history sent
after that plan read's answer came decides how it ended, and the page reads it again when the one it
has was sent before. A plan that the answer of a deletion or close took the sprint off counts as
read when that answer came. When that history lists the sprint, it was closed; when it lists fewer
than its 12 sprints, so every closed one, it was deleted. The notice then goes, and the page says
"Deleted Sprint 1" or "Closed Sprint 1" when the sprint ended as the write would end it, or that the
write was not saved: "Could not delete Sprint 1. It was closed meanwhile, so History lists it." or
"Could not close Sprint 1. It was deleted meanwhile." When that history lists 12 sprints without it,
the sprint may be closed among older ones, and the page says only "Sprint 1 is no longer open. This
page cannot tell whether it was deleted or closed: History lists only the board's 12 latest closed
sprints." Once the page knows the board is gone, as a read of it or a write on it answered 404
`board_not_found`, the sprint ended, since the server deletes a board only once it has no open
sprint, and no read tells how any more: the page says only "Sprint 1 is no longer open. Its board
was deleted, so this page cannot tell whether it was deleted or closed." In both, when what the page
knows of the board's sprints tells how the sprint ended, as one that never started was deleted and
one any read named closed was closed, the page says so as when History tells. When the reads before the
next write already decide it, the page says so in place of the notice. A later write of the member's to the sprint that the server saves, from an address that
spells the organization in any case, shows that the deletion or close was not, since the server
refuses every write to a deleted or closed sprint; the notice then goes, and the page says nothing
more of it. An add that failed so says
it could not be confirmed: the plan reads again and shows the sprint if it was saved, and the member
adds it again if not. The notice goes away once a read of the plan lists a sprint with that name and
those days that the page did not know when the member added it, since another sprint may have them,
and that no other add of the member's was saved as, so one sprint settles one add. It shows not at
all when the read before the next write already lists one, and it goes away when the member adds a
sprint with that name and those days again. When the read before it lists a sprint with that name
and those days that another add of the member's was saved as, it says so, however many it lists,
such as "Could not confirm another Overlap sprint. The plan already lists Overlap with these days.
This add may not have been saved: Bad gateway. Add it again if you need another." The next New
sprint dialog of the board starts from that add's name and days, until the member adds a sprint or
cancels, or a read of the plan shows that add saved. A notice names the sprint as the page showed it
when the member made the write, so a deleted sprint keeps its name. A placement names every list,
with the issue's count of list changes there, that the member's own writes can have left its issue
in when its turn comes. It starts from the list and count the newest read had the issue in when the
member made the placement, and follows the member's own writes of the issue, its placements, moves,
estimates, and epic choices, and deletions and closes of sprints that were on their way then, by how
each ended. The writes go one at a time, so each of them has ended by then. A saved write of the
issue had it where its answer says, a move, estimate, or epic choice where it was, since none
changes its list, and so did a saved deletion or close for each issue it answers as moved, with its
count of list changes, by the issue's repository id and number, whatever name the answer or a read
names it under. That answer replaces every list the placement named before it, the read's and those
the writes before it may have left the issue in, but for those a write whose answer was lost may
still move it to after the answer (below), unless the read counts more list changes than it,
the fewest it may have when the page cannot tell, which it then made after that save. When the page
knew, as the member made the placement, that the answer's sprint ended, that end came after the
answer, since an ended sprint holds no issue, and before the placement, so it moved the issue on:
the placement names the lists that sprint's own ends send the issue to from the answer's list and
count, as the page knew them then. An end the page learned of only after the member made the
placement is a change the member did not see, after which the server refuses the placement as it
refuses any. A move, estimate, or epic choice whose end the page cannot tell changed no list. A
saved deletion or close names only issues of the repositories it read before it wrote, so it may
have moved one it does not name: one that joined the sprint meanwhile from a repository it did not
read, or that the member could not read then. Of an issue in the sprint that the answer does not
name, the placement names the sprint, and one list change on the backlog, and for a close also the
sprint it rolled over to, since Forgejo may have had the issue closed, unless the answer leaves no
room for it: a deletion's that names another issue of its repository, or a close's that names as
many issues as it counts moved, names every issue the sprint held of that repository, or every
one, as their answers below say, so the sprint never held this one, and the write moved it nowhere.
Once a saved deletion or close ends, when a cached board or plan has an
issue in the sprint that the answer does not name, the client reads again before the next write
every board and plan a page shows, a write on its way was made on, or the client keeps a read of
that has an issue in the sprint, shown or not, so a placement made after it goes from where the
issue is, also on a plan the member opens next, which shows its kept read until its own read lands.
One the server refused below 500 changed nothing, and so did a deletion Tabulo refused with 404
`sprint_not_found` because the sprint was gone: someone else deleted it first, or closed it and
deleted its board, which sent the issues to the backlog. Any other failure, offline, through a gateway's error, or with an error of 500 and above,
Tabulo's own among them, since a gateway may answer the same after the server saved the write, may
have moved the issue one list change on or left it: a placement from each list its request named, a
deletion from that sprint to the backlog, and a close from that sprint to the sprint it rolled over
to or the backlog. A placement may have come before an end of a sprint the page knew of as the
member made the later placement, so it took the issue from a list it named also when that end moved
the issue on from there. That may name a list the issue never had, which costs nothing, since the
server takes the issue only from a named list it is in, where the board and Plan page show it by
when the request was sent (**Writes on their way**). The write moved the issue to a list only while that list's sprint was open,
so, as after a saved write, the issue is there or where the sprint ends the page knew of then send it
from there. A gateway may answer while the worker goes on with the request, so such a write's
request may reach the server after every read and answer since, however late, and the server takes
it whenever the issue is where it checks: a placement's in a list its request named, at that count,
and a deletion's or close's in its sprint. So after the read the placement was made on, and after
each answer of the writes before it, the placement also names where each such write may move the
issue from there, each once, and from those in turn: each the page knew may still apply when the
member made the placement, which one no longer does once a read sent after its sprint ended lists
the issue, and each of the writes before it whose answer was lost since. A read sent after the
member made the placement is a picture the member did not see, so the placement names those lists
also once such a read tells a write no longer applies, since the write may have moved the issue
before that read. The Plan page and the
board show the placement from those same lists. So the placement names them all, and whether the page showed an earlier write
decides nothing it sends. A list repeats when someone moves the issue away and back, and the count
does not, so the server refuses a placement with `plan_changed` when someone else moved the issue
since the newest answer the page had about it. It refuses one because of the member's own writes
only when the request names only some of the lists (`plan_changed`), or when an issue around the
drop is elsewhere because of a write of the member's whose end the page could not tell when the
member made the drop (`neighbour_moved`). When a write of the member's whose end the page cannot
tell and another member's single move left the issue in the same list at the same count, the server
takes the placement, since either may have put it there. A placement names at most 128 lists, those
with the most list changes, and a placement after it takes it to have moved the issue only from
those. A placement whose
failure says nothing of whether it was saved reads the boards and plans again before the next write,
as a sprint write does, and so does an estimate: also each the client keeps a read of that lists its
issue, shown or not, since a plan the member opens next shows its kept read until its own lands.
Those a page shows and those a write on its way was made on go first, the rest four at a time, and a
board whose read answers that it is gone is not read again. The page shows a placement only while it
has the issue in a list the placement names and no issue around the drop in another list, and
under the name the placement names it by: once a newer read lists the issue under the name its
repository took since, on any board, the placement shows nowhere, as the server refuses it
(`off_board`), and a drop beside the issue goes beside it as that read has it. For that
it takes a placement of the member's still on its way as saved where the page shows it, and as one
that may have been saved where it does not, since a read may already have it saved. The server
checks only that those issues are in the drop's list, so the page finds them among every issue it
shows, and a drop beside an issue of a repository the board no longer reads still shows. A drop
names the repository id of each issue it was dropped beside as the plan showed it, as a move does,
and shows nowhere while the page has another repository's issue under that key, or the newest word
it has of the key's repository name gives it to another repository or of the issue's repository
puts it in another organization, whatever copy of the issue it kept, since the server reads the
neighbour by that key, a refusal under that name as the board's says; with none there, as once
its repository was renamed and no other took the name, its copy stands in, as follows, and so does
the read's copy that lists the issue under its old name once the page learnt the new one. A drop,
a Retry among them, made after a read lists the issue under its repository's new name finds it
there by the repository id it names and the key's number, with the newest plan the page knows of
it, and so does one made while no read listed the issue, once a read lists it so. A drop made while a read lists another repository's issue under the key keeps no copy of that
issue, only of the one of the repository id it names, as the newest read that lists it has it,
if any. A drop keeps what the page knew of the
issues it was dropped beside when the member made it, and what the
server answered since to the writes that put them there. When that is newer than every read the page
holds that lists such an issue, as once a read under settings without its repository replaced the
newest copy the page had, the drop shows beside it as the page knew it, and the issue itself shows
as those reads have it, or nowhere when none lists it. A drop's copy says which issue the drop
names beside it and what Forgejo said of it, which a board move of the issue on its way changes to
the move's column and state, never the issue's list or rank: those are its one plan, as the writes
before the drop leave it (**Plans**), which the server checks the drop's neighbours by, in its list
and in order, and ranks the drop beside, when the drop comes. So a drop whose copy of an issue is
older than the plan another drop's copy, a read, or an answer has of it shows only where that plan
puts the issue, and nowhere once that plan has it in another list or on the other side of the
drop's other neighbour, as the server refuses it (`neighbour_moved`). A close on its way moves the
issue's plan by what the last drop's copy of it says of its state and name, never by another
repository's issue an older read lists under its key, and an estimate or epic choice of an issue
without a plan gives it its first, in the backlog, though no read lists the issue. The server's
answer to any saved write of the member's of the issue with a later plan, a deletion or close of its sprint included, replaces a copy, so a drop does not show beside the issue
as it was before that write. Each of these finds a copy by the issue's repository id and number, so
one under the name the drop sent still changes once the repository was renamed, and a copy of
another repository's issue under the name stays. A read is newer than the drop's sight of an issue
by the issue's identity too: the drop finds the issue as a newer read lists it under the name its
repository took since, or under its name when a read newer still lists another repository's issue
there, and the answer to a write the drop rests on changes what that read says of it only with a
later plan than that read lists, whatever plan the page has learnt since, and keeps the name that
read lists it under; the copy then takes the newest plan the page knows, as every copy does once
the answers decided, since the server finds the issue at its newest plan, whatever plan the drop
saw it with. A drop beside a new issue on its way, which no read showed it, finds the saved issue so
too, and otherwise as the server answered it; a newer read that lists only another repository's issue under the name leaves the
issue out, whatever columns it shows. So does a newer read that would show the issue with its newest plan, one sent after the answer of the read
the drop's copy came from came, since one on its way with that read may have reached the server
first: it leaves the issue out, so the drop shows nowhere, whatever a read sent no later than the
copy's and answered before it was sent lists, only when it lists no issue of that repository id and
number, under whatever name. A read that lists the issue and was on its way with it, sent before the
copy's read or not, is newer than the copy, and the drop finds the issue as that read lists it. A write's projected rank leaves out
only its own issue, by repository id and number where both are known, so a copy of another
repository's issue under its name still counts. A write's projected rank falls among every plan the page knows, one per
issue, of the highest revision any read, answer, or drop's copy has of it, as the server keeps one
plan per issue and never lowers its revision, and a copy older than the plan the page knows of the
issue counts only in that plan's place. Each issue counts so whatever name it is under now,
or whether any page shows it or a drop may still name it, the newest plan of an issue that no read
lists any more and that no drop kept among them, as one closed since on a board that does not show
Done, since no statement deletes a plan and the server ranks among every plan of the organization:
an issue whose repository was renamed away, as once another repository took its name, keeps the rank
the server keeps of it, as a read listed it, a drop kept it beside it, or an answer named it this
session, so an estimate of the issue that took the name ranks after it as the server does. The page
plans each issue once, by its repository id and number, as the server keeps one plan per issue,
whatever name a read or copy has it under, or whether a page lists the issue under any: the plan an
estimate gives a New issue is the one the writes after it rank around and keep. An estimate, like
every write, names the issue's repository by the name it had when the member made it, which the
server takes only while the repository still has it (**Writes on their way**), so once the page
knows the repository took another name since, the estimate shows nowhere and plans nothing, and an
estimate of the issue under the new name gives it its first plan, as the server does. A read of the drop's board sent after the answer of the drop's own sight of the issue came, under the settings the page showed then, that no longer names the
issue's repository, by the name the drop names it by or the one it took since, says the member can
no longer read it, so the drop shows nowhere, whatever another board's read lists; of a neighbour
the drop kept no copy of, the newest read of it is its sight; of a new issue the drop was made
beside, which no read showed it, any such read says so. These rules decide only
what the page shows while a drop waits, never what a later placement of its issue names. Reads may
reach the server and land in another order than they were made, so the page shows each issue's plan
as the read of its highest revision has it, and an answer the page stores never replaces a plan with
one of a lower revision. Once a write fails, the page shows the placements of its issue made on top
of it from where the issue is.

Below the lists, **History** shows the board's 12 latest closed sprints with the totals stored when
each closed: a column chart of the points each finished, oldest first, with their mean, the board's
velocity, a table of the same that screen readers always get and a member can switch to, and the
sprints with their days, points, and issues finished, latest first. Its subtitle says it shows the
12 latest only when it lists 12. Without a closed sprint it says none has closed yet and how to
close one: the active sprint from its menu, or, when the board has none, a sprint once started. It
reads itself again with the plan: every minute, when the
window gets focus or the browser comes back online, on Refresh (`R`), and once the member's last
pending write of the organization ends; a read in flight when one of the member's writes starts
stops and goes again after, as a board's does, so another member's close shows. It shows a
placeholder while it loads, and the error with Retry when its read fails: in place of the sprints
before any read answered, and above the sprints as History last read them after. When that last
read listed no closed sprint, the error says History was empty when it last loaded, and the page
gives no advice on closing a sprint until a read answers.

- **New.** An open issue without a plan is New, most recently created first. Placing it in the
  backlog, in a sprint, or on a board, estimating it, adding it to an epic, or creating it on a
  board, gives it a plan.
  Nothing returns an issue to New.
- **Order.** Every plan has a rank. Ranks are compared by code unit, then by card key. One
  order spans the organization's backlog, sprints, and board columns, and each list and column
  shows its issues in that order. Placing
  an issue gives it a rank directly after the issue shown above the drop and before the next
  larger rank in the organization, so issues the user cannot see keep their places. With no
  issue above, it ranks directly before the issue below and after the next smaller rank. A rank
  ends in a suffix that encodes the issue's repository id and number, and no other issue's
  suffix ends it, so two issues placed into one gap at once get different ranks. An estimate or
  an epic gives an issue without a plan a rank after every other.
- **Sprints.** A sprint has a name of 1 to 60 characters, a first and a last day as
  `YYYY-MM-DD` with the last not before the first, and a state: planned, active, or closed. A
  board has at most 20 planned or active sprints and at most one active sprint. A sprint holds
  at most 200 issues, and takes only issues of its board's repositories. A sprint the page knows
  is full, the issues it lists and those it leaves out together, or those it lists and those it
  knows it leaves out while it cannot count the others, says so where issues drop into
  it, "Sprint A is full: a sprint holds at most 200 issues, so an issue must leave it before
  another can join.", and its own issues still move within it. A new issue made into a sprint
  the page knows is full shows there until its answer comes, while every write after it counts it
  in the backlog, where the server saves it, and a drop beside it in the sprint shows nowhere. An
  issue whose
  repository later leaves the board stays in the sprint, counts in `unlisted`, and shows again
  when the repository is back on the board. On an unchanged default board of an organization
  with more than 20 repositories, which lists none, a sprint can be added but takes no issues.
  Starting a sprint changes no dates. Days left count from the browser's date. Deleting a
  planned or active sprint returns its issues to the backlog with their ranks. A closed issue
  stays in its sprint until the sprint closes: it counts toward the 200 and keeps its place, and
  the plan lists it in the sprint while it closed within the plan's window (**Plan**). A closed
  sprint cannot change, start again, take issues, or be deleted.
- **Closing.** Closing the active sprint moves every issue it did not finish to a planned sprint of
  the same board or to the backlog, as the closer chooses, stores the sprint's totals
  (**History**), and returns the finished issues to the backlog, so no plan names a closed sprint.
  Every issue of the sprint keeps its rank, finished or moved. A finished issue is Done because
  Forgejo has it closed. Tabulo
  reads the open issues of the board's repositories as the closer, as the board does, and then
  reads each issue of the sprint that the listing does not hold, as the closer, by its repository's
  name: a listing's pages can shift unnoticed when issues close and reopen meanwhile, or when
  Forgejo sends no total, so it can leave out an open one. An issue is finished when that read answers it closed, as an issue of that repository and
  not a pull request. Every other issue moves on, also one that read answers open, one it cannot
  find or read, one of a repository the board does not list or the closer cannot read, because
  Tabulo cannot show that it is closed.
- **History.** Closing stores the number of issues the sprint finished and the sum of their points.
  Reopening, estimating, or planning those issues again later does not change it. Deleting its
  board deletes it. The Plan page shows the board's latest closed sprints with these totals, so a
  team sees its velocity.
- **Estimates.** An estimate is a whole number of points from 0 to 100, or none. A sprint's
  progress counts its listed issues and their points, done and in all, and, while some have points,
  the listed issues without an estimate.
- **Who plans.** Anyone who can see the organization in Forgejo can read its plans. Only its
  members, as `/user/orgs` lists them for the user's token, can change them. A plan write reads
  the issue as the user first, so a user plans only issues they can read.
- **Address.** `/plan/<org>` opens the default board's plan and `/plan/<org>/<id>` another
  board's. `item=<owner>/<repo>#<number>` opens the issue's preview, as on the dashboard, of the
  repository of the row that opened it, under its repository's new name once a read lists it so,
  with
  where the plan has the issue, its list and place or New, its sprint, and its estimate, beside
  its description.

| Endpoint | Result |
|---|---|
| `GET /api/plan?org=&board=` | The board's plan: `board`, `viewerCanArrange`, `columns`, `sprints` (planned and active), `items`, `otherSprints`, `unlisted`, `failedRepos`, `readRepos`, `closedSince`, `doneSince`, and `sprintLimit`. |
| `POST /api/sprints` | Adds a planned sprint and answers with `{ sprint }`. |
| `POST /api/sprints/update` | Renames or redates a sprint and answers with `{ sprint }`. |
| `POST /api/sprints/start` | Starts a planned sprint and answers with `{ sprint }`. |
| `POST /api/sprints/close` | Closes the active sprint and answers with `{ sprint, rolledOver, kept, moved: [{ key, repoId, number, plan }] }`, the issues it moved that the user can read (below). |
| `POST /api/sprints/delete` | Deletes a sprint and answers with `{ returned: [{ key, repoId, number, plan }] }`, the issues it returned to the backlog that the user can read (below). |
| `GET /api/sprints?org=&board=` | `{ sprints, closed }`: the board's planned and active sprints as `GET /api/plan` orders them, and its 12 latest closed sprints, latest first day first, read together, so no sprint is in both. |
| `POST /api/plan/place` | Puts an issue in the backlog or a sprint, at a place in the order, and answers with `{ key, repoId, number, plan }`. |
| `POST /api/plan/points` | Sets or clears an issue's estimate and answers with `{ key, repoId, number, plan }`, where `plan` is null when clearing left the issue without a plan. |

A sprint in an answer is `{ id, board, name, startsOn, endsOn, state, version, done }`, where `done`
is `{ issues, points }` for a closed sprint and null otherwise. A plan is `{ rank, sprint, points,
epic, listChanges, revision }`, where `sprint` is the id of the planned or active sprint the issue
is in, or null in the backlog, also once its sprint closed, `epic` is `{ id, title }` or null, and
`listChanges` counts how many times the issue changed lists. Every write that changes an issue's
sprint adds one: a placement into another list, a deletion of its sprint, and a close of its sprint
that rolls it over or returns it to the backlog. Nothing else does, so a move within a list, a move
on a board, and an estimate add none. A new plan in a sprint starts at one, and an issue without a
plan is in the backlog at 0. No write deletes a plan, so a count never starts again. `revision`
counts how many times the plan was written: every write of it adds one, a new plan starts at 1, and
an issue without a plan is at 0, so of two answers about an issue's plan the one of the higher
revision is newer. `repoId` and `number` name the issue by its repository's Forgejo id, which a
rename keeps, beside its `key`. `epic` has the title the same read found, and a rename of the epic
counts as a write of each of its plans. An item is a board card: its `plan`, or null for a New
issue. `columns` holds every column in the board's order, hidden ones included. `sprints` holds the
board's active sprint first, then its planned sprints by first day. `items` holds the open issues of
the board's repositories that the user can read, and those of the board's planned and active sprints
that closed since `closedSince`, the start of the plan's window as an ISO time, which reaches back
no further than `sprintLimit`, 90 days before the read, as for `GET /api/board`. `doneSince` is the
Done window's start by the read's clock, as `closedSince` of `GET /api/board`: the plan's window
starts there while the board has no active sprint, so with `sprintLimit` it tells the page the
window the plan, and the board's Done, have by the board's newest active sprint (**Sprint**). An item in another
board's sprint names that sprint, which `sprints` does not
hold and `otherSprints` does, with its `id`, `board`, `name`, `state`, and `version`, as the read of
the items' plans found it, by id. It names no other sprint, so only a sprint of an issue the user can read,
which that board's plan shows anyone who sees the organization. `unlisted` counts, by sprint id, the
issues of each of the board's planned or active sprints that `items` leaves out: closed before
`closedSince`, in a repository the board does not list or that failed to load, or in one the user
cannot read. It names none of them, and counts by identity the sprint's issues that are no item, so
an issue placed into the sprint while the plan is read is an item or counted, never both.
`readRepos` holds the repositories whose issues the read listed, as `{ repo, repoId }`: each of
`board.repos` it read under that name, with its Forgejo id, never one in `failedRepos`. So
`unlisted` counts every sprint issue of any other repository, and of these repositories only those
closed before `closedSince`, whatever name a repository has since.

`GET /api/plan` answers 404 when Forgejo does not show the organization to the user, and 404
with the code `board_not_found` when the organization has no such board. It reads the board's
open issues as `GET /api/board` does, and the issues closed since `closedSince` while the board
has a planned or active sprint, and answers `board` and `failedRepos` the same way, so a
repository whose issues need more than 100 pages is in `failedRepos` and none of its issues is an
item. It writes nothing.

`POST /api/sprints` takes `{ org, board, name, startsOn, endsOn }`.
`POST /api/sprints/update` takes `{ org, sprint, version, name, startsOn, endsOn }`.
`POST /api/sprints/start` and `POST /api/sprints/delete` take `{ org, sprint, version }`.
`POST /api/sprints/close` takes `{ org, sprint, version, rollover }`, where `rollover` is a planned
sprint's id, or null for the backlog. The server reads no issue, except that a deletion and a close
read the issues they move (below), and:

1. Answers 400 to an invalid name or day, such as `2026-02-30`, and to a last day before the
   first.
2. Answers 404 when Forgejo does not show the organization to the user, 403 unless the user is a
   member of it, and 404 with the code `board_not_found` or `sprint_not_found` when the
   organization has no such board or sprint. A sprint of another organization is not found.
3. Answers 409 with the code `plan_changed` and changes nothing when `version` is not the
   sprint's version, when it starts a sprint while the board has an active one, when the sprint is
   not in the state the request needs: planned to start, active to close, and not closed to update
   or delete, or when `rollover` is not a planned sprint of the same board, whatever the sprint's
   issues are. A new sprint starts at version 1, and every change adds 1.
4. Answers 400 to a 21st planned or active sprint of a board, and with the code `sprint_full` to a
   close that would leave `rollover` with more than 200 issues.
5. To close, reads the open issues of the board's repositories as the closer, as `GET /api/board`
   does, and each issue of the sprint the listings leave out (**Closing**). The listings' pages and
   those reads share a budget of 800, as an Insights read's pages do. It changes nothing and
   answers 502 with the code `close_read_failed` when a repository or such a read fails to load,
   and 503 with that code when a listing needs more than 100 pages or the reads would pass the
   budget, because it cannot tell which issues are finished. A repository the closer cannot read is
   no error; its issues move on, and so does an issue whose read answers 404 or 403.
   `rolledOver` counts the issues it moved to `rollover`, or to the backlog when it is null, and
   `kept` the issues it finished, which are the sprint's `done.issues`.

Before it writes, a deletion reads the sprint's issues and, as the user, each of their
repositories by its id, and then by that name the repository's issue of the sprint with the lowest
number, which must be an issue of the repository of that id. It reads at most 24 repositories,
those holding most of the sprint's issues first, then by id: two Forgejo reads of each, 48 in all,
besides the read of the organization, the reads of the user's organizations that check the
membership, one for each page of them, and a refresh of the session's token, which takes two. It
answers `{ returned: [{ key, repoId, number, plan }] }`: each issue it returned to the backlog of a
repository of the organization whose issues the user can read, with its plan as stored after the
deletion, its rank, estimate, and count of list changes. The page puts each in the backlog at once
with that plan, also one it had as New because someone else planned it after the page read the
plan, so the member's next placement of it goes from the backlog at that count. A repository
Forgejo refuses either read of goes unnamed, as one hidden from the user or one whose issues the
user's teams cannot read, and so does one that no longer belongs to the organization, one whose
name another repository took between the two reads, one past the first 24, and one the deletion
did not read because its issue joined the sprint meanwhile. An issue that was no longer in the
sprint is not named either, so the
page cannot tell from the answer whether it returned an issue it does not name of another
repository. Of a repository it read, it names every issue its one statement returned, also one
that joined the sprint after it read the sprint's issues, so the sprint held no other issue of a
repository the answer names one of.

A close answers `{ sprint, rolledOver, kept, moved: [{ key, repoId, number, plan }] }`: the closed
sprint with its `done`, and in `moved` each issue it moved, to `rollover` or back to the backlog, of
a board repository whose open issues it read, with its plan as stored after the close. It names no
issue of a repository the board does not list or the closer cannot read, nor one whose own read
could not confirm it. An issue that joined the sprint after the close read its issues moves on with
the others, and the answer names it only when it is of a repository whose open issues the close
read. `rolledOver` and `kept` count every issue the close moved, so an answer whose `moved` names
as many names every issue the sprint held. The page puts each named issue where `moved` has it at
once.

`GET /api/sprints` answers 404 when Forgejo does not show the organization to the user, and 404 with
the code `board_not_found` when the organization has no such board. It reads the board's sprints
before the board, and answers `board_not_found` also when the board was deleted while it read
them, so an answer is the board at one moment: the server deletes a closed sprint only with its
board, after the board, and gives a deleted board's id to no other, so an answer that lists fewer
than 12 closed sprints lists every closed sprint the board had. Anyone who can see the
organization reads it. It reads no issue and writes nothing.

`POST /api/boards/delete` answers 409 with the code `board_has_sprints` and changes nothing when
the board has a planned or active sprint. Otherwise it deletes the board's closed sprints with it.

`POST /api/plan/place` takes `{ org, board, repo, number, repoId, from, toSprint, place }`.
`board` is the board whose plan the placement was made on. `repoId` is the Forgejo id of the issue's
repository as the member saw it (`repoId` of the card). `from` names every list the issue may be
in, as 1 to 128 pairs `{ sprint, listChanges }`: `sprint` is a planned or active sprint, or null for
the backlog and New, and `listChanges` the issue's count of list changes there, 0 for an issue
without a plan. An issue without a plan is in the backlog at 0. `toSprint` is a planned or
active sprint of the organization, or null for the backlog. `place` is
`{ _tag: "Between", afterKey, afterRepoId, beforeKey, beforeRepoId }`, the card keys of the
issues shown directly above and below the drop in the target list, either of which may be null but
not both, each key that is not null with the repository id the page showed it with, as for a move,
or
`{ _tag: "End", end }`, the `top` or `bottom` of the target list on the board's plan, which the
server finds. A drop into an empty list sends the bottom. The server makes every check before it
writes:

1. Answers 400 to an invalid key or place, a neighbour without its repository id among them, a key
   of another organization, a neighbour that is the
   issue itself, by its key or by its repository id and number, or a pull request, 404 with the code `board_not_found` when the organization has
   no such board, and 403 unless the user is a member of the organization or when the repository
   is archived. Forgejo answers 404 for an issue the user cannot read. So does an issue read that
   names another repository id than the repository read, because another repository was renamed
   into the name between the two reads. The server checks the board and membership before any other
   read, and the repository's name before the issue read's failure or whether the repository is
   archived.
2. Answers 409 with the code `off_board` when the board does not read the issue's repository, or
   when Forgejo answers the repository under another full name, because it was renamed or
   transferred, as the board leaves it out until a member saves the new name. The name counts in
   the read of the repository and in the read of the issue, as for a move.
3. Answers 409 with the code `issue_replaced` and changes nothing when the repository read answers
   another id than `repoId`: the repository the member saw was renamed away and another took its
   name, so `repo#number` now names that one's issue. It answers so before the failure of the issue
   read, of the organization's labels, and of the unchanged default board's listing, since that
   repository may not have the issue. The notice says so, that nothing changed, and
   that the plan reads itself again ("acme/web#9 is now another issue: its repository was renamed
   or replaced meanwhile. Nothing changed. Refreshing the plan…"), and offers no Retry. Then
   answers 409 with the code `issue_closed` and changes nothing when the issue is closed, as after
   someone closed it since the page listed it: a plan places only open issues. The rule is the
   placed issue's; a neighbour answers as step 4 says.
4. Answers 409 with the code `plan_changed` and changes nothing when the issue is in none of the
   lists `from` names at the count it has there; 409 `sprint_closed` when `toSprint` is closed, and
   409 `sprint_not_found` when it is gone, before it reads a neighbour; and 409 `neighbour_moved`
   when `afterKey` or `beforeKey` names an issue that is not in the target list, that the user
   cannot read, or of another repository than its id, or when `beforeKey` sorts before `afterKey`.
   A neighbour in the backlog is open; one
   in a sprint is open or closed within the plan's window of the sprint's board, as the plan lists
   the sprint, so a drop beside a finished issue of a sprint places the issue there, and one beside
   an issue that closed earlier answers 409. An end of a sprint counts the same issues. A neighbour
   counts by its plan and by the user's read of its issue, whether or not the board still reads its
   repository, under its repository's new name too when the organization renamed it since, as
   Forgejo answers the key's old name. It answers 409 `rank_tie` when another plan has the rank of
   the neighbour the drop starts from, because no rank fits between equal ranks; placing either
   tied issue elsewhere ends the tie. A neighbour the user cannot read answers as one that is not in the list, so the answer
   does not tell which issues the user cannot read exist.
5. Answers 400 and changes nothing when `toSprint` belongs to a board that does not list the
   issue's repository, which may be another board than `board`, and 400 `sprint_full` when
   `toSprint` holds 200 other issues, closed ones included. A full sprint still reorders its own
   issues.
6. For an end, reads the board's repositories as `GET /api/plan` does and takes the first or last
   issue of the target list, leaving out the placed issue, and answers 503 with the code
   `board_read_failed` when a repository's listing fails or needs more than 100 pages.
7. Stores the plan with the rank the **Order** rule gives and `toSprint` as its sprint, keeping
   its estimate and epic, and adds one to its count of list changes when `toSprint` is another list
   than the issue's; a new plan in a sprint starts at one, and one in the backlog at 0. An end of an
   empty list keeps a planned issue's rank, or ranks one without a plan after every other. Setting
   an issue's points or moving its card on a board keeps its sprint.

`POST /api/plan/points` takes `{ org, repo, number, repoId, points }`, where `points` is a whole
number from 0 to 100, or null to clear the estimate. It names no board. The server answers 400 to
other points, such as 101, -1, 2.5, or `"5"`, and otherwise answers as `POST /api/plan/place` does
to an invalid key, a non-member, an issue the user cannot read, a repository answered under another
full name (409 `off_board`, which says the repository was renamed or transferred), an issue of
another repository than `repoId` (409 `issue_replaced`), an archived repository, and a pull request,
with membership checked before any other read. It takes a closed issue too. It then
stores the estimate. An issue without a plan gets one in the backlog, ranked after every other plan
of the organization. A planned issue keeps its rank and sprint, and a board move or placement keeps
its estimate. Clearing the estimate of an issue without a plan changes nothing and answers `plan:
null`, so the issue stays New; clearing reads no rank.

### Insights

Insights aggregate the chosen repositories of one organization over a window that ends now. A
range of 1, 7, 30, 90, 180, or 365 days is counted in periods: hours for 1 day, days for 7, and
weeks for the rest. `INSIGHT_GRAIN` in `src/shared/api.ts` is that table. The window starts at
the beginning of the hour, day, or week that holds the moment the range's days before now. Every
period in it is whole except the current one, which the page marks as in progress, so 24 hours
have 25 periods and 7 days have 8. Every number has the same number for the window before it,
which is as long, so the page can show a change. Weeks start on Monday, and hours, days, and
weeks are read in the time zone the browser sends. An hour is named by the instant it starts,
because a daylight saving change repeats a wall-clock hour. Pull requests are counted apart from
issues everywhere. `buildInsights` in `src/worker/insights.ts` computes every aggregate from
decoded Forgejo data; loading only reads.

A request can narrow the numbers to one person with `user`, a login matched case-insensitively.
An issue or pull request involves the person who opened it and each of its assignees. Every
number counted from issues and pull requests then counts only the ones that involve that
person: the tiles, the series, the backlog, merge and close times, issue age, labels, the
punchcard, contributors, idle pull requests and issues, and each repository's open issues, open
pull requests, closed, merged, and activity. Milestones, languages, failing CI, overdue
milestones, and each repository's health and CI stay repository-wide. `people` lists everyone
who opened or is assigned to an issue or pull request that Tabulo read, whatever `user` is, so
the page can offer them.

For each repository Tabulo reads, as the user, the repository, its open issues and pull
requests, the issues and pull requests closed and updated since the previous window started,
its workflow runs created since then, its languages, and its open milestones. It reads two
repositories at a time. A repository that fails to load is listed in `failedRepos`, and the
others still show. Languages, milestones, and runs do not name their repository, so Tabulo reads
the repository before them and again after them, and lists one that answers another id the second
time in `failedRepos`: it was renamed or replaced meanwhile, and those reads may be of either. A
repository whose id answers under a new name was renamed meanwhile, during its own reads or
between those of two chosen names: it shows by the name of the last of its reads to answer, a read
of a chosen name that then failed included, and its issues' and runs' pages link by that one
whatever name Tabulo listed them under, also one it had only between those reads, since another
repository may take an earlier name. An issue's page is that address's, by its kind and number,
and a run's by the number its address's path names at `owner/name/actions/runs/` past Forgejo's own
path, which the repository's address tells, whatever name it was read under and whatever follows
the number, or the repository's runs when it names none. One whose name a later read answered as another repository
was renamed after Tabulo read it, to a name Tabulo did not read: it is listed in `failedRepos` as
renamed or replaced while read, rather than link to the other repository's pages. Insights count each repository once, by its id, as two chosen names may
answer as one repository once one was renamed to the other, and each issue and pull request once,
by its repository's id and number, whichever read listed it, as a listing may answer from another
repository that took the name since. An issue counts for its own repository when Tabulo read that
one, and otherwise for the repository whose listing answered it, but needs no attention: Tabulo
knows neither the name nor the pages of its own repository, and its address may name another.

Workers allow 1,000 subrequests per request, so the listing pages of one request share a
budget of 800. The budget covers the whole request. When Forgejo rejects the token and Tabulo
refreshes it and reads again, the second attempt reads only the pages the first left. A
repository takes an equal share of the pages left when it starts and gives back what it does
not use, a repository that fails its first read included. A listing that runs out of pages is named in `incomplete`, and the page and the
copied summary say which numbers are too low.

- **Backlog.** An issue is open at a time when it was created before it and not closed by it.
  An issue whose state is closed closed at its `closed_at`, or at its last update when Forgejo
  sends no `closed_at`. The backlog counts the issues open at the end of each period, or now
  for the current period.
- **Merge and close times.** Hours from creation to merge or close, for pull requests merged
  and issues closed in the window. The page shows the median and, for merges, the 75th and
  90th percentiles.
- **CI.** Workflow runs from `/actions/runs`, whose `started` and `stopped` give durations.
  The jobs that `/actions/tasks` lists are not used, because Forgejo's log cleanup rewrites
  their `updated_at` days after the job ran. The pass rate is passed runs among runs that
  passed or failed. A cancelled or skipped run has finished without failing. A start or stop
  time before 2000 means Forgejo never set it. A 404 or 403 from Forgejo means the repository
  has no CI data. A run has no author or assignee, only the user who triggered it, so runs are
  never narrowed to a person. With `user`, the CI summary and the pass rate tile are null. The
  slowest workflows are timed per repository, by its Forgejo id (`repoId`), so two repositories
  that answered under one name after a rename show apart.
- **Contributors.** A merged pull request counts for its author, a closed issue for each of
  its assignees. Forgejo does not say who closed an issue. With `user`, contributors come from
  the issues and pull requests that involve the person, so the people they worked with show
  too.
- **Milestones.** Each repository's open milestones, nearest due date first, then by title, those
  without one last. Each names its repository's Forgejo id (`repoId`) and `owner/name` as the read
  its address was built from answered it (`fullName`), by which the page decides the link of the
  milestone's title to its Forgejo page, and shows the title unlinked without one
  (**Forgejo links**).
- **Needs attention.** Workflows whose latest finished run on the default branch failed, open
  milestones past their due date with open issues, non-draft pull requests without an update
  for 7 days, and assigned issues without an update for 21 days. In that order, then oldest
  first, at most 15. Each item names its repository's `owner/name` as the read its address was
  built from answered it (`fullName`): a repository transferred to another organization answers
  its old address with its new owner, whose name the item's address has, and the page and the
  copied summary decide its link by that name (**Forgejo links**). An idle issue or pull request
  names its number (`number`), which its address is never read for; a milestone or workflow names
  none. When the organization's last board, as this tab loaded it, shows an idle issue's
  repository by that `fullName`, the row opens the issue's card there (`attentionCard`), so an
  issue of a repository transferred to another organization opens none.
- **Health.** A repository starts at 100 and each rule that applies subtracts its penalty.
  The score is strong from 80, watch from 60, and risky below. `HEALTH_RULES` in
  `src/worker/insights.ts` is the rule table. The rules read all of a repository's issues,
  pull requests, and runs, whatever `user` is. `unscored` names the CI and merge time rules
  when they had nothing to read in the window. Each repository's row names its Forgejo id
  (`repoId`), which tells apart two repositories that answered under one name, as after a rename
  between their reads; the page keeps each row's details open by it. It names the repository's
  `owner/name` as the read its address was built from answered it (`fullName`), by which the page
  decides the link of the repository's name to its Forgejo page, and shows the name unlinked
  without one (**Forgejo links**).

| Rule | Penalty |
|---|---|
| CI passes under 90% of runs (under 70%) | 15 (30) |
| CI fails on the default branch | 15 |
| Median merge time over 3 days (over 7 days) | 5 (15) |
| Pull requests without an update for 7 days | 5 each, at most 20 |
| Open issues grew by 5 or more and by 25% or more | 15 |
| No activity for 21 days (60 days), unless archived | 10 (25) |
| Overdue milestones | 10 each, at most 20 |

The contribution calendar sums the user's Forgejo heatmap, which counts contributions in
15-minute slots, per day in the browser's time zone over the last 365 days. The heatmap covers
the last 365 times 24 hours, which always contains the whole first day in every time zone. A
streak that has no contribution yet today still counts until the day ends.

| Endpoint | Result |
|---|---|
| `GET /api/insights?org=&repos=a,b&days=7&tz=Europe/Amsterdam&user=ada` | The `Insights` payload in `src/shared/api.ts`. `days` is 1, 7, 30, 90, 180, or 365 and defaults to 7. `tz` is an IANA time zone and defaults to UTC. `user` is a login of 1 to 40 letters, digits, `-`, `_`, or `.`, and narrows the numbers to that person; without it they count everyone. Other values answer 400. At most 20 repositories. |
| `GET /api/activity?tz=Europe/Amsterdam` | The signed-in user's days with contributions, total, current and longest streak, and busiest day. |

### Epics

An epic is a Tabulo record of one organization: a title of 1 to 255 characters, with no space at
either end, no NUL character, and no lone surrogate, open or closed, and its issues. An issue
belongs to at most one epic, an epic holds at most 200 issues, and an organization has at most 100
open epics. An epic is not an issue, so epics do not nest. An epic that Tabulo imported from a
labeled issue names that issue, which describes it, and no write sets or changes this link. That
issue is not one of its issues unless it is added, and an issue describes at most one epic. An
epic's title belongs to the organization: everyone who can see the organization reads it, also when
it was copied from an issue they cannot read.

- **Membership.** Only members of the organization add epics, change them, or change their
  issues. Adding an issue to an epic moves it out of any other. A closed epic takes no issues.
  Closing an epic changes none of its issues. Deleting an epic removes it from its issues and
  keeps their other plans.
- **Progress.** An epic's issues are in the column `boardLayout` gives them with the default
  board's columns, hidden ones included, and every closed issue is Done. Progress reports
  `total`, `done`, `byColumn`, and `points` as `{ total, done }`: the sum of the estimates of all
  its issues, and of those Done. An issue the user cannot read is `{ _tag: "Unavailable" }`,
  without its repository or number; it counts in `total`, its estimate in `points.total`, and it
  is in no column.
- **Reads.** The endpoint reads the organization's open epics and those closed within
  `BOARD_DONE_DAYS`, their issues' plans, and the default board's columns from D1, while it reads
  the organization, its labels, and its repositories from Forgejo; only the issue reads wait for
  both. For the 20 repositories that hold the most of these issues, it reads the open issues and the
  issues closed within `BOARD_DONE_DAYS`, as a board reads them. A repository of the other issues
  that the organization's listing does not show, or whose name names another repository by the time
  it is listed, is read by its id first, each once and at most 200 of them, so an issue of a renamed
  or transferred repository still shows under its new name when the user can read it. Then it reads
  each other issue of a repository the user can read on its own, at most four at once and 200 per
  attempt, the issues that describe the shown epics included, those of the epics changed last first.
  An issue of a repository the user cannot read takes no read and is unavailable, and so is an issue
  of a repository whose issue listing Forgejo denies (403 or 404 after the repository's own read
  answered, as for a team without the issues unit), since Forgejo denies each of its issues alike;
  `failedRepos` does not name that one, since the denial is the user's access. An issue whose read
  answers another repository is not shown under that name. Labels, listings, repositories read by
  id, and issues read on their own share the 800-page budget, in that order, and so does a listing's
  read of an issue that its two listings answer in different states in the same second. A refused
  token is refreshed once, and the read starts again on the pages the budget has left, with another
  200 issue reads, since the first attempt's answers are dropped. A read so makes at most 1,044
  Forgejo requests: twice the organization, its repository listing of at most 100 pages, and the 20
  listed repositories' own reads, plus the 800 pages, the token refresh, and the read of the current
  user that follows it, besides the redirects Forgejo answers for a renamed repository's old name.
  An issue that is not read, because the limits ran out or its read failed, counts in
  `incomplete.children` and shows as unavailable. A repository whose listing fails otherwise or is
  cut short is named in `failedRepos`, and its issues are read on their own. The endpoint writes
  nothing.
- **Display.** Each epic shows its title, state, progress segments and legend, completion
  percentage, points, and an expandable list of its issues in plan order. Search (`q`, which matches
  the title and the reference of the issue that describes the epic), state (`state`: `open` or
  `closed`, all without it), sort (`sort`: `updated`, `progress`, `issues`), and the epics whose
  issues show (`open`, their ids) live in the address. The default sort is most recently updated;
  progress and issue-count sorts run descending with update time and id as tie breakers. The summary
  covers the shown epics, those the search and state leave, and says "Epics shown" while either is
  set; it marks open epics that have issues but none done as at risk. When
  `incomplete` counts anything, the page says how many issues Tabulo could not read, without a
  cause, since the count holds failed reads and those past the limits alike, and when a repository
  failed it names it. The client refreshes every minute, except while a write of the
  organization is on its way.
- **Writes.** A member adds an epic from New epic, and renames, closes, reopens, or deletes it
  from its menu; a deletion asks first and says that the issues stay. A rename or deletion names
  the version of the epic as its dialog opened with it, whatever the page reads meanwhile, and the
  page shows each answer at once, so a write made right after names the version the server has.
  When the server refuses the version a rename named (409), the rename's dialog opens again with
  the title the member typed, whether the refusal comes before the dialog's close or after it,
  unless another dialog is open then, and, once the page has read the epic again, says what it is
  now; Rename then sends against that
  version. When that read fails, the dialog says so and offers to read again, keeping
  the title. A refusal of the version says only that the change was made on an older version of
  the epic: not who changed it, since the member's own write whose answer was lost may have, nor
  when, since the page may have read the change before the member sent it. A read that lists the
  epic no longer cannot tell a deletion from a close older than the days the page lists, so the
  dialog says it may be either and sends nothing until a read lists the epic again; only a refusal
  `epic_not_found` says the epic was deleted. A write whose answer may follow a save says it could
  not be confirmed and quotes no answer, which a gateway may have written. These writes wait for the
  organization's writes before them, are never sent again, and after each the page, the plans, and
  the boards read again. In an issue's preview on the board and the Plan page, the **Epic** picker
  lists the open epics by title and None. A choice is a plan write that waits like a placement and
  shows on the issue's cards and rows at once. A refused choice says why it was not saved, a
  closed or deleted epic, and nothing of where the issue is now. Choosing an epic for a New issue
  adds it to the bottom of the backlog. Board cards and plan rows show an issue's epic as a chip,
  its full title on hover and to screen readers, with its id, as the picker shows it, when another
  epic the page knows of, on its cards or rows or in a picker whose read came no earlier than the
  page's own, has that title, since an older read may hold a title from before a rename. A click
  on a chip, with any button or modifier key, does what it does on its card or on its row's title.
- **Preview.** A plain click on an issue of an epic, or on the issue that describes an epic,
  opens a preview as on the dashboard, and the address names it as
  `item=<owner>/<repo>#<number>`, percent-encoded, so Back closes it and a reload keeps it. A click
  with a modifier key or the middle button opens Forgejo in a new tab, and an unavailable issue
  has no link. `findEpicPreview` looks the address up among every epic in the answer, whatever the
  filters show, by its repository's current name and its number, and, for a preview a row opened,
  by the id of that row's repository, as on the dashboard, which finds the row's issue by that id
  and its number under any name when the answer has it under the address's name nowhere, as once
  its repository was renamed. The epic the issue is in and the one
  it describes come from issues of the repository of the issue it found. An address that the
  epics do not list once a read since the page opened has succeeded closes with a notice that says
  which epics the page lists, the open ones and those closed in the last `closedDays` days, however
  old the answer, unless a repository failed to load. Its title says only that the page cannot show the
  address, which may name an issue shown under its repository's new name. When Tabulo could not
  read every issue, the notice says it may be one of them; otherwise, when an epic holds one not
  available to the member, it says so, and that it may be one of them. A preview keeps showing its
  issue when a refresh no longer lists it, until it closes. It reads and comments through the
  endpoints of the dashboard's
  preview, and shows the issue's column, **Epic**, the epic it belongs to, the epic it
  describes, its estimate, assignees, and labels. The issue that describes an epic carries its own
  plan's estimate and epic, from the same batch and only when the user can read it, so its
  preview names that epic even when the page does not list it. When the organization's last board, as this tab
  loaded it, shows an open issue of the organization, **Open on board** goes to its card there.
  While it is open, `O` opens the issue in Forgejo and `Escape` closes the preview.

| Endpoint | Result |
|---|---|
| `GET /api/epics?org=` | `{ org, closedSince, closedDays, columns, epics, failedRepos, incomplete }`, with `closedSince` the Done window's start, `closedDays` its length in days, and `incomplete` as `{ children }`. |
| `GET /api/epics/open?org=` | `{ epics }`, the open epics as `{ id, title }` by title, case and accents aside, then by id, for pickers. |
| `POST /api/epics` | Adds an open epic and answers with `{ epic }`. |
| `POST /api/epics/update` | Renames, closes, or reopens an epic and answers with `{ epic }`. |
| `POST /api/epics/delete` | Deletes an epic and answers with `{}`. |
| `POST /api/plan/epic` | Adds an issue to an epic, or removes it with `epic: null`, and answers with `{ key, repoId, number, plan }`. |

An epic in `GET /api/epics` is `{ id, title, state, version, updatedAt, issue, progress, issues }`.
`issue` is null, `{ _tag: "Issue", key, repo, repoId, number, title, url, state, column, labels,
assignees }`, or `{ _tag: "Unavailable" }`. An issue is `{ _tag: "Unavailable" }` or the same
`Issue` with its `points` and `rank`. The epic writes answer `{ epic }` as `{ id, title, state,
version }`. `POST /api/epics` takes `{ org, title }`. `POST /api/epics/update` takes `{ org, epic,
version, title, state }` and keeps the link. `POST /api/epics/delete` takes `{ org, epic, version
}`. `POST /api/plan/epic` takes `{ org, repo, number, repoId, epic }`, where `repoId` is the Forgejo
id of the repository the member saw the issue in (409 with the code `issue_replaced` when another
repository has its name now); removing the epic of an issue without a plan changes nothing and
answers `plan: null`. Adding an issue without a plan to an epic gives it a plan in the backlog,
ranked after every other plan of the organization; a planned issue keeps its rank, sprint, and
estimate. The server answers 400 to an invalid title, 403 to a non-member, 404 with the
code `epic_not_found` for an epic the organization does not have, and 409 with the code
`plan_changed` to a stale version and to adding an issue to a closed epic. It answers 400 to a 101st
open epic, to reopening one when 100 are open, and to a 201st issue of an epic.

### Search

The command menu searches issues and pull requests, and finds repositories, views, and the
boards of the last organization on the client.

| Endpoint | Result |
|---|---|
| `GET /api/search?q=&limit=` | `{ items }`: issues and pull requests across every repository the user can read, as dashboard items. |
| `GET /api/instance` | `{ forgejoUrl }`, so the client can link to a repository's page. |

`q` is trimmed text of 1 to 100 characters, and Forgejo matches it against titles and descriptions.
`limit` is a positive integer, default 10, and larger values answer with 20. The server answers 400
to a `q` or `limit` outside this. It asks Forgejo's `GET /repos/issues/search` as the user, first
for `state=open` and then, for what is left of the limit, `state=closed`, so open items come first.
Each state is read page by page until the limit is met or the matches run out, because Forgejo's
page size can be below the limit. The menu does not search before two characters, and waits 200 ms
after the last key.

On a board, the menu also lists the board's cards as the board shows them, from the same reads and
writes on their way (**Writes on their way**, **Newest reads**): no issue under a name its
repository no longer has, as once an edit's answer names its repository under another
organization, and no other repository's issue that a newer read or answer took the name for.

### Keyboard shortcuts

`Cmd` or `Ctrl` with `K` opens the menu, `?` opens the shortcut list, and `g` followed within a
second by `d`, `b`, `p`, `i`, or `e` goes to the dashboard, board, plan, insights, or epics, using
the last organization, its last board, and its remembered repositories. The board and its plan
share the last board. Keys without `Cmd` or `Ctrl` do nothing while the focus is in an input,
textarea, select, or editable element, or while a modal dialog is open.
The shortcuts are one list in `src/client/palette/shortcuts.ts`, which the key handler and the
shortcut list both read. On the board and the Plan page, `?` opens the page's own list, which
includes these; the page handles its single-key shortcuts first, so they win over a sequence that
starts with the same key. On the Plan page `R` refreshes the plan, and the arrow keys, Space, and
the period key work on its issues as on the board's cards. On the dashboard, the Plan page, and
the Epics page, the list also shows the preview's keys.

### Configuration

| Variable | Kind | Purpose |
|---|---|---|
| `APP_URL` | var | Public origin of Tabulo (https, no path). Builds the OAuth redirect URL `APP_URL/auth/callback`. |
| `FORGEJO_URL` | var | Base URL of the Forgejo instance. |
| `FORGEJO_CLIENT_ID` | var | OAuth2 application client ID. |
| `FORGEJO_CLIENT_SECRET` | secret | OAuth2 application client secret. |
| `SESSION_ENCRYPTION_KEY` | secret | 32 random bytes, base64. Encrypts stored tokens. |
| `BOARD_STATUS_SCOPE` | var | Prefix of the status labels, ending in `/`. Default `Status/`. |
| `BOARD_COLUMNS` | var | Optional column order of a default board that no member has changed: full status label names and the reserved words `Todo` and `Done`, comma-separated. Unlisted status labels come before Done in name order. A missing Todo goes first and a missing Done goes last. |
| `BOARD_DONE_DAYS` | var | Days a closed issue stays in Done, 1 to 365. Default 14. |

## Milestones

1. **Sign-in and my dashboard.** Read-only. Deployable to Cloudflare.
2. **Board.** Columns, drag and drop with writes as the user, card order in D1, filters.
3. **Epics and live updates.** Epics view, Forgejo webhooks, Docker image.
4. **Boards.** Shared boards per organization, each with its own repositories, column order,
   and hidden columns.
5. **Plans.** Backlog, sprints, estimates, and epics as records.

## Non-goals

- Replacing Forgejo's issue pages. Tabulo shows a description read-only and links to Forgejo
  for editing it, the title, and older comments.
- Supporting forges other than Forgejo and Gitea-compatible APIs.
- Storing issue content as a second source of truth.
- Custom fields, workflow rules, nested epics, estimation poker, time tracking, and roadmap
  timelines.
