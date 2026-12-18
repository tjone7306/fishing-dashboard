// Round 4 Chrome check (post Dec 18 2026: b4u.fish is free + ad-supported).
// The paid /paid/js/gate.js hook was removed from the public index.html, and
// PAID_UI_ON_FREE_PAGES defaults to false. This real-browser test verifies:
//  (1) Chrome never fetches /paid/js/gate.js from the public index page;
//  (2) The rendered DOM has no .b4u-locked, no .b4u-pass-bar and no "free trial" copy.
// Every non-local host is blocked, so nothing leaves the Mac.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.css': 'text/css', '.webmanifest': 'application/manifest+json' };

function serve() {
  const log = [];
  const srv = createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    if (p === '/sw.js') { res.writeHead(404); res.end(); log.push([p, 404]); return; }
    const f = path.join(ROOT, path.normalize(p));
    if (!f.startsWith(ROOT) || !existsSync(f)) { res.writeHead(404); res.end(); log.push([p, 404]); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    res.end(readFileSync(f));
    log.push([p, 200]);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, log })));
}

function dumpDom(url) {
  const prof = mkdtempSync(path.join(tmpdir(), 'b4u-hook-r4-'));
  return new Promise((resolve, reject) => {
    execFile(CHROME, ['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--virtual-time-budget=6000',
      '--window-size=390,844', '--dump-dom', url], { maxBuffer: 1 << 26 }, (err, out) => {
      rmSync(prof, { recursive: true, force: true });
      err ? reject(err) : resolve(out);
    });
  });
}

async function load() {
  const { srv, log } = await serve();
  try { return { dom: await dumpDom(`http://127.0.0.1:${srv.address().port}/`), log }; } finally { srv.close(); }
}

const skip = !existsSync(CHROME) && 'Chrome not installed';
const lakeCards = (dom) => (dom.match(/data-lake="[a-z]+"/g) || []).length;

test('public index: Chrome does not fetch any /paid/js/* files', { skip, timeout: 120000 }, async () => {
  const { dom, log } = await load();
  for (const [p] of log) {
    assert.ok(!p.startsWith('/paid/js/'), `unexpected paid request: ${p}`);
  }
  assert.ok(dom.includes('data-lake="pleasant"'));
  assert.ok(lakeCards(dom) >= 7);
});

test('public index: rendered DOM shows no locked previews, no pass bar, no trial copy', { skip, timeout: 120000 }, async () => {
  const { dom } = await load();
  assert.ok(!dom.includes('class="b4u-locked'), 'no locked preview boxes');
  assert.ok(!dom.includes('b4u-pass-bar'), 'no pass bar');
  assert.ok(!dom.includes('b4u-offer'), 'no trial offer line');
  assert.ok(!/free trial/i.test(dom), 'no "free trial" text');
  assert.ok(!/7 days free|try free/i.test(dom), 'no "7 days free" / "try free" text');
  // The paid previews slot is still in the markup, but it is empty (no script fills it).
  assert.ok(dom.includes('id="b4u-premium-previews"'));
});
