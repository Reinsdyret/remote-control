"""shotcap: iPhone screen video from developer screenshots, for hosts without ioscap (Windows). Owned by ios-stream.

Route: pymobiledevice3 userspace RSD tunnel (no root, no driver) -> DVT instruments `screenshot` service (needs
Developer Mode and the DDI, same as the HID worker) -> PNG -> PyAV (libx264, zero latency, no B-frames) -> H.264.
The phone renders and PNG-encodes every screenshot itself (~4 MB at 1170x2532), so this is a few frames per second
with ~0.5 s latency, not a real video stream. See docs/windows-ios-video.md for numbers and the alternatives.

Same contract as ioscap (ios/capture/ioscap.swift), so ios/video.py handles both alike:
  stdout: records [u8 kind][u64 BE pts µs][u32 BE length][payload]; kind 0/1 = delta/keyframe Annex-B with SPS/PPS
          in front of every keyframe, 2 = config JSON {"codec","width","height"}, 3 = status JSON {"state","message"}.
  stdin:  'k' = next frame is a keyframe. EOF or 'q' = exit.
  stderr: logs only.
It never opens a socket. It runs in its own process because pymobiledevice3 allows one userspace tunnel per process.

Run: ios/.venv/bin/python -I ios/shotcap.py --udid UDID [--max-size 1600] [--bitrate 4000000] [--parallel 3]
"""
import argparse
import asyncio
import fractions
import json
import os
import struct
import sys
import threading
import time

HDR = struct.Struct(">BQI")
_out = sys.stdout.buffer
_out_lock = threading.Lock()


def log(s: str):
    sys.stderr.write("shotcap: " + s + "\n")
    sys.stderr.flush()


def record(kind: int, pts: int, payload: bytes):
    with _out_lock:
        _out.write(HDR.pack(kind, pts, len(payload)) + payload)
        _out.flush()


_last_status = None


def status(state: str, message):
    global _last_status
    if _last_status == (state, message):
        return
    _last_status = (state, message)
    log(f"status {state}" + (f": {message}" if message else ""))
    record(3, 0, json.dumps({"state": state, "message": message}, ensure_ascii=False).encode())


def classify(e) -> str:
    """Norwegian, user-facing message for a tunnel/service error."""
    from pymobiledevice3 import exceptions as X
    if isinstance(e, X.DeveloperModeIsNotEnabledError):
        return "Slå på Utviklermodus på iPhonen (Innstillinger → Personvern og sikkerhet)"
    if isinstance(e, (X.DeveloperDiskImageServiceError, X.InvalidServiceError)):
        return "Utviklerbildet (DDI) er ikke montert på iPhonen ennå. Venter …"
    if isinstance(e, (X.PasswordRequiredError, X.PasscodeRequiredError)):
        return "Lås opp iPhonen"
    if isinstance(e, (X.NotPairedError, X.PairingError, X.NotTrustedError)):
        return "Lås opp iPhonen og trykk «Stol på»"
    return "Får ikke kontakt med iPhonen for skjermbilder."


# ---- H.264 encoder ----

MAX_SRC = 4096   # largest screenshot side accepted (iPhones are under 3000); bigger = refused before decode/reformat


def png_size(png: bytes):
    """(width, height) from the PNG header (IHDR), or None if it isn't a PNG."""
    if len(png) < 24 or png[:8] != b"\x89PNG\r\n\x1a\n" or png[12:16] != b"IHDR":
        return None
    return int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")


def even(n: int) -> int:
    return max(2, n - n % 2)


