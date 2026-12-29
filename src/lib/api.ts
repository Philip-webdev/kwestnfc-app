/* Backend API client — the Node.js backend (server/) is the source of truth
 * for RBAC, card registry, transactions and MQTT fan-out. The browser talks to
 * it over HTTP; BLE stays browser-native (Web Bluetooth) for local reads.
 * The client now supports an "offline‑first" mode: writes are first cached in
 * IndexedDB (via the helpers in lib/idb.ts) and then automatically sent to the
 * server when the network returns.
 * ========================================================================== */

import type { CardRecord, ReaderRecord, ReaderStatus, Role, SessionUser, TxRecord } from './types'

// ---------------------------------------------------------------------------
// API base URL – prefer the env var, fallback to localhost for local dev.
const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? 'http://localhost:8787'

// ---------------------------------------------------------------------------
// Token management (localStorage) ------------------------------------------------
const TOKEN_KEY = 'kwn_api_token'

export function getApiToken(): string | null {
  if (typeof window === 'undefined') return null
  try { return localStorage.getItem(TOKEN_KEY) } catch { return null }
}
export function setApiToken(token: string | null) {
  if (typeof window === 'undefined') return
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {}
}

// ---------------------------------------------------------------------------
// Low‑level fetch wrapper – adds auth header if a token is present.
async function rawFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getApiToken()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string> ?? {}),
  }
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(`${API_BASE}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body,
  })
  const text = await res.text()
  let body: unknown = null
  try { body = text ? JSON.parse(text) : null } catch {}
  if (!res.ok) throw new Error(`${res.status} ${text || ''}`)
  return (body ?? {}) as T
}

// ---------------------------------------------------------------------------
// ----------  Offline‑first write helper  ------------------------------------
// Writes are first cached in IndexedDB (via storePending in lib/idb.ts) and then
// pushed to the server when the network returns.
// The *body* may be a plain object or a pre‑serialized string; the helper will
// stringify it if needed.
// The *init* parameter may contain extra properties (e.g. offlineTag) – we accept
 // any init and pull what we need.

import { storePending, getAllPending, markPendingSynced, setOnline, getStatus, listReaderRecords, markReaderRecordsSynced } from './idb'

// stringify a body value (object → JSON string, string → as‑is)
function stringifyBody(body: any): string | undefined {
  return typeof body === 'string' ? body : JSON.stringify(body)
}

// cached write: store locally, then attempt the network call.
export async function apiWrite(
  endpoint: string,
  init: any
): Promise<{ localId: string; ok: boolean }> {
  const localId = crypto.randomUUID()
  // 1️⃣ Cache the request locally first. `op` holds the endpoint path so the
  // server-side sync route knows which operation to replay.
  const body = init?.body
  await storePending(endpoint, (body?.uid ?? '') as string, body)
  // 2️⃣ Try the network – body is stringified for the fetch call
  try {
    const res = await rawFetch<{ ok: boolean }>(endpoint, {
      method: init?.method ?? 'POST',
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      body: body ? stringifyBody(body) : undefined,
    })
    return { localId, ok: res.ok }
  } catch {
    // network down – we already have a local record; the auto‑sync will retry
    return { localId, ok: false }
  }
}

// ---------------------------------------------------------------------------
// ----------  Auto‑sync helper  ---------------------------------------------
// Runs in a background interval.  When the browser reports `navigator.onLine`
// and at least `MIN_ONLINE_SECONDS` have passed since the last successful
// sync, it fetches all pending records from IndexedDB and posts them to
// `/api/sync/pending` on the backend.  On success the local records are
// removed.

const MIN_ONLINE_SECONDS = 10 // wait a few seconds of stable connectivity

let autoSyncInterval: NodeJS.Timeout | null = null
let syncInFlight = false // guard against double‑starts

function isOnlineNow(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : false
}

async function doAutoSync(force = false): Promise<void> {
  if (syncInFlight) return
  if (!isOnlineNow()) return

  if (!force) {
    const status = await getStatus()
    // optional extra guard: make sure we've been online for MIN_ONLINE_SECONDS
    const timeSinceLast = (Date.now() - status.lastSync) / 1000
    if (timeSinceLast < MIN_ONLINE_SECONDS) return
  }

  syncInFlight = true
  try {
    // fetch all not-yet-delivered rows from IndexedDB
    const pending = (await getAllPending()).filter((p) => !(p.record as any).synced)
    if (pending.length === 0) {
      // nothing to do – just update the "last sync" timestamp
      await setOnline(true, Date.now())
      return
    }

    // build a single payload with all pending writes
    const payload = pending.map((p) => ({
      localId: p.key,
      op: p.record.op,
      uid: p.record.uid,
      payload: p.record.payload, // may be a string or object, will be stringified below
    }))

    // POST to the backend sync endpoint
    const res = await rawFetch<{ processed: Array<{ localId: string; ok: boolean }> }>(
      '/api/sync/pending',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    )

    // Keep local copies: mark the delivered ones as synced, leave the rest
    // for the next attempt (nothing is ever deleted from the local log).
    if (res?.processed?.length) {
      const okIds = res.processed.filter((x) => x.ok).map((x) => x.localId)
      await markPendingSynced(okIds)
    }

    // update last‑sync timestamp
    await setOnline(true, Date.now())
  } catch (err) {
    console.error('Auto‑sync failed', err)
    // keep the status offline – the next interval will try again
    await setOnline(false, Date.now())
  } finally {
    syncInFlight = false
  }
}

// ---------------------------------------------------------------------------
// Public API – start/stop the auto‑sync timer

export function startAutoSync(intervalMs = 30_000): void {
  if (autoSyncInterval) clearInterval(autoSyncInterval)
  autoSyncInterval = setInterval(doAutoSync, intervalMs)
  // run immediately once so the UI isn’t stale
  doAutoSync().catch(() => {})
}

export function stopAutoSync(): void {
  if (autoSyncInterval) {
    clearInterval(autoSyncInterval)
    autoSyncInterval = null
  }
}

// Manual sync – ignores the min-interval guard. Returns the number of pending
// writes still left in the local queue after the attempt (0 = all synced).
export async function syncNow(): Promise<number> {
  await doAutoSync(true)
  const left = await getAllPending()
  return left.length
}

// Push reader tap records (persisted in IndexedDB) to the backend. Only when
// the backend confirms are the records deleted locally – the caller may then
// ack their seqs to the reader so its flash queue can be purged. Throws when
// the backend is unreachable; records stay stored.
export async function flushReaderRecords(): Promise<{ synced: number; seqs: number[] }> {
  const stored = (await listReaderRecords()).filter((s) => !s.synced)
  if (!stored.length) return { synced: 0, seqs: [] }
  const res = await rawFetch<{ ok: boolean; saved: number }>('/api/reader/records', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ records: stored.map((s) => s.rec) }),
  })
  if (!res?.ok) return { synced: 0, seqs: [] }
  // Keep the local copy as the device's durable log – just flag it delivered.
  await markReaderRecordsSynced(stored.map((s) => s.key))
  const seqs = stored.map((s) => Number(s.rec.seq ?? 0)).filter((n) => n > 0)
  return { synced: stored.length, seqs }
}

// ---------------------------------------------------------------------------
// ----------  Exported API objects  -------------------------------------------

export class ApiError extends Error {
  status: number
  body: unknown
  constructor(status: number, body: unknown, msg?: string) {
    super(msg ?? `HTTP ${status}`)
    this.status = status
    this.body = body
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Export the ready‑made API client (cards, reader, session, etc.)

export const api = {
  // -----------------------------------------------------------------------
  // Session / auth
  // -----------------------------------------------------------------------
  session: () => rawFetch<SessionUser | null>('/api/session'),

  login: async (email: string, password: string) => {
    const res = await rawFetch<{ token: string; user: SessionUser }>(
      '/api/auth/login',
      { method: 'POST', body: JSON.stringify({ email, password }) }
    )
    if (res?.token) setApiToken(res.token)
    return res
  },

  register: async (input: { name: string; email: string; password: string; role: 'user' | 'vendor' }) => {
    const res = await rawFetch<{ token: string; user: SessionUser }>(
      '/api/auth/register',
      { method: 'POST', body: JSON.stringify(input) }
    )
    if (res?.token) setApiToken(res.token)
    return res
  },

  logout: async () => {
    try { await rawFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }) } finally {
      setApiToken(null)
    }
  },

  me: () => rawFetch<SessionUser>('/api/me'),

  // -----------------------------------------------------------------------
  // Cards
  // -----------------------------------------------------------------------
  cards: {
    getAll: () => rawFetch<{ cards: CardRecord[] }>('/api/cards'),
    get: (uid: string) => rawFetch<CardRecord>(`/api/cards/${uid}`),
    issue: (uid: string, points: number, cardType: 'student' | 'admin') =>
      rawFetch<{ cards: CardRecord[] }>('/api/cards', {
        method: 'POST',
        body: JSON.stringify({ uid, points, cardType }),
      }),
    // offline‑first debit – caches locally, then syncs later
    debit: (uid: string, price: number, item: string) =>
      apiWrite('/api/cards/debit', { method: 'POST', body: { uid, price, item } }),
    // offline‑first credit
    credit: (uid: string, points: number) =>
      apiWrite('/api/cards/credit', { method: 'POST', body: { uid, points } }),
    // offline‑first block / freeze
    claim: (uid: string) =>
      rawFetch<{ ok: boolean; card: CardRecord }>('/api/cards/claim', {
        method: 'POST',
        body: JSON.stringify({ uid }),
      }),
    block: (uid: string) =>
      apiWrite('/api/cards/block', { method: 'POST', body: { uid } }),
    unblock: (uid: string) =>
      apiWrite('/api/cards/unblock', { method: 'POST', body: { uid } }),
    // cloud→reader op outbox (top-ups / block / unblock)
    opsPending: () =>
      rawFetch<{ ops: Array<{ id: string; cardUid: string; kind: string; points: number }> }>('/api/cards/ops/pending'),
    opsAck: (ids: string[]) =>
      rawFetch<{ ok: boolean; acked: number }>('/api/cards/ops/ack', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
  },

  // -----------------------------------------------------------------------
  // Reader (BLE / Web Bluetooth status & records)
  // -----------------------------------------------------------------------
  reader: {
    status: () => rawFetch<ReaderStatus>('/api/reader/status'),
    records: () => rawFetch<{ records: ReaderRecord[] }>('/api/reader/records'),
    // command forwarding – used by the BLE bridge or direct GATT write
    command: (body: Record<string, unknown>) =>
      rawFetch<{ ok: boolean }>('/api/reader/command', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    // ... other reader helpers (select, credit, wifi, escClear) can be added here
  },

  // -----------------------------------------------------------------------
  // Top-up requests (user asks, admin approves)
  // -----------------------------------------------------------------------
  topup: {
    request: (cardUid: string, points: number) =>
      rawFetch<{ ok: boolean; request: any }>('/api/topup/request', {
        method: 'POST',
        body: JSON.stringify({ cardUid, points }),
      }),
    list: () => rawFetch<{ requests: any[] }>('/api/topup/requests'),
    decide: (id: string, approve: boolean) =>
      rawFetch<{ ok: boolean }>('/api/topup/decide', {
        method: 'POST',
        body: JSON.stringify({ id, approve }),
      }),
  },

  // -----------------------------------------------------------------------
  // Online top-ups (KoraPay checkout)
  // -----------------------------------------------------------------------
  payments: {
    init: (cardUid: string, points: number) =>
      rawFetch<{ ok: boolean; reference: string; checkoutUrl: string; amountNgn: number; points: number }>(
        '/api/payments/init',
        { method: 'POST', body: JSON.stringify({ cardUid, points }) },
      ),
    get: (reference: string) =>
      rawFetch<{ ok: boolean; payment: { reference: string; status: string; points: number; amountNgn: number; cardUid: string } }>(
        `/api/payments/${encodeURIComponent(reference)}`,
      ),
    list: () => rawFetch<{ payments: any[] }>('/api/payments'),
  },

  vendor: {
    summary: () => rawFetch<{ taps: number; earned: number; credited: number }>('/api/vendor/summary'),
  },

  // -----------------------------------------------------------------------
  // Auto‑sync control
  // -----------------------------------------------------------------------
  startAutoSync: (intervalMs = 30_000) => startAutoSync(intervalMs),
  stopAutoSync: () => stopAutoSync(),
}

// ---------------------------------------------------------------------------
// Initialise IndexedDB and status record when the module is first imported.
// Guarded: this module is also evaluated during server-side rendering, where
// IndexedDB does not exist.
if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
  ;(async () => {
    try {
      // ensure the status row exists
      const status = await getStatus()
      if (!status.online) await setOnline(false, Date.now())
    } catch {
      // storage unavailable (private mode / quota) – offline cache is best effort
    }
  })()
}