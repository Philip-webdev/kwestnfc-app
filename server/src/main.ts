import { createApp } from './index'
import mqtt from 'mqtt'

const PORT = parseInt(process.env.PORT || '8787', 10)
const MQTT_URL = process.env.MQTT_URL || 'mqtt://mqtt.kwestpay.com:8883'
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'kwestnfc/terminal'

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

  client.on('message', (topic, payload) => {
    // Reader publishes status/tx results here; backend logs them into store.
    try {
      const msg = JSON.parse(payload.toString())
      // eslint-disable-next-line no-console
      console.log('[mqtt]', topic, JSON.stringify(msg))
    } catch {
      // ignore binary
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
