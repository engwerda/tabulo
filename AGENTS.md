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
  from `test/fake-clock.ts` to `tabulo()`, never real sleeps or timeouts.
- `SessionStore` owns token encryption. Nothing else reads or writes token columns.
- `boardLayout(statusScope, orgLabels, plan)` in `src/worker/board.ts` is the one place that
  decides the columns and an issue's column. A board passes its column order and hidden keys as
  the plan; moves, new issues, card edits, and issue options pass `UNORDERED`, and epics pass the
  default board's order without hiding anything. A board orders its cards by the plan:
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
  transfer to another one does not take them along. Each invariant is a
  constraint or one conditional statement; `docs/planning/sql/checks.sql` exercises them, and
  `test/plan-schema.test.ts` proves the constraints on D1. The fake Forgejo keeps a repository's
  id across `renameRepo` and serves `GET /api/v1/repositories/{id}`.
- `PlanStore` in `src/worker/plan-store.ts` owns the plan tables; nothing else writes them. Its
  `PLAN_SQL` is the single copy of their SQL in code, keyed by the statement's file in
  `docs/planning/sql/statements/`. `test/plan-sql.test.ts` fails when a constant differs from
  its file outside comments, and `test/plan-queries.test.ts` fails when D1 runs one by reading
  all of a stored table or index, or every plan of an organization. Change a statement's file
  and its constant together, and run `docs/planning/sql/run-checks.sh`.
- Plan reads and writes live in `src/worker/plan.ts`. `planTarget` is the one check every plan
  write makes before it writes: membership, the issue read as the user, and its repository's
  current name. Every Forgejo read comes before the one D1 write. `placementRank` in
  `src/worker/plan-store.ts` is the one rule that ranks a drop, for plan placements and board
  moves alike, and `readShownIssue` in `src/worker/board.ts` is the one read of a drop's
  neighbour.
- `openBoard` in `src/worker/board.ts` makes the reads every view of a board starts with, and
  `readBoardRepos` in `src/worker/board-read.ts` makes a board's per-repository reads, so every
  reader of a board treats renamed, unreadable, and failed repositories alike.
- Board writes live in `src/worker/board.ts`. `moveCard` and `createCard` check organization
  membership before any Forgejo write; the card edits (`setAssignee`, `setLabel`,
  `setMilestone`, `addComment`) refuse archived repositories and let Forgejo decide the rest.
  `moveCard` makes every check, the identity of the issue's repository and the neighbours'
  plans included, before its first Forgejo write, reuses each neighbour's issue read for its
  column and repository id, and stores the plan only after the Forgejo writes succeed.
- `src/shared/card-order.ts` holds the order rules that the server and the client share:
  `compareCardOrder` sorts a board column and a plan's lists, `rankBetween` and `rankSuffix`
  build a rank, and `optimisticRank` ranks a drop on the client as `placementRank` does on the
  server, searching a `rankOrder` built once for any number of drops.
