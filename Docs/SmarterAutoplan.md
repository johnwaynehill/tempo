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

**Past-due chores are always on Today; Claude decides on ones due today** (changed
2026-12-24). A Chore-project todo whose due date has passed goes on Today every morning
until it's done, first and on top of Claude's picks. The prompt lists them as already on
Today so their time counts. Taking one off Today rests it for that day only, not the usual 3.
Chores due today are ordinary candidates that Claude takes when the day has room. (From
2026-12-07 to 2026-12-24 past-due chores were optional too, after the first live dry run
filled half of Today with them.) The heuristic fallback (no API key, or the call fails)
also adds every chore due today. The non-AI Today set (`generateTodaySet`) adds both.

**Why-lines on Today.** Reasons are stored in a new `today_sets.reasons` jsonb column
(`{ [todoId]: reason }`) and shown under each pick on the web Today page. When
chores are added without Claude picking them, they get a server-written reason ("Chore due
today", "Chore, 2 days overdue").
The iOS Today list shows them the same way.

**Dry run.** `POST /api/internal/autoplan?dryRun=1` returns the picks, reasons and the
day context it used, without touching Today or the run date. For tuning the profile.

Migration: `Docs/migrations/2026-12-07-today-set-reasons.sql`, applied before the API deploy.

## Phase 2: learn from history (built)

`api/src/lib/autoplan-history.ts` works out a short facts block from data Tempo already
keeps, with no new tables: past Today sets (`today_sets`, one row per day) and the todos
(`completed_at`, `estimated_minutes`, `actual_minutes`). The prompt gets it as "What their
history shows", and a dry run returns it as `dryRun.history`.

- **Follow-through on Today** (last 90 days): of the todos on each day's Today, how many
  were finished that same local day, overall and by weekday, size, energy and project
  (top 6). A group needs 5 picks to get a line.
- **Pace** (last 28 days, so a new routine like the new job shows up quickly): todos
  finished per day for each weekday, and the share finished in the morning, afternoon,
  evening and late night.
- **Estimate calibration** (last 90 days): median actual ÷ estimate over timed todos,
  once there are 5. Claude is told to scale estimates by it when adding up time.
- **Carry-overs:** each candidate shows "on Today N days running, not done" (a day with
  no Today set breaks the run). At 3 or more days Claude either leaves it out or picks it
  with a smaller first step named in its reason.
- **Skips:** a todo taken off Today is left out of the pool for a few days, not just that day
  (3 days in this phase; phase 4 lengthens it).

Lines with too little data behind them are left out; with no history the prompt says
"not enough history yet". Past Today sets only record what was on Today, so picks the
user added by hand later in the day count only if the web app saved them to the set.

## Phase 3: steadier day to day (built)

- **Yesterday's plan is the starting point.** The prompt lists yesterday's Today, each
  pick marked done or not done. Claude is told to keep yesterday's unfinished picks
  unless today can't hold them or they're stuck, then add to them, and not to swap in a
  fresh set for its own sake. Dry runs return it as `dryRun.yesterday`.
- **Balance across goals.** A new history line counts the last 7 days' Today picks per
  goal (each todo's `supports`, matched case-insensitively), done and not, and lists goals
  with open todos and no picks as "none". Claude is told a starved goal has a case today
  and one that had most of the week can rest. Only shown with two or more goals.
- **Weekly Review: "What autoplan has learned".** `GET /api/autoplan-insights` returns the
  history lines, and the current week's Review page shows them above the reflection.
  The lines are worded neutrally, so the same text works in the prompt and on the page.

## Phase 4: remember what gets taken off Today (built)

Taking a todo off Today only stamped `dismissed_from_today` and dropped it from the day's
set. So autoplan's history never showed that a pick was turned down, and follow-through
looked better than it was.

- **`today_removals`**: one row per todo and local day, written by `PUT /api/todos/:id`
  when a client sets `dismissedFromToday`. No client changes. Code in
  `api/src/lib/today-removals.ts`.
- **Longer rest each time** (removals in the last 90 days): 3 days, then 14, then 30. Due
  today or within 2 days, it rests for that day only; overdue, at most 3 days. Pinning it
  by hand ends the rest. Past-due chores still rest for that day only.
- **Claude sees it.** Candidates show "taken off Today 2 times, last 4d ago", yesterday's
  list says "taken off Today", and a history line names what was taken off in the last 28
  days. Follow-through counts removals as picks that weren't finished.

Migration: `Docs/migrations/2026-12-24-today-removals.sql`, applied before the API deploy.
It seeds each todo's latest removal, the only one kept until now.

## Phase 5: goals from the Planning profile (built)

Goal balance (phase 3) relied on each todo's `supports`, which no app lets you set; only
the Coda import fills it in.

- **Claude names the goal.** Each pick comes back with the profile priority it serves,
  saved in `today_sets.goals`. The balance line counts those (falling back to `supports`),
  and Claude is told a profile priority missing from it had no picks. Dry runs show it.
- **A spot for something other than chores.** The prompt keeps one on weekends and days
  off, and on workdays with 30 minutes of chores or less. It states how many minutes the
  past-due chores add up to. This is an instruction to Claude, not a rule in code.
- **Weekly Review: "Priorities with nothing planned".** `POST
  /api/autoplan-insights/suggestions/:week` asks Claude once a week for one small todo per
  priority with nothing open, saved in `goal_suggestions`. Adding one puts it in the
  Backlog, since autoplan doesn't pick from the Inbox. Web only.

Migration: `Docs/migrations/2026-12-25-autoplan-goals.sql`, applied before the API deploy.

## Open questions

- Should a workday morning ever leave Today empty, if the profile says so?
- Is `work_day_start/end` the job's hours, or the hours for Tempo work? Time Visibility
  uses it as the latter. Phase 1 leaves it alone and relies on the profile.
