#!/bin/bash
# Engangsinstallasjon (kan kjøres på nytt). Starter ingenting og legger ikke inn autostart.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/scripts/common.sh"
mkdir -p "$LOGS"

echo "== 0/7 Forutsetninger =="
missing=0
[ "$(uname -s)" = "Darwin" ] || { echo "Bare macOS støttes foreløpig."; exit 1; }
command -v brew >/dev/null || { echo "Mangler Homebrew: https://brew.sh"; missing=1; }
command -v git >/dev/null || { echo "Mangler git: kjør xcode-select --install"; missing=1; }
[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ] || { echo "Mangler nvm: https://github.com/nvm-sh/nvm#installing-and-updating"; missing=1; }
[ "$missing" = 0 ] || exit 1
if [ ! -x "$(brew --prefix)/bin/adb" ]; then
  echo "Installerer adb (Android platform-tools)"
  brew install --cask android-platform-tools
fi

echo "== 1/7 Tailscale (Homebrew, kun CLI – ingen brew services) =="
if ! command -v tailscaled >/dev/null && [ ! -x /opt/homebrew/opt/tailscale/bin/tailscaled ]; then
  brew install tailscale
fi

echo "== 2/7 Node $NODE_VERSION via nvm =="
load_nvm
nvm install "$NODE_VERSION" >/dev/null
NODE_BIN="$(nvm which "$NODE_VERSION")"
echo "Node: $NODE_BIN"

echo "== 3/7 ws-scrcpy-web $WSW_VERSION =="
if [ "$WSW_VERSION" != "$WSW_PINNED_VERSION" ]; then
  echo "WSW_VERSION=$WSW_VERSION i config.env, men skriptene har festet $WSW_PINNED_VERSION (commit $WSW_PINNED_COMMIT)."
  echo "Bruk $WSW_PINNED_VERSION, eller oppdater WSW_PINNED_VERSION/WSW_PINNED_COMMIT i scripts/common.sh og scripts/common.ps1."
  exit 1
fi
if [ -d "$APP_DIR/.git" ]; then
  have="$(git -C "$APP_DIR" rev-parse HEAD 2>/dev/null || echo ukjent)"
  if [ "$have" != "$WSW_PINNED_COMMIT" ]; then
    echo "Har commit $have, vil ha $WSW_PINNED_COMMIT ($WSW_VERSION) – henter på nytt"
    rm -rf "$APP_DIR"
  fi
fi
if [ ! -d "$APP_DIR/.git" ]; then
  git clone --quiet --depth 1 --branch "$WSW_VERSION" https://github.com/bilbospocketses/ws-scrcpy-web "$APP_DIR"
  got="$(git -C "$APP_DIR" rev-parse HEAD)"
  if [ "$got" != "$WSW_PINNED_COMMIT" ]; then
    rm -rf "$APP_DIR"
    echo "STOPPER: taggen $WSW_VERSION peker på commit $got, ikke den festede $WSW_PINNED_COMMIT."
    echo "Taggen kan ha blitt flyttet oppstrøms. Sjekk endringen før du eventuelt oppdaterer den festede commiten."
    exit 1
  fi
fi
echo "Commit: $(git -C "$APP_DIR" rev-parse HEAD)" | tee "$DIR/logs/installed-version.txt"

echo "== 4/7 Patcher: lytt kun på 127.0.0.1, naturlig scrolling, lavere forsinkelse =="
"$(nvm which "$NODE_VERSION")" "$DIR/scripts/patch-bind.mjs" "$APP_DIR"
"$(nvm which "$NODE_VERSION")" "$DIR/scripts/patch-scroll.mjs" "$APP_DIR"
"$(nvm which "$NODE_VERSION")" "$DIR/scripts/patch-latency.mjs" "$APP_DIR"

echo "== 5/7 Bygg =="
# Fjern-terminalen (adb shell i nettleseren) krever en node-pty-"seed" som bare
# lages av scripts/stage-seed-node-pty.mjs. Den kjører vi ALDRI, så terminalen er av.
(
  cd "$APP_DIR"
  PATH="$(dirname "$NODE_BIN"):$PATH"
  npm ci --no-audit --no-fund
  node scripts/stage-seed-scrcpy-server.mjs
  npm run build
  rm -rf seed/node-pty-pkg
)

echo "== 6/7 Avhengigheter: bruk Homebrew-adb og Node $NODE_VERSION (appen ville ellers lastet ned Linux-versjoner) =="
mkdir -p "$DEPS_PATH/adb" "$DEPS_PATH/node"
ln -sfn "$(brew --prefix)/bin/adb" "$DEPS_PATH/adb/adb"
ln -sfn "$NODE_BIN" "$DEPS_PATH/node/node"
"$DEPS_PATH/adb/adb" version | head -1

echo "== 7/7 iPhone-støtte (uv, Python-miljø i ios/.venv, opptakshjelper) =="
if ! ios_enabled; then
  echo "Hopper over: IOS_ENABLED=$IOS_ENABLED i config.env"
else
  if ! command -v uv >/dev/null; then
    echo "Installerer uv (Homebrew)"
    brew install uv
  fi
  # Eget Python 3.12-miljø bare for broen; rører ikke systemets eller din egen Python
  if [ ! -x "$IOS_PY" ] || ! "$IOS_PY" -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' 2>/dev/null; then
    rm -rf "$IOS_DIR/.venv"
    uv venv --quiet -p 3.12 "$IOS_DIR/.venv"
  fi
  # Låst med hasher (ios/requirements.txt, laget fra requirements.in): bare akkurat disse pakkene installeres
  uv pip sync --quiet --require-hashes -p "$IOS_PY" "$IOS_DIR/requirements.txt"
  "$IOS_PY" -I -c 'import pymobiledevice3, fastapi, uvicorn, wsproto' && echo "Python-miljø: $IOS_DIR/.venv (ok)"

  # Opptakshjelperen (Swift) kompileres med Command Line Tools sin swiftc. Bygges bare når kilden er nyere.
  shopt -s nullglob
  SWIFT_SRC=("$IOS_DIR"/capture/*.swift)
  shopt -u nullglob
  if [ ${#SWIFT_SRC[@]} -eq 0 ]; then
    echo "Ingen ios/capture/*.swift ennå – hopper over opptakshjelperen"
  elif ! command -v swiftc >/dev/null; then
    echo "Mangler swiftc: kjør xcode-select --install og så ./setup.sh igjen"
  else
    mkdir -p "$IOS_DIR/bin"
    NEED=0
    [ -x "$IOS_DIR/bin/ioscap" ] || NEED=1
    for f in "${SWIFT_SRC[@]}"; do [ "$f" -nt "$IOS_DIR/bin/ioscap" ] && NEED=1; done
    if [ $NEED = 1 ]; then
      echo "Kompilerer ios/bin/ioscap ..."
      swiftc -O "${SWIFT_SRC[@]}" -o "$IOS_DIR/bin/ioscap"
    fi
    echo "Opptakshjelper: $IOS_DIR/bin/ioscap (ok)"
  fi
  echo "På iPhonen trengs (én gang): «Stol på» denne Mac-en og Utviklermodus (start.sh viser hva som mangler)."
fi

echo
echo "Ferdig. Neste steg: se README.md (første lokale kjøring: ./start.sh --local)"
