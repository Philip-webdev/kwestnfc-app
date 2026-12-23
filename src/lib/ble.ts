/* ==========================================================================
   Reader link client for the KwestPay NFC reader.

   Modes (picked automatically):
   - Native (preferred on phones): Capacitor Android app with the
     @capacitor-community/bluetooth-le plugin. Uses the OS Bluetooth stack, so
     the reader can be paired normally; the chosen device is remembered and
     reconnects without a picker.
   - Local BLE bridge: talks to a localhost bridge process which connects to
     the reader over BLE. Works without Web Bluetooth and without internet.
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
const NATIVE_DEVICE_KEY = 'kwn_native_device'

type BTChar = {
  uuid: string
  value?: DataView
  readValue: () => Promise<DataView>
  writeValue: (v: BufferSource) => Promise<void>
  startNotifications: () => Promise<BTChar>
  stopNotifications: () => Promise<BTChar>
  addEventListener: (t: string, fn: (e: any) => void) => void
}

export type ReaderLinkMode = 'native' | 'bridge' | 'webbluetooth' | null

function isNativeApp(): boolean {
  const cap = (globalThis as any).Capacitor
  return !!cap?.isNativePlatform?.()
}

function decode(dv: DataView): string {
  return new TextDecoder().decode(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength))
}

function encode(text: string): DataView {
  const bytes = new TextEncoder().encode(text)
  return new DataView(bytes.buffer)
}

export class BLEManager {
  private device: any = null
  private server: any = null
  private statChar: BTChar | null = null
  private recsChar: BTChar | null = null
  private gridChar: BTChar | null = null
  private cmdChar: BTChar | null = null
  private statusHandlers: Array<(s: ReaderStatus) => void> = []
  private tapHandlers: Array<(r: unknown) => void> = []
  private recordHandlers: Array<(r: unknown) => void> = []
  private connectedFlag = false
  private mode: ReaderLinkMode = null
  private ws: WebSocket | null = null
  private nativeDeviceId: string | null = null

  get isConnected(): boolean {
    return this.connectedFlag
  }

  get connectionMode(): ReaderLinkMode {
    return this.mode
  }

  private emitStatus(s: ReaderStatus): void {
    for (const h of [...this.statusHandlers]) h(s)
  }

  private handleStatusText(raw: string): void {
    try {
      this.emitStatus(JSON.parse(raw) as ReaderStatus)
    } catch { /* ignore malformed frames */ }
  }

  private handleRecordsText(raw: string): void {
    try {
      const list = JSON.parse(raw)
      if (Array.isArray(list)) for (const r of list) for (const h of [...this.recordHandlers]) h(r)
    } catch { /* ignore malformed frames */ }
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

  async connect(name = 'kwestnfc-READER-001'): Promise<void> {
    // 1. Native app (Android) – OS-level Bluetooth, remember the device.
    if (isNativeApp()) {
      await this.connectNative(name)
      return
    }
    // 2. Local bridge on the same machine.
    if (await this.bridgeAvailable()) {
      await this.connectBridge(name)
      return
    }
    // 3. Web Bluetooth fallback.
    await this.connectWebBluetooth(name)
  }

  // -------------------------------------------------------------------------
  // native (Capacitor Android)
  // -------------------------------------------------------------------------
  private async connectNative(name: string): Promise<void> {
    const { BleClient } = await import('@capacitor-community/bluetooth-le')
    await BleClient.initialize({ androidNeverForLocation: true })

    let deviceId: string | null = null
    try { deviceId = localStorage.getItem(NATIVE_DEVICE_KEY) } catch {}

    if (deviceId) {
      try {
        await BleClient.connect(deviceId, () => { this.connectedFlag = false })
      } catch {
        deviceId = null
      }
    }
    if (!deviceId) {
      // Normal OS picker – pair once, then it is remembered. No `services`
      // filter: Android applies that as a hardware filter to the main
      // advertisement, and our 128-bit service UUID is in the scan response,
      // so a filtered scan finds nothing. Unfiltered, the picker lists every
      // nearby BLE device and the user picks the reader by name.
      const dev = await BleClient.requestDevice({
        optionalServices: [SERVICE, RECS, CMD, STAT, GRID],
      })
      void name
      deviceId = dev.deviceId
      try { localStorage.setItem(NATIVE_DEVICE_KEY, deviceId) } catch {}
      await BleClient.connect(deviceId, () => { this.connectedFlag = false })
    }
    this.nativeDeviceId = deviceId

    await BleClient.startNotifications(deviceId, SERVICE, STAT, (v: DataView) => this.handleStatusText(decode(v)))
    await BleClient.startNotifications(deviceId, SERVICE, RECS, (v: DataView) => this.handleRecordsText(decode(v)))

    // initial status read
    try {
      const dv = await BleClient.read(deviceId, SERVICE, STAT)
      this.handleStatusText(decode(dv))
    } catch { /* notify will follow */ }

    this.mode = 'native'
    this.connectedFlag = true
  }

  // -------------------------------------------------------------------------
  // local bridge
  // -------------------------------------------------------------------------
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
        if (msg?.type === 'records') {
          const list = Array.isArray(msg.data) ? msg.data : []
          for (const r of list) for (const h of [...this.recordHandlers]) h(r)
        }
        if (msg?.type === 'connection') {
          this.connectedFlag = !!msg.connected
        }
      } catch { /* ignore */ }
    }
    ws.onclose = () => {
      if (this.mode === 'bridge') this.connectedFlag = false
    }
  }

  // -------------------------------------------------------------------------
  // Web Bluetooth
  // -------------------------------------------------------------------------
  private async connectWebBluetooth(name: string): Promise<void> {
    const bt = (navigator as any).bluetooth
    if (!bt) throw new Error('Bluetooth is not available in this browser. Use the KwestPay app or the local BLE bridge.')

    let device: any = null
    try {
      device = await bt.requestDevice({
        filters: [{ namePrefix: name.split('-').slice(0, 1).join('-') }],
        optionalServices: [SERVICE, RECS, CMD, STAT, GRID],
      })
    } catch {
      device = await bt.requestDevice({
        filters: [{ name }],
        optionalServices: [SERVICE, RECS, CMD, STAT, GRID],
      })
    }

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
      this.handleStatusText(decode(dv))
    })
    if (this.recsChar) {
      this.recsChar.addEventListener('characteristicvaluechanged', (e: any) => {
        const ch = e?.target as BTChar | undefined
        const dv = ch?.value
        if (!dv) return
        this.handleRecordsText(decode(dv))
      })
      try { await this.recsChar.startNotifications() } catch {}
    }
    await this.statChar.startNotifications()

    this.mode = 'webbluetooth'
    this.connectedFlag = true
    this.emitStatus({
      terminal: name, pending: 0, grid: 0, online: true, tx: 0,
      esc: 0, esc_code: '', esc_uid: '',
    })
  }

  // -------------------------------------------------------------------------
  async disconnect(): Promise<void> {
    if (this.mode === 'native') {
      try {
        const { BleClient } = await import('@capacitor-community/bluetooth-le')
        if (this.nativeDeviceId) await BleClient.disconnect(this.nativeDeviceId)
      } catch {}
      this.mode = null
      this.connectedFlag = false
      return
    }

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
    const json = JSON.stringify(cmd)

    if (this.mode === 'native') {
      const { BleClient } = await import('@capacitor-community/bluetooth-le')
      if (!this.nativeDeviceId) throw new Error('not connected')
      await BleClient.write(this.nativeDeviceId, SERVICE, CMD, encode(json))
      return
    }

    if (this.mode === 'bridge') {
      const res = await fetch(`${BRIDGE_URL}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json,
      })
      const body = await res.json().catch(() => ({} as any))
      if (!res.ok || body?.ok === false) throw new Error(body?.error || 'Bridge command failed')
      return
    }

    if (!this.cmdChar) throw new Error('not connected')
    await this.cmdChar.writeValue(new TextEncoder().encode(json))
  }

  onStatus(h: (s: ReaderStatus) => void): () => void {
    this.statusHandlers.push(h)
    return () => { this.statusHandlers = this.statusHandlers.filter((x) => x !== h) }
  }

  onTap(h: (r: unknown) => void): () => void {
    this.tapHandlers.push(h)
    return () => { this.tapHandlers = this.tapHandlers.filter((x) => x !== h) }
  }

  onRecords(h: (r: unknown) => void): () => void {
    this.recordHandlers.push(h)
    return () => { this.recordHandlers = this.recordHandlers.filter((x) => x !== h) }
  }

  async readGrid(): Promise<unknown> {
    if (this.mode === 'native') {
      const { BleClient } = await import('@capacitor-community/bluetooth-le')
      if (!this.nativeDeviceId) throw new Error('not connected')
      const text = decode(await BleClient.read(this.nativeDeviceId, SERVICE, GRID))
      return text ? JSON.parse(text) : { ver: 0, items: [] }
    }
    if (this.mode === 'bridge') {
      const res = await fetch(`${BRIDGE_URL}/grid`)
      const body = await res.json().catch(() => ({} as any))
      if (!res.ok) throw new Error(body?.error || 'Bridge read failed')
      return body?.grid ?? body
    }
    if (!this.gridChar) throw new Error('not connected')
    const json = decode(await this.gridChar.readValue())
    return json ? JSON.parse(json) : { ver: 0, items: [] }
  }

  async readRecs(): Promise<unknown> {
    if (this.mode === 'native') {
      const { BleClient } = await import('@capacitor-community/bluetooth-le')
      if (!this.nativeDeviceId) throw new Error('not connected')
      const text = decode(await BleClient.read(this.nativeDeviceId, SERVICE, RECS))
      return text ? JSON.parse(text) : []
    }
    if (this.mode === 'bridge') {
      const res = await fetch(`${BRIDGE_URL}/records`)
      const body = await res.json().catch(() => ({} as any))
      if (!res.ok) throw new Error(body?.error || 'Bridge read failed')
      return body?.records ?? body
    }
    if (!this.recsChar) throw new Error('not connected')
    const json = decode(await this.recsChar.readValue())
    return json ? JSON.parse(json) : []
  }
}

export const ble = new BLEManager()
