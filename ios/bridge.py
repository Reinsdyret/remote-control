r"""iOS bridge: one process for all USB-attached iPhones, 127.0.0.1 only. See PROTOCOL.md.

Run:  ios/.venv/bin/python ios/bridge.py --uds run/ios/bridge.sock                        (macOS, start.sh)
      ios\.venv\Scripts\python.exe ios\bridge.py --port 8010 --token-file run\ios\bridge.token   (Windows)
      ios/.venv/bin/python ios/bridge.py --mock [--port 8010]                               (development)

- Transport: a Unix socket in a 0700 folder on macOS. On Windows (uvicorn can't serve AF_UNIX there) TCP on
  127.0.0.1 only, and every request must carry a fresh single-use `X-Bridge-Auth` signed with the token file's
  contents (HMAC-SHA256 over time, nonce, method and path; see PROTOCOL.md). The token itself never goes on the wire.

- Discovery: usbmux + lockdown every 2 s (name, model, iOS version, screen size, pairing, Developer Mode,
  DDI). States and Norwegian messages per PROTOCOL.md. The DDI is mounted automatically; Developer Mode is
  never turned on automatically.
- Per iPhone: a Session (session.py) with a child worker (hidworker.py) holding the no-root userspace
  tunnel, IndigoHID and the pasteboard. `await device.hid()` / `await device.pasteboard()` reconnect as
  needed; `device.notify_usb_reset()` drops the tunnel (the screen capture resets the iPhone's USB).
- `--mock`: two fake iPhones (one ready, one locked) and a MockHid that logs calls (mock.py).
"""
import argparse
import asyncio
import collections
import hashlib
import hmac
import re
import logging
import os
import sys
import threading
import time
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, WebSocket

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # sibling modules under `python -I`

import control  # noqa: E402
import video  # noqa: E402
from models import marketing_name  # noqa: E402
from session import Session, SessionUnavailable, run_mount_worker  # noqa: E402

log = logging.getLogger("ios-bridge")

POLL = 2.0              # usbmux poll interval
PROBE_READY = 30.0      # re-check a ready phone this often
PROBE_TIMEOUT = 15.0
GONE_GRACE = 15.0       # keep listing a phone this long after it vanished (USB resets take ~1-3 s)
WINDOWS = sys.platform == "win32"
HOST_NAME = "PC-en" if WINDOWS else "Mac-en"
AUTH_HEADER = "x-bridge-auth"
TOKEN_MIN_LEN = 32
AUTH_WINDOW_MS = 5000      # |now - timestamp| allowed for X-Bridge-Auth
NONCE_KEEP_MS = 2 * AUTH_WINDOW_MS + 1000   # a nonce is remembered at least as long as its timestamp is acceptable
NONCE_MAX = 20000          # seen-nonce memory cap; when full (and nothing old enough to drop) new requests are refused

MSG = {
    "starting": "Kobler til iPhonen …",
    "unpaired": "Lås opp iPhonen og trykk «Stol på»",
    "denied": "iPhonen svarte «Ikke stol på». Koble kabelen fra og til igjen, lås opp og trykk «Stol på».",
    "locked-pair": f"Lås opp iPhonen, så spør den om du vil stole på {HOST_NAME}",
    "locked": "Lås opp iPhonen (koden kreves etter omstart)",
    "no-devmode": ("Utviklermodus er av. På iPhonen: Innstillinger → Personvern og sikkerhet → Utviklermodus → "
                   "slå på og velg «Start på nytt». Lås opp etter omstarten og trykk «Slå på»."),
    "no-ddi": "Klargjør utviklerverktøy på iPhonen (lastes ned første gang, krever internett) …",
    "old-ios": "iOS {v} er for gammel for fjernstyring. Oppdater iPhonen til iOS 17.4 eller nyere.",
    "error": "Feil mot iPhonen: {e}",
    # No usbmuxd = no iPhones at all; shown above the device list (GET /devices "status").
    "no-amds": ("iPhone-støtte mangler i Windows: installer «Apple-enheter» (Apple Devices) fra Microsoft Store "
                "(eller iTunes), åpne den én gang og koble iPhonen til på nytt."),
    "amds-down": ("Apple Mobile Device Service svarer ikke. Åpne «Apple-enheter» (eller iTunes) én gang, eller "
                  "start PC-en på nytt."),
    "no-usbmuxd": "Får ikke kontakt med usbmuxd (iPhone-tjenesten i systemet): {e}",
}


