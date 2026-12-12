-- PlanStore.closeSprint, batch statement 1 of 3 (org ?1, sprint ?2, rollover ?3 or NULL,
-- closed issues ?4 as [[repoId, number], ...], now ?5, login ?6, version ?7). `closed` is the
-- issues the closer read as closed. Moves every other issue of the sprint, so an issue the closer
-- could not read, or one added after the read, rolls over too. It moves them only while the
-- sprint is active at `version`, the rollover is a planned sprint of the same board, and the
-- rollover ends with at most 200 issues. Each issue's change of list counts one, and each issue it
-- moves is answered with its plan, so the closer learns where its issues went. Uncorrelated
-- subqueries see the table as it was before the statement. The sprint's issues are named by key so
-- that SQLite reads them from the sprint's index, not from every plan of the organization.
UPDATE issue_plans SET sprint_id = ?3, list_changes = list_changes + 1,
  revision = revision + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1
  AND (repo_id, number) IN (SELECT repo_id, number FROM issue_plans
                            WHERE org = ?1 AND sprint_id = ?2)
  AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                                FROM json_each(?4))
  AND EXISTS (SELECT 1 FROM sprints
              WHERE org = ?1 AND id = ?2 AND version = ?7 AND state = 'active')
  AND (?3 IS NULL OR (
    EXISTS (SELECT 1 FROM sprints AS target
            WHERE target.org = ?1 AND target.id = ?3 AND target.state = 'planned'
              AND target.board_id = (SELECT board_id FROM sprints WHERE org = ?1 AND id = ?2))
    AND (SELECT count(*) FROM issue_plans WHERE org = ?1 AND sprint_id = ?3)
      + (SELECT count(*) FROM issue_plans
         WHERE org = ?1 AND sprint_id = ?2
           AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'),
                                                json_extract(value, '$[1]')
                                         FROM json_each(?4))) <= 200))
RETURNING repo_id, number, rank, sprint_id, points, epic_id,
  (SELECT title FROM epics
   WHERE epics.org = issue_plans.org AND epics.id = issue_plans.epic_id) AS epic_title,
  list_changes, revision;
