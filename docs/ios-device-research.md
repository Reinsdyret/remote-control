# iPhone (iOS 26) as a controlled device: feasibility research

Date: 2026-12-19. Scope: web research only (no code changes, nothing tested on a device).
Target: an iPhone on iOS 26 plugged into an Apple-silicon Mac (macOS 27) over USB, with live video and tap/swipe/type from the
existing browser UI. All listeners must stay on 127.0.0.1, behind the auth and access-log proxy on 127.0.0.1:8080.

Constraints: free Apple ID only (no paid Developer Program). Xcode is not installed (Command Line Tools only), but the user can
install it. No root, no background daemons. No scraping of macOS iPhone Mirroring. Lean dependencies.

Labels used below:
- **UNCONFIRMED**: no primary source found, or not tested on iOS 26 / macOS 27.
- **(iOS 26?)**: the source predates iOS 26 or macOS 26 and may be out of date.

---

## TL;DR

> **Superseded by hands-on testing (2026-12-19):** item 1 below did not hold on the real phone. `mounter auto-mount` mounted an Xcode-27-era DDI (27B52) on iOS 26.3.1, and `com.apple.coredevice.hid.indigo` worked (tap, drag, buttons, keyboard via raw HID keycodes). See [ios-device-feasibility.md](ios-device-feasibility.md).

