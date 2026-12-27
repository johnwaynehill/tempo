import { Router } from 'express'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { addDays, HISTORY_DAYS, loadRecentTodaySets, summarizeHistory } from '../lib/autoplan-history.js'
import { loadRemovals } from '../lib/today-removals.js'
import { createSuggestions, savedSuggestions } from '../lib/goal-suggestions.js'
import { getSpendToday } from '../lib/ai-usage.js'
import { requireScope } from '../middleware/scopes.js'
import { anthropicRateLimit } from '../middleware/rate-limit.js'
import { daysBetween, localDateString } from '../lib/autoplan-context.js'

const router = Router()

function validTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/**
 * GET /api/autoplan-insights?tz=America/Los_Angeles
 *
 * What autoplan has learned from the user's history: the same facts lines it
 * gives Claude each morning (Docs/SmarterAutoplan.md, phase 2), for the Weekly
 * Review. `tz` defaults to the autoplan timezone in preferences, then UTC.
 */
router.get('/', async (req, res) => {
  const userId = req.userId!
  let timezone = req.query.tz
  if (!validTimezone(timezone)) {
    const [prefs] = await db
      .select({ timezone: schema.userPreferences.autoplanTimezone })
      .from(schema.userPreferences)
      .where(eq(schema.userPreferences.userId, userId))
    timezone = validTimezone(prefs?.timezone) ? prefs.timezone : 'UTC'
  }
  const todayDate = localDateString(new Date(), timezone)
  const [todos, sets, removals] = await Promise.all([
    db.select().from(schema.todos).where(eq(schema.todos.userId, userId)),
    loadRecentTodaySets(userId, todayDate),
    loadRemovals(userId, addDays(todayDate, -HISTORY_DAYS)),
  ])
  const lines = summarizeHistory({ todos, sets, removals, timezone, todayDate }).map((l) => l.replace(/^- /, ''))
  res.json({ lines })
})

/**
 * POST /api/autoplan-insights/suggestions/:week (YYYY-MM-DD, the week's Monday)
 *
 * One small todo for each Planning profile priority with nothing open. Claude is
 * asked once per week; later calls return the saved answer. Needs the 'ai' scope and
 * counts against the daily AI cap. Creates no todos.
 */
router.post('/suggestions/:week', requireScope('ai'), anthropicRateLimit, async (req, res) => {
  const userId = req.userId!
  const week = String(req.params.week)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(Date.parse(week))) {
    res.status(400).json({ error: 'week must be YYYY-MM-DD' }); return
  }
  const saved = await savedSuggestions(userId, week)
  if (saved) { res.json({ suggestions: saved }); return }

  const spend = await getSpendToday(userId)
  // Only the current week, a day either side for clients in another timezone.
  const age = daysBetween(week, spend.date)
  if (age < -1 || age > 7) { res.json({ suggestions: [] }); return }
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) { res.status(503).json({ error: 'AI is not configured' }); return }
  if (spend.exceeded) {
    res.status(429).json({ error: 'ai_budget_exceeded', resetsAt: spend.resetsAt.toISOString() }); return
  }
  try {
    res.json({ suggestions: await createSuggestions(userId, week, spend.date, apiKey) })
  } catch (err) {
    console.warn('[goal-suggestions] failed:', err)
    res.status(502).json({ error: 'AI request failed' })
  }
})

export default router
