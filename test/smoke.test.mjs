import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = join(__dirname, '..', 'src', 'mcp-server.mjs');

function startMcp(extraEnv = {}) {
  const proc = spawn(process.execPath, [MCP_SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv }
  });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', line => {
    const msg = JSON.parse(line);
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, 20000);
    pending.set(id, msg => {
      clearTimeout(timer);
      resolve(msg);
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const close = () => new Promise(resolve => {
    const timer = setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGTERM');
      resolve();
    }, 6000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.stdin.end(); } catch {}
  });
  return { proc, rpc, close };
}

test('MCP initialize + tools/list + browser_status + navigate data URL', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'mcp-cdp-smoke-'));
  const mcp = startMcp({ BROWSER_PROFILE_DIR: profileDir });
  try {
    const init = await mcp.rpc('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'mcp-cdp-browser');

    const list = await mcp.rpc('tools/list');
    assert.equal(list.result.tools.length, 11);
    const names = list.result.tools.map(t => t.name);
    assert.ok(names.includes('browser_open'));
    assert.ok(names.includes('browser_snapshot'));

    const statusRes = await mcp.rpc('tools/call', { name: 'browser_status', arguments: {} });
    assert.ok(!statusRes.result.isError);
    const status = JSON.parse(statusRes.result.content[0].text);
    assert.equal(status.mode, 'standalone');

    // Run live headless navigation check when a Chromium binary is installed.
    if (Array.isArray(status.availableEngines) && status.availableEngines.length > 0) {
      const openRes = await mcp.rpc('tools/call', {
        name: 'browser_open',
        arguments: { url: 'data:text/html,<title>Smoke</title><button id="b">Hello</button>' }
      });
      assert.ok(!openRes.result.isError, openRes.result.content[0].text);
      const opened = JSON.parse(openRes.result.content[0].text);
      assert.equal(opened.summary.title, 'Smoke');
      assert.equal(opened.summary.elements[0].id, 'b');
    }
  } finally {
    await mcp.close();
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      // Windows Chromium helper processes may release profile locks slightly after exit.
    }
  }
});
