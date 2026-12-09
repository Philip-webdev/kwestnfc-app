/* ==========================================================================
   Reader link client for the KwestPay NFC reader.

   Modes:
   - Local BLE bridge (preferred): talks to localhost bridge process which
     connects to the reader over BLE. Works without Web Bluetooth and without
     internet. See bridge/ble_bridge.py.
   - Web Bluetooth (fallback): direct browser BLE connection.

   UUIDs mirror firmware/kwestnfc/main/sync/ble_link.c:
     51b70001-6d3a-4a19-9f5c-1c2b3d4e5f60  service
     51b70002-... 51b70005-...             recs / cmd / stat / grid
   ========================================================================== */
import type { ReaderStatus } from './types'

const SERVICE = '51b70001-6d3a-4a19-9f5c-1c2b3d4e5f60'
const RECS = '51b70002-6d3a-4a19-9f5c-1c2b3d4e5f60'
const CMD = '51b70003-6d3a-4a19-9f5c-1c2b3d4e5f60'
const STAT = '51b70004-6d3a-4a19-9f5c-1c2b3d4e5f60'
const GRID = '51b70005-6d3a-4a19-9f5c-1c2b3d4e5f60'

const BRIDGE_URL = process.env.NEXT_PUBLIC_BLE_BRIDGE_URL ?? 'http://127.0.0.1:8788'

type BTChar = {
  uuid: string
  value?: DataView
  readValue: () => Promise<DataView>
  writeValue: (v: BufferSource) => Promise<void>
  startNotifications: () => Promise<BTChar>
  stopNotifications: () => Promise<BTChar>
  addEventListener: (t: string, fn: (e: any) => void) => void
}

export type ReaderLinkMode = 'bridge' | 'webbluetooth' | null

export class BLEManager {
  private device: any = null
  private server: any = null
  private statChar: BTChar | null = null
  private recsChar: BTChar | null = null
  private gridChar: BTChar | null = null
  private cmdChar: BTChar | null = null
  private statusHandlers: Array<(s: ReaderStatus) => void> = []
  private tapHandlers: Array<(r: unknown) => void> = []
  private connectedFlag = false
  private mode: ReaderLinkMode = null
  private ws: WebSocket | null = null

  get isConnected(): boolean {
    return this.connectedFlag
  }

  get connectionMode(): ReaderLinkMode {
    return this.mode
  }

  private emitStatus(s: ReaderStatus): void {
    for (const h of [...this.statusHandlers]) h(s)
  }

