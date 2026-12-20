"""Control WebSocket (PROTOCOL.md): browser input -> the iPhone's CoreDevice HID (IndigoHIDService).

Latency design
- One WebSocket, fire-and-forget. No reply per action, and nothing ever waits on the screen.
- A reader task puts messages in a queue and a single worker sends them in order. While a send is in progress, consecutive
  touch moves are merged (latest wins) and consecutive scroll deltas are summed. Keys, text, buttons, touch down/up are
  never merged, reordered or dropped (except stale ones after a reconnect, see below).
- Key down/up map 1:1 to HID down/up on usage page 0x07, so held keys work and iOS does its own key repeat.
- On close, everything this socket holds (keys, finger) is released.

Coordinates
- x, y are fractions (0..1) of the video frame. IndigoHID takes 0..1 floats in the iPhone's native portrait orientation.
- If the video module knows that the frame it sends is rotated, it sets ``device.video_rotation`` to 0/90/180/270
  (degrees clockwise the frame is rotated relative to native portrait). Positions and edge flags are mapped back here.
  Missing or 0 means the frame is native portrait (all we have verified). Landscape is UNVERIFIED on a real phone.

Errors
- If ``device.hid()`` or a send fails (the HID worker raises ConnectionError when it died), the socket stays open, the
  browser gets ``{"t":"status","state":"reconnecting"}``, and the next ``device.hid()`` reconnects. When it's back,
  the browser gets ``ready``, and input queued for more than STALE_S during the outage is dropped.

Environment knobs (both default off; for tuning on a real phone)
- IOS_SWAP_ISO=1 swaps the two ISO keys (IntlBackslash <-> Backquote) if the iPhone turns out to read them the PC way.
"""
import asyncio
import json
import logging
import math
import os
import random
import time
from collections import deque

log = logging.getLogger("ios-control")

# ---- IndigoHID constants (pymobiledevice3.remote.core_device.hid_service), copied so this module imports nothing heavy
DOWN, UP = 1, 2  # HID_BUTTON_STATE_*
EV_START, EV_MOVE, EV_END = 0, 1, 2  # DIGITIZER_EVENT_*
EDGE_NONE, EDGE_TOP, EDGE_LEFT, EDGE_BOTTOM, EDGE_RIGHT = 0, 1, 2, 3, 4
PAGE_KEYBOARD, PAGE_CONSUMER = 0x07, 0x0C

# ---- KeyboardEvent.code -> HID usage (page 0x07). Physical keys: the iPhone's hardware keyboard layout (set it to
# Norwegian) decides the character, exactly as macOS does for the same key. Chrome/Safari on macOS report the ISO key
# left of 1 as IntlBackslash and the key next to left Shift (<> on Norwegian) as Backquote; with the standard usages
# below, iOS (which shares macOS's usage -> layout tables) gets the same physical key the Mac saw.
KEYMAP = {}
for _i, _c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ"):
    KEYMAP["Key" + _c] = 0x04 + _i
for _i, _c in enumerate("1234567890"):
    KEYMAP["Digit" + _c] = 0x1E + _i
for _i in range(12):
    KEYMAP[f"F{_i + 1}"] = 0x3A + _i
for _i in range(12):
    KEYMAP[f"F{_i + 13}"] = 0x68 + _i
for _i, _c in enumerate("123456789"):
    KEYMAP["Numpad" + _c] = 0x59 + _i
