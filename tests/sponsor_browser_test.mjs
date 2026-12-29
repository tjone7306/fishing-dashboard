#!/usr/bin/env node
// Footer sponsor pill in headless Chrome (needs Google Chrome; no npm packages).
//   node --experimental-websocket tests/sponsor_browser_test.mjs [--shots <dir>]
// (Node 22+ needs no flag.) Serves the repo from a local server whose /sponsors.json can be made to
// change, 404 or be invalid. Chrome can reach only that server.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DBG = 9337;
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.css': 'text/css' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let mode = 'file';   // what /sponsors.json answers: file | changed | missing | garbage | badfields
const requests = [];
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  requests.push(path);
  if (path === '/sw.js') { res.writeHead(404); return res.end(); }   // no service worker caching between cases
  if (path === '/sponsors.json' && mode !== 'file') {
    if (mode === 'missing') { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    if (mode === 'garbage') return res.end('<html>oops');
    const doc = JSON.parse(await readFile(resolve(ROOT, 'sponsors.json'), 'utf8'));
    if (mode === 'badfields') doc.sponsors.forEach(s => { s.appStoreUrl = 'javascript:alert(1)'; s.name = 'BAD'; });
    if (mode === 'changed') doc.sponsors[0].tagline = 'Changed remotely.';
    const keys = ['accent', 'gradientStart', 'gradientEnd'], first = doc.sponsors[0];
    if (mode === 'nestedonly') { keys.forEach(k => delete first[k]); first.tagline = 'Nested only.'; }
    if (mode === 'directonly') { delete first.colors; first.tagline = 'Direct only.'; }
    if (mode === 'directwins') { keys.forEach(k => { first[k] = '#3366CC'; }); first.tagline = 'Direct wins.'; }
    if (mode === 'noshort') doc.sponsors.forEach(s => { delete s.displayName; delete s.shortTagline; });
    return res.end(JSON.stringify(doc));
  }
  let file = resolve(ROOT, '.' + path);
  if (file !== ROOT && !file.startsWith(ROOT + sep)) { res.writeHead(403); return res.end(); }
  if (path.endsWith('/')) file = resolve(file, 'index.html');
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});

class CDP {
  constructor(url) { this.id = 0; this.wait = new Map(); this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && this.wait.has(m.id)) { const [res, rej] = this.wait.get(m.id); this.wait.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.wait.set(id, [res, rej])); }
}

let passed = 0, failed = 0;
function check(ok, label) { if (ok) passed++; else { failed++; console.log('FAIL: ' + label); } }

let c, base;
const evaluate = async expression => (await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;

async function load(path, { width = 1280, height = 800, scheme = 'dark', reduced = false, scroll = true } = {}) {
  await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width < 600 });
  await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] });
  await c.send('Page.navigate', { url: 'about:blank' });
  await c.send('Page.navigate', { url: base + path });
  for (let i = 0; i < 80; i++) { await sleep(100); if (await evaluate(`!!document.querySelector('a.b4u-sponsor') && document.readyState === 'complete'`)) break; }
  if (scroll) { await evaluate(`document.querySelector('a.b4u-sponsor')?.scrollIntoView({block:'center'})`); }
  await sleep(900);
}

const PILL = `(() => {
  const all = document.querySelectorAll('a.b4u-sponsor');
  const a = all[0]; if (!a) return { count: 0 };
  const r = a.getBoundingClientRect(), img = a.querySelector('img'), tag = a.querySelector('.b4u-sponsor-tag'), s = getComputedStyle(a);
  const rgb = v => v.match(/[\\d.]+/g).slice(0, 3).map(Number);
  const lum = c => { const x = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * x[0] + 0.7152 * x[1] + 0.0722 * x[2]; };
  // worst case background: the card surface with the strongest sponsor tint over it
  const tint = a.style.background.match(/rgba?\\(([^)]+)\\)/)[1].split(',').map(Number);
  const bg = [19, 32, 46].map((v, i) => v + (tint[i] - v) * 0.14);
  const ratio = sel => { const l1 = lum(rgb(getComputedStyle(a.querySelector(sel)).color)), l2 = lum(bg); return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05); };
  return { count: all.length, id: a.dataset.sponsor, href: a.href, rel: a.rel, text: a.textContent, shown: a.innerText,
    lines: Math.round(tag.getBoundingClientRect().height / parseFloat(getComputedStyle(tag).lineHeight)),
    tagSize: parseFloat(getComputedStyle(tag).fontSize), border: a.style.borderColor,
    inFooter: !!a.closest('footer'), w: r.width, h: r.height, left: r.left, right: r.right, vw: document.documentElement.clientWidth,
    center: r.left + r.width / 2, footerCenter: (() => { const f = a.closest('footer').getBoundingClientRect(); return f.left + f.width / 2; })(),
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    icon: img.naturalWidth, iconW: img.getBoundingClientRect().width, clipped: tag.scrollHeight > tag.clientHeight + 1,
    ratios: ['.b4u-sponsor-name', '.b4u-sponsor-tag', '.b4u-sponsor-label', '.b4u-sponsor-go'].map(ratio),
    radius: s.borderTopLeftRadius, opacity: +s.opacity, transition: s.transitionDuration,
    y: r.top + scrollY, position: s.position };
})()`;