  async bridgeAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${BRIDGE_URL}/health`, { method: 'GET' })
      if (!res.ok) return false
      const body = await res.json().catch(() => null)
      return !!body?.ok
    } catch {
      return false
    }
  }

  async connect(name = 'kwestnfc-READER'): Promise<void> {
    // Prefer local bridge (works without Web Bluetooth / without internet).
    if (await this.bridgeAvailable()) {
      await this.connectBridge(name)
      return
    }
    await this.connectWebBluetooth(name)
  }

  private async connectBridge(name: string): Promise<void> {
    const res = await fetch(`${BRIDGE_URL}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const body = await res.json().catch(() => ({} as any))
    if (!res.ok || !body?.ok) {
      throw new Error(body?.error || 'Local BLE bridge could not connect to the reader')
    }
    this.mode = 'bridge'
    this.connectedFlag = true
    this.openBridgeWs()
    if (body.status) this.emitStatus(body.status as ReaderStatus)
  }

  private openBridgeWs() {
    try { this.ws?.close() } catch {}
    const wsUrl = BRIDGE_URL.replace(/^http/i, 'ws') + '/ws'
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg?.type === 'status' && msg.data) this.emitStatus(msg.data as ReaderStatus)
        if (msg?.type === 'connection') {
          this.connectedFlag = !!msg.connected
          if (!msg.connected) this.emitStatus({
            terminal: this.device?.name || 'kwestnfc-READER', pending: 0, grid: 0, online: false, tx: 0, esc: 0, esc_code: '', esc_uid: '',
          })
        }
      } catch { /* ignore */ }
    }
    ws.onclose = () => {
      if (this.mode === 'bridge') {
        this.connectedFlag = false
      }
    }
  }

  private async connectWebBluetooth(name: string): Promise<void> {
    const bt = (navigator as any).bluetooth
    if (!bt) throw new Error('WebBluetooth is not supported in this browser. Start the local BLE bridge instead.')

    const device = await bt.requestDevice({
      filters: [{ name }],
      optionalServices: [SERVICE, RECS, CMD, STAT, GRID],
    })

    this.device = device
    this.server = await device.gatt.connect()
    const service = await this.server.getPrimaryService(SERVICE)
    const chars = (await service.getCharacteristics()) as BTChar[]

    for (const ch of chars) {
      const id = String(ch.uuid).toLowerCase()
      if (id === CMD) this.cmdChar = ch
      else if (id === STAT) this.statChar = ch
      else if (id === GRID) this.gridChar = ch
      else if (id === RECS) this.recsChar = ch
    }

    if (!this.statChar) throw new Error('reader stat characteristic not found')
    if (!this.cmdChar) throw new Error('reader cmd characteristic not found')

    this.statChar.addEventListener('characteristicvaluechanged', (e: any) => {
      const ch = e?.target as BTChar | undefined
      const dv = ch?.value
      if (!dv) return
      try {
        const raw = new TextDecoder().decode(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength))
        const readerStatus = JSON.parse(raw) as ReaderStatus
        this.emitStatus(readerStatus)
      } catch { /* ignore malformed frames */ }
    })

    await this.statChar.startNotifications()
    this.mode = 'webbluetooth'
    this.connectedFlag = true
    this.emitStatus({
      terminal: name,
      pending: 0,
      grid: 0,
      online: true,
      tx: 0,
      esc: 0,
      esc_code: '',
      esc_uid: '',
    })
  }

  async disconnect(): Promise<void> {
    if (this.mode === 'bridge') {
      try { await fetch(`${BRIDGE_URL}/disconnect`, { method: 'POST' }) } catch {}
      try { this.ws?.close() } catch {}
      this.ws = null
      this.mode = null
      this.connectedFlag = false
      return
    }

    if (this.statChar) { try { await this.statChar.stopNotifications() } catch {} }
    if (this.server) { try { await this.server.disconnect() } catch {} }
    this.device = null
    this.server = null
    this.statChar = null
    this.cmdChar = null
    this.gridChar = null
    this.recsChar = null
    this.connectedFlag = false
    this.mode = null
  }

  async sendCommand(cmd: Record<string, unknown>): Promise<void> {
    if (this.mode === 'bridge') {
      const res = await fetch(`${BRIDGE_URL}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cmd),
      })
      const body = await res.json().catch(() => ({} as any))
      if (!res.ok || body?.ok === false) throw new Error(body?.error || 'Bridge command failed')
      return
    }

    if (!this.cmdChar) throw new Error('not connected')
    const bytes = new TextEncoder().encode(JSON.stringify(cmd))
    await this.cmdChar.writeValue(bytes)
  }

  onStatus(h: (s: ReaderStatus) => void): () => void {
    this.statusHandlers.push(h)
    return () => { this.statusHandlers = this.statusHandlers.filter((x) => x !== h) }
  }

  onTap(h: (r: unknown) => void): () => void {
    this.tapHandlers.push(h)
    return () => { this.tapHandlers = this.tapHandlers.filter((x) => x !== h) }
  }

  async readGrid(): Promise<unknown> {
    if (this.mode === 'bridge') {
      const res = await fetch(`${BRIDGE_URL}/grid`)
      const body = await res.json().catch(() => ({} as any))
      if (!res.ok) throw new Error(body?.error || 'Bridge read failed')
      return body?.grid ?? body
    }
    if (!this.gridChar) throw new Error('not connected')
    const dv = await this.gridChar.readValue()
    const json = new TextDecoder().decode(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength))
    return json ? JSON.parse(json) : { ver: 0, items: [] }
  }

  async readRecs(): Promise<unknown> {
    if (this.mode === 'bridge') {
      const res = await fetch(`${BRIDGE_URL}/records`)
      const body = await res.json().catch(() => ({} as any))
      if (!res.ok) throw new Error(body?.error || 'Bridge read failed')
      return body?.records ?? body
    }
    if (!this.recsChar) throw new Error('not connected')
    const dv = await this.recsChar.readValue()
    const json = new TextDecoder().decode(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength))
    return json ? JSON.parse(json) : []
  }
}

export const ble = new BLEManager()
