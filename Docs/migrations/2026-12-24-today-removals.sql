-- Smarter autoplan, phase 4: remember what gets taken off Today.
--
-- Adds today_removals, one row per (user, todo, local day), written when a client
-- stamps todos.dismissed_from_today. Seeds it with each todo's latest removal, the
-- only one kept until now.
--
-- Run BEFORE deploying the API change. Additive and idempotent, so safe to re-run.
-- NOTE: apply this file directly (do NOT use `db:push` on this project, since it
-- bundles unrelated schema drift and will prompt to truncate the projects table).

CREATE TABLE IF NOT EXISTS today_removals (
  user_id text NOT NULL,
  todo_id uuid NOT NULL,
  date    date NOT NULL,
  PRIMARY KEY (user_id, todo_id, date)
);

INSERT INTO today_removals (user_id, todo_id, date)
SELECT t.user_id, t.id,
       (t.dismissed_from_today AT TIME ZONE COALESCE(p.autoplan_timezone, 'America/Los_Angeles'))::date
FROM todos t
LEFT JOIN user_preferences p ON p.user_id = t.user_id
WHERE t.dismissed_from_today IS NOT NULL
ON CONFLICT DO NOTHING;
