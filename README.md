# Tabulo

Tabulo is a planning companion for [Forgejo](https://forgejo.org). It shows each person one page
with their review requests, the open issues and pull requests assigned to them, their mentions,
the items they created, and their unread notifications, across every repository they can access.

For a team it adds shared kanban boards across repositories of one organization, each with its
own repositories and column order. Moving a card changes the issue's status label, or closes or
reopens it, in Forgejo. An insights page charts the throughput, backlog, CI health, and
repository health of chosen repositories.

Forgejo stays the source of truth. Tabulo signs you in with Forgejo, acts with your own OAuth
token, and links back to Forgejo for every issue and pull request. It needs no Forgejo plugin,
no admin rights, and no shared service account. Besides sessions it stores only the plan, which
orders the board's cards and holds the backlog, sprints, estimates, and epics, and the boards,
which are saved views; it never creates labels. Epics track larger pieces of work through their
issues.
[docs/spec.md](docs/spec.md) describes the contract.

Tabulo is one Cloudflare Worker that serves both the API and the React app, with sessions in D1.

## Run Tabulo locally

You need Node.js 22.18 or later and an account on a Forgejo instance.

1. In Forgejo, open **Settings > Applications** and create an OAuth2 application. Set the
   redirect URI to `http://localhost:5173/auth/callback`. Keep the client ID and client secret.
2. Install the dependencies:

   ```sh
   npm ci
   ```

3. Copy the example settings and fill in your Forgejo URL, client ID, and client secret:

   ```sh
   cp .dev.vars.example .dev.vars
   ```

4. Generate the session encryption key and paste it as `SESSION_ENCRYPTION_KEY` in `.dev.vars`:

   ```sh
   openssl rand -base64 32
   ```

5. Create the local D1 tables:

   ```sh
   npm run db:migrate:local
   ```

6. Start the development server and open <http://localhost:5173>:

   ```sh
   npm run dev
   ```

### Try Tabulo without a Forgejo instance

`npm run dev:forgejo` starts a fake Forgejo on <http://localhost:3456> with a demo organization,
repositories, labels, and issues. It is the in-memory Forgejo the tests use, and it signs you in
as `ada` without asking. Point the development server at it, which replaces your `.dev.vars`,
and create the local tables:

```sh
node scripts/dev-forgejo.ts --print-vars > .dev.vars
npm run db:migrate:local
```

Then run `npm run dev:forgejo` and `npm run dev`, each in its own terminal, and open
<http://localhost:5173>.

The fake keeps its data in memory, so restarting it resets the demo and signs you out.

## Deploy to Cloudflare

Tabulo needs a Cloudflare account with Workers and D1. The steps use `wrangler`, which is
installed as a development dependency.

Before you start, check these:

- Tabulo runs on a custom domain, such as `tabulo.example.com`, in a zone you have added to
  Cloudflare. The `workers.dev` and preview URLs are turned off in `wrangler.jsonc`, because
  sign-in and the session cookie work only on the one origin in `APP_URL`.
- If the hostname already has a DNS record, delete it. Cloudflare cannot attach the Worker to a
  hostname that has one.
- Forgejo must be reachable from the internet over HTTPS. The Worker calls it from
  Cloudflare's network, not from your machine.

`wrangler.jsonc` is a template, so leave it as it is. Put your deployment's values in
`wrangler.deploy.jsonc`, which git ignores. `npm run build` merges that file over the template.
Its `routes` replace the template's routes. Each of its `vars` replaces the template's var of
the same name, so it can also set `BOARD_*` and `EPIC_LABEL`. Each of its `d1_databases`
entries merges into the template entry with the same `binding`. Its `workers_dev` replaces the
template's `workers_dev`. Any other key stops the build.

To serve Tabulo on its `workers.dev` address instead of a custom domain, set
`"workers_dev": true`, `"routes": []`, and `APP_URL` to
`https://tabulo.<your subdomain>.workers.dev` in `wrangler.deploy.jsonc`, and use that address in
the Forgejo redirect URI. Leave the preview URLs off, because sign-in works only on `APP_URL`.
Cloudflare's rate limiting rules do not apply to `workers.dev`, so the `/auth/login` rule
described below is not available there.

1. Sign in to Cloudflare:

   ```sh
   npx wrangler login
   ```

2. Create an OAuth2 application in Forgejo as in the local setup, with the redirect URI
   `https://<your Tabulo host>/auth/callback`.
3. Copy the example deployment settings:

   ```sh
   cp wrangler.deploy.example.jsonc wrangler.deploy.jsonc
   ```

4. Create the database. When Wrangler offers to add it to your configuration, answer no, so
   that `wrangler.jsonc` stays unchanged. Copy the `database_id` it prints into
   `wrangler.deploy.jsonc`.

   ```sh
   npx wrangler d1 create tabulo
   ```

   Keep the name `tabulo`. `npm run db:migrate:remote` reads `wrangler.jsonc` and finds the
   database by that name.
5. In `wrangler.deploy.jsonc`, set the `routes` pattern to your Tabulo host, `APP_URL` to
   `https://<your Tabulo host>`, `FORGEJO_URL` to your Forgejo URL, and `FORGEJO_CLIENT_ID` to
   the client ID. Wrangler attaches the custom domain when you deploy.
6. Store the two secrets, because the Worker does not deploy without them. The first command
   asks whether to create the Worker. Answer yes. The second generates the encryption key and
   passes it straight to Wrangler, so the key never goes through your clipboard.

   ```sh
   npx wrangler secret put FORGEJO_CLIENT_SECRET
   openssl rand -base64 32 | npx wrangler secret put SESSION_ENCRYPTION_KEY
   ```

7. Create the tables in the remote database:

   ```sh
   npm run db:migrate:remote
   ```

8. Build and deploy. The build prints `Applying wrangler.deploy.jsonc over wrangler.jsonc`
   when it uses your values.

   ```sh
   npm run deploy
   ```

Each `GET /auth/login` writes a sign-in state to D1 before the user has signed in. If your
Tabulo is reachable from the internet, add a
[rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) for the path
`/auth/login` in the Cloudflare dashboard.

### Update a deployment

Pull the new version, build it, migrate the remote database, and deploy:

```sh
git pull
npm ci
npm run build
npm run db:migrate:remote
npm run deploy
```

The build comes first so that a failing build stops you before the migration changes the
remote database.

The version that orders board cards by the plan starts the board's card order over once: the
order that earlier versions stored is not carried over. Issues already placed on the Plan page
keep their order and show first in their columns; every other card follows, newest first, until
members drag it into place. Board tabs left open across the deploy cannot read the board until
they are reloaded.

Epics are Tabulo records from this version on, and the Epics page shows only those. Before you
update past the version that still offers **Import from labels**, have a member of each
organization import its labeled epics (see [Import epics from labels](#import-epics-from-labels)):
later versions no longer read epics from labels, and the labels and issues in Forgejo stay as they
are.

After you change `wrangler.deploy.jsonc`, run `npm run deploy` to apply it. Always deploy with
`npm run deploy`, which builds first. `npx wrangler deploy` on its own deploys the last build.

## Configuration

A deployment sets its vars in `wrangler.deploy.jsonc` and its secrets with
`npx wrangler secret put`. Local development sets both in `.dev.vars`.

| Variable | Kind | Purpose |
|---|---|---|
| `APP_URL` | var | Public origin of Tabulo, with no path, for example `https://tabulo.example.com`. The OAuth redirect URL is `APP_URL/auth/callback`. |
| `FORGEJO_URL` | var | Base URL of the Forgejo instance. |
| `FORGEJO_CLIENT_ID` | var | OAuth2 application client ID. |
| `FORGEJO_CLIENT_SECRET` | secret | OAuth2 application client secret. |
| `SESSION_ENCRYPTION_KEY` | secret | 32 random bytes, base64. Encrypts the Forgejo tokens stored in D1. |
| `BOARD_STATUS_SCOPE` | var | Prefix of the status labels, ending in `/`. Default `Status/`. The board's columns are the organization's exclusive labels whose name starts with it. |
| `BOARD_COLUMNS` | var | Optional column order of a default board that no member has changed, comma-separated: full status label names such as `Status/In Progress`, and the reserved words `Todo` and `Done`. Status labels not listed come before Done in name order. Default: Todo, every status label by name, Done. |
| `BOARD_DONE_DAYS` | var | Issues closed within this many days appear in Done. A whole number from 1 to 365. Default `14`. |
| `EPIC_LABEL` | var | Full label name that marks an epic. Default `Type/Epic`. |

Production needs `https` in `APP_URL`. The session cookie uses the `__Host-` prefix, which
browsers accept only over HTTPS, with `http://localhost` as the one exception. Tabulo cannot be
served from a sub-path, and it refuses to start a request when `APP_URL` has a path, a query,
or credentials.

Changing `SESSION_ENCRYPTION_KEY` signs everyone out, because existing tokens no longer decrypt.

## Use the dashboard

**Dashboard** in the header lists your review requests, the open issues and pull requests
assigned to you, your mentions, the items you created, and your unread notifications. Click an
item, or a notification about an issue or pull request, to preview it in a panel over the
dashboard: its description, the latest 20 comments, and its labels, author, and last update.
You can comment there. For a pull request, a link opens Forgejo for its files, reviews, and
checks. The address names the preview, so a reload keeps it open and Back closes it. Press `O` to
open the item in Forgejo and `Esc` to close the preview. Cmd-click or Ctrl-click, or a middle
click, opens Forgejo in a new tab instead.

Opening a preview does not mark a notification read. **Mark read** in the preview does, in
Forgejo, and the notification leaves the dashboard.

## Use the board

The board's columns come from the organization's exclusive labels in the status scope, which is
`Status/` unless `BOARD_STATUS_SCOPE` says otherwise. To set them up, open the organization's
**Settings > Labels** in Forgejo and create labels such as `Status/In Progress` and
`Status/Review` with **Exclusive** turned on. Tabulo never creates or changes labels, so the
organization keeps exactly the labels its owners make.

- **Todo** holds open issues without a status label.
- Each status label is a column with its open issues.
- **Done** holds issues closed within the last 14 days (`BOARD_DONE_DAYS`).

Open **Board** in the header and choose an organization. Every organization has a default
board. One with at most 20 repositories that are not archived starts with all of them; a member
chooses the repositories of a larger one. The board's name beside the organization's opens the
board menu, which lists the organization's boards. Members can add more boards there with
**New board…**, up to 50 per organization. Each board has a name, its own repositories, and its
own column order, and can hide columns, so a design team's board can show only the columns it
works in. Every board shares the same status labels, so a card moved on one board is in its new
column on every board. **Board** in the header opens the board you used last. The address is
`/board/<org>` for the default board and `/board/<org>/<id>` for another, so a board can be
bookmarked or shared, filters included.

**Edit board…** in the board menu changes the board's name, repositories, and columns for
everyone who opens it. Drag a column by its handle to move it. With the keyboard, focus the
handle, press Space, move the column with the arrow keys, and press Space again; Escape cancels.
Clear a column's box to hide it. The board then leaves out that column's cards, and nothing
changes in Forgejo. If someone else saves the board while you edit it, Tabulo keeps your changes
on top of theirs, names what they changed, and waits for you to save again. A board can hold
repositories you cannot read. Tabulo counts them without naming them and keeps them when you
save, unless you ask it to remove them, which frees the place of a repository that was deleted.
**Delete board…** deletes any board but the default one; its cards and their order stay.

A member can also drag a column on the board itself, by the grip that shows in its header.
**Undo** in the notice that follows puts it back.

Drag a card with the mouse, or press and hold it on a touch screen. The column under it opens a
gap where the card will land. With the keyboard, Tab moves from column to column and the arrow
keys from card to card. Space picks a card up, the arrow keys move it, and Space drops it; Enter
opens the card, and the period key opens its menu, which can also move it to the top of another
column. Tabulo then changes the issue in Forgejo as you: it adds the column's status label,
removes it when the card goes to Todo, or closes or reopens the issue. Other labels stay as they
are. Forgejo decides whether you may change the issue, so a triage member who can write issues
but not code can move cards too. After a move to another column, **Undo** in the notification
puts the card back where it was, in its column and in the plan. A card that was not in the plan
yet stays in it, after the column's planned cards, since a move gave it its place. A move within
a column offers no Undo.

When you add a card with the **+** in a column header or **New issue**, Tabulo creates the
issue in Forgejo as you, with the column's status label, and puts the card first in the column.
Click a card to open its details beside the board: the description and the latest 20 comments
as Forgejo renders them, and its labels, milestone, and assignees, which you can change there.
You can also add a comment. Tabulo makes each change in Forgejo as you, and Forgejo decides
whether you may. A status label is not offered there; move the card instead. The address names
the open card, so you can share it. Tabulo writes the whole assignee list, so an assignee
change someone makes at the same moment can be lost.

The filters narrow the board by text or `#number`, assignee, label, and milestone. Assignee and
label take several values, and a card shows when it matches any of them. **Assigned to me** puts
`assignee=@me` in the address, so a shared link shows each person their own cards.
`@none` stands for no assignee or no milestone. Collapse a column with the button in its header;
Tabulo remembers it for each board in your browser. Press `?` on the board for the keyboard
shortcuts, such as `/` to search, `N` for a new issue, and `J` and `K` to browse cards in the
details panel.

The order of cards is the organization's plan, shared by everyone on every board and on the Plan
page. A column lists the cards that have a place in the plan first, in that order, then the
others, newest first, below a line that reads "Not in the plan yet". Dragging a card gives it a
place in the plan; a card dropped among the cards without one goes directly after the column's
last placed card, and the gap shows where it will land while you drag.
Only members of the organization can move, reorder, and add cards and change boards; others see
the boards read-only. Cards of archived repositories cannot be changed. A board shows each person
only the repositories they can read in Forgejo.

## Use the insights

Open **Insights** in the header, choose an organization, and choose its repositories. Pick a
period of 24 hours, 7 days (the default), 30 days, 90 days, 6 months, or a year. The address
is `/insights/<org>?repos=<repo>,<repo>&days=<days>`, so a view can be
bookmarked or shared. The page counts 24 hours per hour, 7 days per day, and longer periods per week. Weeks
start on Monday, and hours, days, and weeks are read in your browser's time zone. A period
starts at the beginning of its first hour, day, or week, so the page shows whole ones; the
current one is drawn lighter because it is still in progress.

- **Stat tiles** show open issues and pull requests, issues opened and closed, pull requests
  merged, median times to close and merge, and the CI pass rate, each with its change from the
  period before.
- **Charts** show throughput, the open issue backlog, time to merge, CI outcomes, when
  work happens by weekday and hour, the age of open issues, the top labels, contributors, and
  milestone progress. Each chart has a **Table** button that shows its numbers.
- **Needs attention** lists CI that fails on the default branch, overdue milestones, pull
  requests without an update for a week, and assigned issues without an update for three
  weeks. Each entry links to Forgejo.
- **Repositories** gives each repository a health score from 0 to 100 with the reasons it lost
  points. Expand a row to read them.

To see one person's work, choose them in the **Everyone** menu beside the period, or click a
name under **Contributors**. The address gains `&user=<login>`. The numbers then count the
issues and pull requests that person opened or is assigned to. Milestones, languages,
repository health, failing CI, and overdue milestones still cover the whole repositories. CI
numbers are left out, because a CI run has no author or assignee.

**Copy summary** copies a Markdown report of the page, for a chat message or a status update.

CI numbers come from Forgejo Actions. A repository with Actions turned off shows no CI data.
One page load reads at most 800 pages of issues, pull requests, runs, and milestones from
Forgejo. When a busy organization needs more, the page says which listings it read only in
part.

The dashboard starts with your contribution calendar for the last year, with your current and
longest streaks and your busiest day. Its **Table** button lists the days with contributions.

## Use the epics view

An epic groups the issues of a larger piece of work. Tabulo keeps epics itself, as part of the
plan: an epic has a title, is open or closed, and holds at most 200 issues, and an issue belongs
to at most one epic. Everyone who can see the organization reads an epic's title, so keep
private details out of it.

Open **Epics** and choose an organization. A member adds an epic with **New epic**, and renames,
closes, reopens, or deletes it from its menu. Deleting an epic keeps its issues and their sprints
and estimates; they only leave the epic. A closed epic takes no new issues. An organization has
at most 100 open epics.

To add an issue to an epic, open its preview on the board or the Plan page and choose the epic
under **Epic**, or choose **None** to take it out. An issue moves out of any other epic when it
joins one. Choosing an epic for a New issue also adds it to the bottom of the backlog. Board cards
and plan rows show an issue's epic as a small chip.

Each epic card shows its progress across the default board's columns, how many points of its
estimates are done, and its issues in the plan's order. Expand a card to see them. Search by
title, filter by state, and sort by recent updates, completion, or issue count; the address
keeps them, so you can bookmark or share it. The summary counts open epics that have issues but
none done as at risk.

Click an issue to preview it in a panel over the page: its description, the latest 20 comments,
its column, epic, estimate, assignees, and labels. You can comment there. When the last board
you opened in this tab shows an open issue, **Open on board** opens its card there. The address
names the preview, so a reload keeps it open and Back closes it. Press `O` to open the issue in
Forgejo and `Esc` to close the preview. Cmd-click or Ctrl-click, or a middle click, opens Forgejo
in a new tab instead.

Progress comes from each issue's Forgejo state and the board's column rules. Closed issues count
as Done, even when closed before the board's Done window. Epics appear while open or closed within
`BOARD_DONE_DAYS`. An issue in a repository you cannot read counts in the total and shows as
unavailable, with no name or number. Like the insights, one page load reads at most 800 pages from
Forgejo. It looks up at most 200 issues on their own per attempt; a load whose token Tabulo
refreshes midway tries once more, from the pages left. The page says when it did not read every
issue. The page refreshes every minute.

### Import epics from labels

Earlier versions of Tabulo found epics in Forgejo: an issue with the `Type/Epic` label (or the
full name in `EPIC_LABEL`) was an epic, and its description and the descriptions that named it
listed its children. **Import from labels**, on the Epics page, turns those into Tabulo epics.
Choose up to 20 repositories. Tabulo first shows the epics it would add, marks those from private
repositories, whose titles everyone who can see the organization will then read, and says how many
children it could not read. Import adds them and says what it added and skipped. Archived
repositories can be imported too.

- Each labeled issue, open or closed within `BOARD_DONE_DAYS`, becomes an epic with its title.
  Importing again keeps the epics it added before and adds new ones, so you can import other
  repositories later.
- Pull request children leave their epics: an epic holds only issues.
- A child that already has an epic keeps it. A child a member removed from an imported epic joins
  it again when you import again, so Import stays offered when Tabulo finds no new epic.
- When Forgejo answers in part, the import adds nothing. When Tabulo cannot tell whether an import
  was saved, it says so and asks you to check the repositories again before you import.

The import reads epics as earlier versions did. In an epic's description, it takes the children
one per list item, with or without a checkbox:

```md
- #12
- [x] web#34
1. other-owner/repo#56 Sync upcoming events
- https://your-forgejo.example/owner/repo/issues/78
- [ ] [Fix the login form](https://your-forgejo.example/owner/repo/issues/79)
1. [ ] **#90**: Login page
```

It also takes the issues that name the epic in their own description: `Part of #12`, a line
`Parent: #12`, or a `## Parent` heading followed by `#12`. Tabulo finds these through the epic's
timeline in Forgejo. A child in another repository writes `Part of owner/repo#12` or the epic's
URL: Forgejo records no reference for `repo#12`, so Tabulo cannot find that form. Only the child's
current description counts, outside quotes and code, and `not part of #12` and `Related to #12`
do not make a child.

A bare number belongs to the repository of the issue that writes it; `web#34` belongs to the
same organization. In the epic's description, only the first reference of a list item counts.
Every list counts, so related or blocking issues written as items that start with the reference
become children. The one exception is a sub-epic's own parent: the issue a `## Parent` heading or
a `Parent:` line names is not its child. `\[ ]` and `**[ ]**` are text, so their items list
nothing. Tabulo reads descriptions as CommonMark, as Forgejo renders them, so code, HTML comments,
and Forgejo dependencies do not create links. An HTML comment that starts a line and is never
closed hides the rest of the body.

## Search and shortcuts

Press `Cmd+K` (`Ctrl+K` on Windows and Linux), or choose **Search…** in the header, to open the
command menu. Type to find a view of an organization, a board or repository of the organization
you used last (or your first organization), an item on your dashboard, or an action such as
switching the theme. From two characters on, it also searches the issues and pull requests of
every repository you can access, open ones first. Press `Enter` to run the highlighted result and
`Esc` to close the menu. It lists the commands you used last when the query is empty.

Your avatar in the header opens a menu with the theme (System, Light, or Dark) and **Sign
out**. The theme is remembered in your browser and follows the system setting by default.

| Key | Action |
|---|---|
| `Cmd/Ctrl+K` | Open the command menu |
| `?` | Show the keyboard shortcuts; on the board, the board's own too |
| `g` then `d` | Go to the dashboard |
| `g` then `b`, `i`, or `e` | Go to the board you used last, or the insights or epics of the organization you used last |

Keys without `Cmd` or `Ctrl` are ignored while you type in a field.

## Check a Forgejo instance

`npm run check:forgejo` runs the same Forgejo client and dashboard code as the Worker, using a
token you supply, and prints each section's count and first item. It only reads.

```sh
FORGEJO_URL=https://forgejo.example FORGEJO_TOKEN=<access token> npm run check:forgejo
```

The token needs read access to issues, repositories, notifications, and the user.

## Security

- Sign-in uses OAuth2 with PKCE (S256) and a single-use `state` that expires after 10 minutes
  and is bound to the browser that started the sign-in.
- Tabulo asks Forgejo for the token scopes `read:user`, `read:organization`, `read:repository`,
  `write:issue`, `write:notification`, and `read:misc`, so its tokens cannot change repositories,
  settings, or anything an administrator can. `write:notification` lets the dashboard mark a
  notification read. Forgejo keeps the scopes of a user's first grant to the OAuth2 application.
  If your users signed in to a Tabulo that asked for no scopes, their grants still allow
  everything: create a new OAuth2 application, set its client ID and secret, and each user grants
  the narrower scopes at their next sign-in.
- Earlier versions asked for `read:notification` instead of `write:notification`. Users who
  granted that keep it, and **Mark read** fails for them. Create a new OAuth2 application and set
  its client ID and secret, so everyone grants the new scopes at their next sign-in. Or each such
  user revokes Tabulo in Forgejo under **Settings > Applications > Authorized OAuth2
  applications** and signs in again.
- The session cookie is a random value marked `HttpOnly`, `Secure`, and `SameSite=Lax`. D1
  stores only its SHA-256 hash. A session ends 30 days after sign-in.
- Access and refresh tokens are encrypted with AES-GCM before they are written to D1, and never
  reach the browser.
- Requests that change state must send an `Origin` header equal to `APP_URL`, and a JSON body
  of at most 1 MB or none, so an HTML form cannot send them.
- A card move checks that you are a member of the organization and that the repository is not
  archived. Forgejo then authorizes each issue write as you.
- The app is served with a Content Security Policy that allows only Tabulo's own scripts,
  styles, and requests, and images from Tabulo and `FORGEJO_URL`. It also forbids framing.
  `npm run build` writes the policy to `dist/client/_headers` from `FORGEJO_URL` as
  `wrangler.deploy.jsonc` sets it over `wrangler.jsonc`, so rebuild after you change it. API
  responses are never cached.
- Signing out, or another user signing in in the same browser, clears what Tabulo kept in the
  browser's storage, except the theme.
- The plan's shared order spans repositories with different readers, so a member can tell from
  the ranks that cards they cannot read lie between two of theirs, though not which issues.

## License

Tabulo is free software under the [GNU General Public License v3.0 or later](LICENSE).
