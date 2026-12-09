-- PlanStore.deleteEpic, batch statement 2 of 2. The foreign key refuses it if an issue still
-- names the epic.
DELETE FROM epics WHERE org = ?1 AND id = ?2 AND version = ?5;
