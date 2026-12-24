/**
 * Phase 2 of the smarter autoplan (Docs/SmarterAutoplan.md): what the person's
 * own history says about how much they get done, when, and how long things
 * really take. Everything is worked out from data Tempo already keeps: past
 * Today sets (`today_sets`, one row per day) and the todos themselves
 * (`completed_at`, `estimated_minutes`, `actual_minutes`). No new tables.
 *
 * The loader is the only database read; the rest is pure, so it can be tested
 * without a database.
 */

import { and, eq, gte, lt } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { localDateString } from './autoplan-context.js'
import type { RemovalRow } from './today-removals.js'

type TodoRow = typeof schema.todos.$inferSelect
export type TodaySetRow = Pick<typeof schema.todaySets.$inferSelect, 'date' | 'todoIds'>

/** How far back follow-through and estimates look. */
export const HISTORY_DAYS = 90
/** How far back the per-weekday pace looks: recent, so a new routine shows up fast. */
export const PACE_DAYS = 28
/** A group (a project, a size…) needs this many picks before it's worth a line. */
const MIN_GROUP = 5
/** Timed todos needed before estimate calibration is worth a line. */
const MIN_TIMED = 5
/** How far back goal balance looks: one week, so it evens out week to week. */
export const BALANCE_DAYS = 7
/** Todos named in the taken-off line, most-removed first. */
const MAX_REMOVED = 5
/** Projects listed in follow-through, most-picked first. */
const MAX_PROJECTS = 6

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** Short weekday names, Monday first, for lines that list the week. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0].map((d) => WEEKDAYS[d].slice(0, 3))

// --- Loader ---

/** Today sets from the `HISTORY_DAYS` days before `todayDate`, oldest first. */
export async function loadRecentTodaySets(userId: string, todayDate: string): Promise<TodaySetRow[]> {
  return db
    .select({ date: schema.todaySets.date, todoIds: schema.todaySets.todoIds })
    .from(schema.todaySets)
    .where(and(
      eq(schema.todaySets.userId, userId),
      gte(schema.todaySets.date, addDays(todayDate, -HISTORY_DAYS)),
      lt(schema.todaySets.date, todayDate),
    ))
    .orderBy(schema.todaySets.date)
}

// --- Pure helpers ---

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

function localHour(date: Date, timezone: string): number {
  const h = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hour12: false }).format(date)
  return Number(h) % 24
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

const pct = (done: number, total: number) => `${Math.round((done / total) * 100)}%`
const oneDecimal = (n: number) => (Math.round(n * 10) / 10).toString()

interface PastPick { todo: TodoRow; date: string; done: boolean; removed: boolean }

/**
 * Every past pick with whether it was finished the same local day. Picks of
 * deleted todos, or of todos already finished before that day, are skipped.
 * Taking a todo off Today drops it from the day's set, so those are added back
 * from the removals; otherwise turning a pick down would look like it never was one.
 */
function pastPicks(
  todos: Map<string, TodoRow>,
  sets: TodaySetRow[],
  removals: RemovalRow[],
  timezone: string,
): PastPick[] {
  const removedOn = new Map<string, Set<string>>()
  for (const r of removals) removedOn.set(r.date, (removedOn.get(r.date) ?? new Set()).add(r.todoId))
  const picks: PastPick[] = []
  for (const set of sets) {
    const removed = removedOn.get(set.date) ?? new Set<string>()
    for (const id of new Set([...set.todoIds, ...removed])) {
      const todo = todos.get(id)
      if (!todo) continue
      const doneDate = todo.completedAt ? localDateString(todo.completedAt, timezone) : null
      if (doneDate && doneDate < set.date) continue
      const done = doneDate === set.date
      // Still in the set means it was put back after being taken off.
      picks.push({ todo, date: set.date, done, removed: !done && removed.has(id) && !set.todoIds.includes(id) })
    }
  }
  return picks
}

