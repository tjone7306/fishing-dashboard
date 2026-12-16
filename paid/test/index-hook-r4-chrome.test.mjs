// Round 4 evidence that the index.html hook is wired in a real browser (skipped without Chrome):
//  (1) with the shipped config, Chrome fetches /paid/js/gate.js and every module it imports (200),
//      so the hook really loads, while the page stays as it was (index-hook-chrome.test.mjs);
//  (2) flipping only PAID_UI_ON_FREE_PAGES to true in a served copy of paid-config.js (the file on
//      disk is not changed) makes gate.js run end to end: locked previews appear and every free
//      lake card is still there, because PAYWALL_HIDES_FREE_FEATURES stays false.
// Every non-local host is blocked, so nothing leaves the Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { runChrome, CHROME_PATH } from '../../tests/lib/headless-chrome.mjs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = CHROME_PATH; // CHROME_BIN env override; tests/lib/headless-chrome.mjs leaves no code_sign_clone behind
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.css': 'text/css', '.webmanifest': 'application/manifest+json' };

function serve(uiOn) {
  const log = [];
  const srv = createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    if (p === '/sw.js') { res.writeHead(404); res.end(); log.push([p, 404]); return; }
    const f = path.join(ROOT, path.normalize(p));
    if (!f.startsWith(ROOT) || !existsSync(f)) { res.writeHead(404); res.end(); log.push([p, 404]); return; }
    let body = readFileSync(f);
    if (p === '/paid/js/paid-config.js') {
      const s = body.toString('utf8');
      assert.match(s, /PAID_UI_ON_FREE_PAGES: true,/); // shipped on since Dec 13 2026
      if (!uiOn) body = Buffer.from(s.replace('PAID_UI_ON_FREE_PAGES: true,', 'PAID_UI_ON_FREE_PAGES: false,')); // serve the flag off for the inert comparison
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    res.end(body);
    log.push([p, 200]);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, log })));
}

async function dumpDom(url) {
  const prof = mkdtempSync(path.join(tmpdir(), 'b4u-hook-r4-'));
  try {
    const { stdout } = await runChrome(['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--virtual-time-budget=6000',
      '--window-size=390,844', '--dump-dom', url], { chrome: CHROME, timeout: 90000, maxBuffer: 1 << 26 });
    return stdout;
  } finally { rmSync(prof, { recursive: true, force: true }); }
}

async function load(uiOn) {
  const { srv, log } = await serve(uiOn);
  try { return { dom: await dumpDom(`http://127.0.0.1:${srv.address().port}/`), log }; } finally { srv.close(); }
}

const skip = !existsSync(CHROME) && 'Chrome not installed';
const MODULES = ['/paid/js/gate.js', '/paid/js/paid-config.js', '/paid/js/pass.js', '/paid/js/placeholders.js'];
const lakeCards = (dom) => (dom.match(/data-lake="[a-z]+"/g) || []).length;

test('flag served off: Chrome loads gate.js and all its imports, and nothing paid is shown', { skip, timeout: 120000 }, async () => {
  const { dom, log } = await load(false);
  for (const m of MODULES) assert.ok(log.some(([p, s]) => p === m && s === 200), `${m} served 200`);
  assert.ok(dom.includes('data-lake="pleasant"'));
  assert.ok(!dom.includes('b4u-locked') && !dom.includes('b4u-pass-bar'));
});

test('shipped PAID_UI_ON_FREE_PAGES true vs served off: gate.js runs, adds the locked previews, free lake cards untouched', { skip, timeout: 120000 }, async () => {
  const off = await load(false), on = await load(true);
  const boxes = (on.dom.match(/class="b4u-locked/g) || []).length;
  assert.equal(boxes, 3, 'three locked previews (3D, statewide bite, hourly best)');
  assert.equal(lakeCards(on.dom), lakeCards(off.dom));
  assert.ok(lakeCards(off.dom) >= 7);
  assert.ok(!on.dom.includes('b4u-pass-bar'), 'no pass bar for a visitor with no token');
  // index.html has the #b4u-premium-previews slot (above the data-sources footer), so the previews land there.
  assert.ok(on.dom.includes('id="b4u-premium-previews"'));
});
