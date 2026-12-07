-- Smarter autoplan, phase 1: a one-line reason per autoplan pick, shown on Today.
--
-- Adds today_sets.reasons: jsonb object { "<todo id>": "<reason>" }, written by the
-- morning autoplan. Null for sets the heuristic or the user produced.
--
-- Run BEFORE deploying the API change. Additive and idempotent — safe to re-run.
-- NOTE: apply this file directly (do NOT use `db:push` on this project — it
-- bundles unrelated schema drift and will prompt to truncate the projects table).

ALTER TABLE today_sets
  ADD COLUMN IF NOT EXISTS reasons jsonb;
