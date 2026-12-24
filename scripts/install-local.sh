#!/usr/bin/env bash
# Build this fork and install it locally (macOS):
#   - native host  -> self-contained `pnpm deploy` dir, linked as the global `mcp-chrome-bridge`
#   - extension    -> copied over the unpacked extension dir the browser loads
# Then restarts the bridge (the extension auto-reconnects) and asks the extension to reload itself.
#
#   scripts/install-local.sh            build + install both
#   scripts/install-local.sh --native   native host only
#   scripts/install-local.sh --ext      extension only
#   scripts/install-local.sh --firefox  Firefox / Zen: build the xpi, deploy + register its bridge (port 12308).
#                                       Does not touch the Chrome/Arc bridge, manifests or extension.
#   scripts/install-local.sh --package  build + write release artifacts to ./dist-release (no install)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-all}"
DEPLOY_DIR="${MCP_BRIDGE_DEPLOY_DIR:-$HOME/.local/share/mcp-chrome-bridge}"
EXT_DIR="${MCP_EXTENSION_DIR:-$HOME/Library/Application Support/mcp-chrome/extension}"
FIREFOX_BRIDGE_DIR="${MCP_FIREFOX_BRIDGE_DIR:-$HOME/.local/share/mcp-chrome-bridge-firefox}"
FIREFOX_XPI="${MCP_FIREFOX_XPI:-$HOME/Library/Application Support/mcp-chrome/mcp-chrome-firefox.xpi}"
PORT=12306
export COREPACK_ENABLE_STRICT=0
PNPM=(npx -y pnpm@8) # lockfile v6 needs pnpm 8

log() { echo "[install-local] $*"; }
cd "$ROOT"

# Keep the extension ID stable: reuse the manifest key of the currently installed unpacked
# extension (never printed, written only to the gitignored .env.local).
ENV_LOCAL="app/chrome-extension/.env.local"
if [ ! -s "$ENV_LOCAL" ] && [ -f "$EXT_DIR/manifest.json" ]; then
  KEY=$(node -p "require(process.argv[1]).key || ''" "$EXT_DIR/manifest.json")
  [ -n "$KEY" ] && printf 'CHROME_EXTENSION_KEY=%s\n' "$KEY" >"$ENV_LOCAL" && chmod 600 "$ENV_LOCAL"
fi

log "installing deps"
"${PNPM[@]}" install --frozen-lockfile >/dev/null
log "building shared"
"${PNPM[@]}" --filter chrome-mcp-shared build >/dev/null

build_native() {
  log "building native host"
  "${PNPM[@]}" --filter mcp-chrome-bridge build >/dev/null
}
build_ext() {
  log "building extension"
  "${PNPM[@]}" --filter chrome-mcp-server build >/dev/null
}
ext_out() { echo "$ROOT/app/chrome-extension/.output/chrome-mv3"; }

restart_bridge() {
  local p; p=$(lsof -tnP -iTCP:$PORT -sTCP:LISTEN 2>/dev/null | head -1 || true)
  [ -z "$p" ] && { log "bridge not running (extension will start it on connect)"; return 0; }
  kill "$p" || true
  for _ in $(seq 1 20); do
    sleep 1
    local n; n=$(lsof -tnP -iTCP:$PORT -sTCP:LISTEN 2>/dev/null | head -1 || true)
    if [ -n "$n" ] && [ "$n" != "$p" ] && curl -sf -m 2 "http://127.0.0.1:$PORT/ping" >/dev/null; then
      log "bridge restarted (pid $n)"; return 0
    fi
  done
  log "WARN: bridge did not come back; click Connect in the extension popup"
}

