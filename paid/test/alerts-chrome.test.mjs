// Lake alerts in a real browser (skipped when Google Chrome is not installed): the real pages and the real Worker
// code, joined by a local server. Storage is in memory; email and push are recorders; every host except
// 127.0.0.1 is blocked in Chrome and fetch is blocked in this process, so nothing can be sent.
// ALERTS_SHOTS=<folder> also saves screenshots at 320, 390 and 1280 px.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { registerHooks } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const skip = !existsSync(CHROME) && 'Chrome not installed';
const SHOTS = process.env.ALERTS_SHOTS || '';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
const DEV = 'devCHROMEALERTTEST0001';
const ID = 'c'.repeat(32);

let W = null, chrome = null, cdp = null, prof = null, srv = null, base = '', realFetch = null;

/** The Worker with one paid member, plus the site around it. */
async function makeWorld() {
  // The Worker imports JSON the way its bundler allows; plain Node wants an import attribute.
  registerHooks({ load: (url, ctx, next) => (url.startsWith('file:') && url.endsWith('.json') ? { format: 'module', shortCircuit: true, source: 'export default ' + readFileSync(new URL(url), 'utf8') } : next(url, ctx)) });
  const { default: worker } = await import('../../worker/src/index.js');
  const { makeEnv } = await import('../../worker/test/helpers.js');
  const { FakeD1 } = await import('../../worker/test/chat-fakes.js');
  const { signToken } = await import('../../worker/src/token.js');
  const { putAccount } = await import('../../worker/src/store.js');
  const { runAlerts } = await import('../../worker/src/alerts/evaluate.js');
  const { phxDate, phxAt } = await import('../../worker/src/alerts/config.js');
  const t = makeEnv();
  const w = { t, flag: true, paths: [], mail: [], pushes: [], worker, runAlerts, phxDate, phxAt };
  w.reset = async () => {
    t.env.ACCOUNTS.m.clear();
    const db = new FakeD1();
    db.raw.exec(readFileSync(path.join(ROOT, 'worker/migrations/0100_alerts.sql'), 'utf8'));
    Object.assign(t.env, { __now: () => Date.now(), CHAT_DB: db, SOCIAL_ALERTS: 'on', SOCIAL_PLANS: 'off', SOCIAL_ALERTS_PUSH: 'on', VAPID_PRIVATE_KEY: 'unused-by-the-fake',
      VAPID_PUBLIC_KEY: Buffer.from([4, ...Array(64).fill(7)]).toString('base64url'),
      __alertsEmail: async (env, m) => { w.mail.push(m); }, __alertsPush: async (env, s, m) => { w.pushes.push(m); return { ok: true, status: 201 }; } });
    w.db = db; w.flag = true; w.paths.length = w.mail.length = w.pushes.length = 0;
    await putAccount(t.env, { id: ID, email: 'angler@example.com', paid_until: Date.now() + 300 * 864e5, devices: [{ id: DEV, at: Date.now() }] }, Date.now());
    const sec = Math.floor(Date.now() / 1000);
    w.token = await signToken(t.env.HMAC_SECRET, { sub: ID, st: 'paid', iat: sec, exp: sec + 200 * 86400 });
  };
  // The real score file, moved to start today, with two scores the tests know.
  w.bite = () => {
    const doc = JSON.parse(readFileSync(path.join(ROOT, 'lake/az/bite-statewide.json'), 'utf8'));
    const now = Date.now();
    doc.generated_at = new Date(now).toISOString(); doc.today = phxDate(now);
    for (const l of doc.lakes) {
      l.ok = true; l.weather_stale = false;
      l.days.forEach((d, i) => { d.date = phxDate(now, i); if (l.key === 'saguaro') d.score = i === 1 ? 83 : 41; });
    }
    return doc;
  };
  await w.reset();
  return w;
}
async function handle(req, res) {
  const u = new URL(req.url, base);
  if (u.pathname.startsWith('/w/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const p = u.pathname.slice(2);
    W.paths.push(`${req.method} ${p}`);
    const h = new Headers(); for (const [k, v] of Object.entries(req.headers)) if (!['host', 'connection', 'content-length'].includes(k)) h.set(k, String(v));
    const r = await W.worker.fetch(new Request('https://w.test' + p + u.search, { method: req.method, headers: h, body: chunks.length ? Buffer.concat(chunks) : undefined }), W.t.env);
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); return;
  }
  if (u.pathname === '/lake/az/bite-statewide.json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(W.bite())); return; }
  const f = path.join(ROOT, path.normalize(decodeURIComponent(u.pathname)));
  if (!f.startsWith(ROOT + path.sep) || !existsSync(f) || !path.extname(f)) { res.writeHead(404); res.end(); return; }
  let body = readFileSync(f);
  if (u.pathname === '/paid/js/paid-config.js') {
    let s = body.toString('utf8').replace(/WORKER_BASE: '[^']*'/, `WORKER_BASE: '${base}/w'`).replace(/SOCIAL_PLANS: \w+/, 'SOCIAL_PLANS: false');
    if (W.flag) s = s.replace('SOCIAL_ALERTS: false', 'SOCIAL_ALERTS: true');
    body = Buffer.from(s);
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(body);
}

/** A tiny DevTools client over Node's own WebSocket. */
async function connect(port) {
  const list = await new Promise((resolve, reject) => {
    get(`http://127.0.0.1:${port}/json/list`, (r) => { let s = ''; r.on('data', (c) => { s += c; }); r.on('end', () => resolve(JSON.parse(s))); }).on('error', reject);
  });
  const ws = new WebSocket(list.find((x) => x.type === 'page').webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const wait = new Map(); const problems = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { const w = wait.get(m.id); wait.delete(m.id); if (m.error) w.j(new Error(m.error.message)); else w.r(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((r, j) => { wait.set(++id, { r, j }); ws.send(JSON.stringify({ id, method, params })); });
  return { send, problems, close: () => ws.close() };
}
const js = async (expression) => {
  const r = await cdp.send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const until = async (cond, what) => {
  for (let i = 0; i < 200; i++) { if (await js(`return !!(${cond})`).catch(() => false)) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`timed out waiting for: ${what || cond}`);
};
const STATUS = `document.querySelector('#alerts .b4u-alert-status')`;

/** Open a page signed in. Push is faked in the page (a real subscription would need Google's servers). */
let boot = null;
async function open(page, { width = 390, signedIn = true, pushOn = false } = {}) {
  if (boot) await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: boot });
  boot = (await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (!sessionStorage.seeded) { sessionStorage.seeded = 1; localStorage.clear(); ${signedIn ? `localStorage.setItem('b4u_pass_v1', ${JSON.stringify(W.token)});` : ''} localStorage.setItem('b4u_device_v1', '${DEV}'); ${pushOn ? "localStorage.fakePush = '1';" : ''} }
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/chrome', options: {}, toJSON: () => ({ endpoint: sub.endpoint, keys: { p256dh: '${Buffer.from([4, ...Array(64).fill(9)]).toString('base64url')}', auth: '${Buffer.alloc(16, 5).toString('base64url')}' } }), unsubscribe: async () => { delete localStorage.fakePush; return true; } };
    const reg = { pushManager: { getSubscription: async () => (localStorage.fakePush ? sub : null), subscribe: async () => { localStorage.fakePush = '1'; return sub; } } };
    navigator.serviceWorker.register = async () => reg; navigator.serviceWorker.getRegistration = async () => reg;
    Notification.requestPermission = async () => 'granted';` })).identifier;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: width < 500 ? 780 : 900, deviceScaleFactor: 1, mobile: width < 500 });
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await cdp.send('Page.navigate', { url: `${base}/blank.svg` }).catch(() => {});
  await cdp.send('Page.navigate', { url: base + page });
  await until(`document.readyState === 'complete' && location.pathname === ${JSON.stringify(page.split('#')[0])}`, 'page load');
  cdp.problems.length = 0;
}
async function fresh(page, o) { await js('try { sessionStorage.clear(); } catch (e) {}').catch(() => {}); return open(page, o); }
async function shot(name, sel) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const clip = sel ? await js(`const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: 0, y: Math.max(0, r.top + scrollY - 12), width: innerWidth, height: r.height + 24, scale: 1 };`) : undefined;
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, ...(clip ? { clip } : {}) });
  writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.data, 'base64'));
}
/** Layout problems inside `sel`: sideways scroll, controls off screen, tap targets under 44 px. */
const layout = (sel) => js(`
  const out = []; const root = document.querySelector(${JSON.stringify(sel)});
  if (document.documentElement.scrollWidth > innerWidth) out.push('page scrolls sideways: ' + document.documentElement.scrollWidth);
  for (const e of root.querySelectorAll('button, select, label.switch')) {
    const r = e.getBoundingClientRect(); if (!r.width) continue;
    const n = (e.id || e.textContent).slice(0, 40);
    if (r.height < 43.5) out.push(n + ' is ' + r.height + ' px high');
    if (r.left < 0 || r.right > innerWidth + 0.5) out.push(n + ' is off screen');
  }
  return out;`);
const subs = () => W.db.raw.prepare('SELECT lake, threshold, channels, paused FROM alert_subs ORDER BY lake').all().map((r) => ({ ...r }));

before(async () => {
  if (skip) return;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { throw new Error('network blocked in tests: ' + u); };
  W = await makeWorld();
  srv = createServer((q, s) => handle(q, s).catch((e) => { s.writeHead(500); s.end(String(e)); }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
  prof = mkdtempSync(path.join(tmpdir(), 'b4u-alerts-'));
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', `--user-data-dir=${prof}`, '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const port = await new Promise((resolve, reject) => {
    let s = ''; chrome.stderr.on('data', (c) => { s += c; const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(s); if (m) resolve(m[1]); });
    chrome.on('exit', () => reject(new Error('Chrome exited: ' + s.slice(-300))));
  });
  cdp = await connect(port);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
});
after(async () => {
  if (skip) return;
  if (cdp) { await cdp.send('Browser.close').catch(() => {}); cdp.close(); }
  if (chrome && chrome.exitCode === null) await new Promise((r) => { chrome.on('exit', r); setTimeout(() => { chrome.kill(); r(); }, 5000).unref(); });
  if (srv) { srv.closeAllConnections(); srv.close(); }
  if (prof) rmSync(prof, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  globalThis.fetch = realFetch;
});

test('flag off (as shipped): no card, no bell, no /alerts request', { skip, timeout: 60000 }, async () => {
  await W.reset(); W.flag = false;
  await fresh('/paid/pass.html'); await until(`!document.getElementById('status-card').hidden`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await js(`return document.querySelectorAll('#alerts, [id^=b4u-alert]').length`), 0);
  await fresh('/paid/bite.html'); await until(`document.querySelector('#table button.row')`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await js(`return document.querySelectorAll('[id^=b4u-alert]').length`), 0);
  assert.deepEqual(W.paths.filter((p) => p.includes('/alerts')), []);
});

for (const width of [320, 390, 1280]) {
  test(`pass page at ${width} px: add, change, pause, quiet hours, test email, stop all`, { skip, timeout: 60000 }, async () => {
    await W.reset();
    await fresh('/paid/pass.html', { width });
    await until(`document.getElementById('b4u-alert-add-lake')`, 'the card');
    assert.deepEqual(await layout('#alerts'), []);
    for (const lake of ['saguaro', 'sancarlos', 'horseshoe']) {
      await js(`document.getElementById('b4u-alert-add-lake').value = '${lake}'; document.querySelector('#alerts form button').click();`);
      await until(`${STATUS}.textContent.startsWith('Alert added') && !document.querySelector('#b4u-alert-add-lake option[value=${lake}]')`, lake);
    }
    assert.deepEqual(subs().map((s) => s.lake), ['horseshoe', 'saguaro', 'sancarlos']);
    assert.deepEqual(await layout('#alerts'), []);
    assert.equal(await js(`return new Set([...document.querySelectorAll('.b4u-alerts-row')].flatMap((r) => [[...r.querySelectorAll('button')].map((b) => b.getBoundingClientRect().top).join()].filter((t) => new Set(t.split(',')).size > 1))).size`), 0, 'Pause and Remove share a line');
    await until(`getComputedStyle(${STATUS}).position === 'static'`, 'the message settles, off the rows');
    await shot(`pass-${width}`, '#alerts');
    // The answer to a tap is on screen, wherever in the card the tap was.
    await js(`const s = document.querySelector('.b4u-alerts-row select'); s.focus(); s.scrollIntoView({ block: 'center' }); s.value = '85'; s.dispatchEvent(new Event('change'));`);
    await until(`${STATUS}.textContent.includes('alert at 85+')`);
    assert.equal(subs().find((s) => s.lake === 'saguaro').threshold, 85);
    assert.equal(await js(`const r = ${STATUS}.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight;`), true, 'status line in view');
    assert.match(await js('return document.activeElement.id'), /^b4u-alert-t-al_/, 'focus stays on the control');
    await js(`document.querySelector('[aria-label="Pause Saguaro alert"]').click();`);
    await until(`document.querySelector('[aria-label="Resume Saguaro alert"]')`);
    await js(`const e = document.getElementById('b4u-alert-quiet-end'); e.value = '1230'; e.dispatchEvent(new Event('change'));`); // 9 PM to 8:30 PM
    await until(`${STATUS}.textContent.includes('at least an hour a day')`, 'refused quiet hours');
    assert.equal(await js(`return document.getElementById('b4u-alert-quiet-end').value`), '360', 'a refused change is undone');
    await js(`document.getElementById('b4u-alert-test-email').click();`);
    await until(`${STATUS}.textContent === 'Test email sent.'`);
    assert.deepEqual(W.mail.map((m) => [m.to, m.subject]), [['angler@example.com', 'Test alert from b4u.fish']]);
    await js(`[...document.querySelectorAll('#alerts button')].find((b) => b.textContent === 'Stop all alerts').click();`);
    await until(`document.querySelector('#alerts').textContent.includes('No lake alerts yet')`);
    assert.deepEqual(subs(), []);
    assert.deepEqual(cdp.problems, []);
  });

  test(`bite page at ${width} px: the bell, the panel and the alert's own link`, { skip, timeout: 60000 }, async () => {
    await W.reset();
    const tomorrow = W.phxDate(Date.now(), 1);
    await fresh(`/paid/bite.html#lake=saguaro&day=${tomorrow}`, { width });
    await until(`document.getElementById('b4u-alert-bell') && document.getElementById('lakename').textContent === 'Saguaro'`, 'the linked lake');
    assert.equal(await js(`return document.querySelector('#days .sel').dataset.d`), tomorrow, 'opens on the day the alert is about');
    assert.match(await js(`return document.getElementById('best').textContent`), /Bite score 83\/100/);
    await js(`document.getElementById('b4u-alert-bell').click();`);
    assert.equal(await js('return document.activeElement.id'), 'b4u-alert-threshold');
    assert.deepEqual(await layout('#b4u-alert-panel'), []);
    assert.ok(await js(`return document.getElementById('b4u-alert-bell').getBoundingClientRect().height`) >= 43.5);
    await js(`await Promise.all(document.getElementById('b4u-alert-panel').getAnimations().map((a) => a.finished));`);
    await shot(`bite-${width}`, '#b4u-alert-panel');
    await js(`document.getElementById('b4u-alert-threshold').value = '80'; document.querySelector('#b4u-alert-panel .primary').click();`);
    await until(`document.getElementById('b4u-alert-bell').textContent === 'Alert on: 80+'`);
    assert.deepEqual(subs(), [{ lake: 'saguaro', threshold: 80, channels: 'email', paused: 0 }]);
    // Another lake: the bell follows.
    await js(`document.querySelector('#table button.row[data-key=alamo]').click();`);
    await until(`document.getElementById('b4u-alert-bell').textContent === 'Alert me when it turns on'`);
    assert.deepEqual(cdp.problems, []);
  });
}

test('push: on for this browser, kept when edited elsewhere, stopped by signing out', { skip, timeout: 60000 }, async () => {
  await W.reset();
  await fresh('/paid/pass.html');
  await until(`document.getElementById('b4u-alert-push-toggle')`);
  await js(`document.getElementById('b4u-alert-add-lake').value = 'saguaro'; document.querySelector('#alerts form button').click();`);
  await until(`document.querySelector('[aria-label="Pause Saguaro alert"]')`);
  await js(`document.getElementById('b4u-alert-push-toggle').click();`);
  await until(`document.getElementById('b4u-alert-push-toggle').getAttribute('aria-pressed') === 'true'`);
  assert.equal(subs()[0].channels, 'email,push');
  // Same member, a browser without notifications: saving a new line must not switch the other browser off.
  await fresh('/paid/bite.html#lake=saguaro');
  await until(`document.getElementById('b4u-alert-bell')?.textContent === 'Alert on: 70+'`);
  await js(`document.getElementById('b4u-alert-bell').click(); document.getElementById('b4u-alert-threshold').value = '75';`);
  assert.equal(await js(`return document.getElementById('b4u-alert-push').checked`), false);
  await js(`document.querySelector('#b4u-alert-panel .primary').click();`);
  await until(`document.getElementById('b4u-alert-bell').textContent === 'Alert on: 75+'`);
  assert.deepEqual(subs()[0], { lake: 'saguaro', threshold: 75, channels: 'email,push', paused: 0 });
  // Sign out on the browser that has them on.
  await fresh('/paid/pass.html', { pushOn: true });
  await until(`document.getElementById('b4u-alert-push-toggle')`);
  await js(`document.getElementById('signout').click();`);
  await until(`!document.getElementById('alerts')`, 'card gone after sign-out');
  assert.equal(await js('return localStorage.fakePush || null'), null, 'this browser no longer gets the account\'s alerts');
  assert.deepEqual(cdp.problems, []);
});

test('push-only alert with no browser left: says so, one tap moves it to email', { skip, timeout: 60000 }, async () => {
  await W.reset();
  W.db.raw.prepare("INSERT INTO alert_subs (id, account_id, lake, threshold, channels, created_at, updated_at) VALUES ('al_AAAAAAAAAAAAAAAA', ?, 'saguaro', 72, 'push', 1, 1)").run(ID);
  await fresh('/paid/pass.html', { width: 320 });
  await until(`document.querySelector('.b4u-alert-warn')`);
  assert.equal(await js(`return document.getElementById('b4u-alert-t-al_AAAAAAAAAAAAAAAA').value`), '72', 'a line set elsewhere is shown as it is');
  assert.deepEqual(await layout('#alerts'), []);
  await shot('warn-320', '#alerts');
  assert.notEqual(await js(`return getComputedStyle(document.querySelector('.b4u-alert-warn')).animationName`), 'none');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await js(`return getComputedStyle(document.querySelector('.b4u-alert-warn')).animationName`), 'none');
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  await js(`document.querySelector('.b4u-alert-warn button').click();`);
  await until(`!document.querySelector('.b4u-alert-warn')`);
  assert.equal(subs()[0].channels, 'push,email');
});

test('whole path: set an alert in the page, the hourly run mails it, its link stops it', { skip, timeout: 60000 }, async () => {
  await W.reset();
  await fresh('/paid/bite.html#lake=saguaro');
  await until(`document.getElementById('b4u-alert-bell')?.textContent === 'Alert me when it turns on'`);
  await js(`document.getElementById('b4u-alert-bell').click(); document.querySelector('#b4u-alert-panel .primary').click();`);
  await until(`document.getElementById('b4u-alert-bell').textContent === 'Alert on: 70+'`);
  const at = W.phxAt(Date.now(), 16 * 60); // 4 PM Arizona: tomorrow's 83
  const r = await W.runAlerts(W.t.env, at, { fetch: async (u) => { assert.equal(u, 'https://b4u.fish/lake/az/bite-statewide.json'); return Response.json({ ...W.bite(), generated_at: new Date(at).toISOString() }); } });
  assert.equal(r.sent, 1);
  const mail = W.mail[0];
  assert.equal(mail.subject, 'Saguaro turned on: 83');
  const link = new URL(/Stop alerts for Saguaro: (\S+)/.exec(mail.text)[1]);
  await fresh('/w' + link.pathname + link.search, { signedIn: false }).catch(() => {});
  await until(`document.querySelector('button')?.textContent === 'Stop alerts'`);
  await shot('unsubscribe-390');
  assert.equal(subs().length, 1);
  assert.equal((await W.worker.fetch(new Request(link, { method: 'POST' }), W.t.env)).status, 200);
  assert.deepEqual(subs(), []);
});
