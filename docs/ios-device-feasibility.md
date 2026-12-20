# iPhone as a controlled device: feasibility report

Date: 2026-12-19. Inputs: [ios-device-research.md](ios-device-research.md) (web research) and a hands-on probe with a
throwaway prototype on the real phone.

**Test device:** iPhone 14 (iPhone14,7), iOS 26.3.1 (23D8133), on USB 2.0 (480 Mb/s).
**Test host:** Apple-silicon Mac, macOS 27.2.1, Command Line Tools only (no Xcode).

**Labels:**
- **VERIFIED**: verified on the real iPhone above.
- **RESEARCH**: from sources only.
- **UNTESTED**: not tested at all.

## Headline

**Video and control both work on iOS 26 without Xcode, without an Apple ID, without WebDriverAgent and without root (VERIFIED).**

**How it differs from the research:**
- The research expected that iOS 26 needs an XCUITest runner such as WebDriverAgent, with re-signing every 7 days.
- It assumed the CoreDevice HID service (`dtuhidd`) ships only in developer disk images (DDIs) from the Xcode 27 era, and that
  those images don't match iOS 26.
- In practice, `pymobiledevice3 mounter auto-mount` downloaded such an image (DDI build 27B52). It mounts on iOS 26.3.1, and
  `com.apple.coredevice.hid.indigo` then shows up and works.
- The only parts that really need iOS 27 are pymobiledevice3's own video stream and its `universal-hid-service` typing. We need
  neither.

## Options compared

| | **A. CMIO video + CoreDevice HID** (recommended) | B. CMIO video + WebDriverAgent | C. DeviceKit runner only |
|---|---|---|---|
| Video | Apple's QuickTime route (CoreMediaIO opt-in, then AVFoundation), own Swift helper. **1170x2532 @ 46–57 fps, ~13% of one core (VERIFIED)** | same | Runner H.264, ~30 fps at 50% scale (RESEARCH) |
| Input | pymobiledevice3 `hid.indigo` over an in-process userspace tunnel: tap, live drag, Home gesture, buttons, keyboard keycodes, clipboard (VERIFIED) | WDA over HTTP (RESEARCH) | DeviceKit JSON-RPC (RESEARCH) |
| Latency, click to changed frame on the Mac | **60–70 ms (VERIFIED)**. Per-event send 0.1–2 ms with one long-lived process | ~100–250 ms per WDA action (RESEARCH, unmeasured) | ~100–250 ms (RESEARCH) |
| Xcode | **No** | Yes (signing) | Yes (signing) |
| Apple ID / 7-day re-sign | **No** | Yes, every 7 days | Yes, every 7 days |
| Root | No | No | No |
| One-time phone setup | Trust, Developer Mode | Trust, Developer Mode, Enable UI Automation, trust the developer certificate | same as B |
| Recurring chores | DDI mount after each iPhone reboot (can be automated in `start.sh`) | Same, plus re-sign every 7 days | same as B |
| Mac permission | Camera access for the terminal that runs `start.sh` (one-time prompt) | same | none |
| Several iPhones | Probably: CMIO lists one device per phone and HID is per UDID (UNTESTED) | WDA port per device (RESEARCH) | same |
| Risk on iOS/macOS updates | **Medium-high.** Private CoreDevice services, reverse-engineered by pymobiledevice3. These are the services Xcode itself uses, so they are likely to stay, but there is no guarantee. CMIO is a public API. | Medium. XCUITest is private-ish, but Appium tracks it closely | Medium-high. Young project |

## Recommendation: A

**Planned design:**
- **Video helper:** a small Swift helper (compiled with the CLT `swiftc` in `setup.sh`) enables screen-capture devices, captures
  the iPhone and encodes **H.264 with VideoToolbox**. The H.264 feeds the existing WebCodecs player. MJPEG is only used in the
  prototype.
- **Bridge:** one long-lived Python process per Mac (pymobiledevice3 installed by `setup.sh` with `uv tool`). It holds a userspace
  tunnel and a HID session per iPhone, and listens on 127.0.0.1 only.
- **Proxy:** the proxy exposes the bridge under its existing login and access log.

**Known issues to engineer around:**
1. **Starting a capture resets the phone's USB connection** a few seconds in, which drops the HID session. The bridge has to
   reconnect on error. A fixed delay alone is not enough (VERIFIED: one drop after a 12 s wait).
2. **Text input:** the keyboard path only covers ASCII. Use the pasteboard service (VERIFIED working) for æøå and longer text:
   set the clipboard, then paste.
3. **The Home button** has ~440 ms of built-in delay (iOS waits for a double press). Use the bottom-edge swipe instead (~300 ms).
4. **Status bar:** iOS shows a clean 09:41 status bar while being captured. This is cosmetic.
5. **Bandwidth:** the prototype's MJPEG uses ~2.2 MB/s, too heavy for remote use. H.264 fixes it.
6. **Not yet tested:** locked phone, unplugging and replugging, several iPhones, landscape apps, video after an iPhone reboot
   (the DDI must be re-mounted; `mounter auto-mount` handles it).

## What the panel will be like compared with Android

- **About the same:** live screen quality and frame rate, tap/drag/scroll feel, and local latency (VERIFIED in the prototype). The
  user judged the prototype "works great".
- **Different:**
  - Typing goes through HID keycodes or the clipboard rather than scrcpy's text injection.
  - There is no adb shell, so Android-only menu actions (APK install, shell, etc.) are hidden for iPhones.
  - Screen on/off maps to the Lock button.
  - Rotation and landscape need separate handling.
- **Startup:** each iPhone takes ~15 s after `start.sh` before input is ready, because of the USB reset.

## Decisions for the user

1. **Architecture A** (no Xcode, no Apple ID, no 7-day chore)? Or B, the more conventional route with the weekly chore, as a
   fallback?
2. **New dependencies** installed by `setup.sh`:
   - `uv` (Homebrew), then `pymobiledevice3` as a uv tool. It's Python with many transitive packages and is GPL-3.0. We call it
     as a separate tool and import it in our bridge; we don't vendor it.
   - `libimobiledevice` is optional and only used for discovery. pymobiledevice3 can do discovery too, so we could drop it.
3. **Developer Mode stays on**, and the phone gets a developer disk image mounted automatically by `start.sh`. OK?
4. **Camera permission:** the terminal running `start.sh` needs macOS Camera access. That's how the screen-capture device
   appears. OK?
