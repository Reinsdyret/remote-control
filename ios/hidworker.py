"""Per-iPhone worker, started by bridge.py (never by hand). See PROTOCOL.md.

pymobiledevice3 allows one userspace tunnel per process (PyTCP is a process-global singleton), so
each iPhone gets its own child process. It holds the no-root userspace tunnel, the IndigoHID service
and (on demand) the pasteboard service, and talks to the bridge over stdin/stdout only: one JSON
object per line. It opens no listening sockets.

Lifecycle: start -> import (slow, ~2 s) -> {"loaded"} -> wait for {"open"} -> tunnel + HID ->
{"ready"} -> serve calls. It exits when the tunnel dies (USB reset, unplug), on stdin EOF (the bridge
is gone), on {"exit"} and on SIGTERM. It is never restarted from here; the bridge decides.

  bridge -> worker  {"open": true}
                    {"id": 7, "svc": "hid", "m": "send_digitizer", "a": [0.5, 0.5, 1], "k": {}}
                    {"exit": true}
  worker -> bridge  {"loaded": true}
                    {"ready": true, "ms": 240}
                    {"id": 7, "ok": true, "r": null}
                    {"id": 7, "ok": false, "e": "ValueError(...)", "conn": false}
                    {"fatal": "...", "kind": "no-ddi"}     (open failed; the worker exits)
                    {"closed": "..."}                        (tunnel gone; the worker exits)

Windows: the event loop is a SelectorEventLoop (what pymobiledevice3's own CLI uses there), and stdin is
read by a thread, because neither Windows loop can read an inherited, non-overlapped pipe asynchronously.
SIGTERM does not exist there; the bridge ends the worker with TerminateProcess (proc.kill()) or stdin EOF.

Mount mode (`hidworker.py UDID mount`): open the tunnel, auto-mount the DDI (iOS 27+ installs it as a
cryptex, which needs RSD), print {"mounted": true} or {"fatal": ...}, exit.
"""
import asyncio
import json
import logging
import os
import signal
import sys
import threading
import time

WINDOWS = sys.platform == "win32"
_out = None  # protocol stream (a dup of the original stdout)


def send(obj):
    _out.write(json.dumps(obj, default=repr) + "\n")
    _out.flush()


def classify(e) -> str:
    """Map an open/mount error to a device state from PROTOCOL.md."""
    from pymobiledevice3 import exceptions as X
    if isinstance(e, X.DeveloperModeIsNotEnabledError):
        return "no-devmode"
    if isinstance(e, (X.DeveloperDiskImageServiceError, X.InvalidServiceError)):
        return "no-ddi"
    if isinstance(e, (X.PasswordRequiredError, X.PasscodeRequiredError)):
        return "locked"
    if isinstance(e, (X.NotPairedError, X.PairingError, X.NotTrustedError)):
        return "unpaired"
    return "error"


def is_conn_error(e) -> bool:
    from pymobiledevice3 import exceptions as X
    return isinstance(e, (ConnectionError, OSError, EOFError, asyncio.IncompleteReadError,
                          X.ConnectionTerminatedError, X.NotConnectedError, X.ConnectionFailedError))


def public_coroutines(cls) -> set:
    import inspect
    return {n for n, f in inspect.getmembers(cls, inspect.iscoroutinefunction)
            if not n.startswith("_") and n not in ("connect", "close")}


class _ThreadLineReader:
    """`await readline()` over a blocking stdin read in a daemon thread (Windows). b"" = EOF."""
    def __init__(self, loop):
        self._q = asyncio.Queue()
        stream = sys.stdin.buffer

        def pump():
            try:
                for line in iter(stream.readline, b""):
                    loop.call_soon_threadsafe(self._q.put_nowait, line)
            except (OSError, ValueError, RuntimeError):
                pass
            try:
                loop.call_soon_threadsafe(self._q.put_nowait, b"")
            except RuntimeError:  # loop already closed
                pass
        threading.Thread(target=pump, name="stdin", daemon=True).start()

    async def readline(self) -> bytes:
        line = await self._q.get()
        if not line:
            self._q.put_nowait(b"")  # EOF stays EOF for later readers
        return line


async def stdin_lines():
    loop = asyncio.get_running_loop()
    if WINDOWS:
        return _ThreadLineReader(loop)
    reader = asyncio.StreamReader(limit=1 << 20)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    return reader


def tuplify(v):
    return tuple(tuplify(x) for x in v) if isinstance(v, list) else v


class _FakeTunnel:
    rsd = True

    async def aclose(self):
        pass


class _FakeService:
    def __init__(self, rsd):
        pass

    async def connect(self):
        pass

    def __getattr__(self, name):
        async def ok(*a, **k):
            return None
        return ok


