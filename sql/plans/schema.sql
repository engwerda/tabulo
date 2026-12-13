-- migrations/0005_plans.sql, with migrations/0006_list_changes.sql
--
-- Tabulo's plan: the epics of an organization, the sprints of a board, and each planned issue's
-- place in them. Forgejo owns the issues, so no table here holds an issue's title, state, labels,
-- or any other issue content. A plan names an issue by its repository's Forgejo id and its number,
-- which a rename or a transfer of the repository does not change.
--
-- Every invariant is a constraint here or one conditional statement in PlanStore, because D1 has
-- no interactive transactions. Guards may read another store's table; only the owner writes it.

-- An epic of one organization. `issue_repo_id` and `issue_number` name the issue that describes
-- the epic, if any; the importer sets them to the parsed epic's issue. That issue is not one of
-- the epic's issues unless an issue_plans row says so.
CREATE TABLE epics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 255),
  state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  closed_at INTEGER,
  issue_repo_id INTEGER CHECK (typeof(issue_repo_id) IN ('integer', 'null') AND issue_repo_id >= 1),
  issue_number INTEGER CHECK (typeof(issue_number) IN ('integer', 'null') AND issue_number >= 1),
  version INTEGER NOT NULL CHECK (version >= 1),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
  CHECK ((issue_repo_id IS NULL) = (issue_number IS NULL)),
  -- The parent key of issue_plans' foreign key, which keeps an issue's epic in its organization.
  UNIQUE (org, id)
);

-- The Epics page reads open epics and epics closed since the Done window started.
CREATE INDEX epics_by_state ON epics (org, state, closed_at);

-- An issue describes at most one epic of an organization, so the importer can rerun.
CREATE UNIQUE INDEX epics_by_issue ON epics (org, issue_repo_id, issue_number)
  WHERE issue_repo_id IS NOT NULL;

-- A sprint of one board. The default board has no boards row until a member changes it, so
-- `board_id` is not a foreign key; PlanStore's insert checks that a stored board exists, and
-- board-delete-sprints.sql deletes a deleted board's closed sprints.
CREATE TABLE sprints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  board_id TEXT NOT NULL
    CHECK (board_id = 'default' OR (length(board_id) = 8 AND board_id NOT GLOB '*[^a-z0-9]*')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- Calendar days as YYYY-MM-DD; date() rewrites any other text, such as 2026-02-30.
  starts_on TEXT NOT NULL CHECK (date(starts_on) IS starts_on),
  ends_on TEXT NOT NULL CHECK (date(ends_on) IS ends_on),
  state TEXT NOT NULL CHECK (state IN ('planned', 'active', 'closed')),
  closed_at INTEGER,
  -- The sprint's history, frozen when it closes: how many issues it kept and the sum of their
  -- points, an issue without an estimate counting 0. The close then returns the kept issues to
  -- the backlog, and nothing changes the totals afterwards, so a kept issue that is reopened,
  -- placed elsewhere, or estimated again leaves them as they were.
  done_issues INTEGER CHECK (typeof(done_issues) IN ('integer', 'null') AND done_issues >= 0),
  done_points INTEGER CHECK (typeof(done_points) IN ('integer', 'null') AND done_points >= 0),
  version INTEGER NOT NULL CHECK (version >= 1),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  CHECK (ends_on >= starts_on),
  CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
  CHECK ((state = 'closed') = (done_issues IS NOT NULL)),
  CHECK ((state = 'closed') = (done_points IS NOT NULL)),
  UNIQUE (org, id)
);

-- A board has at most one active sprint.
CREATE UNIQUE INDEX sprints_active ON sprints (org, board_id) WHERE state = 'active';

-- The board's planned and active sprints, the limit of 20 of them, and its closed sprints with
-- the latest first day first.
CREATE INDEX sprints_by_board ON sprints (org, board_id, state, starts_on);

-- The plan of one issue in one organization: its rank in the organization's one backlog order,
-- its estimate, its sprint, and its epic. An issue without a row is New. Rows outlive the
-- issue's state: a closed issue keeps its epic, which is how progress counts it, and its sprint
-- until the sprint closes. No issue names a closed sprint; its totals are its history.
--
-- The table is WITHOUT ROWID, so its primary key is the table: a lookup by issue reads one
-- b-tree, and each index below holds the issue's key after its own columns. Without statistics,
-- SQLite prefers the primary key's range over the whole organization to an index whose rows then
-- need a lookup by key. So each index holds every column the reads through it want, and an update
-- of a sprint's or an epic's issues names them by key from the index (sprint-close-1.sql).
CREATE TABLE issue_plans (
  org TEXT NOT NULL,
  repo_id INTEGER NOT NULL CHECK (typeof(repo_id) = 'integer' AND repo_id >= 1),
  number INTEGER NOT NULL CHECK (typeof(number) = 'integer' AND number >= 1),
  -- A fractional-indexing key, compared by code unit; ties sort by card key.
  rank TEXT NOT NULL CHECK (rank <> '' AND rank NOT GLOB '*[^0-9A-Za-z]*'),
  points INTEGER CHECK (points IS NULL OR (typeof(points) = 'integer' AND points BETWEEN 0 AND 100)),
  sprint_id INTEGER,
  epic_id INTEGER,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  -- How many times `sprint_id` changed: migrations/0006_list_changes.sql, which adds it.
  list_changes INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(list_changes) = 'integer' AND list_changes >= 0),
  -- How many times the plan was written, from 1: migrations/0006_list_changes.sql, which adds it.
  -- Every statement that writes a plan adds one.
  revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 1),
  PRIMARY KEY (org, repo_id, number),
  -- An issue's sprint and epic belong to its organization, and neither can be deleted while an
  -- issue names it: PlanStore clears the issues in the same batch as the delete.
  FOREIGN KEY (org, sprint_id) REFERENCES sprints (org, id),
  FOREIGN KEY (org, epic_id) REFERENCES epics (org, id)
) WITHOUT ROWID;

-- The next rank above or below a drop, and the last rank of the organization.
CREATE INDEX issue_plans_by_rank ON issue_plans (org, rank);

-- A sprint's issues and their points: the board's filter, the Plan page's counts, closing, the
-- totals a close freezes, and the 200 limit.
CREATE INDEX issue_plans_by_sprint ON issue_plans (org, sprint_id, points);

-- An epic's issues in rank order with their points: the Epics page and the 200 limit.
CREATE INDEX issue_plans_by_epic ON issue_plans (org, epic_id, rank, points);
