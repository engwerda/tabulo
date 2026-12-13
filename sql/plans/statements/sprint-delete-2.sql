-- PlanStore.deleteSprint, batch statement 2 of 2. The foreign key refuses it if an issue still
-- names the sprint.
DELETE FROM sprints WHERE org = ?1 AND id = ?2 AND version = ?5 AND state <> 'closed';
