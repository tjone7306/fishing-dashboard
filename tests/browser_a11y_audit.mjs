#!/usr/bin/env node
// Accessibility + "key facts" measurements in headless Chrome (Dec 15 2026 audit, see AUDIT.md). Optional
// helper like tests/browser_audit.mjs: needs Google Chrome, no npm packages, not part of unittest.
//
//   node tests/browser_a11y_audit.mjs                      # prints a summary, default pages
//   node tests/browser_a11y_audit.mjs out.json /,/lake/az/roosevelt/
//
// Each page is loaded at 375x780 (phone) and 1280x800 (desktop). Reports:
//   contrast     text under WCAG AA (4.5:1, 3:1 large). Gradient backgrounds are checked against their
//                worst colour stop, so a hit on a gradient is a lead to check by hand, not a verdict
//                (the homepage hero always shows up here; its text sits on a dark scrim).
//   noname       links / buttons / inputs with no accessible name, images with no alt
//   labels       form controls named only by title or placeholder
//   clickNoKbd   click targets that are not keyboard-reachable
//   focus        (desktop) Tab through the page: stops with no visible focus ring, hidden or off-screen stops
//   facts        lake pages: where the #live-stats rows sit relative to the first screen, and their type size
//   requests     every request the page makes (third-party hosts are blocked, but still listed)
// Network: only the local server and the static hosts in ALLOW are reachable.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.argv[2] && !process.argv[2].startsWith('/') || (process.argv[2] || '').endsWith('.json') ? process.argv[2] : null;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ALLOW = ['127.0.0.1', 'tjone7306.github.io', 'unpkg.com'];
const PAGES = (process.argv[3] || '/,/lake/az/,/lake/az/roosevelt/,/lake/az/alamo/,/lake/az/apache/,/lake/az/bartlett/,/lake/az/canyon/,/lake/az/lake-pleasant/,/lake/az/saguaro/,/privacy/,/satellite/').split(',');
const VIEWS = [[375, 780, true], [1280, 800, false]];
const PORT = 8793, DBG = 9379;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const IN_PAGE = `(() => {
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    if (!(r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none')) return false;
    let p = el; while (p && p.nodeType === 1) { if (+getComputedStyle(p).opacity < 0.05) return false; p = p.parentElement; } return true; };
  const name = el => { let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id;
    const c = (el.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.'); if (c) s += '.' + c;
    const t = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 30); return t ? s + ' "' + t + '"' : s; };
  const out = { contrast: [], unmeasured: [], noname: [], clickNoKbd: [], labels: [], facts: null, doc: { h: document.documentElement.scrollHeight, vh: innerHeight, vw: innerWidth } };
  const lum = c => { const a = c.slice(0,3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
  const parseAll = s => [...s.matchAll(/rgba?\\(([^)]+)\\)/g)].map(m => { const p = m[1].split(/[ ,/]+/).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; });
  const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])).concat([1]);
  // returns list of candidate opaque backgrounds (several when gradients are involved), or null for images
  const bgsOf = el => { const layers = []; let p = el;
    while (p && p.nodeType === 1) { const s = getComputedStyle(p);
      const bi = s.backgroundImage;
      const c = parseAll(s.backgroundColor)[0];
      if (bi !== 'none') { if (/url\\(/.test(bi)) return null; const stops = parseAll(bi); if (stops.length) layers.push({ grad: stops, base: c }); }
      else if (c && c[3] > 0) layers.push({ solid: c });
      if (bi === 'none' && c && c[3] >= 0.999) break;
      p = p.parentElement; }
    let cands = [[10, 20, 32, 1]];
    for (let i = layers.length - 1; i >= 0; i--) { const L = layers[i];
      if (L.solid) cands = cands.map(b => over(L.solid, b));
      else { if (L.base && L.base[3] > 0) cands = cands.map(b => over(L.base, b));
        const next = []; for (const b of cands) for (const st of L.grad) next.push(over(st, b)); cands = next.slice(0, 64); } }
    return { cands, grad: layers.some(l => l.grad) }; };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seenC = new Set();
  while (walker.nextNode()) {
    const n = walker.currentNode, el = n.parentElement;
    if (!el || !n.nodeValue.trim() || !vis(el) || el.closest('svg,script,style,noscript')) continue;
    const s = getComputedStyle(el), fs = parseFloat(s.fontSize);
    const fg0 = parseAll(s.color)[0]; const b = bgsOf(el);
    if (!b) { const k = name(el); if (!seenC.has('u' + k)) { seenC.add('u' + k); out.unmeasured.push(k); } continue; }
    if (!fg0) continue;
    let worst = 99, wbg = null;
    for (const bg of b.cands) { const fg = over(fg0, bg); const l1 = lum(fg), l2 = lum(bg); const r = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); if (r < worst) { worst = r; wbg = bg; } }
    const large = fs >= 24 || (fs >= 18.66 && +s.fontWeight >= 700);
    if (worst < (large ? 3 : 4.5)) { const k = name(el) + ' | ' + worst.toFixed(2) + ':1 | fg ' + s.color + ' bg rgb(' + wbg.slice(0,3).map(Math.round) + ')' + (b.grad ? ' (gradient worst stop)' : '') + ' | ' + fs.toFixed(1) + 'px/' + s.fontWeight; if (!seenC.has(k)) { seenC.add(k); out.contrast.push(k); } }
  }
  const accName = el => { const al = el.getAttribute('aria-label'); if (al && al.trim()) return al;
    const lb = el.getAttribute('aria-labelledby'); if (lb) { const t = lb.split(/\\s+/).map(i => (document.getElementById(i) || {}).textContent || '').join(' ').trim(); if (t) return t; }
    if (el.labels && el.labels.length) return [...el.labels].map(l => l.textContent).join(' ').trim();
    const t = (el.textContent || '').trim(); if (t) return t;
    const img = el.querySelector && el.querySelector('img[alt]:not([alt=""]),svg[aria-label],[aria-label]'); if (img) return img.getAttribute('alt') || img.getAttribute('aria-label');
    return (el.getAttribute('title') || '').trim(); };
  for (const el of document.querySelectorAll('a[href],button,summary,select,textarea,input:not([type=hidden]),[role=button],[role=tab],[tabindex]:not([tabindex="-1"])')) {
    if (!vis(el)) continue;
    if (!accName(el)) out.noname.push(name(el) + (el.placeholder ? ' placeholder="' + el.placeholder + '"' : ''));
    else if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && !(el.labels && el.labels.length) && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) out.labels.push(name(el) + ' (name only from title/placeholder)');
  }
  const seenK = new Set();
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('a[href],button,summary,input,select,textarea,label,[tabindex],[role=button]')) continue;
    const s = getComputedStyle(el);
    const own = el.hasAttribute('onclick') || (s.cursor === 'pointer' && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== 'pointer'));
    if (!own || !vis(el)) continue;
    const k = name(el); if (!seenK.has(k)) { seenK.add(k); out.clickNoKbd.push(k + (el.hasAttribute('onclick') ? ' [onclick]' : ' [cursor:pointer]')); }
  }
  for (const img of document.images) if (vis(img) && !img.hasAttribute('alt')) out.noname.push('img no alt ' + img.src.slice(-40));
  const ls = document.getElementById('live-stats');
  if (ls) { const y = el => Math.round(el.getBoundingClientRect().top + scrollY);
    const map = document.getElementById('map-card'); const h1 = document.querySelector('h1');
    out.facts = { h1Top: y(h1), mapTop: map ? y(map) : null, mapH: map ? Math.round(map.getBoundingClientRect().height) : null,
      rows: [...ls.querySelectorAll('li')].map(li => { const k = li.querySelector('.k'), v = li.querySelector('.v'); const sv = getComputedStyle(v), sk = getComputedStyle(k);
        return { k: k.textContent, v: v.textContent, top: y(li), bottom: y(li) + Math.round(li.getBoundingClientRect().height), vfs: sv.fontSize, vfw: sv.fontWeight, vcol: sv.color, kfs: sk.fontSize }; }) }; }
  out.headings = [...document.querySelectorAll('h1,h2,h3,h4')].filter(vis).map(h => h.tagName + ' ' + h.textContent.trim().slice(0, 50) + ' @' + Math.round(h.getBoundingClientRect().top + scrollY));
  return JSON.stringify(out);
})()`;
const FOCUS = `(() => { const el = document.activeElement; if (!el || el === document.body) return JSON.stringify(null);
  const s = getComputedStyle(el), r = el.getBoundingClientRect();
  let hidden = !(r.width > 0 && r.height > 0) || s.visibility === 'hidden'; let p = el; while (p && p.nodeType === 1) { if (+getComputedStyle(p).opacity < 0.05) hidden = true; p = p.parentElement; }
  let s2 = el.tagName.toLowerCase(); if (el.id) s2 += '#' + el.id; const c = (el.getAttribute('class') || '').trim().split(/\\s+/).slice(0,2).join('.'); if (c) s2 += '.' + c;
  s2 += ' "' + (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g,' ').slice(0, 28) + '"';
  const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 1) || (s.boxShadow && s.boxShadow !== 'none');
  return JSON.stringify({ n: s2, ring, outline: s.outlineStyle + ' ' + s.outlineWidth + ' ' + s.outlineColor, hidden, off: r.right < 0 || r.left > innerWidth, y: Math.round(r.top + scrollY) }); })()`;
