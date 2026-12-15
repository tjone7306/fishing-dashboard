#!/usr/bin/env node
// Walkthrough screenshots in headless Chrome: every tour step, the help button and the guide page, at
// 320 / 375 / 1280 px, dark and light. Optional helper (needs Google Chrome; no npm packages).
//
//   node tests/walkthrough_shots.mjs --out /path/to/shots [--widths 320,375,1280] [--themes dark,light]
//
// Uses tests/walkthrough_harness.mjs: the walkthrough is turned on in memory only (the repo flag stays
// off), only 127.0.0.1 is reachable, and the angler-count Worker is answered by a canned reply so the
// "anglers heading here" line can be shown without any live request.
import { resolve } from 'node:path';
import { startServer, launchChrome, newPage, sleep } from './walkthrough_harness.mjs';

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = resolve(arg('out', '/tmp/b4u-walkthrough-shots'));
const WIDTHS = arg('widths', '320,375,1280').split(',').map(Number);
const THEMES = arg('themes', 'dark,light').split(',');
const PORT = Number(arg('port', 8823)), DBG = Number(arg('debug-port', 9423));
const HEIGHT = { 320: 568, 375: 667, 1280: 800 };
const phx = d => new Date(Date.now() - 7 * 3600e3 + d * 864e5).toISOString().slice(0, 10);
const MOCKS = [{ match: /workers\.dev\/plans\/public/, body: { v: 1, today: phx(0), days: { [phx(0)]: { roosevelt: 5, pleasant: 4 } } } }];

const srv = await startServer(PORT, { mode: 'on', wtFlags: { WALKTHROUGH: true } });
const chrome = await launchChrome(DBG);
const problems = [];
try {
  for (const width of WIDTHS) for (const theme of THEMES) {
    const tag = `${width}-${theme}`;
    for (const [kind, path] of [['home', '/'], ['lake', '/lake/az/roosevelt/']]) {
      const p = await newPage(chrome, { width, height: HEIGHT[width] || 800, dark: theme === 'dark', mocks: MOCKS });
      if (kind === 'lake') {          // the published lake pages carry the anglers hook (scripts/anglers_hook.py); add it the same way here
        await p.c.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('DOMContentLoaded',()=>{const s=document.createElement('script');s.type='module';s.src='/paid/js/anglers.js';document.body.appendChild(s);});` });
      }
      await p.goto(srv.origin + path, 4200);
      const n = await p.eval(`(document.querySelector('.b4u-wt-progress-text')||{textContent:'0 of 0'}).textContent.split(' of ')[1]|0`);
      if (!n) problems.push(`${kind} ${tag}: tour did not open`);
      for (let i = 1; i <= n; i++) {
        await sleep(350);
        const m = JSON.parse(await p.eval(`(() => { const c = document.querySelector('.b4u-wt-card'), h = document.querySelector('.b4u-wt-hole');
          const r = c.getBoundingClientRect(), hr = h.hidden ? null : h.getBoundingClientRect();
          const vw = document.documentElement.clientWidth, vh = innerHeight;
          const overlap = hr ? Math.max(0, Math.min(r.right, hr.right) - Math.max(r.left, hr.left)) * Math.max(0, Math.min(r.bottom, hr.bottom) - Math.max(r.top, hr.top)) : 0;
          return JSON.stringify({ step: c.dataset.step, off: r.left < 0 || r.top < 0 || r.right > vw + .5 || r.bottom > vh + .5, hole: !!hr,
            covered: hr ? Math.round(100 * overlap / (hr.width * hr.height)) : 0, sw: document.documentElement.scrollWidth, vw }); })()`));
        if (m.off) problems.push(`${kind} ${tag} step ${m.step}: card off screen`);
        if (!m.hole) problems.push(`${kind} ${tag} step ${m.step}: no spotlight`);
        if (m.covered > 35) problems.push(`${kind} ${tag} step ${m.step}: card covers ${m.covered}% of the target`);
        if (m.sw > m.vw + 1) problems.push(`${kind} ${tag} step ${m.step}: page scrolls sideways (${m.sw} > ${m.vw})`);
        await p.shot(resolve(OUT, `${kind}-tour-${tag}-${i}-${m.step}.png`));
        if (i < n) await p.eval(`document.querySelector('.b4u-wt-btn.next').click()`);
      }
      await p.eval(`document.querySelector('.b4u-wt-btn.skip')?.click(); scrollTo(0, 0)`);
      await sleep(300);
      await p.shot(resolve(OUT, `${kind}-help-button-${tag}.png`));
      if (p.errors.length) problems.push(`${kind} ${tag}: page errors ${p.errors.join(' | ')}`);
      await p.close();
    }
    const g = await newPage(chrome, { width, height: HEIGHT[width] || 800, dark: theme === 'dark' });
    await g.goto(srv.origin + '/guide/', 1500);
    await g.shot(resolve(OUT, `guide-top-${tag}.png`));
    const h = await g.eval(`document.documentElement.scrollHeight`);
    const sw = await g.eval(`document.documentElement.scrollWidth`);
    if (sw > width + 1) problems.push(`guide ${tag}: page scrolls sideways (${sw})`);
    await g.c.send('Emulation.setDeviceMetricsOverride', { width, height: Math.min(h, 12000), deviceScaleFactor: width > 800 ? 1 : 2, mobile: width < 800 });
    await sleep(300);
    await g.shot(resolve(OUT, `guide-full-${tag}.png`));
    await g.close();
  }
} finally { chrome.kill(); srv.server.close(); }
console.log(problems.length ? 'PROBLEMS\n' + problems.join('\n') : 'no layout problems found');
console.log('screenshots in ' + OUT);
process.exit(problems.length ? 1 : 0);
