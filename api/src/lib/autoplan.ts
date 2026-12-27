/**
 * Server-side morning auto-plan.
 *
 * Picks 3–5 todos for the user's Today view by combining the same heuristic
 * scoring used in `src/lib/scoring.ts` (ported here so the server doesn't
 * depend on the frontend bundle) with an Anthropic AI ranking pass that
 * narrows the candidate pool to a coherent shortlist.
 *
 * Heuristic-only fallback ships if ANTHROPIC_API_KEY is unset or Anthropic
 * returns an error — the cron should never crash the API.
 */

import { and, eq, inArray } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { getSpendToday, recordUsage } from './ai-usage.js'
import { localDate } from './ai-pricing.js'
import type { TokenUsage } from './ai-pricing.js'
import { sendPlanReady } from './push.js'
import {
  buildSystemPrompt,
  buildUserMessage,
  formatEvent,
  loadDayEvents,
  loadPlanningProfile,
  mandatoryReason,
  PICKS_SCHEMA,
  validatePicks,
  type AutoplanPick,
} from './autoplan-context.js'
import { addDays, carryStreaks, HISTORY_DAYS, loadRecentTodaySets, summarizeHistory, yesterdayPlan } from './autoplan-history.js'
import { loadRemovals, removalsByTodo, restDays } from './today-removals.js'

// --- Tunables ---

const TARGET_COUNT_MIN = 3
const TARGET_COUNT_MAX = 5
const CANDIDATE_POOL_SIZE = 25          // top-N heuristic candidates fed to the AI
const ANTHROPIC_MODEL = 'claude-sonnet-5-5'
// Effort `medium` on a 25-todo pool with a profile can take a while; the cron has no deadline.
const ANTHROPIC_TIMEOUT_MS = 90_000

// Projects whose todos should never be suggested for Today *before* their due
// date (not urgent yet), but are guaranteed on it — and every day after, until
// they're done. Overdue is the case that matters most: a chore that slipped
// past its date is exactly the thing that must not quietly stop appearing on
// Today, or it never gets done. (Reschedule by editing the due date; anything
// still outstanding keeps showing up.) Case-insensitive, trimmed compare.
// Mirrors the same constant in src/lib/scoring.ts — extend both if more
// projects need this.
const DUE_DATE_GATED_PROJECTS = new Set(['chore'])

function isDueDateGatedProject(project: string | null): boolean {
  return project != null && DUE_DATE_GATED_PROJECTS.has(project.trim().toLowerCase())
}

// --- Types ---

type EnergyLevel = 'low' | 'medium_low' | 'medium' | 'high'

const ENERGY_ORDINAL: Record<EnergyLevel, number> = {
  low: 0,
  medium_low: 1,
  medium: 2,
  high: 3,
}

type TodoRow = typeof schema.todos.$inferSelect

// --- Timezone-safe date helpers ---
//
// `runAutoplanForUser` computes "today" in the user's configured IANA
// timezone (see below), but day-granularity comparisons here previously used
// dueDate.getFullYear()/.getMonth()/.getDate(), which resolve in the
// *server's* local timezone (UTC on Railway) — not the user's. That can shift
// which calendar day a due date "counts as" for several hours around each
// timezone's day boundary (e.g. a chore due "today" in Pacific time could
// still read as tomorrow on the UTC server). All day comparisons now go
// through these helpers so they're anchored to the user's timezone.

function localDateString(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

/** Whole days between two YYYY-MM-DD strings (b minus a). */
function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number)
  const [by, bm, bd] = b.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / (1000 * 60 * 60 * 24))
}

// --- Heuristic scoring (mirror of src/lib/scoring.ts) ---

function dueDateUrgency(dueDateStr: string | null, todayDateStr: string): number {
  if (!dueDateStr) return 0.2
  const daysUntil = daysBetween(todayDateStr, dueDateStr)
  if (daysUntil < 0) return 1.0
  if (daysUntil === 0) return 1.0
  if (daysUntil === 1) return 0.7
  if (daysUntil <= 7) return 0.4
  return 0.1
}

function energyMatch(
  taskEnergy: EnergyLevel | null | undefined,
  currentEnergy: EnergyLevel | null | undefined,
): number {
  if (!taskEnergy || !currentEnergy) return 0.5
  const distance = Math.abs(ENERGY_ORDINAL[taskEnergy] - ENERGY_ORDINAL[currentEnergy])
  if (distance === 0) return 1.0
  if (distance === 1) return 0.5
  return 0.0
}