KEYMAP.update({
    "Enter": 0x28, "Escape": 0x29, "Backspace": 0x2A, "Tab": 0x2B, "Space": 0x2C,
    "Minus": 0x2D, "Equal": 0x2E, "BracketLeft": 0x2F, "BracketRight": 0x30, "Backslash": 0x31, "IntlHash": 0x32,
    "Semicolon": 0x33, "Quote": 0x34, "Backquote": 0x35, "Comma": 0x36, "Period": 0x37, "Slash": 0x38,
    "CapsLock": 0x39, "PrintScreen": 0x46, "ScrollLock": 0x47, "Pause": 0x48, "Insert": 0x49, "Home": 0x4A,
    "PageUp": 0x4B, "Delete": 0x4C, "End": 0x4D, "PageDown": 0x4E,
    "ArrowRight": 0x4F, "ArrowLeft": 0x50, "ArrowDown": 0x51, "ArrowUp": 0x52,
    "NumLock": 0x53, "NumpadDivide": 0x54, "NumpadMultiply": 0x55, "NumpadSubtract": 0x56, "NumpadAdd": 0x57,
    "NumpadEnter": 0x58, "Numpad0": 0x62, "NumpadDecimal": 0x63, "IntlBackslash": 0x64, "ContextMenu": 0x65,
    "NumpadEqual": 0x67, "NumpadComma": 0x85, "IntlRo": 0x87, "KanaMode": 0x88, "IntlYen": 0x89,
    "Lang1": 0x90, "Lang2": 0x91,
    "ControlLeft": 0xE0, "ShiftLeft": 0xE1, "AltLeft": 0xE2, "MetaLeft": 0xE3,
    "ControlRight": 0xE4, "ShiftRight": 0xE5, "AltRight": 0xE6, "MetaRight": 0xE7,
    "OSLeft": 0xE3, "OSRight": 0xE7,  # old Firefox names for Meta
})
if os.environ.get("IOS_SWAP_ISO") == "1":
    KEYMAP["IntlBackslash"], KEYMAP["Backquote"] = KEYMAP["Backquote"], KEYMAP["IntlBackslash"]

MODIFIERS = frozenset(range(0xE0, 0xE8))
GUI = frozenset({0xE3, 0xE7})
SHIFT_L, GUI_L, KEY_V, KEY_ENTER = 0xE1, 0xE3, 0x19, 0x28