def _short(e: BaseException) -> str:
    s = f"{type(e).__name__}: {e}" if str(e) else type(e).__name__
    return s if len(s) < 160 else s[:157] + "…"


class Device:
    """One iPhone. Persistent per UDID, so video/control keep a valid reference across USB resets."""
    mock = False

    def __init__(self, udid: str):
        self.udid = udid
        self.state, self.message = "starting", MSG["starting"]
        self.name = self.product_type = self.ios_version = None
        self.screen = None
        self.devid = None
        self.present = False
        self.absent_since = None
        self.next_probe = 0.0
        self.probing = False
        self.probe_fails = 0
        self.devmode_revealed = False
        self.ddi_ok_devid = None
        self.ddi_task: asyncio.Task | None = None
        self.ddi_next = 0.0
        self.ddi_fails = 0
        self.session = Session(udid, on_fatal=self._on_session_fatal)

    # ---------- contract used by video.py / control.py ----------
    @property
    def info(self) -> dict:
        return {"udid": self.udid, "platform": "ios", "state": self.state,
                "message": None if self.state == "device" else self.message,
                "name": self.name or "iPhone", "model": marketing_name(self.product_type),
                "productType": self.product_type, "iosVersion": self.ios_version, "screen": self.screen}

    async def hid(self):
        """A connected IndigoHIDService proxy. Raises SessionUnavailable (a ConnectionError) with a
        Norwegian `.message` when the phone isn't ready or can't be reached right now."""
        if self.state != "device":
            raise SessionUnavailable(self.message or "iPhonen er ikke klar")
        return await self.session.get("hid")

    async def pasteboard(self):
        """A connected PasteboardService proxy (e.g. `await pb.set_text("æøå")`)."""
        if self.state != "device":
            raise SessionUnavailable(self.message or "iPhonen er ikke klar")
        return await self.session.get("pasteboard")

    def notify_usb_reset(self) -> None:
        self.session.notify_usb_reset()

    # ---------- discovery side ----------
    @property
    def visible(self) -> bool:
        return self.present or (self.absent_since is not None and time.monotonic() - self.absent_since < GONE_GRACE)

    def set_state(self, state: str, message: str | None = None) -> None:
        message = None if state == "device" else (message or MSG.get(state))
        if (state, message) != (self.state, self.message):
            log.info("[%s] %s%s", self.udid[-6:], state, f": {message}" if message else "")
        self.state, self.message = state, message
        self._sync_session()

    def _sync_session(self) -> None:
        self.session.enable(self.state == "device" and self.present)

    def _on_session_fatal(self, kind: str, message: str) -> None:
        log.warning("[%s] session reports %s: %s", self.udid[-6:], kind, message)
        if kind == "no-ddi":
            self.ddi_ok_devid = None
        if kind in ("no-ddi", "no-devmode", "locked", "unpaired"):
            self.set_state(kind)
        self.next_probe = 0.0

    def seen(self, devid: int) -> None:
        if not self.present or devid != self.devid:
            if self.devid is not None:
                log.info("[%s] back on USB (devid %s -> %s)", self.udid[-6:], self.devid, devid)
                self.session.notify_usb_reset()
            self.devid, self.present, self.absent_since = devid, True, None
            self.next_probe = 0.0
            self._sync_session()

    def gone(self) -> None:
        if self.present:
            log.info("[%s] gone from USB", self.udid[-6:])
            self.present, self.absent_since = False, time.monotonic()
            self._sync_session()  # kills the tunnel/worker; it's dead anyway

    async def probe(self) -> None:
        from pymobiledevice3.exceptions import (PairingDialogResponsePendingError, PasscodeRequiredError,
                                                PasswordRequiredError, UserDeniedPairingError)
        from pymobiledevice3.lockdown import create_using_usbmux
        ld = None
        try:
            ld = await create_using_usbmux(serial=self.udid, autopair=False, connection_type="USB")
            if not ld.paired:
                try:
                    await ld.pair(timeout=0)  # shows the trust dialog; pending until the user answers
                except PairingDialogResponsePendingError:
                    return self.set_state("unpaired")
                except PasswordRequiredError:
                    return self.set_state("locked", MSG["locked-pair"])
                except UserDeniedPairingError:
                    return self.set_state("unpaired", MSG["denied"])
                if not await ld.validate_pairing():
                    return self.set_state("unpaired")
            av = ld.all_values
            self.name = av.get("DeviceName")
            self.product_type = av.get("ProductType")
            self.ios_version = av.get("ProductVersion")
            if self.screen is None:
                it = await ld.get_value(domain="com.apple.mobile.iTunes")
                if it.get("ScreenWidth") and it.get("ScreenHeight"):
                    w, h = int(it["ScreenWidth"]), int(it["ScreenHeight"])
                    self.screen = {"width": min(w, h), "height": max(w, h)}
            parts = [int(p) if p.isdigit() else 0 for p in (self.ios_version or "0").split(".")[:2]] + [0]
            major, minor = parts[0], parts[1]
            # Control needs the CoreDevice services (iOS 17+) over the userspace tunnel without root (iOS 17.4+).
            if (major, minor) < (17, 4):
                return self.set_state("error", MSG["old-ios"].format(v=self.ios_version))
            if not await ld.get_developer_mode_status():
                if not self.devmode_revealed:
                    # Only makes the toggle visible in Settings (what Xcode does on connect); does not enable it.
                    self.devmode_revealed = True
                    try:
                        from pymobiledevice3.services.amfi import AmfiService
                        await AmfiService(ld).reveal_developer_mode_option_in_ui()
                    except Exception as e:
                        log.info("[%s] could not reveal the Developer Mode toggle: %s", self.udid[-6:], _short(e))
                return self.set_state("no-devmode")
            if self.ddi_ok_devid != self.devid:
                if major < 27 and await self._ddi_mounted(ld):
                    self.ddi_ok_devid = self.devid
                else:
                    # iOS 27+ installs the DDI as a cryptex; lockdown can't see it, so the mount worker
                    # checks and mounts in one go (already mounted = success).
                    self._start_mount()  # no-op while running or backing off after a failure
                    return self.set_state("no-ddi", self.message if self.state == "no-ddi" else None)
            self.probe_fails = 0
            self.set_state("device")
        except (PasswordRequiredError, PasscodeRequiredError):
            self.set_state("locked")
        except Exception as e:
            self.probe_fails += 1
            log.warning("[%s] probe failed (%d): %s", self.udid[-6:], self.probe_fails, _short(e))
            # A ready phone briefly fails during USB resets; only report persistent trouble.
            if self.probe_fails >= 3:
                self.set_state("error", MSG["error"].format(e=_short(e)))
        finally:
            if ld is not None:
                try:
                    await ld.close()
                except Exception:
                    pass

    async def _ddi_mounted(self, ld) -> bool:
        from pymobiledevice3.services.mobile_image_mounter import MobileImageMounterService, image_type_for_device
        async with MobileImageMounterService(lockdown=ld) as m:
            return await m.is_image_mounted(image_type_for_device(ld))

    def _start_mount(self) -> None:
        if self.ddi_task is not None or time.monotonic() < self.ddi_next:
            return
        self.ddi_task = asyncio.get_running_loop().create_task(self._mount())

    async def _mount(self) -> None:
        devid = self.devid
        log.info("[%s] mounting the developer disk image", self.udid[-6:])
        try:
            await run_mount_worker(self.udid)
            log.info("[%s] developer disk image mounted", self.udid[-6:])
            self.ddi_ok_devid, self.ddi_fails, self.next_probe = devid, 0, 0.0
        except asyncio.CancelledError:
            raise
        except Exception as e:
            self.ddi_fails += 1
            delay = min(30 * 2 ** (self.ddi_fails - 1), 600)
            self.ddi_next = time.monotonic() + delay
            kind = getattr(e, "kind", "error")
            log.warning("[%s] DDI mount failed (%d): %s", self.udid[-6:], self.ddi_fails, _short(e))
            if kind in ("locked", "no-devmode", "unpaired"):
                self.set_state(kind)
            else:
                self.set_state("no-ddi", f"Klarte ikke å klargjøre utviklerverktøy ({_short(e)}). "
                                         f"Prøver igjen om {delay} s.")
        finally:
            self.ddi_task = None


