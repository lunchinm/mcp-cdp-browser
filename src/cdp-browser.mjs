import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(__dirname, '..');
export const DEFAULT_PROFILE_DIR = process.env.BROWSER_PROFILE_DIR
  ? resolve(process.env.BROWSER_PROFILE_DIR)
  : join(PROJECT_ROOT, 'profile');

export const VIEWPORT_WIDTH = 1280;
export const VIEWPORT_HEIGHT = 820;

export function detectBrowserBinaries() {
  const candidates = [];
  if (process.env.CHROME_PATH) {
    candidates.push({ kind: 'custom', path: process.env.CHROME_PATH });
  }
  if (process.platform === 'win32') {
    candidates.push(
      { kind: 'chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
      { kind: 'chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
      { kind: 'edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
      { kind: 'edge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' }
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      { kind: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { kind: 'edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' }
    );
  } else {
    candidates.push(
      { kind: 'chrome', path: '/usr/bin/google-chrome' },
      { kind: 'chromium', path: '/usr/bin/chromium' },
      { kind: 'chromium', path: '/usr/bin/chromium-browser' },
      { kind: 'edge', path: '/usr/bin/microsoft-edge' }
    );
  }
  return candidates.filter(c => existsSync(c.path));
}

class CdpSession extends EventEmitter {
  constructor(wsUrl) {
    super();
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolveConnect, rejectConnect) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        rejectConnect(new Error('CDP WebSocket connect timeout'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolveConnect();
      });

      ws.addEventListener('error', err => {
        clearTimeout(timer);
        if (this.pending.size === 0 && ws.readyState !== WebSocket.OPEN) {
          rejectConnect(new Error(err?.message || 'CDP WebSocket error'));
        }
      });

      ws.addEventListener('message', ev => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        } catch {
          return;
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result || {});
          }
        } else if (msg.method) {
          this.emit(msg.method, msg.params || {});
        }
      });

      ws.addEventListener('close', () => {
        this.closed = true;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('CDP session closed'));
        }
        this.pending.clear();
        this.emit('close');
      });
    });
  }

  call(method, params = {}, timeoutMs = 15000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP session not connected'));
    }
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        rejectCall(err);
      }
    });
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}

export class EmbeddedBrowserManager extends EventEmitter {
  constructor({ profileDir = DEFAULT_PROFILE_DIR } = {}) {
    super();
    this.profileDir = profileDir;
    this.proc = null;
    this.cdpPort = 0;
    this.browserWsUrl = '';
    this.engineKind = '';
    this.enginePath = '';
    this.activeTargetId = '';
    this.session = null;
    this.screencastRunning = false;
    this.streamSubscriberCount = 0;
    this.lastFrame = null;
    this.startingPromise = null;
    this.viewport = { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT };
  }

  getStatus() {
    return {
      running: Boolean(this.cdpPort > 0),
      pid: this.proc?.pid || 0,
      cdpPort: this.cdpPort,
      engineKind: this.engineKind,
      activeTargetId: this.activeTargetId,
      screencastRunning: this.screencastRunning,
      viewport: this.viewport,
      availableEngines: detectBrowserBinaries().map(b => b.kind)
    };
  }

