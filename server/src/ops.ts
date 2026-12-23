// Delivery of card operations (credit / block / unblock) from the cloud to
// the readers. main.ts registers a publisher; routes call emitCardOp() after
// persisting an op. Delivery is at-least-once: the reader confirms with an
// `opack` message and only then is the op marked delivered. Offline readers
// catch up when they next publish a status heartbeat (flushPendingOps in
// main.ts).
import { store } from './store'

export type CardOpRow = {
  id: string
  cardUid: string
  kind: 'credit' | 'block' | 'unblock'
  points: number
}

type Publisher = (op: CardOpRow) => void | Promise<void>

let publisher: Publisher | null = null

export function setOpPublisher(fn: Publisher): void {
  publisher = fn
}

export function cmdPayloadForOp(op: CardOpRow): Record<string, unknown> {
  if (op.kind === 'credit') {
    return { op: 'credit', uid: op.cardUid, points: Number(op.points), id: op.id }
  }
  return { op: op.kind, uid: op.cardUid, id: op.id }
}

export async function emitCardOp(op: CardOpRow): Promise<void> {
  if (!publisher) return
  try {
    await publisher(op)
  } catch {
    // stays pending; readers pick it up on their next heartbeat
  }
}

export async function pendingOpsForReader(): Promise<CardOpRow[]> {
  const rows = await store.listPendingOps(50)
  return rows.map((r: any) => ({
    id: String(r.id),
    cardUid: String(r.cardUid),
    kind: String(r.kind) as CardOpRow['kind'],
    points: Number(r.points ?? 0),
  }))
}
