import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
import { EmbeddedBrowserManager, PROJECT_ROOT } from './cdp-browser.mjs';

const RUNTIME_FILE = join(PROJECT_ROOT, 'runtime.json');
const SERVER_INFO = {
  name: 'mcp-cdp-browser',
  version: '1.0.0'
};

let fallbackBrowser = null;

function readLiveSidecar() {
  try {
    if (!existsSync(RUNTIME_FILE)) return null;
    const rt = JSON.parse(readFileSync(RUNTIME_FILE, 'utf8'));
    if (!rt?.port || !rt?.pid) return null;
    try {
      process.kill(Number(rt.pid), 0);
    } catch (err) {
      if (err?.code !== 'EPERM') return null;
    }
    return rt;
  } catch {
    return null;
  }
}

async function callSidecar(path, method = 'GET', body) {
  const rt = readLiveSidecar();
  if (!rt) return null;
  const headers = { 'Content-Type': 'application/json' };
  if (rt.token) headers['x-browser-token'] = rt.token;
  const res = await fetch(`http://127.0.0.1:${rt.port}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Web server HTTP ${res.status}`);
  return data;
}

function getFallbackBrowser() {
  if (!fallbackBrowser) fallbackBrowser = new EmbeddedBrowserManager();
  return fallbackBrowser;
}