function staleness(createdAt: Date): number {
  const days = (Date.now() - createdAt.getTime()) / (1000 * 60 * 60 * 24)
  return Math.min(days / 30, 1.0)
}

function scoreTodo(
  todo: TodoRow,
  currentEnergy: EnergyLevel | null | undefined,
  todayDateStr: string,
  timezone: string,
): number {
  const dueDateStr = todo.dueDate ? localDateString(todo.dueDate, timezone) : null
  return (
    dueDateUrgency(dueDateStr, todayDateStr) * 40 +
    (todo.impact ?? 3) * 8 +
    energyMatch(todo.energyLevel as EnergyLevel | null, currentEnergy) * 25 +
    staleness(todo.createdAt) * 10
  )
}

// --- Candidate selection ---

interface CandidateSelection {
  /** Top-N scored candidates fed to the AI/heuristic picker. */
  candidates: TodoRow[]
  /**
   * DUE_DATE_GATED_PROJECTS todos that are due today or already overdue.
   * Always a subset of `eligible` (computed before the top-N truncation, so it
   * can never be dropped by the pool-size cap). Claude weighs them like any
   * other candidate; the heuristic fallback and `generateTodaySet` add them
   * unconditionally.
   */
  mandatory: TodoRow[]
}

/** A `DUE_DATE_GATED_PROJECTS` todo whose due date was before today, in the user's timezone. */
function isPastDueChore(t: TodoRow, todayDateStr: string, timezone: string): boolean {
  return isDueDateGatedProject(t.project)
    && t.dueDate != null
    && daysBetween(todayDateStr, localDateString(t.dueDate, timezone)) < 0
}

/**
 * Pull eligible candidates from the user's todos. Mirrors the filter in
 * `suggestTodayTodos` on the frontend: skip done, today_pinned, inbox, and
 * deferred-not-yet-due. We INCLUDE backlog (which the frontend hook treats
 * as the same eligible set) — auto-plan is meant to fill an empty Today.
 *
 * Todos in a `DUE_DATE_GATED_PROJECTS` project (e.g. Chore) get an additional
 * hard gate: eligible only once their due date has arrived, in the user's
 * timezone. No due date, or a due date still in the future, excludes them from
 * candidacy entirely — they don't just score lower, they're never considered,
 * so they can't crowd out real priorities in the days leading up to their due
 * date. Once the date arrives they stay eligible while overdue, until they're
 * done. Every one that survives the gate is due or late, so they're also
 * returned as `mandatory` — see there.
 */
