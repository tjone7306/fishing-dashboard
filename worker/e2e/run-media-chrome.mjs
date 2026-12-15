// Catch photos in a real browser: headless Chrome on the real home and pass pages, talking to the real
// Worker code in this process (D1 = node:sqlite with the real migrations, R2 in memory, OpenAI / xAI faked).
// Everything stays on 127.0.0.1: Chrome can't resolve any other host, and nothing is deployed or called.
//   node --no-deprecation worker/e2e/run-media-chrome.mjs [folder for screenshots]
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

// The Worker imports premium.config.json the wrangler way (no import attribute), which plain node refuses.
registerHooks({ load: (url, ctx, next) => (url.endsWith('.json')
  ? { format: 'module', shortCircuit: true, source: 'export default ' + readFileSync(fileURLToPath(url), 'utf8') } : next(url, ctx)) });
const { default: worker } = await import('../src/index.js');
const { mediaEnv, member, addPhoto, row, realFile } = await import('../test/media-harness.js');
const { has } = await import('../test/media-fixtures.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.argv[2] || null;
if (!existsSync(CHROME)) { console.log('Chrome not installed: skipped'); process.exit(0); }
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
const PHOTO = (n) => fileURLToPath(new URL('../test/photos/' + n, import.meta.url));
const listen = (fn) => new Promise((r) => { const s = http.createServer(fn); s.listen(0, '127.0.0.1', () => r(s)); });
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;

let passed = 0, failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); ok ? passed++ : failed++; };