def usbmux_problem(e: BaseException) -> str:
    """Norwegian explanation of why usbmuxd can't be reached. On Windows usbmuxd is Apple Mobile Device
    Service, which only comes with Apple's "Apple Devices" app (Microsoft Store) or iTunes."""
    if WINDOWS:
        try:
            from pymobiledevice3.osu.os_utils import get_os_utils
            daemon = get_os_utils().usbmux_daemon()
        except Exception:
            daemon = None
        return MSG["amds-down"] if daemon is not None else MSG["no-amds"]
    return MSG["no-usbmuxd"].format(e=_short(e))


class Bridge:
    def __init__(self, mock: bool):
        self.mock = mock
        self.devices: dict[str, Device] = {}
        self._task: asyncio.Task | None = None
        self._probes: set[asyncio.Task] = set()
        self._mux_error = None
        self.status = None  # {"state", "message"} while no iPhone can be seen at all (usbmuxd missing/down)

    def listed(self) -> list:
        return [d for d in self.devices.values() if d.visible]

    def get(self, udid: str):
        d = self.devices.get(udid)
        return d if d is not None and d.visible else None

    async def start(self) -> None:
        if self.mock:
            from mock import mock_devices
            self.devices = {d.udid: d for d in mock_devices()}
            return
        self._task = asyncio.get_running_loop().create_task(self._run())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
        for t in list(self._probes):
            t.cancel()
        await asyncio.gather(*(d.session.close() for d in self.devices.values() if hasattr(d, "session")),
                             return_exceptions=True)
        for d in self.devices.values():
            if getattr(d, "ddi_task", None):
                d.ddi_task.cancel()

    async def _run(self) -> None:
        while True:
            try:
                await self.poll()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("discovery poll failed")
            await asyncio.sleep(POLL)

    async def poll(self) -> None:
        from pymobiledevice3 import usbmux
        try:
            mux = [d for d in await asyncio.wait_for(usbmux.list_devices(), 5) if d.is_usb]
            if self._mux_error:
                log.info("usbmuxd reachable again")
            self._mux_error = None
            self.status = None
        except Exception as e:
            if self._mux_error is None:
                log.warning("usbmuxd: %s", _short(e))
                self.status = {"state": "no-usbmuxd", "message": usbmux_problem(e)}
            self._mux_error = e
            mux = []
        seen = {}
        for md in mux:
            seen[md.serial] = md.devid
        for udid, devid in seen.items():
            dev = self.devices.get(udid)
            if dev is None:
                dev = self.devices[udid] = Device(udid)
                log.info("[%s] new iPhone on USB", udid[-6:])
            dev.seen(devid)
        now = time.monotonic()
        for udid, dev in self.devices.items():
            if udid not in seen:
                dev.gone()
                continue
            if dev.probing or dev.ddi_task is not None or now < dev.next_probe:
                continue
            dev.probing = True
            t = asyncio.get_running_loop().create_task(self._probe(dev))
            self._probes.add(t)
            t.add_done_callback(self._probes.discard)

    async def _probe(self, dev: Device) -> None:
        try:
            await asyncio.wait_for(dev.probe(), PROBE_TIMEOUT)
        except asyncio.TimeoutError:
            dev.probe_fails += 1
            log.warning("[%s] probe timed out (%d)", dev.udid[-6:], dev.probe_fails)
            if dev.probe_fails >= 3:
                dev.set_state("error", MSG["error"].format(e="iPhonen svarer ikke"))
        finally:
            dev.probing = False
            dev.next_probe = time.monotonic() + (PROBE_READY if dev.state == "device" else POLL)


