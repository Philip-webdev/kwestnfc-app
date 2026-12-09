/* Minimal IndexedDB wrapper using the 'idb' library.
   Keeps a small local store for pending API writes so the app can keep working
   when the network is down, then sync them when the connection returns.
   All functions are async and return Promises. Browser-only. */
import {openDB} from 'idb'

const DB_NAME = 'kwestpay-db'
const DB_VERSION = 2 // v2: creates the object stores (v1 was created without them)
let dbPromise: Promise<any> | null = null

export async function _ensureDb(): Promise<any> {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB not available')
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending')
        if (!db.objectStoreNames.contains('status')) db.createObjectStore('status')
      },
    })
  }
  return dbPromise
}

// store a pending API write (debit/credit/block etc.)
export async function storePending(op: string, uid: string, payload: any): Promise<string> {
  const db = await _ensureDb()
  const tx = db.transaction('pending', 'readwrite')
  const store = tx.objectStore('pending')
  const key = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `p-${Date.now()}-${Math.random().toString(36).slice(2)}`
  await store.put({ op, uid, payload, ts: Date.now() }, key)
  await tx.done
  return key
}

// get all pending records (used by auto‑sync)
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

// clear all pending records
export async function clearAllPending(): Promise<void> {
  const db = await _ensureDb()
  const tx = db.transaction('pending', 'readwrite')
  await tx.objectStore('pending').clear()
  await tx.done
}

// set the online flag and last‑sync timestamp (used by auto‑sync)
export async function setOnline(online: boolean, lastSync?: number): Promise<void> {
  const db = await _ensureDb()
  const tx = db.transaction('status', 'readwrite')
  await tx.objectStore('status').put({ online, lastSync: lastSync ?? Date.now() }, 'state')
  await tx.done
}

// get the online flag and last‑sync timestamp
export async function getStatus(): Promise<{ online: boolean; lastSync: number }> {
  const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : false
  const db = await _ensureDb()
  const tx = db.transaction('status', 'readonly')
  const r = await tx.objectStore('status').get('state')
  await tx.done
  return r ? { online: r.online, lastSync: r.lastSync } : { online: isOnline, lastSync: Date.now() }
}
