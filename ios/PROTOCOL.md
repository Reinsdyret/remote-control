# iOS bridge contract

Shared contract between the iOS bridge (`ios/`), the access-log proxy and the panel. Change it only with the lead's say-so.

## Processes

- **The bridge:** `ios/bridge.py`, one process for all iPhones, run with `ios/.venv/bin/python`.
  - It listens on **127.0.0.1:$IOS_PORT** (default 8010) only.
  - `start.sh` starts it, `stop.sh` stops it, and `status.sh` shows it.
  - `--mock` runs it with no hardware: two fake iPhones, looped fixture video, and control actions logged to stdout.
- **The capture helper:** `ios/bin/ioscap`, compiled by `setup.sh` from `ios/capture/*.swift` with CLT `swiftc`. The video
  module starts one per iPhone, only while someone is watching it.
  - It turns on screen-capture devices for its own process, captures the iPhone (AVFoundation, muxed device) and encodes H.264
    with VideoToolbox.
  - It writes framed Annex-B to stdout (the framing is defined by `ios/video.py`). It never opens a socket.
- **No other listeners.** The pymobiledevice3 userspace tunnel runs in the bridge's own process and opens no ports.

## Bridge HTTP API (127.0.0.1 only, reached only through the proxy)

`GET /devices` → `{"list": [Device, ...]}`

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
  - `device.hid()` is an awaitable that returns a connected `IndigoHIDService` (or a `MockHid` in mock mode), reconnecting as
    needed.
  - `device.pasteboard()` works the same way for the pasteboard service.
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
