"""Bridge side of the per-iPhone worker (hidworker.py): spawning, the call proxy, reconnect with backoff.

One Session per iPhone. It always keeps a worker process around: either "loaded" (imports done, phone
untouched) or "open" (tunnel + HID up). Reconnecting therefore costs only the tunnel setup (~0.3 s),
not the ~2 s Python import. Calls are pipelined: each one is a line on the worker's stdin and a future
here, so back-to-back touch/key events don't wait for each other's round trip.
"""
import asyncio
import itertools
import math
import json
import logging
import os
import subprocess
import sys
import time

log = logging.getLogger("ios-bridge")

HERE = os.path.dirname(os.path.abspath(__file__))
WORKER = os.path.join(HERE, "hidworker.py")

OPEN_TIMEOUT = 35       # tunnel + service, worker side has its own 25 s + 15 s limits
CALL_TIMEOUT = {"hid": 10, "pasteboard": 20}
BACKOFF = [0.5, 1, 2, 4, 8, 15]   # seconds between failed reconnect attempts (capped)
GIVE_UP_AFTER = 12                # consecutive failures before a background retry loop stops
MAX_BACKOFF_WAIT = 3                # get() fails fast if the next attempt is further away than this
AUTO_RECONNECT_WINDOW = 120       # reconnect in the background if used within this many seconds
# Windows: no console window per worker. asyncio needs the ProactorEventLoop for child pipes there, which is
# uvicorn's default on win32.
SPAWN_FLAGS = {"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}


class SessionUnavailable(ConnectionError):
    """The iPhone's HID/pasteboard session is not available right now. `message` is Norwegian."""
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class RemoteCallError(RuntimeError):
    """The phone-side call itself failed (bad arguments etc.); the session is still fine."""


def service_methods() -> dict:
    """Forwardable methods per service: the public coroutines of the pymobiledevice3 classes."""
    import inspect
    from pymobiledevice3.remote.core_device.hid_service import IndigoHIDService
    from pymobiledevice3.remote.core_device.pasteboard_service import PasteboardService
    out = {}
    for name, cls in (("hid", IndigoHIDService), ("pasteboard", PasteboardService)):
        out[name] = {n for n, f in inspect.getmembers(cls, inspect.iscoroutinefunction)
                     if not n.startswith("_") and n not in ("connect", "close")}
    return out


METHODS = service_methods()


class ServiceProxy:
    """What device.hid() / device.pasteboard() return: `await proxy.send_button(0x0C, 0xE9, 1)`."""
    def __init__(self, session: "Session", svc: str):
        self._session, self._svc = session, svc

    def __getattr__(self, name):
        if name not in METHODS[self._svc]:
            raise AttributeError(f"{self._svc} has no forwarded method {name!r}")

        async def call(*a, **k):
            return await self._session.call(self._svc, name, a, k)
        call.__name__ = name
        return call

    def __repr__(self):
        return f"<ServiceProxy {self._svc} {self._session.udid}>"


class _Worker:
    def __init__(self, proc: asyncio.subprocess.Process):
        self.proc = proc
        self.loaded = asyncio.get_running_loop().create_future()
        self.opened = asyncio.get_running_loop().create_future()
        self.pending: dict[int, asyncio.Future] = {}
        self.state = "loading"          # loading | loaded | opening | open | dead
        self.reader: asyncio.Task | None = None

    def write(self, obj) -> None:
        if self.state == "dead" or self.proc.stdin is None or self.proc.stdin.is_closing():
            raise SessionUnavailable("Mistet forbindelsen med iPhonen")
        self.proc.stdin.write((json.dumps(obj) + "\n").encode())

    def kill(self) -> None:
        self.state = "dead"
        if self.proc.returncode is None:
            try:
                self.proc.kill()  # SIGKILL on POSIX, TerminateProcess on Windows
            except (ProcessLookupError, OSError):
                pass


class Session:
    def __init__(self, udid: str, on_fatal=None):
        self.udid = udid
        self.on_fatal = on_fatal          # callback(kind, message) when opening reports a device state
        self._w: _Worker | None = None
        self._ids = itertools.count(1)
        self._connect: asyncio.Task | None = None
        self._fails = 0
        self._next_try = 0.0
        self._last_use = 0.0
        self._closed = False
        self._enabled = False             # the device is ready; may we touch it?
        self.last_error: str | None = None
        self._spawning: asyncio.Task | None = None
        self._attempt_evt = asyncio.Event()  # set (and replaced) after every connect attempt

    # ---------- public ----------
    @property
    def connected(self) -> bool:
        return self._w is not None and self._w.state == "open"

    def enable(self, on: bool) -> None:
        """Called by discovery: on when the device is ready, off when it's not (or gone)."""
        if on == self._enabled:
            return
        self._enabled = on
        if on:
            self._ensure_loaded()
        else:
            self.drop("ikke klar")

    async def get(self, svc: str) -> ServiceProxy:
        self._last_use = time.monotonic()
        if self.connected:
            return ServiceProxy(self, svc)
        if not self._enabled or self._closed:
            raise SessionUnavailable(self.last_error or "iPhonen er ikke klar")
        task = self._start_connect()
        wait = self._next_try - time.monotonic()
        if wait > MAX_BACKOFF_WAIT:
            # Backing off after failures: answer now instead of holding the caller (control) hostage.
            raise SessionUnavailable(f"Får ikke kontakt med iPhonen, prøver igjen om {math.ceil(wait)} s")
        # Wait for the outcome of the next attempt (shared by all callers), not for the whole retry loop.
        attempt = asyncio.ensure_future(self._attempt_evt.wait())
        try:
            await asyncio.wait({attempt, asyncio.shield(task)}, timeout=max(wait, 0) + OPEN_TIMEOUT + 5,
                               return_when=asyncio.FIRST_COMPLETED)
        finally:
            attempt.cancel()
        if not self.connected:
            raise SessionUnavailable(self.last_error or "Får ikke kontakt med iPhonen")
        return ServiceProxy(self, svc)

    async def call(self, svc: str, method: str, a, k):
        self._last_use = time.monotonic()
        w = self._w
        if w is None or w.state != "open":
            # Reconnect transparently (with backoff) instead of failing the first call after a drop.
            await self.get(svc)
            w = self._w
        cid = next(self._ids)
        fut = asyncio.get_running_loop().create_future()
        w.pending[cid] = fut
        try:
            w.write({"id": cid, "svc": svc, "m": method, "a": list(a), "k": k})
            return await asyncio.wait_for(fut, CALL_TIMEOUT[svc])
        except asyncio.TimeoutError:
            log.warning("[%s] %s.%s timed out; killing the worker", self.udid[-6:], svc, method)
            self._lost(w, "svarte ikke")
            raise SessionUnavailable("iPhonen svarte ikke, kobler til på nytt") from None
        finally:
            w.pending.pop(cid, None)

    def notify_usb_reset(self) -> None:
        """The phone's USB link was (or is being) reset: drop the tunnel, reconnect if in use."""
        if self._w is not None and self._w.state in ("opening", "open"):
            log.info("[%s] USB reset: dropping the session", self.udid[-6:])
            self._lost(self._w, "USB ble tilbakestilt", expected=True)

    def drop(self, reason: str) -> None:
        """Kill everything for this phone (not ready, unplugged). No reconnect until enabled again."""
        if self._connect is not None:
            if self._connect is not asyncio.current_task():  # on_fatal -> set_state -> drop runs inside it
                self._connect.cancel()
            self._connect = None
        if self._w is not None:
            self._fail_pending(self._w, reason)
            self._w.kill()
            self._w = None
        if self._enabled and not self._closed:
            self._ensure_loaded()

    async def close(self) -> None:
        self._closed = True
        self._enabled = False
        w = self._w
        self.drop("bridge stopper")
        if self._spawning is not None and not self._spawning.done():
            # Never cancel a spawn (CPython can hang cleaning up a half-created subprocess); it sees
            # _closed and kills its own process.
            try:
                await asyncio.wait_for(asyncio.shield(self._spawning), 3)
            except (asyncio.TimeoutError, Exception):
                pass
        if w is not None:
            try:
                await asyncio.wait_for(w.proc.wait(), 2)
            except asyncio.TimeoutError:
                pass

    # ---------- internals ----------
    def _ensure_loaded(self) -> asyncio.Task | None:
        """Start a worker (imports only, phone untouched) unless one is alive or being started."""
        if self._closed or not self._enabled:
            return None
        if self._w is not None and self._w.state != "dead":
            return None
        if self._spawning is None or self._spawning.done():
            self._spawning = asyncio.get_running_loop().create_task(self._spawn())
        return self._spawning

    async def _spawn(self) -> None:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-I", WORKER, self.udid,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=None, limit=1 << 20,
            **SPAWN_FLAGS)
        w = _Worker(proc)
        if self._closed or not self._enabled or (self._w is not None and self._w.state != "dead"):
            w.kill()  # raced with drop()/close()
            return
        self._w = w
        w.reader = asyncio.get_running_loop().create_task(self._read(w))

    async def _read(self, w: _Worker) -> None:
        try:
            while True:
                line = await w.proc.stdout.readline()
                if not line:
                    break
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if "id" in msg:
                    fut = w.pending.get(msg["id"])
                    if fut is not None and not fut.done():
                        if msg.get("ok"):
                            fut.set_result(msg.get("r"))
                        elif msg.get("conn"):
                            fut.set_exception(SessionUnavailable("Mistet forbindelsen med iPhonen"))
                        else:
                            fut.set_exception(RemoteCallError(msg.get("e")))
                elif msg.get("loaded"):
                    w.state = "loaded"
                    if not w.loaded.done():
                        w.loaded.set_result(True)
                elif msg.get("ready"):
                    w.state = "open"
                    log.info("[%s] HID session open (%s ms)", self.udid[-6:], msg.get("ms"))
                    if not w.opened.done():
                        w.opened.set_result(True)
                elif "fatal" in msg:
                    if not w.opened.done():
                        w.opened.set_exception(_Fatal(msg.get("kind", "error"), msg["fatal"]))
                elif "closed" in msg:
                    log.info("[%s] worker: %s", self.udid[-6:], msg["closed"])
        except Exception:
            log.exception("[%s] worker reader failed", self.udid[-6:])
        finally:
            if w.state != "dead":
                self._lost(w, "forbindelsen ble brutt")
            for f in (w.loaded, w.opened):
                if not f.done():
                    f.set_exception(SessionUnavailable("Mistet forbindelsen med iPhonen"))
                    f.exception()  # mark retrieved

    def _fail_pending(self, w: _Worker, reason: str) -> None:
        for fut in w.pending.values():
            if not fut.done():
                fut.set_exception(SessionUnavailable(f"Mistet forbindelsen med iPhonen ({reason})"))
        w.pending.clear()

    def _lost(self, w: _Worker, reason: str, expected: bool = False) -> None:
        if w.state == "dead":
            return
        was_open = w.state == "open"
        w.kill()
        self._fail_pending(w, reason)
        if self._w is w:
            self._w = None
        if self._closed or not self._enabled:
            return
        if was_open:
            log.info("[%s] session lost (%s)", self.udid[-6:], reason)
        if expected:
            # The phone re-enumerates for a couple of seconds after a USB reset.
            self._next_try = max(self._next_try, time.monotonic() + 2)
        self._ensure_loaded()
        if was_open and time.monotonic() - self._last_use < AUTO_RECONNECT_WINDOW:
            self._start_connect()

    def _start_connect(self) -> asyncio.Task:
        if self._connect is None or self._connect.done():
            self._connect = asyncio.get_running_loop().create_task(self._connect_loop())
        return self._connect

    async def _connect_loop(self) -> None:
        """Single-flight reconnect. Spaced by BACKOFF; gives up after GIVE_UP_AFTER failures in a row
        (the next get() starts a new loop, still spaced by the capped backoff)."""
        for _ in range(GIVE_UP_AFTER):
            if self._closed or not self._enabled:
                return
            delay = self._next_try - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            try:
                await self._open_once()
                self._fails = 0
                self._next_try = 0.0
                self.last_error = None
                return
            except asyncio.CancelledError:
                raise
            except _Fatal as e:
                self._failed(e.message)
                if self.on_fatal:
                    self.on_fatal(e.kind, e.message)
                if e.kind != "error":
                    return  # a device state (locked, no DDI...): discovery takes it from here
            except Exception as e:
                self._failed(f"{type(e).__name__}: {e}")
            finally:
                evt, self._attempt_evt = self._attempt_evt, asyncio.Event()
                evt.set()

    def _failed(self, err: str) -> None:
        self._fails += 1
        self.last_error = "Får ikke kontakt med iPhonen, prøver igjen"
        self._next_try = time.monotonic() + BACKOFF[min(self._fails, len(BACKOFF)) - 1]
        log.warning("[%s] HID connect failed (%d): %s", self.udid[-6:], self._fails, err)

    async def _open_once(self) -> None:
        spawning = self._ensure_loaded()
        if spawning is not None:
            await asyncio.shield(spawning)
        w = self._w
        if w is None or w.state == "dead":
            raise SessionUnavailable("Fikk ikke startet hjelpeprosessen for iPhonen")
        if w.state == "open":
            return
        try:
            await asyncio.wait_for(asyncio.shield(w.loaded), 30)
            if w.state == "loaded":
                w.state = "opening"
                w.write({"open": True})
            await asyncio.wait_for(asyncio.shield(w.opened), OPEN_TIMEOUT)
        except asyncio.TimeoutError:
            self._lost(w, "tidsavbrudd")
            raise SessionUnavailable("tidsavbrudd mot iPhonen") from None
        except BaseException:
            if w.state != "open":
                w.kill()
                if self._w is w:
                    self._w = None
                self._ensure_loaded()
            raise


class _Fatal(Exception):
    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind, self.message = kind, message


async def run_mount_worker(udid: str, timeout: float = 330) -> None:
    """iOS 27+: mount the DDI over RSD in a one-shot worker. Raises on failure."""
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-I", WORKER, udid, "mount",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=None, **SPAWN_FLAGS)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except BaseException:
        if proc.returncode is None:
            proc.kill()
        raise
    for line in out.decode(errors="replace").splitlines():
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get("mounted"):
            return
        if "fatal" in msg:
            raise _Fatal(msg.get("kind", "error"), msg["fatal"])
    raise RuntimeError("mount-worker avsluttet uten svar")
