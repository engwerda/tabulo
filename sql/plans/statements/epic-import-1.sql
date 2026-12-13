-- The import's batch (PlanStore.importEpics), statement 1 of 3, once per part of the parsed epics
-- (org ?1, part ?2 as [[repoId, number, title, state, closedAt], ...], now ?3, login ?4, every
-- parsed epic ?5 as [[repoId, number, open], ...] with open 1 or 0). Adds each epic of the part
-- that no epic describes yet (E3, E6), closed when its issue closed, all or none (E2): none when
-- the open epics and the open parsed epics that no epic describes would pass 100. Each part counts
-- the same total, since an open epic one part adds leaves the second count as it joins the first,
-- so the parts add all or none together. An epic that already describes its issue stays as it is.
INSERT INTO epics (org, title, state, closed_at, issue_repo_id, issue_number, version,
  updated_at, updated_by)
SELECT ?1, json_extract(want.value, '$[2]'), json_extract(want.value, '$[3]'),
  json_extract(want.value, '$[4]'), json_extract(want.value, '$[0]'),
  json_extract(want.value, '$[1]'), 1, ?3, ?4
FROM json_each(?2) AS want
WHERE NOT EXISTS (SELECT 1 FROM epics
                  WHERE org = ?1 AND issue_repo_id = json_extract(want.value, '$[0]')
                    AND issue_number = json_extract(want.value, '$[1]'))
  AND (SELECT count(*) FROM epics WHERE org = ?1 AND state = 'open')
    + (SELECT count(*) FROM json_each(?5) AS fresh
       WHERE json_extract(fresh.value, '$[2]') = 1
         AND NOT EXISTS (SELECT 1 FROM epics
                         WHERE org = ?1 AND issue_repo_id = json_extract(fresh.value, '$[0]')
                           AND issue_number = json_extract(fresh.value, '$[1]'))) <= 100
RETURNING id;
