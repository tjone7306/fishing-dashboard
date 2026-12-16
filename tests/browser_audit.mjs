#!/usr/bin/env node
// Mobile layout / accessibility measurements in headless Chrome. Optional helper (needs Google Chrome
// installed; no npm packages). Not part of the unittest suite, which is static and needs no browser.
//
//   node tests/browser_audit.mjs                       # default pages at 320, 375 and 430 px
//   node tests/browser_audit.mjs --shots /tmp/shots    # also save full-page PNGs
//   node tests/browser_audit.mjs --pages /,/lake/az/roosevelt/ --widths 320
//   node tests/browser_audit.mjs --json out.json
//   --reduced-motion   emulate prefers-reduced-motion (stable screenshots for before/after comparison)
//
// Serves the repo root from a local static server and loads each page at each width with every
// <details> opened. Reports, per page and width:
//   overflow   elements wider than the viewport (horizontal scrolling)
//   tap        links / buttons / summaries smaller than 44 x 44 CSS px (and how many are under 24)
//   small      visible text under 12 px
//   contrast   text under WCAG AA contrast (4.5:1, or 3:1 for large text) on a solid background
// Network: only the local server and the static hosts in ALLOW are reachable, so the pageview
// beacons and third-party APIs are never contacted.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { launchChrome, CHROME_PATH } from './lib/headless-chrome.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = CHROME_PATH; // CHROME / CHROME_BIN env override; see tests/lib/headless-chrome.mjs
const ALLOW = ['127.0.0.1', 'tjone7306.github.io', 'unpkg.com'];
const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : dflt; };
const PAGES = arg('pages', '/,/lake/az/,/lake/az/roosevelt/,/lake/az/alamo/,/lake/az/canyon/,/lake/az/lake-pleasant/,/privacy/,/add-to-home/,/widgets/').split(',');
const WIDTHS = arg('widths', '320,375,430').split(',').map(Number);
const SHOTS = arg('shots', null);
const JSON_OUT = arg('json', null);
const PORT = Number(arg('port', 8791)), DBG = Number(arg('debug-port', 9377));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const IN_PAGE = `(() => {
  document.querySelectorAll('details').forEach(d => { d.open = true; });
  const vw = document.documentElement.clientWidth;
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05; };
  const name = el => { let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id;
    const c = (el.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.'); if (c) s += '.' + c;
    const t = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 32); return t ? s + ' "' + t + '"' : s; };
  const out = { vw, scrollWidth: document.documentElement.scrollWidth, overflow: [], tap: [], tapUnder24: 0, small: [], contrast: [] };
  for (const el of document.body.querySelectorAll('*')) {
    if (!vis(el) || el.closest('svg') && el.tagName !== 'svg') continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1 || r.left < -1) {
      // ignore children of an element that scrolls or clips horizontally on purpose
      let p = el.parentElement, clipped = false;
      while (p && p !== document.body) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') { clipped = true; break; } p = p.parentElement; }
      if (!clipped) out.overflow.push(name(el) + ' [' + Math.round(r.left) + '..' + Math.round(r.right) + ']');
    }
  }
  const seen = new Set();
  for (const el of document.querySelectorAll('a[href],button,summary,select,input:not([type=hidden]),[role=button],[tabindex]:not([tabindex="-1"])')) {
    if (!vis(el) || el.disabled) continue;
    const r = el.getBoundingClientRect();
    const inline = el.tagName === 'A' && getComputedStyle(el).display === 'inline' && el.parentElement &&
      (el.parentElement.textContent || '').trim().length > (el.textContent || '').trim().length + 25;
    if (inline) continue;                    // links inside a sentence are exempt (WCAG 2.5.8 inline exception)
    if (r.width < 43.5 || r.height < 43.5) {
      const k = name(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
      if (!seen.has(k)) { seen.add(k); out.tap.push(k); }
      if (r.width < 24 || r.height < 24) out.tapUnder24++;
    }
  }
  const lum = c => { const a = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
  const parse = s => { const m = s.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,/]+/).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])).concat([1]);
  const bgOf = el => { const stack = []; let p = el;
    while (p && p.nodeType === 1) { const s = getComputedStyle(p); if (s.backgroundImage !== 'none') return null;
      const c = parse(s.backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] >= 0.999) break; } p = p.parentElement; }
    let base = [10, 20, 32, 1]; for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base); return base; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seenS = new Set(), seenC = new Set();
  while (walker.nextNode()) {
    const n = walker.currentNode, el = n.parentElement;
    if (!el || !n.nodeValue.trim() || !vis(el) || el.closest('svg,script,style,noscript')) continue;
    const s = getComputedStyle(el), fs = parseFloat(s.fontSize);
    if (fs < 11.9) { const k = name(el) + ' ' + fs.toFixed(1) + 'px'; if (!seenS.has(k)) { seenS.add(k); out.small.push(k); } }
    const fg0 = parse(s.color), bg = bgOf(el); if (!fg0 || !bg) continue;
    const fg = over(fg0, bg); const l1 = lum(fg), l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const large = fs >= 24 || (fs >= 18.66 && +s.fontWeight >= 700);
    if (ratio < (large ? 3 : 4.5)) { const k = name(el) + ' ' + ratio.toFixed(2) + ':1'; if (!seenC.has(k)) { seenC.add(k); out.contrast.push(k); } }
  }
  return JSON.stringify(out);
})()`;

