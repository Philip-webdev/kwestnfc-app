# Deploying KwestPay / kwestNFC

## Frontend → Vercel

```bash
npm i -g vercel
vercel login
cd kwestnfc-app
vercel --prod
```

Environment variables (Vercel dashboard → Project Settings → Environment Variables):

| Variable | Example | Purpose |
|---|---|---|
| `NEXT_PUBLIC_API_BASE` | `https://kwestnfc-backend.onrender.com` | Backend API URL |
| `KWN_JWT_SECRET` | `change-me` | Must match backend |
| `KWN_TERMINAL_ID` | `READER-01` | Reader identity |
| `NEXT_PUBLIC_BLE_BRIDGE_URL` | `http://127.0.0.1:8788` | Optional local BLE bridge |

The default build command (`next build`) is verified to pass.

## Backend → Render (or any Node host)

1. Create a PostgreSQL instance and copy its connection string.
2. New Web Service from this repo, root directory `server/`.
3. Build command: `npm install && npx prisma generate && npm run build`
4. Start command: `npm start`
5. Environment variables:

| Variable | Example |
|---|---|
| `DATABASE_URL` | `postgresql://user:pass@host:5432/kwest` |
| `MQTT_URL` | `mqtts://broker.example.com` |
| `KWN_JWT_SECRET` | same value as the frontend |
| `KWN_TERMINAL_ID` | `READER-01` |
| `KWN_NET_ONLINE` | `true` |
| `PORT` | set automatically by Render |

6. Health check path: `/health`
7. After the first deploy, run the migration once:
   `npx prisma migrate deploy` (Render shell) or add it to the build command.

## Local BLE bridge (optional, no Web Bluetooth needed)

```bash
cd bridge
pip install -r requirements.txt
python ble_bridge.py --port 8788
```

Pair the reader once in the OS Bluetooth settings, then the bridge auto-connects
and serves `http://127.0.0.1:8788` for the dashboard.

## Offline-first notes

- Writes are cached in IndexedDB and replayed by `POST /api/sync/pending`
  (auto-sync every 30s, or the sync icon in the top bar).
- The reader stays authoritative for taps; online records never overwrite
  unapplied local reader state.
