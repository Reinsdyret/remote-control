#!/bin/bash
# Viser hva som kjører, hva som lytter, tilkoblede mobiler (Android og iPhone) og siste tilganger.
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/scripts/common.sh"

echo "== Prosesser =="
for p in tailscaled app ios-bridge proxy caffeinate; do
  if is_running "$p"; then echo "  $p: kjører (pid $(pid_of "$p"))"; else echo "  $p: av"; fi
done

echo "== Lyttende porter (skal KUN være 127.0.0.1) =="
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk -v a=":$APP_PORT\$" -v b=":$LOG_PORT\$" -v c=":$IOS_PORT\$" '$9 ~ a || $9 ~ b || $9 ~ c {print "  "$1" "$9}'
EXPOSED="$(exposed_ports)"; [ -n "$EXPOSED" ] && echo "  !!! ÅPEN MOT NETTVERK: $EXPOSED"

if is_running tailscaled; then
  echo "== Tailscale =="
  ts status 2>&1 | sed 's/^/  /' | head -15
  echo "  -- serve:"; ts serve status 2>&1 | sed 's/^/  /'
  if ts serve status --json 2>/dev/null | grep -q '"AllowFunnel"'; then echo "  !!! FUNNEL ER PÅ – kjør ./stop.sh"; else echo "  funnel: av"; fi
fi

echo "== Android-mobiler (adb) =="
"$BREW_PREFIX/bin/adb" devices -l 2>/dev/null | tail -n +2 | sed '/^$/d; s/^/  /'

echo "== iPhoner (iOS-broen) =="
if ! ios_enabled; then
  echo "  av (IOS_ENABLED=$IOS_ENABLED i config.env)"
elif ! is_running ios-bridge; then
  echo "  iOS-broen kjører ikke"
else
  IOS_JSON="$(curl -s --max-time 3 --unix-socket "$IOS_SOCK" "http://localhost/devices" || true)"
  if [ -z "$IOS_JSON" ]; then
    echo "  iOS-broen svarer ikke (se logs/ios-bridge.log)"
  else
    printf '%s' "$IOS_JSON" | "$(node_bin)" -e '
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
        let l=[]; try { l=JSON.parse(s).list||[] } catch { console.log("  ugyldig svar fra broen"); return; }
        if (!l.length) console.log("  ingen tilkoblet");
        for (const d of l) {
          const st = d.state==="device" ? "klar" : d.state;
          console.log(`  ${d.udid}  ${d.model} «${d.name}» iOS ${d.iosVersion||"?"}: ${st}${d.message?" – "+d.message:""}`);
        }
      })'
  fi
  N="$(ios_procs | grep -c -v "bridge.py" || true)"
  echo "  hjelpeprosesser (HID/opptak): $N"
fi

echo "== Tilganger utenfra siste 24 t (fra logs/access.log) =="
if [ -f "$LOGS/access.log" ]; then
  NODE="$(node_bin)"
  "$NODE" -e '
    const fs=require("fs"); const since=Date.now()-24*3600e3; const m=new Map();
    for (const l of fs.readFileSync(process.argv[1],"utf8").split("\n")) {
      if(!l) continue; let e; try{e=JSON.parse(l)}catch{continue}
      if(!e.ip || Date.parse(e.time)<since) continue;
      const k=(e.login||"(ingen identitet)")+" fra "+e.ip; const v=m.get(k)||{n:0,first:e.time,last:e.time};
      v.n++; v.last=e.time; m.set(k,v);
    }
    if(!m.size) console.log("  ingen");
    for (const [k,v] of m) console.log(`  ${k}: ${v.n} forespørsler, ${v.first.slice(0,16)} → ${v.last.slice(0,16)} (UTC)`);
  ' "$LOGS/access.log"
else
  echo "  ingen logg ennå"
fi

echo "== Varsler (logs/alerts.log) =="
if [ -s "$LOGS/alerts.log" ]; then tail -5 "$LOGS/alerts.log" | sed 's/^/  /'; echo "  (totalt $(wc -l <"$LOGS/alerts.log" | tr -d ' '))"; else echo "  ingen"; fi
