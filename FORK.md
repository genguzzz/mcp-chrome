# genguzzz/mcp-chrome — maintained fork

Independent fork of [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome) (upstream has not merged anything since 2026-01).
Development happens directly on `master`; releases are tagged `v<version>` with the built extension and bridge attached.

## Install / update locally (macOS)

```bash
scripts/install-local.sh            # build + install bridge and extension, restart bridge, reload extension
scripts/install-local.sh --native   # bridge only
scripts/install-local.sh --ext      # extension only
scripts/install-local.sh --package  # build release artifacts into ./dist-release
```

- The bridge is deployed self-contained (`pnpm deploy`) to `~/.local/share/mcp-chrome-bridge` and linked as the global
  `mcp-chrome-bridge`, so the native-messaging manifests keep working. The fork's `chrome-mcp-shared` (tool schemas) is bundled
  instead of the stale npm one.
- The unpacked extension in `~/Library/Application Support/mcp-chrome/extension` is replaced in place; the manifest `key`
  is reused (kept in the git-ignored `app/chrome-extension/.env.local`) so the extension ID — and the native host
  `allowed_origins` — never change.
- After copying, the installer calls `POST /admin/reload-extension`; the extension reloads itself and reconnects (no clicks).
- Lockfile is v6: use `npx pnpm@8`.

## Changes vs upstream (1.1.0)

### Bridge (native-server)

- One MCP `Server` per session (singleton caused permanent "Already connected to a transport"; upstream #321/#345/#392).
- Fixed recursive close → stack overflow on DELETE / SSE close; idle sessions without open streams are evicted after 30 min.
- Unknown session id → 404 (spec), so clients re-initialize after a bridge restart (#288).
- `stop()` no longer hangs on open streams (zombie bridge holding :12306); hard exit on cleanup.
- Legacy `/sse` fixed; responses handed to the SDK on all MCP routes (#377/#372).
- Request guard: exact loopback Origin matching, foreign Origin → 403, non-loopback Host → 403 (CSRF / DNS rebinding; #383).
- Native-messaging 1 MB limit handled instead of killing the port.
- File handling: path traversal / scheme / size limits (#389); new `writeTextFile` (into ~/Downloads only).
- stdio server exits with its parent and reconnects inside the failing call (#304/#302/#312).
- `/ping` probes the extension (503 if wedged) and reports `bridgeVersion` / `extensionVersion`; `POST /admin/reload-extension`.

### Extension

- **Network capture rewrite**: results survive auto-stop/tab close; `list` / `get` / `export` (HAR 1.2) / `status` / `clear`
  while capturing; filters (url regex, type, method, status, full-text search); paging + `sinceSeq` polling; up to 10k requests;
  Cookie/Set-Cookie; request bodies; redirect hops; WebSocket frames; SSE; OOPIF/worker targets; `reload=true` to catch the first request.
- `chrome_network_request`: replay a captured request (`replayRequestId`), `dryRun` → curl, `mode: page|background|auto` (CORS-free fallback, #350), binary bodies as base64.
- HAR export writes through the native host (Arc cancels extension `data:` downloads).
- Native file operations from background tools (file upload from URL/base64, performance trace analysis) never received
  their responses (`runtime.sendMessage` doesn't deliver to the sender's own context) — now use a direct port round-trip.
- `chrome_close_tabs` accepts string ids; numeric-string `tabId`/`windowId` coerced for all tools.
- Screenshot returns MCP image content (#395); file:// URLs (#305); `pagehide` instead of `unload` (#329);
  IP/localhost URL patterns (#362/#270); `read_page` hang after `get_web_content` (#406); debugger tools work while DevTools is open (#309/#191); `chrome_handle_dialog` takes `tabId`.

## Firefox / Zen

`scripts/install-local.sh --firefox` builds the MV2 xpi, deploys a separate bridge
(`~/.local/share/mcp-chrome-bridge-firefox`) and registers it for Firefox-family browsers. The Chrome/Arc
bridge, manifests and extension are left alone, and both can run at once: Firefox/Zen uses port **12308**
(`http://127.0.0.1:12308/mcp`).

- xpi: `~/Library/Application Support/mcp-chrome/mcp-chrome-firefox.xpi`. It is unsigned: Zen only installs it
  permanently with `xpinstall.signatures.required=false`; otherwise load it from `about:debugging` (gone after restart).
- `chrome.*` is rewritten to `browser.*` at build time. `chrome.debugger` is emulated in `utils/firefox-cdp.ts`
  (injected page functions live in `utils/firefox-page-functions.ts`); commands it cannot do throw.
- Not available: JS dialog handling, performance traces, WebSocket frames, uploading by local path (use
  `base64Data` / `fileUrl`), console messages logged before the tool was called. Input events are `isTrusted=false`.
- On pages whose CSP blocks eval, `chrome_javascript` runs in the content-script world (page globals through
  `window.wrappedJSObject`).