async def run(udid: str, mode: str):
    from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel
    from pymobiledevice3.remote.core_device.hid_service import IndigoHIDService
    from pymobiledevice3.remote.core_device.pasteboard_service import PasteboardService

    classes = {"hid": IndigoHIDService, "pasteboard": PasteboardService}
    allowed = {name: public_coroutines(cls) for name, cls in classes.items()}
    reader = await stdin_lines()

    if mode == "hid":
        send({"loaded": True})
        while True:  # wait for "open" (or EOF/exit) without touching the phone
            line = await reader.readline()
            if not line:
                return
            msg = json.loads(line)
            if msg.get("exit"):
                return
            if msg.get("open"):
                break

    if mode == "mount":
        await mount(udid)
        return

    t0 = time.monotonic()
    try:
        if os.environ.get("IOS_FAKE_WORKER") == "1":  # tests only: no phone, every call succeeds
            tunnel, rsd = _FakeTunnel(), None
            classes = {name: _FakeService for name in classes}
            services = {"hid": _FakeService(None)}
            await asyncio.sleep(0.2)
        else:
            tunnel = UserspaceRsdTunnel(serial=udid, autopair=False, remotepairing_fallback=False)
            rsd = await asyncio.wait_for(tunnel.aopen(), 25)
            services = {"hid": IndigoHIDService(rsd)}
            await asyncio.wait_for(services["hid"].connect(), 15)
    except Exception as e:
        send({"fatal": f"{type(e).__name__}: {e}", "kind": classify(e)})
        return
    send({"ready": True, "ms": round((time.monotonic() - t0) * 1000)})

    queues = {name: asyncio.Queue() for name in classes}
    done = asyncio.Event()

    async def service(name):
        """Executes one service's calls in arrival order (touch/key order matters)."""
        q = queues[name]
        while True:
            msg = await q.get()
            try:
                if name not in services:
                    svc = classes[name](rsd)
                    await asyncio.wait_for(svc.connect(), 15)
                    services[name] = svc
                fn = getattr(services[name], msg["m"])
                r = await fn(*tuplify(msg.get("a") or []), **{k: tuplify(v) for k, v in (msg.get("k") or {}).items()})
                send({"id": msg["id"], "ok": True, "r": r if isinstance(r, (str, int, float, bool, type(None))) else None})
            except Exception as e:
                conn = is_conn_error(e)
                send({"id": msg["id"], "ok": False, "e": f"{type(e).__name__}: {e}", "conn": conn})
                if conn:
                    done.set()

    async def read_calls():
        while True:
            line = await reader.readline()
            if not line:
                break
            msg = json.loads(line)
            if msg.get("exit"):
                break
            svc, m = msg.get("svc"), msg.get("m")
            if svc not in queues or m not in allowed[svc]:
                send({"id": msg.get("id"), "ok": False, "e": f"unknown method {svc}.{m}", "conn": False})
                continue
            queues[svc].put_nowait(msg)
        done.set()

    async def watch_tunnel():
        while tunnel.rsd is not None:  # UserspaceRsdTunnel clears rsd when its transport dies
            await asyncio.sleep(0.25)
        send({"closed": "tunnel transport closed"})
        done.set()

    tasks = [asyncio.create_task(c) for c in (read_calls(), watch_tunnel(), service("hid"), service("pasteboard"))]
    await done.wait()
    for t in tasks:
        t.cancel()
    try:
        await asyncio.wait_for(tunnel.aclose(), 2)
    except BaseException:
        pass


async def mount(udid: str):
    """Auto-mount the DDI: over lockdown below iOS 27, over the RSD tunnel (cryptex) from iOS 27.
    Runs in this throwaway process because the download/personalisation does blocking I/O."""
    from pymobiledevice3.exceptions import AlreadyMountedError, RSDRequiredError
    from pymobiledevice3.lockdown import create_using_usbmux
    from pymobiledevice3.services.mobile_image_mounter import auto_mount
    ld = tunnel = None
    try:
        ld = await create_using_usbmux(serial=udid, autopair=False, connection_type="USB")
        try:
            await asyncio.wait_for(auto_mount(ld), 300)
        except RSDRequiredError:
            from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel
            tunnel = UserspaceRsdTunnel(serial=udid, autopair=False, remotepairing_fallback=False)
            rsd = await asyncio.wait_for(tunnel.aopen(), 25)
            await asyncio.wait_for(auto_mount(rsd), 300)
        send({"mounted": True})
    except AlreadyMountedError:
        send({"mounted": True})
    except Exception as e:
        send({"fatal": f"{type(e).__name__}: {e}", "kind": classify(e)})
    finally:
        for c in (tunnel, ld):
            if c is not None:
                try:
                    await asyncio.wait_for(c.close(), 2)
                except BaseException:
                    pass


def main():
    global _out
    udid, mode = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "hid")
    # Keep stdout for the protocol; anything a library prints goes to stderr (the bridge log).
    # newline="\n": no CRLF on Windows; UTF-8 whatever the console code page is.
    _out = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8", newline="\n")
    try:
        os.dup2(2, 1)
    except OSError:  # no stderr at all (a windowless parent without a log): discard library output
        os.dup2(os.open(os.devnull, os.O_WRONLY), 1)
    sys.stdout = sys.stderr
    logging.basicConfig(level=logging.WARNING, format=f"%(asctime)s hidworker[{udid[-6:]}] %(name)s %(message)s")
    if not WINDOWS:
        signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    signal.signal(signal.SIGINT, signal.SIG_IGN)  # Ctrl-C in the terminal goes to the bridge, which stops us
    try:
        asyncio.run(run(udid, mode), loop_factory=asyncio.SelectorEventLoop if WINDOWS else None)
    except Exception as e:
        try:
            send({"fatal": f"{type(e).__name__}: {e}", "kind": "error"})
        except Exception:
            pass
    # PyTCP may leave non-daemon threads behind; never hang on exit.
    os._exit(0)


if __name__ == "__main__":
    main()
