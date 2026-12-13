-- PlanStore.closeSprint, batch statement 2 of 3. Closes the sprint only when every issue left in
-- it is one the closer read as closed, so a refused statement 1 refuses this one too, and only
-- when the rollover passes statement 1's test, so a batch with an invalid rollover changes
-- nothing even when statement 1 had no issue to move. It freezes the sprint's totals in the same
-- write: the issues left in it after statement 1 and the sum of their points, an issue without an
-- estimate counting 0. No row means 409 or 400.
UPDATE sprints SET state = 'closed', closed_at = ?5,
  (done_issues, done_points) = (SELECT count(*), coalesce(sum(points), 0) FROM issue_plans
                                WHERE org = ?1 AND sprint_id = ?2),
  version = version + 1, updated_at = ?5, updated_by = ?6
WHERE org = ?1 AND id = ?2 AND version = ?7 AND state = 'active'
  AND (?3 IS NULL OR EXISTS (SELECT 1 FROM sprints AS target
                             WHERE target.org = ?1 AND target.id = ?3 AND target.state = 'planned'
                               AND target.board_id = sprints.board_id))
  AND NOT EXISTS (SELECT 1 FROM issue_plans
                  WHERE org = ?1 AND sprint_id = ?2
                    AND (repo_id, number) NOT IN (SELECT json_extract(value, '$[0]'),
                                                         json_extract(value, '$[1]')
                                                  FROM json_each(?4)))
RETURNING id, board_id, name, starts_on, ends_on, state, version, done_issues, done_points;
