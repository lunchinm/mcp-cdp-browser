import { randomBytes, timingSafeEqual } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { EmbeddedBrowserManager, PROJECT_ROOT, VIEWPORT_HEIGHT, VIEWPORT_WIDTH } from './cdp-browser.mjs';

const RUNTIME_FILE = join(PROJECT_ROOT, 'runtime.json');
const VERSION = '1.0.0';

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function renderHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>mcp-cdp-browser live view</title>
  <style>
    :root { color-scheme: light dark; --accent: #2563eb; --ok: #16a34a; --line: rgba(127,127,127,.24); --surface: rgba(127,127,127,.08); --muted: #6b7280; }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; overflow: hidden; }
    body { display: flex; flex-direction: column; font: 13px/1.4 system-ui, sans-serif; }
    .tabs, .toolbar, .ime-bar, .statusbar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--line); }
    .ime-bar, .statusbar { border-bottom: 0; border-top: 1px solid var(--line); }
    .statusbar { justify-content: space-between; font-size: 11px; color: var(--muted); }
    .tab { display: inline-flex; align-items: center; gap: 6px; max-width: 180px; padding: 3px 8px; border-radius: 6px; border: 1px solid transparent; cursor: pointer; font-size: 12px; color: var(--muted); }
    .tab[data-active="true"] { background: var(--surface); border-color: var(--line); color: inherit; }
    .tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .btn { height: 28px; min-width: 28px; padding: 0 9px; border: 1px solid var(--line); background: var(--surface); color: inherit; border-radius: 6px; cursor: pointer; }
    .btn.primary { background: var(--accent); color: #fff; border-color: transparent; }
    .url-form, .ime-form { flex: 1; display: flex; gap: 6px; }
    input[type="text"] { flex: 1; height: 28px; padding: 0 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: inherit; }
    .stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.18); padding: 8px; outline: none; }
    #screen { max-width: 100%; max-height: 100%; border-radius: 6px; display: none; background: #fff; cursor: pointer; }
    .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #9ca3af; margin-right: 5px; }
    .dot[data-live="true"] { background: var(--ok); }
  </style>
