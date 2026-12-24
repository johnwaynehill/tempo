/**
 * What the person takes off Today, and how long autoplan leaves it alone
 * afterwards (Docs/SmarterAutoplan.md, phase 4).
 */

import { and, eq, gte } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { userTimezone } from './ai-usage.js'
import { localDate } from './ai-pricing.js'

export type RemovalRow = Pick<typeof schema.todayRemovals.$inferSelect, 'todoId' | 'date'>

/** Days of rest after the 1st, 2nd, and 3rd or later removal. */
const REST_DAYS = [3, 14, 30]
/** A todo due this soon only rests for the day it was taken off. */
const DUE_SOON_DAYS = 2

/**
 * Remember that a todo was taken off Today. One row per local day, so a replayed
 * offline write counts once. Never throws: the todo itself is already saved, and
 * failing the request would block the iOS sync queue behind it.
 */
export async function recordRemoval(userId: string, todoId: string, at: Date): Promise<void> {
  try {
    const date = localDate(await userTimezone(userId), at)
    await db.insert(schema.todayRemovals).values({ userId, todoId, date }).onConflictDoNothing()
  } catch (err) {
    console.error('[today-removals] failed to record a removal:', err)
  }
}

/** Removals on or after `since` (YYYY-MM-DD), oldest first. */
export async function loadRemovals(userId: string, since: string): Promise<RemovalRow[]> {
  return db
    .select({ todoId: schema.todayRemovals.todoId, date: schema.todayRemovals.date })
    .from(schema.todayRemovals)
    .where(and(eq(schema.todayRemovals.userId, userId), gte(schema.todayRemovals.date, since)))
    .orderBy(schema.todayRemovals.date)
}

/** Removals grouped by todo, each todo's dates oldest first. */
export function removalsByTodo(removals: RemovalRow[]): Map<string, string[]> {
  const byTodo = new Map<string, string[]>()
  for (const r of removals) byTodo.set(r.todoId, [...(byTodo.get(r.todoId) ?? []), r.date])
  return byTodo
}

/**
 * How many days a todo stays out of autoplan's pool after its latest removal.
 * `daysUntilDue` is negative when overdue, null with no due date.
 */
export function restDays(removalCount: number, daysUntilDue: number | null): number {
  const rest = REST_DAYS[Math.min(Math.max(removalCount, 1), REST_DAYS.length) - 1]
  if (daysUntilDue === null || daysUntilDue > DUE_SOON_DAYS) return rest
  // An overdue todo can come back sooner than usual, but not every morning.
  return daysUntilDue < 0 ? Math.min(rest, REST_DAYS[0]) : 1
}
