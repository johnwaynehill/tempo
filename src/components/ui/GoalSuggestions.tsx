import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { useTodos } from '@/hooks/useTodos'
import { formatMinutes } from '@/lib/time'
import type { GoalSuggestion } from '@/types'

/**
 * Priorities from the Planning profile with no open todos, each with one small todo
 * to add (Docs/SmarterAutoplan.md, phase 5). Shows nothing while loading, on an
 * error, or when every priority is covered.
 */
export function GoalSuggestions({ week }: { week: string }) {
  const { user } = useAuth()
  const { todos, loading, addTodo } = useTodos()
  const [adding, setAdding] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  const { data } = useQuery({
    queryKey: ['goal-suggestions', user?.uid, week],
    queryFn: () => api.autoplanInsights.suggestions(week),
    enabled: !!user,
    staleTime: Infinity,
    retry: false,
  })
  const suggestions = data?.suggestions ?? []
  if (loading || suggestions.length === 0) return null

  // A suggestion counts as added once a todo has its title, so it stays that way on reload.
  const titles = new Set(todos.map((t) => t.title.trim().toLowerCase()))

  // Backlog, not Inbox: autoplan only picks from the backlog.
  const add = async (s: GoalSuggestion) => {
    setAdding(s.title)
    setFailed(null)
    try {
      await addTodo({
        title: s.title,
        status: 'backlog',
        project: s.project ?? undefined,
        size: 'small',
        estimated_minutes: s.estimatedMinutes,
      })
    } catch {
      setFailed(s.title)
    } finally {
      setAdding(null)
    }
  }

  return (
    <section className="mt-10">
      <h2 className="font-display text-base font-semibold text-on-surface mb-3">
        Priorities with nothing planned
      </h2>
      <div className="bg-surface-container-lowest rounded-xl p-5">
        <ul className="space-y-4">
          {suggestions.map((s) => {
            const added = titles.has(s.title.trim().toLowerCase())
            return (
              <li key={s.title} className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-xs text-on-surface-variant">{s.goal}</p>
                  <p className="text-sm text-on-surface leading-relaxed">{s.title}</p>
                  <p className="text-xs text-on-surface-variant tabular-nums">
                    {formatMinutes(s.estimatedMinutes)}
                    {s.project && <> · {s.project}</>}
                  </p>
                  {failed === s.title && (
                    <p role="alert" className="text-xs text-error mt-1">Couldn&rsquo;t add it. Try again.</p>
                  )}
                </div>
                {added ? (
                  <span className="shrink-0 text-xs text-on-surface-variant">In Tempo</span>
                ) : (
                  <button
                    onClick={() => add(s)}
                    disabled={adding !== null}
                    aria-label={`Add "${s.title}" to Backlog`}
                    className="shrink-0 px-4 py-2 rounded-lg text-sm font-medium text-on-surface bg-surface-container hover:bg-surface-container-high transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
                  >
                    {adding === s.title ? 'Adding…' : 'Add'}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
        <p className="text-[11px] text-on-surface-variant/60 mt-4">
          From your Planning profile. Adding one puts it in your Backlog, where autoplan can pick it.
        </p>
      </div>
    </section>
  )
}