class CDP {
  constructor(url) { this.id = 0; this.wait = new Map(); this.ev = []; this.ws = new WebSocket(url);
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && this.wait.has(m.id)) { const [res, rej] = this.wait.get(m.id); this.wait.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } else if (m.method) this.ev.push(m); }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => this.wait.set(id, [res, rej])); }
  close() { this.ws.close(); }
}
const profile = resolve(tmpdir(), 'b4u-a11y-audit-' + process.pid);
const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-background-networking',
  `--host-resolver-rules=MAP * ~NOTFOUND, ${ALLOW.map(h => 'EXCLUDE ' + h).join(', ')}`, 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { chrome.kill(); } catch {} try { server.kill(); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);
async function main() {
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${DBG}/json/version`); break; } catch { await sleep(200); } }
  const report = [];
  for (const page of PAGES) for (const [width, height, mobile] of VIEWS) {
    const t = await (await fetch(`http://127.0.0.1:${DBG}/json/new?about:blank`, { method: 'PUT' })).json();
    const c = new CDP(t.webSocketDebuggerUrl); await c.ready;
    await c.send('Page.enable'); await c.send('Runtime.enable'); await c.send('Network.enable');
    await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile });
    await c.send('Emulation.setGeolocationOverride', {});
    await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT}${page}` });
    await sleep(4000);
    const r = await c.send('Runtime.evaluate', { expression: IN_PAGE, returnByValue: true });
    const res = JSON.parse(r.result.value);
    // network summary
    const reqs = {}; for (const m of c.ev) { if (m.method === 'Network.requestWillBeSent') reqs[m.params.requestId] = { url: m.params.request.url, type: m.params.type };
      if (m.method === 'Network.loadingFinished' && reqs[m.params.requestId]) reqs[m.params.requestId].bytes = m.params.encodedDataLength;
      if (m.method === 'Network.loadingFailed' && reqs[m.params.requestId]) reqs[m.params.requestId].failed = m.params.errorText; }
    res.requests = Object.values(reqs).filter(q => !q.url.startsWith('data:'));
    // keyboard walk (desktop only)
    res.focus = [];
    if (!mobile) { const seen = new Set();
      for (let i = 0; i < 160; i++) {
        await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        const f = JSON.parse((await c.send('Runtime.evaluate', { expression: FOCUS, returnByValue: true })).result.value);
        if (!f) { if (i > 2) break; continue; }
        const key = f.n + f.y; if (seen.has(key)) break; seen.add(key); res.focus.push(f);
      } }
    report.push({ page, width, ...res });
    c.close(); await fetch(`http://127.0.0.1:${DBG}/json/close/${t.id}`).catch(() => {});
  }
  if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 1));
  for (const r of report) {
    console.log(`\n### ${r.page} @ ${r.width}  docH=${r.doc.h} reqs=${r.requests.length} contrast=${r.contrast.length} unmeasured=${r.unmeasured.length} noname=${r.noname.length} clickNoKbd=${r.clickNoKbd.length} labels=${r.labels.length} tabstops=${r.focus.length} noRing=${r.focus.filter(f => !f.ring).length} hiddenFocus=${r.focus.filter(f => f.hidden || f.off).length}`);
    for (const k of ['contrast', 'unmeasured', 'noname', 'clickNoKbd', 'labels']) for (const x of r[k].slice(0, 30)) console.log(`  ${k}: ${x}`);
    for (const f of r.focus.filter(f => !f.ring || f.hidden || f.off).slice(0, 20)) console.log('  focus:', JSON.stringify(f));
    if (r.facts) console.log('  facts:', JSON.stringify(r.facts));
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { cleanup(); process.exit(); });
