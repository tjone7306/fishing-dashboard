#!/usr/bin/env node
// Page-speed and service-worker measurements in headless Chrome (local static server only).
// Optional helper (needs Google Chrome; no npm packages). Static guards are in tests/test_web_perf.py.
//
//   node tests/perf_audit.mjs                                    # home, lake index, lake guides, paid pages
//   node tests/perf_audit.mjs --root /path/to/checkout           # measure another checkout
//   node tests/perf_audit.mjs --pages /,/lake/az/roosevelt/ --runs 5 --json out.json
//   node tests/perf_audit.mjs --requests                         # print per-request waterfall
//   node tests/perf_audit.mjs --sw-check                         # verify sw.js live in Chrome (freshness + offline)
//
// Serves the checkout from 127.0.0.1 like GitHub Pages (gzip, Cache-Control: max-age=600) and loads
// each page cold on a throttled phone (390x844, 1.6 Mbps, 150 ms RTT, 4x CPU throttle).
// Nothing leaves this machine: DNS is sinkholed and third-party URLs get deterministic local stand-ins
// after one simulated round trip (RTT * 2) or fail with ConnectionRefused.
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { launchChrome, CHROME_PATH } from './lib/headless-chrome.mjs';

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : dflt; };
const has = name => process.argv.includes('--' + name);
const ROOT = resolve(arg('root', resolve(dirname(fileURLToPath(import.meta.url)), '..')));
const CHROME = CHROME_PATH; // CHROME / CHROME_BIN env override; see tests/lib/headless-chrome.mjs
const DEFAULT_PAGES = '/,/lake/az/,/lake/az/roosevelt/,/lake/az/lake-pleasant/,/lake/az/alamo/,/paid/pass.html,/paid/bite.html,/paid/3d.html';
const PAGES = arg('pages', DEFAULT_PAGES).split(',');
const RUNS = Number(arg('runs', 5)), WIDTH = Number(arg('width', 390)), HEIGHT = Number(arg('height', 844));
const RTT = Number(arg('rtt', 150)), CPU = Number(arg('cpu', 4));
const WEATHER = arg('weather', null), JSON_OUT = arg('json', null);
const PORT = Number(arg('port', 8793)), DBG = Number(arg('debug-port', 9379));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json',
  '.gpx': 'application/gpx+xml', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8',
};

// Synthesize a realistic weather.json stand-in from the checkout's own lakes.json so the script
// works completely offline with zero external calls.
function buildWeatherStub(root) {
  if (WEATHER && existsSync(WEATHER)) return readFileSync(WEATHER);
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const nowPhx = new Date(Date.now() - 7 * 3600e3);
  const today = nowPhx.toISOString().slice(0, 10);
  const obsIso = new Date(Date.now() - 25 * 60e3 - 7 * 3600e3).toISOString().slice(0, 19) + '-07:00';
  let daily = [];
  try {
    const lj = JSON.parse(readFileSync(join(root, 'lakes.json'), 'utf8'));
    const sag = (lj.lakes || []).find(l => l.key === 'saguaro') || (lj.lakes || [])[0];
    const d = sag && sag.daily;
    if (d && Array.isArray(d.time)) {
      for (let i = 0; i < d.time.length; i++) {
        const dt = new Date(Date.parse(today + 'T12:00:00Z') + i * 86400e3).toISOString().slice(0, 10);
        const deg = d.wind_direction_10m_dominant?.[i] ?? 180;
        daily.push({
          date: dt, hi_f: d.temperature_2m_max?.[i] ?? 70, lo_f: d.temperature_2m_min?.[i] ?? 44,
          wind_mph_max: d.wind_speed_10m_max?.[i] ?? 6, wind_dir: dirs[Math.round(deg / 22.5) % 16],
          short: 'Sunny', sky_pct_avg: 10, precip_pct: d.precipitation_probability_max?.[i] ?? 0,
        });
      }
    }
  } catch {}
  if (!daily.length) {
    for (let i = 0; i < 7; i++) {
      const dt = new Date(Date.parse(today + 'T12:00:00Z') + i * 86400e3).toISOString().slice(0, 10);
      daily.push({ date: dt, hi_f: 68 + i, lo_f: 42 + i, wind_mph_max: 5, wind_dir: 'SW', short: 'Sunny', sky_pct_avg: 8, precip_pct: 0 });
    }
  }
  const hourly = [];
  for (let d = 0; d < 7; d++) {
    const dt = daily[d]?.date || today;
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0');
      hourly.push({ time: `${dt}T${hh}:00:00-07:00`, temp_f: 44 + Math.round(22 * Math.sin(((h - 6) / 18) * Math.PI)), wind_mph: 5, wind_dir_deg: 225, precip_pct: 0, short: 'Sunny' });
    }
  }
  return Buffer.from(JSON.stringify({
    generated_at: obsIso,
    lakes: [{
      key: 'saguaro', updated_at: obsIso,
      station: { id: 'KFFZ', name: 'Mesa / Falcon Field', distance_mi: 13.4 },
      observed: { time: obsIso, temp_f: 64, sky: 'Clear' },
      daily, hourly,
    }],
  }));
}

