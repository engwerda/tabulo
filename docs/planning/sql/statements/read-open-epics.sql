-- PlanStore.openEpics(org ?1), for pickers.
SELECT id, title FROM epics WHERE org = ?1 AND state = 'open' ORDER BY title, id;
