/**
 * The Weekly Review's nudge for priorities with nothing to pick from
 * (Docs/SmarterAutoplan.md, phase 5). Autoplan can only choose todos that exist, so
 * once a week Claude names Planning profile priorities with no open todos and
 * suggests one small first todo for each. Nothing is added until the person taps it.
 */

import { and, eq, ne } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import type { GoalSuggestion } from '../db/schema.js'
import { recordUsage } from './ai-usage.js'
import type { TokenUsage } from './ai-pricing.js'
import { loadPlanningProfile } from './autoplan-context.js'

const MODEL = 'claude-sonnet-5-5'
const TIMEOUT_MS = 60_000
const MAX_SUGGESTIONS = 5

const SYSTEM = `You help one person keep their priorities alive in Tempo, a task app built for ADHD. You get their planning profile and their open todos. Find the priorities in the profile that no open todo serves, and suggest one todo for each.

- Only priorities they named in the profile. Skip any that an open todo already serves, even loosely.
- Skip priorities the profile says are handled elsewhere, such as a job tracked in other tools or a routine that isn't a todo. If a priority covers several things, look only at the part that needs a todo.
- Each suggestion is one small, concrete first step that takes 10 to 30 minutes and starts with a verb. Never a project, a habit or a vague intention.
- Don't invent facts, names, dates or commitments that aren't in the profile or todos.
- goal: the priority, in 1 to 4 of their own words. title: under 10 words. project: one of the listed projects if it clearly fits, otherwise empty.
- At most ${MAX_SUGGESTIONS}. An empty list is a good answer when every priority is covered.`

const SCHEMA = {
  type: 'object',
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          goal: { type: 'string' },
          title: { type: 'string' },
          project: { type: 'string' },
          estimated_minutes: { type: 'integer' },
        },
        required: ['goal', 'title', 'project', 'estimated_minutes'],
        additionalProperties: false,
      },
    },
  },
  required: ['suggestions'],
  additionalProperties: false,
} as const

/** Keep well-formed suggestions only, with a real project name or none. */
export function parseSuggestions(raw: unknown, projects: string[]): GoalSuggestion[] {
  const list = (raw as { suggestions?: unknown } | null)?.suggestions
  if (!Array.isArray(list)) return []
  const byName = new Map(projects.map((p) => [p.trim().toLowerCase(), p]))
  const out: GoalSuggestion[] = []
  for (const item of list as Record<string, unknown>[]) {
    const goal = typeof item?.goal === 'string' ? item.goal.trim().slice(0, 60) : ''
    const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 200) : ''
    if (!goal || !title) continue
    const minutes = Number(item.estimated_minutes)
    out.push({
      goal,
      title,
      project: byName.get(String(item.project ?? '').trim().toLowerCase()) ?? null,
      estimatedMinutes: Number.isFinite(minutes) ? Math.min(Math.max(Math.round(minutes), 5), 60) : 25,
    })
    if (out.length === MAX_SUGGESTIONS) break
  }
  return out
}

/** This week's saved suggestions, or null if none have been made yet. */
export async function savedSuggestions(userId: string, week: string): Promise<GoalSuggestion[] | null> {
  const [row] = await db
    .select({ suggestions: schema.goalSuggestions.suggestions })
    .from(schema.goalSuggestions)
    .where(and(eq(schema.goalSuggestions.userId, userId), eq(schema.goalSuggestions.week, week)))
  return row?.suggestions ?? null
}

/**
 * Ask Claude for the week's suggestions and save them. Empty, and not saved, without
 * a Planning profile, so writing one mid-week still works. Throws if the call fails.
 */
export async function createSuggestions(
  userId: string,
  week: string,
  today: string,
  apiKey: string,
): Promise<GoalSuggestion[]> {
  const [profile, open, projectRows] = await Promise.all([
    loadPlanningProfile(userId),
    db
      .select({ title: schema.todos.title, project: schema.todos.project })
      .from(schema.todos)
      .where(and(eq(schema.todos.userId, userId), ne(schema.todos.status, 'done'))),
    db.select({ name: schema.projects.name }).from(schema.projects).where(eq(schema.projects.userId, userId)),
  ])
  if (!profile) return []
  const projects = projectRows.map((p) => p.name)

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: [
          `<planning_profile>\n${profile}\n</planning_profile>`,
          `Projects: ${projects.join(', ') || 'none'}`,
          `Open todos:\n${open.map((t) => `- ${t.title}${t.project ? ` (${t.project})` : ''}`).join('\n') || '- none'}`,
        ].join('\n\n'),
      }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Anthropic returned ${res.status}`)
  const data = (await res.json()) as {
    content?: { type: string; text?: string }[]
    stop_reason?: string
    usage?: TokenUsage
  }
  if (data.usage) void recordUsage(userId, today, MODEL, data.usage)
  const text = data.content?.find((c) => c.type === 'text')?.text
  if (data.stop_reason !== 'end_turn' || !text) throw new Error(`Anthropic stopped with ${data.stop_reason}`)

  const suggestions = parseSuggestions(JSON.parse(text), projects)
  await db.insert(schema.goalSuggestions).values({ userId, week, suggestions }).onConflictDoNothing()
  // If two tabs asked at once, both show the set that was saved first.
  return (await savedSuggestions(userId, week)) ?? suggestions
}