let swOverrides = new Map();
const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = normalize(decodeURIComponent(u.pathname));
  if (swOverrides.has(p)) {
    const ov = swOverrides.get(p);
    let body = Buffer.from(ov.body);
    const h = { 'content-type': ov.type, 'cache-control': 'max-age=600', 'access-control-allow-origin': '*' };
    if (/text|json|svg|javascript/.test(ov.type)) { body = gzipSync(body); h['content-encoding'] = 'gzip'; }
    h['content-length'] = body.length;
    res.writeHead(ov.status || 200, h).end(body);
    return;
  }
  let file = join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) { res.writeHead(404, { 'content-type': 'text/html' }).end('not found'); return; }
  const type = TYPES[extname(file)] || 'application/octet-stream';
  let body = readFileSync(file);
  const h = { 'content-type': type, 'cache-control': 'max-age=600', 'access-control-allow-origin': '*' };
  if (/text|json|svg|javascript/.test(type)) { body = gzipSync(body); h['content-encoding'] = 'gzip'; }
  h['content-length'] = body.length;
  res.writeHead(200, h).end(body);
});

const WEATHER_BODY = buildWeatherStub(ROOT);
const FIREBASE_STUB = 'export const initializeApp=()=>({}),getFirestore=()=>({}),collection=()=>({}),addDoc=async()=>({}),serverTimestamp=()=>0;';
const STUBS = [
  [/b4ufish-data\/weather\.json/, 'application/json', WEATHER_BODY],
  [/fonts\.googleapis\.com\/css/, 'text/css', ''],
  [/gstatic\.com\/firebasejs/, 'text/javascript', FIREBASE_STUB],
  [/geojs\.io/, 'application/json', '{"country":"United States","country_code":"US","region":"Arizona"}'],
];

const OBSERVE = `(() => {
  const p = window.__perf = { fcp: 0, lcp: 0, lcpEl: '', cls: 0, shifts: [], tbt: 0, dcl: 0, heroReady: 0, fcstReady: 0 };
  const name = n => {
    if (!n || n.nodeType !== 1) return n ? n.nodeName : '?';
    return n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/)[0] : '');
  };
  const on = (type, fn) => { try { new PerformanceObserver(l => l.getEntries().forEach(fn)).observe({ type, buffered: true }); } catch (e) {} };
  on('paint', e => { if (e.name === 'first-contentful-paint') p.fcp = e.startTime; });
  on('largest-contentful-paint', e => { p.lcp = e.startTime; p.lcpEl = name(e.element); });
  on('layout-shift', e => {
    if (e.hadRecentInput) return;
    p.cls += e.value;
    p.shifts.push({ v: +e.value.toFixed(4), t: Math.round(e.startTime), by: (e.sources || []).slice(0, 3).map(s => name(s.node)) });
  });
  on('longtask', e => { p.tbt += Math.max(0, e.duration - 50); });
  document.addEventListener('DOMContentLoaded', () => { p.dcl = performance.now(); });
  const checkReady = () => {
    if (!p.heroReady) {
      const hn = document.getElementById('hero-num');
      if (hn && /\\d/.test(hn.textContent || '') && document.querySelector('.hour-graph polyline')) p.heroReady = performance.now();
    }
    if (!p.fcstReady) {
      if (document.querySelectorAll('#fcst-7day .fcst-tile .bs-score-num').length >= 7) p.fcstReady = performance.now();
    }
    if (!p.heroReady || !p.fcstReady) requestAnimationFrame(checkReady);
  };
  requestAnimationFrame(checkReady);
})()`;

