"""Video WebSocket for iPhones (see PROTOCOL.md). Owned by ios-stream.

One capture helper per iPhone, shared by every viewer of that phone. Which helper is the backend's choice
(IOS_VIDEO_BACKEND, default "auto"):
- "ioscap" (auto on macOS): `ios/bin/ioscap`, CoreMediaIO + VideoToolbox, native resolution at up to 60 fps.
- "screenshot" (auto elsewhere, i.e. Windows): `ios/shotcap.py`, developer screenshots over the userspace tunnel,
  re-encoded to H.264 with PyAV. A few fps, ~0.5 s behind; see docs/windows-ios-video.md.
Both write the same records, so everything below is shared:
- New viewers start at once: they get the config, the cached last keyframe, and then a fresh keyframe that we ask
  the helper for.
- A slow viewer never makes us buffer: each viewer has a small queue. When it is full we drop that viewer's queued
  frames (latest wins) and skip until the next keyframe, which we ask for.
- The helper stops IDLE_STOP_S after the last viewer leaves, and is restarted with backoff if it dies.
- Starting an ioscap capture resets the iPhone's USB link a few seconds in (VERIFIED), which kills the bridge's HID
  tunnel, so we call device.notify_usb_reset() right after starting it. shotcap does not reset anything.
- In mock mode the same pipeline loops ios/fixtures/mock.h264.

Helper stdout records: [u8 kind][u64 BE pts µs][u32 BE length][payload]. kind 0/1 = delta/keyframe Annex-B (the kind
byte is the WebSocket flag byte, so a frame goes out as kind+pts+payload), 2 = config JSON, 3 = status JSON.
"""
import asyncio
import collections
import inspect
import json
import logging
import os
import struct
import sys
import time
from pathlib import Path

log = logging.getLogger("ios-video")

HERE = Path(__file__).resolve().parent
IOSCAP = HERE / "bin" / "ioscap"
SHOTCAP = HERE / "shotcap.py"
FIXTURE = HERE / "fixtures" / "mock.h264"
MOCK_SIZE = (590, 1278)  # matches fixtures/make-mock.sh
MOCK_FPS = 30

IDLE_STOP_S = float(os.environ.get("IOS_VIDEO_IDLE_STOP", "30"))
MAX_SIZE = int(os.environ.get("IOS_VIDEO_MAX_SIZE", "1600"))     # long side; 0 = native (1170x2532 on an iPhone 14)
BITRATE = int(os.environ.get("IOS_VIDEO_BITRATE", "4000000"))
FPS = int(os.environ.get("IOS_VIDEO_FPS", "60"))
BACKEND = os.environ.get("IOS_VIDEO_BACKEND", "auto").strip().lower()
if BACKEND not in ("ioscap", "screenshot"):
    BACKEND = "ioscap" if sys.platform == "darwin" else "screenshot"
QUEUE_MAX = 6               # frames queued per viewer before we drop (~100 ms at 60 fps)
GOP_MAX_BYTES = 8 << 20     # cap on the cached GOP (mock mode replays it to new viewers)
KEY_REQUEST_MIN_S = 0.25    # rate limit for keyframe requests to the helper

HDR = struct.Struct(">BQI")


async def video_ws(ws, device, mock: bool):
    """WS /video?udid=…: one viewer. Returns when the viewer leaves."""
    await ws.accept()
    _limit_send_buffers(ws)
    stream = _stream_for(device, mock)
    sub = _Viewer(stream)
    stream.subscribe(sub)

    async def incoming():
        try:
            while True:
                msg = await ws.receive()
                if msg.get("type") == "websocket.disconnect":
                    break
        except Exception:
            pass
        sub.close()

    reader = asyncio.create_task(incoming())
    try:
        while not sub.closed:
            await sub.wait()
            while sub.queue and not sub.closed:
                item = sub.pop()
                if isinstance(item, str):
                    await ws.send_text(item)
                else:
                    await ws.send_bytes(item)
    except Exception as e:  # disconnects surface as different exception types depending on timing
        log.debug("viewer %s gone: %r", device.udid, e)
    finally:
        stream.unsubscribe(sub)
        reader.cancel()
        try:
            await ws.close()
        except Exception:
            pass


