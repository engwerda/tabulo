-- PlanStore.updateEpic and deleteEpic, the last statement of their batch (org ?1, epic ?2, as the
-- write binds them): the epic's version, NULL for an epic the organization does not have. It runs
-- in the write's batch, so it reads the epic as the write found it, and tells why the write changed
-- nothing: a gone epic, another version, or else, at the version the write named, a reopening past
-- 100 open epics. After a write that changed the epic, PlanStore does not read it.
SELECT (SELECT version FROM epics WHERE org = ?1 AND id = ?2) AS version;