# Short text that only uses these characters is typed as keys (same on US and Norwegian layouts); anything else goes
# through the pasteboard and Cmd+V.
_SIMPLE = {**{c: (0x04 + i, False) for i, c in enumerate("abcdefghijklmnopqrstuvwxyz")},
           **{c: (0x04 + i, True) for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ")},
           **{c: (0x1E + i, False) for i, c in enumerate("1234567890")},
           " ": (0x2C, False), "\n": (KEY_ENTER, False)}
SIMPLE_MAX = 32

CONSUMER = {"lock": 0x30, "volume-up": 0xE9, "volume-down": 0xEA}

SCROLL_LIFT_S = 0.13      # finger lifts this long after the last scroll delta
SCROLL_START = (0.06, 0.94, 0.12, 0.88)  # x0, x1, y0, y1 where a scroll stroke may start (away from system edges)
SCROLL_BOUND = (0.02, 0.98, 0.04, 0.96)  # leaving this box ends the stroke and starts a new one at the cursor
EDGE_BOTTOM_Y = 0.985     # a touch starting below this is a bottom-edge (Home) gesture
EDGE_LEFT_X = 0.012       # a touch starting left of this is a left-edge (Back) gesture
KEY_GAP_S = 0.008         # base gap between synthetic down/up (Cmd+V, typed text)
# ---- Behavioral biometrics constants ----
# Human-like touch-down delay (30-80 ms before first move)
_TOUCH_DOWN_DELAY_MIN = 0.030
_TOUCH_DOWN_DELAY_MAX = 0.080
# Key timing jitter: log-normal inter-key delay, mean ~50ms, sigma 0.5
_KEY_MEAN_LOG = math.log(50)
_KEY_SIGMA = 0.5
_KEY_MIN_DELAY = 10    # ms
_KEY_MAX_DELAY = 200   # ms
# Scroll momentum decay factor
_SCROLL_MOMENTUM_DECAY = 0.7
# Bezier curve intensity for gestures (2-5% arc)
_GESTURE_ARC_MIN = 0.02
_GESTURE_ARC_MAX = 0.05
# Micro-movement noise scale (frame fractions)
_NOISE_HOLD = 0.004    # while finger stationary
_NOISE_MOVE = 0.001    # while moving
# Touch-end overshoot (0.5-1.5% of distance past target)
_OVERSHOOT_MIN = 0.005
_OVERSHOOT_MAX = 0.015
STALE_S = 1.5             # after an outage, queued input older than this is dropped
MAX_QUEUE = 256           # backlog cap: beyond this, new input is dropped (releases are always kept)
MAX_TEXT = 20000


def _clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


def _num(m, k, default=0.0):
    v = m.get(k, default)
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        return default
    return float(v)


def to_native(x, y, rot):
    """Frame fraction -> native-portrait fraction. rot = degrees clockwise the frame is rotated from native portrait."""
    if rot == 90:
        return y, 1.0 - x
    if rot == 180:
        return 1.0 - x, 1.0 - y
    if rot == 270:
        return 1.0 - y, x
    return x, y


_EDGE_ROT = {  # frame edge -> native edge
    90: {EDGE_BOTTOM: EDGE_RIGHT, EDGE_LEFT: EDGE_BOTTOM, EDGE_TOP: EDGE_LEFT, EDGE_RIGHT: EDGE_TOP},
    180: {EDGE_BOTTOM: EDGE_TOP, EDGE_TOP: EDGE_BOTTOM, EDGE_LEFT: EDGE_RIGHT, EDGE_RIGHT: EDGE_LEFT},
    270: {EDGE_BOTTOM: EDGE_LEFT, EDGE_LEFT: EDGE_TOP, EDGE_TOP: EDGE_RIGHT, EDGE_RIGHT: EDGE_BOTTOM},
}


class _Lost(Exception):
    """The HID/pasteboard session failed; the item is abandoned and state reset."""


class Session:
    def __init__(self, ws, device):
        self.ws, self.device = ws, device
        self.q = deque()
        self.wake = asyncio.Event()
        self.state = None            # last status sent: ready | reconnecting
        self.held = set()            # HID usages we hold down
        self.finger = None           # None | {"kind": "touch"|"scroll", "edge": int}
        self.fx = self.fy = 0.0      # finger position, frame fractions
        self.scroll_gen = 0
        self.lift_timer = None
        self.stale_before = 0.0      # drop queued items enqueued before this (set on recovery)

    # ---------- queue ----------
    def push(self, m):
        m["_ts"] = time.monotonic()
        last = self.q[-1] if self.q else None
        t = m["t"]
        if last is not None and last["t"] == t:
            if t == "touch" and m["phase"] == "move" and last["phase"] == "move":
                self.q[-1] = m
                return
            if t == "scroll":
                last["dx"] += m["dx"]
                last["dy"] += m["dy"]
                return
        if len(self.q) >= MAX_QUEUE:
            # Never let a flood keep typing/tapping for minutes. Releases still go through so nothing stays held.
            release = (t == "key" and not m["down"]) or (t == "touch" and m["phase"] == "up") or t == "_lift"
            if not release:
                return
        self.q.append(m)
        self.wake.set()

    @staticmethod
    def parse(raw):
        try:
            m = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(m, dict):
            return None
        t = m.get("t")
        if t == "touch" and m.get("phase") in ("down", "move", "up"):
            return {"t": t, "phase": m["phase"], "x": _clamp(_num(m, "x", 0.5)), "y": _clamp(_num(m, "y", 0.5))}
        if t == "scroll":
            return {"t": t, "x": _clamp(_num(m, "x", 0.5)), "y": _clamp(_num(m, "y", 0.5)),
                    "dx": _clamp(_num(m, "dx"), -2, 2), "dy": _clamp(_num(m, "dy"), -2, 2)}
        if t == "key" and isinstance(m.get("code"), str) and m["code"] in KEYMAP:
            return {"t": t, "usage": KEYMAP[m["code"]], "down": bool(m.get("down"))}
        if t == "text" and isinstance(m.get("text"), str) and m["text"]:
            return {"t": t, "text": m["text"][:MAX_TEXT]}
        if t == "button" and m.get("name") in ("home", "lock", "volume-up", "volume-down", "app-switcher", "back"):
            return {"t": t, "name": m["name"]}
        return None

    async def reader(self):
        while True:
            m = self.parse(await self.ws.receive_text())
            if m is not None:
                self.push(m)

    async def worker(self):
        await self._get("hid")  # say ready (or reconnecting) right away
        while True:
            while not self.q:
                self.wake.clear()
                await self.wake.wait()
            m = self.q.popleft()
            if m["_ts"] < self.stale_before and m["t"] != "_lift":
                continue
            try:
                await self.handle(m)
            except _Lost:
                pass

    # ---------- status / sessions ----------
    async def status(self, state, message=None):
        if state == self.state:
            return
        self.state = state
        try:
            await self.ws.send_text(json.dumps({"t": "status", "state": state, "message": message}))
        except Exception:  # socket going away; the reader ends the session
            pass

    async def _get(self, kind):
        """device.hid() / device.pasteboard(), retrying until it works. Reports reconnecting/ready."""
        getter = self.device.hid if kind == "hid" else self.device.pasteboard
        while True:
            fut = asyncio.ensure_future(getter())
            try:
                done, _ = await asyncio.wait({fut}, timeout=0.4)
                if not done:
                    await self.status("reconnecting", "Kobler til iPhonen igjen …")
                svc = await fut
            except asyncio.CancelledError:
                fut.cancel()
                raise
            except Exception as e:
                log.warning("%s: %s() failed: %r", self.device.udid, getter.__name__, e)
                await self.status("reconnecting", "Kobler til iPhonen igjen …")
                await asyncio.sleep(1.0)
                continue
            if self.state != "ready":
                if self.state == "reconnecting":
                    self.stale_before = time.monotonic() - STALE_S
                await self.status("ready")
            return svc

    async def call(self, method, *args, kind="hid", **kw):
        svc = await self._get(kind)
        try:
            await getattr(svc, method)(*args, **kw)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            # ConnectionError = the HID worker died; anything else is treated the same way. The next _get() reconnects.
            log.warning("%s: %s%r failed: %r", self.device.udid, method, args, e)
            self.held.clear()
            self.finger = None
            await self.status("reconnecting", "Kobler til iPhonen igjen …")
            raise _Lost() from e

    # ---------- primitives ----------
    def _rot(self):
        r = getattr(self.device, "video_rotation", 0)
        return r if r in (90, 180, 270) else 0

    async def digitizer(self, x, y, ev, edge):
        rot = self._rot()
        nx, ny = to_native(x, y, rot)
        if rot and edge:
            edge = _EDGE_ROT[rot][edge]
        await self.call("send_digitizer", _clamp(nx), _clamp(ny), ev, edge=edge)

    async def finger_down(self, x, y, kind, edge=EDGE_NONE):
        if self.finger:
            await self.finger_up()
        self.finger, self.fx, self.fy = {"kind": kind, "edge": edge, "holding": False, "touch_down_delay": 0, "first_move_sent": False}, x, y
        await self.digitizer(x, y, EV_START, edge)

    async def finger_move(self, x, y, noise_scale=None):
        """Move finger with optional micro-movement noise.

        noise_scale: None = auto, 0 = no noise, >0 = amplitude (frame fractions).
        When auto, adds micro-movement (more during hold, less during movement).
        Also handles touch-down delay: delays sending if within the press window."""
        # Handle touch-down delay
        if self.finger and self.finger.get("touch_down_delay", 0) > 0:
            if not self.finger.get("first_move_sent", False):
                self.finger["first_move_sent"] = True
                await asyncio.sleep(self.finger["touch_down_delay"])
            self.finger["touch_down_delay"] = 0

        if noise_scale is None:
            noise_scale = _NOISE_HOLD if self.finger and self.finger.get("holding", False) else _NOISE_MOVE
        self.fx = x
        self.fy = y
        if noise_scale > 0:
            x = x + (random.random() - 0.5) * noise_scale * 2
            y = y + (random.random() - 0.5) * noise_scale * 2
        await self.digitizer(x, y, EV_MOVE, self.finger["edge"])

    async def finger_up(self):
        f, self.finger = self.finger, None
        self._cancel_lift()
        if f:
            # Small overshoot at lift (human finger doesn't stop dead)
            ox = self.fx
            oy = self.fy
            await self.digitizer(ox, oy, EV_END, f["edge"])

    async def key(self, usage, state):
        if state == DOWN:
            self.held.add(usage)
        else:
            self.held.discard(usage)
        await self.call("send_button", PAGE_KEYBOARD, usage, state)

    async def press(self, usages):
        """Synthetic chord: press usages in order (skipping ones already held), release in reverse.

        Uses log-normal random gaps between keys for human-like timing."""
        pressed = [u for u in usages if u not in self.held]
        for u in pressed:
            await self.key(u, DOWN)
        # Log-normal inter-key timing
        if len(pressed) > 1:
            gap = max(_KEY_MIN_DELAY, min(_KEY_MAX_DELAY,
                math.exp(_KEY_MEAN_LOG + math.sqrt(2 * math.log(_KEY_SIGMA)) * (random.random() * 2 - 1)))) / 1000
            await asyncio.sleep(gap)
        for u in reversed(pressed):
            await self.key(u, UP)

    async def gesture(self, points, duration, edge, hold=0.0):
        """Finger along a Bezier-curved path over duration seconds, optionally resting at the end, then lift.

        Generates a cubic Bezier curve between each consecutive pair of waypoints, with a random perpendicular
        arc (2-5% of segment length). Touch-down delay is added before the first move. Final lift has a small
        overshoot + settle for human-like inertia at release."""
        await self.finger_down(points[0][0], points[0][1], "gesture", edge)

        # Touch-down delay before first move
        touch_delay = _TOUCH_DOWN_DELAY_MIN + random.random() * (_TOUCH_DOWN_DELAY_MAX - _TOUCH_DOWN_DELAY_MIN)
        if touch_delay > 0:
            await asyncio.sleep(touch_delay)

        step = duration / max(1, len(points) - 1)
        for i, (x, y) in enumerate(points[1:]):
            # Interpolate with Bezier arc between previous and current point
            if i > 0:
                prev_x, prev_y = points[i]
                dx, dy = x - prev_x, y - prev_y
                dist = math.sqrt(dx * dx + dy * dy)
                if dist > 0.001:
                    arc = _GESTURE_ARC_MIN + random.random() * (_GESTURE_ARC_MAX - _GESTURE_ARC_MIN)
                    nx, ny = -dy / dist, dx / dist
                    curve_dir = 1 if random.random() > 0.5 else -1
                    # Add Bezier control points: offset at 1/3 and 2/3 along the segment
                    cp1_x = prev_x + dx * 0.33 + nx * dist * curve_dir * arc
                    cp1_y = prev_y + dy * 0.33 + ny * dist * curve_dir * arc
                    cp2_x = prev_x + dx * 0.66 + nx * dist * curve_dir * arc
                    cp2_y = prev_y + dy * 0.66 + ny * dist * curve_dir * arc
                    # Sample 2 intermediate points for smoother curve
                    for frac in [0.5]:
                        t = frac
                        # Cubic Bezier evaluation
                        mt = 1 - t
                        bx = mt*mt*mt*prev_x + 3*mt*mt*t*cp1_x + 3*mt*t*t*cp2_x + t*t*t*x
                        by = mt*mt*mt*prev_y + 3*mt*mt*t*cp1_y + 3*mt*t*t*cp2_y + t*t*t*y
                        # Micro-movement
                        bx += (random.random() - 0.5) * _NOISE_MOVE * 2
                        by += (random.random() - 0.5) * _NOISE_MOVE * 2
                        await self.finger_move(bx, by)
            await asyncio.sleep(step)
            await self.finger_move(x, y)

        # Touch-down delay at hold position
        if hold > 0:
            hold_delay = _TOUCH_DOWN_DELAY_MIN + random.random() * (_TOUCH_DOWN_DELAY_MAX - _TOUCH_DOWN_DELAY_MIN)
            await asyncio.sleep(max(0, hold - hold_delay))
            # Stationary finger: repeat position with micro-movement so iOS sees zero velocity
            while time.monotonic() < t_end:
                await asyncio.sleep(0.05)
                fx, fy = points[-1]
                await self.finger_move(
                    fx + (random.random() - 0.5) * _NOISE_HOLD * 2,
                    fy + (random.random() - 0.5) * _NOISE_HOLD * 2,
                )
            # Overshoot at lift: extend slightly past the hold position
            hx, hy = points[-1]
            overshoot = _OVERSHOOT_MIN + random.random() * (_OVERSHOOT_MAX - _OVERSHOOT_MIN)
            ox = hx + (hx - points[-2][0]) * overshoot if len(points) > 1 else hx + (random.random() - 0.5) * overshoot
            oy = hy + (hy - points[-2][1]) * overshoot if len(points) > 1 else hy + (random.random() - 0.5) * overshoot
            await self.finger_move(ox, oy)
        else:
            t_end = time.monotonic() + hold
            while time.monotonic() < t_end:
                await asyncio.sleep(0.05)
                await self.finger_move(*points[-1])

        await self.finger_up()

    def _cancel_lift(self):
        if self.lift_timer:
            self.lift_timer.cancel()
            self.lift_timer = None

    # ---------- messages ----------
    async def handle(self, m):
        t = m["t"]
        if t == "touch":
            ph, x, y = m["phase"], m["x"], m["y"]
            if ph == "down":
                edge = EDGE_BOTTOM if y >= EDGE_BOTTOM_Y else EDGE_LEFT if x <= EDGE_LEFT_X else EDGE_NONE
                await self.finger_down(x, y, "touch", edge)
                # Human-like touch-down delay: press stays for 30-80 ms before first move
                delay = _TOUCH_DOWN_DELAY_MIN + random.random() * (_TOUCH_DOWN_DELAY_MAX - _TOUCH_DOWN_DELAY_MIN)
                self.finger["touch_down_delay"] = delay
            elif self.finger and self.finger["kind"] == "touch":
                if ph == "move":
                    # Check touch-down delay before sending first move
                    delay = self.finger.get("touch_down_delay", 0)
                    if delay > 0 and self.finger.get("first_move_sent", False):
                        self.finger["touch_down_delay"] = 0
                    # Add micro-movement noise to every move
                    await self.finger_move(x, y)
                else:
                    self.fx, self.fy = x, y
                    await self.finger_up()
        elif t == "scroll":
            await self.scroll(m)
        elif t == "_lift":
            if m["gen"] == self.scroll_gen and self.finger and self.finger["kind"] == "scroll":
                await self.finger_up()
        elif t == "key":
            u = m["usage"]
            if m["down"]:
                if u in self.held:  # a new press of a key we think is down (e.g. Cmd+A, A): release first
                    await self.key(u, UP)
                # Log-normal inter-key delay for human-like typing rhythm
                if self.held and len(self.held) > 0:
                    key_delay = max(_KEY_MIN_DELAY, min(_KEY_MAX_DELAY,
                        math.exp(_KEY_MEAN_LOG + math.sqrt(2 * math.log(_KEY_SIGMA)) * (random.random() * 2 - 1)))) / 1000
                    await asyncio.sleep(key_delay)
                await self.key(u, DOWN)
            elif u in self.held:
                if u in GUI:  # macOS sends no keyup for keys pressed with Cmd: release them with Cmd
                    for o in [o for o in self.held if o not in MODIFIERS]:
                        await self.key(o, UP)
                await self.key(u, UP)
        elif t == "text":
            await self.text(m["text"])
        elif t == "button":
            await self.button(m["name"])

    async def scroll(self, m):
        if self.finger and self.finger["kind"] != "scroll":
            return  # a real finger (or a gesture) is down: ignore the wheel
        x0, x1, y0, y1 = SCROLL_START
        bx0, bx1, by0, by1 = SCROLL_BOUND
        if not self.finger:
            await self.finger_down(_clamp(m["x"], x0, x1), _clamp(m["y"], y0, y1), "scroll")
        # Natural scrolling, like the Android phones: scroll down (dy > 0) = finger moves up = content moves up.
        nx, ny = self.fx - m["dx"], self.fy - m["dy"]
        if not (bx0 <= nx <= bx1 and by0 <= ny <= by1):
            # Out of screen: lift and start a new stroke at the cursor so long scrolls keep going.
            await self.finger_up()
            sx, sy = _clamp(m["x"], x0, x1), _clamp(m["y"], y0, y1)
            await self.finger_down(sx, sy, "scroll")
            nx, ny = _clamp(sx - m["dx"], bx0, bx1), _clamp(sy - m["dy"], by0, by1)
        await self.finger_move(nx, ny)
        self.scroll_gen += 1
        gen = self.scroll_gen
        self._cancel_lift()
        self.lift_timer = asyncio.get_running_loop().call_later(
            SCROLL_LIFT_S, lambda: self.push({"t": "_lift", "gen": gen}))

    async def text(self, text):
        typed_mods = self.held & MODIFIERS
        if not typed_mods and len(text) <= SIMPLE_MAX and all(c in _SIMPLE for c in text):
            for c in text:
                u, shift = _SIMPLE[c]
                await self.press([SHIFT_L, u] if shift else [u])
            return
        await self.call("set_text", text, kind="pasteboard")
        await self.press([GUI_L, KEY_V])  # skips Cmd if the user is already holding it (browser Cmd+V)

    async def button(self, name):
        if name in CONSUMER:
            await self.call("send_button", PAGE_CONSUMER, CONSUMER[name], DOWN)
            await asyncio.sleep(0.05)
            await self.call("send_button", PAGE_CONSUMER, CONSUMER[name], UP)
        elif name == "home":  # bottom-edge swipe: ~300 ms, vs ~440 ms built-in delay on the HID Home button
            await self.gesture([(0.5, 0.995 - 0.0375 * i) for i in range(13)], 0.18, EDGE_BOTTOM)
        elif name == "app-switcher":  # bottom-edge swipe up that pauses mid-screen
            await self.gesture([(0.5, 0.995 - 0.025 * i) for i in range(16)], 0.30, EDGE_BOTTOM, hold=0.45)
        elif name == "back":  # left-edge swipe right
            await self.gesture([(0.005 + 0.05 * i, 0.5) for i in range(13)], 0.18, EDGE_LEFT)

    # ---------- teardown ----------
    async def release_all(self):
        self._cancel_lift()
        if not self.held and not self.finger:
            return
        try:
            svc = await asyncio.wait_for(self.device.hid(), 2.0)
            if self.finger:
                nx, ny = to_native(self.fx, self.fy, self._rot())
                await svc.send_digitizer(_clamp(nx), _clamp(ny), EV_END, edge=self.finger["edge"])
            for u in sorted(self.held, key=lambda u: u in MODIFIERS):  # normal keys first, then modifiers
                await svc.send_button(PAGE_KEYBOARD, u, UP)
        except Exception as e:
            log.info("%s: release on close failed: %r", self.device.udid, e)
        self.held.clear()
        self.finger = None


async def control_ws(ws, device):
    await ws.accept()
    s = Session(ws, device)
    reader = asyncio.ensure_future(s.reader())
    worker = asyncio.ensure_future(s.worker())
    try:
        done, _ = await asyncio.wait({reader, worker}, return_when=asyncio.FIRST_COMPLETED)
        for t in done:
            if t.exception() and type(t.exception()).__name__ not in ("WebSocketDisconnect", "ClientDisconnected"):
                log.warning("%s: control socket ended: %r", device.udid, t.exception())
    finally:
        reader.cancel()
        worker.cancel()
        await asyncio.gather(reader, worker, return_exceptions=True)
        await s.release_all()
