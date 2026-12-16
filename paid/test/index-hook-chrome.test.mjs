// Real-browser check of the index.html hook (skipped when Google Chrome is not installed).
// Loads the page three ways from a local server and compares the rendered DOM after the page's own
// scripts ran: (A) index.html without the hook line, (B) with the hook but /paid/js/gate.js
// answering 404 (gate.js failed to load), (C) with the hook and gate.js served (shipped defaults).
// All three must render the same <body>. Every non-local host is blocked
// (--host-resolver-rules), so the page's outside calls (Firebase, geo lookup) fail fast and are
// never sent.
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
const HOOK = '<!--b4u-paid-hook--><script type="module" src="/paid/js/gate.js"></script><!--/b4u-paid-hook-->\n';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.css': 'text/css', '.webmanifest': 'application/manifest+json' };

function serve(mode) {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const page = mode === 'nohook' ? html.replace(HOOK, '') : html;
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = decodeURIComponent(u.pathname);
    if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); return; }
    if (mode === 'gate404' && p === '/paid/js/gate.js') { res.writeHead(404); res.end('not found'); return; }
    if (p === '/sw.js') { res.writeHead(404); res.end(); return; } // no service worker between runs
    const f = path.join(ROOT, path.normalize(p));
    if (!f.startsWith(ROOT) || !existsSync(f)) { res.writeHead(404); res.end(); return; }
    try {
      let body = readFileSync(f);
      // The shipped flag is now on (Dec 13 2026); this test is about the inert path, so serve it off.
      if (p === '/paid/js/paid-config.js') body = Buffer.from(body.toString('utf8').replace('PAID_UI_ON_FREE_PAGES: true,', 'PAID_UI_ON_FREE_PAGES: false,'));
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
      res.end(body);
    } catch (e) { res.writeHead(404); res.end(); }
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function dumpDom(url) {
  const prof = mkdtempSync(path.join(tmpdir(), 'b4u-hook-'));
  try {
    const { stdout } = await runChrome(['--headless=new', '--disable-gpu', `--user-data-dir=${prof}`, '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--virtual-time-budget=6000',
      '--window-size=1200,900', '--dump-dom', url], { chrome: CHROME, timeout: 90000, maxBuffer: 1 << 26 });
    return stdout;
  } finally { rmSync(prof, { recursive: true, force: true }); }
}

const body = (html) => html.replace(HOOK.trim(), '').replace(/^[\s\S]*?<body[^>]*>/, '').replace(/<\/body>[\s\S]*$/, '')
  .replace(/\s+/g, ' ').trim();

test('page renders the same with no hook, a failed gate.js and the shipped gate.js', { skip: !existsSync(CHROME) && 'Chrome not installed', timeout: 120000 }, async () => {
  const out = {};
  for (const mode of ['nohook', 'gate404', 'gate']) {
    const srv = await serve(mode);
    try { out[mode] = await dumpDom(`http://127.0.0.1:${srv.address().port}/`); } finally { srv.close(); }
  }
  for (const k of Object.keys(out)) {
    assert.ok(out[k].includes('data-lake="pleasant"'), `${k}: page rendered`);
    assert.ok(!out[k].includes('b4u-locked') && !out[k].includes('b4u-pass-bar'), `${k}: no paid boxes`);
  }
  // Inline scripts render time-based text (clocks, "updated" ages); compare with digits masked.
  const norm = (s) => body(s).replace(/\d+/g, '#');
  assert.equal(norm(out.gate404), norm(out.nohook), 'a failed gate.js load changed the page');
  assert.equal(norm(out.gate), norm(out.nohook), 'gate.js with the shipped defaults changed the page');
});
