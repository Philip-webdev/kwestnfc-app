import { Router } from 'express'
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import { signToken, verifyToken, hasPermission, Role, User } from './rbac'
import { store } from './store'
import { readerSync } from './reader'
import { emitCardOp } from './ops'
import { prisma } from './db'

const JWT_SECRET = process.env.KWN_JWT_SECRET || 'kwestnfc-dev-secret-change-me'

// Idempotency for offline sync is persisted in the SyncOp table (localId is
// unique), so it survives restarts and multiple instances.

const SESSION_MS = 8 * 60 * 60 * 1000

// ---- password helpers (scrypt, no extra dependencies) ---------------------
function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(pw, salt, 32).toString('hex')
  return `${salt}:${hash}`
}

function verifyPassword(pw: string, stored: string | null | undefined): boolean {
  if (!stored || !stored.includes(':')) return false
  const [salt, hash] = stored.split(':')
  const test = scryptSync(pw, salt, 32)
  const expected = Buffer.from(hash, 'hex')
  return expected.length === test.length && timingSafeEqual(expected, test)
}

function sessionToken(u: { id: string; name: string; role: string }): string {
  const user: User = {
    uid: u.id, name: u.name, role: u.role as Role, token: '',
    expiresAt: Date.now() + SESSION_MS,
  }
  return signToken(user, JWT_SECRET)
}

// First admin is seeded from env (or a dev default) when no admin exists.
async function ensureAdmin(): Promise<void> {
  const existing = await (prisma as any).user.findFirst({ where: { role: 'admin' } })
  if (existing) return
  const email = (process.env.KWN_ADMIN_EMAIL || 'admin@kwestpay.local').toLowerCase()
  const pass = process.env.KWN_ADMIN_PASS || 'admin1234'
  await (prisma as any).user.create({
    data: { email, name: 'Kwest Admin', role: 'admin', passwordHash: hashPassword(pass) },
  })
  // eslint-disable-next-line no-console
  console.log(`[auth] seeded admin ${email}`)
}

