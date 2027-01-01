import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ble } from '../lib/ble'
import { api, apiWrite, ApiError, flushReaderRecords, startAutoSync, stopAutoSync, syncNow } from '../lib/api'
import { listReaderRecords, saveReaderRecord, listTapEvents, saveTapEvent } from '../lib/idb'
import { can, currentUser, isAdmin, isUser, isVendor, logout as authLogout } from '../lib/auth'
import type { CardRecord, ReaderStatus, Role, SessionUser } from '../lib/types'

const ICONS: Record<string, string> = {
  brand: 'M3 3h7L3 10z M14 3h7L3 21v-7z M13 14l8 7h-9l-4-4',
  home: 'm3 3 9-7 9 7v11h-6v-7H9v7H3z',
  card: 'M3 5h18v14H3z M3 9h18 M7 15h4',
  receipt: 'M5 3h14v18l-3-2-4 2-4-2-3 2z M8 8h8 M8 12h8 M8 16h4',
  user: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-3a8 5 0 0 1 16 0v3',
  support: 'M4 13V10a8 8 0 0 1 16 0v7a4 4 0 0 1-4 4h-3 M3 12h4v7H3z M17 12h4v7h-4z',
  bell: 'M5 17h14l-2-4V9a5 5 0 0 0-10 0v4z M10 21h4',
  chevron: 'm9 5 7 7-7 7',
  arrow: 'M4 12h16 m-6-6 6 6-6 6',
  plus: 'M12 5v14 M5 12h14',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2',
  spark: 'm12 3 3 6 6 3-6 3-3 6-3-6-6-3 6-3z',
  close: 'm6 6 12 12 M6 18 18 6',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12 M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  check: 'm5 12 4 4L19 6',
  nfc: 'M5 8.5A6.5 6.5 0 0 1 11.5 15 M5 5a10 10 0 0 1 10 10 M5 12a3 3 0 0 1 3 3 M5 15h.01',
  shield: 'M12 2 4 5v6c0 5.5 3.8 10.7 8 12 4.2-1.3 8-6.5 8-12z',
  lock: 'M7 11V7a5 5 0 0 1 10 0v4 M5 11h14v10H5z',
}

function Icon({ name, className = 'icon', style }: { name: string; className?: string; style?: React.CSSProperties }) {
  return (
    <svg viewBox="0 0 24 24" className={className} style={style} aria-hidden="true">
      <path d={ICONS[name] || ICONS.card} />
    </svg>
  )
}

type NavId = 'home' | 'cards' | 'activity' | 'account'
type ModalId = 'issue' | 'debit' | 'credit' | 'reader' | 'freeze' | 'topup' | 'topups' | null

type AnyRecord = {
  id?: string
  seq?: number
  uid?: string
  pts?: number
  points?: number
  dom?: string
  type?: string
  balance?: number
  ts?: number
}

