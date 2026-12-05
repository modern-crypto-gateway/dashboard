import { seal, unseal, randomHex } from '../lib/crypto'
import { kek, type Bindings } from '../lib/env'
import { error, HttpError, json, readJson } from '../lib/http'
import {
  kvDelete,
  kvGet,
  kvPut,
  K,
  type MerchantRecord,
} from '../lib/kv'

const MERCHANT_NAME_RX = /^.{1,128}$/

/* ── helpers ─────────────────────────────────────────────── */

interface Index {
  ids: string[]
}

async function readIndex(env: Bindings): Promise<Index> {
  return (await kvGet<Index>(env, K.merchantIndex, 'json')) ?? { ids: [] }
}

async function writeIndex(env: Bindings, idx: Index): Promise<void> {
  await kvPut(env, K.merchantIndex, idx)
}

interface ConfirmationTierRule {
  amount?: string
  op?: '<' | '<=' | '>' | '>=' | '=' | '<>'
  confirmations: number
}

interface GatewayMerchant {
  id: string
  name: string
  webhookUrl: string | null
  active: boolean
  paymentToleranceUnderBps: number
  paymentToleranceOverBps: number
  addressCooldownSeconds: number
  confirmationThresholds: Record<string, number> | null
  confirmationTiers: Record<string, ConfirmationTierRule[]> | null
  createdAt: string
  updatedAt: string
}

function publicShape(
  m: MerchantRecord,
  gw?: GatewayMerchant | null,
) {
  return {
    id: m.id,
    name: gw?.name ?? m.name,
    source: m.source,
    webhookUrl: gw?.webhookUrl ?? m.webhookUrl ?? null,
    apiKeyFingerprint: m.apiKeyFingerprint,
    active: gw?.active ?? null,
    paymentToleranceUnderBps: gw?.paymentToleranceUnderBps ?? null,
    paymentToleranceOverBps: gw?.paymentToleranceOverBps ?? null,
    addressCooldownSeconds: gw?.addressCooldownSeconds ?? null,
    confirmationThresholds: gw?.confirmationThresholds ?? null,
    confirmationTiers: gw?.confirmationTiers ?? null,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  }
}

function gatewayOnlyShape(gw: GatewayMerchant) {
  return {
    id: gw.id,
    name: gw.name,
    source: 'gateway-only' as const,
    webhookUrl: gw.webhookUrl,
    apiKeyFingerprint: null,
    active: gw.active,
    paymentToleranceUnderBps: gw.paymentToleranceUnderBps,
    paymentToleranceOverBps: gw.paymentToleranceOverBps,
    addressCooldownSeconds: gw.addressCooldownSeconds,
    confirmationThresholds: gw.confirmationThresholds ?? null,
    confirmationTiers: gw.confirmationTiers ?? null,
    createdAt: Math.floor(new Date(gw.createdAt).getTime() / 1000),
    updatedAt: Math.floor(new Date(gw.updatedAt).getTime() / 1000),
  }
}

async function loadBaseUrl(env: Bindings): Promise<string> {
  const v = await kvGet(env, K.baseUrl, 'text')
  if (!v) throw new HttpError(400, 'NO_BASE_URL', 'Gateway base URL is not configured')
  return v
}

async function adminKeyPlain(env: Bindings): Promise<string> {
  const sealed = await kvGet(env, K.adminKey, 'text')
  if (!sealed) throw new HttpError(400, 'NO_ADMIN_KEY', 'Admin key is not configured')
  return unseal(sealed, kek(env))
}

export async function merchantKeyPlain(
  env: Bindings,
  merchantId: string,
): Promise<{ merchant: MerchantRecord; apiKey: string }> {
  const m = await kvGet<MerchantRecord>(env, K.merchant(merchantId), 'json')
  if (!m) throw new HttpError(404, 'NO_MERCHANT', 'Merchant not found')
  const apiKey = await unseal(m.apiKeySealed, kek(env))
  return { merchant: m, apiKey }
}