install_native() {
  log "deploying native host to $DEPLOY_DIR"
  rm -rf "$DEPLOY_DIR.new"
  "${PNPM[@]}" --filter mcp-chrome-bridge deploy --prod "$DEPLOY_DIR.new" >/dev/null
  # pnpm deploy copies the package's files; make sure the freshly built dist is the one used
  rm -rf "$DEPLOY_DIR.new/dist" && cp -R app/native-server/dist "$DEPLOY_DIR.new/dist"
  rm -rf "$DEPLOY_DIR.old"; [ -d "$DEPLOY_DIR" ] && mv "$DEPLOY_DIR" "$DEPLOY_DIR.old"
  mv "$DEPLOY_DIR.new" "$DEPLOY_DIR"
  # Global link keeps the path the native-messaging manifests already point at
  local groot; groot="$(npm root -g)"
  if [ -d "$groot/mcp-chrome-bridge" ] && [ ! -L "$groot/mcp-chrome-bridge" ]; then
    rm -rf "$groot/mcp-chrome-bridge.npm-backup"; mv "$groot/mcp-chrome-bridge" "$groot/mcp-chrome-bridge.npm-backup"
  fi
  (cd "$DEPLOY_DIR" && npm link --ignore-scripts >/dev/null 2>&1) || ln -sfn "$DEPLOY_DIR" "$groot/mcp-chrome-bridge"
  "$groot/mcp-chrome-bridge/dist/cli.js" register >/dev/null 2>&1 || log "WARN: register failed (manifests may already be fine)"
  # `register` also detects Firefox/Zen; keep those pointed at their own bridge when it is installed
  if [ -f "$FIREFOX_BRIDGE_DIR/dist/cli.js" ]; then
    node "$FIREFOX_BRIDGE_DIR/dist/cli.js" register --browser firefox >/dev/null
  fi
  restart_bridge
}

install_ext() {
  local out; out=$(ext_out)
  [ -f "$out/manifest.json" ] || { echo "extension build missing: $out" >&2; exit 1; }
  log "installing extension to $EXT_DIR"
  mkdir -p "$EXT_DIR"
  [ -f "$EXT_DIR/manifest.json" ] && { rm -rf "$EXT_DIR.bak"; cp -R "$EXT_DIR" "$EXT_DIR.bak"; }
  rsync -a --delete "$out/" "$EXT_DIR/"
  # Ask the running extension to reload itself so the new code is live
  if curl -sf -m 3 -X POST "http://127.0.0.1:$PORT/admin/reload-extension" >/dev/null 2>&1; then
    log "extension reload requested"; sleep 4
  else
    log "could not auto-reload; reload it once in arc://extensions"
  fi
}

install_firefox() {
  log "building extension (firefox)"
  "${PNPM[@]}" --filter chrome-mcp-server build:firefox >/dev/null
  log "deploying native host to $FIREFOX_BRIDGE_DIR"
  rm -rf "$FIREFOX_BRIDGE_DIR.new"
  "${PNPM[@]}" --filter mcp-chrome-bridge deploy --prod "$FIREFOX_BRIDGE_DIR.new" >/dev/null
  rm -rf "$FIREFOX_BRIDGE_DIR.new/dist" && cp -R app/native-server/dist "$FIREFOX_BRIDGE_DIR.new/dist"
  rm -rf "$FIREFOX_BRIDGE_DIR.old"; [ -d "$FIREFOX_BRIDGE_DIR" ] && mv "$FIREFOX_BRIDGE_DIR" "$FIREFOX_BRIDGE_DIR.old"
  mv "$FIREFOX_BRIDGE_DIR.new" "$FIREFOX_BRIDGE_DIR"
  node "$FIREFOX_BRIDGE_DIR/dist/cli.js" register --browser firefox >/dev/null
  mkdir -p "$(dirname "$FIREFOX_XPI")"; rm -f "$FIREFOX_XPI"
  (cd "$ROOT/app/chrome-extension/.output/firefox-mv2" && zip -qr -X "$FIREFOX_XPI" .)
  log "xpi: $FIREFOX_XPI (install it from about:addons; restart the browser to pick up a new bridge)"
}

case "$MODE" in
  --firefox) build_native; install_firefox ;;
  --native) build_native; install_native ;;
  --ext) build_ext; install_ext ;;
  --package)
    build_native; build_ext
    rm -rf dist-release && mkdir -p dist-release
    VER=$(node -p "require('./app/native-server/package.json').version")
    (cd "$(ext_out)" && zip -qr "$ROOT/dist-release/chrome-mcp-extension-$VER.zip" .)
    # Self-contained bridge (includes the fork's chrome-mcp-shared and native deps for this platform)
    STAGE="$ROOT/dist-release/mcp-chrome-bridge"
    "${PNPM[@]}" --filter mcp-chrome-bridge deploy --prod "$STAGE" >/dev/null
    rm -rf "$STAGE/dist" && cp -R app/native-server/dist "$STAGE/dist" && rm -f "$STAGE/dist/node_path.txt"
    PLAT="$(node -p 'process.platform + "-" + process.arch')"
    tar -C "$ROOT/dist-release" -czf "$ROOT/dist-release/mcp-chrome-bridge-$VER-$PLAT.tar.gz" mcp-chrome-bridge
    rm -rf "$STAGE"
    ls -la dist-release ;;
  all|*) build_native; build_ext; install_native; install_ext ;;
esac
log "done"
