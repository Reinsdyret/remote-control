"""Capture helpers without hardware: video.py passes user-controlled values as "--opt=value", shotcap.py accepts that
form (a name starting with "-" stays a value) and refuses screenshots larger than 4096x4096 before decoding.

Run:  ios/.venv/bin/python -m unittest discover -s tests -v
"""
import io
import json
import os
import struct
import sys
import unittest
import zlib

IOS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ios")
sys.path.insert(0, IOS)


def png(w: int, h: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    chunk = b"IHDR" + ihdr
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", len(ihdr)) + chunk + struct.pack(">I", zlib.crc32(chunk))


class ShotcapLimits(unittest.TestCase):
    def setUp(self):
        import shotcap
        self.s = shotcap
        self.buf = io.BytesIO()
        self._out, shotcap._out = shotcap._out, self.buf
        shotcap._last_status = None

    def tearDown(self):
        self.s._out = self._out

    def records(self):
        data, out = self.buf.getvalue(), []
        while data:
            kind, _pts, n = self.s.HDR.unpack(data[:self.s.HDR.size])
            out.append((kind, data[self.s.HDR.size:self.s.HDR.size + n]))
            data = data[self.s.HDR.size + n:]
        return out

    def test_png_size(self):
        self.assertEqual(self.s.png_size(png(1170, 2532)), (1170, 2532))
        self.assertIsNone(self.s.png_size(b"not a png at all, not at all"))

    def test_oversized_frame_skipped_with_status(self):
        enc = object.__new__(self.s.Encoder)   # no PyAV needed: refused before the decoder is touched
        enc.dec = None
        for w, h in ((4097, 100), (100, 4097), (100000, 100000), (0, 10)):
            self.s._last_status = None
            self.assertEqual(enc.encode(png(w, h), 0), [], (w, h))
        self.assertEqual(enc.encode(b"garbage" * 10, 0), [])
        recs = self.records()
        self.assertTrue(recs and all(k == 3 for k, _ in recs))
        self.assertEqual(json.loads(recs[0][1])["state"], "error")

    def test_name_with_equals_form(self):
        try:
            import av  # noqa: F401
        except ImportError:
            self.skipTest("PyAV not installed (only in the Windows lock file)")
        old, orig = sys.argv, self.s.run
        seen = {}

        async def fake_run(opts):
            seen.update(vars(opts))
            return 0
        try:
            sys.argv = ["shotcap.py", "--udid=00008110-X", "--name=--list -h", "--max-size=1600", "--fps=60",
                        "--bitrate=4000000", "--stats=60"]
            self.s.run = fake_run
            self.s.main()
        finally:
            sys.argv, self.s.run = old, orig
        self.assertEqual(seen["name"], "--list -h")
        self.assertEqual(seen["udid"], "00008110-X")


class VideoArgs(unittest.TestCase):
    def test_screenshot_backend_uses_equals(self):
        import asyncio
        import video

        captured = {}

        async def fake_exec(*args, **kw):
            captured["args"] = args
            raise RuntimeError("stop here")

        class Dev:
            udid = "00008110-X"
            info = {"name": "-evil --list"}

        src = video._HelperSource(Dev(), backend="screenshot")
        orig = asyncio.create_subprocess_exec
        asyncio.create_subprocess_exec = fake_exec
        try:
            with self.assertRaises(RuntimeError):
                asyncio.run(src.start())
        finally:
            asyncio.create_subprocess_exec = orig
        args = list(captured["args"])
        self.assertIn("--name=-evil --list", args)
        self.assertIn("--udid=00008110-X", args)
        self.assertNotIn("--name", args)


if __name__ == "__main__":
    unittest.main()
