-- PlanStore.openEpics(org ?1), for pickers: at most 100 rows (E2), which listOpenEpics in epics.ts
-- orders by title as people read it, so the statement orders nothing.
SELECT id, title FROM epics WHERE org = ?1 AND state = 'open';
