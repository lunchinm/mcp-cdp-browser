# mcp-cdp-browser

Zero-dependency Node.js (>=22) **Model Context Protocol (MCP)** server for headless Chromium automation with an optional local web console powered by **CDP `Page.startScreencast` over Server-Sent Events (SSE)**.

## Architecture

```mermaid
flowchart LR
  Agent["MCP Client / Agent (stdio JSON-RPC 2.0)"] --> MCP["src/mcp-server.mjs (11 tools)"]
  MCP -- "when web server active" --> Web["src/web-server.mjs (127.0.0.1 + token auth)"]
  MCP -- "standalone fallback" --> Mgr["src/cdp-browser.mjs (EmbeddedBrowserManager)"]
  Web --> Mgr
  Web -- "SSE frame / tabs / status" --> UI["Browser Web View (live click/type/scroll)"]
  Mgr -- "WebSocket CDP" --> Chrome["Headless Chromium (--remote-debugging-port=0)"]
```

## Features

- **Zero npm dependencies**: Uses Node.js built-in `WebSocket`, `fetch`, `http`, `crypto.timingSafeEqual`, and `node:test`.
- **11 MCP tools**: `browser_status`, `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_scroll`, `browser_press_key`, `browser_tabs`, `browser_back`, `browser_reload`, `browser_eval`.
- **Live screencast with subscriber gating**: Enables `Page.startScreencast` only while SSE subscribers are connected (`quality=72`) to avoid burning CPU when idle.
- **Persistent profile & clean teardown**: Uses a dedicated `--user-data-dir`, auto-assigns CDP debugging port via `DevToolsActivePort`, handles Windows Chrome launcher stubs that exit `0` after handing off to a child process, and shuts down cleanly via CDP `Browser.close` plus a parent-PID watchdog and `taskkill /T /F` fallback.
- **Loopback security**: Web control plane binds strictly to `127.0.0.1` with random Bearer token verified via `timingSafeEqual`.

## Quick Start

```bash
# Run MCP server over stdio
node ./src/mcp-server.mjs

# Or start the optional live web console (prints token URL)
node ./src/web-server.mjs --port 8787
```

Optional environment variables:
- `CHROME_PATH`: Explicit path to Chrome / Edge / Chromium executable.
- `BROWSER_PROFILE_DIR`: Override persistent Chromium profile directory.
- `MCP_BROWSER_TOKEN`: Explicit auth token for `web-server.mjs` (auto-generated if omitted).

## Test

```bash
npm test
```

Runs a real JSON-RPC 2.0 stdio handshake (`initialize` -> `tools/list` -> `browser_status` -> headless `browser_open` against an inline `data:` page when Chromium is available).

## License

MIT