class CDP {
  constructor(url) { this.id = 0; this.wait = new Map(); this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && this.wait.has(m.id)) { const [res, rej] = this.wait.get(m.id); this.wait.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.wait.set(id, [res, rej])); }
  close() { this.ws.close(); }
}

const profile = resolve(tmpdir(), 'b4u-browser-audit-' + process.pid);
const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
// launchChrome: own process group, no code_sign_clone, graceful close + per-run clone sweep,
// and exit/signal handlers so an aborted run leaves nothing behind.
const chrome = launchChrome(['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, '--no-first-run',
  '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-background-networking',
  `--host-resolver-rules=MAP * ~NOTFOUND, ${ALLOW.map(h => 'EXCLUDE ' + h).join(', ')}`, 'about:blank'], { chrome: CHROME });
const cleanup = () => { try { server.kill(); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);

async function main() {
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${DBG}/json/version`); break; } catch { await sleep(200); } }
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const report = [];
  for (const page of PAGES) for (const width of WIDTHS) {
    const t = await (await fetch(`http://127.0.0.1:${DBG}/json/new?about:blank`, { method: 'PUT' })).json();
    const c = new CDP(t.webSocketDebuggerUrl); await c.ready;
    await c.send('Page.enable'); await c.send('Runtime.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width, height: 780, deviceScaleFactor: 2, mobile: true });
    if (process.argv.includes('--reduced-motion')) await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await c.send('Emulation.setGeolocationOverride', {});          // "position unavailable": no prompt, no location
    await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT}${page}` });
    await sleep(3500);
    const r = await c.send('Runtime.evaluate', { expression: IN_PAGE, returnByValue: true });
    const res = JSON.parse(r.result.value);
    report.push({ page, width, ...res });
    if (SHOTS) {
      await sleep(300);
      const shot = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      writeFileSync(resolve(SHOTS, `${page.replace(/\W+/g, '_') || 'home'}-${width}.png`), Buffer.from(shot.data, 'base64'));
    }
    c.close();
    await fetch(`http://127.0.0.1:${DBG}/json/close/${t.id}`).catch(() => {});
  }
  let tot = { overflow: 0, tap: 0, tapUnder24: 0, small: 0, contrast: 0 };
  for (const r of report) {
    console.log(`\n${r.page} @ ${r.width}px  scrollWidth=${r.scrollWidth}  overflow=${r.overflow.length} tap<44=${r.tap.length} (tap<24=${r.tapUnder24}) small=${r.small.length} contrast=${r.contrast.length}`);
    for (const k of ['overflow', 'tap', 'small', 'contrast']) { tot[k] += r[k].length; for (const x of r[k].slice(0, 40)) console.log(`   ${k}: ${x}`); }
    tot.tapUnder24 += r.tapUnder24;
  }
  console.log('\nTOTAL ' + JSON.stringify(tot));
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ totals: tot, report }, null, 1));
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await chrome.close(); cleanup(); process.exit(); });