function selectCandidates(
  todos: TodoRow[],
  currentEnergy: EnergyLevel | null | undefined,
  todayDateStr: string,
  timezone: string,
  opts: { includePinned?: boolean; removals: Map<string, string[]> },
): CandidateSelection {
  const now = new Date()

  const eligible = todos.filter((t) => {
    if (t.status === 'done' || t.status === 'inbox') return false
    if (t.status === 'today_pinned' && !opts.includePinned) return false
    if (t.status === 'deferred' && t.deferUntil && t.deferUntil > now) return false
    // Taken off Today lately: let it rest rather than offer it straight back, longer
    // each time. A past-due chore only rests for the day, since it belongs on Today
    // until it's done.
    if (t.dismissedFromToday) {
      const daysUntilDue = t.dueDate ? daysBetween(todayDateStr, localDateString(t.dueDate, timezone)) : null
      const rest = isPastDueChore(t, todayDateStr, timezone)
        ? 1
        : restDays(opts.removals.get(t.id)?.length ?? 1, daysUntilDue)
      if (daysBetween(localDateString(t.dismissedFromToday, timezone), todayDateStr) < rest) return false
    }

    if (isDueDateGatedProject(t.project)) {
      if (!t.dueDate) return false
      // Due today (0) or overdue (negative) passes; still upcoming does not.
      if (daysBetween(todayDateStr, localDateString(t.dueDate, timezone)) > 0) return false
    }

    return true
  })

  // Still-pinned todos (yesterday's plan, when the morning run replaces Today)
  // always make the pool, outside the cap, so unfinished picks can carry over.
  const carried = eligible.filter((t) => t.status === 'today_pinned')
  const candidates = [
    ...carried,
    ...eligible
      .filter((t) => t.status !== 'today_pinned')
      .map((todo) => ({ todo, score: scoreTodo(todo, currentEnergy, todayDateStr, timezone) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, CANDIDATE_POOL_SIZE)
      .map((s) => s.todo),
  ]

  // Oldest due date first, so the most overdue chore leads.
  const mandatory = eligible
    .filter((t) => isDueDateGatedProject(t.project))
    .sort((a, b) => (a.dueDate?.getTime() ?? 0) - (b.dueDate?.getTime() ?? 0))

  return { candidates, mandatory }
}

// --- AI ranking ---

interface DayContext {
  todayDate: string
  timezone: string
  currentEnergy: EnergyLevel | null
  profile: string | null
  events: Awaited<ReturnType<typeof loadDayEvents>>
  /** Phase 2 facts block, from past Today sets and finished todos. */
  history: string[]
  yesterday: string[]
  carryStreaks: Map<string, number>
  /** Days each todo was taken off Today, oldest first. */
  removals: Map<string, string[]>
  /** Past-due chores, on Today whatever Claude picks. */
  pastDueChores: TodoRow[]
}

/**
 * Ask Claude for 1–5 picks, in order, each with a one-line reason, judged
 * against the person's Planning profile and today's calendar
 * (Docs/SmarterAutoplan.md). Returns null if the call fails or is declined,
 * so the caller falls back to the heuristic.
 */
async function rankWithAI(
  candidates: TodoRow[],
  ctx: DayContext,
  userId: string,
): Promise<AutoplanPick[] | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return null
  if (candidates.length === 0) return []

  // The morning run counts toward the same daily cap as the proxy; over it, fall
  // back to the heuristic rather than spend.
  const spend = await getSpendToday(userId)
  if (spend.exceeded) {
    console.warn(`[autoplan] user ${userId} is over the daily AI budget; using heuristic`)
    return null
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), ANTHROPIC_TIMEOUT_MS)

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        // Thinking counts toward max_tokens; the answer itself is a few hundred tokens.
        max_tokens: 8000,
        // One call a day where the judgment is the point: medium effort. The schema
        // guarantees parseable picks, so no fence-stripping.
        output_config: {
          effort: 'medium',
          format: { type: 'json_schema', schema: PICKS_SCHEMA },
        },
        system: buildSystemPrompt(ctx.profile),
        messages: [{
          role: 'user',
          content: buildUserMessage({ ...ctx, candidates }),
        }],
      }),
      signal: controller.signal,
    })

    if (!res.ok) {
      console.warn('[autoplan] Anthropic returned', res.status, (await res.text()).slice(0, 300))
      return null
    }

    const data = (await res.json()) as {
      content?: { type: string; text?: string }[]
      stop_reason?: string
      usage?: TokenUsage
    }
    if (data.usage) {
      void recordUsage(userId, localDate(ctx.timezone), ANTHROPIC_MODEL, data.usage)
    }
    if (data.stop_reason !== 'end_turn') {
      console.warn('[autoplan] Anthropic stopped with', data.stop_reason)
      return null
    }
    const text = data.content?.find((c) => c.type === 'text')?.text
    if (!text) return null

    return validatePicks(JSON.parse(text), new Set(candidates.map((c) => c.id)))
  } catch (err) {
    console.warn('[autoplan] Anthropic call failed:', err)
    return null
  } finally {
    clearTimeout(timeout)
  }
}

// --- Main entry point ---

export interface AutoplanResult {
  userId: string
  pickedTodoIds: string[]
  source: 'ai' | 'heuristic' | 'noop'
  candidateCount: number
  todayDate: string  // YYYY-MM-DD in user's tz
  /** Why each pick is on Today, keyed by todo id (shown on Today). */
  reasons?: Record<string, string>
  /** Dry runs only: what autoplan saw, for tuning the Planning profile. */
  dryRun?: {
    picks: { id: string; title: string; reason: string; goal: string }[]
    profileChars: number
    events: string[]
    history: string[]
    yesterday: string[]
  }
}

/**
 * Run the auto-plan for a single user. Replaces (does NOT merge) the user's
 * Today view. Safe to call repeatedly — uses `autoplan_last_run_date` to
 * skip work if already run today in the user's timezone.
 *
 * Returns a result describing what happened. Throws on DB errors.
 */