def _limit_send_buffers(ws):
    """Best effort: keep the socket buffers small so a slow viewer backs up into our queue (where we drop) instead of
    into kernel buffers (where frames go stale). Without this, macOS loopback buffered ~7 s of mock video before the
    first drop. Reaches uvicorn's protocol through the ASGI send callable; does nothing if that's not possible."""
    try:
        transport = _find_transport(getattr(ws, "_send", None))
        if transport is None:
            log.debug("send buffers not limited: transport not found")
            return
        transport.set_write_buffer_limits(high=64 * 1024, low=16 * 1024)
        sock = transport.get_extra_info("socket")
        if sock is not None:
            import socket
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 128 * 1024)
    except Exception as e:
        log.debug("could not limit send buffers: %r", e)


def _find_transport(fn, depth=0):
    """Starlette wraps uvicorn's send() in closures; follow them to the protocol object that owns the transport."""
    if fn is None or depth > 8:
        return None
    t = getattr(getattr(fn, "__self__", None), "transport", None)
    if t is not None and hasattr(t, "set_write_buffer_limits"):
        return t
    for cell in getattr(fn, "__closure__", None) or ():
        try:
            c = cell.cell_contents
        except ValueError:
            continue
        if callable(c):
            t = _find_transport(c, depth + 1)
            if t is not None:
                return t
    return None


# ---- viewers ----

class _Viewer:
    def __init__(self, stream):
        self.stream = stream
        self.queue = collections.deque()  # str (JSON text) or bytes (frame message)
        self.frames = 0                   # frame messages in the queue
        self.need_key = False
        self.closed = False
        self.dropped = 0
        self._event = asyncio.Event()

    def close(self):
        self.closed = True
        self._event.set()

    async def wait(self):
        if not self.queue and not self.closed:
            self._event.clear()
            await self._event.wait()

    def pop(self):
        item = self.queue.popleft()
        if isinstance(item, bytes):
            self.frames -= 1
        return item

    def push_text(self, text: str):
        self.queue.append(text)
        self._event.set()

    def push_frame(self, msg: bytes, key: bool, force=False):
        if self.need_key and not key:
            return
        if key:
            self.need_key = False
        if self.frames >= QUEUE_MAX and not force:
            # Too slow: throw away what's queued (keep text messages) and restart at the next keyframe.
            n = self.frames
            self.queue = collections.deque(x for x in self.queue if isinstance(x, str))
            self.frames = 0
            self.dropped += n
            if not key:
                self.need_key = True
                self.stream.request_keyframe()
                self.dropped += 1
                return
        self.queue.append(msg)
        self.frames += 1
        self._event.set()


# ---- one stream per iPhone ----

_streams: dict = {}


def _stream_for(device, mock: bool) -> "_Stream":
    key = (device.udid, mock)
    s = _streams.get(key)
    if s is None or s.stopping:
        s = _streams[key] = _Stream(device, mock)
    return s


