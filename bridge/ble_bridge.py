#!/usr/bin/env python3
"""Local BLE bridge for Kwest NFC reader.

Runs on the vendor device and exposes a localhost HTTP/WS API so the web
dashboard can talk to the reader without Web Bluetooth and without internet.

Requirements:
  pip install bleak aiohttp

Run:
  python ble_bridge.py --port 8788

The bridge connects to the reader over BLE (same UUIDs as firmware) and
forwards commands/status/records to the browser over localhost.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
from typing import Any

from aiohttp import WSMsgType, web
from bleak import BleakClient, BleakScanner

SERVICE = "51b70001-6d3a-4a19-9f5c-1c2b3d4e5f60"
RECS = "51b70002-6d3a-4a19-9f5c-1c2b3d4e5f60"
CMD = "51b70003-6d3a-4a19-9f5c-1c2b3d4e5f60"
STAT = "51b70004-6d3a-4a19-9f5c-1c2b3d4e5f60"
GRID = "51b70005-6d3a-4a19-9f5c-1c2b3d4e5f60"
NAME_PREFIX = "kwestnfc-"

log = logging.getLogger("kwest-ble-bridge")


class Bridge:
    def __init__(self) -> None:
        self.client: BleakClient | None = None
        self.status: dict[str, Any] = {
            "terminal": "kwestnfc-READER",
            "pending": 0,
            "grid": 0,
            "online": False,
            "tx": 0,
            "esc": 0,
            "esc_code": "",
            "esc_uid": "",
        }
        self.connected_name: str | None = None
        self.ws_clients: set[web.WebSocketResponse] = set()
        self.lock = asyncio.Lock()
        # the reader re-notifies its newest record until it is acked - don't
        # rebroadcast an unchanged payload
        self.last_recs: str | None = None

    @property
    def connected(self) -> bool:
        return bool(self.client and self.client.is_connected)

    async def broadcast(self, msg: dict[str, Any]) -> None:
        dead: list[web.WebSocketResponse] = []
        for ws in list(self.ws_clients):
            try:
                await ws.send_json(msg)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.ws_clients.discard(ws)

    def _on_disconnect(self, _client: BleakClient) -> None:
        log.info("BLE disconnected")
        self.connected_name = None
        asyncio.create_task(self.broadcast({"type": "connection", "connected": False}))

    def _on_notify(self, _char: Any, data: bytearray) -> None:
        try:
            payload = json.loads(data.decode("utf-8", errors="ignore"))
        except Exception:
            log.info("notify (unparsed) %d bytes: %r", len(data), bytes(data[:40]))
            return
        log.info("notify: %s", str(payload)[:120])
        if isinstance(payload, dict):
            self.status = payload
            asyncio.create_task(self.broadcast({"type": "status", "data": payload}))
        elif isinstance(payload, list):
            sig = json.dumps(payload, sort_keys=True)
            if sig != self.last_recs:
                self.last_recs = sig
                asyncio.create_task(self.broadcast({"type": "records", "data": payload}))

    async def connect(self, name: str | None = None) -> dict[str, Any]:
        async with self.lock:
            if self.connected:
                return {"ok": True, "connected": True, "name": self.connected_name, "status": self.status}

            target_name = (name or "").strip() or None
            log.info("Scanning for reader... (name=%s)", target_name or NAME_PREFIX + "*")
            device = None
            service = SERVICE.lower()

            # Windows often reports the BLE name as None, so match on the
            # advertised service UUID as well as the name.
            found = await BleakScanner.discover(timeout=8.0, return_adv=True)
            for addr, (d, adv) in found.items():
                dname = (d.name or adv.local_name or "") if adv else (d.name or "")
                uuids = [u.lower() for u in (adv.service_uuids or [])] if adv else []
                if target_name and dname == target_name:
                    device = d
                    break
                if service in uuids or (not target_name and dname.lower().startswith(NAME_PREFIX)):
                    device = d
                    break

            if device is None:
                raise RuntimeError("Reader not found. Make sure the reader is on and nearby.")

            log.info("Connecting to %s (%s)", device.name, device.address)
            client = BleakClient(device, disconnected_callback=self._on_disconnect)
            await client.connect()
            self.client = client
            self.connected_name = device.name or target_name or "kwestnfc-READER"

            # Subscribe to notifications.
            try:
                await client.start_notify(STAT, self._on_notify)
            except Exception as e:
                log.warning("stat notify failed: %s", e)
            try:
                await client.start_notify(RECS, self._on_notify)
            except Exception as e:
                log.warning("recs notify failed: %s", e)

            # Read initial status.
            try:
                raw = await client.read_gatt_char(STAT)
                self.status = json.loads(raw.decode("utf-8", errors="ignore"))
            except Exception:
                pass

            await self.broadcast({"type": "connection", "connected": True, "name": self.connected_name})
            await self.broadcast({"type": "status", "data": self.status})
            return {"ok": True, "connected": True, "name": self.connected_name, "status": self.status}

    async def disconnect(self) -> dict[str, Any]:
        async with self.lock:
            if self.client:
                try:
                    await self.client.disconnect()
                except Exception:
                    pass
            self.client = None
            self.connected_name = None
            await self.broadcast({"type": "connection", "connected": False})
            return {"ok": True, "connected": False}

    async def command(self, cmd: dict[str, Any]) -> dict[str, Any]:
        if not self.connected or not self.client:
            raise RuntimeError("Reader not connected")
        payload = json.dumps(cmd, separators=(",", ":")).encode("utf-8")
        await self.client.write_gatt_char(CMD, payload, response=True)
        return {"ok": True}

    async def read_records(self) -> Any:
        if not self.connected or not self.client:
            raise RuntimeError("Reader not connected")
        raw = await self.client.read_gatt_char(RECS)
        text = raw.decode("utf-8", errors="ignore").strip()
        return json.loads(text) if text else []

    async def read_grid(self) -> Any:
        if not self.connected or not self.client:
            raise RuntimeError("Reader not connected")
        raw = await self.client.read_gatt_char(GRID)
        text = raw.decode("utf-8", errors="ignore").strip()
        return json.loads(text) if text else {}


bridge = Bridge()


@web.middleware
async def cors_middleware(request: web.Request, handler: Any) -> web.StreamResponse:
    if request.method == "OPTIONS":
        resp = web.Response(status=204)
    else:
        try:
            resp = await handler(request)
        except web.HTTPException:
            raise
        except Exception as e:
            resp = web.json_response({"ok": False, "error": str(e)}, status=500)
    origin = request.headers.get("Origin", "*")
    resp.headers["Access-Control-Allow-Origin"] = origin
    resp.headers["Access-Control-Allow-Methods"] = "GET,POST,OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type,Authorization"
    resp.headers["Access-Control-Allow-Private-Network"] = "true"
    resp.headers["Vary"] = "Origin"
    return resp


async def handle_health(_request: web.Request) -> web.Response:
    return web.json_response({"ok": True, "mode": "bridge", "connected": bridge.connected, "name": bridge.connected_name})


async def handle_status(_request: web.Request) -> web.Response:
    return web.json_response({"ok": True, "connected": bridge.connected, "name": bridge.connected_name, "status": bridge.status})


async def handle_connect(request: web.Request) -> web.Response:
    body = {}
    try:
        body = await request.json()
    except Exception:
        pass
    res = await bridge.connect(body.get("name"))
    return web.json_response(res)


async def handle_disconnect(_request: web.Request) -> web.Response:
    return web.json_response(await bridge.disconnect())


async def handle_command(request: web.Request) -> web.Response:
    body = await request.json()
    return web.json_response(await bridge.command(body))


async def handle_records(_request: web.Request) -> web.Response:
    return web.json_response({"ok": True, "records": await bridge.read_records()})


async def handle_grid(_request: web.Request) -> web.Response:
    return web.json_response({"ok": True, "grid": await bridge.read_grid()})


async def handle_ws(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    bridge.ws_clients.add(ws)
    await ws.send_json({"type": "connection", "connected": bridge.connected, "name": bridge.connected_name})
    await ws.send_json({"type": "status", "data": bridge.status})
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                if data.get("type") == "command":
                    try:
                        await bridge.command(data.get("data") or {})
                        await ws.send_json({"type": "ok"})
                    except Exception as e:
                        await ws.send_json({"type": "error", "error": str(e)})
                elif data.get("type") == "ping":
                    await ws.send_json({"type": "pong"})
            elif msg.type == WSMsgType.ERROR:
                break
    finally:
        bridge.ws_clients.discard(ws)
    return ws


def make_app() -> web.Application:
    app = web.Application(middlewares=[cors_middleware])
    app.router.add_get("/health", handle_health)
    app.router.add_get("/status", handle_status)
    app.router.add_post("/connect", handle_connect)
    app.router.add_post("/disconnect", handle_disconnect)
    app.router.add_post("/command", handle_command)
    app.router.add_get("/records", handle_records)
    app.router.add_get("/grid", handle_grid)
    app.router.add_get("/ws", handle_ws)
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Kwest NFC local BLE bridge")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8788)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    log.info("Starting Kwest BLE bridge on http://%s:%s", args.host, args.port)
    web.run_app(make_app(), host=args.host, port=args.port, print=None)


if __name__ == "__main__":
    main()