function groupLine(
  label: string,
  picks: PastPick[],
  key: (p: PastPick) => string | null,
  opts: { limit?: number; order?: string[] } = {},
): string | null {
  const groups = new Map<string, { done: number; total: number }>()
  for (const p of picks) {
    const k = key(p)
    if (!k) continue
    const g = groups.get(k) ?? { done: 0, total: 0 }
    g.total++
    if (p.done) g.done++
    groups.set(k, g)
  }
  const parts = [...groups.entries()]
    .filter(([, g]) => g.total >= MIN_GROUP)
    .sort((a, b) => opts.order
      ? opts.order.indexOf(a[0]) - opts.order.indexOf(b[0])
      : b[1].total - a[1].total)
    .slice(0, opts.limit ?? Infinity)
    .map(([k, g]) => `${k} ${pct(g.done, g.total)} of ${g.total}`)
  return parts.length > 0 ? `- ${label}: ${parts.join(', ')}.` : null
}

/**
 * For each todo, how many days running (ending yesterday) it was on Today
 * without being finished that day. A day with no Today set breaks the run.
 */
export function carryStreaks(
  todos: Map<string, TodoRow>,
  sets: TodaySetRow[],
  timezone: string,
  todayDate: string,
): Map<string, number> {
  const byDate = new Map(sets.map((s) => [s.date, new Set(s.todoIds)]))
  const streaks = new Map<string, number>()
  const yesterday = byDate.get(addDays(todayDate, -1))
  if (!yesterday) return streaks
  for (const id of yesterday) {
    const todo = todos.get(id)
    if (!todo) continue
    const doneDate = todo.completedAt ? localDateString(todo.completedAt, timezone) : null
    let n = 0
    for (let day = addDays(todayDate, -1); ; day = addDays(day, -1)) {
      if (!byDate.get(day)?.has(id) || doneDate === day) break
      n++
    }
    if (n > 0) streaks.set(id, n)
  }
  return streaks
}

/**
 * Yesterday's Today list, each pick marked done or not, so Claude can carry the
 * plan on rather than start from scratch. Empty when there was no list yesterday.
 */
export function yesterdayPlan(
  todos: TodoRow[],
  sets: TodaySetRow[],
  removals: RemovalRow[],
  timezone: string,
  todayDate: string,
): string[] {
  const yesterday = addDays(todayDate, -1)
  const set = sets.find((s) => s.date === yesterday)
  if (!set) return []
  const byId = new Map(todos.map((t) => [t.id, t]))
  return pastPicks(byId, [set], removals, timezone)
    .map((p) => `- "${p.todo.title}": ${p.done ? 'done' : p.removed ? 'taken off Today' : 'not done'}`)
}

/**
 * How the last week's Today picks spread across the person's goals (each
 * todo's `supports`), including goals with open todos that got no picks.
 * Null with fewer than two goals, since there's nothing to balance.
 */
export function goalBalance(
  todos: TodoRow[],
  sets: TodaySetRow[],
  removals: RemovalRow[],
  timezone: string,
  todayDate: string,
): string | null {
  const goalOf = (t: TodoRow) => t.supports?.trim() || null
  const goals = new Map<string, { name: string; picked: number; done: number }>()
  const touch = (name: string) => {
    const key = name.toLowerCase()
    const g = goals.get(key) ?? { name, picked: 0, done: 0 }
    goals.set(key, g)
    return g
  }
  for (const t of todos) {
    const goal = goalOf(t)
    if (goal && t.status !== 'done') touch(goal)
  }
  const since = addDays(todayDate, -BALANCE_DAYS)
  const byId = new Map(todos.map((t) => [t.id, t]))
  for (const p of pastPicks(byId, sets.filter((s) => s.date >= since), removals, timezone)) {
    const goal = goalOf(p.todo)
    if (!goal) continue
    const g = touch(goal)
    g.picked++
    if (p.done) g.done++
  }
  if (goals.size < 2) return null
  const parts = [...goals.values()]
    .sort((a, b) => b.picked - a.picked || a.name.localeCompare(b.name))
    .map((g) => g.picked === 0 ? `"${g.name}" none` : `"${g.name}" ${g.picked} (${g.done} done)`)
  return `- Today picks by goal, last ${BALANCE_DAYS} days: ${parts.join(', ')}.`
}

/**
 * The facts block for the prompt: a few short lines, each left out when
 * there's too little data behind it. Empty when there's no history yet.
 */
