-- PlanStore.deleteEpic, batch statement 2 of 3. Deletes the epic at `version`; the foreign key
-- refuses it if an issue still names the epic. A gone or changed epic changes nothing, and
-- epic-refusal.sql, statement 3, tells which.
DELETE FROM epics WHERE org = ?1 AND id = ?2 AND version = ?5;
