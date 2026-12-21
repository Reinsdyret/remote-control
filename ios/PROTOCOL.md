# iOS bridge contract

Shared contract between the iOS bridge (`ios/`), the access-log proxy and the panel. Change it only with the lead's say-so.

## Processes

- **The bridge:** `ios/bridge.py`, one process for all iPhones, run with `ios/.venv/bin/python`.
  - **macOS:** it listens on a **Unix socket `run/ios/bridge.sock`** in a 0700 folder (socket 0600; `start.sh` passes `--uds`); no network port.
  - **Windows** (uvicorn can't serve AF_UNIX there): `--host 127.0.0.1 --port $IOS_PORT --token-file run\ios\bridge.token`.
    The token file (64 hex chars) is written by the start script: created new (`CreateNew`) with a protected DACL naming only
    the user, then checked. The bridge refuses it unless it's owned by the user and its DACL allows nobody else (SYSTEM and
    Administrators tolerated; checked with pywin32), or on POSIX unless it's 0600 and ours.
    **The token never goes on the wire.** Every HTTP request and WebSocket upgrade must carry a single-use signature:

        X-Bridge-Auth: <unix_ms>.<nonce: 16 hex>.<hex HMAC-SHA256(token, "<unix_ms>|<nonce>|<METHOD>|<path?query>")>

    `METHOD` is upper case (`GET` for upgrades); `path?query` is the request target exactly as sent (raw path, `?` and the
    query only if there is one). The bridge accepts it only if |now − unix_ms| ≤ 5000 ms, the HMAC matches
    (`hmac.compare_digest`) and the nonce hasn't been seen (nonces are remembered for 11 s, at most 20 000; when full, new
    requests are refused). Otherwise HTTP 401 (close code 4401 if the server can't send a status on the upgrade).
    `X-Bridge-Token` is not accepted. So whoever answers on 127.0.0.1:IOS_PORT in the bridge's place (another local user
    who bound the port first) gets nothing reusable: a signature is good for one request, one path, five seconds.
    `start.ps1` additionally refuses to start if any of the ports already has a listener, and sends nothing to the port until
    it has checked that the listener is the bridge it started (or a child of it).
    The bridge refuses to start without a token file of at least 32 characters, refuses any `--host` other than 127.0.0.1,
    and refuses `--uds`. Token mode works on macOS too (tests), but macOS stays on the socket.
  - TCP without a token is allowed only with `--mock` (development).
  - Every request carrying an `Origin` header, or a Host other than localhost/127.0.0.1, is refused with 403 (DNS-rebinding /
    cross-site guard), token or not. WebSocket messages are capped at 64 KiB.
  - `start.sh` (`start.ps1` on Windows) starts it, `stop.sh` stops it, and `status.sh` shows it.
  - `--mock` runs it with no hardware: two fake iPhones (one ready, one "locked"; see `ios/mock.py`), looped fixture video, and control actions logged to stdout.
- **The capture helper:** `ios/bin/ioscap`, compiled by `setup.sh` from `ios/capture/*.swift` with CLT `swiftc`. The video
  module starts one per iPhone, only while someone is watching it.
  - It turns on screen-capture devices for its own process, captures the iPhone (AVFoundation, muxed device) and encodes H.264
    with VideoToolbox.
  - It writes framed Annex-B to stdout (the framing is defined by `ios/video.py`). It never opens a socket.
- **The screenshot capture helper:** `ios/shotcap.py`, the video backend where ioscap cannot exist (Windows; also on a Mac
  with `IOS_VIDEO_BACKEND=screenshot`). Same command line, stdin and stdout contract as ioscap, so the WebSocket output is
  identical. It opens its own userspace tunnel (in its own process), takes developer screenshots (DVT) and re-encodes them
  to H.264 with PyAV. A few fps, about half a second behind. It never opens a socket and does not reset the USB link.
  See `docs/windows-ios-video.md`.