const LL = 'https://apps.apple.com/us/app/limitlock-fish-culling/id6761737681';
const BMS = 'https://apps.apple.com/us/app/live-bms-battery-monitor/id6790271833';
const PAGES = ['/', '/lake/az/', '/lake/az/lake-pleasant/', '/lake/az/roosevelt/', '/lake/az/apache/', '/lake/az/canyon/',
  '/lake/az/saguaro/', '/lake/az/bartlett/', '/lake/az/alamo/', '/add-to-home/', '/widgets/',
  '/privacy/', '/satellite/', '/404.html'];

async function reset() { await evaluate(`localStorage.clear()`); }
// Shows `id` next by marking the other sponsor as the last one seen.
async function next(id) { await evaluate(`localStorage.setItem('b4u.sponsor.last', ${JSON.stringify(id === 'limitlock' ? 'livebms' : 'limitlock')})`); }

async function shot(name, clipHeight) {
  // the real footer in place: a viewport-wide crop around the pill
  const box = JSON.parse(await evaluate(`(() => { const p = document.querySelector('a.b4u-sponsor').getBoundingClientRect(); return JSON.stringify({ y: p.bottom + scrollY, w: document.documentElement.clientWidth }); })()`));
  const y = Math.max(0, box.y - clipHeight + 36);
  const r = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y, width: box.w, height: clipHeight, scale: 1 } });
  writeFileSync(resolve(SHOTS, name), Buffer.from(r.data, 'base64'));
}

