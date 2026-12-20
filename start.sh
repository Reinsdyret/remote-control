#!/bin/bash
# Start fjernstyring.
#   ./start.sh          full start: app + iOS-bro + logg-proxy + Tailscale (kun ditt tailnet)
#   ./start.sh --local  bare lokalt på Mac-en (ingen Tailscale), til oppsett og testing
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/scripts/common.sh"

LOCAL=0
[ "${1:-}" = "--local" ] && LOCAL=1

mkdir -p "$RUN" "$LOGS" "$TS_STATE"
chmod 700 "$DIR/state"

for p in app ios-bridge proxy tailscaled caffeinate; do
  if is_running "$p"; then echo "Kjører allerede ($p). Bruk ./stop.sh først."; exit 1; fi
done

fail() {
  echo
  echo "STOPPER: $*" >&2
  "$DIR/stop.sh" >/dev/null 2>&1 || true
  exit 1
}

NODE="$(node_bin)"
[ -x "$NODE" ] || fail "fant ikke Node $NODE_VERSION – kjør ./setup.sh"
[ -f "$APP_DIR/dist/index.js" ] || fail "appen er ikke bygget – kjør ./setup.sh"

# ---------- Tailscale (ikke i --local) ----------
TS_URL=""
if [ $LOCAL = 0 ]; then
  echo "Starter tailscaled (userspace, state i $TS_STATE) ..."
  XDG_DATA_HOME="$TS_STATE/xdg" TS_LOGS_DIR="$TS_STATE/logs" nohup "$TAILSCALED" --no-logs-no-support --tun=userspace-networking --statedir="$TS_STATE" --socket="$TS_SOCK" \
    >>"$LOGS/tailscaled.log" 2>&1 &
  echo $! >"$RUN/tailscaled.pid"
  for _ in $(seq 1 20); do ts status --json >/dev/null 2>&1 && break; sleep 0.5; done
  ts status --json >/dev/null 2>&1 || fail "tailscaled svarer ikke (se logs/tailscaled.log)"

  # Samme flagg hver gang (Tailscale krever det). Første gang skrives en innloggings-URL ut.
  echo "Kobler til tailnettet (første gang: åpne lenken som vises og logg inn) ..."
  ts up --hostname="$TS_HOSTNAME" --accept-routes=false --accept-dns=false --ssh=false \
    --shields-up=false --timeout=5m || fail "tailscale up feilet"

  DNSNAME="$(ts status --json | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.Self&&j.Self.DNSName||"").replace(/\.$/,""))})')"
  [ -n "$DNSNAME" ] || fail "fant ikke MagicDNS-navn. Slå på MagicDNS i Tailscale admin → DNS."
  TS_URL="https://$DNSNAME/"

fi

# Appens config.json (mens appen er av, så den ikke skriver over):
# - firstRunComplete/installMode: ingen velkomstveiviser som tilbyr å installere tjeneste (autostart)
# - allowedHosts: appen godtar bare Host-navn den kjenner (vern mot DNS-rebinding)
"$NODE" -e '
  const fs=require("fs"), f=process.argv[1], h=process.argv[2];
  let c={}; try { c=JSON.parse(fs.readFileSync(f,"utf8")); } catch {}
  const before=JSON.stringify(c);
  c.installMode="user"; c.firstRunComplete=true; delete c.allowRemoteAdmin;
  if (h) { const a=new Set(c.allowedHosts||[]); a.add(h); c.allowedHosts=[...a]; }
  if (JSON.stringify(c)!==before) { fs.mkdirSync(require("path").dirname(f),{recursive:true});
    fs.writeFileSync(f, JSON.stringify(c,null,2)+"\n"); console.log("Oppdaterte "+f); }
' "$DATA_ROOT/config.json" "${DNSNAME:-}"

# ---------- ws-scrcpy-web ----------
echo "Starter ws-scrcpy-web på 127.0.0.1:$APP_PORT ..."
(
  cd "$APP_DIR"
  unset WS_SCRCPY_ALLOW_REMOTE_ADMIN
  WS_SCRCPY_NO_BROWSER=1 WS_SCRCPY_WEB_PORT="$APP_PORT" \
    nohup "$NODE" "$APP_DIR/dist/index.js" >>"$LOGS/app-stdout.log" 2>&1 &
  echo $! >"$RUN/app.pid"
)
wait_http "http://127.0.0.1:$APP_PORT/api/config" 40 || fail "appen startet ikke (se data/logs/ws-scrcpy-web.log)"

