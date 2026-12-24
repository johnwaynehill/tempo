import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  date,
  jsonb,
  primaryKey,
  numeric,
  unique,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core'

// --- Enums ---

export const energyLevelEnum = pgEnum('energy_level', ['low', 'medium_low', 'medium', 'high'])
export const todoStatusEnum = pgEnum('todo_status', ['inbox', 'today_pinned', 'backlog', 'deferred', 'done'])
export const todoSizeEnum = pgEnum('todo_size', ['small', 'medium', 'large'])
export const recurrenceFrequencyEnum = pgEnum('recurrence_frequency', ['daily', 'weekly', 'monthly'])
export const eventColorEnum = pgEnum('event_color', ['primary', 'tertiary', 'error', 'neutral'])
export const themePreferenceEnum = pgEnum('theme_preference', ['light', 'dark', 'system'])

// --- Todos ---

export const todos = pgTable('todos', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  firestoreId: text('firestore_id'),
  title: text('title').notNull(),
  description: text('description'),
  status: todoStatusEnum('status').notNull().default('inbox'),
  progress: integer('progress'),
  project: text('project'),
  size: todoSizeEnum('size'),
  impact: integer('impact'),
  energyLevel: energyLevelEnum('energy_level'),
  dueDate: timestamp('due_date', { withTimezone: true }),
  supports: text('supports'),
  noteId: uuid('note_id'),
  deferUntil: timestamp('defer_until', { withTimezone: true }),
  reminderAt: timestamp('reminder_at', { withTimezone: true }),
  // Server-owned: when the reminder went out as a push, so it's sent once.
  reminderPushedAt: timestamp('reminder_pushed_at', { withTimezone: true }),
  dismissedFromToday: timestamp('dismissed_from_today', { withTimezone: true }),
  estimatedMinutes: integer('estimated_minutes'),
  // Timer bookkeeping: first start, and total timed minutes across runs.
  startedAt: timestamp('started_at', { withTimezone: true }),
  actualMinutes: integer('actual_minutes'),
  recurrence: jsonb('recurrence'),
  recurrenceParentId: uuid('recurrence_parent_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
})

// --- Notes ---

export const notes = pgTable('notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  firestoreId: text('firestore_id'),
  title: text('title').notNull(),
  content: text('content').notNull().default(''),
  project: text('project'),
  linkedTodoId: uuid('linked_todo_id'),
  inlineTodoMap: jsonb('inline_todo_map'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// --- Projects ---

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.userId, table.name),
])

// --- Note ↔ Project join table ---

export const noteProjects = pgTable('note_projects', {
  noteId: uuid('note_id').notNull().references(() => notes.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
}, (table) => [
  primaryKey({ columns: [table.noteId, table.projectId] }),
])

// --- Habits ---

export const habits = pgTable('habits', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  firestoreId: text('firestore_id'),
  name: text('name').notNull(),
  description: text('description'),
  frequency: text('frequency').notNull().default('daily'),
  archived: boolean('archived').notNull().default(false),
  completions: jsonb('completions').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// --- Calendar Events ---

export const calendarEvents = pgTable('calendar_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  firestoreId: text('firestore_id'),
  title: text('title').notNull(),
  startTime: timestamp('start_time', { withTimezone: true }).notNull(),
  endTime: timestamp('end_time', { withTimezone: true }).notNull(),
  allDay: boolean('all_day').notNull().default(false),
  description: text('description'),
  location: text('location'),
  color: eventColorEnum('color'),
  // Origin of the event: 'tempo' (native, editable) or 'google' (mirrored from
  // Google Calendar, read-only). Google rows carry the source event id + etag
  // and the connected Google account they came from, so syncs can upsert by
  // (user_id, connection_id, external_id).
  source: text('source').notNull().default('tempo'),
  externalId: text('external_id'),
  etag: text('etag'),
  connectionId: uuid('connection_id').references(() => googleCalendarConnections.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // Upsert key for synced events. Native (tempo) rows have NULL connection_id
  // and external_id; Postgres treats NULLs as distinct, so they never collide here.
  uniqueIndex('calendar_events_user_connection_external_unique').on(table.userId, table.connectionId, table.externalId),
])

// --- Conversations ---

export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  firestoreId: text('firestore_id'),
  mode: text('mode').notNull(),
  todoId: uuid('todo_id'),
  style: text('style'),
  title: text('title').notNull(),
  displayMessages: jsonb('display_messages').notNull().default([]),
  apiMessages: jsonb('api_messages').notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// --- User Preferences ---

export const userPreferences = pgTable('user_preferences', {
  userId: text('user_id').primaryKey(),
  currentEnergy: energyLevelEnum('current_energy'),
  theme: themePreferenceEnum('theme').notNull().default('system'),
  notificationsEnabled: boolean('notifications_enabled').notNull().default(false),
  adaptiveTheme: boolean('adaptive_theme').notNull().default(false),
  // Server-side morning auto-plan: when enabled, a cron job pre-pins 3–5 todos
  // to today_pinned each morning in the user's local timezone.
  autoplanEnabled: boolean('autoplan_enabled').notNull().default(false),
  autoplanTimezone: text('autoplan_timezone').notNull().default('America/Los_Angeles'),
  // Last successful auto-plan run (ISO date in user's tz). Used to make the
  // /api/internal/autoplan endpoint idempotent within a 24h window.
  autoplanLastRunDate: text('autoplan_last_run_date'),
  // Working hours ("HH:MM" local wall-clock) for overcommitment detection.
  workDayStart: text('work_day_start').notNull().default('09:00'),
  workDayEnd: text('work_day_end').notNull().default('17:00'),
  // Daily habit reminder push at a local "HH:MM" (in autoplanTimezone), only when habits are
  // still open. habitReminderLastDate is server-managed: the local date it last went out.
  habitReminderEnabled: boolean('habit_reminder_enabled').notNull().default(false),
  habitReminderTime: text('habit_reminder_time').notNull().default('20:00'),
  habitReminderLastDate: text('habit_reminder_last_date'),
})

// --- Today Sets ---

export const todaySets = pgTable('today_sets', {
  userId: text('user_id').notNull(),
  date: date('date').notNull(),
  todoIds: uuid('todo_ids').array().notNull().default([]),
  // Autoplan's one-line "why this" per pick, keyed by todo id. Null when the
  // set came from the heuristic or the user. Docs/SmarterAutoplan.md.
  reasons: jsonb('reasons').$type<Record<string, string>>(),
  // The Planning profile priority each pick serves, as Claude matched it, keyed by
  // todo id. Feeds the weekly balance. Docs/SmarterAutoplan.md, phase 5.
  goals: jsonb('goals').$type<Record<string, string>>(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.date] }),
])

