import * as React from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  ArrowsLeftRight,
  Banknote,
  CalendarClock,
  Landmark,
  Loader2,
  Pause,
  Play,
  RefreshCw,
} from '@/components/icons'

import { api, ApiError } from '@/lib/api'
import { fmtLocal, fmtRel } from '@/lib/format'
import type { AutomationPauseView, PauseStage } from '@/lib/types'
import { Callout } from '@/components/States'
import { StatusPill } from '@/components/StatusPill'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

/*
 * Operator pause of the Kraken automation (gateway automation-pause.service).
 * The gateway enforces it; both writes go through 2FA step-up
 * (shared/moneyRoutes.ts) — `api()` asks for the code before sending.
 */

const PAUSE_PATH = '/api/gw/admin/exchange/kraken/pause'
const PAUSE_KEY = ['gw', 'exchange', 'kraken', 'pause'] as const

const PAUSE_Q = {
  queryKey: PAUSE_KEY,
  queryFn: () => api<AutomationPauseView>(PAUSE_PATH),
  refetchInterval: 30_000,
}

const STAGE_META: Record<
  PauseStage,
  { label: string; short: string; hint: string; icon: React.ComponentType<{ className?: string }> }
> = {
  withdraw: {
    label: 'Withdraw USD to bank',
    short: 'withdrawals',
    hint: 'Kraken USD → the saved bank (Wise). A withdrawal already requested keeps settling.',
    icon: Landmark,
  },
  deposit: {
    label: 'Deposits to Kraken',
    short: 'deposits',
    hint: 'Scheduled treasury transfers of pool crypto. Legs already sent complete; manual transfers stay allowed.',
    icon: Banknote,
  },
  trade: {
    label: 'Trade / convert to USD',
    short: 'trading',
    hint: 'New sells, re-quotes and market fallback. Orders already on the book stay as they are.',
    icon: ArrowsLeftRight,
  },
}
const STAGES: PauseStage[] = ['withdraw', 'deposit', 'trade']
const DAYS = Array.from({ length: 31 }, (_, i) => i + 1)

function errText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback
  return e instanceof Error ? e.message : fallback
}