export async function runAutoplanForUser(
  userId: string,
  timezone: string,
  opts: { force?: boolean; dryRun?: boolean } = {},
): Promise<AutoplanResult> {
  // Compute "today" in the user's timezone — Postgres date column expects YYYY-MM-DD.
  const todayDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())

  // Idempotency: skip if we already ran today (unless forced).
  const [prefs] = await db
    .select()
    .from(schema.userPreferences)
    .where(eq(schema.userPreferences.userId, userId))

  if (!opts.force && !opts.dryRun && prefs?.autoplanLastRunDate === todayDate) {
    return {
      userId,
      pickedTodoIds: [],
      source: 'noop',
      candidateCount: 0,
      todayDate,
    }
  }

  // Load all todos for the user (we filter in JS to match frontend behavior).
  const todos = await db
    .select()
    .from(schema.todos)
    .where(eq(schema.todos.userId, userId))

  const currentEnergy = (prefs?.currentEnergy ?? null) as EnergyLevel | null
  const removalRows = await loadRemovals(userId, addDays(todayDate, -HISTORY_DAYS))
  const removals = removalsByTodo(removalRows)
  // Autoplan replaces Today, so what's pinned now (yesterday's plan) is fair game.
  const { candidates, mandatory } = selectCandidates(todos, currentEnergy, todayDate, timezone, { includePinned: true, removals })
  // Past-due chores go on Today regardless, so Claude sees them as already there.
  // It still decides whether a chore due today fits; the heuristic fallback adds those too.
  const pastDueChores = mandatory.filter((t) => isPastDueChore(t, todayDate, timezone))
  const dueTodayChores = mandatory.filter((t) => !isPastDueChore(t, todayDate, timezone))
  const mandatoryIds = new Set(mandatory.map((t) => t.id))
  const choices = candidates.filter((t) => !mandatoryIds.has(t.id))
  const aiChoices = [...dueTodayChores, ...choices]

  const [profile, events, pastSets] = await Promise.all([
    loadPlanningProfile(userId),
    loadDayEvents(userId, timezone, todayDate),
    loadRecentTodaySets(userId, todayDate),
  ])
  const history = summarizeHistory({ todos, sets: pastSets, removals: removalRows, timezone, todayDate })
  const yesterday = yesterdayPlan(todos, pastSets, removalRows, timezone, todayDate)
  const streaks = carryStreaks(new Map(todos.map((t) => [t.id, t])), pastSets, timezone, todayDate)

  let pickedIds: string[]
  let source: 'ai' | 'heuristic'
  const reasons: Record<string, string> = {}
  const goals: Record<string, string> = {}

  if (candidates.length === 0) {
    // Nothing eligible — clear today and bail.
    pickedIds = []
    source = 'heuristic'
  } else {
    const aiPicks = await rankWithAI(
      aiChoices,
      { todayDate, timezone, currentEnergy, profile, events, history, yesterday, carryStreaks: streaks, removals, pastDueChores },
      userId,
    )
    if (aiPicks && aiPicks.length >= 1) {
      pickedIds = aiPicks.map((p) => p.id)
      for (const p of aiPicks) {
        if (p.reason) reasons[p.id] = p.reason
        if (p.goal) goals[p.id] = p.goal
      }
      source = 'ai'
    } else {
      // Heuristic fallback: take top-N (clamped 3..5) from the scored pool.
      // Carried-over picks lead the pool, so they come first here too.
      const targetCount = Math.min(
        Math.max(TARGET_COUNT_MIN, Math.min(choices.length, TARGET_COUNT_MAX)),
        choices.length,
      )
      pickedIds = choices.slice(0, targetCount).map((c) => c.id)
      source = 'heuristic'
    }
  }

  // Past-due chores are always added, first and on top of the picks, so they stay
  // on Today until they're done. Without Claude, chores due today are added too,
  // since the heuristic can't weigh them against the day.
  const forced = source === 'heuristic' ? mandatory : pastDueChores
  if (forced.length > 0) {
    const alreadyPicked = new Set(pickedIds)
    const additions = forced.map((t) => t.id).filter((id) => !alreadyPicked.has(id))
    pickedIds = [...additions, ...pickedIds]
    for (const t of forced) reasons[t.id] ??= mandatoryReason(t, timezone, todayDate)
  }

  if (opts.dryRun) {
    const titles = new Map(todos.map((t) => [t.id, t.title]))
    return {
      userId,
      pickedTodoIds: pickedIds,
      source,
      candidateCount: candidates.length,
      todayDate,
      reasons,
      dryRun: {
        picks: pickedIds.map((id) => ({ id, title: titles.get(id) ?? '', reason: reasons[id] ?? '', goal: goals[id] ?? '' })),
        profileChars: profile?.length ?? 0,
        events: events.map((e) => formatEvent(e, timezone)),
        history,
        yesterday,
      },
    }
  }

  // --- Replace Today ---
  //
  // Wipe whatever is currently in today_pinned by demoting back to backlog,
  // then promote the picks. We intentionally don't preserve the user's manual
  // picks — that's the requested behavior ("Replace whatever is currently in
  // Today — don't merge"). Manual replanning happens via /plan UI.
  await db
    .update(schema.todos)
    .set({ status: 'backlog' })
    .where(and(eq(schema.todos.userId, userId), eq(schema.todos.status, 'today_pinned')))

  if (pickedIds.length > 0) {
    await db
      .update(schema.todos)
      .set({ status: 'today_pinned' })
      .where(and(eq(schema.todos.userId, userId), inArray(schema.todos.id, pickedIds)))

    // Mirror the choice into today_sets (Today view also reads from there).
    await db
      .insert(schema.todaySets)
      .values({ userId, date: todayDate, todoIds: pickedIds, reasons, goals })
      .onConflictDoUpdate({
        target: [schema.todaySets.userId, schema.todaySets.date],
        set: { todoIds: pickedIds, reasons, goals },
      })
  }

  // Mark this run as done so duplicate cron triggers no-op.
  await db
    .insert(schema.userPreferences)
    .values({ userId, autoplanLastRunDate: todayDate })
    .onConflictDoUpdate({
      target: schema.userPreferences.userId,
      set: { autoplanLastRunDate: todayDate },
    })

  // Tell the phone the morning plan landed. Never blocks or fails the plan itself.
  await sendPlanReady(userId, pickedIds)

  return {
    userId,
    pickedTodoIds: pickedIds,
    source,
    candidateCount: candidates.length,
    todayDate,
    reasons,
  }
}

