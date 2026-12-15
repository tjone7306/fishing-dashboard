// Shared headless-Chrome harness for the walkthrough e2e checks and screenshots
// (tests/walkthrough_e2e.mjs, tests/walkthrough_shots.mjs). No npm packages; needs Google Chrome.
//
// - Serves the repo root from an in-process static server on 127.0.0.1 and applies the SAME hook
//   strings as scripts/walkthrough_hook.py to the HTML pages in memory (mode on / preview / off), so
//   no file in the repo is modified and no _site copy is needed.
// - Can serve the two config modules with flags overridden in memory (e.g. WALKTHROUGH: true).
// - Chrome runs headless with its own throwaway profile; only 127.0.0.1 resolves, so no beacon,
//   Worker, font or third-party request ever leaves the machine. Never touches a visible Chrome.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json', '.gpx': 'application/gpx+xml', '.txt': 'text/plain', '.xml': 'application/xml', '.webp': 'image/webp' };

export function hookStrings() {
  const py = `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('wh',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
print(json.dumps(m.HOOKS))`;
  return JSON.parse(execFileSync('python3', ['-c', py, join(ROOT, 'scripts', 'walkthrough_hook.py')], { encoding: 'utf8' }));
}

const HOOK_PAGE = /^\/(index\.html)?$|^\/lake\/az\/([a-z-]+\/)?(index\.html)?$/;
const setFlag = (text, name, value) => text.replace(new RegExp('^(\\s*' + name + '\\s*:\\s*)\\w+(\\s*,)', 'm'), (_, a, b) => a + value + b);

// state.mode: 'on' | 'preview' | 'off'; state.wtFlags / state.paidFlags: { NAME: true|false } overrides.
export function startServer(port, state) {
  const hooks = hookStrings();
  const log = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = decodeURIComponent(u.pathname);
    log.push(p);
    let f = normalize(join(ROOT, p));
    if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    let body = readFileSync(f);
    const ext = extname(f);
    if (ext === '.html' && HOOK_PAGE.test(p) && state.mode !== 'off') {
      const html = body.toString('utf8'); const i = html.lastIndexOf('</body>');
      body = Buffer.from(i < 0 ? html : html.slice(0, i) + hooks[state.mode] + '\n' + html.slice(i));
    }
    if (p === '/walkthrough/walkthrough-config.js' || p === '/paid/js/paid-config.js') {
      let t = body.toString('utf8');
      const o = p.startsWith('/walkthrough/') ? state.wtFlags : state.paidFlags;
      for (const [k, v] of Object.entries(o || {})) t = setFlag(t, k, String(v));
      body = Buffer.from(t);
    }
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  });
  return new Promise(ok => server.listen(port, '127.0.0.1', () => ok({ server, log, origin: `http://127.0.0.1:${port}` })));
}

class CDP {
  constructor(url) { this.id = 0; this.wait = new Map(); this.handlers = []; this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = ev => { const m = JSON.parse(ev.data);
      if (m.id && this.wait.has(m.id)) { const [res, rej] = this.wait.get(m.id); this.wait.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
      else if (m.method) for (const h of this.handlers) h(m); }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.wait.set(id, [res, rej])); }
  on(fn) { this.handlers.push(fn); }
  close() { this.ws.close(); }
}

export async function launchChrome(debugPort) {
  const profile = resolve(tmpdir(), 'b4u-walkthrough-chrome-' + process.pid);
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  const kill = () => { try { chrome.kill(); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
  process.on('exit', kill);
  let up = false;
  for (let i = 0; i < 75; i++) { try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); up = true; break; } catch { await sleep(200); } }
  if (!up) { kill(); throw new Error('headless Chrome did not start'); }
  return { kill, debugPort };
}

// A fresh tab in its own incognito-like browser context (own localStorage), so runs never share state.
export async function newPage(chrome, { width = 375, height = 780, dark = true, reducedMotion = true, mobile = width < 800, scale = 2, mocks = [] } = {}) {
  const ver = await (await fetch(`http://127.0.0.1:${chrome.debugPort}/json/version`)).json();
  const browser = new CDP(ver.webSocketDebuggerUrl); await browser.ready;
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const list = await (await fetch(`http://127.0.0.1:${chrome.debugPort}/json/list`)).json();
  const c = new CDP(list.find(t => t.id === targetId).webSocketDebuggerUrl); await c.ready;
  await c.send('Page.enable'); await c.send('Runtime.enable'); await c.send('Network.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
  await c.send('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' },
    { name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' }] });
  await c.send('Emulation.setGeolocationOverride', {});
  const requests = []; const errors = [];
  c.on(m => {
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  });
  // Optional canned answers for cross-origin API calls (the angler-count Worker), so the real UI can render
  // without any live request: mocks = [{ match: /regex/, body: {...}, status: 200 }]. Unmatched = untouched.
  if (mocks.length) {
    await c.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
    c.on(m => {
      if (m.method !== 'Fetch.requestPaused') return;
      const hit = mocks.find(k => k.match.test(m.params.request.url));
      if (!hit) return void c.send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {});
      if (m.params.request.method === 'OPTIONS') return void c.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 204,
        responseHeaders: [{ name: 'access-control-allow-origin', value: '*' }, { name: 'access-control-allow-headers', value: '*' }, { name: 'access-control-allow-methods', value: '*' }] }).catch(() => {});
      c.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: hit.status || 200,
        responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'access-control-allow-origin', value: '*' }],
        body: Buffer.from(JSON.stringify(hit.body)).toString('base64') }).catch(() => {});
    });
  }
  const page = {
    c, requests, errors,
    async goto(url, wait = 2600) { requests.length = 0; await c.send('Page.navigate', { url }); await sleep(wait); },
    async eval(expr) {
      const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n' + expr);
      return r.result.value;
    },
    async key(key, code = key, extra = {}) {
      const vk = { Escape: 27, Tab: 9, Enter: 13, ArrowRight: 39, ArrowLeft: 37 }[key] || 0;
      for (const type of ['keyDown', 'keyUp']) await c.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, ...extra });
      await sleep(120);
    },
    async click(x, y) {
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await sleep(150);
    },
    async shot(file) {
      mkdirSync(dirname(file), { recursive: true });
      const s = await c.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(s.data, 'base64'));
    },
    async media({ dark, reducedMotion = true }) {
      await c.send('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' },
        { name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' }] });
    },
    async resize(width, height) { await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: width < 800 }); await sleep(250); },
    async close() { c.close(); await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {}); browser.close(); },
  };
  return page;
}
