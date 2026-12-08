import { Router } from 'express'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { loadRecentTodaySets, summarizeHistory } from '../lib/autoplan-history.js'
import { localDateString } from '../lib/autoplan-context.js'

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
  const [todos, sets] = await Promise.all([
    db.select().from(schema.todos).where(eq(schema.todos.userId, userId)),
    loadRecentTodaySets(userId, todayDate),
  ])
  const lines = summarizeHistory({ todos, sets, timezone, todayDate }).map((l) => l.replace(/^- /, ''))
  res.json({ lines })
})

export default router