/** Call a gateway admin endpoint with the sealed admin key injected. */
async function callGateway(
  env: Bindings,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; payload: any }> {
  const baseUrl = await loadBaseUrl(env)
  const adminKey = await adminKeyPlain(env)
  const target = new URL(path.replace(/^\//, ''), baseUrl.endsWith('/') ? baseUrl : baseUrl + '/')
  let upstream: Response
  try {
    upstream = await fetch(target.toString(), {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  } catch (e) {
    throw new HttpError(
      502,
      'UPSTREAM_UNREACHABLE',
      `Gateway unreachable: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  const payload = await upstream.json().catch(() => ({}))
  return { status: upstream.status, payload }
}

/* ── routes ──────────────────────────────────────────────── */

/**
 * Merge the gateway's merchant list (source of truth for name, active,
 * tolerances) with our KV-held sealed API keys (source of truth for
 * "usable from this dashboard"). Gateway merchants we don't hold a key
 * for are still surfaced with `source: 'gateway-only'` so operators can
 * see them and can `rotate-key` to bring them in-dashboard.
 */
export async function listMerchants(
  _req: Request,
  env: Bindings,
): Promise<Response> {
  const idx = await readIndex(env)
  const localLoaded = await Promise.all(
    idx.ids.map((id) => kvGet<MerchantRecord>(env, K.merchant(id), 'json')),
  )
  const locals = localLoaded.filter((m): m is MerchantRecord => !!m)
  const localById = new Map(locals.map((m) => [m.id, m]))

  // Clean up stale local index entries silently.
  const aliveIds = localLoaded
    .map((m, i) => (m ? idx.ids[i] : null))
    .filter((x): x is string => !!x)
  if (aliveIds.length !== idx.ids.length) {
    await writeIndex(env, { ids: aliveIds })
  }

  // Best-effort gateway list — if it fails we fall back to local-only.
  let gwList: GatewayMerchant[] = []
  let gwReachable = true
  try {
    const { status, payload } = await callGateway(
      env,
      'GET',
      '/admin/merchants?limit=500&offset=0',
    )
    if (status === 200 && Array.isArray(payload.merchants)) {
      gwList = payload.merchants as GatewayMerchant[]
    } else if (status === 404) {
      // Admin surface not enabled — treat as reachable-but-empty.
      gwList = []
    } else {
      gwReachable = false
    }
  } catch {
    gwReachable = false
  }
  const gwById = new Map(gwList.map((g) => [g.id, g]))

  const merged = [
    ...locals.map((m) => publicShape(m, gwById.get(m.id))),
    ...gwList.filter((g) => !localById.has(g.id)).map(gatewayOnlyShape),
  ]
  return json({ merchants: merged, gatewayReachable: gwReachable })
}

/** Create a merchant via the gateway's admin endpoint, store its plaintext key. */
export async function createMerchantViaGateway(
  req: Request,
  env: Bindings,
): Promise<Response> {
  const body = await readJson<{
    name?: string
    webhookUrl?: string
    paymentToleranceUnderBps?: number
    paymentToleranceOverBps?: number
    addressCooldownSeconds?: number
    confirmationThresholds?: Record<string, number> | null
    confirmationTiers?: Record<string, ConfirmationTierRule[]> | null
  }>(req)
  const name = (body.name ?? '').trim()
  if (!MERCHANT_NAME_RX.test(name)) {
    return error('BAD_NAME', 'Name must be 1–128 characters', 400)
  }

  const baseUrl = await loadBaseUrl(env)
  const adminKey = await adminKeyPlain(env)

  const target = new URL('/admin/merchants', baseUrl.endsWith('/') ? baseUrl : baseUrl + '/')
  let upstream: Response
  try {
    upstream = await fetch(target.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`,
      },
      body: JSON.stringify({
        name,
        ...(body.webhookUrl ? { webhookUrl: body.webhookUrl } : {}),
        ...(body.paymentToleranceUnderBps != null
          ? { paymentToleranceUnderBps: body.paymentToleranceUnderBps }
          : {}),
        ...(body.paymentToleranceOverBps != null
          ? { paymentToleranceOverBps: body.paymentToleranceOverBps }
          : {}),
        ...(body.addressCooldownSeconds != null
          ? { addressCooldownSeconds: body.addressCooldownSeconds }
          : {}),
        ...(body.confirmationThresholds !== undefined
          ? { confirmationThresholds: body.confirmationThresholds }
          : {}),
        ...(body.confirmationTiers !== undefined
          ? { confirmationTiers: body.confirmationTiers }
          : {}),
      }),
    })
  } catch (e) {
    return error(
      'UPSTREAM_UNREACHABLE',
      `Gateway unreachable: ${e instanceof Error ? e.message : String(e)}`,
      502,
    )
  }

  const payload = (await upstream.json().catch(() => ({}))) as {
    merchant?: {
      id: string
      name: string
      webhookUrl?: string | null
    }
    apiKey?: string
    webhookSecret?: string
    error?: { code?: string; message?: string; details?: unknown }
  }

  if (!upstream.ok || !payload.merchant || !payload.apiKey) {
    return error(
      payload.error?.code ?? 'UPSTREAM_ERROR',
      payload.error?.message ?? 'Gateway rejected the create call',
      upstream.status || 502,
      payload.error?.details,
    )
  }

  const sealedKey = await seal(payload.apiKey, kek(env))
  const now = Math.floor(Date.now() / 1000)
  const record: MerchantRecord = {
    id: payload.merchant.id,
    name: payload.merchant.name,
    source: 'dashboard',
    webhookUrl: payload.merchant.webhookUrl ?? undefined,
    apiKeySealed: sealedKey,
    apiKeyFingerprint: payload.apiKey.slice(-4),
    createdAt: now,
    updatedAt: now,
  }
  await kvPut(env, K.merchant(record.id), record)
  const idx = await readIndex(env)
  if (!idx.ids.includes(record.id)) {
    idx.ids.push(record.id)
    await writeIndex(env, idx)
  }

  // The main key sealed above keeps full access and stays with this
  // dashboard. What the store's website needs is a key that can only make
  // and read invoices: mint one now and hand it over once, so the operator
  // doesn't have to open API keys and create it by hand. The store exists
  // either way; if this step fails the operator is told to create the key
  // from the store's API keys tab.
  let storeKey: { key: unknown; apiKey: string } | null = null
  let storeKeyError: string | undefined
  try {
    const { status, payload: kp } = await callGateway(
      env,
      'POST',
      `/admin/merchants/${encodeURIComponent(record.id)}/api-keys`,
      { label: STORE_KEY_LABEL, scopes: STORE_KEY_SCOPES },
    )
    if (status === 201 && kp?.key && typeof kp.apiKey === 'string') {
      storeKey = { key: kp.key, apiKey: kp.apiKey }
    } else {
      storeKeyError = kp?.error?.message ?? `Gateway answered ${status}`
    }
  } catch (e) {
    storeKeyError = e instanceof Error ? e.message : String(e)
  }

  return json(
    {
      merchant: publicShape(record),
      storeKey,
      ...(storeKeyError ? { storeKeyError } : {}),
      // Signing secret for a webhook URL given at creation: like the key,
      // shown once and not kept here.
      ...(payload.webhookSecret ? { webhookSecret: payload.webhookSecret } : {}),
    },
    { status: 201 },
  )
}

/** Key minted for a new store's website: invoices only, no payout access. */
const STORE_KEY_LABEL = 'Website'
const STORE_KEY_SCOPES = ['invoices:read', 'invoices:write'] as const

/** Import an existing merchant (id + plaintext API key) created outside the dashboard. */
export async function importMerchant(
  req: Request,
  env: Bindings,
): Promise<Response> {
  const body = await readJson<{
    id?: string
    name?: string
    apiKey?: string
    webhookUrl?: string
  }>(req)
  const id = (body.id ?? '').trim() || 'mrc_' + randomHex(8)
  const name = (body.name ?? '').trim()
  const apiKey = (body.apiKey ?? '').trim()

  if (!MERCHANT_NAME_RX.test(name)) {
    return error('BAD_NAME', 'Name must be 1–128 characters', 400)
  }
  if (apiKey.length < 8 || apiKey.length > 256) {
    return error('BAD_API_KEY', 'API key must be 8–256 characters', 400)
  }

  const sealedKey = await seal(apiKey, kek(env))
  const now = Math.floor(Date.now() / 1000)
  const record: MerchantRecord = {
    id,
    name,
    source: 'imported',
    webhookUrl: body.webhookUrl ?? undefined,
    apiKeySealed: sealedKey,
    apiKeyFingerprint: apiKey.slice(-4),
    createdAt: now,
    updatedAt: now,
  }
  await kvPut(env, K.merchant(id), record)
  const idx = await readIndex(env)
  if (!idx.ids.includes(id)) {
    idx.ids.push(id)
    await writeIndex(env, idx)
  }
  return json({ merchant: publicShape(record) }, { status: 201 })
}

/**
 * PATCH every field that the gateway owns (name, webhookUrl, tolerances,
 * cooldown). If the merchant had no webhook URL before and we're setting one,
 * the gateway mints a fresh HMAC secret and returns it exactly once — we
 * bubble that plaintext up to the caller so it can be shown one-shot.
 */
export async function patchMerchant(
  req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const m = await kvGet<MerchantRecord>(env, K.merchant(id), 'json')
  if (!m) return error('NO_MERCHANT', 'Merchant not found', 404)

  const body = await readJson<{
    name?: string
    webhookUrl?: string | null
    paymentToleranceUnderBps?: number
    paymentToleranceOverBps?: number
    addressCooldownSeconds?: number
    /** Pass an object to replace the merchant's map whole-sale (the gateway
     * does not support partial-key updates); pass `null` to clear it back to
     * gateway defaults. Omit to leave untouched. */
    confirmationThresholds?: Record<string, number> | null
    /** Same whole-sale-replace semantics as `confirmationThresholds`. */
    confirmationTiers?: Record<string, ConfirmationTierRule[]> | null
  }>(req)

  const gwPatch: Record<string, unknown> = {}
  if (body.name?.trim()) gwPatch.name = body.name.trim().slice(0, 128)
  if (body.webhookUrl !== undefined) gwPatch.webhookUrl = body.webhookUrl
  if (body.paymentToleranceUnderBps != null)
    gwPatch.paymentToleranceUnderBps = body.paymentToleranceUnderBps
  if (body.paymentToleranceOverBps != null)
    gwPatch.paymentToleranceOverBps = body.paymentToleranceOverBps
  if (body.addressCooldownSeconds != null)
    gwPatch.addressCooldownSeconds = body.addressCooldownSeconds
  if (body.confirmationThresholds !== undefined)
    gwPatch.confirmationThresholds = body.confirmationThresholds
  if (body.confirmationTiers !== undefined)
    gwPatch.confirmationTiers = body.confirmationTiers

  if (Object.keys(gwPatch).length === 0) {
    return json({ merchant: publicShape(m) })
  }

  const { status, payload } = await callGateway(
    env,
    'PATCH',
    `/admin/merchants/${encodeURIComponent(id)}`,
    gwPatch,
  )
  if (status !== 200) {
    return error(
      payload.error?.code ?? 'UPSTREAM_ERROR',
      payload.error?.message ?? 'Gateway rejected PATCH',
      status || 502,
      payload.error?.details,
    )
  }

  const now = Math.floor(Date.now() / 1000)
  const next: MerchantRecord = {
    ...m,
    name: payload.merchant?.name ?? m.name,
    webhookUrl: payload.merchant?.webhookUrl ?? undefined,
    updatedAt: now,
  }
  await kvPut(env, K.merchant(id), next)
  return json({
    merchant: publicShape(next, payload.merchant),
    ...(payload.webhookSecret ? { webhookSecret: payload.webhookSecret } : {}),
  })
}

export async function deleteMerchant(
  _req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const m = await kvGet<MerchantRecord>(env, K.merchant(id), 'json')
  if (!m) return error('NO_MERCHANT', 'Merchant not found', 404)
  await kvDelete(env, K.merchant(id))
  const idx = await readIndex(env)
  idx.ids = idx.ids.filter((x) => x !== id)
  await writeIndex(env, idx)
  return json({ ok: true })
}

/**
 * Rotate a merchant's API key via the gateway. The gateway returns the
 * new plaintext key exactly once — we re-seal it in KV, update the
 * fingerprint, and also bubble the plaintext up so the operator can
 * copy it (one-time view). If the merchant is not in our KV yet,
 * we create a local record on the fly (source: 'dashboard').
 */
export async function rotateMerchantKey(
  _req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const { status, payload } = await callGateway(
    env,
    'POST',
    `/admin/merchants/${encodeURIComponent(id)}/rotate-key`,
  )
  if (status !== 200 || !payload.apiKey || !payload.merchant) {
    return error(
      payload.error?.code ?? 'UPSTREAM_ERROR',
      payload.error?.message ?? 'Gateway rejected rotate-key',
      status || 502,
      payload.error?.details,
    )
  }

  const apiKey = payload.apiKey as string
  const gwMerchant = payload.merchant as { id: string; name: string }
  const sealedKey = await seal(apiKey, kek(env))
  const now = Math.floor(Date.now() / 1000)
  const existing = await kvGet<MerchantRecord>(env, K.merchant(id), 'json')
  const record: MerchantRecord = existing
    ? { ...existing, apiKeySealed: sealedKey, apiKeyFingerprint: apiKey.slice(-4), updatedAt: now }
    : {
        id: gwMerchant.id,
        name: gwMerchant.name,
        source: 'dashboard',
        apiKeySealed: sealedKey,
        apiKeyFingerprint: apiKey.slice(-4),
        createdAt: now,
        updatedAt: now,
      }
  await kvPut(env, K.merchant(id), record)
  if (!existing) {
    const idx = await readIndex(env)
    if (!idx.ids.includes(id)) {
      idx.ids.push(id)
      await writeIndex(env, idx)
    }
  }

  return json({ merchant: publicShape(record), apiKey })
}

export async function activateMerchant(
  _req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const { status, payload } = await callGateway(
    env,
    'POST',
    `/admin/merchants/${encodeURIComponent(id)}/activate`,
  )
  if (status !== 200) {
    return error(
      payload.error?.code ?? 'UPSTREAM_ERROR',
      payload.error?.message ?? 'Gateway rejected activate',
      status || 502,
      payload.error?.details,
    )
  }
  return json({ merchant: payload.merchant ?? null })
}

export async function deactivateMerchant(
  _req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const { status, payload } = await callGateway(
    env,
    'POST',
    `/admin/merchants/${encodeURIComponent(id)}/deactivate`,
  )
  if (status !== 200) {
    return error(
      payload.error?.code ?? 'UPSTREAM_ERROR',
      payload.error?.message ?? 'Gateway rejected deactivate',
      status || 502,
      payload.error?.details,
    )
  }
  return json({ merchant: payload.merchant ?? null })
}

/* ── scoped store API keys ───────────────────────────────── */

// Extra keys a store hands to its website/integrations. Unlike the main key
// (sealed in KV above, full access, used by this dashboard), these are NEVER
// stored here: the gateway returns the plaintext once and we pass it straight
// through to the operator. Scopes are re-validated by the gateway; we check
// shape here only to fail fast with a clear message.
const API_KEY_SCOPES = [
  'invoices:read',
  'invoices:write',
  'payouts:read',
  'payouts:write',
] as const
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

type UpstreamErrorBody = {
  error?: { code?: string; message?: string; details?: unknown }
} | null | undefined

function upstreamError(payload: UpstreamErrorBody, status: number, fallback: string): Response {
  return error(
    payload?.error?.code ?? 'UPSTREAM_ERROR',
    payload?.error?.message ?? fallback,
    status || 502,
    payload?.error?.details,
  )
}

export async function listMerchantApiKeys(
  _req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const { status, payload } = await callGateway(
    env,
    'GET',
    `/admin/merchants/${encodeURIComponent(id)}/api-keys`,
  )
  if (status !== 200 || !Array.isArray(payload.keys)) {
    return upstreamError(payload, status, 'Gateway rejected api-key list')
  }
  return json({ keys: payload.keys })
}

export async function createMerchantApiKey(
  req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const body = await readJson<{ label?: unknown; scopes?: unknown }>(req)
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return error('VALIDATION_FAILED', 'Body must be a JSON object', 400)
  }
  const out: { label?: string; scopes?: string[] } = {}
  if (body.label !== undefined && body.label !== null && body.label !== '') {
    if (typeof body.label !== 'string' || body.label.trim().length > 64) {
      return error('VALIDATION_FAILED', 'Label must be text, at most 64 characters', 400)
    }
    if (body.label.trim()) out.label = body.label.trim()
  }
  if (body.scopes !== undefined) {
    const scopes = body.scopes
    if (
      !Array.isArray(scopes) ||
      scopes.length === 0 ||
      scopes.some((s) => !(API_KEY_SCOPES as readonly unknown[]).includes(s)) ||
      new Set(scopes).size !== scopes.length
    ) {
      return error(
        'VALIDATION_FAILED',
        `Scopes must be a non-empty list of: ${API_KEY_SCOPES.join(', ')}`,
        400,
      )
    }
    out.scopes = scopes as string[]
  }
  const { status, payload } = await callGateway(
    env,
    'POST',
    `/admin/merchants/${encodeURIComponent(id)}/api-keys`,
    out,
  )
  if (status !== 201 || !payload.key || typeof payload.apiKey !== 'string') {
    return upstreamError(payload, status, 'Gateway rejected api-key create')
  }
  return json({ key: payload.key, apiKey: payload.apiKey }, { status: 201 })
}

export async function revokeMerchantApiKey(
  _req: Request,
  env: Bindings,
  id: string,
  keyId: string,
): Promise<Response> {
  if (!KEY_ID_RE.test(keyId)) return error('API_KEY_NOT_FOUND', 'API key not found', 404)
  const { status, payload } = await callGateway(
    env,
    'DELETE',
    `/admin/merchants/${encodeURIComponent(id)}/api-keys/${encodeURIComponent(keyId)}`,
  )
  if (status !== 200 || !payload.key) {
    return upstreamError(payload, status, 'Gateway rejected api-key revoke')
  }
  return json({ key: payload.key })
}

/** Rotate the HMAC signing secret for this merchant's webhooks. Plaintext
 * is shown once, never persisted here — the merchant stores it on their
 * side to verify signatures. */
export async function rotateWebhookSecret(
  _req: Request,
  env: Bindings,
  id: string,
): Promise<Response> {
  const { status, payload } = await callGateway(
    env,
    'POST',
    `/admin/merchants/${encodeURIComponent(id)}/rotate-webhook-secret`,
  )
  if (status !== 200 || !payload.webhookSecret) {
    return error(
      payload.error?.code ?? 'UPSTREAM_ERROR',
      payload.error?.message ?? 'Gateway rejected webhook-secret rotate',
      status || 502,
      payload.error?.details,
    )
  }
  return json({ webhookSecret: payload.webhookSecret })
}