class _Stream:
    def __init__(self, device, mock: bool):
        self.device, self.mock, self.udid = device, mock, device.udid
        self.viewers: set = set()
        self.config = None        # JSON text of the last config message
        self.status = None        # JSON text of the last status message (None when all is well)
        self.gop: list = []       # [keyframe msg, delta msgs…] since the last keyframe
        self.gop_bytes = 0
        self.source = None
        self.task = None
        self.stopping = False
        self._idle = None
        self._last_key_req = 0.0

    # viewers
    def subscribe(self, v: _Viewer):
        if self._idle:
            self._idle.cancel()
            self._idle = None
        self.viewers.add(v)
        if self.config:
            v.push_text(self.config)
        if self.status:
            v.push_text(self.status)
        if self.gop:
            v.push_frame(self.gop[0], True, force=True)   # instant picture, possibly a little old
            if self.source and self.source.keyframes_on_demand:
                v.need_key = True                         # skip deltas until the fresh keyframe below
            else:
                for m in self.gop[1:]:
                    v.push_frame(m, False, force=True)
        self.request_keyframe(force=True)
        if self.task is None:
            self.task = asyncio.create_task(self._run())
        log.info("%s: viewer joined (%d watching)", self.udid, len(self.viewers))

    def unsubscribe(self, v: _Viewer):
        if v not in self.viewers:
            return
        self.viewers.discard(v)
        v.close()
        log.info("%s: viewer left (%d watching, dropped %d frames)", self.udid, len(self.viewers), v.dropped)
        if not self.viewers and not self.stopping:
            self._idle = asyncio.get_running_loop().call_later(IDLE_STOP_S, lambda: asyncio.ensure_future(self.stop()))

    def request_keyframe(self, force=False):
        now = time.monotonic()
        if self.source and (force or now - self._last_key_req >= KEY_REQUEST_MIN_S):
            self._last_key_req = now
            self.source.request_keyframe()

    def _broadcast_text(self, obj: dict):
        text = json.dumps(obj, ensure_ascii=False)
        for v in self.viewers:
            v.push_text(text)
        return text

    # lifecycle
    async def stop(self):
        if self.stopping:
            return
        self.stopping = True
        if _streams.get((self.udid, self.mock)) is self:
            del _streams[(self.udid, self.mock)]
        log.info("%s: no viewers for %.0f s, stopping capture", self.udid, IDLE_STOP_S)
        if self.source:
            await self.source.stop()
        if self.task:
            self.task.cancel()

    async def _run(self):
        backoff = 1.0
        while not self.stopping:
            self.source = _MockSource() if self.mock else _HelperSource(self.device)
            started = time.monotonic()
            try:
                await self.source.start()
                if getattr(self.source, "resets_usb", False):
                    await _maybe_await(getattr(self.device, "notify_usb_reset", lambda: None)())
                self.request_keyframe(force=True)
                async for kind, pts, payload in self.source.records():
                    self._dispatch(kind, pts, payload)
            except asyncio.CancelledError:
                break
            except Exception as e:
                log.exception("%s: capture source failed: %r", self.udid, e)
            await self.source.stop()
            if self.stopping:
                break
            backoff = 1.0 if time.monotonic() - started > 30 else min(backoff * 2, 30.0)
            rc = getattr(self.source, "returncode", None)
            log.warning("%s: capture helper exited (rc=%s); restarting in %.0f s", self.udid, rc, backoff)
            msg = (self.source.last_error or "Bildeopptaket stoppet.") + f" Prøver igjen om {backoff:.0f} s …"
            self.status = self._broadcast_text({"t": "status", "state": "reconnecting", "message": msg})
            await asyncio.sleep(backoff)

    def _dispatch(self, kind: int, pts: int, payload: bytes):
        if kind in (0, 1):
            key = kind == 1
            msg = bytes([kind]) + pts.to_bytes(8, "big") + payload
            if key:
                self.gop, self.gop_bytes = [msg], len(msg)
            elif self.gop and self.gop_bytes + len(msg) <= GOP_MAX_BYTES:
                self.gop.append(msg)
                self.gop_bytes += len(msg)
            elif self.gop:
                self.gop, self.gop_bytes = [self.gop[0]], len(self.gop[0])
            if self.status:
                # Frames are flowing again: tell viewers the problem is gone.
                self.status = None
                self._broadcast_text({"t": "status", "state": "ok", "message": None})
            for v in self.viewers:
                v.push_frame(msg, key)
        elif kind == 2:
            cfg = json.loads(payload)
            self.config = self._broadcast_text({"t": "config", "codec": cfg["codec"],
                                                "width": cfg["width"], "height": cfg["height"]})
            self.gop, self.gop_bytes = [], 0
        elif kind == 3:
            st = json.loads(payload)
            obj = {"t": "status", "state": st.get("state"), "message": st.get("message")}
            if st.get("state") == "ok":
                self.status = None
                self._broadcast_text(obj)
            else:
                self.status = self._broadcast_text(obj)


async def _maybe_await(x):
    if inspect.isawaitable(x):
        await x


# ---- sources ----

def _ioscap_understands_eq() -> bool:
    """ioscap parses "--opt=value" since it was built from a source no older than the binary."""
    try:
        src = max(p.stat().st_mtime for p in (HERE / "capture").glob("*.swift"))
        return IOSCAP.stat().st_mtime >= src
    except (OSError, ValueError):
        return False


