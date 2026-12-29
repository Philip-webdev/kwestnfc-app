// KoraPay online top-ups.
//
// Flow: the app asks the backend to initialize a charge -> Kora returns a
// checkout URL the customer opens -> Kora calls our webhook (or the app
// polls GET /api/payments/:reference) -> we verify the reference with Kora
// -> the Payment row flips pending -> success exactly once -> a credit
// CardOp is queued for the reader (same outbox as admin top-ups). The
// points only land on the card when it is next tapped.
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import { store } from './store'
import { emitCardOp } from './ops'
import { prisma } from './db'

const KORA_BASE = process.env.KORA_BASE_URL || 'https://api.korapay.com/merchant'

const secretKey = () => process.env.KORA_SECRET_KEY || ''

// Points per naira. Default 1:1 (1 point = 1 naira), overridable via env.
export const POINT_RATE = Math.max(1, Number(process.env.KWN_POINT_RATE_NGN || 1))

export const MIN_TOPUP_POINTS = 100

export function amountForPoints(points: number): number {
  return Math.ceil(points / POINT_RATE)
}

export function newReference(): string {
  return `KWN${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`
}

async function koraFetch(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${KORA_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secretKey()}`,
      ...(init?.headers ?? {}),
    },
  })
  const body = await res.json().catch(() => null)
  return { ok: res.ok, status: res.status, body }
}

// POST /api/v1/charges/initialize -> { reference, checkout_url }
export async function initializeCharge(input: {
  amountNgn: number
  reference: string
  customer: { email: string; name?: string }
  narration?: string
  redirectUrl?: string
  notificationUrl?: string
  metadata?: Record<string, string>
}): Promise<{ checkoutUrl: string }> {
  const { ok, body } = await koraFetch('/api/v1/charges/initialize', {
    method: 'POST',
    body: JSON.stringify({
      amount: input.amountNgn,
      currency: 'NGN',
      reference: input.reference,
      narration: input.narration || 'KwestPay card top-up',
      redirect_url: input.redirectUrl,
      notification_url: input.notificationUrl,
      metadata: input.metadata,
      customer: input.customer,
    }),
  })
  const checkoutUrl = body?.data?.checkout_url
  if (!ok || body?.status !== true || !checkoutUrl) {
    const detail = body?.data ? ` ${JSON.stringify(body.data)}` : ''
    throw new Error(`${String(body?.message || 'kora_init_failed')}${detail}`)
  }
  return { checkoutUrl: String(checkoutUrl) }
}

// GET /api/v1/charges/:reference -> charge status from Kora itself.
export async function queryCharge(reference: string): Promise<'success' | 'failed' | 'processing' | 'unknown'> {
  try {
    const { ok, status, body } = await koraFetch(`/api/v1/charges/${encodeURIComponent(reference)}`)
    if (!ok || status === 404) return 'unknown'
    const s = String(body?.data?.status ?? '').toLowerCase()
    if (s === 'success' || s === 'successful' || s === 'completed') return 'success'
    if (s === 'failed' || s === 'abandoned' || s === 'cancelled' || s === 'expired') return 'failed'
    return 'processing'
  } catch {
    return 'processing'
  }
}

// Kora signs ONLY the `data` object of the webhook payload with HMAC-SHA256
// using the secret key (header x-korapay-signature).
export function verifySignature(data: unknown, signature: string | string[] | undefined): boolean {
  const sig = Array.isArray(signature) ? signature[0] : signature
  if (!sig || !secretKey() || data === undefined || data === null) return false
  const expected = createHmac('sha256', secretKey()).update(JSON.stringify(data)).digest('hex')
  const ba = Buffer.from(expected, 'utf8')
  const bb = Buffer.from(sig, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export type PaymentRecord = {
  id: string
  reference: string
  userId: string
  cardUid: string
  points: number
  amountNgn: number
  status: string
  createdAt: Date | string | null
  paidAt: Date | string | null
}

function toPayment(r: any): PaymentRecord {
  return {
    id: String(r.id),
    reference: String(r.reference),
    userId: String(r.userId),
    cardUid: String(r.cardUid),
    points: Number(r.points ?? 0),
    amountNgn: Number(r.amountNgn ?? 0),
    status: String(r.status ?? 'pending'),
    createdAt: r.createdAt ?? null,
    paidAt: r.paidAt ?? null,
  }
}

// Flip pending -> success exactly once, then queue the credit op. Safe to
// call concurrently (webhook + user poll): only the first caller creates
// the CardOp.
export async function finalizePayment(reference: string, success: boolean): Promise<PaymentRecord | null> {
  const p = await prisma.payment.findUnique({ where: { reference } })
  if (!p) return null
  if (p.status !== 'pending') return toPayment(p)

  if (!success) {
    await prisma.payment.updateMany({
      where: { reference, status: 'pending' },
      data: { status: 'failed' },
    })
    const failed = await prisma.payment.findUnique({ where: { reference } })
    return failed ? toPayment(failed) : null
  }

  const flipped = await prisma.payment.updateMany({
    where: { reference, status: 'pending' },
    data: { status: 'success', paidAt: new Date() },
  })
  if (flipped.count === 0) {
    // a concurrent webhook already finalized it
    const again = await prisma.payment.findUnique({ where: { reference } })
    return again ? toPayment(again) : null
  }

  try {
    const op = await store.createCardOp({
      cardUid: String(p.cardUid),
      kind: 'credit',
      points: Number(p.points),
      source: 'online_payment',
      createdBy: String(p.userId),
    })
    await emitCardOp({
      id: String(op.id),
      cardUid: String(op.cardUid),
      kind: 'credit',
      points: Number(op.points),
    })
    await prisma.payment.update({ where: { id: p.id }, data: { cardOpId: String(op.id) } })
  } catch {
    // Payment stays success; the credit op is retried manually if the outbox
    // write failed - never re-run finalize (status is already success).
  }

  const done = await prisma.payment.findUnique({ where: { reference } })
  return done ? toPayment(done) : null
}

export async function getPayment(reference: string): Promise<PaymentRecord | null> {
  const p = await prisma.payment.findUnique({ where: { reference } })
  return p ? toPayment(p) : null
}

export async function listPayments(userId?: string): Promise<PaymentRecord[]> {
  const rows = await prisma.payment.findMany({
    where: userId ? { userId } : {},
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return rows.map(toPayment)
}

export async function createPayment(input: {
  userId: string
  cardUid: string
  points: number
}): Promise<PaymentRecord> {
  const row = await prisma.payment.create({
    data: {
      reference: newReference(),
      userId: input.userId,
      cardUid: input.cardUid,
      points: input.points,
      amountNgn: amountForPoints(input.points),
      status: 'pending',
    },
  })
  return toPayment(row)
}

export async function markPaymentFailed(reference: string): Promise<void> {
  await prisma.payment.updateMany({
    where: { reference, status: 'pending' },
    data: { status: 'failed' },
  })
}

// Kora validates customer.email strictly and rejects reserved TLDs like the
// .local addresses we use internally - map those to a plausible domain.
export function koraEmail(raw: unknown): string {
  const s = String(raw ?? '').trim()
  const looksValid = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(s)
  if (looksValid && !/\.(local|test|localhost|invalid|example)$/i.test(s)) return s
  const local = (s.split('@')[0] || '').replace(/[^A-Za-z0-9._-]/g, '') || 'customer'
  return `${local}@kwestpay.com`
}

// Base URL the customer returns to after checkout (?reference=...).
export function appBaseUrl(): string {
  return (process.env.KWN_APP_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
}