export function summarizeHistory(input: {
  todos: TodoRow[]
  sets: TodaySetRow[]
  removals: RemovalRow[]
  timezone: string
  todayDate: string
}): string[] {
  const { todos, sets, removals, timezone, todayDate } = input
  const byId = new Map(todos.map((t) => [t.id, t]))
  const lines: string[] = []

  // How much of Today gets done, and what kind of pick gets done.
  const picks = pastPicks(byId, sets, removals, timezone)
  if (picks.length >= MIN_GROUP) {
    const done = picks.filter((p) => p.done).length
    lines.push(`- Over ${sets.length} days with a Today list, ${done} of ${picks.length} picks were finished the same day (${pct(done, picks.length)}), about ${oneDecimal(done / sets.length)} a day.`)
    const groupLines = [
      groupLine('Finished the same day, by weekday', picks, (p) => WEEKDAYS[weekdayOf(p.date)].slice(0, 3), { order: WEEK_ORDER }),
      groupLine('By size', picks, (p) => p.todo.size),
      groupLine('By energy', picks, (p) => p.todo.energyLevel),
      groupLine('By project', picks, (p) => p.todo.project, { limit: MAX_PROJECTS }),
    ]
    for (const l of groupLines) if (l) lines.push(l)
  }

  // What they turned down lately, by name: the clearest signal of a poor pick.
  const removedCounts = new Map<string, number>()
  for (const p of picks) {
    if (p.removed && p.date >= addDays(todayDate, -PACE_DAYS)) {
      removedCounts.set(p.todo.title, (removedCounts.get(p.todo.title) ?? 0) + 1)
    }
  }
  if (removedCounts.size > 0) {
    const named = [...removedCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_REMOVED)
      .map(([title, n]) => (n === 1 ? `"${title}"` : `"${title}" (${n} times)`))
    const total = [...removedCounts.values()].reduce((sum, n) => sum + n, 0)
    lines.push(`- Taken off Today without being done, last ${PACE_DAYS} days: ${total}, including ${named.join(', ')}.`)
  }

  // Everything finished recently, Today or not: the real pace, and when.
  const paceStart = addDays(todayDate, -PACE_DAYS)
  const recent = todos.filter((t) => {
    if (!t.completedAt) return false
    const d = localDateString(t.completedAt, timezone)
    return d >= paceStart && d < todayDate
  })
  if (recent.length >= MIN_GROUP) {
    const perWeekday = new Array(7).fill(0)
    const byTime = { morning: 0, afternoon: 0, evening: 0, 'late night': 0 }
    for (const t of recent) {
      perWeekday[weekdayOf(localDateString(t.completedAt!, timezone))]++
      const h = localHour(t.completedAt!, timezone)
      if (h >= 5 && h < 12) byTime.morning++
      else if (h >= 12 && h < 17) byTime.afternoon++
      else if (h >= 17 && h < 22) byTime.evening++
      else byTime['late night']++
    }
    const weeks = PACE_DAYS / 7
    const days = [1, 2, 3, 4, 5, 6, 0].map((d) => `${WEEK_ORDER[(d + 6) % 7]} ${oneDecimal(perWeekday[d] / weeks)}`)
    lines.push(`- Last ${PACE_DAYS} days, todos finished per day on average: ${days.join(', ')}.`)
    const times = Object.entries(byTime)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k} ${pct(n, recent.length)}`)
    lines.push(`- When things get finished: ${times.join(', ')}.`)
  }

  // How long things really take against the estimate.
  const historyStart = addDays(todayDate, -HISTORY_DAYS)
  const timed = todos.filter((t) =>
    t.completedAt && t.estimatedMinutes && t.actualMinutes
    && localDateString(t.completedAt, timezone) >= historyStart)
  if (timed.length >= MIN_TIMED) {
    const ratio = median(timed.map((t) => t.actualMinutes! / t.estimatedMinutes!))
    lines.push(`- Timed todos took ${oneDecimal(ratio)}× their estimate (median of ${timed.length}).`)
  }

  const balance = goalBalance(todos, sets, removals, timezone, todayDate)
  if (balance) lines.push(balance)

  return lines
}
