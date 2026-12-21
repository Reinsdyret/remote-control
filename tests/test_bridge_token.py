"""Bridge transport tests (no hardware): the bridge in TCP + signed-auth mode (Windows' transport, testable on
macOS: single-use X-Bridge-Auth, replay/stale/wrong-path refused) and the HID worker's Windows code path
(thread stdin reader, selector loop, no SIGTERM).

Run:  ios/.venv/bin/python -m unittest discover -s tests -v
"""
import hashlib
import hmac
import http.client
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRIDGE = os.path.join(ROOT, "ios", "bridge.py")
IOS = os.path.join(ROOT, "ios")
PY = sys.executable
UDID = "00008110-MOCK00000000"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def write_token(d: str, token: str, mode: int = 0o600) -> str:
    p = os.path.join(d, "bridge.token")
    with open(p, "w") as f:
        f.write(token)
    os.chmod(p, mode)
    return p


def run_bridge_expect_exit(*args, timeout=30) -> tuple[int, str]:
    p = subprocess.run([PY, "-I", BRIDGE, *args], capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout + p.stderr


def ws_upgrade(port: int, path: str, headers: dict) -> int:
    """Send a WebSocket upgrade; return the HTTP status of the answer."""
    req = (f"GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           f"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n")
    for k, v in headers.items():
        req += f"{k}: {v}\r\n"
    with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
        s.sendall((req + "\r\n").encode())
        data = b""
        while b"\r\n" not in data:
            chunk = s.recv(4096)
            if not chunk:
                break
            data += chunk
    return int(data.split(b" ", 2)[1])


def sign(token: str, method: str, target: str, ts_ms=None, nonce=None) -> str:
    """X-Bridge-Auth, computed independently of bridge.py (same formula as the proxy and status.ps1)."""
    ts_ms = int(time.time() * 1000) if ts_ms is None else ts_ms
    nonce = secrets.token_hex(8) if nonce is None else nonce
    mac = hmac.new(token.encode(), f"{ts_ms}|{nonce}|{method}|{target}".encode(), hashlib.sha256).hexdigest()
    return f"{ts_ms}.{nonce}.{mac}"


class TokenBridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.token = secrets.token_hex(32)
        cls.token_file = write_token(cls.tmp.name, cls.token)
        cls.port = free_port()
        cls.proc = subprocess.Popen([PY, "-I", BRIDGE, "--mock", "--host", "127.0.0.1", "--port", str(cls.port),
                                     "--token-file", cls.token_file],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                socket.create_connection(("127.0.0.1", cls.port), timeout=0.5).close()
                return
            except OSError:
                if cls.proc.poll() is not None:
                    raise RuntimeError("bridge exited")
                time.sleep(0.2)
        raise RuntimeError("bridge did not start")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(10)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.tmp.cleanup()

    def auth(self, target="/devices", method="GET", **kw) -> dict:
        return {"X-Bridge-Auth": sign(self.token, method, target, **kw)}

    def get(self, headers: dict, host="localhost", path="/devices") -> tuple[int, bytes]:
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", path, headers={"Host": host, **headers})
        r = c.getresponse()
        body = r.read()
        c.close()
        return r.status, body

    def test_http_missing_auth(self):
        self.assertEqual(self.get({})[0], 401)

    def test_http_raw_token_refused(self):
        self.assertEqual(self.get({"X-Bridge-Token": self.token})[0], 401)
        self.assertEqual(self.get({"X-Bridge-Auth": self.token})[0], 401)

    def test_http_wrong_key(self):
        self.assertEqual(self.get({"X-Bridge-Auth": sign("0" * 64, "GET", "/devices")})[0], 401)
        good = sign(self.token, "GET", "/devices")
        self.assertEqual(self.get({"X-Bridge-Auth": good[:-1] + ("0" if good[-1] != "0" else "1")})[0], 401)
        self.assertEqual(self.get({"X-Bridge-Auth": good + "0"})[0], 401)

    def test_http_right_auth(self):
        status, body = self.get(self.auth())
        self.assertEqual(status, 200)
        j = json.loads(body)
        self.assertEqual(len(j["list"]), 2)
        self.assertIn("status", j)
        self.assertNotIn(self.token.encode(), body)

    def test_http_replay_refused(self):
        h = self.auth()
        self.assertEqual(self.get(h)[0], 200)
        self.assertEqual(self.get(h)[0], 401)
        self.assertEqual(self.get(self.auth())[0], 200)

    def test_http_stale_refused(self):
        now = int(time.time() * 1000)
        self.assertEqual(self.get(self.auth(ts_ms=now - 6000))[0], 401)
        self.assertEqual(self.get(self.auth(ts_ms=now + 6000))[0], 401)
        self.assertEqual(self.get(self.auth(ts_ms=now - 3000))[0], 200)

    def test_http_wrong_path_or_method_refused(self):
        self.assertEqual(self.get(self.auth("/devices?x=1"))[0], 401)
        self.assertEqual(self.get(self.auth("/devices"), path="/devices?x=1")[0], 401)
        self.assertEqual(self.get(self.auth(method="POST"))[0], 401)
        self.assertEqual(self.get(self.auth("/devices?x=1"), path="/devices?x=1")[0], 200)

    def test_http_origin_refused_even_with_auth(self):
        self.assertEqual(self.get({**self.auth(), "Origin": "https://evil.example"})[0], 403)

    def test_http_foreign_host_refused(self):
        self.assertEqual(self.get(self.auth(), host="evil.example")[0], 403)

    def test_ws_missing_and_wrong_auth(self):
        for path in (f"/control?udid={UDID}", f"/video?udid={UDID}"):
            self.assertEqual(ws_upgrade(self.port, path, {}), 401, path)
            self.assertEqual(ws_upgrade(self.port, path, {"X-Bridge-Auth": "nope"}), 401, path)
            self.assertEqual(ws_upgrade(self.port, path, {"X-Bridge-Token": self.token}), 401, path)

    def test_ws_origin_refused(self):
        path = f"/control?udid={UDID}"
        st = ws_upgrade(self.port, path, {**self.auth(path), "Origin": "http://localhost"})
        self.assertEqual(st, 403)

    def test_ws_right_auth(self):
        for path in (f"/control?udid={UDID}", f"/video?udid={UDID}"):
            self.assertEqual(ws_upgrade(self.port, path, self.auth(path)), 101, path)

    def test_ws_replay_stale_wrong_path(self):
        ctl, vid = f"/control?udid={UDID}", f"/video?udid={UDID}"
        h = self.auth(ctl)
        self.assertEqual(ws_upgrade(self.port, ctl, h), 101)
        self.assertEqual(ws_upgrade(self.port, ctl, h), 401, "replay")
        self.assertEqual(ws_upgrade(self.port, vid, self.auth(ctl)), 401, "signed for another path")
        self.assertEqual(ws_upgrade(self.port, ctl, self.auth(ctl, ts_ms=int(time.time() * 1000) - 6000)), 401, "stale")


class AuthUnit(unittest.TestCase):
    """bridge.Authenticator and bridge.dacl_problem in-process (needs the venv's packages)."""

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, IOS)
        import bridge
        cls.bridge = bridge

    def test_nonce_memory_is_pruned_and_bounded(self):
        b = self.bridge
        now = [1_000_000.0]
        a = b.Authenticator("k" * 64, clock=lambda: now[0])
        tok = "k" * 64
        for _ in range(50):
            self.assertIsNone(a.check(sign(tok, "GET", "/devices", ts_ms=int(now[0] * 1000)), "GET", "/devices"))
        self.assertEqual(len(a.seen), 50)
        now[0] += (b.NONCE_KEEP_MS + 1) / 1000
        self.assertIsNone(a.check(sign(tok, "GET", "/devices", ts_ms=int(now[0] * 1000)), "GET", "/devices"))
        self.assertEqual(len(a.seen), 1)
        old_max, b.NONCE_MAX = b.NONCE_MAX, 3
        try:
            for _ in range(2):
                self.assertIsNone(a.check(sign(tok, "GET", "/d", ts_ms=int(now[0] * 1000)), "GET", "/d"))
            self.assertEqual(a.check(sign(tok, "GET", "/d", ts_ms=int(now[0] * 1000)), "GET", "/d"), "too many")
        finally:
            b.NONCE_MAX = old_max

    def test_replay_after_window_still_refused(self):
        b = self.bridge
        now = [2_000_000.0]
        tok = "t" * 64
        a = b.Authenticator(tok, clock=lambda: now[0])
        v = sign(tok, "GET", "/devices", ts_ms=int(now[0] * 1000) + 4900)   # from the "future", edge of the window
        self.assertIsNone(a.check(v, "GET", "/devices"))
        now[0] += 9.5                                                        # still inside the window from its ts
        self.assertEqual(a.check(v, "GET", "/devices"), "replayed")

    def test_odd_digits_are_malformed_not_errors(self):
        a = self.bridge.Authenticator("k" * 64, clock=lambda: 1_000_000.0)
        for ts in ("\u00b2", "\u00b9\u00b3", "\u0661\u0662", "-1", "1e3", " 1"):
            self.assertEqual(a.check(f"{ts}.{'a' * 16}.{'b' * 64}", "GET", "/devices"), "malformed")
        self.assertEqual(a.check(f"1.{'A' * 16}.{'b' * 64}", "GET", "/devices"), "malformed")

    def test_dacl_problem(self):
        d = self.bridge.dacl_problem
        me, other = "S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002"
        self.assertIsNone(d(me, me, [(0, me)]))
        self.assertIsNone(d(me, me, [(0, me), (0, "S-1-5-18"), (0, "S-1-5-32-544"), (1, "S-1-1-0")]))
        self.assertIn("eies av", d(other, me, [(0, me)]))
        self.assertIn("ingen tilgangsliste", d(me, me, None))
        self.assertIn(other, d(me, me, [(0, me), (0, other)]))
        self.assertIn("S-1-5-11", d(me, me, [(0, "S-1-5-11")]))     # Authenticated Users
        self.assertIn("ukjent", d(me, me, [(5, me)]))


class StartupRefusals(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_missing_token_file(self):
        code, out = run_bridge_expect_exit("--port", str(free_port()), "--token-file", os.path.join(self.tmp.name, "nope"))
        self.assertNotEqual(code, 0)
        self.assertIn("fant ikke nøkkelfilen", out)

    def test_short_token(self):
        f = write_token(self.tmp.name, "a" * 31)
        code, out = run_bridge_expect_exit("--port", str(free_port()), "--token-file", f)
        self.assertNotEqual(code, 0)
        self.assertIn("ugyldig", out)

    @unittest.skipIf(sys.platform == "win32", "POSIX permissions")
    def test_group_readable_token(self):
        f = write_token(self.tmp.name, secrets.token_hex(32), 0o640)
        code, out = run_bridge_expect_exit("--port", str(free_port()), "--token-file", f)
        self.assertNotEqual(code, 0)
        self.assertIn("0600", out)

    def test_non_loopback_host(self):
        f = write_token(self.tmp.name, secrets.token_hex(32))
        for host in ("0.0.0.0", "::", "192.168.1.2", "localhost"):
            code, out = run_bridge_expect_exit("--host", host, "--port", str(free_port()), "--token-file", f)
            self.assertNotEqual(code, 0, host)
            self.assertIn("127.0.0.1", out)

    def test_tcp_without_token_needs_mock(self):
        code, out = run_bridge_expect_exit("--port", str(free_port()))
        self.assertNotEqual(code, 0)
        self.assertIn("--token-file", out)


class WorkerWindowsPath(unittest.TestCase):
    """hidworker.py with WINDOWS forced on: thread stdin reader, SelectorEventLoop, no SIGTERM handler."""

    def run_worker(self, windows: bool):
        code = ("import sys; sys.path.insert(0, %r); sys.argv = ['hidworker.py', '00008110-FAKE00000000'];"
                "import hidworker; hidworker.WINDOWS = %r; hidworker.main()") % (IOS, windows)
        p = subprocess.Popen([PY, "-I", "-c", code], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env={**os.environ, "IOS_FAKE_WORKER": "1"})

        def read():
            line = p.stdout.readline()
            self.assertTrue(line, "worker printed nothing")
            self.assertFalse(line.endswith(b"\r\n"))
            return json.loads(line)

        try:
            self.assertEqual(read(), {"loaded": True})
            p.stdin.write(b'{"open": true}\n')
            p.stdin.flush()
            self.assertTrue(read().get("ready"))
            p.stdin.write(b'{"id": 1, "svc": "hid", "m": "send_button", "a": [12, 233, 1], "k": {}}\n')
            p.stdin.write(b'{"id": 2, "svc": "hid", "m": "no_such_method", "a": [], "k": {}}\n')
            p.stdin.flush()
            replies = {r["id"]: r for r in (read(), read())}
            self.assertTrue(replies[1]["ok"])
            self.assertFalse(replies[2]["ok"])
            p.stdin.close()  # EOF: the bridge is gone -> the worker exits
            self.assertEqual(p.wait(10), 0)
        finally:
            if p.poll() is None:
                p.kill()
            p.stdout.close()

    def test_posix_path(self):
        self.run_worker(False)

    def test_windows_path(self):
        self.run_worker(True)


if __name__ == "__main__":
    unittest.main()
