// Real-browser layout check of paid/market.html at 320, 390 and 1280 px (skipped when Google Chrome is not
// installed). The page runs with the flag on only inside this test, against a fake API: no Worker, no network
// (every host but 127.0.0.1 resolves to nothing). Each width runs in an iframe of that width, because headless
// Chrome won't make a window narrower than 500 px.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
const INLINE = `<script type="module">
globalThis.__B4U_MARKET_NO_AUTORUN = true;
const { mountMarket } = await import('/paid/js/market.js');
const { PAID_CONFIG } = await import('/paid/js/paid-config.js');
const NOW = Date.now(), DAY = 864e5;
const ok = (body) => ({ ok: true, status: 200, body });
const LONG = 'Shimano-Stradic-FL-3000-HG-spinning-reel-with-spare-spool-and-box';
const card = (i, o = {}) => ({ id: 'ml_card' + String(i).padStart(12, 'a'), title: i === 0 ? LONG : 'Kayak ' + i + ' with paddle and seat', price: [250000, 0, 120, 9500][i % 4], category: ['rods_reels','kayaks_paddle','tackle','boats_motors_trailers'][i % 4], condition: 'good', area: i % 2 ? 'Flagstaff' : 'North Phoenix', region: 'central', lake: i % 2 ? null : 'pleasant', photo: i === 2 ? '/icon-b4u-192.png' : null, listed_at: NOW - i * DAY, status: i === 3 ? 'sold' : 'active', ...o });
const listing = { ...card(0), description: 'Used one season.\\nSmooth drag. ' + 'Comes with the original box and a spare spool. '.repeat(6), photos: [{ thumb: '/icon-b4u-192.png', full: '/icon-b4u-192.png' }, { thumb: 'https://v.test/a.mp4' }], seller: { handle: 'Tim#4821', display_name: 'Tim', active_listings: 2 }, mine: location.search.includes('mine=1'), expires_at: NOW + 20 * DAY, renewals: 0, can_renew: true, can_message: true };
const api = {
  me: async () => ok({ handle: 'Ann#1234', screen_name: 'Ann', terms_accepted: true, can_sell: true, sell_block: null, active: 2, max_active: 10, messaging: true, paused: false }),
  meta: async () => ok({ lakes: [{ id: 'pleasant', region: 'central' }] }),
  search: async () => ok({ listings: [0,1,2,3,4,5].map((i) => card(i)), next_cursor: 'x' }),
  listing: async () => ok({ listing }),
  mine: async () => ok({ listings: [card(0, { mine: true, expires_at: NOW + 3 * DAY }), card(3, { status: 'sold' }), card(1, { status: 'pending' })], active: 2, max_active: 10 }),
};
const cfg = { ...PAID_CONFIG, SOCIAL_MARKET: true, SOCIAL_CHAT: true, WORKER_BASE: 'https://w.invalid' };
await mountMarket(document, { config: cfg, api, signedIn: true });
await new Promise((r) => setTimeout(r, 400));
const W = innerWidth, over = [];
for (const e of document.querySelectorAll('body *')) { const b = e.getBoundingClientRect(); if (b.width && (b.right > W + 1 || b.left < -1)) over.push(e.tagName + '.' + e.className + '#' + e.id + ' ' + Math.round(b.left) + '..' + Math.round(b.right)); }
const small = [...document.querySelectorAll('#mk-app button, #mk-app a, #mk-app input, #mk-app select')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && b.height < 24 && e.type !== 'checkbox' && e.type !== 'radio'; }).map((e) => e.tagName + ':' + (e.textContent || e.name).trim().slice(0, 30) + ' h=' + Math.round(e.getBoundingClientRect().height));
const price = document.querySelector('.mk-price');
const m = { W, scrollW: document.documentElement.scrollWidth, over: over.slice(0, 15), small: small.slice(0, 15), priceFont: price ? getComputedStyle(price).fontSize : null, view: document.getElementById('mk-h') && document.getElementById('mk-h').textContent, video: document.querySelectorAll('video').length, imgs: [...document.querySelectorAll('#mk-view img')].map((i) => i.getAttribute('src')) };
parent.postMessage(JSON.stringify(m), '*');
</script>`;
const html = readFileSync(path.join(ROOT, 'paid/market.html'), 'utf8')
  .replace(/<script type="module" src="\.\/js\/market\.js"><\/script>\s*<script type="module" src="\.\/js\/chat-boot\.js"><\/script>/, INLINE)
  .replace(/href="\.\/css\//g, 'href="/paid/css/');
if (!html.includes('__B4U_MARKET_NO_AUTORUN')) throw new Error('harness inject failed');
const srv = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/__h/frame.html') {
    const q = new URL(req.url, 'http://x').searchParams;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body style="margin:0"><iframe id=f style="border:0;width:${q.get('w')}px;height:1400px" src="/__h/market.html${q.get('mine') ? '?mine=1' : ''}${q.get('hash') || ''}"></iframe><script>addEventListener('message', (e) => { const p = document.createElement('pre'); p.id = 'metrics'; p.textContent = e.data; document.body.append(p); });</script>`);
    return;
  }
  if (p === '/__h/market.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); return; }
  const f = path.join(ROOT, path.normalize(p));
  if (!f.startsWith(ROOT) || !existsSync(f)) { res.writeHead(404); res.end(); return; }
  try { const b = readFileSync(f); res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); res.end(b); } catch (e) { res.writeHead(404); res.end(); }
});
const run = (args) => new Promise((resolve, reject) => {
  const prof = mkdtempSync(path.join(tmpdir(), 'b4u-mk-'));
  execFile(CHROME, ['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, '--no-first-run', '--hide-scrollbars',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--virtual-time-budget=5000', ...args], { maxBuffer: 1 << 26 }, (err, out) => {
    rmSync(prof, { recursive: true, force: true }); err ? reject(err) : resolve(out);
  });
});
const VIEWS = { browse: '#browse', detail: '#l=ml_card0aaaaaaaaaaa', owner: 'MINE#l=ml_card0aaaaaaaaaaa', new: '#new', mine: '#mine' };

test('market page: no sideways scroll, nothing off screen, no tiny tap targets, photos only, at 320/390/1280', { skip: !existsSync(CHROME) && 'Chrome not installed', timeout: 180000 }, async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/__h/frame.html`;
  try {
    for (const w of [320, 390, 1280]) for (const [v, h] of Object.entries(VIEWS)) {
      const url = `${base}?w=${w}${h.startsWith('MINE') ? '&mine=1' : ''}&hash=${encodeURIComponent(h.replace('MINE', ''))}`;
      const dom = await run(['--window-size=1300,900', '--dump-dom', url]);
      const got = /<pre id="metrics">([\s\S]*?)<\/pre>/.exec(dom);
      assert.ok(got, `${w} ${v}: the page did not finish`);
      const m = JSON.parse(got[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
      const at = `${w}px ${v}`;
      assert.equal(m.W, w, at);
      assert.equal(m.scrollW, w, `${at}: sideways scroll`);
      assert.deepEqual(m.over, [], `${at}: off screen`);
      assert.deepEqual(m.small, [], `${at}: tap targets under 24px`);
      assert.equal(m.video, 0, at);
      assert.ok(m.imgs.every((s) => !/\.mp4/.test(s)), `${at}: a video link was shown`);
      if (v === 'browse' || v === 'detail') assert.ok(parseFloat(m.priceFont) >= 18, `${at}: price in large type`);
    }
  } finally { srv.close(); }
});