/**
 * Generate today's suggestion set on demand, without AI and without touching
 * todo statuses. This is what the web client used to compute in the browser
 * (`suggestTodayTodos` in src/lib/scoring.ts) the first time Today opened
 * each day; every client now asks the server instead so there's one
 * implementation of the scoring and the Chore gate.
 *
 * Mirrors the client rule exactly: mandatory (due-or-overdue Chore) todos
 * first, then the best-scoring discretionary todos to fill
 * `TARGET_COUNT_MAX - pinnedCount - mandatory.length` slots. Already-pinned
 * todos are never in the set (Today shows them regardless).
 */
export async function generateTodaySet(
  userId: string,
  timezone: string,
  date?: string,
): Promise<{ userId: string; date: string; todoIds: string[] }> {
  const todayDate = date ?? localDate(timezone)

  const [prefs] = await db
    .select({ currentEnergy: schema.userPreferences.currentEnergy })
    .from(schema.userPreferences)
    .where(eq(schema.userPreferences.userId, userId))

  const todos = await db
    .select()
    .from(schema.todos)
    .where(eq(schema.todos.userId, userId))

  const currentEnergy = (prefs?.currentEnergy ?? null) as EnergyLevel | null
  const pinnedCount = todos.filter((t) => t.status === 'today_pinned').length
  const removals = removalsByTodo(await loadRemovals(userId, addDays(todayDate, -HISTORY_DAYS)))
  const { candidates, mandatory } = selectCandidates(todos, currentEnergy, todayDate, timezone, { removals })
  const discretionary = candidates.filter((t) => !isDueDateGatedProject(t.project))
  const slots = Math.max(0, TARGET_COUNT_MAX - pinnedCount - mandatory.length)
  const todoIds = [...mandatory, ...discretionary.slice(0, slots)].map((t) => t.id)

  const [row] = await db
    .insert(schema.todaySets)
    .values({ userId, date: todayDate, todoIds })
    .onConflictDoUpdate({
      target: [schema.todaySets.userId, schema.todaySets.date],
      set: { todoIds },
    })
    .returning()

  return { userId: row.userId, date: String(row.date), todoIds: row.todoIds }
}

/**
 * Run auto-plan for every opted-in user. Returns one result per user.
 * Per-user errors are caught and surfaced in the result so one bad user
 * doesn't abort the whole batch.
 */
export async function runAutoplanForAllOptedIn(
  opts: { force?: boolean; dryRun?: boolean } = {},
): Promise<(AutoplanResult | { userId: string; error: string })[]> {
  const optedIn = await db
    .select({
      userId: schema.userPreferences.userId,
      timezone: schema.userPreferences.autoplanTimezone,
    })
    .from(schema.userPreferences)
    .where(eq(schema.userPreferences.autoplanEnabled, true))

  const results: (AutoplanResult | { userId: string; error: string })[] = []
  for (const row of optedIn) {
    try {
      results.push(await runAutoplanForUser(row.userId, row.timezone, opts))
    } catch (err) {
      console.error(`[autoplan] user ${row.userId} failed:`, err)
      results.push({
        userId: row.userId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return results
}
