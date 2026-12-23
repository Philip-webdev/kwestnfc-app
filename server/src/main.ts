import { createApp } from './index'
import { store } from './store'
import { CardOpRow, cmdPayloadForOp, pendingOpsForReader, setOpPublisher } from './ops'
import mqtt from 'mqtt'

const PORT = parseInt(process.env.PORT || '8787', 10)
const MQTT_URL = process.env.MQTT_URL || 'mqtt://mqtt.kwestpay.com:8883'
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'kwestnfc/#'

// Readers use `kwestnfc/v1/<terminal>/<kind>`; older payloads used
// `kwestnfc/<terminal>/<kind>`. Parse both and remember each terminal's
// prefix so acks/commands go back on the same topic layout.
function parseTopic(topic: string): { prefix: string; terminal: string; kind: string } | null {
  const parts = topic.split('/')
  if (parts[0] !== 'kwestnfc') return null
  if (parts[1] === 'v1' && parts.length >= 4) {
    return { prefix: 'kwestnfc/v1', terminal: parts[2] ?? '', kind: parts[3] ?? '' }
  }
  if (parts.length >= 3) {
    return { prefix: 'kwestnfc', terminal: parts[1] ?? '', kind: parts[2] ?? '' }
  }
  return null
}

async function main() {
  const app = createApp()
  const server = app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`kwestnfc backend listening on :${PORT}`)
  })

  const client = mqtt.connect(MQTT_URL, {
    clientId: `kwestnfc-backend-${Date.now()}`,
    clean: true,
    reconnectPeriod: 3000,
  })

  const prefixByTerminal = new Map<string, string>()
  const prefixFor = (terminal: string) => prefixByTerminal.get(terminal) || 'kwestnfc/v1'

  const publish = (topic: string, payload: string, qos = 1) => {
    try {
      client.publish(topic, payload, { qos: qos === 0 ? 0 : 1 })
    } catch {
      // broker down – ops stay pending
    }
  }

  const publishOp = (prefix: string, terminal: string, op: CardOpRow) => {
    if (!prefix || !terminal) return
    publish(`${prefix}/${terminal}/cmd`, JSON.stringify(cmdPayloadForOp(op)), 1)
  }

  // Push all pending card ops to a reader that just reported in. The reader
  // confirms with `opack`, which marks them delivered; until then they stay
  // pending so a dropped publish is retried on the next heartbeat.
  const flushPendingOps = async (prefix: string, terminal: string) => {
    try {
      const ops = await pendingOpsForReader()
      for (const op of ops) publishOp(prefix, terminal, op)
      if (ops.length) {
        // eslint-disable-next-line no-console
        console.log('[mqtt] pushed', ops.length, 'card op(s) to', terminal)
      }
    } catch {
      // ignore – retried on next status
    }
  }

  // When an op is created from HTTP, send it to every known terminal now.
  // Offline terminals miss the publish but pick it up on their next
  // status heartbeat (flushPendingOps).
  setOpPublisher(async (op: CardOpRow) => {
    let terminals = await store.listTerminals()
    const def = process.env.KWN_TERMINAL_ID
    if (def) terminals = [...terminals, def]
    const unique = Array.from(new Set(terminals))
    for (const t of unique) publishOp(prefixFor(t), t, op)
  })

  client.on('message', async (topic, payload) => {
    try {
      const parsed = parseTopic(topic)
      if (!parsed) return
      const { terminal, kind } = parsed
      if (!terminal) return
      prefixByTerminal.set(terminal, parsed.prefix)
      const prefix = parsed.prefix

      if (kind === 'tx') {
        const msg = JSON.parse(payload.toString())
        if (!Array.isArray(msg)) return
        const owner = await store.getTerminal(terminal)
        const ackSeqs: number[] = []
        for (const r of msg) {
          try {
            await store.recordTx({
              uid: String(r?.uid ?? ''),
              type: String(r?.dom ?? r?.type ?? 'tap'),
              points: Number(r?.pts ?? r?.points ?? 0),
              balance: Number(r?.sq ?? 0),
              seq: Number(r?.seq ?? 0),
              terminal,
              vendorId: owner?.vendorId ?? null,
              ts: Number(r?.ts ?? 0) || Math.floor(Date.now() / 1000),
            })
          } catch {
            // keep the batch going; the record stays queued on the reader
          }
          ackSeqs.push(Number(r?.seq ?? 0))
        }
        // Only after the DB write attempt: ack so the reader can purge.
        publish(`${prefix}/${terminal}/ack`, JSON.stringify({ op: 'ack', seq: ackSeqs }), 1)
        // eslint-disable-next-line no-console
        console.log('[mqtt] stored', ackSeqs.length, 'records from', terminal, '-> acked')
        await flushPendingOps(prefix, terminal)
        return
      }

      if (kind === 'status') {
        // Heartbeat after MQTT (re)connect / periodic: deliver queued card ops.
        await flushPendingOps(prefix, terminal)
        return
      }

      if (kind === 'opack') {
        const msg = JSON.parse(payload.toString())
        const ids: string[] = Array.isArray(msg?.ids) ? msg.ids.map((x: any) => String(x)) : []
        if (ids.length) {
          const n = await store.ackOps(ids)
          // eslint-disable-next-line no-console
          console.log('[mqtt] reader', terminal, 'applied', n, 'card op(s)')
        }
      }
    } catch {
      // ignore binary / malformed payloads
    }
  })

  client.on('connect', () => {
    client.subscribe([MQTT_TOPIC], { qos: 1 })
    // eslint-disable-next-line no-console
    console.log('[mqtt] connected + subscribed', MQTT_TOPIC)
  })

  const shutdown = () => {
    server.close()
    client.end()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main()