// One row per day a todo was taken off Today ("Not today"), kept so autoplan can
// learn from it. `todos.dismissed_from_today` only holds the latest time, and the
// todo is dropped from that day's set. Docs/SmarterAutoplan.md, phase 4.
export const todayRemovals = pgTable('today_removals', {
  userId: text('user_id').notNull(),
  todoId: uuid('todo_id').notNull(),
  date: date('date').notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.todoId, table.date] }),
])

// The Weekly Review's suggested todos for priorities with nothing open, made once
// per week (`week` is its Monday). Docs/SmarterAutoplan.md, phase 5.
export const goalSuggestions = pgTable('goal_suggestions', {
  userId: text('user_id').notNull(),
  week: date('week').notNull(),
  suggestions: jsonb('suggestions').$type<GoalSuggestion[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.week] }),
])

export interface GoalSuggestion {
  goal: string
  title: string
  project: string | null
  estimatedMinutes: number
}

// --- Weekly Reviews ---

export const weeklyReviews = pgTable('weekly_reviews', {
  id: text('id').notNull(),
  userId: text('user_id').notNull(),
  reflection: text('reflection').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.id] }),
])

// --- Playlists (Routine Templates) ---

export const playlists = pgTable('playlists', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const playlistItems = pgTable('playlist_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  playlistId: uuid('playlist_id').notNull().references(() => playlists.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  size: todoSizeEnum('size'),
  energyLevel: energyLevelEnum('energy_level'),
  estimatedMinutes: integer('estimated_minutes'),
  project: text('project'),
})

// --- Mood Entries ---

export const moodEntries = pgTable('mood_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  value: integer('value').notNull(), // 1-100 continuous scale
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// --- MCP OAuth State ---

export const mcpOauthState = pgTable('mcp_oauth_state', {
  key: text('key').primaryKey(),
  type: text('type').notNull(), // 'client', 'access_token', 'refresh_token'
  data: jsonb('data').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// --- Google Calendar Connections ---
//
// One row per user, holding the OAuth tokens for a one-way Google → Tempo
// calendar sync. Google stays the source of truth; synced events are mirrored
// into `calendar_events` as read-only rows (added in a later phase).
//
// Access/refresh tokens are AES-256-GCM encrypted at rest (see
// `api/src/lib/crypto.ts`) — they are never stored in plaintext. Requires the
// `TOKEN_ENCRYPTION_KEY` env var on the API service.
// One row per connected Google account; a user can connect several.
export const googleCalendarConnections = pgTable('google_calendar_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  googleEmail: text('google_email'),
  accessTokenEnc: text('access_token_enc').notNull(),
  refreshTokenEnc: text('refresh_token_enc').notNull(),
  tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }).notNull(),
  scope: text('scope'),
  // Opt-in flag; lets the user pause syncing without fully disconnecting.
  syncEnabled: boolean('sync_enabled').notNull().default(true),
  // Incremental-sync cursor from the Google Calendar API (used once sync lands).
  // Null means a full resync is needed.
  syncToken: text('sync_token'),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
  lastSyncError: text('last_sync_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('google_calendar_connections_user_idx').on(table.userId),
  // Reconnecting the same Google account updates its row instead of adding another.
  uniqueIndex('google_calendar_connections_user_email_unique').on(table.userId, table.googleEmail),
])

// --- API Keys ---

// Scopes:
//   'read'   — GET on resource routes
//   'write'  — full CRUD on resource routes (implies read)
//   'ai'     — POST /api/anthropic/v1/messages (gated separately because it costs money)
//   'legacy' — pre-scoping keys; treated as full access for backwards compat
export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  keyPrefix: text('key_prefix').notNull(),
  name: text('name').notNull().default('Default'),
  scopes: text('scopes').array().notNull().default(['legacy']),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
})

// --- AI usage (daily spend cap) ---
// One row per (user, local day). The Anthropic proxy and the morning autoplan
// add each call here; the proxy refuses new calls once cost_usd hits the cap.

export const aiUsageDaily = pgTable('ai_usage_daily', {
  userId: text('user_id').notNull(),
  date: text('date').notNull(),
  requests: integer('requests').notNull().default(0),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull().default('0'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.date] })])

// --- Push notifications ---
// One row per device that can receive APNs pushes (Docs/PushNotifications.md).

export const pushDevices = pgTable('push_devices', {
  token: text('token').primaryKey(),
  userId: text('user_id').notNull(),
  // 'sandbox' for Xcode debug builds, 'production' for TestFlight / App Store.
  environment: text('environment').notNull(),
  bundleId: text('bundle_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