- **The HID worker:** `ios/hidworker.py`, one child process of the bridge per iPhone. pymobiledevice3 allows only one userspace
  tunnel per process, so each iPhone's tunnel, HID and pasteboard sessions live in their own worker.
  - It talks to the bridge over stdin/stdout pipes only (JSON lines) and opens no ports.
  - It exits when the tunnel dies, on stdin EOF (the bridge is gone) and on SIGTERM. `stop.sh` also kills anything matching `$DIR/ios/`.
  - Windows: no SIGTERM; the bridge ends it with TerminateProcess (`proc.kill()`) or stdin EOF. It runs a SelectorEventLoop
    (as pymobiledevice3's CLI does there) and reads stdin in a thread. It's started without a console window.
- **No other listeners.** The pymobiledevice3 userspace tunnels run in the bridge's per-device child processes (pipes only) and
  open no ports. (On Windows, which has no AF_UNIX datagram socketpair, pymobiledevice3 uses a connected pair of UDP sockets on
  127.0.0.1 inside each worker, and `socket.socketpair()` briefly listens on 127.0.0.1 while it pairs. Loopback only.
  **Known residual risk (Windows, not patched):** those UDP sockets and the brief socketpair listener are reachable by other
  local users. One could in principle inject or read tunnel datagrams for the moment, or race the socketpair. This is
  accepted only because the Windows setup requires a single-user PC (README, "Windows: security"); see also
  `docs/windows-ios-video.md`.)
- **Windows prerequisites.** usbmuxd is Apple Mobile Device Service, which comes with Apple's "Apple Devices" app (Microsoft
  Store) or iTunes; pairing records live in that service. No admin rights are needed at run time: the userspace tunnel replaces the
  TUN interface (the part of `pymobiledevice3 remote start-tunnel` that requires admin), and the DDI download/mount goes through
  the service as a normal user. UNVERIFIED on a real Windows PC.

## Bridge HTTP API (Unix socket, reached only through the proxy)

`GET /devices` → `{"list": [Device, ...], "status": null | {"state": "no-usbmuxd", "message": "…"}}`

`status` is set while no iPhone can be seen at all because usbmuxd can't be reached. On Windows the message (Norwegian) says
whether Apple Mobile Device Service is missing (install "Apple Devices"/iTunes) or installed but not answering.

```jsonc
{
  "udid": "00008110-000A1B2C3D4E5F60",
  "platform": "ios",
  "state": "device",          // "device" = ready for video and control. Otherwise one of:
                              // "unpaired" | "locked" | "no-devmode" | "no-ddi" | "starting" | "error"
  "message": null,            // Norwegian, user-facing, when state != "device"
                              // (e.g. "Trykk «Stol på» på iPhonen")
  "name": "iPhone",           // DeviceName
  "model": "iPhone 14",       // marketing name from ProductType
  "productType": "iPhone14,7",
  "iosVersion": "26.3.1",
  "screen": { "width": 1170, "height": 2532 }   // pixels, portrait; null if unknown
}
```

The proxy maps these into the panel's list, together with the Android ones (see below).

`WS /video?udid=…`: video. The video module (`ios/video.py`) owns this.
- First message (text): `{"t":"config","codec":"avc1.64002a","width":…,"height":…}`. It is sent again whenever the
  resolution or orientation changes.
- Then binary messages, one access unit each:
  `[1 byte flags: bit0 = keyframe][8 bytes big-endian pts in µs][Annex-B NAL units]`.
- A new subscriber always starts at a keyframe. The SPS/PPS come in-band, in front of each keyframe.
- Text `{"t":"status","state":…,"message":…}` reports problems (locked, capture failed, …) in Norwegian.

`WS /control?udid=…`: input. The control module (`ios/control.py`) owns this. JSON text messages from the browser:

| message | meaning |
|---|---|
| `{"t":"touch","phase":"down"\|"move"\|"up","x":0..1,"y":0..1}` | one finger, coordinates as a fraction of the current video frame |
| `{"t":"scroll","x","y","dx","dy"}` | wheel or trackpad. The bridge turns it into a finger drag at x,y (dx/dy as a fraction of the frame) |
| `{"t":"key","code":"KeyA","down":true}` | physical key from `KeyboardEvent.code`. Mapped to HID usage page 0x07, modifiers included. The iPhone's hardware keyboard layout decides which character it becomes (Norwegian → æøå work) |
| `{"t":"text","text":"…"}` | arbitrary Unicode (paste, mobile soft keyboards): set the iPhone pasteboard, then paste |
| `{"t":"button","name":"home"\|"lock"\|"volume-up"\|"volume-down"\|"app-switcher"\|"back"}` | `back` = edge swipe from the left. `home` = bottom-edge swipe |

