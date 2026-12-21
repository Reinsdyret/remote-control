# Windows: test checklist

Everything on `feat/windows` was built and checked on a Mac only: unit tests, PowerShell parsing and PSScriptAnalyzer. None of it has run on Windows. Run through this list on a real PC before relying on it.

Use a single-user Windows 10/11 PC with the repo cloned under your own user folder. Some security items need a second, standard local account for a while; delete it afterwards.

## Install and lifecycle
- [ ] `setup.cmd` runs without admin. Node, platform-tools, uv and Python land in `tools\` and are listed in `state\installed.json`. The app builds with the patches.
- [ ] `setup.cmd` refuses a clone in a folder others can write to (e.g. `C:\rc`), and works from a clone under `C:\Users\<you>\`.
- [ ] Windows PowerShell 5.1: æøå show correctly, and `start.cmd --local` passes `--local` through.
- [ ] `start.cmd --local`: the panel works at `http://127.0.0.1:8080/panel/` after login.
- [ ] `start.cmd` with Tailscale installed and logged in: `tailscale serve` is added, and the panel works from your phone.
- [ ] `stop.cmd`: no processes from `app\`, `proxy\` or `ios\` are left, nothing listens on 8000/8080/8010, `run\ios\bridge.token` is gone, and our `tailscale serve` handler is off.
- [ ] `status.cmd` shows Android, iPhone, serve and the access log, and warns if serve is on while the proxy is stopped.
- [ ] `uninstall.cmd` removes only what setup added, and no services, scheduled tasks or Run keys are left.
- [ ] Nothing autostarts after a reboot. Check whether `tailscale serve --bg` survives a reboot without `stop.cmd`.
- [ ] Keep-awake: the PC doesn't sleep while the app runs, and power settings are unchanged.

## Android
- [ ] adb from `tools\` lists the phone, and video plus control work as on the Mac.
- [ ] A desktop notification (toast) appears for an unexpected login, with no window flashing.

## iPhone (needs "Apple Devices" from the Microsoft Store)
- [ ] Without Apple Devices, the panel shows the Norwegian message about installing it.
- [ ] Trust prompt, Developer Mode and the developer disk image mount work without admin.
- [ ] Control works: taps, swipes, keyboard, buttons, Norwegian text.
- [ ] Video from the screenshot fallback: about 5 fps; check the PC's CPU use. PyAV/libx264 loads from `requirements-windows.txt`.
- [ ] Locked phone, unplug/replug and landscape all recover.

## Security (needs a temporary second local account)
- [ ] As user B, bind `127.0.0.1:8010` before starting: `start.cmd` refuses to start.
- [ ] As user B, start a listener on a port after start has begun: start notices a foreign listener and stops everything (`Get-NetTCPConnection` and `Win32_Process` must show user B's PID and parent to a non-admin).
- [ ] `icacls run\ios\bridge.token` lists only you. The bridge refuses a token file that other users can read.
- [ ] User B cannot read `run\`, `state\` or `data\`.
- [ ] Check whether user B can use `127.0.0.1:27015` (Apple Mobile Device Service) or read `%ProgramData%\Apple\Lockdown`. That is why the PC must be single-user.
- [ ] `quser` parsing on a non-English Windows (the warning about other signed-in users).
- [ ] Node finds `powershell.exe` and adb by full path, never from the repo folder.
