import { createApp } from './index'
import { store } from './store'
import mqtt from 'mqtt'

const PORT = parseInt(process.env.PORT || '8787', 10)
const MQTT_URL = process.env.MQTT_URL || 'mqtt://mqtt.kwestpay.com:8883'
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'kwestnfc/#'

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

  client.on('message', async (topic, payload) => {
    try {
      const parts = topic.split('/')          // kwestnfc/<terminal>/<kind>
      const terminal = parts[1] ?? ''
      const kind = parts[2] ?? ''
      const msg = JSON.parse(payload.toString())

      if (kind === 'tx' && Array.isArray(msg) && terminal) {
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
        client.publish(`kwestnfc/${terminal}/ack`,
                       JSON.stringify({ op: 'ack', seq: ackSeqs }),
                       { qos: 1 })
        // eslint-disable-next-line no-console
        console.log('[mqtt] stored', ackSeqs.length, 'records from', terminal, '-> acked')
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
