/* Reader-side sync service.
 *
 * Local-first policy: the reader (ESP32-C3 + PN532) is authoritative for the
 * current tap window. When online it pushes a compact status record to the
 * cloud via MQTT and pulls the latest state for comparison — but it never
 * overrides an already-applied local write with a stale/incomplete cloud
 * payload. Debits/credits are always applied locally first (NVS cache + card
 * sector) and only then acknowledged/reported out.
 */

export interface ReaderSyncState {
  online: boolean
  lastSyncTs: number
  lastSyncState: string
  pendingWrites: number
}

export class ReaderSync {
  private state: ReaderSyncState = {
    online: false,
    lastSyncTs: 0,
    lastSyncState: 'init',
    pendingWrites: 0,
  }

  markOnline(): void {
    this.state.online = true
    this.state.lastSyncTs = Date.now()
    this.state.lastSyncState = 'online-check'
  }

  markOffline(): void {
    this.state.online = false
    this.state.lastSyncTs = Date.now()
    this.state.lastSyncState = 'offline'
  }

  beginWrite(): void {
    this.state.pendingWrites += 1
  }

  endWrite(): void {
    this.state.pendingWrites = Math.max(0, this.state.pendingWrites - 1)
  }

  getState(): ReaderSyncState {
    return { ...this.state }
  }
}

export const readerSync = new ReaderSync()