class Encoder:
    """PNG bytes in, Annex-B access units out. Re-created (with a new config record) when the size changes."""

    def __init__(self, max_size: int, bitrate: int):
        import av
        self.av = av
        self.max_size, self.bitrate = max_size, bitrate
        self.dec = av.CodecContext.create("png", "r")
        self.enc = None
        self.src = None          # (w, h) of the screenshots the encoder was made for
        self.size = None         # (w, h) encoded
        self.force_key = True
        self.frames = 0

    def _open(self, w: int, h: int):
        if self.max_size and max(w, h) > self.max_size:
            s = self.max_size / max(w, h)
            ow, oh = even(round(w * s)), even(round(h * s))
        else:
            ow, oh = even(w), even(h)
        enc = self.av.CodecContext.create("libx264", "w")
        enc.width, enc.height, enc.pix_fmt = ow, oh, "yuv420p"
        enc.time_base = fractions.Fraction(1, 1_000_000)
        enc.bit_rate = self.bitrate
        enc.framerate = fractions.Fraction(30)  # a hint for rate control/level only; frames come when they come
        # One frame in, one frame out; SPS/PPS repeated in front of every IDR (PROTOCOL.md); IDRs only on request
        # (a new viewer, a dropped frame) or every 10 s.
        enc.options = {"preset": "veryfast", "tune": "zerolatency", "profile": "high",
                       "x264-params": "level=4.1:bframes=0:keyint=infinite:repeat-headers=1:forced-idr=1:scenecut=0"}
        enc.open()
        self.enc, self.src, self.size = enc, (w, h), (ow, oh)
        self.force_key = True
        self.codec = None
        self.last_key = 0.0

    def encode(self, png: bytes, pts: int):
        """-> list of (key, annexb, config-or-None). An oversized screenshot is skipped (status message, no frame)."""
        size = png_size(png)
        if size is None or size[0] > MAX_SRC or size[1] > MAX_SRC or size[0] < 1 or size[1] < 1:
            status("error", f"Skjermbildet fra iPhonen har en ugyldig størrelse ({size[0]}x{size[1]}); hopper over."
                   if size else "Skjermbildet fra iPhonen er ikke et gyldig PNG-bilde; hopper over.")
            return []
        frame = self.dec.decode(self.av.Packet(png))[0]
        if frame.width > MAX_SRC or frame.height > MAX_SRC:
            status("error", f"Skjermbildet fra iPhonen er for stort ({frame.width}x{frame.height}); hopper over.")
            return []
        if self.src != (frame.width, frame.height):
            self._open(frame.width, frame.height)
            log(f"screenshot {frame.width}x{frame.height} ({frame.format.name}) -> {self.size[0]}x{self.size[1]}")
        yuv = frame.reformat(width=self.size[0], height=self.size[1], format="yuv420p")
        yuv.pts = pts
        now = time.monotonic()
        if self.force_key or now - self.last_key > 10:
            yuv.pict_type = self.av.video.frame.PictureType.I
            self.force_key, self.last_key = False, now
        else:
            yuv.pict_type = self.av.video.frame.PictureType.NONE  # the PNG decoder marks every frame I
        out = []
        for p in self.enc.encode(yuv):
            data = bytes(p)
            cfg = None
            if self.codec is None:
                self.codec = codec_string(data)
                if self.codec:
                    cfg = {"codec": self.codec, "width": self.size[0], "height": self.size[1]}
            out.append((bool(p.is_keyframe), data, cfg))
        self.frames += 1
        return out


def codec_string(annexb: bytes):
    """avc1.PPCCLL from the first SPS in an Annex-B buffer, or None."""
    i = 0
    while True:
        i = annexb.find(b"\x00\x00\x01", i)
        if i < 0 or i + 6 > len(annexb):
            return None
        nal = annexb[i + 3:i + 7]
        if nal[0] & 0x1F == 7:
            return "avc1.%02x%02x%02x" % (nal[1], nal[2], nal[3])
        i += 3


# ---- capture ----

