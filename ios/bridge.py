"""iOS bridge (127.0.0.1 only). See PROTOCOL.md. STUB: ios-bridge replaces this with the real thing.
Run: ios/.venv/bin/python ios/bridge.py [--mock] [--port 8010]"""
import argparse, asyncio, logging

import uvicorn
from fastapi import FastAPI, WebSocket

import video, control

log = logging.getLogger("ios-bridge")


class MockHid:
    """Logs what would be sent to the phone."""
    def __getattr__(self, name):
        async def call(*a, **kw):
            log.info("mock hid %s %s %s", name, a, kw)
        return call


class Device:
    def __init__(self, info: dict, mock: bool):
        self.info, self.mock, self.udid = info, mock, info["udid"]

    async def hid(self):
        return MockHid()

    async def pasteboard(self):
        return MockHid()

    def notify_usb_reset(self):
        pass


def make_app(mock: bool) -> FastAPI:
    app = FastAPI()
    devices = {}
    if mock:
        for i, (model, pt) in enumerate([("iPhone 14", "iPhone14,7"), ("iPhone 15 Pro", "iPhone16,1")]):
            udid = f"00008110-MOCK0000000{i}"
            devices[udid] = Device({"udid": udid, "platform": "ios", "state": "device", "message": None,
                                    "name": f"Mock-iPhone {i + 1}", "model": model, "productType": pt,
                                    "iosVersion": "26.3.1", "screen": {"width": 1170, "height": 2532}}, mock)

    @app.get("/devices")
    async def list_devices():
        return {"list": [d.info for d in devices.values()]}

    @app.websocket("/video")
    async def video_route(ws: WebSocket, udid: str):
        if udid not in devices:
            return await ws.close(code=4404)
        await video.video_ws(ws, devices[udid], mock)

    @app.websocket("/control")
    async def control_route(ws: WebSocket, udid: str):
        if udid not in devices:
            return await ws.close(code=4404)
        await control.control_ws(ws, devices[udid])

    return app


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mock", action="store_true")
    ap.add_argument("--port", type=int, default=8010)
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    uvicorn.run(make_app(a.mock), host="127.0.0.1", port=a.port, log_level="warning", ws="wsproto")


if __name__ == "__main__":
    main()