/** `Dec 28, 00:00 UTC` — the schedule's own clock. */
function fmtUtc(t: number): string {
  const d = new Date(t)
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  return `${mon} ${d.getUTCDate()}, ${hh}:${mm} UTC`
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${s}`
}

function stageList(stages: PauseStage[]): string {
  return stages.map((s) => STAGE_META[s].short).join(', ')
}

/** A UTC instant with the local time on hover. */
function When({ t }: { t: number }) {
  return (
    <span className="figure" title={`${fmtLocal(t)} your time · ${fmtRel(t)}`}>
      {fmtUtc(t)}
    </span>
  )
}

/** One-line state, shared by the card and the Treasury banner. */
export function PauseStateLine({ view }: { view: AutomationPauseView }) {
  const { state, settings } = view
  if (state.paused) {
    return (
      <>
        <b>Paused</b> ({stageList(state.pausedStages)}) by{' '}
        {state.source === 'manual' ? 'a manual pause' : 'the monthly schedule'}
        {state.nextChange ? (
          <>
            {' '}until <When t={state.nextChange.at} />
          </>
        ) : (
          ' until you resume'
        )}
        .
      </>
    )
  }
  return (
    <>
      <b>Running.</b>
      {state.source === 'manual' && ' A manual resume overrides the schedule.'}
      {state.nextChange ? (
        <>
          {' '}Next pause ({stageList(settings.stages)}) <When t={state.nextChange.at} />.
        </>
      ) : (
        ' No pause scheduled.'
      )}
    </>
  )
}

/** Treasury screen: says when scheduled deposits to Kraken are held. */
export function DepositPauseBanner() {
  const q = useQuery(PAUSE_Q)
  const v = q.data
  if (!v) return null
  const held = v.state.pausedStages.includes('deposit')
  const soon = !v.state.paused && v.state.nextChange && v.settings.stages.includes('deposit')
  if (!held && !soon) return null
  return (
    <Callout tone={held ? 'warn' : 'info'} icon={held ? Pause : CalendarClock}>
      {held ? (
        <>
          Scheduled deposits to Kraken are paused
          {v.state.nextChange ? (
            <>
              {' '}until <When t={v.state.nextChange.at} />
            </>
          ) : (
            ' until resumed'
          )}
          . Due destinations fire on the first tick after; manual transfers still work. Change it
          on the Exchange screen.
        </>
      ) : (
        <>
          Scheduled deposits to Kraken pause at <When t={v.state.nextChange!.at} /> (monthly
          schedule on the Exchange screen).
        </>
      )}
    </Callout>
  )
}

type Draft = {
  stages: PauseStage[]
  enabled: boolean
  pauseDay: number | null
  resumeDay: number | null
}

const draftOf = (v: AutomationPauseView): Draft => ({
  stages: v.settings.stages,
  enabled: v.settings.schedule.enabled,
  pauseDay: v.settings.schedule.pauseDay,
  resumeDay: v.settings.schedule.resumeDay,
})

const sameDraft = (a: Draft, b: Draft) =>
  a.enabled === b.enabled &&
  a.pauseDay === b.pauseDay &&
  a.resumeDay === b.resumeDay &&
  a.stages.length === b.stages.length &&
  a.stages.every((s) => b.stages.includes(s))

type ManualFor = 'open' | '24h' | '72h' | '7d' | 'custom'
const MANUAL_FOR: Array<{ value: ManualFor; label: string }> = [
  { value: 'open', label: 'until I resume' },
  { value: '24h', label: 'for 24 hours' },
  { value: '72h', label: 'for 3 days' },
  { value: '7d', label: 'for 7 days' },
  { value: 'custom', label: 'until a date…' },
]

/** Exchange screen card: state, stages, monthly UTC schedule, manual pause/resume. */
export function KrakenPauseCard() {
  const qc = useQueryClient()
  const q = useQuery(PAUSE_Q)
  const view = q.data
  const [draft, setDraft] = React.useState<Draft | null>(null)
  const [manualFor, setManualFor] = React.useState<ManualFor>('open')
  const [customUntil, setCustomUntil] = React.useState('')

  // Follow the server until the operator edits; a save resets to the server.
  const server = view ? draftOf(view) : null
  const d = draft ?? server
  const dirty = !!(draft && server && !sameDraft(draft, server))

  const onSaved = (v: AutomationPauseView) => {
    qc.setQueryData(PAUSE_KEY, v)
    qc.invalidateQueries({ queryKey: ['gw', 'exchange', 'kraken', 'actions'] })
    setDraft(null)
  }
  const onFail = (e: unknown, what: string) => {
    if (e instanceof ApiError && e.code === 'STEPUP_CANCELLED') {
      toast.message('Cancelled — nothing changed')
      return
    }
    if (e instanceof ApiError && e.status === 409) {
      toast.error('Someone else changed the pause settings — reloaded, please check and retry')
      setDraft(null)
      q.refetch()
      return
    }
    toast.error(errText(e, `${what} failed`))
  }

  const save = useMutation({
    mutationFn: (x: Draft) =>
      api<AutomationPauseView>(PAUSE_PATH, {
        method: 'POST',
        body: JSON.stringify({
          stages: x.stages,
          schedule: { enabled: x.enabled, pauseDay: x.pauseDay, resumeDay: x.resumeDay },
          expectedVersion: view?.settings.version,
        }),
      }),
    onSuccess: (v) => {
      onSaved(v)
      toast.success('Pause settings saved')
    },
    onError: (e) => onFail(e, 'Saving'),
  })

  const manual = useMutation({
    mutationFn: (x: { action: 'pause' | 'resume' | 'clear'; until?: number | null }) =>
      api<AutomationPauseView>(`${PAUSE_PATH}/manual`, {
        method: 'POST',
        body: JSON.stringify({ ...x, expectedVersion: view?.settings.version }),
      }),
    onSuccess: (v, x) => {
      onSaved(v)
      toast.success(
        x.action === 'pause' ? 'Paused' : x.action === 'resume' ? 'Resumed' : 'Following the schedule',
      )
    },
    onError: (e) => onFail(e, 'Change'),
  })

  if (q.isLoading) return <Skeleton className="h-[260px] w-full rounded-2xl" />
  if (q.isError || !view || !d) {
    return (
      <Callout tone="warn" title="Pause controls unavailable">
        {errText(q.error, 'Could not load the pause state')} — the gateway may predate this feature.
      </Callout>
    )
  }

  const { state, settings } = view
  const busy = save.isPending || manual.isPending
  const scheduleValid = !d.enabled || (d.pauseDay != null && d.resumeDay != null && d.pauseDay !== d.resumeDay)
  const canSave = dirty && d.stages.length > 0 && scheduleValid && !busy
  const set = (patch: Partial<Draft>) => setDraft({ ...d, ...patch })
  const toggleStage = (s: PauseStage) =>
    set({ stages: d.stages.includes(s) ? d.stages.filter((x) => x !== s) : STAGES.filter((x) => x === s || d.stages.includes(x)) })

  const pauseUntil = (): number | null | 'bad' => {
    const now = Date.now()
    if (manualFor === 'open') return null
    if (manualFor === '24h') return now + 24 * 3600_000
    if (manualFor === '72h') return now + 72 * 3600_000
    if (manualFor === '7d') return now + 7 * 24 * 3600_000
    const t = customUntil ? new Date(customUntil).getTime() : NaN
    return Number.isFinite(t) && t > now ? t : 'bad'
  }

  return (
    <Card className={cn('p-6', state.paused && 'border-[var(--warn-border,var(--border))]')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-lg font-semibold tracking-[-0.01em]">
            <CalendarClock className="size-5 text-[var(--fg-2)]" />
            Automation pause
          </h2>
          <p className="mt-1 text-sm text-[var(--fg-2)]">
            <PauseStateLine view={view} />
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {state.paused ? (
            <StatusPill tone="warn" icon={Pause}>
              Paused · {state.source}
            </StatusPill>
          ) : (
            <StatusPill tone="ok" icon={Play}>
              Running
            </StatusPill>
          )}
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Reload pause state"
            title="Reload"
            onClick={() => {
              setDraft(null)
              q.refetch()
            }}
            disabled={q.isFetching}
          >
            <RefreshCw className={cn('size-4', q.isFetching && 'animate-spin')} />
          </Button>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* Stages + schedule */}
        <div className="space-y-5">
          <fieldset>
            <legend className="mb-2 text-sm font-medium">Stages the pause covers</legend>
            <div className="space-y-2">
              {STAGES.map((s) => {
                const M = STAGE_META[s]
                const Icon = M.icon
                const held = state.pausedStages.includes(s)
                return (
                  <label
                    key={s}
                    htmlFor={`pause-stage-${s}`}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-border px-4 py-3"
                  >
                    <input
                      id={`pause-stage-${s}`}
                      type="checkbox"
                      checked={d.stages.includes(s)}
                      onChange={() => toggleStage(s)}
                      disabled={busy}
                      className="mt-0.5 size-4 accent-[var(--primary)]"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2 text-sm font-medium">
                        <Icon className="size-4 text-[var(--fg-2)]" /> {M.label}
                        {s === 'withdraw' && (
                          <span className="text-xs font-normal text-[var(--fg-3)]">default</span>
                        )}
                        {held && (
                          <StatusPill tone="warn" className="ml-auto">
                            held now
                          </StatusPill>
                        )}
                      </span>
                      <span className="mt-0.5 block text-xs text-[var(--fg-2)]">{M.hint}</span>
                    </span>
                  </label>
                )
              })}
            </div>
            {d.stages.length === 0 && (
              <p className="mt-2 text-xs text-destructive">Pick at least one stage.</p>
            )}
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-medium">Monthly schedule (UTC)</legend>
            <label
              htmlFor="pause-schedule-enabled"
              className="flex cursor-pointer items-center gap-3 rounded-xl border border-border px-4 py-3"
            >
              <input
                id="pause-schedule-enabled"
                type="checkbox"
                checked={d.enabled}
                onChange={(e) =>
                  set({
                    enabled: e.target.checked,
                    pauseDay: d.pauseDay ?? 28,
                    resumeDay: d.resumeDay ?? 7,
                  })
                }
                disabled={busy}
                className="size-4 accent-[var(--primary)]"
              />
              <span className="text-sm font-medium">Pause every month</span>
              <span className="ml-auto text-xs text-[var(--fg-2)]">
                {d.enabled && d.pauseDay && d.resumeDay
                  ? `${ordinal(d.pauseDay)} 00:00 → ${ordinal(d.resumeDay)} 00:00 UTC`
                  : 'Off'}
              </span>
            </label>
            {d.enabled && (
              <div className="grid grid-cols-2 gap-3">
                <DaySelect
                  id="pause-day"
                  label="Pause on day"
                  value={d.pauseDay}
                  onChange={(v) => set({ pauseDay: v })}
                  disabled={busy}
                />
                <DaySelect
                  id="resume-day"
                  label="Resume on day"
                  value={d.resumeDay}
                  onChange={(v) => set({ resumeDay: v })}
                  disabled={busy}
                />
              </div>
            )}
            {d.enabled && !scheduleValid && (
              <p className="text-xs text-destructive">Pause and resume days must differ.</p>
            )}
            <p className="text-xs text-[var(--fg-3)]">
              Paused from the pause day 00:00 UTC until the resume day 00:00 UTC; a resume day
              before the pause day runs into the next month. Days past a month&apos;s end (29–31)
              use its last day.
            </p>
            <div className="flex items-center justify-end gap-2">
              {dirty && (
                <Button variant="ghost" size="sm" onClick={() => setDraft(null)} disabled={busy}>
                  Discard
                </Button>
              )}
              <Button size="sm" onClick={() => d && save.mutate(d)} disabled={!canSave}>
                {save.isPending && <Loader2 className="size-4 animate-spin" />}
                Save settings
              </Button>
            </div>
          </fieldset>
        </div>

        {/* Manual + upcoming */}
        <div className="space-y-5">
          <div className="rounded-xl border border-border p-4">
            <div className="text-sm font-medium">Manual control</div>
            <p className="mt-1 text-xs text-[var(--fg-2)]">
              Covers the saved stages ({stageList(settings.stages)}). A manual pause or resume
              overrides the schedule while it lasts.
            </p>
            {settings.manual.mode !== 'none' && state.manualActive && (
              <p className="mt-2 text-xs">
                Manual {settings.manual.mode}
                {settings.manual.until != null ? (
                  <>
                    {' '}until <When t={settings.manual.until} />
                  </>
                ) : (
                  ' (open-ended)'
                )}
                {settings.manual.setAt != null && (
                  <span className="text-[var(--fg-3)]"> · set {fmtRel(settings.manual.setAt)}</span>
                )}
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {!state.paused || state.source === 'schedule' || settings.manual.until != null ? (
                <>
                  <Select value={manualFor} onValueChange={(v) => setManualFor(v as ManualFor)}>
                    <SelectTrigger className="h-8 w-[150px]" aria-label="Pause duration">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MANUAL_FOR.map((o) => (
                        <SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {manualFor === 'custom' && (
                    <Input
                      type="datetime-local"
                      aria-label="Resume at (your local time)"
                      className="h-8 w-[200px]"
                      value={customUntil}
                      onChange={(e) => setCustomUntil(e.target.value)}
                    />
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || settings.stages.length === 0}
                    onClick={() => {
                      const until = pauseUntil()
                      if (until === 'bad') {
                        toast.error('Pick a resume time in the future')
                        return
                      }
                      manual.mutate({ action: 'pause', until })
                    }}
                  >
                    {manual.isPending && manual.variables?.action === 'pause' ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Pause className="size-4" />
                    )}
                    Pause now
                  </Button>
                </>
              ) : null}
              {state.paused && (
                <Button
                  size="sm"
                  disabled={busy}
                  title={
                    state.source === 'schedule'
                      ? 'Runs again until this scheduled window ends; the schedule continues after'
                      : 'Ends the manual pause'
                  }
                  onClick={() => manual.mutate({ action: 'resume' })}
                >
                  {manual.isPending && manual.variables?.action === 'resume' ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Play className="size-4" />
                  )}
                  {state.source === 'schedule' ? 'Resume until window ends' : 'Resume now'}
                </Button>
              )}
              {state.manualActive && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  title="Drop the manual override and follow the schedule"
                  onClick={() => manual.mutate({ action: 'clear' })}
                >
                  Follow schedule
                </Button>
              )}
            </div>
          </div>

          <div>
            <div className="mb-2 text-sm font-medium">Scheduled windows</div>
            {view.upcomingWindows.length === 0 ? (
              <p className="text-sm text-[var(--fg-3)]">No schedule saved.</p>
            ) : (
              <ul className="divide-y divide-border rounded-xl border border-border">
                {view.upcomingWindows.map((w) => {
                  const current = state.scheduleWindow?.start === w.start
                  return (
                    <li key={w.start} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                      <span className="min-w-0 flex-1">
                        <When t={w.start} /> → <When t={w.end} />
                      </span>
                      {current && (
                        <StatusPill tone={state.source === 'schedule' ? 'warn' : 'off'}>
                          {state.source === 'schedule' ? 'now' : 'overridden'}
                        </StatusPill>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
            <p className="mt-2 text-xs text-[var(--fg-3)]">
              Times in UTC; hover for your local time. Every change and every scheduled
              pause/resume is written to the actions journal.
            </p>
          </div>
        </div>
      </div>
    </Card>
  )
}

function DaySelect({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string
  label: string
  value: number | null
  onChange: (v: number) => void
  disabled?: boolean
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs text-[var(--fg-2)]">
        {label}
      </label>
      <Select
        value={value != null ? String(value) : undefined}
        onValueChange={(v) => onChange(Number(v))}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="h-9">
          <SelectValue placeholder="Day" />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          {DAYS.map((n) => (
            <SelectItem key={n} value={String(n)}>
              {ordinal(n)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