def make_app(mock: bool) -> FastAPI:
    bridge = Bridge(mock)

    @asynccontextmanager
    async def lifespan(app):
        await bridge.start()
        log.info("iOS bridge ready (%s)", "mock" if mock else "usbmux")
        try:
            yield
        finally:
            await bridge.stop()
            log.info("iOS bridge stopped")

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.bridge = bridge

    @app.get("/devices")
    async def list_devices():
        return {"list": [d.info for d in bridge.listed()], "status": bridge.status}

    @app.websocket("/video")
    async def video_route(ws: WebSocket, udid: str):
        dev = bridge.get(udid)
        if dev is None:
            await ws.accept()
            return await ws.close(code=4404)
        await video.video_ws(ws, dev, mock)

    @app.websocket("/control")
    async def control_route(ws: WebSocket, udid: str):
        dev = bridge.get(udid)
        if dev is None:
            await ws.accept()
            return await ws.close(code=4404)
        await control.control_ws(ws, dev)

    return app


def sign(token: str, method: str, target: str, ts_ms: int | None = None, nonce: str | None = None) -> str:
    """X-Bridge-Auth value: "<unix_ms>.<nonce 16 hex>.<hex HMAC-SHA256(token, "<unix_ms>|<nonce>|<METHOD>|<path?query>")>".
    Used by the tests; the proxy (Node) and status.ps1 compute the same thing."""
    ts_ms = int(time.time() * 1000) if ts_ms is None else ts_ms
    nonce = os.urandom(8).hex() if nonce is None else nonce
    mac = hmac.new(token.encode(), f"{ts_ms}|{nonce}|{method.upper()}|{target}".encode(), hashlib.sha256).hexdigest()
    return f"{ts_ms}.{nonce}.{mac}"


