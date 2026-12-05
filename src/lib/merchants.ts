import * as React from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from './api'
import type { Merchant } from './types'

const STORAGE_KEY = 'gw:active-merchant'

export const merchantsQuery = {
  queryKey: ['merchants'] as const,
  queryFn: () =>
    api<{ merchants: Merchant[]; gatewayReachable?: boolean }>('/api/merchants'),
  staleTime: 10_000,
}

export function useMerchants() {
  return useQuery(merchantsQuery)
}

interface DashboardConfig {
  baseUrl: string
  hasAdminKey: boolean
  adminKeyHint?: string
  defaultMerchantId: string | null
}

export const configQuery = {
  queryKey: ['settings', 'config'] as const,
  queryFn: () => api<DashboardConfig>('/api/settings/config'),
  staleTime: 10_000,
}

function getStoredMerchantId(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function setStoredMerchantId(id: string | null) {
  try {
    if (id) localStorage.setItem(STORAGE_KEY, id)
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

// The operator's pick is shared by every `useActiveMerchant()` caller in the
// tab (store switcher, the screen's list, the assistant, …). It used to be
// per-component `useState`, so picking a store only updated the switcher and
// the screen kept the old store until a reload re-read localStorage. Other
// tabs keep their own pick until they reload: a store switch in one tab must
// not retarget a payout being drafted in another.
let overrideId: string | null = getStoredMerchantId()
const overrideListeners = new Set<() => void>()

function subscribeOverride(cb: () => void) {
  overrideListeners.add(cb)
  return () => {
    overrideListeners.delete(cb)
  }
}

function getOverride() {
  return overrideId
}

function setOverride(id: string | null) {
  if (id === overrideId) return
  overrideId = id
  setStoredMerchantId(id)
  for (const cb of overrideListeners) cb()
}

/**
 * Active merchant selection priority:
 *   1. user override in this session (localStorage)
 *   2. operator-wide default merchant from Settings (KV)
 *   3. first usable merchant (source !== 'gateway-only')
 *   4. first merchant in the list
 *
 * "Usable" = we hold a sealed API key locally; invoices/payouts work.
 * Gateway-only entries are listable but can't be transacted against until
 * the operator does a rotate-key (which re-lands a plaintext we can seal).
 */
export function useActiveMerchant() {
  const { data } = useMerchants()
  const cfg = useQuery(configQuery)
  const merchants = data?.merchants ?? []
  const defaultId = cfg.data?.defaultMerchantId ?? null

  const override = React.useSyncExternalStore(
    subscribeOverride,
    getOverride,
    getOverride,
  )

  const preferred = React.useMemo(() => {
    const has = (id: string | null) =>
      !!id && merchants.some((m) => m.id === id)
    if (has(override)) return override!
    if (has(defaultId)) return defaultId!
    const usable = merchants.find((m) => m.source !== 'gateway-only')
    if (usable) return usable.id
    return merchants[0]?.id ?? null
  }, [merchants, override, defaultId])

  const active = merchants.find((m) => m.id === preferred) ?? null
  return { merchants, active, setActiveId: setOverride, defaultId }
}

/**
 * Store-scoped screen state (page, filters, open dialogs, the detail sheet's
 * URL param) belongs to the store it was opened for. Returns true during the
 * render in which the active store changed from one store to another, so a
 * screen can reset its state right there (React's "adjust state while
 * rendering" pattern) and its first fetch already goes out for the new store
 * with clean filters. The first resolve (null → store, e.g. on load or a deep
 * link to `?invoice=…`) is not a switch.
 */
export function useStoreSwitched(storeId: string | null): boolean {
  // Last store seen; a transient null (merchants refetching) doesn't reset it.
  const [seen, setSeen] = React.useState(storeId)
  if (storeId === null || seen === storeId) return false
  setSeen(storeId)
  return seen !== null
}

/**
 * A URL-backed id (`?invoice=…`, `?payout=…`) opened under the previous store
 * is dropped when the store switches: hidden in the same render, removed from
 * the URL right after (navigation can't run during render).
 */
export function useDropOnStoreSwitch(
  value: string | null,
  clear: (v: null) => void,
  switched: boolean,
): string | null {
  const [stale, setStale] = React.useState<string | null>(null)
  if (switched && value !== null && stale !== value) setStale(value)
  if (stale !== null && value !== stale && !switched) setStale(null)
  React.useEffect(() => {
    if (stale !== null) clear(null)
  }, [stale, clear])
  return value !== null && value === stale ? null : value
}
