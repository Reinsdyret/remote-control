# Felles oppsett for skriptene. Brukes med: source scripts/common.sh (DIR må være satt).
if [ ! -f "$DIR/config.env" ]; then
  cp "$DIR/config.example.env" "$DIR/config.env"
  echo "Laget config.env fra config.example.env (rediger den ved behov)." >&2
fi
set -a
source "$DIR/config.env"
# Standardverdier for config.env laget før iPhone-støtten kom
IOS_PORT="${IOS_PORT:-8010}"
IOS_ENABLED="${IOS_ENABLED:-1}"
set +a

APP_DIR="$DIR/app/ws-scrcpy-web"
# Festet ws-scrcpy-web: taggen i config.env må være denne, og klonen må stå på akkurat denne commiten
# (en tag kan flyttes oppstrøms; commit-hashen kan ikke). Oppdater begge bevisst, også i scripts/common.ps1.
WSW_PINNED_VERSION="v0.5.13"
WSW_PINNED_COMMIT="e5eb76e10194aa6396a6b250169e3bad283a9abc"
export DATA_ROOT="$DIR/data"
export DEPS_PATH="$DIR/data/dependencies"
TS_STATE="$DIR/state/tailscale"
TS_SOCK="$DIR/state/tailscaled.sock"
RUN="$DIR/run"
# iOS-broen lytter på en Unix-socket i en privat mappe (0700), ikke på en TCP-port:
# da kan verken nettsider i nettleseren (DNS-rebinding) eller andre brukere på Mac-en nå den.
IOS_SOCK_DIR="$RUN/ios"
IOS_SOCK="$IOS_SOCK_DIR/bridge.sock"
LOGS="$DIR/logs"
BREW_PREFIX="${HOMEBREW_PREFIX:-/opt/homebrew}"
TAILSCALE="$BREW_PREFIX/bin/tailscale"
TAILSCALED="$BREW_PREFIX/opt/tailscale/bin/tailscaled"
IOS_DIR="$DIR/ios"
IOS_PY="$IOS_DIR/.venv/bin/python"

# Alle tailscale-kommandoer går mot vår egen tailscaled (state i prosjektmappen)
ts() { "$TAILSCALE" --socket="$TS_SOCK" "$@"; }

load_nvm() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  # shellcheck disable=SC1091
  set +u; . "$NVM_DIR/nvm.sh"; set -u
}

node_bin() { load_nvm; nvm which "$NODE_VERSION"; }

# PID-hjelpere
pid_of() { [ -f "$RUN/$1.pid" ] && cat "$RUN/$1.pid" || true; }
is_running() { local p; p="$(pid_of "$1")"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }

stop_pid() {
  local name="$1" p
  p="$(pid_of "$name")"
  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
    kill "$p" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done
    kill -0 "$p" 2>/dev/null && kill -9 "$p" 2>/dev/null || true
    echo "stoppet $name ($p)"
  fi
  rm -f "$RUN/$name.pid"
}

wait_http() { # url, sekunder
  for _ in $(seq 1 "$2"); do curl -s -o /dev/null --max-time 2 "$1" && return 0; sleep 1; done
  return 1
}

# Lytter noe på APP_PORT/LOG_PORT/IOS_PORT på annet enn loopback? Da er noe galt.
exposed_ports() {
  lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk -v a=":$APP_PORT" -v b=":$LOG_PORT" -v c=":$IOS_PORT" \
    '$9 ~ a"$" || $9 ~ b"$" || $9 ~ c"$" { if ($9 !~ /^127\.0\.0\.1:/ && $9 !~ /^\[::1\]:/) print }'
}

# iPhone-støtte: på i config.env og installert av setup.sh?
ios_enabled() { [ "${IOS_ENABLED:-1}" = "1" ]; }
ios_installed() { [ -x "$IOS_PY" ] && [ -f "$IOS_DIR/bridge.py" ]; }

# Prosesser fra ios/ (broen, HID-hjelperne, opptakshjelperen ioscap)
ios_procs() { pgrep -fl "$IOS_DIR/" 2>/dev/null || true; }