Replies (text): `{"t":"status","state":"ready"|"reconnecting"|"error","message":…}`.
- No reply per action.
- The bridge merges consecutive moves and never queues stale ones: latest position wins.

## Python module boundaries (inside the bridge)

- `bridge.py` (ios-bridge): discovery, the `Device` objects, the userspace tunnel and HID session per device with automatic
  reconnect, the DDI auto-mount, the FastAPI app, `/devices`, `--mock` and lifecycle.
  - `device.hid()` is an awaitable that returns a connected HID proxy (a `MockHid` in mock mode), reconnecting as needed.
  - `device.pasteboard()` works the same way for the pasteboard service.
  - **The forwarded methods**, all awaitable, with the same signatures as pymobiledevice3's classes. Arguments are plain numbers,
    strings and tuples. The list is generated from the pinned version (`session.METHODS`):
    - `hid` (`IndigoHIDService`): `send_button(usage_page, usage_code, state)`,
      `send_digitizer(x, y, event_type, *, second=None, edge=…, target=…)`, `tap(x, y, hold=0.05)`,
      `drag(x1, y1, x2, y2, steps=20, duration=0.3, edge=…)`.
    - `pasteboard` (`PasteboardService`): `set_text(text)`, `get_text()`, `set(...)`, `get(...)`.
    - Import the constants (`DIGITIZER_EVENT_*`, `HID_BUTTON_STATE_*`, `KEY_*`, …) from
      `pymobiledevice3.remote.core_device.hid_service`.
  - **Calls are pipelined.** Calls on one service run on the phone in the order they were made, and the pipe round trip is
    sub-millisecond.
  - **Errors:**
    - `session.SessionUnavailable` (a `ConnectionError` with a Norwegian `.message`): not ready, reconnecting or lost. The next
      `hid()` reconnects with backoff. It answers at once while backing off, so it never blocks for long.
    - `session.RemoteCallError`: the call itself failed (bad arguments, for example); the session is fine.
  - `device.notify_usb_reset()` tells the bridge to drop and re-open its sessions.
- `video.py` (ios-stream): `async def video_ws(ws, device, mock: bool)`. It runs one capture helper per device, fans frames out
  to every subscriber, and stops the helper about 30 s after the last subscriber leaves. In mock mode it loops
  `ios/fixtures/mock.h264`.
- `control.py` (ios-control): `async def control_ws(ws, device)`. It maps the messages above to `device.hid()` calls.

## Proxy (`proxy/access-log-proxy.mjs`)

- `GET /panel/api/devices` returns Android (adb) and iOS (bridge `/devices`) in one list.
  - Every entry gets `platform: "android" | "ios"`.
  - iOS entries: `state` is passed through. `ro.product.model` = model, `ro.product.manufacturer` = "Apple",
    `ro.serialno` = udid, plus `ios: { iosVersion, name, screen, message }`.
- `WS /ios/video?udid=` (ios-stream) and `WS /ios/control?udid=` (ios-control) are forwarded to the bridge. Before the upgrade,
  each **requires `isSignedIn(req)` and returns 401 otherwise**. Each is access-logged like the Android streams: `ws: true`,
  `action: "stream"` for video, `action: "control"` for control, the udid, `platform: "ios"`, and ws-start / ws-slutt events.
- If the bridge is down, the iOS part of the list is just empty and Android keeps working.
- The bridge's `status.message` is passed to the panel as `iosStatus: {message}` (or `null`) next to `list`.
- Transport: `IOS_SOCK` (macOS). Or `IOS_PORT` + `IOS_TOKEN_FILE` (Windows): the token is read once at start and used to
  sign a fresh `X-Bridge-Auth` (above) for each `/devices` request and each `/ios/video` and `/ios/control` upgrade. The
  token itself is never sent, to the bridge or the browser. A bridge answer over 1 MB is aborted and treated as an error. The
  browser's own headers are never forwarded (only the WebSocket handshake headers are).