class Authenticator:
    """Checks X-Bridge-Auth: fresh (within AUTH_WINDOW_MS), signed with the token for exactly this method and
    path+query, and its nonce not seen before. A captured header is useless for another request, after 5 s, or twice."""

    def __init__(self, token: str, clock=time.time):
        self.key = token.encode()
        self.clock = clock
        self.seen: collections.OrderedDict[str, int] = collections.OrderedDict()  # nonce -> time first seen (ms)

    def _prune(self, now_ms: int) -> None:
        while self.seen:
            nonce, t = next(iter(self.seen.items()))
            if now_ms - t <= NONCE_KEEP_MS:
                break
            self.seen.popitem(last=False)

    def check(self, value: str, method: str, target: str) -> str | None:
        """None if accepted, else a short reason for the log."""
        parts = value.split(".")
        if len(parts) != 3:
            return "no" if not value else "malformed"
        ts, nonce, mac = parts
        if not (re.fullmatch(r"[0-9]{1,16}", ts) and re.fullmatch(r"[0-9a-f]{16}", nonce)
                and re.fullmatch(r"[0-9a-f]{64}", mac)):
            return "malformed"
        now_ms = int(self.clock() * 1000)
        if abs(now_ms - int(ts)) > AUTH_WINDOW_MS:
            return "stale"
        want = hmac.new(self.key, f"{ts}|{nonce}|{method.upper()}|{target}".encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want.encode(), mac.encode()):
            return "wrong"
        self._prune(now_ms)
        if nonce in self.seen:
            return "replayed"
        if len(self.seen) >= NONCE_MAX:
            return "too many"
        self.seen[nonce] = now_ms
        return None