  async ensureStarted(preferredKind = '') {
    if (this.cdpPort > 0) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.cdpPort}/json/version`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) return this.getStatus();
      } catch {
        await this.stop();
      }
    }
    if (this.startingPromise) return this.startingPromise;
    this.startingPromise = this._launchWithFallback(preferredKind).finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  async _launchWithFallback(preferredKind = '') {
    const binaries = detectBrowserBinaries();
    if (binaries.length === 0) {
      throw new Error('No Chromium binary found. Set CHROME_PATH to a Chrome/Edge/Chromium executable.');
    }
    const ordered = preferredKind
      ? [...binaries.filter(b => b.kind === preferredKind), ...binaries.filter(b => b.kind !== preferredKind)]
      : binaries;

    mkdirSync(this.profileDir, { recursive: true });
    let lastError = null;
    for (const bin of ordered) {
      try {
        await this._spawnSingle(bin);
        const tabs = await this.listTabs();
        if (tabs.length === 0) {
          await this.newTab('about:blank');
        } else {
          await this.selectTab(tabs[0].id);
        }
        this.emit('status', this.getStatus());
        return this.getStatus();
      } catch (err) {
        lastError = err;
        await this.stop();
      }
    }
    throw lastError || new Error('Failed to start headless Chromium');
  }

  async _spawnSingle(bin) {
    const activePortFile = join(this.profileDir, 'DevToolsActivePort');
    try { rmSync(activePortFile, { force: true }); } catch {}

    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${this.profileDir}`,
      `--window-size=${this.viewport.width},${this.viewport.height}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      '--disable-infobars',
      '--disable-features=Translate,OptimizationHints',
      '--mute-audio',
      'about:blank'
    ];

    const proc = spawn(bin.path, args, {
      cwd: dirname(bin.path),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    this.proc = proc;
    this.engineKind = bin.kind;
    this.enginePath = bin.path;

    let stderrBuf = '';
    let detectedPort = 0;

    proc.stderr.on('data', chunk => {
      const s = chunk.toString('utf8');
      stderrBuf += s;
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-4096);
      const m = s.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) detectedPort = Number(m[1]);
    });

    proc.once('exit', code => {
      if (this.proc === proc && code !== 0 && this.cdpPort === 0) {
        this.proc = null;
        this.screencastRunning = false;
        this.session?.close();
        this.session = null;
        this.emit('status', this.getStatus());
      } else if (this.proc === proc && this.cdpPort === 0) {
        // Wrapper stub may exit 0 while handing off to a live child listening on DevToolsActivePort.
        this.proc = null;
      }
    });

    const deadline = Date.now() + 12000;
    let exitedZeroAt = 0;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        if (proc.exitCode !== 0) {
          throw new Error(`${bin.kind} exited early (code=${proc.exitCode}): ${stderrBuf.slice(-240)}`);
        }
        if (!exitedZeroAt) exitedZeroAt = Date.now();
      }
      if (!detectedPort && existsSync(activePortFile)) {
        try {
          const firstLine = readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) detectedPort = parsed;
        } catch {}
      }
      if (detectedPort > 0) {
        try {
          const res = await fetch(`http://127.0.0.1:${detectedPort}/json/version`, { signal: AbortSignal.timeout(1000) });
          if (res.ok) {
            const ver = await res.json().catch(() => ({}));
            this.cdpPort = detectedPort;
            this.browserWsUrl = ver.webSocketDebuggerUrl || '';
            return;
          }
        } catch {}
      }
      if (exitedZeroAt && Date.now() - exitedZeroAt > 3500 && !detectedPort) {
        throw new Error(`${bin.kind} exited early (code=0) without opening CDP port: ${stderrBuf.slice(-240)}`);
      }
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for ${bin.kind} CDP port: ${stderrBuf.slice(-240)}`);
  }

  async stop() {
    this.screencastRunning = false;
    this.lastFrame = null;
    try { this.session?.close(); } catch {}
    this.session = null;
    const browserWsUrl = this.browserWsUrl;
    const proc = this.proc;
    this.browserWsUrl = '';
    this.proc = null;
    this.cdpPort = 0;
    this.activeTargetId = '';
    if (browserWsUrl) {
      // Gracefully close detached Chromium even if the launcher stub already exited 0.
      try {
        const bs = new CdpSession(browserWsUrl);
        await bs.connect(1500);
        await bs.call('Browser.close', {}, 1500).catch(() => {});
        bs.close();
      } catch {}
    }
    if (proc && proc.pid) {
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 5000
          });
        } else {
          proc.kill('SIGTERM');
        }
      } catch {}
    }
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async listTabs() {
    if (!this.cdpPort) return [];
    const res = await fetch(`http://127.0.0.1:${this.cdpPort}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const targets = await res.json();
    return targets
      .filter(t => t && t.type === 'page' && t.webSocketDebuggerUrl)
      .map(t => ({
        id: t.id,
        title: t.title || 'New Tab',
        url: t.url || 'about:blank',
        wsUrl: t.webSocketDebuggerUrl,
        active: t.id === this.activeTargetId
      }));
  }

  async selectTab(targetId) {
    await this.ensureStarted();
    const tabs = await this.listTabs();
    const target = tabs.find(t => t.id === targetId) || tabs[0];
    if (!target) return this.newTab('about:blank');
    if (this.activeTargetId === target.id && this.session && !this.session.closed) {
      if (this.streamSubscriberCount > 0 && !this.screencastRunning) {
        await this._startScreencast();
      }
      return target;
    }

    await this._detachSession();
    this.activeTargetId = target.id;
    try {
      await fetch(`http://127.0.0.1:${this.cdpPort}/json/activate/${target.id}`, { signal: AbortSignal.timeout(2000) });
    } catch {}

    const session = new CdpSession(target.wsUrl);
    await session.connect();
    this.session = session;

    session.on('Page.screencastFrame', async params => {
      try {
        await session.call('Page.screencastFrameAck', { sessionId: params.sessionId });
      } catch {}
      const frame = {
        targetId: target.id,
        data: params.data,
        metadata: params.metadata || {},
        ts: Date.now()
      };
      this.lastFrame = frame;
      this.emit('frame', frame);
    });

    session.on('Page.frameNavigated', () => { void this._emitTabs(); });
    session.on('Page.loadEventFired', () => { void this._emitTabs(); });
    session.on('close', () => {
      if (this.session === session) {
        this.session = null;
        this.screencastRunning = false;
      }
    });

    await session.call('Page.enable');
    await session.call('Runtime.enable');
    await session.call('Emulation.setDeviceMetricsOverride', {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: 1,
      mobile: false
    });

    if (this.streamSubscriberCount > 0) {
      await this._startScreencast();
    }
    await this._emitTabs();
    return target;
  }

  async _detachSession() {
    if (!this.session) return;
    if (this.screencastRunning) {
      try { await this.session.call('Page.stopScreencast'); } catch {}
    }
    this.screencastRunning = false;
    this.session.close();
    this.session = null;
  }

  async _startScreencast() {
    if (!this.session || this.session.closed || this.screencastRunning) return;
    this.screencastRunning = true;
    try {
      await this.session.call('Page.startScreencast', {
        format: 'jpeg',
        quality: 72,
        maxWidth: this.viewport.width,
        maxHeight: this.viewport.height,
        everyNthFrame: 1
      });
    } catch {
      this.screencastRunning = false;
    }
  }

  async _stopScreencast() {
    if (!this.session || this.session.closed || !this.screencastRunning) return;
    this.screencastRunning = false;
    try { await this.session.call('Page.stopScreencast'); } catch {}
  }

  async setStreamSubscribers(count) {
    this.streamSubscriberCount = Math.max(0, count);
    if (this.streamSubscriberCount > 0 && this.session && !this.session.closed) {
      await this._startScreencast();
      if (!this.lastFrame) {
        void this.captureStillFrame().catch(() => {});
      }
    } else if (this.streamSubscriberCount === 0 && this.screencastRunning) {
      await this._stopScreencast();
    }
  }

  async captureStillFrame() {
    await this.ensureActiveSession();
    const res = await this.session.call('Page.captureScreenshot', { format: 'jpeg', quality: 75 });
    const frame = {
      targetId: this.activeTargetId,
      data: res.data,
      metadata: { deviceWidth: this.viewport.width, deviceHeight: this.viewport.height },
      ts: Date.now()
    };
    this.lastFrame = frame;
    this.emit('frame', frame);
    return frame;
  }

  async ensureActiveSession() {
    await this.ensureStarted();
    if (!this.session || this.session.closed) {
      const tabs = await this.listTabs();
      if (tabs.length > 0) {
        await this.selectTab(this.activeTargetId || tabs[0].id);
      } else {
        await this.newTab('about:blank');
      }
    }
    return this.session;
  }

  async _emitTabs() {
    try {
      this.emit('tabs', await this.listTabs());
    } catch {}
  }

  normalizeUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return 'about:blank';
    if (/^(https?|about|file|data):/i.test(s)) return s;
    if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}([:/?#]|$)/.test(s) || /^localhost([:/]|$)/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}/.test(s)) {
      return 'https://' + s;
    }
    return 'https://www.bing.com/search?q=' + encodeURIComponent(s);
  }

  async newTab(url = 'about:blank') {
    await this.ensureStarted();
    const targetUrl = this.normalizeUrl(url);
    const res = await fetch(`http://127.0.0.1:${this.cdpPort}/json/new?${encodeURIComponent(targetUrl)}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`Failed to open new tab: HTTP ${res.status}`);
    const created = await res.json();
    await this.selectTab(created.id);
    if (targetUrl !== 'about:blank') {
      await new Promise(r => setTimeout(r, 300));
      void this.captureStillFrame().catch(() => {});
    }
    return { id: created.id, url: targetUrl };
  }

  async closeTab(targetId) {
    if (!this.cdpPort) return { ok: true };
    const id = targetId || this.activeTargetId;
    if (!id) return { ok: true };
    if (id === this.activeTargetId) {
      await this._detachSession();
      this.activeTargetId = '';
    }
    await fetch(`http://127.0.0.1:${this.cdpPort}/json/close/${id}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
    await new Promise(r => setTimeout(r, 150));
    const tabs = await this.listTabs();
    if (tabs.length > 0 && !this.activeTargetId) {
      await this.selectTab(tabs[0].id);
    } else if (tabs.length === 0) {
      await this.newTab('about:blank');
    }
    await this._emitTabs();
    return { ok: true, tabs: await this.listTabs() };
  }

  async navigate(rawUrl, { newTab = false } = {}) {
    const url = this.normalizeUrl(rawUrl);
    if (newTab) {
      await this.newTab(url);
    } else {
      const session = await this.ensureActiveSession();
      await session.call('Page.navigate', { url });
    }
    await this.waitForStable(2500);
    await this._emitTabs();
    void this.captureStillFrame().catch(() => {});
    return this.getPageSummary();
  }

  async goHistory(delta) {
    const session = await this.ensureActiveSession();
    const hist = await session.call('Page.getNavigationHistory');
    const nextIdx = hist.currentIndex + delta;
    if (nextIdx >= 0 && nextIdx < hist.entries.length) {
      await session.call('Page.navigateToHistoryEntry', { entryId: hist.entries[nextIdx].id });
      await this.waitForStable(1500);
      await this._emitTabs();
      void this.captureStillFrame().catch(() => {});
      return { ok: true, url: hist.entries[nextIdx].url };
    }
    return { ok: false, reason: 'no-history' };
  }

  async reload(ignoreCache = false) {
    const session = await this.ensureActiveSession();
    await session.call('Page.reload', { ignoreCache });
    await this.waitForStable(2000);
    await this._emitTabs();
    void this.captureStillFrame().catch(() => {});
    return this.getPageSummary();
  }

  async waitForStable(maxMs = 2000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      try {
        const rs = await this.evaluate('document.readyState');
        if (rs === 'complete' || rs === 'interactive') {
          await new Promise(r => setTimeout(r, 200));
          return;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 120));
    }
  }

  async dispatchMouse({ type, x, y, button = 'left', clickCount = 1, deltaX = 0, deltaY = 0 }) {
    const session = await this.ensureActiveSession();
    const cx = Math.max(0, Math.min(this.viewport.width, Math.round(Number(x) || 0)));
    const cy = Math.max(0, Math.min(this.viewport.height, Math.round(Number(y) || 0)));
    if (type === 'click') {
      await session.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
      await session.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button, clickCount });
      await session.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button, clickCount });
    } else if (type === 'mouseWheel') {
      await session.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: Number(deltaX) || 0, deltaY: Number(deltaY) || 0 });
    } else {
      await session.call('Input.dispatchMouseEvent', { type, x: cx, y: cy, button, clickCount });
    }
    return { ok: true, x: cx, y: cy };
  }

  async dispatchKey({ type = 'press', key = '', code = '', text = '', modifiers = 0 }) {
    const session = await this.ensureActiveSession();
    if (type === 'insertText' && text) {
      await session.call('Input.insertText', { text: String(text) });
      return { ok: true };
    }
    const keyDefs = {
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
      Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
      Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
      Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }
    };
    const def = keyDefs[key] || {
      key: key || text || '',
      code: code || '',
      text: text || (key && key.length === 1 ? key : undefined)
    };
    if (type === 'press') {
      await session.call('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, ...def });
      await session.call('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode });
    } else {
      await session.call('Input.dispatchKeyEvent', { type, modifiers, ...def });
    }
    return { ok: true };
  }

  async evaluate(expression) {
    const session = await this.ensureActiveSession();
    const res = await session.call('Runtime.evaluate', {
      expression: String(expression),
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation error');
    }
    return res.result?.value;
  }

  async clickElement({ selector, x, y }) {
    if (selector) {
      const point = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName, text: (el.innerText || el.value || '').trim().slice(0, 60) };
      })()`);
      if (!point) throw new Error(`Element not found: ${selector}`);
      await this.dispatchMouse({ type: 'click', x: point.x, y: point.y });
      await new Promise(r => setTimeout(r, 150));
      void this.captureStillFrame().catch(() => {});
      return { ok: true, clicked: point };
    }
    const res = await this.dispatchMouse({ type: 'click', x, y });
    await new Promise(r => setTimeout(r, 150));
    void this.captureStillFrame().catch(() => {});
    return res;
  }

  async typeInto({ selector, text, clear = false, submit = false }) {
    const session = await this.ensureActiveSession();
    if (selector) {
      const ok = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus();
        if (${Boolean(clear)} && 'value' in el) {
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return true;
      })()`);
      if (!ok) throw new Error(`Input element not found: ${selector}`);
    }
    if (text) {
      await session.call('Input.insertText', { text: String(text) });
    }
    if (submit) {
      await this.dispatchKey({ type: 'press', key: 'Enter' });
      await new Promise(r => setTimeout(r, 200));
    }
    void this.captureStillFrame().catch(() => {});
    return { ok: true, length: String(text || '').length, submitted: Boolean(submit) };
  }

  async getPageSummary(maxTextChars = 4000, maxElements = 40) {
    return this.evaluate(`(() => {
      const text = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, ${Number(maxTextChars) || 4000});
      const nodes = Array.from(document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="link"]'));
      const elements = [];
      for (const el of nodes) {
        if (elements.length >= ${Number(maxElements) || 40}) break;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
        elements.push({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || undefined,
          id: el.id || undefined,
          label,
          href: el.tagName === 'A' ? (el.href || '').slice(0, 120) : undefined,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2)
        });
      }
      return {
        title: document.title || '',
        url: location.href,
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.round(document.documentElement.scrollHeight),
        text,
        elements
      };
    })()`);
  }
}
