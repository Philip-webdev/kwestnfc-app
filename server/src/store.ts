import { prisma } from './db'
import type { CardRecord, ReaderRecord, TxRecord } from '../src/types-shared'

const nowSec = () => Math.floor(Date.now() / 1000)

const TERMINAL = process.env.KWN_TERMINAL_ID || 'kwestnfc-READER'

// Reader ledger domains that represent a sale / charge at a merchant reader.
// Credits (CRD), enrolment (ISSUE) and rejected taps are NOT sales: they are
// cardholder/admin movements and must never show up in a vendor's activity.
export const SALE_TYPES = ['TRP', 'FOD', 'debit']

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
        createdAt: nowSec(),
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
      ts: nowSec(),
    }
    // tx rows are append-only; create via prisma model mapping not yet
    // wired, so we record the issue locally by pushing into the card only.
    void tx
    return [toCard(card)]
  },

  async debit(uid: string, price: number, item: string): Promise<TxRecord[]> {
    // Atomic compare-and-set: the balance check and the decrement happen in
    // one statement, so two concurrent charges can never both pass.
    const res = await prisma.card.updateMany({
      where: { uid, status: 'active', points: { gte: price } },
      data: { points: { decrement: price }, balance: { decrement: price }, lastSeen: nowSec() },
    })
    if (res.count === 0) {
      const card = await prisma.card.findFirst({ where: { uid } })
      if (!card) throw new Error('card_not_found')
      if (card.status !== 'active') throw new Error('card_blocked')
      throw new Error('insufficient_balance')
    }
    const card = await prisma.card.findFirst({ where: { uid } })
    const newBalance = Number(card?.points ?? 0)
    const t = await (prisma as any).tx.create({
      data: { uid, type: 'debit', points: price, balance: newBalance, seq: 1, terminal: TERMINAL, ts: nowSec() },
    })
    return [t]
  },

  async credit(uid: string, points: number): Promise<TxRecord[]> {
    const res = await prisma.card.updateMany({
      where: { uid },
      data: { points: { increment: points }, balance: { increment: points }, lastSeen: nowSec() },
    })
    if (res.count === 0) throw new Error('card_not_found')
    const card = await prisma.card.findFirst({ where: { uid } })
    const newBalance = Number(card?.points ?? 0)
    const t = await (prisma as any).tx.create({
      data: { uid, type: 'credit', points, balance: newBalance, seq: 1, terminal: TERMINAL, ts: nowSec() },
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
    // Keep the server-side Card mirror in step with the reader ledger:
    // debits (TRP/FOD/debit) subtract, credits (CRD) add, anything else
    // just touches. The record insert and the mirror move happen in ONE
    // transaction: if the mirror write fails, the record rolls back too and
    // a re-sync can retry it - otherwise dedupe would treat it as handled
    // and the delta would be lost forever (which is how a mirror once
    // drifted to -700). The mirror move is a floored absolute write
    // (GREATEST(0, ...)), so the balance can never go below zero no matter
    // what order records arrive in.
    const isDebit = SALE_TYPES.includes(input.type) || input.type === 'TRP' || input.type === 'FOD'
    const delta = isDebit ? -input.points : input.type === 'CRD' ? input.points : 0

    const row = await prisma.$transaction(async (tx) => {
      const r = await (tx as any).tx.create({ data: input })
      if (delta !== 0) {
        const updated = await tx.$executeRaw`
          UPDATE "Card"
             SET points = GREATEST(0, points + ${delta}),
                 balance = GREATEST(0, balance + ${delta}),
                 "lastSeen" = ${input.ts},
                 seq = ${input.seq}
           WHERE uid = ${input.uid}`
        if (updated > 0) return r
      } else {
        const touched = await tx.card.updateMany({
          where: { uid: input.uid },
          data: { lastSeen: input.ts, seq: input.seq },
        })
        if (touched.count > 0) return r
      }
      // First sight of this card on the server: create the row (never below
      // zero), same as before.
      await tx.card.create({
        data: {
          uid: input.uid,
          points: Math.max(0, delta),
          balance: Math.max(0, delta),
          status: 'active',
          seq: input.seq,
          lastSeen: input.ts,
          createdAt: input.ts || nowSec(),
        },
      })
      return r
    })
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
  // Cards enrolled on the reader exist only on the card, so the first claim
  // creates the server-side row.
  async claimCard(uid: string, userUid: string): Promise<CardRecord | null> {
    const card = await prisma.card.findFirst({ where: { uid } })
    if (!card) {
      const created = await prisma.card.create({
        data: {
          uid, userUid, points: 0, balance: 0, status: 'active',
          seq: 0, createdAt: Math.floor(Date.now() / 1000),
        },
      })
      return toCard(created)
    }
    if (card.userUid && card.userUid !== userUid) return null
    const updated = await prisma.card.update({ where: { id: card.id }, data: { userUid } })
    return toCard(updated)
  },

  async cardsForUser(userUid: string): Promise<CardRecord[]> {
    const rows = await prisma.card.findMany({ where: { userUid } })
    return rows.map(toCard)
  },

  // Cards that have transacted at a vendor's reader(s). Vendor view only:
  // no userUid / owner info, and only cards the vendor actually saw.
  async cardsForVendor(vendorId: string): Promise<CardRecord[]> {
    const terms = await (prisma as any).terminal.findMany({ where: { vendorId }, select: { terminalId: true } })
    const ids = terms.map((t: any) => String(t.terminalId))
    const txWhere = ids.length
      ? { AND: [{ type: { in: SALE_TYPES } }, { OR: [{ vendorId }, { terminal: { in: ids } }] }] }
      : { AND: [{ type: { in: SALE_TYPES } }, { vendorId }] }
    const rows = await (prisma as any).tx.findMany({ where: txWhere, select: { uid: true } })
    const uids: string[] = Array.from(new Set(rows.map((r: any) => String(r.uid))))
    if (!uids.length) return []
    const cards = await prisma.card.findMany({ where: { uid: { in: uids } } })
    return cards.map((c: any) => ({
      uid: String(c.uid),
      points: Number(c.points ?? 0),
      seq: Number(c.seq ?? 0),
      status: String(c.status || 'active') as 'active' | 'blocked',
      userUid: null,
      lastSeen: c.lastSeen ? Number(c.lastSeen) : null,
      createdAt: 0,
    }))
  },

  async listTxs(filter?: { vendorId?: string; uids?: string[]; saleOnly?: boolean }): Promise<ReaderRecord[]> {
    const where: Record<string, unknown> = {}
    if (filter?.vendorId) {
      // Vendor scope: only their readers (records ingested before the
      // terminal was claimed may carry no vendorId) AND only sale domains.
      const terms = await (prisma as any).terminal.findMany({ where: { vendorId: filter.vendorId }, select: { terminalId: true } })
      const ids = terms.map((t: any) => String(t.terminalId))
      const scope = ids.length
        ? { OR: [{ vendorId: filter.vendorId }, { terminal: { in: ids } }] }
        : { vendorId: filter.vendorId }
      if (filter.saleOnly) {
        where.AND = [scope, { type: { in: SALE_TYPES } }]
      } else {
        Object.assign(where, scope)
      }
    } else if (filter?.saleOnly) {
      where.type = { in: SALE_TYPES }
    }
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

  // ---- top-up requests --------------------------------------------------
  async createTopUp(input: { userId: string; cardUid: string; points: number }): Promise<any> {
    return (prisma as any).topUpRequest.create({ data: input })
  },

  async listTopUps(filter?: { userId?: string; status?: string }): Promise<any[]> {
    const where: Record<string, unknown> = {}
    if (filter?.userId) where.userId = filter.userId
    if (filter?.status) where.status = filter.status
    return (prisma as any).topUpRequest.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100 })
  },

  async getTopUp(id: string): Promise<any | null> {
    return (prisma as any).topUpRequest.findUnique({ where: { id } })
  },

  async decideTopUp(id: string, approved: boolean, adminId: string): Promise<any> {
    return (prisma as any).topUpRequest.update({
      where: { id },
      data: {
        status: approved ? 'approved' : 'rejected',
        decidedBy: adminId,
        decidedAt: new Date(),
      },
    })
  },

  // ---- vendor earnings (from the ledger) --------------------------------
  // Sales only: CRD (top-ups) and ISSUE (enrolment) are never earnings.
  // For a vendor, credited is always 0: what the admin credited to cards is
  // not the vendor's business. Admin gets the platform-wide picture.
  async earnings(vendorId?: string): Promise<{ taps: number; earned: number; credited: number }> {
    let where: Record<string, unknown> = {}
    if (vendorId) {
      // Records ingested before the terminal was claimed carry no vendorId,
      // so match on the vendor's terminals as well.
      const terms = await (prisma as any).terminal.findMany({ where: { vendorId }, select: { terminalId: true } })
      const ids = terms.map((t: any) => String(t.terminalId))
      const scope = ids.length
        ? { OR: [{ vendorId }, { terminal: { in: ids } }] }
        : { vendorId }
      where = { AND: [scope, { type: { in: SALE_TYPES } }] }
    }
    const rows = await (prisma as any).tx.findMany({ where, select: { type: true, points: true } })
    let earned = 0
    let credited = 0
    let sales = 0
    for (const r of rows) {
      if (SALE_TYPES.includes(r.type)) { earned += Number(r.points); sales++ }
      else if (!vendorId && r.type === 'CRD') credited += Number(r.points)
    }
    return { taps: sales, earned, credited }
  },

  // ---- card op outbox (cloud -> reader) ----------------------------------
  // Credits travel as ops because the card itself is the source of truth:
  // the points only exist once the reader applies them on that card's tap
  // and the resulting CRD record reaches the server ledger.
  async createCardOp(input: { cardUid: string; kind: 'credit' | 'block' | 'unblock'; points?: number; source?: string; createdBy?: string }): Promise<any> {
    const op = await (prisma as any).cardOp.create({
      data: {
        cardUid: input.cardUid,
        kind: input.kind,
        points: input.kind === 'credit' ? Math.max(0, Number(input.points ?? 0)) : 0,
        status: 'pending',
        source: input.source ?? null,
        createdBy: input.createdBy ?? null,
      },
    })
    if (input.kind === 'block') {
      // Server-side card mirror reflects the freeze immediately; the reader
      // still needs the op to block taps locally.
      const card = await prisma.card.findFirst({ where: { uid: input.cardUid } })
      if (card) await prisma.card.update({ where: { id: card.id }, data: { status: 'blocked' } })
    } else if (input.kind === 'unblock') {
      const card = await prisma.card.findFirst({ where: { uid: input.cardUid } })
      if (card) await prisma.card.update({ where: { id: card.id }, data: { status: 'active' } })
    }
    return op
  },

  async listPendingOps(limit = 50): Promise<any[]> {
    return (prisma as any).cardOp.findMany({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, take: limit })
  },

  async ackOps(ids: string[]): Promise<number> {
    if (!ids.length) return 0
    const res = await (prisma as any).cardOp.updateMany({
      where: { id: { in: ids }, status: 'pending' },
      data: { status: 'delivered', deliveredAt: new Date() },
    })
    return Number(res.count ?? 0)
  },

  async listTerminals(): Promise<string[]> {
    const rows = await (prisma as any).terminal.findMany({ select: { terminalId: true } })
    return rows.map((t: any) => String(t.terminalId))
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