// ---------- the Worker, behind a plain HTTP server ----------
let answer = { scores: { sexual: 0.01 } };
const t = mediaEnv({}, { openai: () => answer, grok: () => 'violation' });
const hits = [];
const api = await listen(async (q, s) => {
  const parts = [];
  for await (const c of q) parts.push(c);
  hits.push(`${q.method} ${q.url}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(q.headers)) if (k !== 'host' && k !== 'content-length' && k !== 'connection') headers.set(k, v);
  const r = await worker.fetch(new Request(urlOf(api) + q.url, { method: q.method, headers, body: parts.length ? Buffer.concat(parts) : undefined }), t.env, { waitUntil() {} });
  s.writeHead(r.status, Object.fromEntries(r.headers));
  s.end(Buffer.from(await r.arrayBuffer()));
});
// ---------- the site: exactly the repo's files; `on` only switches the flag and the Worker address ----------
const site = (on) => listen((q, s) => {
  let p = decodeURIComponent(new URL(q.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const f = path.join(ROOT, path.normalize(p));
  if (p === '/sw.js' || !f.startsWith(ROOT) || !existsSync(f) || !path.extname(f)) { s.writeHead(404); s.end(); return; }
  let body = readFileSync(f);
  if (p === '/paid/js/paid-config.js') {
    let c = body.toString('utf8').replace(/WORKER_BASE: '[^']*'/, `WORKER_BASE: '${urlOf(api)}'`);
    if (on) c = c.replace('SOCIAL_MEDIA: false', 'SOCIAL_MEDIA: true');
    body = Buffer.from(c);
  }
  s.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  s.end(body);
});
const siteOn = await site(true), siteOff = await site(false);
t.env.ALLOWED_ORIGINS = [urlOf(siteOn), urlOf(siteOff)].join(',');
const tim = await member(t, 'Tim');

// ---------- Chrome over its DevTools socket ----------
const profile = mkdtempSync(path.join(tmpdir(), 'b4u-media-chrome-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let err = '';
  const timer = setTimeout(() => reject(new Error('Chrome did not start')), 30000);
  chrome.stderr.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) { clearTimeout(timer); resolve(m[1]); } });
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => { ws.onopen = r; });
let seq = 0;
const waiting = new Map();
const problems = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); return; }
  if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
};
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params, sessionId })); });

async function tab(width, height = 900) {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => cdp(m, p, sessionId);
  await S('Page.enable'); await S('Runtime.enable'); await S('DOM.enable');
  await S('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 800 });
  const ev = async (expression) => {
    const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expression, what) => {
    for (let i = 0; i < 100; i++) { const v = await ev(expression).catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('timed out: ' + what);
  };
  return {
    ev, until,
    go: async (url) => { await S('Page.navigate', { url }); await until('document.readyState === "complete" && location.href !== "about:blank"', url); },
    file: async (selector, f) => {
      const { result } = await S('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
      await S('DOM.setFileInputFiles', { objectId: result.objectId, files: [f] });
    },
    key: (key, code) => S('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code }),
    shot: async (name) => { if (SHOTS) writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from((await S('Page.captureScreenshot', { format: 'png' })).data, 'base64')); },
    close: () => cdp('Target.closeTarget', { targetId }),
  };
}
const CARD = 'details.lake-card[data-lake="saguaro"]';
const signIn = (m) => `localStorage.setItem('b4u_pass_v1', ${JSON.stringify(m.token)}); localStorage.setItem('b4u_device_v1', ${JSON.stringify(m.dev)}); true`;
const openCard = (T) => T.ev(`(() => { const c = document.querySelector('${CARD}'); c.open = true; c.scrollIntoView(); return true; })()`);
const click = (T, text, root = 'document') => T.ev(`(() => { const b = [...(${root}).querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(text)} && !x.hidden); b.click(); return true; })()`);
const DLG = `document.querySelector('dialog[open]')`;
const status = `(${DLG}?.querySelector('.b4u-status')?.textContent || '')`;
const submit = (T) => T.ev(`(() => { ${DLG}.querySelector('form').requestSubmit(); return true; })()`);
/** Nothing sticks out sideways, and every button / field in `root` is a full touch target. */
const layout = (root) => `(() => { const r = ${root}; const w = document.documentElement.clientWidth;
  const bad = [...r.querySelectorAll('*')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.right > w + 1 || b.left < -1); }).length;
  const small = [...r.querySelectorAll('button, select, input:not([type=radio]):not([type=checkbox]):not([type=file])')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && b.height < 43.5; }).map((e) => e.textContent.slice(0, 30) || e.type);
  return { bad, small }; })()`;

try {
  // 1. The flag as shipped: no strip, no dialog, no /media request.
  const off = await tab(390);
  await off.go(urlOf(siteOff) + '/');
  await off.ev(signIn(tim));
  await off.go(urlOf(siteOff) + '/?again');
  await openCard(off);
  await new Promise((r) => setTimeout(r, 1500));
  check(await off.ev(`!document.querySelector('.b4u-catches, #b4u-media-style') && !performance.getEntriesByType('resource').some((r) => /media(-core)?\\.js/.test(r.name))`), 'flag off (as shipped): nothing on the page, the photo code is not even downloaded');
  check(!hits.some((h) => h.includes('/media')), 'flag off: no photo request from the browser');
  await off.close();

  // 2. Signed in, 390 px: add a real JPEG with a location, share it, see it.
  const T = await tab(390);
  await T.go(urlOf(siteOn) + '/');
  await T.ev(signIn(tim));
  await T.go(urlOf(siteOn) + '/?again');
  await openCard(T);
  await T.until(`document.querySelector('${CARD} .b4u-catches')?.textContent.includes('No shared catches yet')`, 'empty strip');
  check(true, 'lake card shows the empty Catches strip');
  await click(T, 'Add your catch', `document.querySelector('${CARD}')`);
  await T.until(DLG + ' !== null', 'dialog');
  check(await T.ev(`${DLG}.querySelector('input[type=radio]:checked').value === 'private' && !${DLG}.querySelector('input[type=checkbox]').checked`), 'dialog opens private, location off');
  await T.shot('add-390');
  const l1 = await T.ev(layout(DLG));
  check(l1.bad === 0 && l1.small.length === 0, `dialog fits 390 px, full-size touch targets ${JSON.stringify(l1)}`);

  await T.file('dialog[open] input[type=file]', PHOTO('clip.mov'));
  await submit(T);
  await T.until(`${status}.includes("Videos aren't supported")`, 'video refused');
  check(!hits.some((h) => h === 'POST /media/photos'), 'a real .mov is refused in the dialog before any request');

  await T.file('dialog[open] input[type=file]', PHOTO('real.jpg'));
  await T.ev(`(() => { const d = ${DLG}; d.querySelector('input[type=text]').value = 'Largemouth bass'; d.querySelector('input[type=number]').value = '18.5'; d.querySelector('input[value=public]').checked = true; return true; })()`);
  await submit(T);
  await T.until(`${status}.includes('Shared on Saguaro Lake')`, 'shared');
  const id = t.db.raw.prepare("SELECT id FROM media_photos WHERE state = 'approved'").get().id;
  const stored = t.r2.bytes('p/' + id);
  check(has(realFile('real.jpg'), 'SECRETCAM') && !has(stored, 'SECRETCAM') && !has(stored, 'SECRETSPOT'), 'uploaded through the real form: the stored file has no camera or place text');
  await T.key('Escape', 27);
  await T.until(`!${DLG}`, 'dialog closed');
  check(await T.until(`document.activeElement.textContent === 'Add your catch'`, 'focus back'), 'Escape closes the dialog and focus goes back to the button');
  await T.until(`(() => { const i = document.querySelector('${CARD} .b4u-thumb img'); return i && i.complete && i.naturalWidth; })()`, 'thumbnail');
  const size = await T.ev(`(() => { const i = document.querySelector('${CARD} .b4u-thumb img'); return [i.naturalWidth, i.naturalHeight, i.alt]; })()`);
  check(size[0] === 64 && size[1] === 96, `the card shows the new photo right away, the right way up (${size.slice(0, 2).join('x')} from a turned 96x64)`);
  check(size[2] === `Catch photo: Largemouth bass, 18.5 in, at Saguaro Lake, by ${tim.handle}`, `alt text: ${size[2]}`);
  await T.shot('strip-390');

  // 3. Every accepted type shows the right way up in Chrome (HEIC: Chrome can't draw it; a person checks those).
  const DRAWN = { 'real.png': '64x96', 'real.webp': await T.ev(`new Promise((r) => { const i = new Image(); i.onload = () => r(i.naturalWidth + 'x' + i.naturalHeight); i.src = 'data:image/webp;base64,${Buffer.from(realFile('real.webp')).toString('base64')}'; })`) };
  console.log('     original real.webp in Chrome: ' + DRAWN['real.webp']);
  for (const f of ['real.png', 'real.webp']) {
    const p = await addPhoto(t, tim, { visibility: 'public', lake: 'bartlett' }, realFile(f));
    const s = await T.ev(`new Promise((r) => { const i = new Image(); i.onload = () => r([i.naturalWidth, i.naturalHeight]); i.onerror = () => r(['error']); i.src = '${urlOf(api)}/media/photos/${p.id}/image'; })`);
    check(s.join('x') === DRAWN[f], `${f} is drawn the same way up as the original after stripping (${s.join('x')})`);
  }

  // 4. Signed out, other widths: the gallery shows, no add button, viewer opens, nothing sticks out.
  for (const w of [320, 1280]) {
    const G = await tab(w);
    await G.go(urlOf(siteOn) + '/');
    await G.ev('localStorage.clear(); true');
    await G.go(urlOf(siteOn) + '/?out');
    await openCard(G);
    await G.until(`document.querySelector('${CARD} .b4u-thumb img')?.naturalWidth`, 'signed-out gallery');
    const l = await G.ev(layout(`document.querySelector('${CARD} .b4u-catches')`));
    check(l.bad === 0 && l.small.length === 0 && await G.ev(`!document.querySelector('${CARD} .b4u-btn.primary') && document.querySelector('${CARD} .b4u-catches').textContent.includes('Web pass members can share')`), `${w} px signed out: gallery fits, no add button ${JSON.stringify(l)}`);
    await G.ev(`document.querySelector('${CARD} .b4u-thumb').click()`);
    await G.until(DLG + ' !== null', 'viewer');
    check(await G.ev(`![...${DLG}.querySelectorAll('button')].some((b) => b.textContent === 'Report')`), `${w} px: viewer opens, no Report while signed out`);
    await G.shot('viewer-' + w);
    await G.close();
  }

  // 5. A photo both checks refuse, then the pass page: chips, change who can see it, delete.
  await T.ev(signIn(tim)); // step 4 signed this browser out
  answer = { flagged: true, scores: { violence: 0.9 } };
  await click(T, 'Add your catch', `document.querySelector('${CARD}')`);
  await T.until(DLG + ' !== null', 'dialog');
  await T.file('dialog[open] input[type=file]', PHOTO('real.png'));
  await submit(T);
  await T.until(`${status}.includes("doesn't meet the community rules")`, 'refused photo');
  check(t.r2.objects.size === 3, 'a photo both checks refuse: plain message, file deleted');
  const P = await tab(390);
  await P.go(urlOf(siteOn) + '/paid/pass.html');
  await P.until(`document.querySelectorAll('#b4u-catches-card .b4u-mine li').length === 4`, 'your catches');
  await P.until(`document.querySelector('#b4u-catches-card img.ph')?.naturalWidth`, 'own thumbnails');
  const chips = await P.ev(`[...document.querySelectorAll('#b4u-catches-card .b4u-chip')].map((c) => c.textContent)`);
  check(chips.filter((c) => c === 'Shared').length === 3 && chips.includes('Removed'), `pass page: your catches with their state (${chips.join(', ')})`);
  const l2 = await P.ev(layout(`document.getElementById('b4u-catches-card')`));
  check(l2.bad === 0 && l2.small.length === 0, `pass page card fits 390 px, full-size touch targets ${JSON.stringify(l2)}`);
  await P.ev(`document.getElementById('b4u-catches-card').scrollIntoView()`);
  await P.shot('pass-390');
  const LI = `[...document.querySelectorAll('#b4u-catches-card li')].find((l) => l.textContent.includes('Largemouth'))`;
  await P.ev(`(() => { const s = ${LI}.querySelector('select'); s.value = 'private'; s.dispatchEvent(new Event('change')); return true; })()`);
  await P.until(`${LI}.querySelector('.b4u-chip').textContent === 'Only you'`, 'now private');
  check(row(t, id).visibility === 'private' && (await (await fetch(`${urlOf(api)}/media/lakes/saguaro/photos`)).json()).photos.length === 0, 'made private from the pass page: out of the gallery');
  await P.ev('window.confirm = () => true; true');
  await P.ev(`(() => { [...${LI}.querySelectorAll('button')].find((b) => b.textContent === 'Delete').click(); return true; })()`);
  await P.until(`document.querySelectorAll('#b4u-catches-card .b4u-mine li').length === 3`, 'deleted');
  check(!row(t, id) && !t.r2.objects.has('p/' + id) && await P.ev(`document.querySelector('#b4u-catches-card [role=status]').textContent.includes('Photo deleted.')`), 'deleted from the pass page: record and file gone, and it says so');

  const ours = problems.filter((p) => /media/.test(p));
  check(ours.length === 0, `no script errors from the photo code ${ours.join(' | ')}`);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  ws.close();
  const gone = new Promise((r) => chrome.once('exit', r));
  chrome.kill(); // the Chrome started above, nothing else
  await Promise.race([gone, new Promise((r) => setTimeout(r, 8000))]);
  for (const s of [api, siteOn, siteOff]) { s.closeAllConnections(); s.close(); }
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`\nphotos in headless Chrome: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