async def run(opts):
    from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel
    from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
    from pymobiledevice3.services.dvt.instruments.screenshot import Screenshot

    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    quit_asked = []
    enc = Encoder(opts.max_size, opts.bitrate)

    def stdin_reader():
        # A thread, not asyncio pipes: reading a pipe stdin from asyncio is not portable to Windows.
        try:
            while True:
                b = sys.stdin.buffer.read(1)
                if not b or b == b"q":
                    break
                if b == b"k":
                    enc.force_key = True
        except Exception:
            pass
        quit_asked.append(True)
        loop.call_soon_threadsafe(stop.set)

    threading.Thread(target=stdin_reader, daemon=True).start()

    status("starting", "Starter skjermbilder fra iPhonen …")
    t0 = time.monotonic()
    tunnel = UserspaceRsdTunnel(serial=opts.udid, autopair=False, remotepairing_fallback=False)
    try:
        rsd = await asyncio.wait_for(tunnel.aopen(), 25)
    except Exception as e:
        status("error", classify(e))
        log(f"tunnel failed: {type(e).__name__}: {e}")
        return 4
    log(f"tunnel open in {time.monotonic() - t0:.2f} s")

    stats = {"in": 0, "bytes": 0, "stale": 0, "rtt": 0.0, "enc": 0.0}
    last_req = -1.0           # request time of the newest frame sent; older arrivals are dropped
    enc_lock = asyncio.Lock()
    failed = []

    async def worker(n: int):
        nonlocal last_req
        # One DTX connection per worker: requests on separate connections are served in parallel by the phone,
        # which roughly triples throughput (docs/windows-ios-video.md).
        async with DvtProvider(rsd) as dvt, Screenshot(dvt) as shot:
            if n:
                await asyncio.sleep(n * 0.15)          # stagger the workers so arrivals are spread out
            while not stop.is_set():
                t_req = time.monotonic()
                png = await shot.get_screenshot()
                t_got = time.monotonic()
                stats["in"] += 1
                stats["bytes"] += len(png)
                stats["rtt"] += t_got - t_req
                if t_req < last_req:
                    stats["stale"] += 1
                    continue
                last_req = t_req
                pts = int((t_req - t0) * 1_000_000)
                async with enc_lock:
                    a = time.monotonic()
                    aus = await asyncio.to_thread(enc.encode, png, pts)
                    stats["enc"] += time.monotonic() - a
                for key, data, cfg in aus:
                    if cfg:
                        record(2, 0, json.dumps(cfg).encode())
                        log(f"config {cfg}")
                    if _last_status != ("ok", None):
                        status("ok", None)
                    record(1 if key else 0, pts, data)

    async def guarded(n):
        try:
            await worker(n)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            failed.append(e)
            stop.set()

    async def stats_loop():
        while opts.stats > 0:
            await asyncio.sleep(opts.stats)
            n = stats["in"]
            if n:
                log("stats in=%.2f fps %.1f MB/s rtt=%.0f ms enc=%.1f ms stale=%d %s" % (
                    n / opts.stats, stats["bytes"] / opts.stats / 1e6, stats["rtt"] / n * 1000,
                    stats["enc"] / max(1, n - stats["stale"]) * 1000, stats["stale"],
                    "%dx%d" % enc.size if enc.size else "-"))
            for k in stats:
                stats[k] = 0

    async def watch_tunnel():
        while tunnel.rsd is not None and not stop.is_set():
            await asyncio.sleep(0.25)
        stop.set()

    tasks = [asyncio.create_task(c) for c in (stats_loop(), watch_tunnel(),
                                              *(guarded(n) for n in range(opts.parallel)))]
    await stop.wait()
    for t in tasks:
        t.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    try:
        await asyncio.wait_for(tunnel.aclose(), 2)
    except BaseException:
        pass
    if failed:
        e = failed[0]
        log(f"capture failed: {type(e).__name__}: {e}")
        status("error", classify(e) if not isinstance(e, (ConnectionError, OSError, EOFError))
               else "iPhonen ble koblet fra. Venter på at den kommer tilbake …")
        return 4
    if not quit_asked:
        status("reconnecting", "iPhonen ble koblet fra. Venter på at den kommer tilbake …")
        return 4
    return 0


def main():
    ap = argparse.ArgumentParser(description="iPhone screen as H.264 from developer screenshots")
    ap.add_argument("--udid", required=True)
    ap.add_argument("--max-size", type=int, default=1600, help="long side in pixels, 0 = native")
    ap.add_argument("--bitrate", type=int, default=4_000_000)
    ap.add_argument("--parallel", type=int, default=int(os.environ.get("IOS_SHOT_PARALLEL", "3")),
                    help="screenshot requests in flight (1-8)")
    ap.add_argument("--stats", type=float, default=0, help="seconds between stats lines on stderr (0 = off)")
    ap.add_argument("--name", help="ignored; accepted for ioscap compatibility")
    ap.add_argument("--fps", type=int, help="ignored; the phone sets the pace")
    opts = ap.parse_args()
    opts.parallel = max(1, min(8, opts.parallel))
    try:
        import av  # noqa: F401
    except ImportError:
        status("error", "Python-pakken «av» mangler. Kjør oppsettet på nytt.")
        return 5
    try:
        return asyncio.run(run(opts))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
