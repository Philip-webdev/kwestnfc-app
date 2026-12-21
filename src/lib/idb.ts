/* Minimal IndexedDB wrapper using the 'idb' library.
   Stores:
   - pending: offline API writes (debit/credit/block) awaiting sync
   - status:  last online flag / sync timestamp
   - records: tap records received from the reader over BLE, kept until the
              backend has accepted them (then acked to the reader)
   All functions are async and return Promises. Browser-only. */
import {openDB} from 'idb'

const DB_NAME = 'kwestpay-db'
const DB_VERSION = 4 // v4: adds the tap-event store
let dbPromise: Promise<any> | null = null

export async function _ensureDb(): Promise<any> {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB not available')
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending')
        if (!db.objectStoreNames.contains('status')) db.createObjectStore('status')
        if (!db.objectStoreNames.contains('records')) db.createObjectStore('records')
        if (!db.objectStoreNames.contains('events')) db.createObjectStore('events')
      },
    })
  }
  return dbPromise
}

// ---------------------------------------------------------------------------
// pending writes (debit/credit/block)

export async function storePending(op: string, uid: string, payload: any): Promise<string> {
  const db = await _ensureDb()
  const tx = db.transaction('pending', 'readwrite')
  const store = tx.objectStore('pending')
  const key = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `p-${Date.now()}-${Math.random().toString(36).slice(2)}`
  await store.put({ op, uid, payload, ts: Date.now() }, key)
  await tx.done
  return key
}

export async function getAllPending(): Promise<Array<{ key: string; record: { op: string; uid: string; payload: any; ts: number } }>> {
  const db = await _ensureDb()
  const tx = db.transaction('pending', 'readonly')
  const store = tx.objectStore('pending')
  const keys = await store.getAllKeys()
  const out: Array<{ key: string; record: { op: string; uid: string; payload: any; ts: number } }> = []
  for (const key of keys) {
    const record = await store.get(key)
    if (record) out.push({ key: String(key), record })
  }
  await tx.done
  return out
}

export async function clearAllPending(): Promise<void> {
  const db = await _ensureDb()
  const tx = db.transaction('pending', 'readwrite')
  await tx.objectStore('pending').clear()
  await tx.done
}

// Keep the local copy but flag it as delivered (local copies are never
// deleted – they are the device's durable log).
export async function markPendingSynced(keys: string[]): Promise<void> {
  if (!keys.length) return
  const db = await _ensureDb()
  const tx = db.transaction('pending', 'readwrite')
  const store = tx.objectStore('pending')
  for (const k of keys) {
    const rec = await store.get(k)
    if (rec) await store.put({ ...rec, synced: true }, k)
  }
  await tx.done
}

// ---------------------------------------------------------------------------
// status

export async function setOnline(online: boolean, lastSync?: number): Promise<void> {
  const db = await _ensureDb()
  const tx = db.transaction('status', 'readwrite')
  await tx.objectStore('status').put({ online, lastSync: lastSync ?? Date.now() }, 'state')
  await tx.done
}

export async function getStatus(): Promise<{ online: boolean; lastSync: number }> {
  const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : false
  const db = await _ensureDb()
  const tx = db.transaction('status', 'readonly')
  const r = await tx.objectStore('status').get('state')
  await tx.done
  return r ? { online: r.online, lastSync: r.lastSync } : { online: isOnline, lastSync: Date.now() }
}

// ---------------------------------------------------------------------------
// reader records (tap data) – kept until the backend accepts them

export type StoredReaderRecord = {
  terminal?: string
  seq?: number
  uid?: string
  pts?: number
  sq?: number
  dom?: string
  ts?: number
}

export async function saveReaderRecord(rec: StoredReaderRecord): Promise<string> {
  const db = await _ensureDb()
  const tx = db.transaction('records', 'readwrite')
  const key = `${rec.terminal ?? 't'}-${rec.uid ?? 'u'}-${rec.seq ?? 0}`
  await tx.objectStore('records').put({ rec, synced: false }, key)
  await tx.done
  return key
}

export async function listReaderRecords(): Promise<Array<{ key: string; rec: StoredReaderRecord; synced: boolean }>> {
  const db = await _ensureDb()
  const tx = db.transaction('records', 'readonly')
  const store = tx.objectStore('records')
  const keys = await store.getAllKeys()
  const out: Array<{ key: string; rec: StoredReaderRecord; synced: boolean }> = []
  for (const key of keys) {
    const v = await store.get(key)
    if (!v) continue
    // legacy values stored the record directly
    const rec = v.rec ?? v
    out.push({ key: String(key), rec, synced: !!v.synced })
  }
  await tx.done
  return out
}

// Mark records as delivered to the backend while keeping them locally.
export async function markReaderRecordsSynced(keys: string[]): Promise<void> {
  if (!keys.length) return
  const db = await _ensureDb()
  const tx = db.transaction('records', 'readwrite')
  const store = tx.objectStore('records')
  for (const k of keys) {
    const v = await store.get(k)
    if (!v) continue
    const rec = v.rec ?? v
    await store.put({ rec, synced: true }, k)
  }
  await tx.done
}

export async function deleteReaderRecords(keys: string[]): Promise<void> {
  if (!keys.length) return
  const db = await _ensureDb()
  const tx = db.transaction('records', 'readwrite')
  const store = tx.objectStore('records')
  for (const k of keys) await store.delete(k)
  await tx.done
}

// ---------------------------------------------------------------------------
// tap events – one per tap outcome (OK, INSUFFICIENT, ...), kept locally so
// the activity table is a persistent list, not just the latest entry

export type StoredTapEvent = { n: number; uid: string; result: string; ts: number }

export async function saveTapEvent(ev: StoredTapEvent): Promise<void> {
  const db = await _ensureDb()
  const tx = db.transaction('events', 'readwrite')
  await tx.objectStore('events').put(ev, `tap-${ev.n}`)
  await tx.done
}

export async function listTapEvents(): Promise<StoredTapEvent[]> {
  const db = await _ensureDb()
  const tx = db.transaction('events', 'readonly')
  const store = tx.objectStore('events')
  const keys = await store.getAllKeys()
  const out: StoredTapEvent[] = []
  for (const key of keys) {
    const ev = await store.get(key)
    if (ev) out.push(ev)
  }
  await tx.done
  return out.sort((a, b) => b.n - a.n)
}