class CDP {
  constructor(url) {
    this.id = 0; this.wait = new Map(); this.on = {}; this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.wait.has(m.id)) {
        const [res, rej] = this.wait.get(m.id); this.wait.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method && this.on[m.method]) this.on[m.method](m.params);
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.wait.set(id, [res, rej]));
  }
  close() { this.ws.close(); }
}

const profile = resolve(tmpdir(), 'b4u-perf-audit-' + process.pid);
let chrome;
const cleanup = () => {
  // Chrome itself is stopped by chrome.close() below, or by the helper's exit/signal handlers.
  try { server.close(); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
};
process.on('exit', cleanup);

async function load(page) {
  const v = await (await fetch(`http://127.0.0.1:${DBG}/json/version`)).json();
  const b = new CDP(v.webSocketDebuggerUrl); await b.ready;
  const { browserContextId } = await b.send('Target.createBrowserContext');
  const { targetId } = await b.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const c = new CDP(`ws://127.0.0.1:${DBG}/devtools/page/${targetId}`); await c.ready;
  const reqs = new Map();
  c.on['Network.requestWillBeSent'] = p => {
    if (!reqs.has(p.requestId)) {
      reqs.set(p.requestId, { url: p.request.url, type: p.type, priority: p.request.initialPriority, start: p.timestamp, bytes: 0 });
    }
  };
  c.on['Network.loadingFinished'] = p => {
    const r = reqs.get(p.requestId);
    if (r) { r.bytes = p.encodedDataLength; r.end = p.timestamp; }
  };
  let loadAt = 0;
  c.on['Page.loadEventFired'] = p => { loadAt = p.timestamp; };
  c.on['Fetch.requestPaused'] = async p => {
    const url = p.request.url;
    if (url.startsWith(`http://127.0.0.1:${PORT}/`)) {
      c.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
      return;
    }
    await sleep(RTT * 2);
    const s = STUBS.find(([re, , body]) => re.test(url) && body !== null);
    (s
      ? c.send('Fetch.fulfillRequest', {
        requestId: p.requestId, responseCode: 200, body: Buffer.from(s[2]).toString('base64'),
        responseHeaders: [{ name: 'content-type', value: s[1] }, { name: 'access-control-allow-origin', value: '*' }],
      })
      : c.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'ConnectionRefused' })).catch(() => {});
  };
  await c.send('Page.enable'); await c.send('Network.enable'); await c.send('Runtime.enable');
  await c.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await c.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: WIDTH < 768 });
  await c.send('Emulation.setGeolocationOverride', {});
  if (CPU > 1) await c.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  if (RTT > 0) await c.send('Network.emulateNetworkConditions', { offline: false, latency: RTT, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVE });
  await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT}${page}` });
  for (let i = 0; i < 120 && !loadAt; i++) await sleep(100);
  await sleep(3200);
  const evalRes = await c.send('Runtime.evaluate', {
    expression: `JSON.stringify({ perf: window.__perf, fcstBadges: document.querySelectorAll('#fcst-7day .fcst-tile .bs-score-num').length, blocking: performance.getEntriesByType('resource').filter(e => e.renderBlockingStatus === 'blocking').map(e => e.name) })`,
    returnByValue: true,
  });
  const { perf: p, fcstBadges, blocking } = JSON.parse(evalRes.result.value);
  const list = [...reqs.values()].filter(r => /^http/.test(r.url));
  const t0 = Math.min(...list.map(r => r.start));
  const own = list.filter(r => r.url.startsWith(`http://127.0.0.1:${PORT}/`));
  const out = {
    ...p,
    fcstBadges,
    load: loadAt ? (loadAt - t0) * 1000 : 0,
    requests: own.length,
    bytes: own.reduce((s, r) => s + r.bytes, 0),
    thirdParty: list.length - own.length,
    thirdPartyBeforeLoad: list.filter(r => !own.includes(r) && (!loadAt || r.start <= loadAt)).length,
    renderBlocking: blocking.length,
    blockingUrls: blocking.map(u => u.replace(`http://127.0.0.1:${PORT}`, '')),
    list: list.map(r => ({
      url: r.url.replace(`http://127.0.0.1:${PORT}`, ''), type: r.type, priority: r.priority,
      bytes: Math.round(r.bytes), start: Math.round((r.start - t0) * 1000),
      end: r.end ? Math.round((r.end - t0) * 1000) : null,
    })),
  };
  c.close();
  await b.send('Target.disposeBrowserContext', { browserContextId });
  b.close();
  return out;
}