1. **On iOS 26 there is no supported way to get both video and input without an on-device XCUITest runner.**
   - The pymobiledevice3 CoreDevice HID and display services (`com.apple.coredevice.hid.*`, `displayservice`,
     `screencaptureservice`) would avoid WDA entirely. But they come from launch daemons (`dtuhidd`, `dtscreencaptured`) that
     ship only in **Xcode 27-era Developer Disk Images**. The Xcode 26 images, which are the ones that match iOS 26, do not
     have them.
   - Video streaming over those services additionally needs **iOS 27+**.
   - Sources: [ddi_services.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/remote/ddi_services.py),
     [issue #2197](https://github.com/doronz88/pymobiledevice3/issues/2197),
     [PR #2198](https://github.com/doronz88/pymobiledevice3/pull/2198),
     [display_service.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/remote/core_device/display_service.py).
   - If the phone is updated to iOS 27, this becomes the best option (see Architecture C).
2. **The practical iOS 26 route is an XCUITest runner (WebDriverAgent, or mobile-next DeviceKit) signed with the free personal team.**
   - It is launched without Xcode by go-ios (`ios tunnel start --userspace`, no root, then `ios runwda` / `ios runtest`) or by
     pymobiledevice3 (in-process userspace tunnel, no root).
   - Video comes from the runner: WDA gives MJPEG (default 10 fps). DeviceKit gives MJPEG or **H.264** (default 30 fps, scale 50%),
     and H.264 can be fed straight into our WebCodecs player.
3. **The QuickTime USB protocol reimplementation (quicktime_video_hack) is dead on macOS 26+.**
   - The USB interface now requires Apple's private `com.apple.coremedia.valeria.allow` entitlement.
   - Source: [QVH #162](https://github.com/danielpaulus/quicktime_video_hack/issues/162).
   - **Apple's own CoreMediaIO path works: VERIFIED LOCALLY** (team probe, 2026-12-19). This is AVFoundation after the
     `kCMIOHardwarePropertyAllowScreenCaptureDevices` opt-in.
   - Test setup: this Mac on macOS 27.2.1, an iPhone 14 on iOS 26.3.1.
   - Result: **1170x2532 at ~56 fps, ~13% of one core**, no Xcode, with Camera TCC granted to the terminal.
   - It needs a small Swift helper, the macOS Camera permission, and an H.264 encode via VideoToolbox.
   - **That makes it the video source of choice**, with a runner used only for input.
4. **Xcode is needed once, and then once every 7 days, only to get a personal-team signing certificate and provisioning profile.**
   - Re-signing a prebuilt WDA or DeviceKit and installing it can be done without Xcode
     (`ios ui install wda --p12file … --profile …` in go-ios).
   - Free profiles expire after 7 days ([Apple membership comparison](https://developer.apple.com/support/compare-memberships/)).
   - xtool claims free-Apple-ID signing without Xcode.app, but its setup still asks for an `Xcode.xip`, and producing a
     profile for an arbitrary runner bundle ID is **UNCONFIRMED**.
5. **Watch for listeners that bind 0.0.0.0.**
   - `ios forward` in go-ios binds `0.0.0.0` ([forward.go](https://github.com/danielpaulus/go-ios/blob/main/ios/forward/forward.go)).
   - `ios screenshot --stream` listens on 0.0.0.0:3333.
   - pymobiledevice3 `usbmux forward` defaults to `127.0.0.1`
     ([cli/usbmux.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/cli/usbmux.py)).
   - Use pymobiledevice3 for forwarding, or our own usbmux forwarder, or go-ios as a library with a 127.0.0.1 listener.

---

## 1. Screen video over USB on macOS

### 1a. CoreMediaIO / AVFoundation (the QuickTime "New Movie Recording" route)

**Mechanism**
- The process sets `kCMIOHardwarePropertyAllowScreenCaptureDevices = 1` on the CMIO system object.
- The iPhone then shows up as an AVFoundation capture device of type `.muxed`, and the process captures it with
  `AVCaptureSession`.
- Sources: [Apple forums 759245](https://developer.apple.com/forums/thread/759245),
  [Apple forums 94744](https://developer.apple.com/forums/thread/94744),
  [gist (rgov)](https://gist.github.com/rgov/737a8388747d44f81e5792d89188859f),
  [DEV post](https://dev.to/apoorvdarshan/your-mac-can-screenshot-a-usb-iphone-apple-just-hides-the-device-5831),
  [CMIO docs](https://developer.apple.com/documentation/coremediaio/cmiosystemobject-properties.md).

**Status on macOS 26+ / iOS 26: VERIFIED LOCALLY**
- Team probe on 2026-12-19: macOS 27.2.1 with an iPhone 14 on iOS 26.3.1.
- Result: 1170x2532 at ~56 fps, ~13% of one core, no Xcode, Camera TCC granted to the terminal.
- Latency and lock-screen behaviour were not measured in the probe.
- Before the probe, no developer source covered this route.
- One Apple Community thread reports the iPhone missing from QuickTime on iOS 26.0.1. A reply in the same thread says it still
  works on iOS 26 ([discussionsjapan 256158443](https://discussionsjapan.apple.com/thread/256158443)).
- Another user reports lower quality on Tahoe ([256154125](https://discussions-cn-prz.apple.com/thread/256154125)).
- Verdict: **probably works, UNCONFIRMED.**
- This is Apple's own entitled path, so the Valeria entitlement block that broke QVH should not apply. **UNCONFIRMED.**

**ffmpeg**
- In principle `ffmpeg -f avfoundation` can open the device, but stock ffmpeg does not set the CMIO opt-in. No source shows it
  working.
- The ffmpeg tracker has related Sonoma tickets about Continuity Camera device types
  ([trac 2024-05](https://ffmpeg.org/pipermail/ffmpeg-trac/2024-May/069281.html)).
- Plan instead on a ~150-line Swift CLI, which Command Line Tools can compile with `swiftc` (no Xcode). It would:
  - set the opt-in,
  - wait for the device,
  - capture,
  - encode with `VTCompressionSession` to H.264 Annex-B on Apple-silicon hardware (low CPU),
  - and write to a 127.0.0.1 socket.

**Permissions and device state**
- Permissions: macOS will ask for **Camera** TCC permission for the capturing binary (standard AVCaptureDevice authorization).
  Screen Recording permission should not be needed. **UNCONFIRMED.**
- The phone must be paired and trusted.
- When the phone is locked, QuickTime historically shows the lock screen instead of failing. **UNCONFIRMED (iOS 26?).**
- QuickTime recordings are typically native resolution at up to 60 fps, with latency well under 200 ms. Both figures are
  **UNCONFIRMED**, with no primary measurement found.

**Multiple iPhones**: each appears as its own capture device (expected, **UNCONFIRMED**).

**Pros and cons**
- Pros: no on-device app, Apple-supported plumbing, H.264 via a hardware encoder.
- Cons: video only (input still needs WDA/DeviceKit). Undocumented opt-in. Behaviour on macOS 27 untested.
- There is also a Tahoe report that screen recording blacks out AirPlay/iPhone mirroring
  ([256155053](https://discussions.apple.com/thread/256155053)). That is irrelevant to us, but it shows the area is fragile.

### 1b. Protocol reimplementations

- **danielpaulus/quicktime_video_hack (QVH)**: last commit in 2023. **Broken on macOS 26**. Claiming the Valeria USB
  interface fails with `missing entitlement com.apple.coremedia.valeria.allow`.
  - nanoscopic (Feb 2026): "effectively dead on modern m1+ systems". SIP-off is not enough, and AMFI cannot be disabled on
    modern Macs ([QVH #162](https://github.com/danielpaulus/quicktime_video_hack/issues/162)).
  - It still works on Linux. Out of scope here.
- **go-ios**: has no QuickTime-protocol capture. Its video options are runner-based (section 1c).

### 1c. Runner-based video (WebDriverAgent / DeviceKit)

**WebDriverAgent MJPEG server**
- Default device port **9100**, multipart/x-mixed-replace.
- Settings:

  | Setting | Default | Range |
  |---|---|---|
  | `mjpegServerFramerate` | 10 fps | |
  | `mjpegServerScreenshotQuality` | 25 | 1–100 |
  | `mjpegScalingFactor` | 100 | 1–100 |
  | `mjpegFixOrientation` | | |

- Initial values can come from the env vars `MJPEG_SCALING_FACTOR` and `MJPEG_SERVER_SCREENSHOT_QUALITY`.
- The docs give a sample tuning of 15 fps / scale 50 / quality 50.
- Source: [Appium MJPEG guide](https://appium.github.io/appium-xcuitest-driver/latest/guides/mjpeg/).
- It is built from repeated screenshots, so in practice it tops out at roughly 10–20 fps with about 100–300 ms of latency.
  **UNCONFIRMED** (no published benchmark found; an Appium forum post suspects a hard 10 fps cap:
  [discuss](https://discuss.appium.io/t/request-method-to-record-the-original-stream/35427)).
- Not H.264: it would need either an `<img>`/canvas MJPEG path in the browser or server-side transcoding.

**mobile-next DeviceKit**
- An XCUITest runner billed as "a modern WebDriverAgent alternative", actively maintained (v0.0.38, 2026-11-13).
- Endpoints:
  - `GET /mjpeg?fps=10&quality=25&scale=100`
  - `GET /h264?fps=30&bitrate=4000000&quality=60&scale=50` (fps 1–60, scale 10–100)
  - a ReplayKit broadcast extension sending raw **H.264 NAL units on TCP 12005** at up to 60 fps, plus Opus audio on 12006
- It binds `127.0.0.1` by default (`DEVICEKIT_LISTEN_HOST`).
- Source: [devicekit-ios README](https://github.com/mobile-next/devicekit-ios).
- The README states minimum iOS 14 and Xcode 15+ for building, with prebuilt `devicekit-ios-runner.ipa` in
  [releases](https://github.com/mobile-next/devicekit-ios/releases).
- go-ios integrates it:
  - `ios ui install devicekit` (default artifact from deviceboxhq.com, bundle `com.deviceboxhq.goios.devicekit.runner`)
  - `ios ui stream h264` ("WDA stream supports mjpeg only; use --driver=devicekit for h264")
  - Sources: [cmd_device_ui_install.go](https://github.com/danielpaulus/go-ios/blob/main/cmd_device_ui_install.go),
    [cmd_ui.go](https://github.com/danielpaulus/go-ios/blob/main/cmd_ui.go).
- The `/h264` endpoint is probably screenshot-fed, so real fps is below 30. The broadcast extension uses real ReplayKit
  frames, but someone must start it on the phone through the system broadcast picker, and it stops on lock or reboot.
  **UNCONFIRMED** for both.
- H.264 Annex-B fits our existing WebCodecs player.

**go-ios `ios screenshot --stream`**: MJPEG built from DVT/screenshot calls, on **0.0.0.0:3333**, so it would be exposed on
the LAN. Low fps. Avoid, or use it only behind a firewall rule.

### 1d. pymobiledevice3

- `developer dvt screenshot` and `developer core-device screen-capture screenshot` produce single PNGs. That is a few fps at
  best (**UNCONFIRMED**) and not a stream.
- The real streamers (`developer core-device display serve-web | serve-vnc | start-video-stream`, RTP/**HEVC**, WebCodecs viewer)
  refuse to run below **iOS 27**: "Older versions accept the start request and the HID input, but never send a frame"
  ([display_service.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/remote/core_device/display_service.py),
  [screen-mirroring guide](https://github.com/doronz88/pymobiledevice3/blob/master/docs/guides/screen-mirroring.md)).
- `serve-web` binds 127.0.0.1 by default and has `--password` (same guide).
- The codec is HEVC. WebCodecs can decode HEVC in Safari and in Chrome on macOS with hardware support, but our player is
  H.264-only today.

### 1e. AirPlay receivers (UxPlay etc.)

- UxPlay is actively maintained (v1.73.7, 2026-09). It outputs H.264/H.265 via GStreamer
  ([UxPlay](https://github.com/FDH2/UxPlay)).
- An iOS 26.6 mirror-negotiation bug was reported and closed ([#547](https://github.com/FDH2/UxPlay/issues/547)).
- It is **network-based, not USB**: it needs Bonjour advertising and LAN listeners, which breaks the 127.0.0.1-only rule.
- Someone has to start mirroring on the phone from Control Center. It provides no input. **Reject.**

### Video comparison

| Option | Codec | Res / fps (expected) | Latency | Xcode / sign / root | iOS 26 status |
|---|---|---|---|---|---|
| CMIO + AVFoundation + VT encode (own Swift helper) | H.264 (our encode) | 1170x2532 / ~56 (measured) | low (not measured) | none / none / none (Camera TCC) | **VERIFIED locally** (iOS 26.3.1, macOS 27.2.1) |
| QVH | H.264 | native / 60 | low | n/a | **Dead on macOS 26+** |
| WDA MJPEG :9100 | MJPEG | scalable / ~10–15 | medium | runner signing | works (driver ≥ 9.5 for 26.0–26.3; ≥ 10.23.2 for 26.4+) |
| DeviceKit `/h264` | H.264 | 50% / ≤30 | low–medium | runner signing | works per README (iOS 14+) **UNCONFIRMED on 26** |
| DeviceKit ReplayKit :12005 | H.264 | native / ≤60 | low | runner + host app signing; manual start | **UNCONFIRMED** |
| pymobiledevice3 display stream | HEVC RTP | native / 60 | low | none | **iOS 27+ only** |
| UxPlay | H.264/H.265 | native / 60 | low | none | violates network rules |

The WDA row's version requirements come from the
[Appium system requirements](https://appium.github.io/appium-xcuitest-driver/11.0/getting-started/system-requirements/).

---

## 2. Input control

### 2a. WebDriverAgent (appium/WebDriverAgent)

**Capabilities**
- Tap, swipe/drag, long press and multitouch via W3C Actions, plus typing via `/wda/keys` or element `value`.
- Hardware buttons via `/wda/pressButton` (home, volumeUp, volumeDown), plus `/wda/lock` and `/wda/unlock`.
- go-ios's UI client exposes `tap`, `swipe`, `long-press`, `type`, and `button` (WDA: home only; DeviceKit: lock and volume
  too). It defaults to WDA at `http://127.0.0.1:8100` ([cmd_ui.go](https://github.com/danielpaulus/go-ios/blob/main/cmd_ui.go)).
- pymobiledevice3 has `developer wda tap | press | unlock | type | screenshot`
  ([cli/developer/wda.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/cli/developer/wda.py)).

**Latency**: no published per-action figures found. Expect tens to a few hundred ms per HTTP action; W3C action chains are
slower. **UNCONFIRMED.** For lower latency, send coordinate taps (`/wda/tap`, or W3C pointer actions with coordinates)
rather than element lookups.

**iOS 26 notes**
- Settings → Developer → **Enable UI Automation** must be on, and Developer Mode must be on
  ([Appium device setup](https://appium.github.io/appium-xcuitest-driver/10.32/getting-started/device-setup)).
- One XCTest regression is known on iOS 26: navigation-bar buttons are missing from the element tree. It doesn't affect
  coordinate taps ([Apple forums 804726](https://developer.apple.com/forums/thread/804726)).
- iOS 26.2 broke web contexts until a driver update. That doesn't affect us
  ([discuss](https://discuss.appium.io/t/ios-mobile-automation-runtime-domain-was-not-found-issue-on-ios-26-2/46065)).

### 2b. DeviceKit (alternative runner)

- JSON-RPC over HTTP/WebSocket on 127.0.0.1:12004.
- Supports tap, swipe, long-press, type, and hardware buttons (home, lock, volume). Also orientation, open-URL, foreground
  app, and the accessibility tree ([README](https://github.com/mobile-next/devicekit-ios)).
- One runner gives both input and H.264 video, which suits our WebCodecs pipeline better than WDA.
- It is younger and smaller than WDA. Its license field reads "NOASSERTION" on GitHub, so check the license file before
  bundling it.

### 2c. Building and signing with a free personal team

**Free-account limits**
- At most 10 App IDs, each expiring after 7 days.
- Profiles "expire 7 days from issuance".
- 3 devices per platform.
- Source: [Apple: compare memberships](https://developer.apple.com/support/compare-memberships/).
- Free accounts are also commonly limited to **3 sideloaded apps per device**, and free profiles have no wildcard support.
  **UNCONFIRMED** as an Apple-documented figure.
- WDA counts as 1 app (the `.xctrunner`). DeviceKit with its broadcast extension needs the runner plus the host app, which
  uses about 2 apps and 3 App IDs.

**Is `xcodebuild` unavoidable?**
- For *building* WDA or DeviceKit from source, yes: you need full Xcode.
- For *installing* a prebuilt runner, no:
  - go-ios v1.3.x re-signs in pure Go (`aluedeke/go-codesign`) and installs:
    `ios ui install wda|devicekit [--path X.zip|.ipa|.app] --bundleid <id> --p12file cert.p12 --p12password … --profile x.mobileprovision`
    ([cmd_device_ui_install.go](https://github.com/danielpaulus/go-ios/blob/main/cmd_device_ui_install.go)).
  - The default artifacts are `WebDriverAgentRunner-13.2.0.zip` and `devicekit-ios-runner-0.0.18.ipa` from
    **deviceboxhq.com**, a third-party host. Prefer pinning `--path` to an artifact you download from the official GitHub
    releases and checksum yourself.
  - go-ios's automatic profile creation (`ios device signing …`) uses **App Store Connect API keys**, so it needs the paid
    program ([cmd_device_signing.go](https://github.com/danielpaulus/go-ios/blob/main/cmd_device_signing.go)).
  - Appium also ships prebuilt WDA: `appium driver run xcuitest download-wda`, then `usePreinstalledWDA` / `prebuiltWDAPath`
    ([run-prebuilt-wda](https://appium.github.io/appium-xcuitest-driver/latest/guides/run-prebuilt-wda/)). It is still unsigned
    for real devices.
  - `zsign` can do the same re-signing step (not verified for xctrunner bundles; **UNCONFIRMED**).

**The real blocker is getting a free-team certificate and profile without Xcode.**
- Minimal Xcode involvement (one-time setup, then weekly):
  1. Install Xcode and add the Apple ID in Settings → Accounts. A "Personal Team" appears.
  2. Create an empty iOS App project, or open `WebDriverAgent.xcodeproj`.
     - Set team = Personal Team.
     - Set a unique bundle ID, e.g. `com.<you>.wda.WebDriverAgentRunner` (the `.xctrunner` suffix is added by Xcode for
       UI-test runners).
     - Plug in the phone, run once, and Xcode auto-registers the device and creates the "iOS Team Provisioning Profile".
  3. Export the "Apple Development: <name>" identity from Keychain as a `.p12`. Take the profile from
     `~/Library/Developer/Xcode/UserData/Provisioning Profiles/` (path in Xcode 16+, **UNCONFIRMED** for Xcode 26).
  4. Every 7 days, open Xcode and build again, or run
     `xcodebuild -allowProvisioningUpdates build-for-testing …` with the account still signed in. Then re-sign and reinstall.
- At that point the simplest approach is to let `xcodebuild build-for-testing` produce the signed runner and only use go-ios
  or pymobiledevice3 to install and launch it. Re-signing a prebuilt runner only pays off if you want to avoid keeping the
  WDA source tree around.
- **xtool** ([xtool-org/xtool](https://github.com/xtool-org/xtool),
  [Swift forums](https://forums.swift.org/t/xtool-cross-platform-xcode-replacement-build-ios-apps-on-linux-and-more/79803)):
  - It authenticates an Apple ID (free accounts supported, per secondhand
    [blog](https://byteiota.com/xtool-build-and-deploy-ios-apps-on-linux-no-mac-needed/)) and signs and installs SwiftPM apps.
  - Setup asks for a user-supplied `Xcode.xip` for the SDK.
  - Whether it can mint a profile for an XCUITest runner bundle that we then sign with go-ios is **UNCONFIRMED**. It is
    worth a spike, since it would remove Xcode.app from the weekly loop.

**Device prerequisites**
- **Developer Mode**: Settings → Privacy & Security → Developer Mode, then reboot. The toggle only appears after a dev-signed
  app is installed or after Xcode or a tool "reveals" it. pymobiledevice3 has `amfi` commands for this, **UNCONFIRMED**
  on 26.
- **Enable UI Automation**: Settings → Developer.
- **Trust the developer certificate** on first launch of a free-team app: Settings → General → VPN & Device Management → trust
  "Apple Development: <Apple ID>". This is standard free-provisioning behaviour (**UNCONFIRMED** wording on iOS 26).
- **Developer Disk Image** must be mounted after every reboot: `pymobiledevice3 mounter auto-mount` or `ios image auto`.
  testmanagerd, which XCUITest needs, comes from the DDI
  ([ddi_services.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/remote/ddi_services.py) lists
  `com.apple.dt.testmanagerd.remote`).

### 2d. Launching the runner without Xcode

**go-ios** (v1.3.2, 2026-08-11; [repo](https://github.com/danielpaulus/go-ios))
- `ios tunnel start --userspace` skips the root check. Without `--userspace`, the code says "we need sudo, an admin shell on
  Windows, or CAP_NET_ADMIN on Linux" ([cmd_tunnel.go](https://github.com/danielpaulus/go-ios/blob/main/cmd_tunnel.go)).
- The README still tells iOS 17+ users to run `sudo ios tunnel start`, which is outdated for userspace mode.
- The tunnel runs as an agent with an HTTP API on 127.0.0.1:28100. That is a background process, but it can be run in the
  foreground under our launcher.
- `ios runwda` / `ios runtest --bundle-id … --test-runner-bundle-id …` need the runner already installed.
- iOS 18.2+ userspace TLS-PSK support landed in v1.2.0.
- The default pair-record location (`/var/db/lockdown`) is TCC-blocked on macOS 26+, so go-ios needs its own pairing or a
  configured path (details per go-ios release notes).
- The README makes no explicit iOS 26 compatibility statement. **UNCONFIRMED** on 26.

**pymobiledevice3** (v11.78.1, 2026-12-18)
- The default for iOS 17.4+ over USB is an **in-process userspace tunnel (PyTCP), with no root**. It is built per command
  and torn down at exit.
- `--native` on macOS rides Apple's `remoted`, with no root. It is faster but "less stable because it competes with remoted".
- `sudo remote tunneld` (127.0.0.1:49151) and `sudo lockdown start-tunnel` create TUN devices, so they need root.
- Source: [ios17-tunnels guide](https://github.com/doronz88/pymobiledevice3/blob/master/docs/guides/ios17-tunnels.md).
- Runner control: `developer dvt xcuitest` /
  [services/dvt/testmanaged/xcuitest.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/services/dvt/testmanaged/xcuitest.py)
  and `developer wda …`.
- `usbmux forward` binds 127.0.0.1 by default.
- Caveat: the userspace tunnel is in-process. The runner launch and its port forwards have to live in the same long-running
  Python process, or use `--native`.

### 2e. Input without an on-device app

- **CoreDevice HID services (pymobiledevice3)**
  - CLI commands:
    - `developer core-device hid button home|lock|volume-up…`
    - `hid tap X Y` (0..1 normalized), `hid drag … --edge bottom --second …` (pinch)
    - `universal-hid-service tap|drag|multi-tap|multi-drag|swipe|type TEXT|key NAME`
  - Services: `com.apple.coredevice.hid.indigo` and `…hid.universalhidservice`, served by `dtuhidd`
    ([hid_service.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/remote/core_device/hid_service.py),
    [cli/developer/core_device.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/cli/developer/core_device.py)).
  - The group help says "Needs iOS 17+ and the Developer Disk Image mounted". But the services first appear in DDI build
    **27A5194q** (Xcode 27). The Xcode 26 DDIs (17B5045g, 17E5179g) do not declare them
    ([ddi_services.py](https://github.com/doronz88/pymobiledevice3/blob/master/pymobiledevice3/remote/ddi_services.py),
    [#2197](https://github.com/doronz88/pymobiledevice3/issues/2197)).
  - `hid tap/drag/button` uses `hid.indigo`.
    - Coordinates are floats 0..1.
    - Buttons: home, lock, volume-up, volume-down, mute, siri.
    - It "needs no media stream" and has no iOS version gate in the code. It only needs the DDI that ships `dtuhidd`.
  - `universal-hid-service tap/drag/multi-tap/swipe/session/type/key` takes coordinates 0..65535.
    - Its `touch_session()` starts `display.start_video_stream()`.
    - Display streaming is gated to iOS 27+, so this path, keyboard typing included, very likely needs iOS 27+
      (inference from the code).
  - `developer wda` drives WDA on device port 8100.
  - When these commands were added is unknown; the HID service file was first committed 2026-06-11.
  - **Verdict for iOS 26: not available**, unless an Xcode-27 DDI can be mounted on an iOS 26 device and `dtuhidd` runs
    there. That is **UNCONFIRMED and unlikely**: DDIs are personalized and version-matched, and the iOS 26.4+ cryptex DDI
    format is the same family, so it is worth one quick probe.
  - On **iOS 27** this is the cleanest route: no app, no signing, no 7-day cycle, multitouch, keyboard and buttons.
- **AssistiveTouch / Switch Control / Voice Control**: not externally drivable over USB. **Reject.**
- **Bluetooth HID emulation** (the Mac or a dongle acting as a BT keyboard+mouse with AssistiveTouch pointer)
  - Works on iOS for pointer clicks and typing without an app.
  - It needs a BLE peripheral stack: macOS cannot act as a HID peripheral without private APIs, so in practice it means a
    USB dongle such as an ESP32/nRF board.
  - Pointer control is relative, so taps need calibration.
  - Not USB-only, not lean. **Last resort.** (General knowledge; no primary source checked, so **UNCONFIRMED**.)
- **DVT instruments**: no touch-injection service on iOS 26 (pymobiledevice3 exposes none outside the CoreDevice HID
  services above).

---

## 3. Discovery and lifecycle

- **List and info**
  - go-ios: `ios list`, `ios info`.
  - pymobiledevice3: `usbmux list`, `lockdown info`.
  - libimobiledevice: `idevice_id -l`, `ideviceinfo` (Homebrew; pre-iOS-17 era tooling, fine for discovery but not for iOS 17+
    developer services).
  - All of them go through macOS's built-in `usbmuxd`, so there is nothing extra to install
    ([pymobiledevice3 README](https://github.com/doronz88/pymobiledevice3)).
- **Pairing**: the first command triggers "Trust This Computer?" on the phone, plus the passcode. The phone must be unlocked.
  A factory reset clears this, so the user must pair again.
- **Locked phone**
  - Runner (XCUITest) sessions keep running, but input lands on the lock screen. WDA has `/wda/unlock` and pymobiledevice3
    has `developer wda unlock`, but neither can enter a passcode. **UNCONFIRMED** whether `unlock` can on iOS 26.
  - Practical setting: Auto-Lock = Never while it is a controlled device.
- **Reboot**: the DDI is unmounted, so re-run `mounter auto-mount`. The runner and the tunnel must be restarted. If the phone
  has a passcode, it may need one manual unlock after a reboot before developer services work. **UNCONFIRMED.**
- **Replug**
  - The usbmux device ID changes. The tunnel and runner connections drop, so a supervisor should watch `usbmux listen` / go-ios
    `listen` and rebuild them.
  - The DeviceKit README warns that tunnel addresses change on reconnect and that the runner "does not rebind on its own".
- **Multiple iPhones**: every component is UDID-addressed (go-ios `--udid`, pymobiledevice3 `--udid`, separate forwarded
  local ports per device).

---

## 4. Prior art

| Project | Video | Control | Status |
|---|---|---|---|
| **ControlFloor / ios_remote_provider** (nanoscopic) | WDA-derived H.264 / ReplayKit-style "vidstream" app plus QVH-style capture | Customized WDA | Last push 2023-03 ([repo](https://github.com/nanoscopic/controlfloor)); the author confirms QVH is dead on macOS 26 ([QVH #162](https://github.com/danielpaulus/quicktime_video_hack/issues/162)) |
| **DeviceFarmer STF** | Android only ([repo](https://github.com/DeviceFarmer/stf)) | | iOS forks such as [dryark/stf_ios_support](https://github.com/dryark/stf_ios_support/wiki) use WDA plus a video app, and are stale |
| **Sonic (sonic-agent)** | WDA MJPEG or a "sonic-ios-bridge" tunnel | WDA | **Archived** 2025-03 ([repo](https://github.com/SonicCloudOrg/sonic-agent)) |
| **Appium device farms** (e.g. AWS Device Farm, BrowserStack) | WDA MJPEG or vendor ReplayKit | WDA | Track Appium driver versions for each iOS release ([system requirements](https://appium.github.io/appium-xcuitest-driver/11.0/getting-started/system-requirements/)) |
| **mobile-next mobilecli / DeviceKit** (2025–26) | DeviceKit H.264/MJPEG | DeviceKit | Active, last push 2026-12 ([mobilecli](https://github.com/mobile-next/mobilecli), [devicekit-ios](https://github.com/mobile-next/devicekit-ios)) |
| **go-ios REST API + DeviceKit** (2026) | `ios ui stream h264` | `ios ui tap/swipe/type/button` | Active ([go-ios](https://github.com/danielpaulus/go-ios)) |
| **pymobiledevice3 `display serve-web`** (2026) | HEVC RTP → WebCodecs | CoreDevice HID | iOS 27+ only ([guide](https://github.com/doronz88/pymobiledevice3/blob/master/docs/guides/screen-mirroring.md)) |

- MobileFarm: no primary source found.

**What broke across releases**
- iOS 17: the move to RemoteXPC/CoreDevice tunnels and personalized DDIs broke libimobiledevice developer services and
  forced tunnels in go-ios and pymobiledevice3 (root at first, userspace later).
- iOS 17.4: lockdown CoreDeviceProxy enabled no-root userspace tunnels.
- iOS 18.2: TLS-PSK changes went into go-ios v1.2.0.
- macOS 26: killed QVH (Valeria entitlement) and TCC-protected `/var/db/lockdown`.
- iOS 26.2: broke Appium web contexts.
- iOS 26.4: switched to cryptex DDIs and required WDA ≥ 11.1.5 / driver ≥ 10.23.2.
- iOS 27.2.1: a stale Xcode-26 DDI hides the HID and screen-capture services.

Published latency numbers are scarce. A 2021 comparison of WDA MJPEG, ReplayKit and QVH exists but is paywalled
([besthub](https://www.besthub.dev/articles/comparison-of-ios-video-streaming-solutions-for-remote-control-6b0e8b8ae428)).

---

## 5. Ranked architectures (iOS 26, free Apple ID, 127.0.0.1-only, no root)

### A. CMIO/AVFoundation Swift helper for H.264 video + WebDriverAgent (or DeviceKit) for input. Recommended: the video side is verified locally.

**Data path**
- A ~150-line Swift CLI (built with `swiftc` from Command Line Tools) sets `kCMIOHardwarePropertyAllowScreenCaptureDevices`,
  captures the `.muxed` iPhone device, encodes H.264 with VideoToolbox, and serves Annex-B on 127.0.0.1 to our player.
- WDA (prebuilt from Appium or built with Xcode, signed with the Personal Team) runs via `ios runwda` /
  pymobiledevice3 `developer wda`.
- WDA port 8100 is forwarded to 127.0.0.1 for coordinate taps, W3C swipes, `/wda/keys`, and `/wda/pressButton`.

**One-time user actions**
- Install Xcode and add the Apple ID (Personal Team). On the phone: Trust This Computer, Developer Mode (then reboot),
  Settings → Developer → Enable UI Automation, trust the developer certificate, Auto-Lock = Never.
- Plus a **Camera** permission prompt for the Swift helper. The helper must be a stable signed binary (ad-hoc signed is fine),
  or the TCC grant resets on every rebuild.

**Recurring actions**
- Every 7 days:
  `xcodebuild -project WebDriverAgent.xcodeproj -scheme WebDriverAgentRunner -destination id=<UDID> -allowProvisioningUpdates build-for-testing`
  (or `ios ui install wda --p12file … --profile …`).
- After reboot: DDI mount, then restart WDA.

**Root**: none.

**Expected performance**: video measured at 1170x2532, ~56 fps, ~13% of one core (VERIFIED locally on iOS 26.3.1 / macOS 27.2.1); glass-to-glass latency not yet measured; WDA input roughly 50–150 ms per coordinate action (**UNCONFIRMED**).

**Risks**
- The CMIO opt-in is undocumented, so a future macOS could close it. It works today on macOS 27.2.1.
- Two moving parts. The input runner can be WDA, or DeviceKit used only for input via JSON-RPC.
- WDA is the most battle-tested runner (Appium tracks every iOS release), so the input side is the lowest-risk part.

### B. DeviceKit runner for both H.264 and input, launched by go-ios or the pymobiledevice3 userspace tunnel. Single component, but lower fps than A.

**Data path**
1. go-ios `ios tunnel start --userspace` (or pymobiledevice3 in-process) → `ios runtest` launches DeviceKit.
2. Ports 12004 (RPC) and 12004/h264 are forwarded to 127.0.0.1. Use pymobiledevice3 `usbmux forward`, not `ios forward`,
   which binds 0.0.0.0.
3. A small bridge in our server proxies the `/h264` Annex-B stream into the existing WebCodecs player, and maps browser
   pointer and key events to JSON-RPC `tap` / `swipe` / `type` / `button`.
4. Everything sits behind the 127.0.0.1:8080 auth proxy.

**One-time user actions**
1. Install Xcode (about 10 GB) and sign in with the Apple ID (Settings → Accounts → Personal Team).
2. Build DeviceKit (`make ipa-unsigned`, or an Xcode run with team = Personal Team and a unique bundle ID). Alternatively,
   create a dummy project to obtain a cert and profile, and re-sign the official release IPA with
   `ios ui install devicekit --path … --p12file … --profile …`.
3. On the phone: Trust This Computer, enable Developer Mode (and reboot), Settings → Developer → Enable UI Automation, trust
   the developer certificate under VPN & Device Management, and set Auto-Lock = Never.
4. Install go-ios (single binary) and/or pymobiledevice3 (`uv tool install`).

**Recurring actions**
- **Every 7 days**: re-provision and reinstall. The command is
  `xcodebuild -project devicekit-ios.xcodeproj -scheme devicekit-ios -destination id=<UDID> -allowProvisioningUpdates build-for-testing`,
  then `ios install --path …`. Or refresh the profile in Xcode and run
  `ios ui install devicekit --path <ipa> --p12file … --profile <new>.mobileprovision`.
- **After each phone reboot**: `pymobiledevice3 mounter auto-mount` (or `ios image auto`), then restart the tunnel and runner.

**Root**: none.

**Expected performance**: H.264 at 15–30 fps at 50% scale, with roughly 100–250 ms glass-to-glass. Input actions are
roughly 50–150 ms each. All figures **UNCONFIRMED**.

**Risks**
- New runner project, with a small community and an unclear license.
- XCUITest private APIs can break on major iOS releases.
- The 7-day expiry stops the runner from launching.
- If the broadcast extension is used, it adds an app and needs a manual start.

### C. Runner-free CoreDevice route (pymobiledevice3). Only after an iOS 27 update. The best option long-term.

**Data path**
- `pymobiledevice3 developer core-device display serve-web` (127.0.0.1, `--password`) or our own wrapper around
  `DisplayService`, `IndigoHIDService` and `UniversalHIDServiceService`.
- HEVC RTP → WebCodecs. Our player needs HEVC support or a transcode.
- `hid tap/drag/button` and `universal-hid-service type/key` for input.

**One-time user actions**
- Update the iPhone to iOS 27, Trust, and enable Developer Mode.
- **No Xcode, no Apple ID, no certificate trust.**

**Recurring actions**: `pymobiledevice3 mounter auto-mount` after each reboot (it must fetch an Xcode-27-era DDI). There is
no 7-day cycle.

**Root**: none (in-process userspace tunnel).

**Expected performance**: native resolution at up to 60 fps, low latency (it is Xcode's own device-mirroring stream).

**Risks**
- Reverse-engineered private services that change between point releases. The pymobiledevice3 issue tracker shows stalls,
  touch-drop and DDI-mismatch bugs (#1759, #2036, #2197).
- The project is GPL-3.0, which matters if we vendor it rather than call its CLI.
- **On iOS 26 this does not work**, because the Xcode 26 DDI has no `dtuhidd` / `dtscreencaptured` and streaming is gated
  to 27+. A one-off probe can confirm this: mount the latest DDI on the factory-reset iOS 26 phone, then check whether
  `com.apple.coredevice.hid.indigo` appears in the RSD service list.

### Rejected

- QVH and other USB QuickTime reimplementations: blocked on macOS 26+.
- UxPlay and other AirPlay receivers: they need the network and Bonjour, and give no input.
- Scraping macOS iPhone Mirroring: excluded by the constraints.
- Bluetooth HID dongle: hardware, relative pointer, not lean.
- go-ios `screenshot --stream` and `ios forward` as shipped: they bind 0.0.0.0.