- `src/client/board/board-view.ts` holds the client's pure board logic (column order, filters,
  drop neighbours and `plannedMove`, which names a drop's planned neighbours, `columnLandings`,
  the one rule for where a dropped card lands, which the drag's gap, its announcements, its
  keyboard moves, and the drop all follow, and which sends nothing for a drop that leaves the card
  in place; it reads the board once for every drop of a card in a column, so a drag keeps one
  (`dragLandings`) while the board and the card's column stay, and `cardLanding` asks it about one
  drop, `columnItems` and `landingSlot`, which place the divider above a column's cards without a
  plan and the gap among them, `undoMove`, which puts a planned card back at its rank,
  `movePlace`, which names an end of a column (the top for the card menu, new issues, and a drop
  directly above the column's first planned card with nothing filtered above it, the bottom for a
  drop among the cards without a plan and for Undo of a card without a plan), `madeMove`, which
  builds a move as the member makes it on the board as it shows, `withCard`, the rule that places
  a move's answer, or a move on its way, on a board, `sentMove` and `sentCreate`, which build a
  queued move's or new issue's request, and the move's Undo, from that board when the write's turn
  comes, `heldBoard` with `nextHold`, which keep the layout still while the person uses the board
  by holding each card's column and rank, and hold nothing while a write is pending, and
  `nextSeen`, which decides what screen readers hear as it lands), and `board-settings.ts` the
  board settings dialog's (the draft, its requests, and the rebase after a 409). The column drag
  on the board builds its order there too, with `dropColumn`, `placeColumnAsIn` for Undo and
  Retry, and `withColumnOrder`.
  `src/client/plan/plan-view.ts` holds the Plan page's: its lists (`planLists`), a drop's place
  and neighbours (`dropIndex`, `dropNeighbours`), a placement on its way (`PlaceWrite`, which
  `madePlacement` builds as the member makes it, and `placeRequest`, which names a placement's
  neighbours when its turn comes), and what `?item=` names (`findPlanPreview`). The worker
  tsconfig includes these with `projection.ts` so tests can import them. The Plan page's
  placements, the board's moves, and its new issues share one mutation scope per organization
  (`placeScope`, whatever the address's spelling of its name), because they write the same ranks,
  so they reach the server one at a time in the order the member made them.
- `project` in `src/client/board/projection.ts` is the one projection of an organization's
  moves and placements on their way (`OrgWrite`), which every board and the Plan page show
  through `useOrgViews`. It reads every cached board and plan of the organization (`orgReads` in
  `board-sync.ts`), where the newest read of a card wins when two disagree on its plan. Then, in
  the order the member made them, each write names its neighbours on the board or plan it was
  made on as the writes before it leave it, is ranked once among every plan the client knows, as
  `placementRank` ranks it among every plan of the organization, and goes on every board and plan
  by the functions that place a confirmed answer (`withCard`, `withBoardCard`, `placedPlan`,
  `withCardPlan`). So every board and plan shows the cards they share in one order. A projected
  rank is compared only with ranks of the same run: no request, Undo, cache, or held board
  carries one. New issues have no key until the server answers, so the projection skips them.
- `src/client/board/page-parts.tsx` holds what the board and the Plan page share around their
  contents: the notices, the empty and missing states, the options menu, `useNow`, and
  `useOnline`. `BoardSwitcher` takes the view its links open, so switching boards stays on the
  page.
- `src/client/board/use-held-board.ts` wires the hold into `BoardPage`. What the board shows
  can be a held board, so writes build from the projection (`orgViews` in `board-sync.ts`), and
  only a move's `fromColumn` comes from the shown board, so the server refuses a move made on a
  held layout.
- `src/client/board/BoardColumns.tsx` runs card and column drags in one `DndContext`, because
  the cards' context must wrap every column. Each kind's collisions, keyboard moves,
  announcements, drag-over, drop, and overlay are its entry in a
  `Record<DragKind, DragBehaviour>`. While a card is held the column sortables are not drop
  targets, so card drags see only lists and cards. Each column's sorting strategy opens the gap
  at `landingSlot`, not at the pointer, and the dividers are sortable items that collisions and
  keyboard moves skip.
- A client write that changes what boards show (a card move, new issue, card edit, comment,
  board settings, board delete, or plan placement) runs under `boardWriteKey(org)`.
  `syncBoardsWithWrites` in `src/client/board/board-sync.ts` then stops the organization's board
  reads when it starts, and keeps every cached board and plan of the organization, shown or not,
  until no write of the organization is pending, so a queued write always finds the board or plan
  it resolves its place from. Once its last pending write ends, it stops the reads that started
  meanwhile, a board's first read among them, and reads every board of the organization again.
  The Plan page's query key, `planQueryKey`, sits under `everyBoardQueryKey(org)`, so the plan is
  one of those reads. While `writingBoards` is true a refresh of a loaded board does nothing, and
  the settings dialog's 409 reload reads past the cache. A move or new issue that succeeds puts
  its answer on every cached plan and board of the organization (`storeBoardCard`), in its column
  on a board that shows the column and the repository and off a board that hides it (`withCard`),
  and a placement its plan (`storePlacement`), in `onSuccess`, which the shared scope runs before
  the next write starts, so a queued placement resolves against the order the server stored. A
  cached board's or plan's `dataUpdatedAt` is when the server last answered it: every client edit
  of one goes through `editCached`, which keeps it, so the projection knows the newest read.
- The board and plan caches hold only what the server answered and what confirmed writes stored.
  The one exception is a column drag, which writes the new column order to its board's cache
  before the save and puts the order back when the save fails. Moves and placements on their way
  show from the mutation cache (`project`), so a failed write leaves nothing to take back. Every
  write that carries a position takes only the member's intent when it is made, such as a drop's
  neighbours or the top of a column, and resolves the rest from those caches when its turn comes:
  `moveWrites`, `placeWrites`, and `createWrites` in `board-sync.ts` give the board's moves, the
  Plan page's placements, and new issues their scope and the mutation function that does so. A
  move or placement names the organization's moves and placements on their way when it is made
  (`ahead`). `moveWrites` does not send a move when an earlier move of the same card failed
  (`MoveSkipped`), and neither sends a write dropped beside an issue whose own earlier write
  failed (`NeighbourNotSaved`, `unsavedNeighbour`); a write to an end of a column or the backlog
  still goes. Undo, and its Retry, start only once no write of the organization is pending
  (`undoWhenSaved`), since the rank Undo names can be placed exactly only among stored ranks.
  After a move that Forgejo applied only in part, `moveWrites` reads every cached board and plan
  of the organization again, past the query cache, before the next write starts.
- `src/client/issue/IssuePanel.tsx` is the shared issue panel: the frame, the description and
  comments, the comment box, and the pull requests that reference an issue. The board's
  `CardPanel` composes it with the status menu, the pickers, and previous and next; the
  dashboard's `DashboardPanel` composes it with read-only properties and Mark read; the Epics
  page's `EpicPanel` composes it with read-only properties, Part of, and Open on board; the Plan
  page's `PlanPanel` composes it with the issue's place in the plan, Add to backlog, read-only
  properties, and Open on board. All four read the same `issue-detail` and `issue-pulls` queries
  and keep the same comment draft.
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
- `src/client/theme.ts` owns the light, dark, and system theme. `public/theme-init.js` applies
  it before first paint with the same storage key. Chart colors are the `--chart-*` properties
  in `src/client/styles.css`.
- `buildInsights` in `src/worker/insights.ts` computes every insights aggregate from decoded
  Forgejo data, with no Effect services; `src/worker/load-insights.ts` only reads. The client's
  charts in `src/client/charts/` are hand-built SVG and color from the `--chart-*` tokens.
- `src/shared/api.ts` holds the API payload schemas. The client decodes responses with them.
- Deployment values (hosts, the OAuth client ID, the D1 `database_id`) go in the gitignored
  `wrangler.deploy.jsonc`, never in `wrangler.jsonc`, which is the public template.
  `vite.config.ts` merges it into the build.
- Imports use explicit `.ts` extensions so `scripts/` runs under Node without a build step.
