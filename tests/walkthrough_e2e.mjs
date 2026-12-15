#!/usr/bin/env node
// End-to-end checks for the b4u.fish walkthrough in HEADLESS Chrome (no npm packages; needs Google Chrome).
// Optional, like tests/browser_audit.mjs: the unittest suite stays static. Run:
//
//   node tests/walkthrough_e2e.mjs
//
// The repo flag stays off; tests/walkthrough_harness.mjs applies the hook and flag overrides in memory.
// Only 127.0.0.1 is reachable from the test browser. Exit code 0 = every check passed.
import { startServer, launchChrome, newPage, sleep, ROOT } from './walkthrough_harness.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : dflt; };
const PORT = Number(arg('port', 8825)), DBG = Number(arg('debug-port', 9425));
const state = { mode: 'on', wtFlags: { WALKTHROUGH: true }, paidFlags: {} };
const srv = await startServer(PORT, state);
const chrome = await launchChrome(DBG);
const O = srv.origin;
let pass = 0; const fails = [];
const ok = (cond, name, detail = '') => { if (cond) { pass++; console.log('  ok   ' + name); } else { fails.push(name); console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, `got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
const section = t => console.log('\n' + t);
const setMode = (mode, wt = {}, paid = {}) => { state.mode = mode; state.wtFlags = wt; state.paidFlags = paid; };
const wtRequests = p => p.requests.filter(u => /\/walkthrough\/|\/guide\//.test(u));

const Q = {
  card: `!!document.querySelector('.b4u-wt-card')`,
  step: `(document.querySelector('.b4u-wt-card')||{dataset:{}}).dataset.step||null`,
  progress: `(document.querySelector('.b4u-wt-progress-text')||{}).textContent||null`,
  help: `!!document.querySelector('a.b4u-wt-help')`,
  seen: `localStorage.getItem('b4u_walkthrough_v1')`,
  click: sel => `(document.querySelector('${sel}')||{click(){}}).click()`,
  wtNodes: `document.querySelectorAll('[class*="b4u-wt"],[data-b4u-walkthrough],link[href*="walkthrough"],script[src*="walkthrough"]').length`,
};
const stepsOf = async p => { const out = []; for (let i = 0; i < 12; i++) { out.push(await p.eval(Q.step)); const last = await p.eval(`document.querySelector('.b4u-wt-btn.next').textContent`) === 'Done'; if (last) break; await p.eval(Q.click('.b4u-wt-btn.next')); await sleep(150); } return out; };
// Page body with volatile bits masked, to compare a page with and without the hook.
const BODY_SIG = `(() => { const b = document.body.cloneNode(true);
  b.querySelectorAll('script,[data-b4u-walkthrough]').forEach(n => n.remove());
  return b.innerHTML.replace(/<!--\\/?b4u-walkthrough-->\\n?/g, '').replace(/\\d/g, '0').length + ':' + document.documentElement.scrollHeight + ':' + document.documentElement.scrollWidth; })()`;

try {
  // ------------------------------------------------------------------ flag off
  section('FLAG OFF (both switches false): nothing injected, nothing requested');
  setMode('off', { WALKTHROUGH: false, PREVIEW_PARAM: false });
  let p = await newPage(chrome, { width: 375, height: 667 });
  await p.goto(O + '/', 3800);
  eq(wtRequests(p), [], 'home: no request to /walkthrough/ or /guide/');
  eq(await p.eval(Q.wtNodes), 0, 'home: no walkthrough element, stylesheet or script in the page');
  eq(await p.eval(Q.seen), null, 'home: nothing written to localStorage');
  const offSig = await p.eval(BODY_SIG);
  await p.goto(O + '/?walkthrough=1', 3000);
  eq(wtRequests(p), [], 'home ?walkthrough=1: still nothing when the preview switch is off');
  eq(await p.eval(Q.wtNodes), 0, 'home ?walkthrough=1: still no element');
  await p.goto(O + '/lake/az/roosevelt/', 2200);
  eq(wtRequests(p), [], 'lake page: no request');
  eq(await p.eval(Q.wtNodes), 0, 'lake page: no element');
  await p.close();

  section('SHIPPED DEFAULT (WALKTHROUGH false, preview loader present): ordinary visitors see no change');
  setMode('preview', {});          // the repo config as committed
  ok(/^\s*WALKTHROUGH: false,/m.test(readFileSync(resolve(ROOT, 'walkthrough/walkthrough-config.js'), 'utf8')), 'repo config ships WALKTHROUGH: false');
  p = await newPage(chrome, { width: 375, height: 667 });
  await p.goto(O + '/', 3800);
  eq(wtRequests(p), [], 'home: the inline loader makes no request');
  eq(await p.eval(Q.wtNodes), 0, 'home: no walkthrough element');
  eq(await p.eval(`Object.keys(localStorage).filter(k => k.includes('walkthrough'))`), [], 'home: no walkthrough key in localStorage');
  eq(await p.eval(BODY_SIG), offSig, 'home: same body, height and width as the page with no hook at all');
  eq(p.errors, [], 'home: no script errors');
  await p.goto(O + '/lake/az/', 1800);
  eq(wtRequests(p), [], 'lake hub: no request');
  await p.goto(O + '/guide/', 1500);
  ok(await p.eval(`!document.getElementById('guide-off').hidden && document.getElementById('guide-on').hidden`), 'guide opened directly while off: says it is not switched on, shows no guide');
  eq(await p.eval(`document.querySelectorAll('#guide-body article').length`), 0, 'guide opened directly while off: no sections');

  section('PREVIEW (?walkthrough=1 on the shipped default)');
  await p.goto(O + '/?walkthrough=1', 4200);
  ok(await p.eval(Q.help), 'help button appears after ?walkthrough=1');
  ok(await p.eval(Q.card), 'tour starts');
  await p.eval(Q.click('.b4u-wt-btn.skip'));
  await p.goto(O + '/lake/az/', 2200);
  ok(await p.eval(Q.help), 'preview is remembered on the next page (no query needed)');
  await p.goto(O + '/?walkthrough=0', 3000);
  eq(await p.eval(Q.wtNodes), 0, '?walkthrough=0 turns the preview off again');
  eq(wtRequests(p), [], '?walkthrough=0: no request');
  await p.close();

  // ------------------------------------------------------------------ flag on: first visit
  section('FLAG ON: first visit to the dashboard (375 px)');
  setMode('on', { WALKTHROUGH: true });
  p = await newPage(chrome, { width: 375, height: 667 });
  await p.goto(O + '/', 4200);
  ok(await p.eval(Q.card), 'tour starts by itself on the first visit');
  eq(await p.eval(Q.step), 'bite', 'first step is the bite score');
  eq(await p.eval(Q.progress), '1 of 6', 'progress reads "1 of 6"');
  eq(await p.eval(`document.querySelectorAll('.b4u-wt-dot').length`), 6, 'six progress dots');
  eq(await p.eval(Q.seen), '{"home":"shown"}', 'remembered as shown the moment it opens');
  const a11y = JSON.parse(await p.eval(`(() => { const c = document.querySelector('.b4u-wt-card');
    return JSON.stringify({ role: c.getAttribute('role'), modal: c.getAttribute('aria-modal'), labelled: !!document.getElementById(c.getAttribute('aria-labelledby')).textContent,
      described: !!document.getElementById(c.getAttribute('aria-describedby')).textContent, focusIn: c.contains(document.activeElement),
      names: [...c.querySelectorAll('button')].filter(b => !b.hidden).map(b => b.getAttribute('aria-label') || b.textContent),
      backHidden: c.querySelector('.back').hidden, skipVisible: c.querySelector('.skip').getBoundingClientRect().height >= 44,
      holeHidden: document.querySelector('.b4u-wt-hole').getAttribute('aria-hidden'),
      small: [...c.querySelectorAll('button')].filter(b => !b.hidden && (b.getBoundingClientRect().height < 44 || b.getBoundingClientRect().width < 44)).length }); })()`));
  eq([a11y.role, a11y.modal, a11y.labelled, a11y.described], ['dialog', 'true', true, true], 'card is a labelled, described dialog');
  ok(a11y.focusIn, 'keyboard focus moves into the card');
  eq(a11y.names, ['Skip the tour', 'Next: step 2 of 6'], 'every visible control has a spoken name');
  ok(a11y.backHidden, 'no Back on the first step');
  ok(a11y.skipVisible && a11y.small === 0, 'Skip is visible and every button is at least 44 x 44');
  eq(a11y.holeHidden, 'true', 'the spotlight is hidden from screen readers');
  const fits = `(() => { const r = document.querySelector('.b4u-wt-card').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= document.documentElement.clientWidth + .5 && r.bottom <= innerHeight + .5; })()`;
  ok(await p.eval(fits), 'card is fully on screen');
  ok(await p.eval(`(() => { const h = document.querySelector('.b4u-wt-hole').getBoundingClientRect(), t = document.querySelector('#hero .hx-band').getBoundingClientRect();
    return Math.abs(h.left - (t.left - 6)) < 3 && Math.abs(h.top - (t.top - 6)) < 3 && Math.abs(h.width - (t.width + 12)) < 4; })()`), 'spotlight sits on the real bite gauge');

  await p.eval(Q.click('.b4u-wt-btn.next')); await sleep(200);
  eq([await p.eval(Q.step), await p.eval(Q.progress)], ['hourly', '2 of 6'], 'Next goes to step 2');
  ok(!(await p.eval(`document.querySelector('.b4u-wt-btn.back').hidden`)), 'Back appears on step 2');
  await p.eval(Q.click('.b4u-wt-btn.back')); await sleep(200);
  eq(await p.eval(Q.step), 'bite', 'Back returns to step 1');
  await p.key('ArrowRight'); eq(await p.eval(Q.step), 'hourly', 'Right arrow = Next');
  await p.key('ArrowLeft'); eq(await p.eval(Q.step), 'bite', 'Left arrow = Back');
  await p.key('Tab'); await p.key('Tab'); await p.key('Tab');
  ok(await p.eval(`document.querySelector('.b4u-wt-card').contains(document.activeElement)`), 'Tab stays inside the card');
  await p.eval(`window.scrollBy(0, 300)`); await sleep(200);
  ok(await p.eval(`scrollY > 100`), 'the page still scrolls while the tour is open');
  ok(await p.eval(Q.card), 'scrolling does not close the tour');
  eq(await stepsOf(p), ['bite', 'hourly', 'week', 'lakes', 'pass-extras', 'help-home'], 'steps in order; the members-only "going" chip step is skipped because it is not on screen');
  ok(await p.eval(fits), 'last card is fully on screen');
  await p.eval(Q.click('.b4u-wt-btn.next')); await sleep(250);
  ok(!(await p.eval(Q.card)), 'Done closes the tour');
  eq(await p.eval(Q.seen), '{"home":"done"}', 'remembered as done');
  eq(await p.eval(`document.querySelectorAll('.b4u-wt-backdrop,.b4u-wt-hole,.b4u-wt-card').length`), 0, 'no overlay left behind');
  eq(await p.eval(`document.documentElement.scrollWidth`), 375, 'no sideways scroll at 375 px');
  eq(p.errors, [], 'no script errors');

  section('SEEN STATE: shows once');
  await p.goto(O + '/', 4200);
  ok(!(await p.eval(Q.card)), 'second visit: the tour does not start again');
  ok(await p.eval(Q.help), 'second visit: help button is there');
  const help = JSON.parse(await p.eval(`(() => { const a = document.querySelector('a.b4u-wt-help'), r = a.getBoundingClientRect();
    return JSON.stringify({ href: a.getAttribute('href'), label: a.getAttribute('aria-label'), w: r.width, h: r.height, right: r.right, bottom: r.bottom, vw: document.documentElement.clientWidth, vh: innerHeight, fixed: getComputedStyle(a).position }); })()`));
  eq([help.href, help.label, help.fixed], ['/guide/', 'Help: how to use b4u.fish', 'fixed'], 'help button: link to the guide, named, pinned');
  ok(help.w >= 48 && help.h >= 48 && help.right <= help.vw && help.bottom <= help.vh, 'help button: at least 48 x 48 and on screen');

  section('HELP BUTTON -> GUIDE -> REPLAY');
  const r0 = await p.eval(`(() => { const r = document.querySelector('a.b4u-wt-help').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await p.click(r0[0], r0[1]); await sleep(1800);
  eq(await p.eval(`location.pathname`), '/guide/', 'tapping Help opens the guide page');
  eq(await p.eval(`document.querySelector('h1').textContent`), 'How to use b4u.fish', 'guide heading');
  const guide = JSON.parse(await p.eval(`JSON.stringify({ ids: [...document.querySelectorAll('#guide-body article')].map(a => a.dataset.section), groups: [...document.querySelectorAll('#guide-body section h2')].map(h => h.textContent),
    toc: document.querySelectorAll('#guide-toc a').length, h1: document.querySelectorAll('h1').length, sw: document.documentElement.scrollWidth,
    badLinks: [...document.querySelectorAll('a')].filter(a => !a.textContent.trim()).length, text: document.body.innerText })`));
  ok(guide.ids.length >= 14, `guide lists the live tools (${guide.ids.length} sections)`);
  eq(guide.groups, ['When to go', 'Where to go', 'Web pass extras', 'Good to know'], 'guide groups');
  ok(guide.ids.includes('anglers') && guide.ids.includes('pass-going'), 'angler counts (flag ON) are in the guide');
  ok(!guide.ids.includes('pass-chat') && !/member messages|inbox/i.test(guide.text), 'chat (flag OFF) is not in the guide');
  ok(!guide.ids.includes('card-details') && !/focus mode|fish-structure/i.test(guide.text), 'unreachable lake-card features are not in the guide');
  ok(!/derby|marketplace|catch photo|captain|satellite/i.test(guide.text), 'no unbuilt or app-only feature is mentioned');
  eq([guide.toc, guide.h1, guide.sw, guide.badLinks], [4, 1, 375, 0], 'guide: 4 jump links, one h1, no sideways scroll, no empty link');
  await p.eval(Q.click('#replay-tour')); await sleep(4300);
  eq(await p.eval(`location.pathname + location.hash`), '/', 'Replay goes to the dashboard and clears the #replay-tour hash');
  ok(await p.eval(Q.card), 'Replay starts the tour again even though it was seen');
  eq(await p.eval(Q.step), 'bite', 'replayed tour starts at step 1');

  section('CLOSING: Escape, tap outside, Skip');
  await p.key('Escape');
  ok(!(await p.eval(Q.card)), 'Escape closes the tour');
  eq(await p.eval(Q.seen), '{"home":"skipped"}', 'closing early is remembered as skipped');
  await p.eval(`window.b4uWalkthrough.start('home')`); await sleep(500);
  ok(await p.eval(Q.card), 'tour can be started again by hand');
  await p.click(5, 5);
  ok(!(await p.eval(Q.card)), 'a tap outside the card closes the tour');
  await p.eval(`window.b4uWalkthrough.start('home')`); await sleep(500);
  await p.eval(Q.click('.b4u-wt-btn.next')); await sleep(150);
  await p.eval(Q.click('.b4u-wt-btn.skip'));
  ok(!(await p.eval(Q.card)), 'Skip closes the tour from a middle step');
  await p.goto(O + '/lake/az/roosevelt/', 3400);
  ok(!(await p.eval(Q.card)), 'after a skip the lake-page tour does not start either');
  ok(await p.eval(Q.help), 'lake page: help button is there');
  await p.close();

  // ------------------------------------------------------------------ lake page, hub
  section('LAKE PAGE first visit, and the lake hub');
  p = await newPage(chrome, { width: 375, height: 667 });
  await p.goto(O + '/lake/az/roosevelt/', 3600);
  ok(await p.eval(Q.card), 'lake page: tour starts on a first visit');
  eq(await stepsOf(p), ['lake-map', 'lake-live', 'lake-tournaments', 'help-lake'], 'lake steps; the anglers step is skipped while the line is not on screen');
  await p.eval(Q.click('.b4u-wt-btn.next')); await sleep(200);
  eq(await p.eval(Q.seen), '{"lake":"done"}', 'lake tour remembered');
  await p.goto(O + '/lake/az/', 2400);
  ok(!(await p.eval(Q.card)) && await p.eval(Q.help), 'lake hub: help button, no tour');
  await p.goto(O + '/', 4200);
  ok(await p.eval(Q.card), 'finishing the lake tour still lets the dashboard tour show once');
  eq(p.errors, [], 'no script errors');
  await p.close();

  // ------------------------------------------------------------------ missing targets
  section('MISSING TARGETS are skipped gracefully');
  p = await newPage(chrome, { width: 375, height: 667 });
  await p.c.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('DOMContentLoaded', () => { document.getElementById('hero-hourly').style.display = 'none'; document.getElementById('fcst-7day').remove(); });` });
  await p.goto(O + '/', 4200);
  eq(await p.eval(Q.progress), '1 of 4', 'two targets missing at start: 4 steps instead of 6');
  await p.eval(`document.getElementById('b4u-premium-previews').remove()`);      // a target disappears mid-tour
  eq(await stepsOf(p), ['bite', 'lakes', 'help-home'], 'hidden, removed and vanished targets are all skipped');
  eq(await p.eval(Q.progress), '3 of 3', 'progress recounts');
  await p.eval(Q.click('.b4u-wt-btn.skip'));
  eq(p.errors, [], 'no script errors');
  await p.close();
  p = await newPage(chrome, { width: 375, height: 667 });
  await p.c.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('DOMContentLoaded', () => { document.getElementById('main').remove(); });` });
  await p.goto(O + '/', 3600);
  eq(await p.eval(Q.progress), '1 of 1', 'only the help button left: a one-step tour, still closable');
  await p.key('Escape');
  ok(!(await p.eval(Q.card)), 'and it closes');
  await p.close();

  // ------------------------------------------------------------------ flags
  section('FLAG-AWARE content');
  setMode('on', { WALKTHROUGH: true }, { SOCIAL_CHAT: true });
  p = await newPage(chrome, { width: 375, height: 667 });
  await p.goto(O + '/guide/', 1600);
  ok((await p.eval(`[...document.querySelectorAll('#guide-body article')].map(a => a.dataset.section)`)).includes('pass-chat'), 'SOCIAL_CHAT turned on: the chat section appears by itself');
  setMode('on', { WALKTHROUGH: true }, { SOCIAL_PLANS: false, PAID_UI_ON_FREE_PAGES: false });
  await p.goto(O + '/guide/', 1600);
  const ids2 = await p.eval(`[...document.querySelectorAll('#guide-body article')].map(a => a.dataset.section)`);
  ok(!ids2.includes('anglers') && !ids2.some(i => i.startsWith('pass')), 'SOCIAL_PLANS and pass UI off: angler and web pass sections disappear');
  eq(await p.eval(`[...document.querySelectorAll('#guide-body section h2')].map(h => h.textContent)`), ['When to go', 'Where to go', 'Good to know'], 'the empty web pass group is dropped');
  await p.goto(O + '/', 4200);
  eq(await stepsOf(p), ['bite', 'hourly', 'week', 'lakes', 'help-home'], 'tour without the pass step when the pass UI flag is off');
  await p.close();
  // angler line on a lake page (canned Worker reply; the published pages load anglers.js via scripts/anglers_hook.py)
  setMode('on', { WALKTHROUGH: true });
  const phx = d => new Date(Date.now() - 7 * 3600e3 + d * 864e5).toISOString().slice(0, 10);
  p = await newPage(chrome, { width: 375, height: 667, mocks: [{ match: /workers\.dev\/plans\/public/, body: { v: 1, today: phx(0), days: { [phx(0)]: { roosevelt: 5 } } } }] });
  await p.c.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('DOMContentLoaded',()=>{const s=document.createElement('script');s.type='module';s.src='/paid/js/anglers.js';document.body.appendChild(s);});` });
  await p.goto(O + '/lake/az/roosevelt/', 3800);
  eq(await p.eval(`(document.querySelector('p.b4u-anglers')||{}).textContent`), '5 anglers heading here today', 'angler line is drawn by the site code');
  eq(await stepsOf(p), ['lake-map', 'lake-live', 'lake-anglers', 'lake-tournaments', 'help-lake'], 'angler counts ON and on screen: the tour includes the anglers step');
  await p.close();

  // ------------------------------------------------------------------ sizes, themes, motion, zoom
  section('SIZES, DARK / LIGHT, REDUCED MOTION, TEXT ZOOM');
  for (const [w, h] of [[320, 568], [375, 667], [1280, 800]]) for (const dark of [true, false]) {
    p = await newPage(chrome, { width: w, height: h, dark });
    await p.goto(O + '/', 4200);
    const n = (await p.eval(Q.progress) || '0 of 0').split(' of ')[1] | 0;
    let bad = [];
    for (let i = 0; i < n; i++) {
      await sleep(120);
      const m = JSON.parse(await p.eval(`(() => { const c = document.querySelector('.b4u-wt-card'), r = c.getBoundingClientRect(), hh = document.querySelector('.b4u-wt-hole'), q = hh.hidden ? null : hh.getBoundingClientRect();
        const lum = s => { const m = s.match(/[\\d.]+/g).map(Number); const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
        const bg = lum(getComputedStyle(c).backgroundColor);
        const ratio = el => { const fg = lum(getComputedStyle(el).color); return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05); };
        const overlap = q ? Math.max(0, Math.min(r.right, q.right) - Math.max(r.left, q.left)) * Math.max(0, Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top)) : 0;
        return JSON.stringify({ step: c.dataset.step, on: r.left >= 0 && r.top >= 0 && r.right <= document.documentElement.clientWidth + .5 && r.bottom <= innerHeight + .5, hole: !!q, overlap: Math.round(overlap),
          sw: document.documentElement.scrollWidth, vw: document.documentElement.clientWidth, cardBg: getComputedStyle(c).backgroundColor,
          contrast: Math.min(ratio(c.querySelector('.b4u-wt-title')), ratio(c.querySelector('.b4u-wt-body')), ratio(c.querySelector('.b4u-wt-progress')), ratio(c.querySelector('.skip'))) }); })()`));
      if (!m.on) bad.push(m.step + ' off screen');
      if (!m.hole) bad.push(m.step + ' no spotlight');
      if (m.overlap > 0) bad.push(m.step + ' card overlaps spotlight');
      if (m.sw > m.vw + 1) bad.push(m.step + ' sideways scroll');
      if (m.contrast < 4.5) bad.push(m.step + ' contrast ' + m.contrast.toFixed(2));
      if (i === 0) ok(dark ? m.cardBg === 'rgb(22, 38, 58)' : m.cardBg === 'rgb(255, 255, 255)', `${w}px ${dark ? 'dark' : 'light'}: card uses the ${dark ? 'dark' : 'light'} palette`);
      if (i < n - 1) await p.eval(Q.click('.b4u-wt-btn.next'));
    }
    ok(n >= 5 && bad.length === 0, `${w}px ${dark ? 'dark' : 'light'}: ${n} steps, card on screen, spotlight shown and not covered, text contrast AA`, bad.join('; '));
    await p.eval(Q.click('.b4u-wt-btn.skip'));
    await p.goto(O + '/guide/', 1500);
    const g = JSON.parse(await p.eval(`JSON.stringify({ sw: document.documentElement.scrollWidth, vw: document.documentElement.clientWidth, bg: getComputedStyle(document.body).backgroundColor,
      tap: [...document.querySelectorAll('a.btn,button,.toc a,.topic-link a')].filter(e => { const h = e.getBoundingClientRect().height; return h > 0 && h < 43.5; }).length })`));
    ok(g.sw <= g.vw + 1 && g.tap === 0 && g.bg === (dark ? 'rgb(10, 20, 32)' : 'rgb(244, 247, 250)'), `${w}px ${dark ? 'dark' : 'light'}: guide fits, ${dark ? 'dark' : 'light'} palette, tap targets 44+`, JSON.stringify(g));
    await p.close();
  }
  p = await newPage(chrome, { width: 375, height: 667, reducedMotion: true });
  await p.goto(O + '/', 4200);
  eq(await p.eval(`[getComputedStyle(document.querySelector('.b4u-wt-card')).transitionDuration, getComputedStyle(document.querySelector('.b4u-wt-hole')).transitionDuration]`), ['0s', '0s'], 'reduced motion: no card or spotlight animation');
  await p.media({ dark: true, reducedMotion: false });
  ok((await p.eval(`getComputedStyle(document.querySelector('.b4u-wt-hole')).transitionDuration`)).includes('0.28s'), 'normal motion: gentle transition');
  // browser text zoom 200%: bigger root font size
  await p.eval(`document.documentElement.style.fontSize = '200%'`); await sleep(300);
  await p.eval(Q.click('.b4u-wt-btn.next')); await sleep(250);
  const z = JSON.parse(await p.eval(`(() => { const c = document.querySelector('.b4u-wt-card'), r = c.getBoundingClientRect();
    return JSON.stringify({ on: r.left >= 0 && r.top >= 0 && r.right <= document.documentElement.clientWidth + .5 && r.bottom <= innerHeight + .5, fs: parseFloat(getComputedStyle(c.querySelector('.b4u-wt-body')).fontSize),
      reach: c.scrollHeight <= c.clientHeight + 1 || getComputedStyle(c).overflowY === 'auto', wide: c.scrollWidth <= c.clientWidth + 1 }); })()`));
  ok(z.on && z.fs > 28 && z.reach && z.wide, '200% text: card text doubles, card stays on screen and scrolls inside itself', JSON.stringify(z));
  await p.eval(`document.querySelector('.b4u-wt-btn.next').scrollIntoView(); document.querySelector('.b4u-wt-btn.next').click()`); await sleep(200);
  eq(await p.eval(Q.step), 'week', '200% text: Next still works');
  await p.close();
} catch (e) {
  fails.push('CRASH ' + (e && e.stack || e));
  console.log(e);
} finally {
  chrome.kill(); srv.server.close();
}
console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) console.log('FAILED:\n - ' + fails.join('\n - '));
process.exit(fails.length ? 1 : 0);