async function runSwCheck() {
  const v = await (await fetch(`http://127.0.0.1:${DBG}/json/version`)).json();
  const b = new CDP(v.webSocketDebuggerUrl); await b.ready;
  const { browserContextId } = await b.send('Target.createBrowserContext');
  const { targetId } = await b.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const c = new CDP(`ws://127.0.0.1:${DBG}/devtools/page/${targetId}`); await c.ready;
  await c.send('Page.enable'); await c.send('Network.enable'); await c.send('Runtime.enable');
  await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(2000);
  const swReady = (await c.send('Runtime.evaluate', {
    expression: `(async () => { const reg = await navigator.serviceWorker.ready; return { active: !!reg.active, script: reg.active && reg.active.scriptURL }; })()`,
    awaitPromise: true, returnByValue: true,
  })).result.value;

  // Prime cache with v1 map.svg, lakes.json, ?t= busted json, and a 404 path.
  const v1Svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>LEVEL_V1</text></svg>';
  const v2Svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>LEVEL_V2</text></svg>';
  swOverrides.set('/lake/az/roosevelt/map.svg', { type: 'image/svg+xml', body: v1Svg });
  swOverrides.set('/lakes.json', { type: 'application/json', body: '{"version":"V1"}' });
  await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/lake/az/roosevelt/` });
  await sleep(1200);
  const prime = (await c.send('Runtime.evaluate', {
    expression: `(async () => {
      const m1 = await (await fetch('/lake/az/roosevelt/map.svg')).text();
      const l1 = await (await fetch('/lakes.json')).text();
      await fetch('/lakes.json?t=123456789');
      await fetch('/definitely-missing-404.png');
      return { m1, l1 };
    })()`,
    awaitPromise: true, returnByValue: true,
  })).result.value;

  // Now update server to v2 and fetch online: both map.svg and lakes.json MUST return v2 immediately!
  swOverrides.set('/lake/az/roosevelt/map.svg', { type: 'image/svg+xml', body: v2Svg });
  swOverrides.set('/lakes.json', { type: 'application/json', body: '{"version":"V2"}' });
  const online = (await c.send('Runtime.evaluate', {
    expression: `(async () => {
      const m2 = await (await fetch('/lake/az/roosevelt/map.svg')).text();
      const l2 = await (await fetch('/lakes.json')).text();
      const names = await caches.keys();
      const cached = [];
      for (const n of names) {
        const ca = await caches.open(n);
        for (const k of await ca.keys()) cached.push(n + ':' + new URL(k.url).pathname + new URL(k.url).search);
      }
      return { m2, l2, caches: names, cached };
    })()`,
    awaitPromise: true, returnByValue: true,
  })).result.value;

  // Now go offline: cached map.svg and lakes.json MUST still resolve from cache!
  await c.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  const offline = (await c.send('Runtime.evaluate', {
    expression: `(async () => {
      let mOff = null, lOff = null;
      try { mOff = await (await fetch('/lake/az/roosevelt/map.svg')).text(); } catch (e) { mOff = 'ERR:' + e.message; }
      try { lOff = await (await fetch('/lakes.json')).text(); } catch (e) { lOff = 'ERR:' + e.message; }
      return { mOff, lOff };
    })()`,
    awaitPromise: true, returnByValue: true,
  })).result.value;

  swOverrides.clear();
  c.close();
  await b.send('Target.disposeBrowserContext', { browserContextId });
  b.close();

  const res = {
    swActive: swReady.active,
    caches: online.caches,
    mapFreshOnline: online.m2.includes('LEVEL_V2'),
    jsonFreshOnline: online.l2.includes('V2'),
    mapCachedOffline: offline.mOff.includes('LEVEL_V2') || offline.mOff.includes('LEVEL_V1'),
    jsonCachedOffline: offline.lOff.includes('V2'),
    bustedNotCached: !online.cached.some(u => u.includes('?t=')),
    missing404NotCached: !online.cached.some(u => u.includes('definitely-missing-404')),
    onlineMapGot: online.m2.includes('LEVEL_V2') ? 'V2 (fresh)' : 'V1 (STALE!)',
    cachedCount: online.cached.length,
  };
  console.log('\nSERVICE WORKER CHECK:', JSON.stringify(res, null, 2));
  return res;
}

async function main() {
  await new Promise((res, rej) => { server.on('error', rej); server.listen(PORT, '127.0.0.1', res); });
  chrome = launchChrome([
    '--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
  ], { chrome: CHROME });
  for (let i = 0; i < 75; i++) {
    try { await fetch(`http://127.0.0.1:${DBG}/json/version`); break; } catch { await sleep(200); }
  }
  const report = [];
  if (!has('sw-only')) {
    for (const page of PAGES) {
      const runs = [];
      for (let i = 0; i < RUNS; i++) runs.push(await load(page));
      const m = k => median(runs.map(r => r[k]));
      const last = runs[runs.length - 1];
      const r = {
        page, runs: RUNS, width: WIDTH,
        fcp: Math.round(m('fcp')), lcp: Math.round(m('lcp')), lcpEl: last.lcpEl,
        cls: +m('cls').toFixed(4), tbt: Math.round(m('tbt')),
        dcl: Math.round(m('dcl')), load: Math.round(m('load')),
        heroReady: Math.round(m('heroReady')), fcstReady: Math.round(m('fcstReady')), fcstBadges: last.fcstBadges,
        requests: m('requests'), bytes: m('bytes'),
        thirdParty: m('thirdParty'), thirdPartyBeforeLoad: m('thirdPartyBeforeLoad'),
        renderBlocking: m('renderBlocking'), blockingUrls: last.blockingUrls,
        shifts: last.shifts, list: last.list,
      };
      report.push(r);
      const extra = page === '/' ? `  hero=${r.heroReady}ms fcst=${r.fcstReady}ms(badges=${r.fcstBadges})` : '';
      console.log(`${page.padEnd(23)} FCP ${String(r.fcp).padStart(4)}ms  LCP ${String(r.lcp).padStart(4)}ms (${r.lcpEl})  CLS ${r.cls}  TBT ${r.tbt}ms  DCL ${r.dcl}ms  load ${r.load}ms${extra}  own ${r.requests} req ${(r.bytes / 1024).toFixed(1)}KB  3p ${r.thirdParty} (${r.thirdPartyBeforeLoad} pre-load)  block ${r.renderBlocking}`);
      for (const s of r.shifts.filter(s => s.v >= 0.001)) console.log(`   shift ${s.v} at ${s.t}ms: ${s.by.join(', ')}`);
      if (has('requests')) {
        for (const q of r.list) {
          console.log(`   ${String(q.start).padStart(5)}-${String(q.end ?? '?').padEnd(5)} ${String(q.bytes).padStart(7)}B ${q.priority.padEnd(8)} ${q.type.padEnd(10)} ${q.url.slice(0, 100)}`);
        }
      }
    }
  }
  const sw = has('sw-check') || has('sw-only') ? await runSwCheck() : null;
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ width: WIDTH, rtt: RTT, cpu: CPU, pages: report, sw }, null, 1));
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { if (chrome) await chrome.close(); cleanup(); process.exit(); });
