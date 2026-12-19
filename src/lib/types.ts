/* ==========================================================================
   kwestNFC protocol types — mirrors the firmware's BLE data contract.
   Source of truth: firmware/kwestnfc/main/sync/ble_link.c
   ========================================================================== */

/* ---------- Roles -------------------------------------------------------- */
export type Role = 'admin' | 'vendor' | 'user'

export interface SessionUser {
  uid: string
  name: string
  role: Role
  token: string
  expiresAt: number
}

/* ---------- BLE characteristics ----------------------------------------- */
export const BLE = {
  service: '51b70001-6d3a-4a19-9f5c-1c2b3d4e5f60',
  recs: '51b70002-6d3a-4a19-9f5c-1c2b3d4e5f60',
  cmd: '51b70003-6d3a-4a19-9f5c-1c2b3d4e5f60',
  stat: '51b70004-6d3a-4a19-9f5c-1c2b3d4e5f60',
  grid: '51b70005-6d3a-4a19-9f5c-1c2b3d4e5f60',
} as const

/* ---------- Status (read from the stat characteristic) ------------------- */
export interface ReaderStatus {
  terminal: string
  pending: number
  grid: number
  online: boolean
  tx: number
  esc: number
  esc_code: string
  esc_uid: string
  /* last tap outcome (monotonic counter + result) */
  tap_n?: number
  last?: string
  last_uid?: string
}

/* ---------- Queue record (read from the recs characteristic) ------------- */
export interface ReaderRecord {
  seq: number
  uid: string
  pts: number
  sq: number
  dom: string
  ts: number
}

/* ---------- Price grid --------------------------------------------------- */
export interface GridItem {
  item: string
  points: number
}

export interface PriceGrid {
  ver: number
  ttl?: number
  domain?: number
  items: GridItem[]
}

/* ---------- Commands (write JSON to the cmd characteristic) -------------- */
export type ReaderCommand =
  | { op: 'ack'; seq: number[] }
  | { op: 'grid'; grid: PriceGrid }
  | { op: 'select'; item: string; points: number }
  | { op: 'credit'; uid: string; points: number }
  | { op: 'esc_clear' }
  | { op: 'issue'; pts?: number; type?: number }
  | { op: 'block'; uid: string }
  | { op: 'unblock'; uid: string }
  | { op: 'wifi'; ssid: string; pass: string }

/* ---------- Local tap outcome ------------------------------------------- */
export type TapOutcome =
  | { kind: 'issued'; points: number; seq: number }
  | { kind: 'debited'; item: string; price: number; balance: number; seq: number }
  | { kind: 'credited'; points: number; balance: number; seq: number }
  | { kind: 'blocked'; reason: string }
  | { kind: 'locked'; uid: string }
  | { kind: 'crc'; uid: string }
  | { kind: 'error'; message: string }

/* ---------- Backend DTOs ------------------------------------------------- */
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
