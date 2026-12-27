-- Smarter autoplan, phase 5: goals from the Planning profile.
--
-- Adds today_sets.goals: jsonb object { "<todo id>": "<priority>" }, written by the
-- morning autoplan, and goal_suggestions, the Weekly Review's suggested todos (one
-- row per user and week).
--
-- Run BEFORE deploying the API change. Additive and idempotent, so safe to re-run.
-- NOTE: apply this file directly (do NOT use `db:push` on this project, since it
-- bundles unrelated schema drift and will prompt to truncate the projects table).

ALTER TABLE today_sets
  ADD COLUMN IF NOT EXISTS goals jsonb;

CREATE TABLE IF NOT EXISTS goal_suggestions (
  user_id     text NOT NULL,
  week        date NOT NULL,
  suggestions jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, week)
);