export function createRoutes(): Router {
  const router = Router()

  router.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body ?? {}
    if (!email || !password) return res.status(400).json({ ok: false, error: 'bad_request' })
    try {
      await ensureAdmin()
      const u = await (prisma as any).user.findUnique({ where: { email: String(email).toLowerCase().trim() } })
      if (!u || !verifyPassword(String(password), u.passwordHash)) {
        return res.status(401).json({ ok: false, error: 'invalid_credentials' })
      }
      const token = sessionToken(u)
      return res.json({ token, user: { uid: u.id, name: u.name, role: u.role } })
    } catch (e) {
      return res.status(500).json({ ok: false, error: 'auth_failed' })
    }
  })

  // Self-service registration for users and vendors (admins are seeded only).
  router.post('/api/auth/register', async (req, res) => {
    const { email, password, name, role } = req.body ?? {}
    const r: Role = role === 'vendor' ? 'vendor' : 'user'
    if (!email || !password || String(password).length < 6) {
      return res.status(400).json({ ok: false, error: 'bad_request' })
    }
    try {
      const clean = String(email).toLowerCase().trim()
      const exists = await (prisma as any).user.findUnique({ where: { email: clean } })
      if (exists) return res.status(409).json({ ok: false, error: 'exists' })
      const u = await (prisma as any).user.create({
        data: {
          email: clean,
          name: String(name || clean).slice(0, 120),
          role: r,
          passwordHash: hashPassword(String(password)),
        },
      })
      const token = sessionToken(u)
      return res.json({ token, user: { uid: u.id, name: u.name, role: u.role } })
    } catch (e) {
      return res.status(500).json({ ok: false, error: 'register_failed' })
    }
  })

  router.post('/api/auth/logout', (req, res) => {
    res.json({ ok: true })
  })

  router.get('/api/me', (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    return res.json({ user })
  })

  router.get('/api/session', (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.json({ user: null })
    return res.json({ user })
  })

  router.get('/api/cards', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:view') && !hasPermission(user.role, 'report:view')) {
      return res.status(403).json({ ok: false, error: 'forbidden' })
    }
    // A user only sees the card(s) linked to their account; a vendor only
    // sees cards that transacted at their own reader(s); admin sees all.
    if (user.role === 'user') {
      return res.json({ cards: await store.cardsForUser(user.uid) })
    }
    if (user.role === 'vendor') {
      return res.json({ cards: await store.cardsForVendor(user.uid) })
    }
    return res.json({ cards: await store.listCards() })
  })

  // Link a card to the signed-in user account.
  router.post('/api/cards/claim', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:view')) {
      return res.status(403).json({ ok: false, error: 'forbidden' })
    }
    const { uid } = req.body ?? {}
    if (!uid) return res.status(400).json({ ok: false, error: 'bad_request' })
    const card = await store.claimCard(String(uid), user.uid)
    if (!card) return res.status(404).json({ ok: false, error: 'not_found_or_taken' })
    return res.json({ ok: true, card })
  })

  // ---- top-up requests ---------------------------------------------------
  // A user asks to top up their card; an admin approves, which applies the
  // credit to the server ledger (the reader command is sent by the admin app).
  router.post('/api/topup/request', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:view')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const { cardUid, points } = req.body ?? {}
    const pts = Number(points)
    if (!cardUid || !pts || pts <= 0) return res.status(400).json({ ok: false, error: 'bad_request' })
    const card = await store.getCard(String(cardUid))
    if (!card) return res.status(404).json({ ok: false, error: 'card_not_found' })
    if (user.role === 'user' && card.userUid !== user.uid) {
      return res.status(403).json({ ok: false, error: 'not_your_card' })
    }
    const row = await store.createTopUp({ userId: user.uid, cardUid: String(cardUid), points: pts })
    return res.json({ ok: true, request: row })
  })

  router.get('/api/topup/requests', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    const rows = user.role === 'admin'
      ? await store.listTopUps({ status: 'pending' })
      : await store.listTopUps({ userId: user.uid })
    return res.json({ requests: rows })
  })

  router.post('/api/topup/decide', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:credit')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const { id, approve } = req.body ?? {}
    const row = await store.getTopUp(String(id))
    if (!row || row.status !== 'pending') return res.status(400).json({ ok: false, error: 'not_pending' })
    let op: any = null
    if (approve) {
      // The card is the source of truth: queue a credit op for the reader
      // instead of adding points to the server mirror. The points appear
      // only when that card is next tapped and the CRD record syncs back.
      op = await store.createCardOp({
        cardUid: row.cardUid,
        kind: 'credit',
        points: row.points,
        source: 'topup_request',
        createdBy: user.uid,
      })
      await emitCardOp({ id: String(op.id), cardUid: String(op.cardUid), kind: 'credit', points: Number(op.points) })
    }
    await store.decideTopUp(String(id), !!approve, user.uid)
    return res.json({ ok: true, op })
  })

  // ---- earnings summary --------------------------------------------------
  router.get('/api/vendor/summary', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (user.role === 'vendor') return res.json(await store.earnings(user.uid))
    if (user.role === 'admin') return res.json(await store.earnings())
    return res.json({ taps: 0, earned: 0, credited: 0 })
  })

  router.post('/api/cards', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:issue') && !hasPermission(user.role, 'card:debit')) {
      return res.status(403).json({ ok: false, error: 'forbidden' })
    }
    const { uid, points, cardType } = req.body ?? {}
    if (!uid || !points) return res.status(400).json({ ok: false, error: 'bad_request' })
    const cards = await store.issue(String(uid), Number(points), String(cardType || 'student') === 'admin' ? 'admin' : 'student')
    return res.json({ cards })
  })

  router.post('/api/cards/debit', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:debit')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const { uid, price, item } = req.body ?? {}
    if (!uid || !price) return res.status(400).json({ ok: false, error: 'bad_request' })
    const txs = await store.debit(String(uid), Number(price), String(item || 'trip'))
    return res.json({ txs })
  })

  router.post('/api/cards/credit', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:credit')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const { uid, points } = req.body ?? {}
    if (!uid || !points) return res.status(400).json({ ok: false, error: 'bad_request' })
    const pts = Number(points)
    if (pts <= 0) return res.status(400).json({ ok: false, error: 'bad_request' })
    // Queue a credit op; the reader applies it the next time that card is
    // tapped and the CRD record then updates the server ledger + mirror.
    const op = await store.createCardOp({
      cardUid: String(uid),
      kind: 'credit',
      points: pts,
      source: 'admin',
      createdBy: user.uid,
    })
    await emitCardOp({ id: String(op.id), cardUid: String(op.cardUid), kind: 'credit', points: Number(op.points) })
    return res.json({ ok: true, queued: true, op })
  })

  router.post('/api/cards/block', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:block') && !hasPermission(user.role, 'card:freeze')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const { uid } = req.body ?? {}
    if (!uid) return res.status(400).json({ ok: false, error: 'bad_request' })
    const card = await store.block(String(uid))
    // The status update alone only stops the server mirror; readers need the
    // op so the physical card is refused at every terminal.
    const op = await store.createCardOp({
      cardUid: String(uid), kind: 'block', source: user.role, createdBy: user.uid,
    })
    await emitCardOp({ id: String(op.id), cardUid: String(op.cardUid), kind: 'block', points: 0 })
    return res.json({ ok: true, card, op })
  })

  router.post('/api/cards/unblock', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:unblock') && !hasPermission(user.role, 'user:manage')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const { uid } = req.body ?? {}
    if (!uid) return res.status(400).json({ ok: false, error: 'bad_request' })
    const card = await store.unblock(String(uid))
    const op = await store.createCardOp({
      cardUid: String(uid), kind: 'unblock', source: user.role, createdBy: user.uid,
    })
    await emitCardOp({ id: String(op.id), cardUid: String(op.cardUid), kind: 'unblock', points: 0 })
    return res.json({ ok: true, card, op })
  })

  // ---- card op outbox delivery (admin app as a BLE bridge) ----------------
  // Pending cloud->reader ops. The admin app pulls these when connected to
  // a reader over BLE, forwards them as BLE commands, then acks the ids.
  router.get('/api/cards/ops/pending', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:credit')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const rows = await store.listPendingOps(50)
    return res.json({ ops: rows.map((r: any) => ({
      id: String(r.id), cardUid: String(r.cardUid), kind: String(r.kind),
      points: Number(r.points ?? 0), createdAt: r.createdAt,
    })) })
  })

  router.post('/api/cards/ops/ack', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:credit')) return res.status(403).json({ ok: false, error: 'forbidden' })
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: any) => String(x)) : []
    const n = await store.ackOps(ids)
    return res.json({ ok: true, acked: n })
  })

  router.get('/api/cards/:uid', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    const card = await store.getCard(String(req.params.uid))
    // A user may only read a card linked to their own account.
    if (card && user.role === 'user' && card.userUid !== user.uid) {
      return res.status(403).json({ ok: false, error: 'forbidden' })
    }
    return res.json({ card })
  })

  router.get('/api/reader/status', (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    const online = process.env.KWN_NET_ONLINE !== 'false'
    const last = readerSync.getState()
    return res.json({
      terminal: process.env.KWN_TERMINAL_ID || 'kwestnfc-READER',
      pending: 0,
      grid: 1,
      online,
      tx: 0,
      esc: 0,
      esc_code: '',
      esc_uid: '',
      readerState: last,
    })
  })

  router.get('/api/reader/sync', (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    const last = readerSync.getState()
    return res.json({ reader: last })
  })

  router.get('/api/reader/records', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    // Scope: admin sees every terminal; a vendor sees their own readers;
    // a user sees the transactions of the card(s) they claimed.
    if (user.role === 'admin') {
      return res.json({ records: await store.listTxs() })
    }
    if (user.role === 'vendor') {
      // Vendor activity is sales only: credits (CRD), enrolments (ISSUE) and
      // rejected taps belong to the cardholder/admin, never the merchant.
      return res.json({ records: await store.listTxs({ vendorId: user.uid, saleOnly: true }) })
    }
    const mine = await store.cardsForUser(user.uid)
    if (!mine.length) return res.json({ records: [] })
    return res.json({ records: await store.listTxs({ uids: mine.map((c) => c.uid) }) })
  })

  // Ingest tap records received from the reader over BLE. The app posts them
  // here as soon as they are persisted locally, then acks the reader.
  router.post('/api/reader/records', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    if (!hasPermission(user.role, 'card:view') && !hasPermission(user.role, 'report:view')) {
      return res.status(403).json({ ok: false, error: 'forbidden' })
    }
    const items = Array.isArray(req.body?.records) ? req.body.records : []
    let saved = 0
    for (const r of items) {
      try {
        const terminalId = String(r?.terminal ?? process.env.KWN_TERMINAL_ID ?? 'kwestnfc-READER')
        // Resolve the reader's owner. A vendor auto-claims a new reader the
        // first time it is used; a vendor can never write records for another
        // vendor's reader.
        let owner = await store.getTerminal(terminalId)
        if (!owner) {
          if (user.role === 'vendor' || user.role === 'admin') {
            owner = await store.claimTerminal(terminalId, user.uid)
          }
        } else if (user.role === 'vendor' && owner.vendorId !== user.uid) {
          throw new Error('terminal_not_yours')
        }
        const out = await store.recordTx({
          uid: String(r?.uid ?? ''),
          type: String(r?.dom ?? r?.type ?? 'tap'),
          points: Number(r?.pts ?? r?.points ?? 0),
          balance: Number(r?.balance ?? r?.sq ?? 0),
          seq: Number(r?.seq ?? 0),
          // the reader that produced the record, so multiple terminals stay distinct
          terminal: terminalId,
          vendorId: owner?.vendorId ?? null,
          ts: Number(r?.ts ?? 0) || Math.floor(Date.now() / 1000),
        })
        if (out) saved++
      } catch {
        // skip malformed record, keep the batch going
      }
    }
    return res.json({ ok: true, saved })
  })

  router.post('/api/reader/command', (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    const { op } = req.body ?? {}
    if (op === 'wifi') {
      // store creds in env-level store for later net_sync use
      return res.json({ ok: true })
    }
    if (op === 'esc_clear') {
      return res.json({ ok: true })
    }
    return res.json({ ok: true, op })
  })

  // Offline-first sync: applies a batch of writes queued in the browser's
  // IndexedDB while the device was offline. Body:
  //   [{ localId, op: 'POST', uid, payload: { ...original request body } }]
  // Each entry is applied exactly once and reported back by localId.
  router.post('/api/sync/pending', async (req, res) => {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const user = verifyToken(token, JWT_SECRET)
    if (!user) return res.status(401).json({ ok: false })
    const items = Array.isArray(req.body) ? req.body : []
    const processed: Array<{ localId: string; ok: boolean; error?: string }> = []
    for (const it of items) {
      const localId = String(it?.localId ?? '')
      const payload = it?.payload ?? {}
      const uid = String(payload?.uid ?? it?.uid ?? '')
      try {
        if (!uid) throw new Error('missing_uid')
        // idempotency: skip writes whose exact localId was already applied
        // (persisted in Postgres, survives restarts and multiple instances)
        if (localId) {
          const done = await (prisma as any).syncOp.findUnique({ where: { localId } })
          if (done) {
            processed.push({ localId, ok: true })
            continue
          }
        }
        // dispatch on the original request path recorded as op/path
        const path = String(it?.path ?? it?.op ?? '')
        if (path.includes('/debit')) {
          if (!hasPermission(user.role, 'card:debit')) throw new Error('forbidden')
          await store.debit(uid, Number(payload.price), String(payload.item ?? 'trip'))
        } else if (path.includes('/credit')) {
          if (!hasPermission(user.role, 'card:credit')) throw new Error('forbidden')
          await store.credit(uid, Number(payload.points))
        } else if (path.includes('/block')) {
          if (!hasPermission(user.role, 'card:block') && !hasPermission(user.role, 'card:freeze')) throw new Error('forbidden')
          await store.block(uid)
        } else if (path.includes('/unblock')) {
          if (!hasPermission(user.role, 'card:unblock') && !hasPermission(user.role, 'user:manage')) throw new Error('forbidden')
          await store.unblock(uid)
        } else {
          throw new Error('unknown_op')
        }
        if (localId) {
          try {
            await (prisma as any).syncOp.create({ data: { localId } })
          } catch {
            // unique violation = a concurrent request already applied it
          }
        }
        processed.push({ localId, ok: true })
      } catch (e) {
        processed.push({ localId, ok: false, error: e instanceof Error ? e.message : 'failed' })
      }
    }
    return res.json({ ok: true, processed })
  })

  return router
}

export function createApp() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const express = require('express')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const cors = require('cors')
  const app = express()
  app.use(cors())
  app.use(express.json({ limit: '64kb' }))
  app.use(createRoutes())
  app.get('/health', (_req: any, res: any) => res.json({ ok: true }))
  return app
}
