# iPhone screen video on Windows

Date: 2026-12-21. **Test device:** iPhone 14 (iPhone14,7), iOS 26.3.1, Lightning (USB 2.0), Developer Mode on, DDI 27B52
mounted. pymobiledevice3 11.78.1. Measurements were taken on the Mac (Apple silicon, macOS 27.2.1), because no Windows PC
was available.

**Labels:**
- **MEASURED**: measured on the phone above.
- **RESEARCH**: from sources only.
- **UNVERIFIED-WIN**: expected to behave the same on Windows, but not yet run there.

## The problem

On macOS, `ios/bin/ioscap` uses Apple's CoreMediaIO screen-capture opt-in (the QuickTime route) and VideoToolbox. It gives
1170x2532 at 46–57 fps. Windows has neither API. We need a live iPhone screen on Windows with these limits:
- USB only.
- No Mac, Xcode, paid Apple account or jailbreak.
- No app installed on the phone.
- Listeners on 127.0.0.1 only, and no admin services.

## Options compared

| | Route | Frames | Windows install | License / status | Verdict |
|---|---|---|---|---|---|
| **A. DVT screenshot** (chosen) | pymobiledevice3 userspace RSD tunnel → `com.apple.instruments.dtservicehub` → `screenshot.takeScreenshot` (PNG) → PyAV/libx264 → H.264 | **~5 fps at 3 requests in flight, ~7.5 fps at 6–8 (USB-bound); ~0.45–0.6 s per frame** (MEASURED) | Nothing beyond what HID already needs: Apple Mobile Device Support, plus Developer Mode and the DDI | pymobiledevice3 GPL-3.0 (already a dependency), PyAV BSD-3 with a bundled GPL FFmpeg/x264 build; both active | **Implemented** (`ios/shotcap.py`) |
| B. CoreDevice `com.apple.coredevice.screencaptureservice` | same tunnel, `capturescreenshot` (PNG only) | 1.3 fps sequential (MEASURED) | same as A | same as A | Slower than A, so not used |
| C. Lockdown `com.apple.mobile.screenshotr` | usbmux, no tunnel | — | — | — | `InvalidServiceError` on iOS 26 even with the DDI mounted (MEASURED). Gone since the iOS 17 DDI change |
| D. CoreDevice `displayservice` video stream | tunnel, RTP/HEVC, real 60 fps | — | same as A | pymobiledevice3 | `getmediasupportinfo` returns `supportedFeatures: 0` on iOS 26.3.1 (MEASURED). pymobiledevice3 gates it to **iOS 27+**. **Best future option** once the phone runs iOS 27; the player would need HEVC, or a transcode to H.264 |
| E. QuickTime USB protocol ("Valeria", what macOS CMIO uses) | vendor control request `0x40/0x52/0/2` makes the phone re-enumerate with a hidden config containing a `0xFF/0x2A` bulk interface; QuickTime `PING/SYNC/ASYN/FEED` messages carry H.264 sample buffers | Native, up to 60 fps, low latency (RESEARCH) | Needs a **kernel driver**: [RayrenSX/iPhoneMirror](https://github.com/RayrenSX/iPhoneMirror) (GPL-3.0, active 2026-12) installs `libusb0.sys` 1.2.6.0 as a per-device **UpperFilter** over `usbccgp` with admin rights. It keeps Apple's driver and usbmux running, and warns: never replace the Apple parent driver with Zadig. Their own diagnostics document **BSODs** (`WDF_VIOLATION`, `0x7F`) from racing the filter against re-enumeration | [quicktime_video_hack](https://github.com/danielpaulus/quicktime_video_hack) (MIT) never got Windows working: the author writes "I have given up on windows support". iPhoneMirror reimplemented it in C++ | **Not implemented.** See below |
| F. AirPlay receiver (UxPlay, GPL-3.0; Windows build via MSYS2) | Wi-Fi, mDNS, phone-side "Screen Mirroring" tap every time | 60 fps H.264 | Bonjour plus LAN listeners | active | Rejected: network, not USB. It breaks the 127.0.0.1-only rule and needs someone at the phone |
| G. XCUITest runner (WDA / DeviceKit) | app on the phone | 10–30 fps | Xcode signing, 7-day re-sign | — | Rejected: an app on the phone plus an Apple-ID chore |

**Why not E (QuickTime USB) now:**
1. **It can't be developed or tested here.** On macOS 26+, the interface is held by Apple's CMIO stack behind the private
   `com.apple.coremedia.valeria.allow` entitlement. That's why QVH died ([QVH #162](https://github.com/danielpaulus/quicktime_video_hack/issues/162)).
   Writing a USB protocol stack plus a Windows kernel-filter install with no device to test against would ship untested
   code.
2. **The install is heavy.** It needs an admin, kernel-filter registration per device (`install-filter.exe`, libusb-win32,
   LGPL). It also needs either a C/C++ protocol implementation or ~1–2 kLOC of Python on pyusb. The one project that does it
   has a documented BSOD history.
3. **It resets the USB link**, as ioscap does on the Mac, and the HID tunnel has to reconnect after that.

It remains the only USB route to real 60 fps on Windows before iOS 27. If 5 fps turns out to be too little, it is the next
thing to build: a separate helper with the same stdout contract, tested on a spare Windows PC first.

## Measurements (MEASURED, iPhone 14 / iOS 26.3.1, USB 2.0, Mac host)

Every screenshot is a **16-bit RGB PNG, 1170x2532, ~4.3 MB**, encoded on the phone. There is no option for a smaller format
or a lower resolution.

| Path | In flight | fps | Time per request | Host CPU (Python) |
|---|---|---|---|---|
| DVT screenshot | 1 | 2.0 | 456 ms median, p90 820 ms | low |
| DVT screenshot | 2 | 3.0 | ~650 ms | |
| DVT screenshot | 3 (default) | **5.0–5.2** | **530–600 ms** | |
| DVT screenshot | 4 | 5.8 | ~690 ms | |
| DVT screenshot | 6 | 7.4 | ~800 ms | ~40% of one core (tunnel) |
| DVT screenshot | 8 | 7.8 | ~1 s | ~35% (≈33 MB/s: the USB 2.0 ceiling) |
| CoreDevice screencaptureservice | 1 | 1.3 | 666 ms median | |

**Other figures:**
- **Host encode** (PNG decode + scale to 738x1600 + x264 veryfast/zerolatency): **~35 ms per frame**. That's ~18 KB per frame
  for ordinary screens, i.e. well under 1 Mbit/s at 5 fps.
- **Tunnel open:** 0.2 s. **First frame to the WebSocket viewer:** ~1.2 s after the first viewer joins. A second viewer gets
  the cached keyframe at once.
- **Latency:** the time from request to frame arrival (column 3) bounds the latency from above. The phone takes the picture
  somewhere between receiving the request and sending the PNG. Expect **about 0.3–0.6 s from a change on the phone to the
  picture in the browser**, against 60–70 ms with ioscap. The input path (HID) is unaffected.
- **Coexistence:** the helper opens its own tunnel next to the bridge's HID worker tunnel. Both kept working throughout
  (MEASURED). Unlike ioscap, it does not reset the phone's USB.

`IOS_SHOT_PARALLEL` (1–8) trades latency for fps. 3 is the default; set 1 for the freshest frames at 2 fps.

## What was built

- **`ios/shotcap.py`:** the capture helper, one per watched iPhone, started by the bridge.
  - It opens a userspace tunnel (no root, no driver) and runs `IOS_SHOT_PARALLEL` DVT screenshot loops, each on its own DTX
    connection and staggered.
  - It drops frames that arrive after a newer one.
  - It encodes with PyAV/libx264: high profile, level 4.1, no B-frames, SPS/PPS before every IDR, an IDR on stdin `k` and
    every 10 s.
  - It writes **the same stdout records as ioscap**. The WebSocket protocol, `ios/PROTOCOL.md` framing and
    `panel/ios-player.js` are unchanged.
  - It writes Norwegian status messages for problems: Developer Mode off, DDI missing, locked, untrusted, unplugged.
- **`ios/video.py`:** `IOS_VIDEO_BACKEND=auto|ioscap|screenshot`.
  - `auto` means ioscap on macOS (same command line as before) and screenshot everywhere else.
  - Only ioscap triggers `notify_usb_reset()`.
- **Dependencies:**
  - `av==19.1.0` (wheels for win_amd64, win_arm64 and macOS).
  - `ios/requirements-windows.txt`: the same `requirements.in` hash-locked for `x86_64-pc-windows-msvc`. It adds pywin32 and
    colorama. Install with `uv pip sync --require-hashes ios\requirements-windows.txt`.
- **Testing on the Mac:** `IOS_VIDEO_BACKEND=screenshot` runs the Windows path on the Mac. The Mac lock file leaves PyAV out (Windows only), so first run `uv pip install --python ios/.venv/bin/python av==19.1.0` in a test environment.

## Known residual risk: UDP sockets on loopback (not patched)

Windows has no AF_UNIX datagram socketpair, so pymobiledevice3 builds the userspace tunnel's internal datagram pipe from a
connected pair of **UDP sockets on 127.0.0.1**, and `socket.socketpair()` briefly **listens on 127.0.0.1** while pairing.
This happens in the HID worker and in this helper, per iPhone. Other local accounts can reach these sockets: a hostile
local user could try to race the socketpair or send datagrams into the tunnel. We do not patch pymobiledevice3 for this.
It is accepted only because the Windows setup **requires a single-user PC** (README, "Windows: security"), where the only
local programs are your own. Don't run this on a PC that other people log in to.

## Must be verified on a real Windows PC

1. `uv pip sync --require-hashes ios\requirements-windows.txt` succeeds, and `python -c "import av; av.codec.Codec('libx264','w')"`
   works (the win_amd64 wheel ships `libx264-165.dll`; checked by unpacking the wheel, not run).
2. pymobiledevice3's `UserspaceRsdTunnel` opens against Apple Mobile Device Service (usbmux on 127.0.0.1:27015). The HID
   path depends on this too.
3. `ios\shotcap.py --udid <UDID> --stats 5 > NUL` prints `stats in=… fps` lines. Expect the same ~5 fps: the limit is the
   phone's PNG encoding and USB 2.0, not the host.
4. The bridge starts and stops the helper: closing the viewer stops it after 30 s, and the stop script kills it.
   - The helper uses a stdin thread rather than asyncio pipes, which is portable.
   - The bridge's asyncio subprocess needs the Proactor event loop, the Windows default. The HID worker needs the same.
5. Behaviour when the phone is locked, unplugged and replugged, and in landscape. On orientation change the helper
   re-creates the encoder and sends a new config if the screenshot size changes.
6. CPU use on the target PC at the default settings.

## Install steps for the user (Windows)

1. Install **Apple Devices** from the Microsoft Store, or iTunes. Either brings Apple Mobile Device Support (the USB driver
   and usbmux). Do **not** use Zadig on the iPhone.
2. Plug in the iPhone, unlock it and tap **Stol på / Trust**.
3. On the iPhone, turn on **Developer Mode** (Settings → Privacy & Security → Developer Mode) and restart when asked.
4. Run the setup script. It installs the Python environment from `ios\requirements-windows.txt`. No extra drivers, no
   ffmpeg and no admin rights are needed for video.
5. Start the app. The bridge mounts the developer disk image automatically, and the iPhone's screen shows up in the panel
   at about 5 frames per second.
