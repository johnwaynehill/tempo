# Smarter autoplan

Making the morning autoplan pick a Today that fits the person and the day,
instead of a plausible-looking handful from the backlog.

**Status:** planned 2026-12-07 (todo "Make auto-plan much smarter"). Phase 1 built 2026-12-07. It also lets yesterday's unfinished picks back into the pool, the simplest part of phase 3.

## The problem

Autoplan's picks feel random from day to day, and they ignore how full the day is.
That got worse with a regular job: a weekday now has an hour or two after work, not
a whole day.

Today the morning run (`api/src/lib/autoplan.ts`, cron at 13:30 UTC):

1. Scores every eligible todo on due date (40), impact (8 per point), energy match
   against the last energy set (25) and age (10).
2. Sends the top 12 to Claude with a one-line prompt: "ADHD productivity assistant,
   pick 3–5, return JSON".
3. Pins the picks, plus any due or overdue Chore.

Claude knows a title, energy, size, impact, estimate, due date and project per todo,
and nothing else. It always picks 3–5, whatever the day holds.

## What Tempo already knows but autoplan ignores

| Data | Where | Use |
|---|---|---|
| Personal calendar (Google, synced) and Tempo events | `calendar_events` | How much of today is already spoken for |
| Working hours | `user_preferences.work_day_start/end` | Set for Time Visibility's overcommitment check |
| When each todo was done | `todos.completed_at` | What actually gets finished, and when |
| Timed minutes vs estimate | `todos.actual_minutes`, `estimated_minutes` | Calibrate the day's budget |
| What was on Today each day | `today_sets` | What keeps getting carried over |
| Skipped from Today | `todos.dismissed_from_today` | Don't re-suggest it tomorrow |
| Which goal a todo serves | `todos.supports` | Balance across goals |
| About the person | "About me" note, mood check-ins, weekly reviews | Goals, ADHD patterns |

The work calendar isn't connected, so meetings during the workday are invisible. The
planning profile covers that by saying when work happens.

## Principles

- **Fewer, better picks.** A packed weekday should get one or two small things, not
  five. An empty Today is not a failure.
- **Say why.** Every pick carries a one-line reason, shown on Today. A reason that
  doesn't ring true is the fastest way to see the profile needs editing.
- **The person stays the author.** The profile is a note they write and edit, not
  something inferred and hidden. History signals are shown to Claude as plain facts.
- **Shame-free.** Reasons and history are stated as facts ("carried over 4 days"),
  never as judgments.
- **Same cost envelope.** One Claude call per morning, inside the $2/day AI cap.

## Phase 1: tell it about you

**Planning profile note.** A note titled **Planning profile** (matched case-insensitively).
Autoplan reads it each morning and puts it in the system prompt. Suggested sections:
work schedule, capacity by day type, best focus times, how my ADHD shows up, current
goals, never on Today. Capped at 6,000 characters. Without the note, autoplan works
as before but with the new prompt.

**Day context.** The prompt states the date and weekday, today's timed calendar events
with local times, all-day events and the current energy setting.

**Bigger, richer pool.** 25 candidates instead of 12, each with its description (first
200 characters), estimate, how long it has existed, `supports`, and days until or past
its due date.

**Claude picks the count.** 1 to 5 picks, sized to the capacity the profile
and calendar describe. Structured output (`output_config.format`) returns
`{ picks: [{ todo_id, reason }] }`, so no fence-stripping. Effort `medium`, since it's one
call a day and the reasoning is the point.

**Claude decides on due chores** (changed 2026-12-07, after the first live dry run
filled half of Today with overdue chores). Due or overdue Chore-project todos are
ordinary candidates, marked "due today" or "overdue by N days", and the prompt tells
Claude to take one when the day has room and that a longer delay strengthens its case.
Only the heuristic fallback (no API key, or the call fails) still adds every due chore
on top of its picks. The non-AI Today set (`generateTodaySet`) is unchanged.

**Why-lines on Today.** Reasons are stored in a new `today_sets.reasons` jsonb column
(`{ [todoId]: reason }`) and shown under each pick on the web Today page. When the
heuristic fallback forces chores in, they get a server-written reason ("Chore due
today", "Chore, 2 days overdue").
iOS shows them in a follow-up.

**Dry run.** `POST /api/internal/autoplan?dryRun=1` returns the picks, reasons and the
day context it used, without touching Today or the run date. For tuning the profile.

Migration: `Docs/migrations/2026-12-07-today-set-reasons.sql`, applied before the API deploy.

## Phase 2: learn from history

Computed server-side from the last 90 days and passed to Claude as a short facts block:

- Completion by project, size and energy: how many picked, how many done.
- Done by weekday and by hour (from `completed_at`), to find when things actually happen.
- Estimate calibration: median actual ÷ estimate where both exist.
- Carry-overs: todos on Today 3+ days without being done. Claude either picks a smaller
  first step (suggesting a breakdown in the reason) or rests it.
- Skips: anything dismissed from Today in the last 3 days is left out of the pool.

## Phase 3: steadier day to day

- Yesterday's unfinished picks are the starting point, so Today reads as a continuation.
- Spread picks across `supports` goals over the week, so none is starved or crowded out.
- Weekly Review gets a short "what autoplan learned" section, from the Phase 2 facts.

## Open questions

- Should a workday morning ever leave Today empty, if the profile says so?
- Is `work_day_start/end` the job's hours, or the hours for Tempo work? Time Visibility
  uses it as the latter. Phase 1 leaves it alone and relies on the profile.