export const TOOLS = [
  {
    name: 'browser_status',
    description: 'Check headless Chromium status, detected engine, and open tabs.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_open',
    description: 'Open or navigate to a URL in the managed headless Chromium session.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL or search query to open.' },
        newTab: { type: 'boolean', description: 'Open in a new tab (default false).' }
      },
      required: ['url']
    }
  },
  {
    name: 'browser_snapshot',
    description: 'Read current page title, URL, visible text summary, and interactive elements with coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        maxText: { type: 'integer', description: 'Max visible text characters (default 4000).' },
        maxElements: { type: 'integer', description: 'Max interactive elements (default 40).' }
      }
    }
  },
  {
    name: 'browser_click',
    description: 'Click an element by CSS selector or viewport (x, y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to click.' },
        x: { type: 'number', description: 'Viewport X coordinate (0-1280) when selector is omitted.' },
        y: { type: 'number', description: 'Viewport Y coordinate (0-820) when selector is omitted.' }
      }
    }
  },
  {
    name: 'browser_type',
    description: 'Type Unicode text into an element or the currently focused control.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector to focus before typing.' },
        text: { type: 'string', description: 'Text to insert.' },
        clear: { type: 'boolean', description: 'Clear existing input value first (default false).' },
        submit: { type: 'boolean', description: 'Press Enter after typing (default false).' }
      },
      required: ['text']
    }
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the active page vertically or horizontally.',
    inputSchema: {
      type: 'object',
      properties: {
        deltaY: { type: 'number', description: 'Vertical scroll delta in pixels (default 500).' },
        deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels (default 0).' }
      }
    }
  },
  {
    name: 'browser_press_key',
    description: 'Send a keyboard key press (Enter, Escape, Tab, Backspace, ArrowDown, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name.' }
      },
      required: ['key']
    }
  },
  {
    name: 'browser_tabs',
    description: 'List, switch to, or close tabs in the browser session.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'select', 'close'], description: 'Tab action (default list).' },
        targetId: { type: 'string', description: 'Tab targetId for select/close.' }
      }
    }
  },
  {
    name: 'browser_back',
    description: 'Navigate back in browser history.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_reload',
    description: 'Reload the active page.',
    inputSchema: {
      type: 'object',
      properties: {
        ignoreCache: { type: 'boolean', description: 'Bypass cache (default false).' }
      }
    }
  },
  {
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in the active page context and return its serialized value.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate.' }
      },
      required: ['expression']
    }
  }
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleToolCall(name, args = {}) {
  const sidecarAvailable = Boolean(readLiveSidecar());
  if (sidecarAvailable) {
    switch (name) {
      case 'browser_status': return callSidecar('/api/status');
      case 'browser_open': return callSidecar('/api/navigate', 'POST', { url: args.url, newTab: Boolean(args.newTab) });
      case 'browser_snapshot': return callSidecar(`/api/snapshot?maxText=${Number(args.maxText || 4000)}&maxElements=${Number(args.maxElements || 40)}`);
      case 'browser_click': return callSidecar('/api/click', 'POST', { selector: args.selector, x: args.x, y: args.y });
      case 'browser_type': return callSidecar('/api/type', 'POST', { selector: args.selector, text: args.text, clear: Boolean(args.clear), submit: Boolean(args.submit) });
      case 'browser_scroll': return callSidecar('/api/scroll', 'POST', { deltaY: args.deltaY ?? 500, deltaX: args.deltaX ?? 0 });
      case 'browser_press_key': return callSidecar('/api/input/key', 'POST', { type: 'press', key: args.key });
      case 'browser_tabs': {
        const act = args.action || 'list';
        if (act === 'select') return callSidecar('/api/tabs/select', 'POST', { targetId: args.targetId });
        if (act === 'close') return callSidecar('/api/tabs/close', 'POST', { targetId: args.targetId });
        return callSidecar('/api/tabs');
      }
      case 'browser_back': return callSidecar('/api/history', 'POST', { delta: -1 });
      case 'browser_reload': return callSidecar('/api/reload', 'POST', { ignoreCache: Boolean(args.ignoreCache) });
      case 'browser_eval': return callSidecar('/api/eval', 'POST', { expression: args.expression });
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  const b = getFallbackBrowser();
  switch (name) {
    case 'browser_status':
      return { ...b.getStatus(), tabs: b.cdpPort ? await b.listTabs() : [], mode: 'standalone' };
    case 'browser_open':
      return { ok: true, summary: await b.navigate(args.url, { newTab: Boolean(args.newTab) }), tabs: await b.listTabs() };
    case 'browser_snapshot':
      return { ok: true, ...(await b.getPageSummary(args.maxText || 4000, args.maxElements || 40)) };
    case 'browser_click':
      return b.clickElement({ selector: args.selector, x: args.x, y: args.y });
    case 'browser_type':
      return b.typeInto({ selector: args.selector, text: args.text, clear: Boolean(args.clear), submit: Boolean(args.submit) });
    case 'browser_scroll':
      await b.dispatchMouse({ type: 'mouseWheel', x: 640, y: 410, deltaX: Number(args.deltaX || 0), deltaY: Number(args.deltaY ?? 500) });
      return { ok: true };
    case 'browser_press_key':
      return b.dispatchKey({ type: 'press', key: args.key });
    case 'browser_tabs': {
      const act = args.action || 'list';
      if (act === 'select') return { ok: true, selected: await b.selectTab(args.targetId), tabs: await b.listTabs() };
      if (act === 'close') return b.closeTab(args.targetId);
      return { ok: true, tabs: await b.listTabs() };
    }
    case 'browser_back':
      return b.goHistory(-1);
    case 'browser_reload':
      return { ok: true, summary: await b.reload(Boolean(args.ignoreCache)) };
    case 'browser_eval':
      return { ok: true, value: await b.evaluate(args.expression || '') };
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let closing = false;
async function cleanupAndExit(code = 0) {
  if (closing) return;
  closing = true;
  if (fallbackBrowser) await fallbackBrowser.stop().catch(() => {});
  process.exit(code);
}
rl.on('close', () => { void cleanupAndExit(0); });
rl.on('line', async line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = req;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (id === undefined || id === null) return;
  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const data = await handleToolCall(params?.name, params?.arguments || {});
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
      });
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    return send({
      jsonrpc: '2.0',
      id,
      result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] }
    });
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { void cleanupAndExit(0); });
}
