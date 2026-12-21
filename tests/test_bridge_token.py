"""Bridge transport tests (no hardware, no extra packages): the bridge in TCP + token mode (Windows' transport,
testable on macOS) and the HID worker's Windows code path (thread stdin reader, selector loop, no SIGTERM).

Run:  ios/.venv/bin/python -m unittest discover -s tests -v
"""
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

    def get(self, headers: dict, host="localhost") -> tuple[int, bytes]:
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", "/devices", headers={"Host": host, **headers})
        r = c.getresponse()
        body = r.read()
        c.close()
        return r.status, body

    def test_http_missing_token(self):
        self.assertEqual(self.get({})[0], 401)

    def test_http_wrong_token(self):
        self.assertEqual(self.get({"X-Bridge-Token": "0" * 64})[0], 401)
        self.assertEqual(self.get({"X-Bridge-Token": self.token[:-1]})[0], 401)
        self.assertEqual(self.get({"X-Bridge-Token": self.token + "0"})[0], 401)

    def test_http_right_token(self):
        status, body = self.get({"X-Bridge-Token": self.token})
        self.assertEqual(status, 200)
        j = json.loads(body)
        self.assertEqual(len(j["list"]), 2)
        self.assertIn("status", j)
        self.assertNotIn(self.token.encode(), body)

    def test_http_origin_refused_even_with_token(self):
        self.assertEqual(self.get({"X-Bridge-Token": self.token, "Origin": "https://evil.example"})[0], 403)

    def test_http_foreign_host_refused(self):
        self.assertEqual(self.get({"X-Bridge-Token": self.token}, host="evil.example")[0], 403)

    def test_ws_missing_and_wrong_token(self):
        for path in (f"/control?udid={UDID}", f"/video?udid={UDID}"):
            self.assertEqual(ws_upgrade(self.port, path, {}), 401, path)
            self.assertEqual(ws_upgrade(self.port, path, {"X-Bridge-Token": "nope"}), 401, path)

    def test_ws_origin_refused(self):
        st = ws_upgrade(self.port, f"/control?udid={UDID}", {"X-Bridge-Token": self.token, "Origin": "http://localhost"})
        self.assertEqual(st, 403)

    def test_ws_right_token(self):
        for path in (f"/control?udid={UDID}", f"/video?udid={UDID}"):
            self.assertEqual(ws_upgrade(self.port, path, {"X-Bridge-Token": self.token}), 101, path)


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
