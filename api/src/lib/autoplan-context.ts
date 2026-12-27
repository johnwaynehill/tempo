/**
 * What the morning autoplan tells Claude about the person and the day
 * (Docs/SmarterAutoplan.md, phase 1): the "Planning profile" note, today's
 * calendar, and a richer line per candidate todo. Pure formatting lives here;
 * the two loaders are the only database reads.
 */

import { and, eq, gt, lt, sql } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { estimateMinutes } from './push.js'

type TodoRow = typeof schema.todos.$inferSelect
type EventRow = typeof schema.calendarEvents.$inferSelect

/** The note autoplan reads, matched case-insensitively on its trimmed title. */
export const PLANNING_PROFILE_TITLE = 'planning profile'
/** Longer profiles are cut here, so one note can't blow up the prompt. */
export const PLANNING_PROFILE_MAX_CHARS = 6000
const DESCRIPTION_MAX_CHARS = 200

// --- Loaders ---

/** The user's Planning profile note, newest first if there are several; null if none. */
export async function loadPlanningProfile(userId: string): Promise<string | null> {
  const [note] = await db
    .select({ content: schema.notes.content })
    .from(schema.notes)
    .where(and(
      eq(schema.notes.userId, userId),
      sql`lower(trim(${schema.notes.title})) = ${PLANNING_PROFILE_TITLE}`,
    ))
    .orderBy(sql`${schema.notes.updatedAt} desc`)
    .limit(1)
  const content = note?.content.trim()
  if (!content) return null
  return content.length > PLANNING_PROFILE_MAX_CHARS
    ? `${content.slice(0, PLANNING_PROFILE_MAX_CHARS)}\n[profile cut off here]`
    : content
}

/**
 * Events touching `todayDate` in the user's timezone. Pulls a generous window
 * around now and filters precisely in JS, so the timezone math stays in one place.
 */
export async function loadDayEvents(userId: string, timezone: string, todayDate: string): Promise<EventRow[]> {
  const now = Date.now()
  const rows = await db
    .select()
    .from(schema.calendarEvents)
    .where(and(
      eq(schema.calendarEvents.userId, userId),
      lt(schema.calendarEvents.startTime, new Date(now + 48 * 3600_000)),
      gt(schema.calendarEvents.endTime, new Date(now - 48 * 3600_000)),
    ))
  return rows
    .filter((e) => eventTouchesDay(e, timezone, todayDate))
    .sort((a, b) => a.startTime.getTime() - b.startTime.getTime())
}

// --- Pure helpers ---

export function localDateString(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date)
}

function localTime(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)
}

/** Whole days from a to b (YYYY-MM-DD strings). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number)
  const [by, bm, bd] = b.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000)
}

/**
 * All-day events are stored at 12:00 UTC on their date with an exclusive end
 * date (as Google sends them), so compare their UTC dates. Timed events count
 * if any part of them falls on the local day.
 */
export function eventTouchesDay(
  e: Pick<EventRow, 'allDay' | 'startTime' | 'endTime'>,
  timezone: string,
  todayDate: string,
): boolean {
  if (e.allDay) {
    const startDay = e.startTime.toISOString().slice(0, 10)
    const endDay = e.endTime.toISOString().slice(0, 10)
    return startDay <= todayDate && (todayDate < endDay || startDay === endDay)
  }
  const startDay = localDateString(e.startTime, timezone)
  const endDay = localDateString(new Date(e.endTime.getTime() - 1), timezone)
  return startDay <= todayDate && todayDate <= endDay
}

export function formatEvent(e: Pick<EventRow, 'allDay' | 'startTime' | 'endTime' | 'title'>, timezone: string): string {
  if (e.allDay) return `- all day: ${e.title}`
  return `- ${localTime(e.startTime, timezone)}–${localTime(e.endTime, timezone)} ${e.title}`
}

function dueText(dueDate: Date, timezone: string, todayDate: string): string {
  const days = daysBetween(todayDate, localDateString(dueDate, timezone))
  if (days === 0) return 'due today'
  if (days === 1) return 'due tomorrow'
  if (days > 1) return `due in ${days} days`
  return `overdue by ${-days} day${days === -1 ? '' : 's'}`
}