# ---------- iOS-bro (iPhoner over USB). Feiler den, går Android videre som før. ----------
IOS_OK=0
if ios_enabled; then
  if ! ios_installed; then
    echo "ADVARSEL: iPhone-støtte er ikke installert (kjør ./setup.sh). Fortsetter med bare Android."
  else
    mkdir -p "$IOS_SOCK_DIR"; chmod 700 "$IOS_SOCK_DIR"; rm -f "$IOS_SOCK"
    echo "Starter iOS-broen (Unix-socket run/ios/bridge.sock, ingen nettverksport) ..."
    nohup "$IOS_PY" -I "$IOS_DIR/bridge.py" --uds "$IOS_SOCK" >>"$LOGS/ios-bridge.log" 2>&1 &
    echo $! >"$RUN/ios-bridge.pid"
    for _ in $(seq 1 20); do
      is_running ios-bridge || break
      if curl -sf --max-time 2 --unix-socket "$IOS_SOCK" "http://localhost/devices" | grep -q '"list"'; then IOS_OK=1; break; fi
      sleep 1
    done
    if [ $IOS_OK = 0 ]; then
      echo "ADVARSEL: iOS-broen startet ikke (se logs/ios-bridge.log). Android virker som før."
      stop_pid ios-bridge >/dev/null
      pkill -f "$IOS_DIR/" 2>/dev/null || true
    fi
  fi
fi

# ---------- logg-proxy ----------
echo "Starter logg-proxy på 127.0.0.1:$LOG_PORT ..."
APP_PORT="$APP_PORT" LOG_PORT="$LOG_PORT" IOS_SOCK="$IOS_SOCK" LOG_DIR="$LOGS" \
  EXPECTED_LOGIN="$EXPECTED_LOGIN" EXPECTED_PHONE_IP="$EXPECTED_PHONE_IP" \
  nohup "$NODE" "$DIR/proxy/access-log-proxy.mjs" >>"$LOGS/proxy-stdout.log" 2>&1 &
echo $! >"$RUN/proxy.pid"
wait_http "http://127.0.0.1:$LOG_PORT/api/config" 10 || fail "logg-proxy startet ikke"

# ---------- Sikkerhetssjekker ----------
EXPOSED="$(exposed_ports)"
[ -z "$EXPOSED" ] || fail "port $APP_PORT/$LOG_PORT/$IOS_PORT lytter på mer enn 127.0.0.1:
$EXPOSED"

nohup caffeinate -i -s -w "$(pid_of app)" >/dev/null 2>&1 &
echo $! >"$RUN/caffeinate.pid"

if [ $IOS_OK = 1 ]; then
  echo
  echo "iPhone: koble til med kabel. Hva som mangler på telefonen (Stol på, Utviklermodus) vises i panelet og i ./status.sh."
  echo "  Første gang en iPhone vises, spør macOS om Kamera-tilgang for terminalen (slik hentes iPhone-skjermen)."
  echo "  Svar «Tillat». Kan endres i Systeminnstillinger → Personvern og sikkerhet → Kamera."
fi

if [ $LOCAL = 1 ]; then
  echo
  echo "Kjører LOKALT (ingen Tailscale). Åpne på Mac-en: http://127.0.0.1:$LOG_PORT/"
  echo "Stopp med ./stop.sh"
  exit 0
fi

# Krav: innlogging på, og minst én admin med passord. /api/auth/me trenger appens
# token-cookie, som deles ut sammen med forsiden.
JAR="$RUN/authcheck.cookies"
curl -s -c "$JAR" -o /dev/null "http://127.0.0.1:$APP_PORT/"
AUTH="$(curl -s -b "$JAR" "http://127.0.0.1:$APP_PORT/api/auth/me")"
rm -f "$JAR"
AUTH_OK="$(printf '%s' "$AUTH" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j={};try{j=JSON.parse(s)}catch{};process.stdout.write(j.authEnabled===true&&j.needsLockdown===false?"ja":"nei")})')"
[ "$AUTH_OK" = "ja" ] || fail "innlogging er ikke slått på i ws-scrcpy-web (svar: $AUTH).
Kjør ./start.sh --local, åpne http://127.0.0.1:$LOG_PORT/?classic=1 → Settings → Users, lag bruker og slå på innlogging."

funnel_on() { ts serve status --json 2>/dev/null | grep -q '"AllowFunnel"'; }
funnel_on && fail "Tailscale Funnel er på! Kjør: tailscale --socket=$TS_SOCK funnel reset"

if [ -z "$EXPECTED_LOGIN" ]; then
  echo "ADVARSEL: EXPECTED_LOGIN er tom i config.env – du får IKKE varsel om noen andre i tailnettet kobler til."
  echo "          Sett den til din Tailscale-innlogging (vises i ./status.sh), f.eks. EXPECTED_LOGIN=deg@github"
fi

# ---------- Eksponer KUN i tailnettet ----------
echo "Slår på tailscale serve (HTTPS, kun tailnet) ..."
ts serve --bg --https=443 "http://127.0.0.1:$LOG_PORT" >/dev/null || fail "tailscale serve feilet (er HTTPS Certificates slått på i admin → DNS?)"
funnel_on && fail "Funnel ble slått på – stopper"

echo
echo "=============================================================="
echo " Klar. Åpne på mobilen din (med Tailscale på): $TS_URL"
echo " Stopp med: ./stop.sh      Status: ./status.sh"
echo "=============================================================="
