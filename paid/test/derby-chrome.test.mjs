// The derby in a real browser, end to end: the shipped pages and derby code in headless Chrome against the real
// Worker code (worker/src) on in-memory fakes. Flag on only inside this test. Nothing leaves the machine: every
// host but 127.0.0.1 is blocked. Skipped when Google Chrome is not installed. Checks at 320, 390 and 1280 px:
// no sideways scroll, 44 px targets, text contrast, names on every control, keyboard use.
// DERBY_SHOTS=/some/dir also saves screenshots there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { register } from 'node:module';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SKIP = !existsSync(CHROME) && 'Chrome not installed';
const SHOTS = process.env.DERBY_SHOTS;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Static site + the real Worker under /w. */
function serve(t, worker) {
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/w/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = { ...req.headers, origin: 'https://b4u.fish' };
      delete headers.host; delete headers.connection; delete headers['content-length'];
      const r = await worker.fetch(new Request('https://w.example' + req.url.slice(2), { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), t.env);
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    const f = path.join(ROOT, path.normalize(decodeURIComponent(u.pathname)));
    if (!f.startsWith(ROOT) || !path.extname(f) || !existsSync(f)) { res.writeHead(404); res.end(); return; }
    let b = readFileSync(f);
    if (u.pathname === '/paid/js/paid-config.js') {
      b = b.toString('utf8').replace(/SOCIAL_DERBY: false/, 'SOCIAL_DERBY: true').replace(/WORKER_BASE: '[^']*'/, `WORKER_BASE: 'http://127.0.0.1:${srv.address().port}/w'`);
      assert.match(b, /SOCIAL_DERBY: true/);
      assert.match(b, /127\.0\.0\.1/);
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    res.end(b);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

/** Headless Chrome over the DevTools protocol (no dependencies: node's own WebSocket). */
async function chrome() {
  const prof = mkdtempSync(path.join(tmpdir(), 'b4u-derby-'));
  const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, '--no-first-run', '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ws = await new Promise((resolve, reject) => {
    let s = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not start: ' + s)), 30000);
    proc.stderr.on('data', (c) => { s += c; const m = /ws:\/\/\S+/.exec(s); if (m) { clearTimeout(timer); resolve(m[0]); } });
  });
  const port = new URL(ws).port;
  const tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page');
  const sock = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => sock.addEventListener('open', r));
  let n = 0;
  const wait = new Map(), errors = [];
  sock.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) { const [ok, no] = wait.get(m.id); wait.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  });
  const send = (method, params = {}) => new Promise((ok, no) => { wait.set(++n, [ok, no]); sock.send(JSON.stringify({ id: n, method, params })); });
  await send('Page.enable'); await send('Runtime.enable');
  let boot = null;
  const page = {
    errors, send,
    async js(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async until(expr, what = expr) {
      // 30 s: the whole paid suite runs Chrome tests side by side, so a busy machine is normal here
      for (const end = Date.now() + 30000; Date.now() < end;) { if (await page.js(`!!(${expr})`).catch(() => false)) return; await sleep(50); }
      throw new Error('timed out waiting for ' + what);
    },
    async size(w, h = 900) { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 }); },
    /** Open `url` signed in as `who` ({token, dev} or null) with the page clock at `now`. */
    async open(url, who, now) {
      if (boot) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: boot });
      const src = `{ const R = Date, off = ${now} - R.now(); globalThis.Date = class extends R { constructor(...a) { a.length ? super(...a) : super(R.now() + off); } static now() { return R.now() + off; } };
        try { localStorage.clear(); ${who ? `localStorage.setItem('b4u_pass_v1', ${JSON.stringify(who.token)}); localStorage.setItem('b4u_device_v1', ${JSON.stringify(who.dev)});` : ''} } catch (e) {} }`;
      boot = (await send('Page.addScriptToEvaluateOnNewDocument', { source: src })).identifier;
      await send('Page.navigate', { url: 'about:blank' });
      await page.until("location.href === 'about:blank'");
      await send('Page.navigate', { url });
      await page.until("location.href !== 'about:blank' && document.readyState === 'complete'");
    },
    async key(key, code = key, vk = 0, text) {
      const p = { key, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...p }); await send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
      await sleep(30);
    },
    async shot(name) {
      if (!SHOTS) return;
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.data, 'base64'));
    },
    async close() {
      sock.close();
      const gone = new Promise((r) => proc.once('exit', r));
      proc.kill(); await gone;
      rmSync(prof, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  return page;
}

/** Runs in the page: problems inside the derby parts (sideways scroll, small targets, contrast, unnamed controls). */
function audit() {
  const bad = [];
  if (document.documentElement.scrollWidth > innerWidth) bad.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${innerWidth}`);
  const roots = [...document.querySelectorAll('#derby-card, #derby-board, #derby-hook')];
  const shown = (e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const rgb = (s) => { const m = s.match(/[\d.]+/g).map(Number); return [m[0], m[1], m[2], m[3] === undefined ? 1 : m[3]]; };
  const over = (f, b) => [0, 1, 2].map((i) => f[i] * f[3] + b[i] * (1 - f[3])).concat(1);
  const bgOf = (e) => { const st = []; for (let x = e; x; x = x.parentElement) { const c = rgb(getComputedStyle(x).backgroundColor); if (c[3]) st.push(c); if (c[3] === 1) break; } return st.reduceRight((b, f) => over(f, b), [255, 255, 255, 1]); };
  const lum = (c) => { const [r, g, b] = c.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const opacity = (e) => { let o = 1; for (let x = e; x; x = x.parentElement) o *= Number(getComputedStyle(x).opacity); return o; };
  const seen = new Set();
  for (const root of roots) {
    for (const e of root.querySelectorAll('*')) {
      if (!shown(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.width && (r.right > innerWidth + 0.5 || r.left < -0.5)) bad.push(`sticks out: ${e.className || e.tagName}`);
      if (e.matches('button, label, input:not([type=radio]):not([type=checkbox])') && r.height < 43.5) bad.push(`only ${Math.round(r.height)} px high: ${e.id || e.className || e.textContent}`);
      if (e.matches('button, input, a') && !(e.textContent.trim() || e.getAttribute('aria-label') || (e.labels && [...e.labels].some((l) => l.textContent.trim())))) bad.push('no name: ' + e.outerHTML);
      const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      if (own && !(e.closest('label') && e.closest('label').querySelector('input:disabled')) && !e.matches(':disabled')) { // disabled controls are exempt (WCAG 1.4.3)
        const s = getComputedStyle(e), bg = bgOf(e), c = rgb(s.color);
        c[3] *= opacity(e);
        const a = lum(over(c, bg)), b = lum(bg), k = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const px = parseFloat(s.fontSize), need = px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5;
        if (k < need) bad.push(`contrast ${k.toFixed(2)} < ${need}: ${e.className || e.tagName} "${e.textContent.slice(0, 30)}"`);
      }
    }
  }
  const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
  for (const i of ids) if (seen.has(i)) bad.push('duplicate id ' + i); else seen.add(i);
  for (const e of document.querySelectorAll('[aria-controls],[aria-labelledby],[aria-describedby]')) for (const a of ['aria-controls', 'aria-labelledby', 'aria-describedby']) for (const i of (e.getAttribute(a) || '').split(/\s+/).filter(Boolean)) if (!document.getElementById(i)) bad.push(`${a} points at nothing: ${i}`);
  if (/water temp/i.test(roots.map((r) => r.textContent).join(' '))) bad.push('mentions water temperature');
  return [...new Set(bad)];
}

test('derby in Chrome: join, pick, lock, results, boards, bite hook; layout, contrast, targets and keyboard at 320/390/1280', { skip: SKIP, timeout: 240000 }, async () => {
  // The Worker imports premium.config.json the bundler way; teach plain node to do the same.
  register('data:text/javascript,' + encodeURIComponent(`import { readFileSync } from 'node:fs';
    export async function load(url, ctx, next) {
      return url.endsWith('.json') ? { format: 'module', shortCircuit: true, source: 'export default ' + readFileSync(new URL(url), 'utf8') } : next(url, ctx);
    }`));
  const worker = (await import('../../worker/src/index.js')).default;
  const D = await import('../../worker/test/derby-helpers.js');
  const t = D.derbyEnv({}, D.az('2026-12-15T12:00:00'));
  const srv = await serve(t, worker);
  const base = `http://127.0.0.1:${srv.address().port}/paid/`;
  const p = await chrome();
  const as = async (m) => ({ token: await D.tok(t, m), dev: m.dev });
  const check = async (name) => {
    for (const w of [320, 390, 1280]) {
      await p.size(w);
      await p.js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))'); // layout settled
      await sleep(80);
      assert.deepEqual(await p.js(`(${audit})()`), [], `${name} at ${w} px`);
      await p.shot(`${name}-${w}`);
    }
    await p.size(390);
  };
  try {
    await p.size(390);
    // ---- join, by keyboard
    const tim = await D.member(t, 'Tim');
    await p.open(base + 'pass.html', await as(tim), t.now);
    await p.until("document.getElementById('derby-join-btn')", 'the join form');
    await check('join');
    await p.js("document.getElementById('derby-age').focus()");
    await p.key(' ', 'Space', 32, ' ');
    await p.js("document.getElementById('derby-join-btn').focus()");
    await p.key('Enter', 'Enter', 13, '\r');
    await p.until("document.getElementById('derby-picks')", 'the picks form');
    const first = (await D.weekNow(t)).lakes[0].key;
    await p.until(`document.activeElement.id === 'derby-${first}-hot'`, 'focus on the first band');
    await check('picks');
    // ---- pick with the arrow keys, save
    await p.key('ArrowRight', 'ArrowRight', 39);
    assert.equal(await p.js(`document.getElementById('derby-${first}-fair').checked`), true, 'arrow keys move the choice');
    assert.notEqual(await p.js(`getComputedStyle(document.getElementById('derby-${first}-fair').closest('label')).outlineStyle`), 'none', 'visible focus ring');
    await p.js("document.getElementById('derby-tb').focus()");
    await p.send('Input.insertText', { text: '58' });
    await p.key('Enter', 'Enter', 13, '\r');
    await p.until("/picks are in \\(1 of 4/.test(document.getElementById('derby-msg').textContent)", 'the save message');
    assert.deepEqual(JSON.parse(t.db.raw.prepare('SELECT picks FROM derby_entries').get().picks), { [first]: 'fair' });

    // ---- the bite page's link lands on the card
    await p.open(base + 'pass.html#derby-card', await as(tim), t.now);
    await p.until("document.getElementById('derby-picks')");
    await p.until("document.activeElement.id === 'derby-title'", 'focus on the card title');
    await p.until("Math.abs(document.getElementById('derby-card').getBoundingClientRect().top) < 200", 'the card scrolled into view');

    // ---- others play; long names; the week locks
    const names = ['Ann', 'Wwwwwwwwwwwwwwwwwwwwwwww', 'Cal', ...Array.from({ length: 24 }, (_, i) => 'Angler' + i)];
    for (const [i, n] of names.entries()) { const m = await D.player(t, n); await D.pick(t, m, ['fair', 'hot', 'slow', 'tough'][i % 4], 60 - (i % 7)); }
    t.goto(D.az('2026-12-17T23:17:00'));
    const keys = (await D.weekNow(t)).lakes.map((l) => l.key);
    t.cond = D.doc('2026-12-17', Object.fromEntries(keys.map((k) => [k, { '2026-12-19': 52, '2026-12-20': 50 }])));
    await D.tick(t);
    t.goto(D.az('2026-12-18T00:17:00')); await D.tick(t);
    await p.open(base + 'pass.html', await as(tim), t.now);
    await p.until("document.querySelector('.derby-after')", 'the locked card');
    assert.match(await p.js("document.getElementById('derby-card').innerText"), /Forecast at lock: 51 · \d+% picked/);
    assert.equal(await p.js("document.querySelectorAll('#derby-picks input:not([disabled])').length"), 0);
    assert.ok(await p.js("parseFloat(getComputedStyle(document.querySelector('.derby-num')).fontSize) >= 24"), 'bite scores are large');
    await check('locked');

    // ---- Monday: results and boards
    await D.weekend(t, [60, 45, 75, 20]);
    await p.open(base + 'pass.html', await as(tim), t.now);
    await p.until("document.getElementById('derby-last') && document.querySelectorAll('#derby-list li').length === 25", 'results and the board');
    await check('results');
    await p.js("document.getElementById('derby-more').focus()");
    await p.key('Enter', 'Enter', 13, '\r');
    await p.until("document.querySelectorAll('#derby-list li').length === 28", 'the rest of the board');
    assert.equal(await p.js("document.getElementById('derby-more').hidden && document.activeElement === document.querySelectorAll('#derby-list li')[25]"), true, 'focus goes on to the first new row');
    await p.js("document.getElementById('derby-tab-week').focus()");
    await p.key('End', 'End', 35);
    await p.until("document.getElementById('derby-tab-all').getAttribute('aria-selected') === 'true' && /^28 on this board/.test(document.getElementById('derby-board-msg').textContent)", 'the all-time board');
    await p.js("document.querySelector('.derby-report').click()");
    await check('report');
    await p.js("document.getElementById('derby-hidden').click()");
    await p.until("/You'd be #\\d+/.test(document.getElementById('derby-mine').textContent)", 'the hidden rank');

    // ---- signed out: nothing on the pass page
    await p.open(base + 'pass.html', null, t.now);
    await sleep(500);
    assert.equal(await p.js("document.querySelectorAll('[id^=derby]').length"), 0);

    // ---- bite page: the real page with the repo's data files; tap a featured lake, then one that isn't
    await p.open(base + 'bite.html', await as(tim), t.now);
    const featured = (await D.weekNow(t)).lakes, lake = featured[0];
    const row = (k) => `document.querySelector('#table button.row[data-key="${k}"]')`;
    await p.until(`document.getElementById('derby-hook') && ${row(lake.key)}`, 'the lake table and the hook line');
    await p.js(`${row('lyman')}.click()`);
    assert.ok(!featured.some((l) => l.key === 'lyman'), 'this week\'s draw (fixed by the week id) has no Lyman');
    await p.until("document.getElementById('derby-hook').hidden", 'no hook for a lake that is not featured');
    await p.js(`${row(lake.key)}.click()`);
    await p.until("!document.getElementById('derby-hook').hidden", 'the hook shown');
    assert.match(await p.js("document.getElementById('derby-hook').textContent"), new RegExp(`^${lake.name} is in this week's Conditions Derby\\. Make your pick$`));
    await check('bite-hook');
    assert.deepEqual(p.errors.filter((e) => /derby/i.test(e)), []);
  } finally {
    await p.close();
    await new Promise((r) => srv.close(r));
  }
});