function fmtPts(n: number) {
  return n.toLocaleString('en-NG')
}
function shortUid(uid: string) {
  if (!uid) return '—'
  return uid.length > 14 ? `${uid.slice(0, 8)}…${uid.slice(-4)}` : uid
}
function timeAgo(ts: number) {
  if (!ts) return '—'
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

// Reader ledger domains. Only sale domains belong to a vendor's activity;
// credits (CRD), enrolment (ISSUE) and rejected taps are cardholder/admin
// events and are hidden from vendor views (and filtered server-side too).
const SALE_TYPES = new Set(['TRP', 'FOD', 'debit'])
function recType(r: AnyRecord) {
  return String(r.type ?? r.dom ?? '')
}
function isSaleRecord(r: AnyRecord) {
  return SALE_TYPES.has(recType(r))
}
function typeLabel(t: string) {
  const map: Record<string, string> = {
    TRP: 'Charge', FOD: 'Food', debit: 'Charge',
    CRD: 'Top-up', credit: 'Top-up',
    ISSUE: 'Card issued', issue: 'Card issued',
  }
  return map[t] ?? (t || '—')
}

export default function HomePage() {
  const [user, setUser] = useState<SessionUser | null>(null)
  const [ready, setReady] = useState(false)
  const [activeNav, setActiveNav] = useState<NavId>('home')
  const [modal, setModal] = useState<ModalId>(null)
  const [bannerDismissed, setBannerDismissed] = useState(false)
  const [bleStatus, setBleStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected')
  const [reader, setReader] = useState<ReaderStatus | null>(null)
  const [cards, setCards] = useState<CardRecord[]>([])
  const [records, setRecords] = useState<AnyRecord[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [toast, setToast] = useState('')
  const [balanceHidden, setBalanceHidden] = useState(false)
  const [linkedCardUid, setLinkedCardUid] = useState('')
  const [isOnline, setIsOnline] = useState(true)

  const [issuePts, setIssuePts] = useState('5000')
  const [issueType, setIssueType] = useState<'student' | 'admin'>('student')
  const [creditUid, setCreditUid] = useState('')
  const [creditPts, setCreditPts] = useState('200')
  const [debitUid, setDebitUid] = useState('')
  const [debitItem, setDebitItem] = useState('trip')
  const [debitPrice, setDebitPrice] = useState('200')
  const [freezeUid, setFreezeUid] = useState('')
  const [linkInput, setLinkInput] = useState('')
  const [wifiSsid, setWifiSsid] = useState('')
  const [wifiPass, setWifiPass] = useState('')
  const [bleDebug, setBleDebug] = useState('')
  const [topupPoints, setTopupPoints] = useState('1000')
  const [topupRequests, setTopupRequests] = useState<any[]>([])
  const [payments, setPayments] = useState<any[]>([])
  const [paySession, setPaySession] = useState<{ reference: string; checkoutUrl: string; amountNgn: number; points: number } | null>(null)
  const [vendorSummary, setVendorSummary] = useState<{ taps: number; earned: number; credited: number } | null>(null)
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login')
  const [authName, setAuthName] = useState('')
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authRole, setAuthRole] = useState<'user' | 'vendor'>('user')
  const [splash, setSplash] = useState<'logo' | 'card' | 'out' | 'done'>('logo')

  const lastTapN = useRef(0)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showToast = useCallback((msg: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
    setToast(msg)
    toastTimer.current = setTimeout(() => setToast(''), 2600)
  }, [])
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current) }, [])

  /* Splash: phase 1 = solid green + logo, phase 2 = supercard screen, then fade out. */
  useEffect(() => {
    const t1 = setTimeout(() => setSplash('card'), 1300)
    const t2 = setTimeout(() => setSplash('out'), 3200)
    const t3 = setTimeout(() => setSplash('done'), 3750)
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3) }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const [cardsRes, recordsRes, statusRes] = await Promise.all([
        api.cards.getAll().catch(() => ({ cards: [] as CardRecord[] })),
        api.reader.records().catch(() => ({ records: [] as AnyRecord[] })),
        api.reader.status().catch(() => null),
      ])
      const nextCards = Array.isArray((cardsRes as any)?.cards) ? (cardsRes as any).cards : Array.isArray(cardsRes) ? (cardsRes as any) : []
      const nextRecords = Array.isArray((recordsRes as any)?.records) ? (recordsRes as any).records : Array.isArray(recordsRes) ? (recordsRes as any) : []
      setCards(nextCards)
      // Keep locally received BLE records: the backend may be offline or empty,
      // and a refresh must not wipe what the reader just reported.
      setRecords((prev) => {
        // keep everything sourced from the reader (BLE records and tap events)
        const local = prev.filter((r) => /^(ble-|tap-)/.test(String(r.id ?? '')))
        return [...local, ...nextRecords].slice(0, 300)
      })
      if (statusRes) setReader(statusRes as ReaderStatus)
      // If a card is linked, also fetch its latest balance directly (works for user role).
      const linked = typeof window !== 'undefined' ? localStorage.getItem(`kwn_card_${(currentUser()?.uid ?? '')}`) || linkedCardUid : linkedCardUid
      if (linked) {
        try {
          const one = await api.cards.get(linked)
          const card = (one as any)?.card ?? one
          if (card?.uid) {
            setCards((prev) => {
              const rest = prev.filter((c) => c.uid !== card.uid)
              return [card as CardRecord, ...rest]
            })
          }
        } catch { /* ignore */ }
      }
      // earnings summary + pending top-up requests (role-scoped by the backend)
      try { setVendorSummary(await api.vendor.summary()) } catch { /* offline */ }
      try { setTopupRequests((await api.topup.list()).requests ?? []) } catch { /* offline */ }
      try { setPayments((await api.payments.list()).payments ?? []) } catch { /* offline */ }
    } catch { /* local mode */ }
  }, [linkedCardUid])

  useEffect(() => {
    // Restore the session written by applySession (key mismatch with the
    // legacy lib/auth key used to log users out on every reload).
    let u: SessionUser | null = null
    try {
      const raw = localStorage.getItem('kwestpay_session')
      if (raw) {
        const parsed = JSON.parse(raw) as SessionUser
        if (parsed?.uid && parsed?.role) u = parsed
        else localStorage.removeItem('kwestpay_session')
      }
    } catch {}
    if (!u) u = currentUser()
    setUser(u)
    if (u) {
      try { setLinkedCardUid(localStorage.getItem(`kwn_card_${u.uid}`) || '') } catch {}
    }
    setReady(true)
    void refresh()
  }, [refresh])

  const toDisplayRecord = (r: any) => ({
    id: `ble-${r?.terminal ?? 't'}-${r?.uid ?? 'u'}-${r?.seq ?? 0}`,
    seq: r?.seq,
    uid: r?.uid,
    pts: r?.pts,
    points: r?.pts,
    dom: r?.dom,
    type: r?.dom,
    ts: (r?.ts ?? 0) * 1000 || Date.now(),
  })

  // Push persisted records to the backend, then ack the reader so it can
  // purge its flash queue. Safe when the backend is offline: records stay in
  // IndexedDB and are retried later.
  const flushRecords = useCallback(async () => {
    try {
      const { synced, seqs } = await flushReaderRecords()
      if (synced > 0 && ble.isConnected && seqs.length) {
        try { await ble.sendCommand({ op: 'ack', seq: seqs }) } catch { /* reader gone – retry next time */ }
      }
      return synced
    } catch {
      return 0
    }
  }, [])

  // Cloud→reader delivery over BLE: an admin app connected to the reader
  // acts as a bridge for pending top-up / block / unblock ops when the
  // reader has no Wi-Fi/MQTT path. Ack only what the reader accepted.
  const deliverPendingOps = useCallback(async () => {
    if (!ble.isConnected || !isAdmin(currentUser())) return
    try {
      const { ops } = await api.cards.opsPending()
      const sent: string[] = []
      for (const op of ops ?? []) {
        try {
          if (op.kind === 'credit') {
            await ble.sendCommand({ op: 'credit', uid: op.cardUid, points: op.points })
          } else if (op.kind === 'block' || op.kind === 'unblock') {
            await ble.sendCommand({ op: op.kind, uid: op.cardUid })
          }
          sent.push(op.id)
        } catch { /* reader busy – retry next cycle */ }
      }
      if (sent.length) {
        try { await api.cards.opsAck(sent) } catch { /* will resend; reader applies credits once */ }
      }
    } catch { /* offline */ }
  }, [])

  useEffect(() => {
    if (bleStatus !== 'connected' || !user || !isAdmin(user)) return
    void deliverPendingOps()
  }, [bleStatus, user, deliverPendingOps])

  useEffect(() => {
    const off = ble.onStatus((s) => {
      setReader(s); setBleStatus('connected')
      // append every tap outcome (OK, INSUFFICIENT, ...) to the activity table
      const n = Number(s.tap_n ?? 0)
      // the reader's counter restarts at 0 on reboot – reset our high-water
      // mark when it goes backwards
      if (n < lastTapN.current) lastTapN.current = 0
      if (n > lastTapN.current) {
        lastTapN.current = n
        const result = String(s.last ?? 'tap')
        const uid = String(s.last_uid ?? '')
        const ts = Date.now()
        const sig = `${n}-${uid}-${result}`
        setNotice(`Tap ${n}: ${result}`)
        void saveTapEvent({ n, uid, result, ts }).catch(() => {})
        setRecords((prev) => {
          // Deduplicate only against *recent* rows with the same signature:
          // the reader re-notifies the same tap, but its counter restarts on
          // reboot – an old row with the same number is a different tap.
          const dup = prev.some((p) =>
            String(p.id ?? '').startsWith(`tap-${sig}-`) &&
            Math.abs((p.ts ?? 0) - ts) < 90_000)
          if (dup) return prev
          return [{
            id: `tap-${sig}-${ts}`, seq: n, uid, dom: result, type: result, points: 0, ts,
          }, ...prev].slice(0, 300)
        })
      }
    })
    const offRec = ble.onRecords((raw: any) => {
      // tag the record with the reader that produced it (multi-terminal)
      const r = { terminal: reader?.terminal ?? ble.connectionMode ?? 'READER', ...raw }
      setNotice(`Record received: ${r?.dom ?? 'tap'} ${r?.pts ?? ''} pts (seq ${r?.seq ?? '?'})`)
      // Persist first – IndexedDB survives reloads and backend outages.
      void saveReaderRecord(r)
        .then(() => flushRecords())
        .catch(() => {})
      setRecords((prev) => {
        const rec = toDisplayRecord(r)
        // the reader re-notifies the newest record until it is acked
        if (prev.some((p) => p.id === rec.id)) return prev
        return [rec, ...prev].slice(0, 300)
      })
    })
    // Restore records saved in earlier sessions.
    void listReaderRecords().then((rows) => {
      if (!rows.length) return
      setRecords((prev) => {
        const known = new Set(prev.map((p) => p.id))
        const restored = rows.filter((r) => !known.has(`ble-${r.rec.terminal ?? 't'}-${r.rec.uid ?? 'u'}-${r.rec.seq ?? 0}`)).map((r) => toDisplayRecord(r.rec))
        return [...restored, ...prev].slice(0, 300)
      })
    }).catch(() => {})
    // Restore tap events (one row per tap) from earlier sessions.
    void listTapEvents().then((evs) => {
      if (!evs.length) return
      setRecords((prev) => {
        const known = new Set(prev.map((p) => p.id))
        const restored = evs
          .filter((e) => !known.has(`tap-${e.n}-${e.uid}-${e.result}-${e.ts}`))
          .map((e) => ({ id: `tap-${e.n}-${e.uid}-${e.result}-${e.ts}`, seq: e.n, uid: e.uid, dom: e.result, type: e.result, points: 0, ts: e.ts }))
        return [...prev, ...restored].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).slice(0, 300)
      })
    }).catch(() => {})
    return () => { off(); offRec() }
  }, [flushRecords])

  useEffect(() => {
    if (!user) return
    const t = window.setInterval(() => { void refresh(); void flushRecords(); void deliverPendingOps() }, 15000)
    return () => window.clearInterval(t)
  }, [user, refresh, flushRecords, deliverPendingOps])

  // online/offline detection for the badge
  useEffect(() => {
    setIsOnline(navigator.onLine)
    const on = () => setIsOnline(true)
    const off = () => setIsOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  // auto-sync pending local writes every 30s while signed in
  useEffect(() => {
    if (!user) return
    startAutoSync(30_000)
    return () => stopAutoSync()
  }, [user])

  const connectBle = async () => {
    setBleStatus('connecting')
    setError(null)
    try {
      await ble.connect('kwestnfc-READER')
      setBleStatus('connected')
      const mode = ble.connectionMode === 'bridge' ? 'local bridge' : 'Bluetooth'
      showToast(`Reader connected (${mode})`)
      void deliverPendingOps()
    } catch (e) {
      setBleStatus('disconnected')
      setError(e instanceof Error ? e.message : 'Could not connect to reader')
    }
  }
  const disconnectBle = async () => {
    try { await ble.disconnect() } catch {}
    setBleStatus('disconnected')
    showToast('Reader disconnected')
  }

  const applySession = (u: SessionUser, label: string) => {
    try { localStorage.setItem('kwestpay_session', JSON.stringify(u)) } catch {}
    setUser(u)
    try { setLinkedCardUid(localStorage.getItem(`kwn_card_${u.uid}`) || '') } catch {}
    setNotice(null)
    setActiveNav('home')
    showToast(label)
    void refresh()
  }

  const handleLogin = async () => {
    setError(null)
    if (!authEmail.trim() || !authPassword) { setError('Enter your email and password.'); return }
    try {
      const res = await api.login(authEmail.trim(), authPassword)
      if (res?.user) {
        applySession(res.user as SessionUser, `Signed in as ${res.user.name}`)
      }
    } catch (e: any) {
      setError(e?.message?.includes('401') ? 'Invalid email or password.' : 'Cannot sign in – check the connection or credentials.')
    }
  }

  const handleRegister = async () => {
    setError(null)
    if (!authEmail.trim() || !authPassword) { setError('Enter an email and a password (6+ characters).'); return }
    if (authPassword.length < 6) { setError('Password must be at least 6 characters.'); return }
    try {
      const res = await api.register({
        name: authName.trim() || authEmail.trim(),
        email: authEmail.trim(),
        password: authPassword,
        role: authRole,
      })
      if (res?.user) {
        applySession(res.user as SessionUser, `Account created – welcome, ${res.user.name}`)
      }
    } catch (e: any) {
      setError(e?.message?.includes('409') ? 'That email is already registered.' : 'Could not create the account – check the connection.')
    }
  }
  const onLogout = async () => {
    try { await api.logout() } catch {}
    try { localStorage.removeItem('kwn_api_token') } catch {}
    try { localStorage.removeItem('kwestpay_session') } catch {}
    authLogout()
    setUser(null)
    setActiveNav('home')
  }

  const totalBalance = useMemo(() => cards.reduce((s, c) => s + (Number(c.points) || 0), 0), [cards])
  const myCard = useMemo(() => {
    if (linkedCardUid) return cards.find((c) => c.uid.toLowerCase() === linkedCardUid.toLowerCase()) ?? { uid: linkedCardUid, points: 0, seq: 0, status: 'active' as const }
    return cards[0] ?? null
  }, [cards, linkedCardUid])
  // Role-scoped activity view:
  //   admin  – every record (sales, credits, enrolments, tap outcomes)
  //   vendor – sales (charge) records only – never CRD/ISSUE/other cards
  //   user   – only records for their linked card
  const visibleRecords = useMemo(() => {
    if (user?.role === 'vendor') return records.filter(isSaleRecord)
    if (user?.role === 'user') {
      const uid = linkedCardUid.toLowerCase()
      if (!uid) return []
      return records.filter((r) => String(r.uid ?? '').toLowerCase() === uid)
    }
    return records
  }, [records, user, linkedCardUid])
  const recent = useMemo(() => visibleRecords.slice(0, 6), [visibleRecords])
  const roleLabel = user ? (user.role === 'admin' ? 'Admin' : user.role === 'vendor' ? 'Vendor' : 'User') : ''

  const saveLinkedCard = async () => {
    const uid = linkInput.trim()
    if (!uid || !user) { setError('Enter your card UID.'); return }
    setError(null)
    let card: CardRecord | null = null
    try {
      // Claim the card for this account in the backend (owner check happens there).
      const res = await api.cards.claim(uid)
      card = res?.card ?? null
      showToast('Card linked to your account')
    } catch (e: any) {
      const msg = String(e?.message ?? '')
      if (msg.includes('404')) { setError('Card not found, or already linked to another account.'); return }
      if (msg.includes('403')) { setError('That card belongs to another account.'); return }
      // backend unreachable – keep it locally, link when online
      showToast('Saved locally – will link when online')
    }
    try { localStorage.setItem(`kwn_card_${user.uid}`, uid) } catch {}
    setLinkedCardUid(uid)
    setFreezeUid(uid)
    setLinkInput('')
    if (card?.uid) {
      setCards((prev) => [card as CardRecord, ...prev.filter((c) => c.uid !== card.uid)])
    }
    void refresh()
  }

  const unlinkCard = () => {
    if (!user) return
    try { localStorage.removeItem(`kwn_card_${user.uid}`) } catch {}
    setLinkedCardUid('')
    showToast('Card unlinked')
  }

  const doIssue = async () => {
    if (!user || !can(user, 'card:issue')) return
    setBusy(true); setError(null); setNotice(null)
    const pts = parseInt(issuePts, 10) || 5000
    const type = issueType === 'admin' ? 1 : 0
    try {
      if (ble.isConnected) {
        await ble.sendCommand({ op: 'issue', pts, type })
        setNotice(`Issue command sent. Tap a blank card (${pts} pts).`)
      } else {
        await api.cards.issue(`pending-${Date.now().toString(36)}`, pts, issueType)
        setNotice(`Card issued (${pts} pts).`)
      }
      setModal(null); await refresh()
    } catch (e) { setError(e instanceof Error ? e.message : 'Issue failed') } finally { setBusy(false) }
  }

  const doDebit = async () => {
    if (!user || !can(user, 'card:debit')) return
    setBusy(true); setError(null); setNotice(null)
    const price = parseInt(debitPrice, 10) || 200
    const item = debitItem || 'trip'
    const uid = debitUid.trim()

    try {
      if (ble.isConnected) {
        // Lock the price on the reader: the card is charged once, on tap,
        // and the tap record flows back over BLE. No separate backend debit
        // (that would double-charge).
        await ble.sendCommand({ op: 'select', item, points: price })
        setNotice(`Price set (${item}, ${price} pts). Tap card to charge.`)
      } else if (uid) {
        // No reader: queue the debit for the backend (offline-first).
        const { ok } = await apiWrite('/api/cards/debit', {
          method: 'POST',
          body: { uid, price, item },
        } as any)
        setNotice(ok ? `Charged ${price} pts.` : 'Queued offline – will sync when online.')
      } else {
        throw new Error('Connect reader or enter a card UID.')
      }
      setModal(null); await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Charge failed')
    } finally {
      setBusy(false)
    }
  }

  const doCredit = async () => {
    if (!user || !can(user, 'card:credit')) return
    const uid = creditUid.trim()
    if (!uid) { setError('Enter the card UID.'); return }
    setBusy(true); setError(null); setNotice(null)
    const pts = parseInt(creditPts, 10) || 200
    try {
      // The card's points live ON the card: queue a credit op on the server
      // (offline-first). The reader receives it over MQTT when online, or
      // from this app over BLE, and applies it the next time that specific
      // card is tapped. The CRD record then updates the server ledger.
      const { ok } = await apiWrite('/api/cards/credit', {
        method: 'POST',
        body: { uid, points: pts },
      } as any)

      if (ok && ble.isConnected) {
        await deliverPendingOps()
        setNotice(`Top-up queued for ${shortUid(uid)} (+${pts} pts). It applies the next time that card is tapped.`)
      } else if (ok) {
        setNotice(`Top-up queued (+${pts} pts for ${shortUid(uid)}). The reader will deliver it on its next sync.`)
      } else {
        setNotice('Saved locally – will sync when the server is reachable.')
      }
      setModal(null); await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Top-up failed')
    } finally {
      setBusy(false)
    }
  }

  const doFreeze = async () => {
    if (!user || !can(user, 'card:freeze')) return
    const uid = (freezeUid || myCard?.uid || linkedCardUid || '').trim()
    if (!uid) { setError('No card to freeze.'); return }
    setBusy(true); setError(null); setNotice(null)
    try {
      // Tell the reader too, so the physical card is blocked immediately.
      if (ble.isConnected) {
        await ble.sendCommand({ op: 'block', uid })
      }
      // Server copy (offline-first).
      const { ok } = await apiWrite('/api/cards/block', {
        method: 'POST',
        body: { uid },
      } as any)

      if (ok || ble.isConnected) {
        // update UI immediately so the user sees the freeze even before sync
        setCards((prev) => prev.map((c) => c.uid.toLowerCase() === uid.toLowerCase() ? { ...c, status: 'blocked' } : c))
        setNotice(`Card ${shortUid(uid)} frozen. Contact admin for a replacement.`)
      } else {
        setError('Could not freeze card – network unavailable; will try again when online')
      }
      setModal(null); await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not freeze card')
    } finally {
      setBusy(false)
    }
  }

  const doTopupRequest = async () => {
    const uid = (linkedCardUid || myCard?.uid || '').trim()
    if (!uid) { setError('Link your card first (My card → Link card).'); return }
    const pts = parseInt(topupPoints, 10) || 0
    if (pts <= 0) { setError('Enter a valid amount.'); return }
    setBusy(true); setError(null)
    try {
      await api.topup.request(uid, pts)
      setNotice(`Top-up request for ${fmtPts(pts)} pts sent for approval.`)
      setModal(null)
      void refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the request')
    } finally { setBusy(false) }
  }

  const doDecideTopup = async (id: string, approve: boolean) => {
    setBusy(true); setError(null)
    try {
      await api.topup.decide(id, approve)
      // Approval creates a durable credit op for the reader; push it now if
      // this app is connected to a reader over BLE.
      if (approve && ble.isConnected) await deliverPendingOps()
      setTopupRequests((prev) => prev.filter((r) => r.id !== id))
      showToast(approve ? 'Top-up approved' : 'Top-up rejected')
      void refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update the request')
    } finally { setBusy(false) }
  }

  // Online top-up: open KoraPay's hosted checkout. The backend confirms the
  // charge (webhook or our poll) and queues a credit op for the reader; the
  // points land on the card the next time it is tapped.
  const doPayOnline = async () => {
    const uid = (linkedCardUid || myCard?.uid || '').trim()
    if (!uid) { setError('Link your card first (My card → Link card).'); return }
    const pts = parseInt(topupPoints, 10) || 0
    if (pts < 100) { setError('Minimum online top-up is 100 points (₦100).'); return }
    setBusy(true); setError(null)
    try {
      const r = await api.payments.init(uid, pts)
      setPaySession({ reference: r.reference, checkoutUrl: r.checkoutUrl, amountNgn: r.amountNgn, points: r.points })
      window.open(r.checkoutUrl, '_blank', 'noopener,noreferrer')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the payment')
    } finally { setBusy(false) }
  }

  // Ask the backend about one payment; if Kora says success it is finalized
  // (idempotent) and the credit op is queued for the reader.
  const checkPayment = async (reference?: string) => {
    const ref = reference || paySession?.reference
    if (!ref) return
    setBusy(true); setError(null)
    try {
      const { payment } = await api.payments.get(ref)
      if (payment?.status === 'success') {
        setNotice(`Payment confirmed — +${fmtPts(payment.points)} pts queued for ${shortUid(payment.cardUid ?? linkedCardUid)}. Tap the card to apply.`)
        setPaySession(null)
        setModal(null)
        void refresh()
      } else if (payment?.status === 'failed') {
        setError('Payment was not completed. Try again when ready.')
        setPaySession(null)
      } else {
        setError('Payment still pending — finish checkout, then check again.')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not check the payment')
    } finally { setBusy(false) }
  }

  // Returning from Kora's checkout: the redirect appends ?reference=...
  const payReturnHandled = useRef(false)
  useEffect(() => {
    if (!user || payReturnHandled.current) return
    if (typeof window === 'undefined') return
    const ref = new URLSearchParams(window.location.search).get('reference')
    if (!ref || !ref.startsWith('KWN')) return
    payReturnHandled.current = true
    // clean the URL, then verify
    window.history.replaceState({}, '', window.location.pathname)
    void checkPayment(ref)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user])

  const doSyncNow = async () => {
    try {
      const left = await syncNow()
      showToast(left === 0 ? 'All transactions synced' : `${left} item(s) still pending – will retry`)
      void refresh()
    } catch {
      showToast('Sync failed – check your connection')
    }
  }

  // Diagnostic: list every BLE device the native scanner sees, or the exact
  // error, so a phone without devtools can still show what's happening.
  const doBleDebug = async () => {
    setBleDebug('scanning…')
    try {
      const isNative = (globalThis as any).Capacitor?.isNativePlatform?.()
      if (!isNative) { setBleDebug('Not running in the native app (using the bridge/browser instead).'); return }
      const { BleClient } = await import('@capacitor-community/bluetooth-le')
      await BleClient.initialize({ androidNeverForLocation: true })
      const devs = await BleClient.getDevices([])
      setBleDebug(devs.length
        ? devs.map((d: any) => `${d.name ?? '(no name)'}  ${d.deviceId}`).join('\n')
        : 'Scan finished: 0 devices. (Permission or Bluetooth-off?)')
    } catch (e: any) {
      setBleDebug('Error: ' + (e?.message ?? String(e)))
    }
  }

  const doSetWifi = async () => {
    const ssid = wifiSsid.trim()
    if (!ssid) { setError('Enter the Wi-Fi network name.'); return }
    if (!ble.isConnected) { setError('Connect the reader first.'); return }
    try {
      await ble.sendCommand({ op: 'wifi', ssid, pass: wifiPass })
      setWifiSsid(''); setWifiPass('')
      showToast('Wi-Fi saved - replug the reader to apply')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not set Wi-Fi')
    }
  }

  const clearEsc = async () => {
    if (!ble.isConnected) { setError('Connect the reader first.'); return }
    try { await ble.sendCommand({ op: 'esc_clear' }); showToast('Alert cleared') } catch (e) { setError(e instanceof Error ? e.message : 'Could not clear alert') }
  }

  /* Splash: full-screen KwestPay supercard branding, shown while the app
     boots, then faded out. Rendered in front of every route below. */
  const splashEl = splash !== 'done' ? (
    <div className={`splash${splash !== 'logo' ? ' splash--card' : ''}${splash === 'out' ? ' splash--out' : ''}`} aria-hidden="true">
      <div className="splash__logoScreen">
        <div className="splash__brand">
          <span className="splash__logoChip">
            <img className="splash__k" src="/kwestpay-k.png" alt="" />
            <span className="splash__wordmark"><strong>KwestPay</strong> Reader</span>
          </span>
          <p className="splash__copy">Accept payments via bluetooth</p>
        </div>
      </div>
      <div className="splash__inner">
        <div className="splash__card">
          <img className="splash__img" src="/kwestpay-supercard.jpg" alt="KwestPay Supercard — Tap. Ride. Pay." />
        </div>
        <p className="splash__tag">Move your payments offline</p>
        <div className="splash__bar"><span /></div>
      </div>
    </div>
  ) : null

  if (!ready) {
    return <div className="page" style={{ display: 'grid', placeItems: 'center', minHeight: '100vh' }}>{splashEl}<div className="muted">Loading…</div></div>
  }

  if (!user) {
    return (
      <div className="auth">
        {splashEl}
        <div className="auth__card">
          <div className="auth__head">
            <div className="brand" style={{ justifyContent: 'center' }}><img src="/kwestpay-logo-dark.png" alt="KwestPay" /></div>
            <div className="auth__title">Welcome</div>
            <div className="auth__sub">Sign in to continue.</div>
          </div>
          <div className="stack" style={{ gap: 12 }}>
            {authMode === 'register' && (
              <>
                <label className="field">
                  <span className="label">Full name</span>
                  <input className="input" value={authName} onChange={(e) => setAuthName(e.target.value)} placeholder="Ada Okafor" />
                </label>
                <label className="field">
                  <span className="label">Account type</span>
                  <select className="input" value={authRole} onChange={(e) => setAuthRole(e.target.value as 'user' | 'vendor')}>
                    <option value="user">User – pay with my card</option>
                    <option value="vendor">Vendor – accept payments</option>
                  </select>
                </label>
              </>
            )}
            <label className="field">
              <span className="label">Email</span>
              <input className="input" type="email" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} placeholder="you@example.com" />
            </label>
            <label className="field">
              <span className="label">Password</span>
              <input className="input" type="password" value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} placeholder="••••••••" onKeyDown={(e) => { if (e.key === 'Enter') void (authMode === 'login' ? handleLogin() : handleRegister()) }} />
            </label>
            {authMode === 'login' ? (
              <button className="btn btn--primary btn--block btn--lg" onClick={() => void handleLogin()}>Sign in</button>
            ) : (
              <button className="btn btn--primary btn--block btn--lg" onClick={() => void handleRegister()}>Create account</button>
            )}
            <button className="btn btn--ghost btn--block" onClick={() => { setError(null); setAuthMode(authMode === 'login' ? 'register' : 'login') }}>
              {authMode === 'login' ? 'New here? Create an account' : 'Already have an account? Sign in'}
            </button>
          </div>
          {error && <div className="alert alert--err" style={{ marginTop: 12 }}><div>{error}</div></div>}
          <div className="alert alert--info" style={{ marginTop: 18 }}>
            <div><strong>Secure access.</strong> Your balance and card controls are available after sign in.</div>
          </div>
        </div>
      </div>
    )
  }

  const vendor = isVendor(user)
  const admin = isAdmin(user)
  const userRole = isUser(user)
  const navItems: { id: NavId; icon: string; label: string }[] = [
    { id: 'home', icon: 'home', label: 'Home' },
    { id: 'cards', icon: 'card', label: userRole ? 'My card' : vendor ? 'Customers' : 'Cards' },
    { id: 'activity', icon: 'receipt', label: 'Activity' },
    { id: 'account', icon: 'user', label: 'Account' },
  ]

  return (
    <div className="page">
      {splashEl}
      <aside className="sidebar">
        <div className="brand"><img src="/kwestpay-logo.png" alt="KwestPay" /></div>
        <nav className="nav" aria-label="Main navigation">
          {navItems.map((item) => (
            <button key={item.id} className={`nav-item${activeNav === item.id ? ' active' : ''}`} onClick={() => setActiveNav(item.id)}>
              <Icon name={item.icon} />{item.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {!userRole && <button className="nav-item" onClick={() => setModal('reader')}><Icon name="support" />Reader status</button>}
          <p className="sidebar-foot">Campus payments.<br />All in one place.</p>
        </div>
      </aside>

      <main className="main">
        <div className="mobile-brand row row--between">
          <div className="brand"><img src="/kwestpay-logo-dark.png" alt="KwestPay" /></div>
          <div className="row">
            {!isOnline && <span className="pill pill--warn">Offline</span>}
            <span className="pill pill--role">{roleLabel}</span>
            {!userRole && <button className="icon-btn" aria-label="Status" onClick={() => setModal('reader')}><Icon name="bell" /></button>}
          </div>
        </div>

        <header className="topbar row row--between">
          <div>
            <h1>{activeNav === 'home' ? `Welcome, ${user.name}` : activeNav === 'cards' ? (userRole ? 'My card' : vendor ? 'Customers' : 'Cards') : activeNav === 'activity' ? (vendor ? 'Sales' : 'Activity') : 'Account'}</h1>
            <p>{activeNav === 'home' ? 'Your campus payments, in one place.' : activeNav === 'cards' ? (userRole ? 'Link your card to view balance and manage it.' : vendor ? 'Cards that have transacted at your reader.' : 'Issued cards and balances.') : activeNav === 'activity' ? (vendor ? 'Charges collected on your reader.' : 'Recent transactions.') : 'Session and security.'}</p>
          </div>
          <div className="row">
            {!isOnline && <span className="pill pill--warn">Offline</span>}
            {isOnline && <button className="icon-btn" aria-label="Sync now" title="Sync pending transactions" onClick={doSyncNow}><Icon name="clock" /></button>}
            {!userRole && <button className="icon-btn" aria-label="Reader status" onClick={() => setModal('reader')}><Icon name="bell" /></button>}
            <button className="guest" onClick={onLogout} title="Sign out"><span className="avatar"><Icon name="user" /></span>{roleLabel}<Icon name="chevron" /></button>
          </div>
        </header>

        {error && <div className="alert alert--err" style={{ marginBottom: 16 }}><div><strong>Error:</strong> {error}</div></div>}
        {notice && !error && <div className="alert alert--ok" style={{ marginBottom: 16 }}><div>{notice}</div></div>}

        <div className="view" key={activeNav}>
        {activeNav === 'home' && (
          <>
            <div className="summary">
              <section className="supercard" aria-label="Balance">
                <div className="supercard__top">
                  <img className="supercard__logo" src="/kwestpay-logo.png" alt="KwestPay" />
                  <span className="supercard__nfc" aria-hidden="true"><Icon name="nfc" /></span>
                </div>
                <div className="supercard__body">
                  <div className="row row--between">
                    <span className="supercard__label">{userRole ? 'Available balance' : 'Reader'}</span>
                    <button className="supercard__eye" aria-label={balanceHidden ? 'Show balance' : 'Hide balance'} onClick={() => setBalanceHidden((v) => !v)}><Icon name="eye" /></button>
                  </div>
                  <div className="supercard__balance">{balanceHidden ? '••••••' : userRole ? `${fmtPts(myCard?.points ?? 0)} pts` : (bleStatus === 'connected' ? 'Connected' : bleStatus === 'connecting' ? 'Connecting…' : 'Not connected')}</div>
                  <div className="supercard__meta">
                    {userRole ? (linkedCardUid ? `Card ${shortUid(linkedCardUid)} · ${myCard?.status ?? 'active'}` : 'No card linked yet') : `${reader?.terminal ?? 'kwestnfc-READER'} · ${reader?.online ? 'online' : 'local'}`}
                  </div>
                </div>
                <div className="supercard__actions">
                  {userRole ? (
                    <>
                      <button className="scard-btn scard-btn--green" onClick={() => { void refresh(); showToast('Balance updated'); }}><Icon name="clock" />Refresh</button>
                      <button className="scard-btn scard-btn--glass" onClick={() => setModal('topup')}><Icon name="plus" />Top up</button>
                      <button className="scard-btn scard-btn--glass" onClick={() => { setFreezeUid(myCard?.uid ?? linkedCardUid); setModal('freeze'); }}><Icon name="lock" />Freeze card</button>
                    </>
                  ) : bleStatus !== 'connected' ? (
                    <button className="scard-btn scard-btn--green" onClick={connectBle}><Icon name="nfc" />Connect reader</button>
                  ) : (
                    <button className="scard-btn scard-btn--glass" onClick={disconnectBle}><Icon name="nfc" />Disconnect</button>
                  )}
                  {!userRole && <button className="scard-btn scard-btn--glass" onClick={() => setModal('reader')}><Icon name="shield" />Status</button>}
                </div>
                <div className="supercard__band" aria-hidden="true" />
              </section>

              <section className="reward" aria-label="Summary">
                <div className="row">
                  <div className="symbol"><Icon name={userRole ? 'shield' : 'spark'} /></div>
                  <span style={{ fontSize: 14 }}>{userRole ? 'Card security' : vendor ? 'Sales' : 'Overview'}</span>
                </div>
                <strong>{userRole ? (myCard?.status === 'blocked' ? 'Frozen' : (linkedCardUid ? 'Active' : 'No card')) : vendor ? `${fmtPts(vendorSummary?.earned ?? 0)} pts` : `${fmtPts(totalBalance)} pts`}</strong>
                <p>{userRole ? (linkedCardUid ? 'Freeze your card instantly if it is lost or stolen.' : 'Link your card to see your balance and manage security.') : vendor ? `${vendorSummary?.taps ?? 0} sale${(vendorSummary?.taps ?? 0) === 1 ? '' : 's'} collected on your reader` : `${cards.length} card${cards.length === 1 ? '' : 's'} · ${vendorSummary?.taps ?? 0} sales · ${fmtPts(vendorSummary?.credited ?? 0)} pts credited`}</p>
                <button className="button link" onClick={() => setActiveNav(userRole ? 'cards' : 'activity')} style={{ padding: 0 }}>
                  {userRole ? 'Manage card' : vendor ? 'View sales' : 'View activity'} <Icon name="arrow" />
                </button>
              </section>
            </div>

            {!bannerDismissed && (
              <aside className="guest-banner">
                <div className="symbol"><Icon name={userRole ? 'shield' : 'nfc'} /></div>
                <div className="copy">
                  <strong>{userRole ? 'Your card, your control' : 'Local-first reader'}</strong>
                  <p>{userRole ? 'Check your balance anytime. Freeze your card instantly if needed.' : 'Pair the reader over Bluetooth. Taps are saved on the reader and synced when online.'}</p>
                </div>
                <button className="button primary" onClick={() => { setBannerDismissed(true); if (!userRole) void connectBle(); else setActiveNav('cards'); }} style={{ whiteSpace: 'nowrap' }}>
                  {userRole ? 'Link card' : 'Connect'}
                </button>
                <button className="close-small" onClick={() => setBannerDismissed(true)} aria-label="Dismiss"><Icon name="close" /></button>
              </aside>
            )}

            <div className="workspace">
              <div>
                <section id="actions">
                  <div className="section-heading">
                    <h2>{userRole ? 'Quick actions' : 'Actions'}</h2>
                    <p>{userRole ? 'Manage your card and view updates.' : admin ? 'Manage cards, charges, and top-ups.' : 'Charge customers and check reader status.'}</p>
                  </div>
                  <div className="tiles">
                    {admin && (
                      <>
                        <button className="tile" onClick={() => setModal('issue')}><Icon name="plus" /><strong>Issue card</strong><small>Admin only</small></button>
                        <button className="tile" onClick={() => setModal('credit')}><Icon name="spark" /><strong>Top up</strong><small>Add points</small></button>
                        <button className="tile" onClick={() => setModal('topups')}><Icon name="receipt" /><strong>Top-up requests</strong><small>{topupRequests.length} pending</small></button>
                        <button className="tile" onClick={() => setModal('debit')}><Icon name="card" /><strong>Charge</strong><small>Debit a tap</small></button>
                        <button className="tile" onClick={() => { void refresh(); showToast('Synced'); }}><Icon name="clock" /><strong>Sync</strong><small>Refresh data</small></button>
                      </>
                    )}
                    {vendor && (
                      <>
                        <button className="tile" onClick={() => setModal('debit')}><Icon name="card" /><strong>Charge</strong><small>Debit a tap</small></button>
                        <button className="tile" onClick={() => setActiveNav('activity')}><Icon name="receipt" /><strong>Activity</strong><small>Recent charges</small></button>
                        <button className="tile" onClick={() => setModal('reader')}><Icon name="nfc" /><strong>Reader</strong><small>Connection</small></button>
                        <button className="tile" onClick={() => { void refresh(); showToast('Refreshed'); }}><Icon name="clock" /><strong>Refresh</strong><small>Latest status</small></button>
                      </>
                    )}
                    {userRole && (
                      <>
                        <button className="tile" onClick={() => { void refresh(); showToast('Balance updated'); }}><Icon name="clock" /><strong>Refresh balance</strong><small>From server</small></button>
                        <button className="tile" onClick={() => setModal('topup')}><Icon name="plus" /><strong>Top up</strong><small>Request points</small></button>
                        <button className="tile" onClick={() => setActiveNav('activity')}><Icon name="receipt" /><strong>History</strong><small>Transactions</small></button>
                        <button className="tile" onClick={() => { setFreezeUid(myCard?.uid ?? linkedCardUid); setModal('freeze'); }}><Icon name="lock" /><strong>Freeze card</strong><small>Secure your card</small></button>
                        <button className="tile" onClick={() => setActiveNav('cards')}><Icon name="card" /><strong>My card</strong><small>Link or view</small></button>
                      </>
                    )}
                  </div>
                </section>
              </div>

              <div>
                <section className="activity">
                  <div className="row row--between" style={{ marginBottom: 0 }}>
                    <h2 style={{ fontSize: 18, letterSpacing: '-.35px' }}>Recent activity</h2>
                    <button className="button link small" style={{ fontSize: 12 }} onClick={() => setActiveNav('activity')}>View all <Icon name="arrow" /></button>
                  </div>
                  <ul className="activity-list">
                    {recent.length === 0 ? (
                      <li><span className="symbol"><Icon name="spark" /></span><div className="info"><strong>No activity yet</strong><small>{userRole ? 'Your transactions will appear here.' : vendor ? 'Sales from your reader will appear here.' : 'Tap a card to see transactions.'}</small></div></li>
                    ) : recent.map((r, i) => (
                      <li key={r.id ?? `${r.uid ?? 'u'}-${r.seq ?? 0}-${i}`}>
                        <span className="symbol"><Icon name={isSaleRecord(r) ? 'card' : 'spark'} /></span>
                        <div className="info"><strong>{typeLabel(recType(r))}</strong><small>{shortUid(r.uid ?? '')}</small></div>
                        <div className="points"><strong>{isSaleRecord(r) ? '-' : '+'}{fmtPts(r.points ?? r.pts ?? 0)}</strong><small>pts</small></div>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </div>
          </>
        )}

        {activeNav === 'cards' && (
          <section>

            {userRole && (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card__body stack" style={{ gap: 14 }}>
                  <div className="row row--between row--wrap">
                    <div>
                      <div style={{ fontWeight: 700 }}>Link card</div>
                      <div className="small muted">Enter your card UID to load your balance.</div>
                    </div>
                    {linkedCardUid && <span className="pill pill--ok">Linked</span>}
                  </div>
                  <div className="row row--wrap" style={{ alignItems: 'flex-end' }}>
                    <label className="field" style={{ flex: '1 1 220px', minWidth: 0 }}>
                      <span className="label">Card UID</span>
                      <input className="input" value={linkInput} onChange={(e) => setLinkInput(e.target.value)} placeholder={linkedCardUid || 'e.g. 04A1B2C3D4'} />
                    </label>
                    <button className="btn btn--primary" onClick={saveLinkedCard}>Link card</button>
                    {linkedCardUid && <button className="btn btn--ghost" onClick={unlinkCard}>Unlink</button>}
                  </div>
                </div>
              </div>
            )}

            <div className="card card--flush">
              <div className="table-wrap">
                {(userRole ? (linkedCardUid ? [myCard].filter(Boolean) : []) : cards).length === 0 ? (
                  <div className="muted small" style={{ padding: 16 }}>{userRole ? 'No card linked yet. Enter your card UID above.' : vendor ? 'No customer cards yet – cards appear after a sale on your reader.' : 'No cards yet.'}</div>
                ) : (
                  <table className="table">
                    <thead><tr><th>Card</th><th className="right">Balance</th><th>Status</th>{admin && <th>Seq</th>}{vendor && <th>Last seen</th>}</tr></thead>
                    <tbody>
                      {(userRole ? [myCard].filter(Boolean) : cards).map((c: any) => (
                        <tr key={c.uid}>
                          <td className="mono">{shortUid(c.uid)}</td>
                          <td className="right mono">{fmtPts(c.points ?? 0)} pts</td>
                          <td><span className={`pill ${c.status === 'active' || !c.status ? 'pill--ok' : 'pill--warn'}`}>{c.status === 'blocked' ? 'frozen' : (c.status ?? 'active')}</span></td>
                          {admin && <td className="mono">{c.seq ?? 0}</td>}
                          {vendor && <td className="small muted">{c.lastSeen ? timeAgo(Number(c.lastSeen) * 1000) : '—'}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {userRole && linkedCardUid && (
              <div style={{ marginTop: 16 }}>
                <button className="btn btn--danger" onClick={() => { setFreezeUid(linkedCardUid); setModal('freeze'); }}><Icon name="lock" /> Freeze card</button>
              </div>
            )}

            {userRole && payments.length > 0 && (
              <div className="card card--flush" style={{ marginTop: 16 }}>
                <div className="muted small" style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)' }}>Online top-ups</div>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Time</th><th>Card</th><th className="right">Points</th><th className="right">Amount</th><th>Status</th></tr></thead>
                    <tbody>
                      {payments.map((p) => (
                        <tr key={p.reference}>
                          <td className="small muted">{p.createdAt ? new Date(p.createdAt).toLocaleString() : '—'}</td>
                          <td className="mono">{shortUid(p.cardUid ?? '')}</td>
                          <td className="right mono">+{fmtPts(p.points ?? 0)}</td>
                          <td className="right mono">₦{fmtPts(p.amountNgn ?? 0)}</td>
                          <td><span className={`pill ${p.status === 'success' ? 'pill--ok' : p.status === 'failed' ? 'pill--warn' : ''}`}>{p.status}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        )}

        {activeNav === 'activity' && (
          <section>
            <div className="card card--flush">
              <div className="muted small" style={{ padding: '10px 16px', borderBottom: '1px solid var(--line)' }}>
                {visibleRecords.length} row{visibleRecords.length === 1 ? '' : 's'} · {vendor ? 'sales only' : userRole ? 'your card' : 'all activity'}
              </div>
              <div className="table-wrap">
                {visibleRecords.length === 0 ? <div className="muted small" style={{ padding: 16 }}>{vendor ? 'No sales yet.' : userRole ? 'No transactions for your card yet.' : 'No transactions yet.'}</div> : (
                  <table className="table">
                    <thead><tr><th>Time</th><th>Card</th><th>Type</th><th className="right">Points</th></tr></thead>
                    <tbody>
                      {visibleRecords.map((r, i) => (
                        <tr key={r.id ?? `${r.uid ?? 'u'}-${r.seq ?? 0}-${i}`}>
                          <td className="small muted">{timeAgo(r.ts ?? 0)}</td>
                          <td className="mono">{shortUid(r.uid ?? '')}</td>
                          <td className="mono">{typeLabel(recType(r))}</td>
                          <td className="right mono">{isSaleRecord(r) ? '-' : '+'}{fmtPts(r.points ?? r.pts ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </section>
        )}

        {activeNav === 'account' && (
          <section>
            <div className="card">
              <div className="card__body stack" style={{ gap: 14 }}>
                <div className="row row--between"><span className="muted">Name</span><strong>{user.name}</strong></div>
                <div className="row row--between"><span className="muted">Role</span><span className="pill pill--role">{roleLabel}</span></div>
                {!userRole && <div className="row row--between"><span className="muted">Reader</span><span className={`pill ${bleStatus === 'connected' ? 'pill--ok' : 'pill--off'}`}>{bleStatus}</span></div>}
                {userRole && <div className="row row--between"><span className="muted">Linked card</span><strong className="mono">{linkedCardUid ? shortUid(linkedCardUid) : 'None'}</strong></div>}
                <div className="divider" />
                <div className="row row--wrap" style={{ gap: 10 }}>
                  {!userRole && <button className="btn btn--secondary" onClick={() => setModal('reader')}>Reader status</button>}
                  {userRole && <button className="btn btn--secondary" onClick={() => setActiveNav('cards')}>Manage card</button>}
                  <button className="btn btn--ghost" onClick={onLogout}>Sign out</button>
                </div>
              </div>
            </div>
          </section>
        )}
        </div>
      </main>

      <nav className="bottomnav" aria-label="Mobile navigation">
        <span className="bottomnav__ind" aria-hidden="true" style={{ transform: `translateX(${Math.max(0, navItems.findIndex((n) => n.id === activeNav)) * 100}%)` }} />
        {navItems.map((item) => (
          <button key={item.id} className={activeNav === item.id ? 'active' : ''} onClick={() => setActiveNav(item.id)}>
            <span className="bottomnav__icon"><Icon name={item.icon} /></span>{item.label}
          </button>
        ))}
      </nav>

      {modal === 'issue' && admin && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true">
            <div className="dialog-head"><div><h2>Issue card</h2><p>Admin action. Set starting balance for a new card.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              <div className="form-grid">
                <label className="field"><span className="label">Points</span><input className="input" value={issuePts} onChange={(e) => setIssuePts(e.target.value)} inputMode="numeric" /></label>
                <label className="field"><span className="label">Card type</span><select className="input" value={issueType} onChange={(e) => setIssueType(e.target.value as 'student' | 'admin')}><option value="student">student</option><option value="admin">admin</option></select></label>
              </div>
              <div className="notice">Connect the reader and tap a blank card to write it.</div>
              <div className="dialog-actions"><button className="btn btn--secondary" onClick={() => setModal(null)}>Cancel</button><button className="btn btn--primary" disabled={busy} onClick={doIssue}>{busy ? 'Working…' : 'Issue card'}</button></div>
            </div>
          </div>
        </div>
      )}

      {modal === 'debit' && (admin || vendor) && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true">
            <div className="dialog-head"><div><h2>Charge</h2><p>Set price, then tap a card.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              <div className="form-grid">
                <label className="field"><span className="label">Item</span><input className="input" value={debitItem} onChange={(e) => setDebitItem(e.target.value)} /></label>
                <label className="field"><span className="label">Price (pts)</span><input className="input" value={debitPrice} onChange={(e) => setDebitPrice(e.target.value)} inputMode="numeric" /></label>
                <label className="field full"><span className="label">Card UID (optional)</span><input className="input" value={debitUid} onChange={(e) => setDebitUid(e.target.value)} placeholder="Leave empty for tap" /><span className="helper">Leave empty when using the reader tap flow.</span></label>
              </div>
              <div className="dialog-actions"><button className="btn btn--secondary" onClick={() => setModal(null)}>Cancel</button><button className="btn btn--primary" disabled={busy} onClick={doDebit}>{busy ? 'Working…' : 'Confirm charge'}</button></div>
            </div>
          </div>
        </div>
      )}

      {modal === 'credit' && admin && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true">
            <div className="dialog-head"><div><h2>Top up</h2><p>Admin action. Add points to a card.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              <div className="form-grid">
                <label className="field"><span className="label">Card UID</span><input className="input" value={creditUid} onChange={(e) => setCreditUid(e.target.value)} placeholder="e.g. 04A1B2C3" /></label>
                <label className="field"><span className="label">Points</span><input className="input" value={creditPts} onChange={(e) => setCreditPts(e.target.value)} inputMode="numeric" /></label>
              </div>
              <div className="notice">Credit is queued and applied on the next tap of that card.</div>
              <div className="dialog-actions"><button className="btn btn--secondary" onClick={() => setModal(null)}>Cancel</button><button className="btn btn--primary" disabled={busy} onClick={doCredit}>{busy ? 'Working…' : 'Top up'}</button></div>
            </div>
          </div>
        </div>
      )}

      {modal === 'freeze' && userRole && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true" style={{ maxWidth: 520 }}>
            <div className="dialog-head"><div><h2>Freeze card</h2><p>Use this if your card is lost or stolen.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              <div className="stack" style={{ gap: 12 }}>
                <label className="field"><span className="label">Card UID</span><input className="input" value={freezeUid} onChange={(e) => setFreezeUid(e.target.value)} placeholder="Card UID" /></label>
                <div className="notice">Freezing blocks the card immediately. You’ll need an admin to issue a replacement.</div>
                <div className="dialog-actions"><button className="btn btn--secondary" onClick={() => setModal(null)}>Cancel</button><button className="btn btn--danger" disabled={busy} onClick={doFreeze}>{busy ? 'Freezing…' : 'Freeze card'}</button></div>
              </div>
            </div>
          </div>
        </div>
      )}

      {modal === 'topup' && userRole && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true" style={{ maxWidth: 520 }}>
            <div className="dialog-head"><div><h2>Top up</h2><p>Add points to your linked card.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              <div className="stack" style={{ gap: 12 }}>
                <div className="row row--between"><span className="muted">Card</span><strong className="mono">{linkedCardUid ? shortUid(linkedCardUid) : 'Not linked'}</strong></div>
                <label className="field"><span className="label">Points</span><input className="input" value={topupPoints} onChange={(e) => setTopupPoints(e.target.value)} inputMode="numeric" /></label>
                {!paySession ? (
                  <>
                    <div className="notice">Pay online with card or bank transfer (KoraPay) — 1 pt = ₦1, minimum 100 pts. The credit reaches your card on its next tap.</div>
                    <div className="dialog-actions" style={{ flexWrap: 'wrap', gap: 8 }}>
                      <button className="btn btn--secondary" onClick={() => setModal(null)}>Cancel</button>
                      <button className="btn btn--ghost" disabled={busy} onClick={() => void doTopupRequest()}>{busy ? '…' : 'Request instead'}</button>
                      <button className="btn btn--primary" disabled={busy} onClick={() => void doPayOnline()}>{busy ? 'Opening…' : 'Pay online'}</button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="notice">Pay <strong>₦{paySession.amountNgn}</strong> for <strong>{fmtPts(paySession.points)} pts</strong>. Complete the payment in the checkout tab, then confirm here.</div>
                    <div className="row row--wrap" style={{ gap: 8 }}>
                      <a className="btn btn--secondary" href={paySession.checkoutUrl} target="_blank" rel="noopener noreferrer">Open checkout</a>
                      <button className="btn btn--primary" disabled={busy} onClick={() => void checkPayment()}>{busy ? 'Checking…' : 'I’ve paid — check status'}</button>
                    </div>
                    <div className="small muted mono">Ref: {paySession.reference}</div>
                    <div className="dialog-actions"><button className="btn btn--ghost" onClick={() => { setPaySession(null); setModal(null) }}>Close</button></div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {modal === 'topups' && admin && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true" style={{ maxWidth: 620 }}>
            <div className="dialog-head"><div><h2>Top-up requests</h2><p>Approve to credit the card in the ledger.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              {topupRequests.length === 0 ? (
                <div className="muted small">No pending requests.</div>
              ) : (
                <div className="stack" style={{ gap: 10 }}>
                  {topupRequests.map((r) => (
                    <div key={r.id} className="row row--between" style={{ border: '1px solid var(--line)', borderRadius: 12, padding: '10px 12px', gap: 10, flexWrap: 'wrap' }}>
                      <div>
                        <strong className="mono">{shortUid(String(r.cardUid ?? ''))}</strong>
                        <div className="small muted">{fmtPts(Number(r.points ?? 0))} pts · {r.createdAt ? new Date(r.createdAt).toLocaleString() : ''}</div>
                      </div>
                      <div className="row" style={{ gap: 8 }}>
                        <button className="btn btn--primary" disabled={busy} onClick={() => void doDecideTopup(r.id, true)}>Approve</button>
                        <button className="btn btn--ghost" disabled={busy} onClick={() => void doDecideTopup(r.id, false)}>Reject</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {modal === 'reader' && (
        <div className="dialog-overlay" onClick={(e) => e.target === e.currentTarget && setModal(null)}>
          <div className="dialog" role="dialog" aria-modal="true" style={{ maxWidth: 560 }}>
            <div className="dialog-head"><div><h2>Reader status</h2><p>Local reader connection.</p></div><button className="close-small" onClick={() => setModal(null)} aria-label="Close"><Icon name="close" /></button></div>
            <div className="dialog-body">
              <div className="stack" style={{ gap: 12 }}>
                <div className="row row--between"><span className="muted">Connection</span><span className={`pill ${bleStatus === 'connected' ? 'pill--ok' : bleStatus === 'connecting' ? 'pill--warn' : 'pill--off'}`}>{bleStatus}</span></div>
                <div className="row row--between"><span className="muted">Mode</span><strong>{ble.connectionMode ?? '—'}</strong></div>
                <div className="row row--between"><span className="muted">Terminal</span><strong className="mono">{reader?.terminal ?? '—'}</strong></div>
                <div className="row row--between"><span className="muted">Online</span><strong>{reader?.online ? 'Yes' : 'No'}</strong></div>
                <div className="row row--between"><span className="muted">Pending sync</span><strong>{reader?.pending ?? 0}</strong></div>
                <div className="row row--between"><span className="muted">Alerts</span><strong>{reader?.esc ?? 0}{reader?.esc_code ? ` (${reader.esc_code})` : ''}</strong></div>
                <div className="row row--between"><span className="muted">Taps</span><strong>{reader?.tap_n ?? '—'}{reader?.last ? ` · ${reader.last}` : ''}{reader?.last_uid ? ` · ${reader.last_uid}` : ''}</strong></div>
                <div className="divider" />
                <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                  {bleStatus !== 'connected' ? <button className="btn btn--primary" onClick={connectBle}>Connect reader</button> : <button className="btn btn--secondary" onClick={disconnectBle}>Disconnect</button>}
                  <button className="btn btn--secondary" onClick={() => { void refresh(); showToast('Refreshed'); }}>Refresh</button>
                  {(admin || vendor) && <button className="btn btn--ghost" onClick={clearEsc}>Clear alert</button>}
                </div>
                <p className="small muted">Uses local BLE bridge when running (recommended). Falls back to Web Bluetooth in supported browsers.</p>
                {(admin || vendor) && (
                  <>
                    <div className="divider" />
                    <div className="section-heading" style={{ marginBottom: 0 }}>
                      <h2 style={{ fontSize: 15 }}>Wi-Fi for the reader</h2>
                      <p>The reader joins this network to sync. Applies after a replug.</p>
                    </div>
                    <label className="field">
                      <span className="label">Network name (SSID)</span>
                      <input className="input" value={wifiSsid} onChange={(e) => setWifiSsid(e.target.value)} placeholder="e.g. CampusWiFi" />
                    </label>
                    <label className="field">
                      <span className="label">Password</span>
                      <input className="input" type="password" value={wifiPass} onChange={(e) => setWifiPass(e.target.value)} placeholder="Leave empty for open networks" />
                    </label>
                    <button className="btn btn--primary" onClick={doSetWifi}>Save Wi-Fi</button>
                    <button className="btn btn--secondary" onClick={() => void doBleDebug()}>BLE debug scan</button>
                    {bleDebug && <pre className="pre" style={{ whiteSpace: 'pre-wrap' }}>{bleDebug}</pre>}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  )
}
