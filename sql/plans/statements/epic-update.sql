-- PlanStore.updateEpic, batch statement 2 of 3 (org ?1, epic ?2, title ?3, state ?4, now ?5,
-- login ?6, version ?7). Renames, closes, or reopens the epic while it is at `version` (E4), and
-- keeps its link and its issues. Reopening counts against the 100 open epics (E2); closing keeps
-- the time it first closed. A gone or changed epic and a reopening past 100 return no row, and
-- epic-refusal.sql, statement 3, tells which. epic-rename.sql, statement 1, has the same guards.
UPDATE epics SET title = ?3, state = ?4,
  closed_at = CASE WHEN ?4 = 'closed' THEN coalesce(closed_at, ?5) END,
  version = version + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1 AND id = ?2 AND version = ?7
  AND (?4 = 'closed' OR state = 'open'
       OR (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open') < 100)
RETURNING id, title, state, version;
