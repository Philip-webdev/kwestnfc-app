import { prisma } from './db'
import type { CardRecord, ReaderRecord, TxRecord } from '../src/types-shared'

const TERMINAL = process.env.KWN_TERMINAL_ID || 'kwestnfc-READER'

function toCard(r: any): CardRecord {
  return {
    uid: String(r.uid),
    points: Number(r.points ?? r.balance ?? 0),
    seq: Number(r.seq ?? 0),
    status: String(r.status || 'active') as 'active' | 'blocked',
    userUid: r.userUid ? String(r.userUid) : null,
    lastSeen: r.lastSeen ? Number(r.lastSeen) : null,
    createdAt: Number(r.createdAt || 0),
  }
}

export const store = {
  async listCards(): Promise<CardRecord[]> {
    const rows = await prisma.card.findMany({ orderBy: { seq: 'desc' } })
    return rows.map(toCard)
  },

  async getCard(uid: string): Promise<CardRecord | null> {
    const r = await prisma.card.findFirst({ where: { uid } })
    return r ? toCard(r) : null
  },

  async issue(uid: string, points: number, cardType: 'student' | 'admin'): Promise<CardRecord[]> {
    const card = await prisma.card.create({
      data: {
        uid,
        points,
        balance: points,
        status: 'active',
        seq: 1,
        createdAt: Date.now(),
      },
    })
    const tx: TxRecord = {
      id: `tx-${Date.now()}`,
      uid,
      type: 'issue',
      points,
      balance: points,
      seq: 1,
      terminal: TERMINAL,
      ts: Date.now(),
    }
    // tx rows are append-only; create via prisma model mapping not yet
    // wired, so we record the issue locally by pushing into the card only.
    void tx
    return [toCard(card)]
  },

  async debit(uid: string, price: number, item: string): Promise<TxRecord[]> {
    const card = await prisma.card.findFirst({ where: { uid } })
    if (!card) throw new Error('card_not_found')
    if (card.status !== 'active') throw new Error('card_blocked')
    const balance = card.points
    const newBalance = balance - price
    if (newBalance < 0) throw new Error('insufficient_balance')

    const updated = await prisma.card.update({
      where: { uid },
      data: { points: newBalance, balance: newBalance, seq: 1, lastSeen: Date.now() },
    })
    const tx: TxRecord = {
      id: `tx-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      uid,
      type: 'debit',
      points: price,
      balance: newBalance,
      seq: 1,
      terminal: TERMINAL,
      ts: Date.now(),
    }
    void updated
    // persist tx via the model if a Tx delegate is available; the runtime
    // model is defined in Prisma schema so this stays typed.
    const t = await (prisma as any).tx.create({
      data: { uid, type: 'debit', points: price, balance: newBalance, seq: 1, terminal: TERMINAL, ts: Date.now() },
    })
    return [t]
  },

  async credit(uid: string, points: number): Promise<TxRecord[]> {
    const card = await prisma.card.findFirst({ where: { uid } })
    if (!card) throw new Error('card_not_found')
    const newBalance = card.points + points
    const updated = await prisma.card.update({
      where: { uid },
      data: { points: newBalance, balance: newBalance, seq: 1, lastSeen: Date.now() },
    })
    void updated
    const t = await (prisma as any).tx.create({
      data: { uid, type: 'credit', points, balance: newBalance, seq: 1, terminal: TERMINAL, ts: Date.now() },
    })
    return [t]
  },

  // Persist one tap record coming from the reader. Deduplicated by
  // (uid, seq) so a record replayed by the app is stored once.
  async recordTx(input: {
    uid: string; type: string; points: number; balance: number;
    seq: number; terminal: string; vendorId?: string | null; ts: number;
  }): Promise<TxRecord | null> {
    const existing = await (prisma as any).tx.findFirst({
      where: { terminal: input.terminal, uid: input.uid, seq: input.seq },
    })
    if (existing) return null
    const row = await (prisma as any).tx.create({ data: input })
    return {
      id: String(row.id),
      uid: String(row.uid),
      type: String(row.type) as TxRecord['type'],
      points: Number(row.points),
      balance: Number(row.balance),
      seq: Number(row.seq),
      terminal: String(row.terminal),
      ts: Number(row.ts),
    }
  },

  // Terminal (reader) ownership: a reader belongs to the vendor who set it up.
  async getTerminal(terminalId: string): Promise<{ terminalId: string; vendorId: string } | null> {
    return (prisma as any).terminal.findUnique({ where: { terminalId } })
  },

  async claimTerminal(terminalId: string, vendorId: string): Promise<{ terminalId: string; vendorId: string }> {
    return (prisma as any).terminal.create({ data: { terminalId, vendorId } })
  },

  // A user links their card to their account; the card keeps the owner id.
  async claimCard(uid: string, userUid: string): Promise<CardRecord | null> {
    const card = await prisma.card.findFirst({ where: { uid } })
    if (!card) return null
    if (card.userUid && card.userUid !== userUid) return null
    const updated = await prisma.card.update({ where: { id: card.id }, data: { userUid } })
    return toCard(updated)
  },

  async cardsForUser(userUid: string): Promise<CardRecord[]> {
    const rows = await prisma.card.findMany({ where: { userUid } })
    return rows.map(toCard)
  },

  async listTxs(filter?: { vendorId?: string; uids?: string[] }): Promise<ReaderRecord[]> {
    const where: Record<string, unknown> = {}
    if (filter?.vendorId) where.vendorId = filter.vendorId
    if (filter?.uids) where.uid = { in: filter.uids }
    const rows = await (prisma as any).tx.findMany({ where, orderBy: { ts: 'desc' }, take: 200 })
    return rows.map((r: any) => ({
      id: String(r.id),
      uid: String(r.uid),
      type: String(r.type),
      points: Number(r.points),
      balance: Number(r.balance),
      seq: Number(r.seq),
      terminal: String(r.terminal),
      ts: Number(r.ts),
    })) as ReaderRecord[]
  },

  async block(uid: string): Promise<CardRecord | null> {
    const card = await prisma.card.findFirst({ where: { uid } })
    if (!card) throw new Error('card_not_found')
    const updated = await prisma.card.update({ where: { id: card.id }, data: { status: 'blocked' } })
    return toCard(updated)
  },

  async unblock(uid: string): Promise<CardRecord | null> {
    const card = await prisma.card.findFirst({ where: { uid } })
    if (!card) throw new Error('card_not_found')
    const updated = await prisma.card.update({ where: { id: card.id }, data: { status: 'active' } })
    return toCard(updated)
  },
}