/** One line per todo: everything Claude needs to judge it, nothing it doesn't. */
export function serializeTodo(t: TodoRow, timezone: string, todayDate: string, carryStreak = 0, removedOn: string[] = []): string {
  const parts = [`id:${t.id}`, `"${t.title}"`]
  if (t.project) parts.push(`project:${t.project}`)
  if (t.size) parts.push(`size:${t.size}`)
  if (t.energyLevel) parts.push(`energy:${t.energyLevel}`)
  if (t.impact != null) parts.push(`impact:${t.impact}/5`)
  if (t.estimatedMinutes) parts.push(`est:${t.estimatedMinutes}min`)
  if (t.dueDate) parts.push(dueText(t.dueDate, timezone, todayDate))
  if (t.supports) parts.push(`supports:"${t.supports}"`)
  if (carryStreak >= 2) parts.push(`on Today ${carryStreak} days running, not done`)
  else if (carryStreak === 1 || t.status === 'today_pinned') parts.push('on Today yesterday, not done')
  if (removedOn.length > 0) {
    const ago = daysBetween(removedOn[removedOn.length - 1], todayDate)
    parts.push(`taken off Today ${removedOn.length === 1 ? 'once' : `${removedOn.length} times`}, last ${ago}d ago`)
  }
  const ageDays = daysBetween(localDateString(t.createdAt, timezone), todayDate)
  parts.push(ageDays <= 0 ? 'added today' : `added ${ageDays}d ago`)
  const description = t.description?.replace(/\s+/g, ' ').trim()
  if (description) {
    parts.push(`notes:"${description.length > DESCRIPTION_MAX_CHARS
      ? `${description.slice(0, DESCRIPTION_MAX_CHARS)}…`
      : description}"`)
  }
  return parts.join(' | ')
}

/** Reason shown on Today for a chore autoplan adds without asking Claude. */
export function mandatoryReason(t: TodoRow, timezone: string, todayDate: string): string {
  if (!t.dueDate) return 'Chore due today'
  const days = daysBetween(todayDate, localDateString(t.dueDate, timezone))
  if (days >= 0) return 'Chore due today'
  return `Chore, ${-days} day${days === -1 ? '' : 's'} overdue`
}

// --- Prompt ---

export const MAX_PICKS = 5
/** On Today this many days running without being done counts as stuck. */
export const STUCK_STREAK = 3

/** Workdays with this many minutes of chores or fewer still get a non-chore pick. */
const CHORE_LIGHT_MINUTES = 30

const RULES = `You plan one person's Today in Tempo, a task app built for ADHD. Each morning you choose which of their todos go on Today.

How to choose:
- Fit the day. Use the planning profile and today's calendar to judge how much time and energy they really have. A packed workday may only have room for one small thing; an open weekend day, up to ${MAX_PICKS}. Fewer, well-chosen picks beat a full list they won't touch.
- Add up estimates against the time they really have. Past-due chores already on Today use up some of it, so pick fewer todos when there are several.
- Chore-project todos due today are options, and you decide. Take one when the day has room; leave it when it doesn't.
- Follow the profile: its schedule, goals, focus times, ADHD notes and anything it says never to put on Today. Where it says nothing, weigh due dates, impact, and starting with a quick win.
- Make the set doable together: not all large, not all tiny, in the order they'd best be done.
- Start from yesterday's plan, so today reads as a continuation. Keep yesterday's unfinished picks unless today can't hold them or they're stuck, then add to them. Don't swap in a fresh set for its own sake.
- Keep a spot for something that isn't a chore, so the day isn't all upkeep: always on weekends and days off, and on workdays when chores take ${CHORE_LIGHT_MINUTES} minutes or less. Choose something small that serves one of their priorities. Skip this if no other candidate fits the day.
- Over the week, spread picks across the priorities in their profile. The history lists this week's picks by priority; one that isn't listed had none and has a case today if a candidate serves it. One that had most of the week can rest.
- Use their history. It shows what they really finish, on which days, and how long things really take. Where it disagrees with impact scores or estimates, trust the history: scale estimates by their calibration when adding up time, and lean towards the kinds of todos they actually finish on this weekday.
- A todo on Today ${STUCK_STREAK} or more days running without being done is stuck. Either leave it out for now, or pick it and name a smaller first step in its reason.
- A todo they took off Today is one they turned down. Bring it back only when something has changed, such as a due date getting close or an open day that suits it, and prefer something else if they've taken it off more than once.
- Pick between 1 and ${MAX_PICKS} todos, only from the candidate list, by id.

For each pick, write a reason: one sentence under 15 words, to them ("you"), saying why it belongs on today. Plain and warm. State facts, never pressure or guilt. No exclamation marks.

For each pick, also name the goal: the priority from their profile it serves, in 1 to 4 words. Reuse the names already in the history where they fit, so the same priority always gets the same name. Leave it empty if none fits or there is no profile.`