class LocalOnly:
    """ASGI guard: the bridge is only for the proxy. Browsers always send Origin on WebSockets (and on
    cross-site fetches); the proxy never forwards it. A Host other than loopback means DNS rebinding.
    Either way: refuse, before any route runs.

    With a token (TCP mode, Windows): every request and WebSocket upgrade must also carry a valid single-use
    X-Bridge-Auth (see Authenticator), else 401 / close 4401. A TCP port on 127.0.0.1 is reachable by every
    local user and program; the token (in a file only the owner can read) is what keeps them out, and it never
    travels itself, so whoever answers on the port in the bridge's place learns nothing reusable."""
    ALLOWED_HOSTS = {"127.0.0.1", "localhost", "ios-bridge"}

    def __init__(self, app, token: str | None = None):
        self.app = app
        self.auth = Authenticator(token) if token else None

    @staticmethod
    def _target(scope) -> str:
        path = scope.get("raw_path") or scope.get("path", "").encode()
        if isinstance(path, str):
            path = path.encode()
        qs = scope.get("query_string") or b""
        return (path + (b"?" + qs if qs else b"")).decode("latin-1")

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
            host = headers.get("host", "").rsplit(":", 1)[0].strip("[]").lower() if headers.get("host") else ""
            if "origin" in headers or (host and host not in self.ALLOWED_HOSTS):
                log.warning("refused %s %s (host=%r origin=%r)", scope["type"], scope.get("path"),
                            headers.get("host"), headers.get("origin"))
                return await self._refuse(scope, send, 403, 4403, b"forbidden\n")
            if self.auth is not None:
                method = "GET" if scope["type"] == "websocket" else scope.get("method", "")
                try:
                    why = self.auth.check(headers.get(AUTH_HEADER, "").strip(), method, self._target(scope))
                except Exception:  # anything odd in the header is a refusal, never a 500
                    why = "malformed"
                if why:
                    log.warning("refused %s %s (%s bridge auth)", scope["type"], scope.get("path"), why)
                    return await self._refuse(scope, send, 401, 4401, b"unauthorized\n")
        await self.app(scope, receive, send)

    @staticmethod
    async def _refuse(scope, send, status: int, ws_code: int, body: bytes) -> None:
        if scope["type"] == "websocket":
            if "websocket.http.response" in scope.get("extensions", {}):
                # A real HTTP status on the upgrade (a close before accept would always read as 403).
                await send({"type": "websocket.http.response.start", "status": status,
                            "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "websocket.http.response.body", "body": body})
            else:
                await send({"type": "websocket.close", "code": ws_code})
        else:
            await send({"type": "http.response.start", "status": status,
                        "headers": [(b"content-type", b"text/plain")]})
            await send({"type": "http.response.body", "body": body})


class _Server(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets)
        if self.config.uds:  # uvicorn chmods the socket to 0666; the 0700 folder already guards it, tighten anyway
            os.chmod(self.config.uds, 0o600)

    def handle_exit(self, sig, frame):
        # Backstop: whatever hangs (a stuck WebSocket, a library thread), exit within a few seconds.
        if not self.should_exit:
            t = threading.Timer(5.0, lambda: os._exit(0))
            t.daemon = True
            t.start()
        super().handle_exit(sig, frame)


SID_SYSTEM = "S-1-5-18"
SID_ADMINS = "S-1-5-32-544"


def dacl_problem(owner: str, user: str, aces) -> str | None:
    """Windows: why a token file's security descriptor is not owner-only, or None if it is. `aces` is a list of
    (ace_type, sid) (string SIDs) or None for a NULL DACL. Only allow-ACEs count; they may name only the user,
    SYSTEM or Administrators. Deny-ACEs are fine. Unknown ACE types are refused."""
    if owner != user:
        return f"eies av {owner}, ikke av deg ({user})"
    if aces is None:
        return "har ingen tilgangsliste (alle har tilgang)"
    for ace_type, sid in aces:
        if ace_type in (1, 6, 10, 14):          # ACCESS_DENIED[_OBJECT|_CALLBACK|_CALLBACK_OBJECT]
            continue
        if ace_type not in (0, 9):              # ACCESS_ALLOWED, ACCESS_ALLOWED_CALLBACK
            return f"har en ukjent tilgangsregel (type {ace_type})"
        if sid not in (user, SID_SYSTEM, SID_ADMINS):
            return f"gir tilgang til {sid}"
    return None


def _windows_dacl_problem(path: str) -> str | None:
    import win32api
    import win32security
    sd = win32security.GetFileSecurity(
        path, win32security.OWNER_SECURITY_INFORMATION | win32security.DACL_SECURITY_INFORMATION)
    tok = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32security.TOKEN_QUERY)
    user = win32security.ConvertSidToStringSid(win32security.GetTokenInformation(tok, win32security.TokenUser)[0])
    owner = win32security.ConvertSidToStringSid(sd.GetSecurityDescriptorOwner())
    dacl = sd.GetSecurityDescriptorDacl()
    aces = None
    if dacl is not None:
        aces = []
        for i in range(dacl.GetAceCount()):
            ace = dacl.GetAce(i)
            ace_type = ace[0][0]
            sid = ace[-1]
            try:
                sid = win32security.ConvertSidToStringSid(sid)
            except Exception:
                sid = "?"
            aces.append((ace_type, sid))
    return dacl_problem(owner, user, aces)


def read_token(path: str) -> str:
    """The shared secret X-Bridge-Auth is signed with. Refuses a missing or short file, and one others can read:
    POSIX: not owned by us or group/world bits set. Windows: not owned by us, or an allow-ACE for anyone but us,
    SYSTEM or Administrators (checked with pywin32)."""
    try:
        if WINDOWS:
            try:
                why = _windows_dacl_problem(path)
            except ImportError:
                raise SystemExit("iOS-broen: pywin32 mangler, kan ikke sjekke tilgangen til nøkkelfilen. "
                                 "Kjør setup.cmd på nytt.") from None
            if why:
                raise SystemExit(f"iOS-broen: nøkkelfilen {path} {why}. Kjør stop.cmd og start.cmd på nytt.")
        else:
            st = os.stat(path)
            if st.st_mode & 0o077 or st.st_uid != os.getuid():
                raise SystemExit(f"iOS-broen: {path} må eies av deg og ha rettigheter 0600")
        with open(path, encoding="ascii") as f:
            token = f.read().strip()
    except (OSError, UnicodeDecodeError) as e:
        raise SystemExit(f"iOS-broen: fant ikke nøkkelfilen {path} ({e.__class__.__name__})") from None
    if len(token) < TOKEN_MIN_LEN or any(c.isspace() for c in token):
        raise SystemExit(f"iOS-broen: nøkkelfilen {path} er ugyldig (minst {TOKEN_MIN_LEN} tegn)")
    return token


def main():
    ap = argparse.ArgumentParser(description="iOS bridge (127.0.0.1 only)")
    ap.add_argument("--mock", action="store_true", help="fake iPhones, no hardware")
    ap.add_argument("--host", default="127.0.0.1", help="TCP mode: must be 127.0.0.1")
    ap.add_argument("--port", type=int, default=int(os.environ.get("IOS_PORT", "8010")),
                    help="TCP port on 127.0.0.1 (Windows, and development/mock; start.sh on macOS uses --uds)")
    ap.add_argument("--token-file", help="TCP mode: require X-Bridge-Auth signed with this file's contents")
    ap.add_argument("--uds", help="listen on this Unix socket instead of TCP (its folder must be 0700)")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    logging.getLogger("pymobiledevice3").setLevel(logging.WARNING)
    if a.host != "127.0.0.1":
        raise SystemExit("iOS-broen: lytter bare på 127.0.0.1")
    token = None
    listen = {"host": "127.0.0.1", "port": a.port}
    if a.uds:
        if WINDOWS:
            raise SystemExit("iOS-broen: --uds virker ikke på Windows; bruk --port og --token-file")
        if a.token_file:
            raise SystemExit("iOS-broen: --uds og --token-file kan ikke brukes sammen")
        d = os.path.dirname(os.path.abspath(a.uds))
        st = os.stat(d)
        if st.st_mode & 0o077 or st.st_uid != os.getuid():
            raise SystemExit(f"iOS-broen: mappen {d} må eies av deg og ha rettigheter 0700")
        if os.path.exists(a.uds):
            os.unlink(a.uds)
        listen = {"uds": a.uds}
    elif a.token_file:
        token = read_token(a.token_file)
    elif not a.mock:
        # A bare TCP port would let any local program drive the iPhones.
        raise SystemExit("iOS-broen: TCP krever --token-file (eller --uds på macOS)")
    cfg = uvicorn.Config(LocalOnly(make_app(a.mock), token), ws="wsproto", log_level="warning", access_log=False,
                         timeout_graceful_shutdown=2, lifespan="on", ws_max_size=64 * 1024, **listen)
    _Server(cfg).run()


if __name__ == "__main__":
    main()