async function run() {
  await load('/lake/az/bartlett/'); await reset();

  // rendering and footer-only placement
  for (const width of [320, 375, 1280]) for (const page of PAGES) {
    await reset(); await load(page, { width });
    const p = await evaluate(PILL), at = `${page} @${width}`;
    check(p.count === 1 && p.inFooter, `${at}: exactly one pill, in a footer`);
    if (!p.count) continue;
    check(p.id === 'limitlock' && p.href === LL, `${at}: LimitLock first`);
    check(p.rel.includes('sponsored') && /Sponsored/.test(p.text), `${at}: labelled Sponsored`);
    check(p.icon > 0 && Math.round(p.iconW) === 30, `${at}: icon loaded at 30px`);
    check(Math.abs(p.h - 52) <= 2, `${at}: height ${p.h}`);
    check(p.lines === 1 && p.tagSize >= 11, `${at}: one-line tagline (${p.lines} lines, ${p.tagSize}px)`);
    const compact = width < 600;
    check(p.shown.includes('Fish Culling') !== compact && p.shown.includes('Track your limit') !== compact,
      `${at}: ${compact ? 'compact' : 'full'} wording: ${p.shown}`);
    check(p.left >= 0 && p.right <= p.vw && p.overflowX <= 0, `${at}: no horizontal overflow (${p.overflowX})`);
    check(Math.abs(p.center - p.footerCenter) < 2, `${at}: centred`);
    check(!p.clipped, `${at}: tagline not clipped`);
    check(p.ratios.every(x => x >= 4.5), `${at}: contrast ${p.ratios.map(x => x.toFixed(2))}`);
    check(p.radius === '12px' && p.opacity === 1 && p.position === 'static', `${at}: card radius, faded in, not fixed`);
  }

  // rotation across successive appearances
  await reset();
  const seen = [];
  for (let i = 0; i < 4; i++) { await load('/lake/az/bartlett/'); seen.push((await evaluate(PILL)).id); }
  check(seen.join() === 'limitlock,livebms,limitlock,livebms', 'rotation: ' + seen);
  await reset();
  await load('/lake/az/bartlett/', { scroll: false, height: 500 });
  check(await evaluate(`localStorage.getItem('b4u.sponsor.last')`) === null, 'no turn used while the pill is off screen');
  await evaluate(`document.querySelector('a.b4u-sponsor').scrollIntoView({block:'center'})`); await sleep(400);
  check(await evaluate(`localStorage.getItem('b4u.sponsor.last')`) === 'limitlock', 'turn recorded once visible');
  await next('livebms'); await load('/lake/az/bartlett/', { width: 320 });
  const bms = await evaluate(PILL);
  check(bms.href === BMS && bms.icon > 0 && !bms.clipped && bms.ratios.every(x => x >= 4.5) && bms.overflowX <= 0, 'Live BMS pill renders at 320: ' + JSON.stringify(bms));

  // colour fields: direct preferred, nested still read; compact wording optional
  for (const [m, tagline, border] of [['nestedonly', 'Nested only.', '255, 77, 0'], ['directonly', 'Direct only.', '255, 77, 0'], ['directwins', 'Direct wins.', '51, 102, 204']]) {
    mode = m; await reset(); await load('/lake/az/bartlett/');
    const p = await evaluate(PILL);
    check(p.text.includes(tagline) && p.border.includes(border), `${m}: ${p.border} ${p.text}`);
  }
  mode = 'noshort'; await reset(); await load('/lake/az/bartlett/', { width: 375 });
  const full = await evaluate(PILL);
  check(full.shown.includes('LimitLock: Fish Culling') && full.shown.includes('Track your limit') && !full.clipped, 'no optional fields: full wording on phones');
  mode = 'file';

  // remote data and fallback
  for (const [m, tagline] of [['changed', 'Changed remotely.'], ['missing', 'Cull smarter'], ['garbage', 'Cull smarter'], ['badfields', 'Cull smarter']]) {
    mode = m; await reset(); await load('/lake/az/bartlett/');
    const p = await evaluate(PILL);
    check(p.count === 1 && p.href === LL && p.text.includes(tagline), `${m} sponsors.json: ${p.text}`);
  }
  mode = 'file';

  // motion
  await load('/', { reduced: true });
  // the homepage's global rule forces .01ms; anything under 1 ms is no fade
  check(parseFloat((await evaluate(PILL)).transition) < 0.001, 'no fade under Reduce Motion');
  await load('/');
  check((await evaluate(PILL)).transition === '0.6s', 'soft fade otherwise');

  // no third-party requests for the pill: everything it needs came from this server
  check(requests.includes('/sponsors.json') && requests.includes('/sponsor-icons/limitlock.jpg'), 'data and icon served same-origin');

  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    for (const scheme of ['light', 'dark']) for (const id of ['limitlock', 'livebms']) {
      await load('/lake/az/bartlett/', { width: 900, scheme, scroll: false }); await next(id);
      await load('/lake/az/bartlett/', { width: 900, scheme });
      await shot(`site-${id}-${scheme}.png`, 320);
    }
    for (const [id, width, page, name] of [['limitlock', 375, '/', 'home'], ['livebms', 375, '/', 'home'], ['livebms', 320, '/lake/az/bartlett/', 'lake']]) {
      await next(id); await load(page, { width, height: 700 });
      await shot(`site-${id}-mobile-${name}-${width}.png`, 460);
    }
    await next('limitlock'); await load('/', { width: 1280 });
    await shot('site-limitlock-desktop-home.png', 460);
  }
}

const profile = resolve(tmpdir(), 'b4u-sponsor-test-' + process.pid);
let chrome;
const cleanup = () => { try { chrome.kill(); } catch {} try { server.close(); } catch {} try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} };

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${DBG}/json/version`); break; } catch { await sleep(200); } }
  const t = await (await fetch(`http://127.0.0.1:${DBG}/json/new?about:blank`, { method: 'PUT' })).json();
  c = new CDP(t.webSocketDebuggerUrl); await c.ready;
  await c.send('Page.enable'); await c.send('Runtime.enable');
  await run();
  console.log(`sponsor browser test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { cleanup(); process.exit(); });