const NO_PROFILE = `They haven't written a planning profile yet. Assume a regular weekday leaves an hour or two in the evening and a weekend day leaves more.`

export function buildSystemPrompt(profile: string | null): string {
  return profile
    ? `${RULES}\n\nTheir planning profile, in their own words:\n<planning_profile>\n${profile}\n</planning_profile>`
    : `${RULES}\n\n${NO_PROFILE}`
}

export function buildUserMessage(input: {
  todayDate: string
  timezone: string
  currentEnergy: string | null
  events: Pick<EventRow, 'allDay' | 'startTime' | 'endTime' | 'title'>[]
  candidates: TodoRow[]
  history: string[]
  yesterday: string[]
  carryStreaks: Map<string, number>
  removals: Map<string, string[]>
  pastDueChores: TodoRow[]
}): string {
  const { todayDate, timezone } = input
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' })
    .format(new Date(`${todayDate}T12:00:00Z`))
  const line = (t: TodoRow) =>
    `- ${serializeTodo(t, timezone, todayDate, input.carryStreaks.get(t.id), input.removals.get(t.id))}`
  const lines = [
    `Today is ${weekday}, ${todayDate} (${timezone}).`,
    `Energy they last set: ${input.currentEnergy ?? 'not set'}.`,
    '',
    'Their calendar today (personal calendars only; the work calendar is not connected):',
    ...(input.events.length > 0 ? input.events.map((e) => formatEvent(e, timezone)) : ['- nothing scheduled']),
    '',
    "Yesterday's Today list:",
    ...(input.yesterday.length > 0 ? input.yesterday : ['- no list yesterday']),
    '',
    "What their history shows (from Tempo's own records):",
    ...(input.history.length > 0 ? input.history : ['- not enough history yet']),
    '',
    input.pastDueChores.length > 0
      ? `Already on Today (past-due chores, always included, about ${input.pastDueChores.reduce((sum, t) => sum + estimateMinutes(t), 0)} minutes):`
      : 'Already on Today (past-due chores, always included):',
    ...(input.pastDueChores.length > 0
      ? input.pastDueChores.map(line)
      : ['- none']),
    '',
    'Candidates:',
    ...input.candidates.map(line),
  ]
  return lines.join('\n')
}

/** Structured output for the picks: ordered, one reason each. */
export const PICKS_SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          todo_id: { type: 'string' },
          reason: { type: 'string' },
          goal: { type: 'string' },
        },
        required: ['todo_id', 'reason', 'goal'],
        additionalProperties: false,
      },
    },
  },
  required: ['picks'],
  additionalProperties: false,
} as const

export interface AutoplanPick {
  id: string
  reason: string
  /** The profile priority it serves; empty when none fits. */
  goal: string
}

/** Keep picks that name a real candidate, once each, at most MAX_PICKS; tidy the reasons. */
export function validatePicks(raw: unknown, candidateIds: Set<string>): AutoplanPick[] | null {
  const picks = (raw as { picks?: unknown } | null)?.picks
  if (!Array.isArray(picks)) return null
  const seen = new Set<string>()
  const out: AutoplanPick[] = []
  for (const p of picks) {
    const id = (p as { todo_id?: unknown })?.todo_id
    const reason = (p as { reason?: unknown })?.reason
    const goal = (p as { goal?: unknown })?.goal
    if (typeof id !== 'string' || !candidateIds.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      reason: typeof reason === 'string' ? reason.trim().slice(0, 160) : '',
      goal: typeof goal === 'string' ? goal.trim().slice(0, 60) : '',
    })
    if (out.length === MAX_PICKS) break
  }
  return out
}
