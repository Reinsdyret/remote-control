#!/bin/bash
# Stopper alt: tailscale serve, logg-proxy, iOS-bro, app, adb-server, tailscaled.
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/scripts/common.sh"

if is_running tailscaled; then
  ts serve reset >/dev/null 2>&1 && echo "tailscale serve av"
fi

stop_pid proxy
stop_pid ios-bridge
rm -f "$IOS_SOCK"
# Rester fra ios/ (HID-hjelpere, opptakshjelperen ioscap) – avslutter seg selv når broen er borte, men sjekk likevel
if [ -n "$(ios_procs)" ]; then
  pkill -f "$IOS_DIR/" 2>/dev/null || true
  for _ in 1 2 3 4 5 6; do [ -z "$(ios_procs)" ] && break; sleep 0.5; done
  pkill -9 -f "$IOS_DIR/" 2>/dev/null || true
  echo "stoppet iOS-hjelpeprosesser"
fi
stop_pid caffeinate
stop_pid app

# adb-serveren appen startet (samme adb som Homebrew)
"$BREW_PREFIX/bin/adb" kill-server >/dev/null 2>&1 || true

if is_running tailscaled; then
  ts down >/dev/null 2>&1 || true
fi
stop_pid tailscaled

# Kontroll
LEFT="$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk -v a=":$APP_PORT\$" -v b=":$LOG_PORT\$" -v c=":$IOS_PORT\$" '$9 ~ a || $9 ~ b || $9 ~ c')"
PROCS="$(pgrep -fl "$DIR/(app|proxy|ios)/|$TS_SOCK" || true)"
if [ -z "$LEFT" ] && [ -z "$PROCS" ]; then
  echo "Alt stoppet."
else
  echo "ADVARSEL: noe kjører fortsatt:"; echo "$LEFT"; echo "$PROCS"
  exit 1
fi
