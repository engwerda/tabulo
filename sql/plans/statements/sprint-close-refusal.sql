-- PlanStore.closeSprint, read in the same batch after its three statements (org ?1, sprint ?2,
-- rollover ?3 or NULL, closed issues ?4): why a batch that did not close the sprint refused, as
-- the statements saw the tables. The sprint's state and version, whether the rollover passes
-- sprint-close-1.sql's test, and how many issues the rollover would hold with the sprint's issues
-- not read as closed, which sprint-close-1.sql holds to 200. A refused batch changed nothing, so
-- this reads what the statements read.
SELECT (SELECT state FROM sprints WHERE org = ?1 AND id = ?2) AS state,
  (SELECT version FROM sprints WHERE org = ?1 AND id = ?2) AS version,
  ?3 IS NULL OR EXISTS (SELECT 1 FROM sprints AS target
                        WHERE target.org = ?1 AND target.id = ?3 AND target.state = 'planned'
                          AND target.board_id = (SELECT board_id FROM sprints
                                                 WHERE org = ?1 AND id = ?2)) AS rollover_open,
  (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?3)
    + (SELECT count(*) FROM issue_plans
       WHERE org = ?1 AND sprint_id = ?2
         AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'),
                                              json_extract(value, '$[1]')
                                       FROM json_each(?4))) AS rollover_holds;
