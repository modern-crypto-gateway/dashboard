/**
 * Dev-mock copy of the gateway's Kraken automation pause
 * (crypto-gateway src/core/domain/automation-pause.service.ts): same shapes,
 * same UTC month-window rules, so the Exchange / Treasury screens can be
 * exercised without a gateway. The gateway is the only place that enforces it.
 */
import type { AutomationPauseView, ExchangeAction, PauseStage, PauseWindow } from '@/lib/types'

type Settings = AutomationPauseView['settings']
const STAGES: PauseStage[] = ['withdraw', 'deposit', 'trade']

const dim = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
const dayStart = (y: number, m0: number, d: number) => {
  const yy = y + Math.floor(m0 / 12)
  const mm = ((m0 % 12) + 12) % 12
  return Date.UTC(yy, mm, Math.min(d, dim(yy, mm)))
}
const validDays = (p: number | null, r: number | null) =>
  p != null && r != null && p >= 1 && p <= 31 && r >= 1 && r <= 31 && p !== r

function windowIn(t: number, k: number, p: number, r: number): PauseWindow | null {
  const d = new Date(t)
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth() + k
  const start = dayStart(y, m, p)
  const end = r > p ? dayStart(y, m, r) : dayStart(y, m + 1, r)
  return end > start ? { start, end } : null
}

function windowAt(t: number, s: Settings['schedule']): PauseWindow | null {
  if (!s.enabled || !validDays(s.pauseDay, s.resumeDay)) return null
  for (const k of [-1, 0]) {
    const w = windowIn(t, k, s.pauseDay!, s.resumeDay!)
    if (w && w.start <= t && t < w.end) return w
  }
  return null
}

function stateAt(st: Settings, t: number) {
  const window = windowAt(t, st.schedule)
  const manual = st.manual.mode !== 'none' && (st.manual.until == null || t < st.manual.until)
  if (manual) return { paused: st.manual.mode === 'pause', source: 'manual' as const, window, manual }
  return { paused: window != null, source: window ? ('schedule' as const) : null, window, manual }
}

export function viewOf(st: Settings, t: number): AutomationPauseView {
  const now = stateAt(st, t)
  const cands = new Set<number>()
  if (st.manual.mode !== 'none' && st.manual.until != null && st.manual.until > t) cands.add(st.manual.until)
  const upcoming: PauseWindow[] = []
  if (st.schedule.enabled && validDays(st.schedule.pauseDay, st.schedule.resumeDay)) {
    for (let k = -1; k <= 14; k++) {
      const w = windowIn(t, k, st.schedule.pauseDay!, st.schedule.resumeDay!)
      if (!w) continue
      if (w.start > t) cands.add(w.start)
      if (w.end > t) {
        cands.add(w.end)
        if (upcoming.length < 3) upcoming.push(w)
      }
    }
  }
  let nextChange: AutomationPauseView['state']['nextChange'] = null
  for (const c of [...cands].sort((a, b) => a - b)) {
    const s = stateAt(st, c)
    if (s.paused !== now.paused) {
      nextChange = { at: c, paused: s.paused }
      break
    }
  }
  return {
    settings: st,
    state: {
      at: t,
      paused: now.paused,
      source: now.source,
      pausedStages: now.paused ? [...st.stages] : [],
      manualActive: now.manual,
      scheduleWindow: now.window,
      nextChange,
    },
    upcomingWindows: upcoming,
    timezone: 'UTC',
  }
}

export function createMockPause(seed: 'demo' | 'empty') {
  let st: Settings =
    seed === 'demo'
      ? {
          stages: ['withdraw'],
          manual: { mode: 'none', until: null, setAt: null },
          schedule: { enabled: true, pauseDay: 28, resumeDay: 7 },
          version: 1,
          updatedAt: Date.now() - 6 * 86_400_000,
        }
      : {
          stages: ['withdraw'],
          manual: { mode: 'none', until: null, setAt: null },
          schedule: { enabled: false, pauseDay: null, resumeDay: null },
          version: 0,
          updatedAt: null,
        }

  const bad = (message: string) => ({ status: 400, error: { code: 'PAUSE_VALIDATION', message } })
  const conflict = () => ({
    status: 409,
    error: { code: 'PAUSE_VERSION_CONFLICT', message: `pause settings changed (version ${st.version}); reload and retry` },
  })

  function journalRow(status: 'paused' | 'resumed' | 'updated', note: string): ExchangeAction {
    const t = Date.now()
    return {
      id: crypto.randomUUID(),
      exchange: 'kraken',
      kind: 'pause',
      asset: st.stages.join(','),
      pair: null,
      volume: '0',
      price: null,
      usdEstimate: '0',
      exchangeRef: null,
      status,
      requoteOf: null,
      requotes: 0,
      dryRun: 0,
      executedVolume: null,
      cost: null,
      fee: null,
      error: null,
      note,
      createdAt: t,
      updatedAt: t,
    }
  }

  function commit(next: Settings, note: string): { view: AutomationPauseView; row: ExchangeAction } {
    const t = Date.now()
    const before = viewOf(st, t).state.paused
    st = { ...next, version: st.version + 1, updatedAt: t }
    const v = viewOf(st, t)
    const edge = before !== v.state.paused ? (v.state.paused ? 'paused' : 'resumed') : 'updated'
    return { view: v, row: journalRow(edge, `operator: ${note}`) }
  }

  return {
    get: () => viewOf(st, Date.now()),
    update(body: Record<string, unknown>) {
      const stages = Array.isArray(body.stages) ? (body.stages as string[]) : []
      const sched = (body.schedule ?? {}) as Settings['schedule']
      if (stages.length === 0 || stages.some((s) => !STAGES.includes(s as PauseStage))) return bad('pick at least one stage')
      if (sched.enabled && !validDays(sched.pauseDay, sched.resumeDay))
        return bad('an enabled schedule needs a pause day and a different resume day (1–31)')
      if (typeof body.expectedVersion === 'number' && body.expectedVersion !== st.version) return conflict()
      return commit(
        {
          ...st,
          stages: STAGES.filter((s) => stages.includes(s)),
          schedule: { enabled: !!sched.enabled, pauseDay: sched.pauseDay ?? null, resumeDay: sched.resumeDay ?? null },
        },
        'settings changed',
      )
    },
    manual(body: Record<string, unknown>) {
      const t = Date.now()
      const until =
        typeof body.until === 'number'
          ? body.until
          : typeof body.until === 'string' && /(Z|[+-]\d\d:\d\d)$/.test(body.until)
            ? Date.parse(body.until)
            : null
      if (until != null && (until <= t || until > t + 366 * 86_400_000))
        return bad('until must be in the future and within 366 days')
      if (typeof body.expectedVersion === 'number' && body.expectedVersion !== st.version) return conflict()
      if (body.action === 'pause') return commit({ ...st, manual: { mode: 'pause', until, setAt: t } }, 'manual pause')
      if (body.action === 'clear') return commit({ ...st, manual: { mode: 'none', until: null, setAt: t } }, 'manual override cleared')
      if (body.action === 'resume') {
        const w = windowAt(t, st.schedule)
        const end =
          until ?? (w ? (viewOf({ ...st, manual: { mode: 'none', until: null, setAt: null } }, t).state.nextChange?.at ?? w.end) : null)
        return commit(
          { ...st, manual: end != null ? { mode: 'resume', until: end, setAt: t } : { mode: 'none', until: null, setAt: t } },
          'manual resume',
        )
      }
      return bad('action must be pause, resume or clear')
    },
  }
}
