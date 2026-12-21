# remote-control

See and control the Android phones (and iPhones) plugged into your computer from a browser: on the same computer, or from your own phone anywhere in the world, privately over [Tailscale](https://tailscale.com). Useful for testing your own apps on a shelf of real devices without swapping phones around.

It is a thin, security-focused layer on top of [ws-scrcpy-web](https://github.com/bilbospocketses/ws-scrcpy-web) (which in turn uses [scrcpy](https://github.com/Genymobile/scrcpy)):

- **A new panel UI**: device list, several live phones side by side on desktop, one full-screen phone at a time on mobile, a settings page, an access log, quality presets and a demo mode.
- **Locked down by default**: the app only listens on `127.0.0.1`. Remote access goes only through `tailscale serve` (HTTPS, inside your tailnet), never the public internet. Remote access requires login, and an access-log proxy records who connected and alerts on anyone unexpected.
- **No background services**: nothing autostarts. One command starts everything, one stops it, and one removes all of it.

| Desktop: several phones side by side | Mobile: one phone at a time |
|---|---|
| ![Desktop panel with three demo phones open](docs/screenshots/desktop.png) | <img src="docs/screenshots/mobile-device.png" alt="One demo phone full screen on mobile" width="260"> |
| ![Settings page](docs/screenshots/settings.png) | <img src="docs/screenshots/mobile-list.png" alt="Device list on mobile" width="260"> |

*Screenshots are from the built-in demo mode (`/panel/?demo`), not real devices.*

```
Your phone/laptop (Tailscale) ──WireGuard──> this computer: tailscaled (userspace, no root)
   https://<name>.<tailnet>.ts.net               │ tailscale serve (HTTPS, tailnet only)
                                                 ▼
                              127.0.0.1:8080  access-log proxy + panel
                                                 ▼
                              127.0.0.1:8000  ws-scrcpy-web (patched: loopback only)
                                                 ▼ USB / adb
                              Android phones (unchanged, no Tailscale on them)
```

> **Status:** works on macOS (Apple silicon tested). Windows support is new and not yet tested on real Windows hardware, see [Windows](#windows). Linux is not supported yet. The panel text and script output are currently in Norwegian. English translations are welcome.

## Requirements

On the computer the phones are plugged into:

| What | Why | How to get it |
|---|---|---|
| macOS | only platform supported so far (tested on Apple silicon; Intel should work but is untested) | |
| [Homebrew](https://brew.sh) | installs Tailscale and adb | `/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"` |
| git | fetches ws-scrcpy-web | `xcode-select --install` |
| [nvm](https://github.com/nvm-sh/nvm#installing-and-updating) | installs the Node version the app needs (your default Node is untouched) | see link |
| adb (Android platform-tools) | talks to the phones | installed by `./setup.sh` (`brew install --cask android-platform-tools`) |
| Tailscale CLI | private remote access | installed by `./setup.sh` (`brew install tailscale`, CLI only; **not** the Tailscale app) |
| Node 24 | runs the app | installed by `./setup.sh` via nvm |
| ~1 GB free disk | app + build | |

On each Android phone you want to control (Android 5.0 or newer):

1. Settings → About phone → tap **Build number** 7 times to unlock Developer options.
2. Developer options → turn on **USB debugging**.
3. Plug it in, unlock it and accept **"Allow USB debugging?"** (tick "Always allow from this computer").

Some brands need an extra switch:
- **Honor/Huawei:** "Allow ADB debugging in charge only mode".
- **Xiaomi:** "USB debugging (Security settings)". Without it, touch input does not work.

For remote access you also need a free Tailscale account and the Tailscale app on the phone or laptop you will control from. See [Tailscale step by step](#tailscale-step-by-step).

## Quick start (local only)

```bash
git clone https://github.com/Reinsdyret/remote-control.git && cd remote-control
./setup.sh             # one-time install and build (can be re-run safely)
./start.sh --local     # start without Tailscale
```

Open **http://127.0.0.1:8080** on the same computer.

The first time, set up a login. Remote mode refuses to start without one.
1. Open **http://127.0.0.1:8080/?classic=1** (the original ws-scrcpy-web page) → **Settings → Users**.
2. Click **manage users** and add an admin user with a strong password, for example from a password manager.
3. Click **enable login**.
4. Click **"← Tilbake til panelet"** (back to panel) in the bottom-left corner. Sign in, then give each phone a name under ⋯ → rename or in Settings.

`./stop.sh` stops everything.

## Commands

| Command | What it does |
|---|---|
| `./setup.sh` | Installs and builds. Safe to re-run. To update ws-scrcpy-web, read its changelog, change `WSW_VERSION` in `config.env` and the pinned tag and commit (`WSW_PINNED_VERSION`/`WSW_PINNED_COMMIT` in `scripts/common.sh` and `scripts/common.ps1`), then re-run. Setup refuses a clone whose commit differs from the pin |
| `./start.sh` | Starts the app, proxy and Tailscale, then prints the URL to open |
| `./start.sh --local` | Starts without Tailscale (local use and first-time setup) |
| `./stop.sh` | Stops everything and verifies nothing is left running or listening |
| `./status.sh` | Processes, ports, Tailscale, connected phones, recent visitors and alerts |
| `./uninstall.sh` | Removes everything (asks first) and lists the manual steps left |
| `scripts/test-instance.sh start\|stop` | Throw-away dev instance on http://127.0.0.1:8180/panel/ (own database, no login, no Tailscale) |

Settings live in `config.env`. It is created from `config.example.env` the first time any script runs.

## Tailscale step by step

Tailscale makes this computer reachable from *your* devices only, over an encrypted connection, without opening any ports on your router.

1. **Create an account.** Sign up at [tailscale.com](https://tailscale.com) (the free Personal plan is enough). Sign in with an identity provider (Google, GitHub, Apple, Microsoft) that has **two-factor authentication** with an authenticator app or passkey, not SMS. Whoever controls that login controls your phones.
2. **Enable DNS names and HTTPS.** In the [admin console](https://login.tailscale.com/admin/dns) under **DNS**, turn on **MagicDNS**, then **HTTPS Certificates**.
3. **Pick a neutral machine name.** Set `TS_HOSTNAME` in `config.env`, e.g. `phone-host`. The name ends up in a public certificate log, so don't use your own name.
4. **Connect this computer.** Run `./start.sh`.
   - The first time, it prints a login link. Open it and approve the machine.
   - `start.sh` checks that login is required in the app, that the ports are loopback-only and that Funnel is off. Only then does it turn on `tailscale serve`.
   - At the end it prints your URL, e.g. `https://phone-host.tailXXXX.ts.net/`.
5. **Connect your phone.** Install the Tailscale app ([iOS](https://apps.apple.com/app/tailscale/id1470499037) / [Android](https://play.google.com/store/apps/details?id=com.tailscale.ipn)), sign in with the **same account** and switch it on.
6. **Test it.** Turn off Wi-Fi on your phone (mobile data only) and open the URL. You should see the panel's login page with a valid certificate.
7. **Note the two addresses.** Under [Machines](https://login.tailscale.com/admin/machines) every device has a `100.x.y.z` address. `./status.sh` also shows this computer's.
8. **Turn on alerts.** In `config.env`, set:
   - `EXPECTED_LOGIN` to your Tailscale login (e.g. `you@github`; `logs/access.log` shows the exact value after your first visit)
   - `EXPECTED_PHONE_IP` to your phone's `100.x` address

   Anyone else who connects triggers a desktop notification and a line in `logs/alerts.log`.
9. **Lock down the tailnet.** By default every device in your tailnet can reach every other.
   1. Put the two addresses into `policy/tailscale-policy.hujson`.
   2. Paste the whole file into [Access controls](https://login.tailscale.com/admin/acls/file), replacing the default policy.
   3. Save. The console refuses to save if the built-in tests fail.

   Now only your phone can reach this computer, and only on port 443.
10. **Restart.** Run `./stop.sh && ./start.sh`.

Recommended extras in the admin console:
- **Device approval**, so new devices must be approved.
- Keep **key expiry** on for all devices.
- Bookmark the Machines page for when you lose your phone.

Troubleshooting:
- **"Site can't be reached" or "domain not found" on the phone:** check that the Tailscale app is switched on and that MagicDNS and HTTPS are enabled.
- **The `.ts.net` URL doesn't open on the host computer itself:** that is expected. Tailscale runs in userspace mode (no root, no system network changes). Use http://127.0.0.1:8080 locally.
- **A phone is plugged in but not listed:** run `./status.sh`.
  - Phone not shown by adb at all: try another cable or port. Some ports and cables are charge-only, and many USB-C dongles can't power several phones. Also look for a macOS "Allow accessory to connect?" prompt.
  - Phone shown as `unauthorized`: unlock it and accept the debugging prompt.

## Using the panel

- **Desktop:** click a phone in the list to open it as a tile. You can open several side by side, and S/M/L changes the size. Your keyboard goes to the active tile only: the one with the blue border and the "tastatur" badge.
- **Mouse:** click to tap, drag to swipe. The scroll wheel or trackpad scrolls, at a speed that follows yours. Right-click is Back and middle-click is Home.
- **Mobile:** pick a phone and it opens full screen, with Back/Home/Recents at the bottom. The keyboard button in the top bar opens your phone's on-screen keyboard and types into the controlled phone (also on touch-screen tiles). On Android, letters, digits and US punctuation are sent as keys. Other characters (æøå, emoji) go through the clipboard, and the browser may ask for clipboard access the first time. Text from swipe or predictive keyboards arrives a word at a time.
- **⋯ on a phone:** volume, power, screen off/on, screenshot, reconnect, all controls, rename.
- **Settings (gear):** image quality presets (data saver up to the phone's native resolution), scroll speed, device names, password change, access log, and the original ws-scrcpy-web page.
- **Recording a demo?** Settings → "Skjul sensitiv info" hides serial numbers, your username, IP addresses and Tailscale logins in the panel. The phone screens themselves are shown as they are, and the classic page is not covered. Record from http://127.0.0.1:8080 so your tailnet name isn't visible in the address bar.
- **Demo mode** with fake devices and no phones needed: `/panel/?demo` gives 5 Android devices plus three iPhones (one ready, two waiting for something on the phone), `/panel/?demo=20` up to 60 Android devices.
- **iPhones** work the same way. See [iPhones](#iphones).

## iPhones

iPhones plugged in with USB show up in the same list as the Android phones and work the same way: same tiles, sizes, zoom, ⋯ menu, rename, keyboard routing and the full-screen mobile view. Where Android has a button, the iPhone gets the closest equivalent:

| Android | iPhone |
|---|---|
| Back | swipe in from the left edge |
| Home | home gesture (swipe up from the bottom) |
| Recent apps | app switcher |
| Volume up/down | volume up/down |
| Power button | side button (lock) |
| Screen off/on | lock / wake |
| Screenshot | the current frame, saved as a PNG by the browser |

The only thing missing is "show all controls", which is the Android app's own toolbar and has no iPhone counterpart.

**What you need** (one time):
- A USB cable to the Mac. Unlock the iPhone and tap **Trust** when it asks about this computer.
- **Developer Mode** on the iPhone: Settings → Privacy & Security → Developer Mode, then restart the iPhone and confirm. The option only appears after the iPhone has been connected to the Mac once.
- **Camera access** in macOS for the terminal you run `./start.sh` from (macOS asks the first time). This is how the iPhone's screen becomes visible to the Mac.
- No Xcode, no Apple ID, no re-signing and nothing installed on the iPhone. `./setup.sh` installs what the Mac needs (to be verified: exact packages).

**Typing æøå:** set the iPhone's hardware keyboard layout to Norwegian: Settings → General → Keyboard → Hardware Keyboard → Norwegian. Your key presses are sent as physical keys, so the iPhone's layout decides which character you get. Pasted or longer text goes through the iPhone's clipboard.

**Recurring chores:** none. After an iPhone restart, the developer disk image is mounted again automatically (to be verified: by the bridge or by `start.sh`).

**Known limits:**
- While the screen is captured, iOS shows a clean status bar with the time 09:41. That is cosmetic.
- The picture comes first. Touch and keys are ready about 15 seconds later (to be verified), because the iPhone resets its USB connection when capture starts. The status dot in the tile is yellow until then.
- It uses private Apple interfaces (the same ones Xcode uses), reverse-engineered by pymobiledevice3. An iOS or macOS update can break it until those tools catch up.
- Several iPhones at once, landscape apps and unplugging/replugging are not fully tested yet (to be verified).

**Removing it:** `./uninstall.sh` removes the iPhone parts together with everything else (to be verified). On the iPhone, turn off Developer Mode (Settings → Privacy & Security → Developer Mode) and, if you want, reset trust with Settings → General → Transfer or Reset iPhone → Reset → Reset Location & Privacy.

## Windows

Windows has its own scripts that do the same as the `.sh` ones: `setup.ps1`, `start.ps1`, `stop.ps1`, `status.ps1` and `uninstall.ps1`, plus `scripts\common.ps1`. They work in Windows PowerShell 5.1 (built into Windows 10/11) and PowerShell 7. Each one has a `.cmd` launcher you can double-click: `setup.cmd`, `start.cmd`, `stop.cmd`, `status.cmd`, `uninstall.cmd`. The launchers run `powershell -NoProfile -ExecutionPolicy Bypass -File <script>.ps1`. That bypass applies only to that one PowerShell process, so your machine's execution policy is not changed.

**Install and first run** (as your normal user, not as administrator):

0. **Use a single-user PC.** See [Windows: security](#windows-security) below. Other accounts on the same PC can reach things this setup cannot lock down.
1. Download or clone the repository to a folder without `"` or `%` in its path, e.g. `C:\Users\<you>\remote-control`.
2. Double-click `setup.cmd`. Your user folder is the right place because only you, SYSTEM and Administrators have access there by default. If anyone else can write to the folder or anything directly in it, both `setup.cmd` and `start.cmd` refuse to run. Setup does not try to lock such a folder afterwards, because its files may already have been changed: delete it and clone again under your user folder. Then setup installs everything **for your user only**, into the repository's `tools\` folder:
   - Node `NODE_VERSION`, from nodejs.org, checked against a SHA-256 pinned in `scripts\common.ps1` (not fetched at setup time)
   - Android platform-tools (adb), pinned version from dl.google.com, checked by SHA-256 and SHA-1 plus Google's Authenticode signature
   - uv, pinned version from GitHub, checked by SHA-256
   - Python 3.12, installed by uv with no PATH or registry changes

   Only git is installed outside the folder, with `winget --scope user`, and only if it is missing. Everything setup installs is recorded in `state\installed.json`. Then setup builds ws-scrcpy-web, the same way `setup.sh` does, from the pinned commit (it refuses a clone whose commit differs).
3. Run `start.cmd --local` and open http://127.0.0.1:8080. Set up a login as described in [Quick start](#quick-start-local-only).
4. For remote access, see the Tailscale steps below, then run `start.cmd`.

**iPhones on Windows** need Apple's USB driver ("Apple Mobile Device Support"). Install the free **Apple Devices** app from the Microsoft Store. iTunes from the Store also works. `setup.cmd` and `start.cmd` check for it and tell you if it is missing, but they never install it for you. Developer Mode and "Trust" on the iPhone are needed as on Mac. The Swift capture helper is Mac-only, so Windows gets the iPhone screen another way. See `ios/PROTOCOL.md`.

**Tailscale on Windows works differently from Mac.** On Mac, `start.sh` runs its own `tailscaled` in userspace mode, as your user, with its state inside the repository. Tailscale for Windows ships only as an installer that sets up a system service. Its `tailscaled` is not designed to run as a normal user, and no standalone build exists. So on Windows:
- You install **Tailscale for Windows** yourself (https://tailscale.com/download/windows) and log in from its tray icon. `setup.cmd` does not install it, because that would add a system service that autostarts.
- `start.cmd` only checks that Tailscale is connected, then runs `tailscale serve --bg --https=443 http://127.0.0.1:8080`. That is HTTPS inside your tailnet only.
  - It refuses to start if Funnel is on, or if HTTPS port 443 is already served by something else.
  - It refuses to start if the machine's tailnet name differs from `TS_HOSTNAME` in `config.env`. The name goes into a public certificate log, so the Windows computer name (often your own name) must not end up there by accident. Rename the machine in the admin console, or run `tailscale set --hostname=phone-host`.
- `stop.cmd` removes only that one serve handler (`tailscale serve --https=443 off`). It does not log out of Tailscale or touch the rest of your Tailscale setup.
- **`tailscale serve --bg` is stored by the Tailscale system service and survives reboots and closing the window.** It stays on until `stop.cmd` turns it off. Always run `stop.cmd` when you are done. If the PC restarts while it is on, the handler still points at `127.0.0.1:8080` with nothing of ours listening; `status.cmd` warns about this (`!!! tailscale serve ... er fortsatt på`).
- `start.cmd` warns (but continues) if your tailnet has machines owned by other users (a shared or work tailnet), and if `tailscale serve` already has configuration it did not create.
- Unlike on Mac, the `.ts.net` URL also opens on the host itself, because Tailscale for Windows is not in userspace mode.

**What runs, and how it stops:**
- `start.cmd` starts each process hidden, tracks it with a PID file in `run\` and writes logs to `logs\`. All listeners are on `127.0.0.1`. It aborts if any of the ports listens on anything else.
- Before starting anything, `start.cmd` refuses to continue if anything at all already listens on `APP_PORT`, `LOG_PORT` or `IOS_PORT`. After starting each service it checks that the listener on its port is the process it started (or a child of it), before it sends anything there or turns on `tailscale serve`. If not, it stops everything and deletes the token.
- The iOS bridge listens on `127.0.0.1:IOS_PORT`. Each request must carry a single-use signature made with a random token from `run\ios\bridge.token` (HMAC over time, nonce, method and path; see `ios/PROTOCOL.md`). The token itself is never sent. The file is created new at each start with an access list for your user only, checked by both `start.cmd` and the bridge, and deleted by `stop.cmd`.
- The computer is kept awake while the app runs. A small PowerShell process calls `SetThreadExecutionState` for this; power settings are not changed. The process is stopped with the app.
- `stop.cmd` stops the tracked processes and their child processes (`taskkill /T /F`), plus leftovers it recognises exactly: `node.exe` running this repository's `app\ws-scrcpy-web\dist\index.js` or `proxy\access-log-proxy.mjs`, and `python.exe` running its `ios\bridge.py`, `ios\hidworker.py` or `ios\shotcap.py` (full paths). Nothing else, so an editor with a project file open is never touched.
- No services, scheduled tasks, Run keys or startup items are created. Nothing autostarts.

<a id="windows-security"></a>**Windows: security. The PC must be single-user.** On Windows, the app, the proxy and the iOS bridge listen on TCP ports on `127.0.0.1`, which every account on the PC can reach (macOS uses a private Unix socket for the bridge instead). The bridge is protected by its signed requests, and the app by its login, but some things cannot be protected:
- **adb** listens on `127.0.0.1:5037` with no authentication. Any local account can use it to control the Android phones.
- **Apple Mobile Device Service** serves every local account. Another user can talk to a trusted iPhone through it.
- The iPhone tunnel's internal UDP sockets are on loopback (see `docs/windows-ios-video.md`).
- The access log and alerts trust the `Tailscale-User-Login` and `X-Forwarded-For` headers. Only `tailscale serve` should set them. That holds only because the proxy (`LOG_PORT`) listens on loopback **and** no other local user can connect to it and send made-up headers.

So use a PC that only you log in to. `start.cmd` warns if it finds other user profiles or other signed-in users.

**Uninstall:** `uninstall.cmd` asks before each step. It removes only what `setup.cmd` added: git (if setup installed it with winget), `tools\`, `ios\.venv`, `%USERPROFILE%\.pymobiledevice3`, and `app\ data\ state\ logs\ run\`. It then checks for leftover services, scheduled tasks and Run keys, and lists the manual steps. Tailscale and Apple Devices are yours, so it leaves them installed.

**What is verified and what is not** (as of this version):
- Verified on a Mac with PowerShell 7.7:
  - Every `.ps1` parses with the PowerShell parser.
  - PSScriptAnalyzer reports no errors.
  - The pure-logic parts pass tests: config parsing, token creation, cmd quoting, netstat parsing, serve-ownership checks, `installed.json`, PID-file checks, and the download hash check against the real platform-tools zip.
  - The bridge signature (`X-Bridge-Auth`) made by `New-BridgeAuth` is accepted by the bridge's formula, and the process-tree check (`Test-DescendantOf`) rejects reused PIDs (synthetic table).
- **Not yet verified on real Windows:**
  - setup, start, stop, status and uninstall end to end
  - Windows PowerShell 5.1 behaviour
  - the token file's access list (`CreateNew` with a `FileSecurity`; a fresh protected DACL via `SetAccessControl`) and the bridge's pywin32 check
  - `icacls` locking of the repository folder, and the `Get-NetTCPConnection` / `Win32_Process` listener-ownership check
  - `taskkill` trees and the hidden `cmd.exe` launch
  - `SetThreadExecutionState`
  - `winget --scope user` for Git
  - the Apple Devices detection
  - `tailscale serve` against Tailscale for Windows
  - Android and iPhone devices on Windows

  Please report what you find.

### Testing on Windows (for testers)

The Windows version has never run on a real Windows PC. Thank you for trying it.

1. Use 64-bit Windows 10 or 11 with only one user account.
2. In PowerShell, from your user folder:
   `cd $env:USERPROFILE; git clone -b feat/windows https://github.com/Reinsdyret/remote-control.git`
3. For iPhone: install **Apple Devices** from the Microsoft Store. The iPhone needs iOS 17.4 or newer.
4. Double-click `setup.cmd`, then `start.cmd --local` (from a terminal: `.\start.cmd --local`). Open `http://127.0.0.1:8080/panel/` and log in.
5. Optional: with Tailscale installed and logged in, set `EXPECTED_LOGIN` in `config.env` to your own Tailscale login and run `start.cmd`.
6. Work through [docs/windows-test-checklist.md](docs/windows-test-checklist.md). Finish with `stop.cmd`.

To report a problem, open an issue with the console output and the error lines from `logs\`. Don't attach whole log files: they contain your Tailscale login and IP addresses.

Expect iPhone video at about 5 frames a second on Windows. That is a known limit, not a bug.

## Security notes

- The app is patched to listen on `127.0.0.1` only (`scripts/patch-bind.mjs`). `./setup.sh` aborts if an upstream update changes the code so the patch no longer applies.
- **Behind any local proxy, every request looks like it comes from the machine itself.** ws-scrcpy-web treats such requests as trusted local admin. That is why this project:
  - refuses to start remote mode unless login is required
  - blocks the app's local-only admin endpoints (shutdown, service install, self-update, dependency download, local TLS, embed) in the proxy

  Keep both of these if you change the setup.
- Use `tailscale serve`, **never** `tailscale funnel`. The policy has no funnel attribute and `start.sh` stops if Funnel is on.
- The browser terminal (adb shell) is deliberately not built. The app's file browser cannot be disabled; it is protected by login and the access rules.
- `logs/access.log` records every request and stream with Tailscale login and IP. From the query string, only the connection type and device ID are logged, never the rest (it can contain tokens).
- While the app runs, the computer is kept awake (`caffeinate`, stopped together with the app). Closing a laptop lid still puts it to sleep.
- Never commit `state/` (Tailscale keys), `data/` (password hash), `logs/` or `config.env`. They are in `.gitignore`.

**If you lose the phone you control from:**
1. In [admin → Machines](https://login.tailscale.com/admin/machines), click **Remove** on that phone.
2. Change the panel password and the password of your Tailscale login.
3. Run `./stop.sh`.
4. A new phone gets a new `100.x` address, so update `policy/` and `config.env`.

## Uninstall

`./uninstall.sh` stops everything, logs this machine out of Tailscale, removes the Tailscale CLI and the Node version it installed, and deletes `app/ data/ state/ logs/ run/`. It then prints the manual steps that remain:
- remove the machine in the Tailscale admin console
- reset the access policy

For iPhones, see [Removing it](#iphones) under iPhones.

adb (`android-platform-tools`) is left installed. Remove it with `brew uninstall --cask android-platform-tools` if you don't need it.

## Project layout

| Path | Contents |
|---|---|
| `setup.sh`, `start.sh`, `stop.sh`, `status.sh`, `uninstall.sh` | the commands above |
| `setup.ps1` … `uninstall.ps1`, `*.cmd`, `scripts/common.ps1`, `scripts/keep-awake.ps1`, `scripts/app-config.mjs` | the Windows versions (see [Windows](#windows)) |
| `scripts/common.sh` | shared paths and helpers for the scripts |
| `config.example.env` | settings template |
| `panel/` | the panel UI (plain HTML/CSS/JS, no build step) |
| `ios/` | the iPhone bridge (video and control over USB, 127.0.0.1 only). `ios/PROTOCOL.md` describes it |
| `proxy/access-log-proxy.mjs` | loopback proxy: access log, alerts, endpoint blocklist, serves the panel and its device list |
| `scripts/patch-bind.mjs`, `scripts/patch-scroll.mjs`, `scripts/patch-latency.mjs` | patches applied to ws-scrcpy-web at build time (loopback bind; speed-proportional scrolling; draw newest frame + no Nagle toward scrcpy) |
| `scripts/test-instance.sh` | disposable local dev instance |
| `tests/` | transport tests without hardware: `node --test tests/` (proxy ↔ bridge signed auth; with `BRIDGE_PYTHON=ios/.venv/bin/python` also against the real bridge) and `ios/.venv/bin/python -m unittest discover -s tests` (bridge signed-auth mode: replay, stale and wrong-path refused; HID worker; capture arguments) |
| `policy/tailscale-policy.hujson` | Tailscale access rules template |
| `docs/screenshots/` | README screenshots (demo mode) |
| `README.no.md` | Norwegian documentation |

## Support the project

If this saves you time and you want to give something back, donations are very welcome. The panel has the same list behind the ♥ button in the top bar.

| Network | You can send | Address |
|---|---|---|
| Bitcoin | BTC | `bc1qvnxlsfrj5cqdw65etuvs3sd6aqv4hx7zzkcl9c` |
| Ethereum mainnet | ETH, USDC (ERC-20) | `0x8F30264daE0528Fb589ccb34407f9a2808A68968` |
| Polygon PoS | POL, USDC, USDC.e | `0x8F30264daE0528Fb589ccb34407f9a2808A68968` |
| Monero | XMR | `88yKbu4xY33FJw6zjg3sfUBwHrwHotwKXiXJs4BiDf4JiXrkYtCkZoQPy4ZpLzmNhEi7VQbSfsjaELKCZF9NAyw653p73Qr` |

Ethereum and Polygon share an address but are separate networks. Pick the right network in your wallet, because coins sent on a network not listed here may be lost.

## Credits and license

- [ws-scrcpy-web](https://github.com/bilbospocketses/ws-scrcpy-web) by bilbospocketses (GPL-3.0): the server, streaming and the original UI. It is fetched and built by `setup.sh`, not vendored.
- [scrcpy](https://github.com/Genymobile/scrcpy) by Genymobile (Apache-2.0): the on-device server.
- [Tailscale](https://tailscale.com): remote access.

This project is licensed under the **GNU General Public License v3.0**. See [LICENSE](LICENSE).

Only control devices you own or are allowed to control.