</head>
<body>
  <div id="tabs" class="tabs"></div>
  <div class="toolbar">
    <button id="btnBack" class="btn" type="button">←</button>
    <button id="btnForward" class="btn" type="button">→</button>
    <button id="btnReload" class="btn" type="button">↻</button>
    <form id="urlForm" class="url-form"><input id="urlInput" type="text" placeholder="Enter URL or search query..." autocomplete="off" /></form>
    <button id="btnNewTab" class="btn" type="button">＋</button>
    <button id="btnPower" class="btn" type="button">Start</button>
  </div>
  <div id="stage" class="stage" tabindex="0">
    <img id="screen" alt="Live CDP Screencast" draggable="false" />
    <div id="empty" style="text-align:center;color:var(--muted)">
      <p>Headless Chromium idle. Start to stream CDP Screencast over SSE.</p>
      <button id="btnBootNow" class="btn primary" type="button">Start Browser</button>
    </div>
  </div>
  <form id="imeForm" class="ime-bar">
    <input id="imeInput" type="text" placeholder="Send Unicode text to active element..." autocomplete="off" />
    <button class="btn" type="submit">Send</button>
    <button id="btnEnter" class="btn" type="button">Enter</button>
  </form>
  <div class="statusbar">
    <span><span id="liveDot" class="dot" data-live="false"></span><span id="statusLabel">Idle</span></span>
    <span>Click to interact · Wheel to scroll</span>
  </div>
  <script>
    (() => {
      const VP_W = ${VIEWPORT_WIDTH}, VP_H = ${VIEWPORT_HEIGHT};
      const token = new URLSearchParams(location.search).get('token') || '';
      const headers = token ? { 'x-browser-token': token, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
      const el = id => document.getElementById(id);
      let running = false, frameCount = 0;
      const api = async (path, method = 'GET', body) => {
        const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      };
      const renderStatus = s => {
        running = Boolean(s && s.running);
        el('liveDot').dataset.live = String(running);
        el('btnPower').textContent = running ? 'Stop' : 'Start';
        el('statusLabel').textContent = running ? 'Engine: ' + (s.engineKind || 'chromium') + ' · ' + VP_W + '×' + VP_H + (frameCount ? ' · frame #' + frameCount : '') : 'Idle';
        el('empty').style.display = running ? 'none' : 'block';
        if (!running) { el('screen').style.display = 'none'; el('tabs').innerHTML = ''; }
      };
      const renderTabs = tabs => {
        const box = el('tabs'); box.innerHTML = '';
        for (const t of (Array.isArray(tabs) ? tabs : [])) {
          const d = document.createElement('div'); d.className = 'tab'; d.dataset.active = String(Boolean(t.active));
          d.onclick = () => api('/api/tabs/select', 'POST', { targetId: t.id });
          const span = document.createElement('span'); span.className = 'tab-title'; span.textContent = t.title || t.url || 'New Tab';
          const x = document.createElement('button'); x.className = 'btn'; x.style.height = '20px'; x.style.minWidth = '20px'; x.style.padding = '0 4px'; x.textContent = '×';
          x.onclick = ev => { ev.stopPropagation(); api('/api/tabs/close', 'POST', { targetId: t.id }); };
          d.append(span, x); box.appendChild(d);
          if (t.active && document.activeElement !== el('urlInput')) el('urlInput').value = t.url || '';
        }
      };
      const es = new EventSource('/api/stream' + (token ? '?token=' + encodeURIComponent(token) : ''));
      es.addEventListener('status', ev => renderStatus(JSON.parse(ev.data)));
      es.addEventListener('tabs', ev => renderTabs(JSON.parse(ev.data)));
      es.addEventListener('frame', ev => {
        const p = JSON.parse(ev.data); if (!p || !p.data) return;
        frameCount++; const img = el('screen'); img.src = 'data:image/jpeg;base64,' + p.data; img.style.display = 'block'; el('empty').style.display = 'none';
      });
      const mapPt = ev => {
        const r = el('screen').getBoundingClientRect(); if (!r.width || !r.height) return null;
        return { x: Math.max(0, Math.min(VP_W, Math.round(((ev.clientX - r.left) / r.width) * VP_W))), y: Math.max(0, Math.min(VP_H, Math.round(((ev.clientY - r.top) / r.height) * VP_H))) };
      };
      el('screen').onmousedown = ev => { ev.preventDefault(); el('stage').focus(); const pt = mapPt(ev); if (pt) api('/api/input/mouse', 'POST', { type: 'mousePressed', ...pt }); };
      el('screen').onmouseup = ev => { const pt = mapPt(ev); if (pt) api('/api/input/mouse', 'POST', { type: 'mouseReleased', ...pt }); };
      el('screen').addEventListener('wheel', ev => { ev.preventDefault(); const pt = mapPt(ev); if (pt) api('/api/input/mouse', 'POST', { type: 'mouseWheel', ...pt, deltaX: ev.deltaX, deltaY: ev.deltaY }); }, { passive: false });
      el('urlForm').onsubmit = ev => { ev.preventDefault(); const url = el('urlInput').value.trim(); if (url) api('/api/navigate', 'POST', { url }); };
      el('imeForm').onsubmit = ev => { ev.preventDefault(); const text = el('imeInput').value; if (text) { el('imeInput').value = ''; api('/api/input/key', 'POST', { type: 'insertText', text }); } };
      el('btnEnter').onclick = () => api('/api/input/key', 'POST', { type: 'press', key: 'Enter' });
      el('btnBack').onclick = () => api('/api/history', 'POST', { delta: -1 });
      el('btnForward').onclick = () => api('/api/history', 'POST', { delta: 1 });
      el('btnReload').onclick = () => api('/api/reload', 'POST', {});
      el('btnNewTab').onclick = () => api('/api/tabs/new', 'POST', { url: 'about:blank' });
      const boot = async () => { await api('/api/start', 'POST', {}); const url = el('urlInput').value.trim(); if (url) await api('/api/navigate', 'POST', { url }); };
      el('btnBootNow').onclick = boot;
      el('btnPower').onclick = () => running ? api('/api/stop', 'POST', {}) : boot();
      api('/api/status').then(s => { renderStatus(s); if (s.tabs) renderTabs(s.tabs); });
    })();
  </script>
</body>
</html>`;
}

function isAuthorized(req, url, expectedToken) {
  if (!expectedToken) return true;
  const rawHeader = req.headers['x-browser-token'];
  const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function main() {
  const portArgIdx = process.argv.indexOf('--port');
  const cliPort = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : NaN;
  const port = Number.isInteger(cliPort) && cliPort >= 0 ? cliPort : Number(process.env.MCP_BROWSER_PORT || 0);
  const token = (process.env.MCP_BROWSER_TOKEN || randomBytes(24).toString('hex')).trim();

  const browser = new EmbeddedBrowserManager();
  const sseClients = new Set();

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  };
  browser.on('frame', frame => broadcast('frame', frame));
  browser.on('tabs', tabs => broadcast('tabs', tabs));
  browser.on('status', status => broadcast('status', status));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml());
      return;
    }

    if (!isAuthorized(req, url, token)) {
      return sendJson(401, { ok: false, error: 'unauthorized' });
    }

    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(':ok\n\n');
      sseClients.add(res);
      res.write(`event: status\ndata: ${JSON.stringify(browser.getStatus())}\n\n`);
      if (browser.lastFrame) res.write(`event: frame\ndata: ${JSON.stringify(browser.lastFrame)}\n\n`);
      browser.listTabs().then(tabs => {
        if (sseClients.has(res)) res.write(`event: tabs\ndata: ${JSON.stringify(tabs)}\n\n`);
      }).catch(() => {});
      void browser.setStreamSubscribers(sseClients.size);
      const cleanup = () => {
        sseClients.delete(res);
        void browser.setStreamSubscribers(sseClients.size);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const tabs = browser.cdpPort ? await browser.listTabs() : [];
        return sendJson(200, { version: VERSION, ...browser.getStatus(), tabs });
      }
      if (req.method === 'POST' && url.pathname === '/api/start') {
        const body = await readJsonBody(req);
        const status = await browser.ensureStarted(body.preferredKind || '');
        if (sseClients.size > 0) {
          await browser.setStreamSubscribers(sseClients.size);
          void browser.captureStillFrame().catch(() => {});
        }
        return sendJson(200, { ok: true, status, tabs: await browser.listTabs() });
      }
      if (req.method === 'POST' && url.pathname === '/api/stop') {
        return sendJson(200, { ok: true, status: await browser.stop() });
      }
      if (req.method === 'POST' && url.pathname === '/api/navigate') {
        const body = await readJsonBody(req);
        const summary = await browser.navigate(body.url || 'about:blank', { newTab: Boolean(body.newTab) });
        return sendJson(200, { ok: true, summary, tabs: await browser.listTabs() });
      }
      if (req.method === 'POST' && url.pathname === '/api/history') {
        const body = await readJsonBody(req);
        return sendJson(200, await browser.goHistory(Number(body.delta) || -1));
      }
      if (req.method === 'POST' && url.pathname === '/api/reload') {
        const body = await readJsonBody(req);
        return sendJson(200, { ok: true, summary: await browser.reload(Boolean(body.ignoreCache)) });
      }
      if (req.method === 'GET' && url.pathname === '/api/tabs') {
        return sendJson(200, { ok: true, tabs: await browser.listTabs() });
      }
      if (req.method === 'POST' && url.pathname === '/api/tabs/new') {
        const body = await readJsonBody(req);
        const created = await browser.newTab(body.url || 'about:blank');
        return sendJson(200, { ok: true, created, tabs: await browser.listTabs() });
      }
      if (req.method === 'POST' && url.pathname === '/api/tabs/select') {
        const body = await readJsonBody(req);
        const selected = await browser.selectTab(body.targetId);
        return sendJson(200, { ok: true, selected, tabs: await browser.listTabs() });
      }
      if (req.method === 'POST' && url.pathname === '/api/tabs/close') {
        const body = await readJsonBody(req);
        return sendJson(200, await browser.closeTab(body.targetId));
      }
      if (req.method === 'POST' && url.pathname === '/api/input/mouse') {
        return sendJson(200, await browser.dispatchMouse(await readJsonBody(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/input/key') {
        return sendJson(200, await browser.dispatchKey(await readJsonBody(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/click') {
        return sendJson(200, await browser.clickElement(await readJsonBody(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/type') {
        return sendJson(200, await browser.typeInto(await readJsonBody(req)));
      }
      if (req.method === 'POST' && url.pathname === '/api/scroll') {
        const body = await readJsonBody(req);
        const dy = Number(body.deltaY ?? 500);
        const dx = Number(body.deltaX ?? 0);
        await browser.dispatchMouse({ type: 'mouseWheel', x: Math.round(VIEWPORT_WIDTH / 2), y: Math.round(VIEWPORT_HEIGHT / 2), deltaX: dx, deltaY: dy });
        return sendJson(200, { ok: true, deltaX: dx, deltaY: dy });
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        const maxText = Number(url.searchParams.get('maxText') || 4000);
        const maxElements = Number(url.searchParams.get('maxElements') || 40);
        return sendJson(200, { ok: true, ...(await browser.getPageSummary(maxText, maxElements)) });
      }
      if (req.method === 'POST' && url.pathname === '/api/eval') {
        const body = await readJsonBody(req);
        return sendJson(200, { ok: true, value: await browser.evaluate(body.expression || '') });
      }
      if (req.method === 'GET' && url.pathname === '/api/screenshot') {
        const frame = await browser.captureStillFrame();
        return sendJson(200, { ok: true, mimeType: 'image/jpeg', bytes: Buffer.from(frame.data, 'base64').length, ts: frame.ts });
      }
      return sendJson(404, { ok: false, error: 'not found' });
    } catch (err) {
      return sendJson(500, { ok: false, error: err?.message || String(err) });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', resolveListen);
  });

  const actualPort = server.address().port;
  writeFileSync(RUNTIME_FILE, JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    port: actualPort,
    token,
    startedAt: new Date().toISOString(),
    version: VERSION
  }, null, 2) + '\n', 'utf8');
  console.log(`mcp-cdp-browser web view listening at http://127.0.0.1:${actualPort}/?token=${token}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(parentWatchdog);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    await browser.stop().catch(() => {});
    try { unlinkSync(RUNTIME_FILE); } catch {}
    await new Promise(done => server.close(() => done()));
    process.exit(0);
  };

  const parentPid = process.ppid;
  const parentWatchdog = setInterval(() => {
    if (parentPid > 1 && !isPidAlive(parentPid)) void shutdown();
  }, 3000);
  parentWatchdog.unref?.();

  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

main().catch(err => {
  console.error('[mcp-cdp-browser] fatal:', err?.stack || err?.message || err);
  process.exit(1);
});
