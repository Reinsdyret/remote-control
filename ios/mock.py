"""Mock iPhones for `bridge.py --mock` and for tests: no hardware, no pymobiledevice3 sessions.

- 00008110-MOCK00000000: ready ("device") iPhone 14.
- 00008110-MOCK00000001: "locked" iPhone 15 Pro, so the panel can show a message.
MockHid/MockPasteboard accept exactly the methods the real proxies forward (session.METHODS), log every
call and keep it in `.calls`. notify_usb_reset() makes the next hid() take ~1 s, like a real reconnect.
"""
import asyncio
import logging
import time

from models import marketing_name
from session import METHODS, SessionUnavailable

log = logging.getLogger("ios-bridge")


class MockService:
    def __init__(self, svc: str, udid: str):
        self.svc, self.udid = svc, udid
        self.calls: list[tuple] = []

    def __getattr__(self, name):
        if name.startswith("_") or name not in METHODS[self.svc]:
            raise AttributeError(f"{self.svc} has no forwarded method {name!r}")

        async def call(*a, **k):
            self.calls.append((name, a, k))
            log.info("mock %s[%s] %s %s %s", self.svc, self.udid[-2:], name, a, k or "")
            if name == "tap":
                await asyncio.sleep(k.get("hold", a[2] if len(a) > 2 else 0.05))
            elif name == "drag":
                await asyncio.sleep(k.get("duration", a[5] if len(a) > 5 else 0.3))
        call.__name__ = name
        return call


class MockHid(MockService):
    def __init__(self, udid: str = "mock"):
        super().__init__("hid", udid)


class MockPasteboard(MockService):
    def __init__(self, udid: str = "mock"):
        super().__init__("pasteboard", udid)


class MockDevice:
    mock = True
    visible = True

    def __init__(self, udid, name, product_type, state="device", message=None):
        self.udid, self.name, self.product_type = udid, name, product_type
        self.state, self.message = state, message
        self.ios_version = "26.3.1"
        self.screen = {"width": 1170, "height": 2532}
        self._hid, self._pb = MockHid(udid), MockPasteboard(udid)
        self._reset_until = 0.0
        self.usb_resets = 0

    @property
    def info(self) -> dict:
        return {"udid": self.udid, "platform": "ios", "state": self.state,
                "message": None if self.state == "device" else self.message,
                "name": self.name, "model": marketing_name(self.product_type),
                "productType": self.product_type, "iosVersion": self.ios_version, "screen": self.screen}

    async def _ready(self):
        if self.state != "device":
            raise SessionUnavailable(self.message or "iPhonen er ikke klar")
        wait = self._reset_until - time.monotonic()
        if wait > 0:
            log.info("mock [%s] reconnecting after USB reset (%.1f s)", self.udid[-2:], wait)
            await asyncio.sleep(wait)

    async def hid(self):
        await self._ready()
        return self._hid

    async def pasteboard(self):
        await self._ready()
        return self._pb

    def notify_usb_reset(self):
        self.usb_resets += 1
        self._reset_until = time.monotonic() + 1.0
        log.info("mock [%s] notify_usb_reset", self.udid[-2:])


def mock_devices() -> list:
    return [
        MockDevice("00008110-MOCK00000000", "Mock-iPhone 1", "iPhone14,7"),
        MockDevice("00008110-MOCK00000001", "Mock-iPhone 2", "iPhone16,1", state="locked",
                   message="Lås opp iPhonen (koden kreves etter omstart)"),
    ]
