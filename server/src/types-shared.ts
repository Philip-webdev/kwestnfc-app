/* Shared DTOs between the backend and the web app.
 * Mirrors src/lib/types.ts in kwestnfc-app (kept in sync manually). */

export interface ReaderRecord {
  seq: number
  uid: string
  pts: number
  sq: number
  dom: string
  ts: number
}

export interface CardRecord {
  uid: string
  points: number
  seq: number
  status: 'active' | 'blocked'
  userUid: string | null
  lastSeen: number | null
  createdAt: number
}

export interface TxRecord {
  id: string
  uid: string
  type: 'issue' | 'debit' | 'credit'
  points: number
  balance: number
  seq: number
  terminal: string
  ts: number
}