class _HelperSource:
    """Runs the capture helper (ios/bin/ioscap or ios/shotcap.py, see BACKEND) for one iPhone and yields its stdout
    records."""
    keyframes_on_demand = True

    def __init__(self, device, backend=None):
        self.device = device
        self.backend = backend or BACKEND
        self.resets_usb = self.backend == "ioscap"
        self.proc = None
        self.returncode = None
        self.last_error = None
        self._stderr_task = None

    async def start(self):
        if self.backend == "screenshot":
            exe = [sys.executable, "-I", str(SHOTCAP)]
        else:
            if not IOSCAP.exists():
                self.last_error = "Opptaksprogrammet mangler (ios/bin/ioscap). Kjør ./setup.sh."
                raise FileNotFoundError(str(IOSCAP))
            exe = [str(IOSCAP)]
        # "--opt=value": a value from the phone (the name is set by its user) can never be taken for an option,
        # e.g. a name starting with "-". An ioscap built before it understood "=" gets the old form (both are safe
        # for its parser, which always takes the next argument as the value); ./setup.sh rebuilds it.
        eq = self.backend == "screenshot" or _ioscap_understands_eq()
        opt = (lambda k, v: [f"{k}={v}"]) if eq else (lambda k, v: [k, v])
        args = exe + opt("--udid", self.device.udid) + opt("--max-size", str(MAX_SIZE)) + opt("--fps", str(FPS)) \
            + opt("--bitrate", str(BITRATE)) + opt("--stats", "60")
        name = (getattr(self.device, "info", None) or {}).get("name")
        if name:
            args += opt("--name", name)
        self.proc = await asyncio.create_subprocess_exec(
            *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        log.info("%s: started %s pid %d", self.device.udid, self.backend, self.proc.pid)
        self._stderr_task = asyncio.create_task(self._pump_stderr())

    async def _pump_stderr(self):
        async for line in self.proc.stderr:
            log.info("%s: %s", self.device.udid[-8:], line.decode(errors="replace").rstrip())

    async def records(self):
        r = self.proc.stdout
        try:
            while True:
                kind, pts, n = HDR.unpack(await r.readexactly(HDR.size))
                payload = await r.readexactly(n) if n else b""
                if kind == 3:
                    try:
                        st = json.loads(payload)
                        if st.get("state") == "error":
                            self.last_error = st.get("message")
                    except ValueError:
                        pass
                yield kind, pts, payload
        except asyncio.IncompleteReadError:
            return

    def request_keyframe(self):
        try:
            if self.proc and self.proc.stdin and not self.proc.stdin.is_closing():
                self.proc.stdin.write(b"k")
        except (BrokenPipeError, ConnectionResetError, RuntimeError):
            pass

    async def stop(self):
        p = self.proc
        if p is None:
            return
        if p.returncode is None:
            try:
                p.stdin.close()             # EOF on stdin = clean exit
                await asyncio.wait_for(p.wait(), 3)
            except (asyncio.TimeoutError, Exception):
                if p.returncode is None:
                    p.terminate()
                    try:
                        await asyncio.wait_for(p.wait(), 2)
                    except asyncio.TimeoutError:
                        p.kill()
                        await p.wait()
        self.returncode = p.returncode
        if self._stderr_task:
            try:
                await asyncio.wait_for(self._stderr_task, 1)
            except (asyncio.TimeoutError, Exception):
                self._stderr_task.cancel()


_mock_aus = None


def _load_fixture():
    """Split the Annex-B fixture into access units (split on AUD NALs, which are dropped) -> [(key, au_bytes)]."""
    global _mock_aus
    if _mock_aus is None:
        data = FIXTURE.read_bytes()
        starts, i = [], 0
        while True:
            i = data.find(b"\x00\x00\x01", i)
            if i < 0:
                break
            starts.append(i + 3)
            i += 3
        nals = []
        for k, s in enumerate(starts):
            e = starts[k + 1] - 3 if k + 1 < len(starts) else len(data)
            while e > s and data[e - 1] == 0:   # trailing zero of a 4-byte start code
                e -= 1
            nals.append(data[s:e])
        aus, cur = [], []
        for nal in nals:
            t = nal[0] & 0x1F
            if t == 9:
                if cur:
                    aus.append(cur)
                cur = []
                continue
            cur.append(nal)
        if cur:
            aus.append(cur)
        _mock_aus = [(any(n[0] & 0x1F == 5 for n in au), b"".join(b"\x00\x00\x00\x01" + n for n in au)) for au in aus]
        sps = next(n for au in aus for n in au if n[0] & 0x1F == 7)
        _load_fixture.codec = "avc1.%02x%02x%02x" % (sps[1], sps[2], sps[3])
    return _mock_aus


class _MockSource:
    """Loops the fixture at MOCK_FPS through the same record pipeline as the helper."""
    keyframes_on_demand = False
    returncode = None
    last_error = None

    def __init__(self):
        self._stop = False

    async def start(self):
        _load_fixture()

    async def records(self):
        aus = _load_fixture()
        w, h = MOCK_SIZE
        yield 2, 0, json.dumps({"codec": _load_fixture.codec, "width": w, "height": h}).encode()
        t0 = time.monotonic()
        n = 0
        while not self._stop:
            key, au = aus[n % len(aus)]
            yield (1 if key else 0), int(n * 1_000_000 / MOCK_FPS), au
            n += 1
            delay = t0 + n / MOCK_FPS - time.monotonic()
            await asyncio.sleep(max(0, delay))

    def request_keyframe(self):
        pass

    async def stop(self):
        self._stop = True
