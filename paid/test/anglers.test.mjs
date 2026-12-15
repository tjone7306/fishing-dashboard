// "Anglers heading here" line on the public lake pages (paid/js/anglers.js, docs/SOCIAL-COUNTS.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('anglers.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const tok = (p) => 'v1.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
const live = (st = 'paid') => tok({ sub: '0123456789abcdef0123456789abcdef', st, exp: Math.floor(Date.now() / 1000) + 86400 });

globalThis.__B4U_ANGLERS_NO_AUTORUN = true;
const A = await import('../js/anglers.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');
const ON = { ...PAID_CONFIG, SOCIAL_PLANS: true };
const OFF = { ...PAID_CONFIG, SOCIAL_PLANS: false };

// 2026-12-13 is a Sunday; 12-14 Mon .. 12-19 Sat.
const pub = (days, today = '2026-12-13') => ({ v: 1, today, days });
const page = (slug = 'saguaro') => new JSDOM(read(`lake/az/${slug}/index.html`), { url: `https://b4u.fish/lake/az/${slug}/` });

test('lake page path -> plan lake key', () => {
  assert.equal(A.lakeFromPath('/lake/az/saguaro/'), 'saguaro');
  assert.equal(A.lakeFromPath('/lake/az/lake-pleasant/'), 'pleasant');
  assert.equal(A.lakeFromPath('/lake/az/bartlett/index.html'), 'bartlett');
  assert.equal(A.lakeFromPath('/lake/az/'), null);
  assert.equal(A.lakeFromPath('/paid/bite.html'), null);
});

test('wording: today, else tomorrow, else this weekend; nothing under 3; weekend is the bigger day, never the sum', () => {
  assert.equal(A.anglersLine(pub({ '2026-12-13': { saguaro: 4 }, '2026-12-14': { saguaro: 9 } }), 'saguaro'), '4 anglers heading here today');
  assert.equal(A.anglersLine(pub({ '2026-12-14': { saguaro: 3 } }), 'saguaro'), '3 anglers heading here tomorrow');
  // Mon 12-14 is today: the coming weekend is Sat 12-19 / Sun 12-20 (only Sat is in the window)
  const mon = pub({ '2026-12-19': { saguaro: 5 } }, '2026-12-14');
  assert.equal(A.anglersLine(mon, 'saguaro'), '5 anglers heading here this weekend');
  assert.equal(A.anglersLine(mon, 'saguaro', 'Saguaro'), '5 anglers heading to Saguaro this weekend');
  const wed = pub({ '2026-12-19': { canyon: 3 }, '2026-12-20': { canyon: 7 } }, '2026-12-16');
  assert.equal(A.anglersLine(wed, 'canyon'), '7 anglers heading here this weekend');
  // a Friday: tomorrow is Saturday and wins as "tomorrow"; Sunday alone still reads "this weekend"
  assert.equal(A.anglersLine(pub({ '2026-12-20': { alamo: 6 } }, '2026-12-18'), 'alamo'), '6 anglers heading here this weekend');
  // Saturday: tomorrow (Sun) is "tomorrow"; the weekend after is next week, still "this weekend" is not claimed for it
  assert.equal(A.anglersLine(pub({ '2026-12-19': {} }, '2026-12-19'), 'alamo'), '');
  for (const bad of [0, 1, 2, 2.5, '5', null, -4, NaN]) {
    assert.equal(A.anglersLine(pub({ '2026-12-13': { saguaro: bad } }), 'saguaro'), '', String(bad));
  }
  assert.equal(A.anglersLine(null, 'saguaro'), '');
  assert.equal(A.anglersLine(pub({ '2026-12-13': { canyon: 9 } }), 'saguaro'), '', 'other lakes do not leak in');
  assert.doesNotMatch(A.anglersLine(pub({ '2026-12-13': { saguaro: 4 } }), 'saguaro'), /member|few|near/);
});

test('loadPublic: flag off makes no request; on = one anonymous GET, cached; bad replies -> null', async () => {
  let calls = [];
  const f = async (url, init) => { calls.push([url, init]); return { ok: true, json: async () => pub({}) }; };
  A._resetCache();
  assert.equal(await A.loadPublic(OFF, f), null);
  assert.equal(calls.length, 0);
  const j = await A.loadPublic(ON, f);
  await A.loadPublic(ON, f);
  assert.equal(j.v, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], PAID_CONFIG.WORKER_BASE.replace(/\/$/, '') + '/plans/public');
  assert.equal(calls[0][1].credentials, 'omit');
  assert.equal((calls[0][1].headers || {}).Authorization, undefined);
  for (const reply of [{ ok: false, json: async () => ({}) }, { ok: true, json: async () => ({ v: 2 }) }]) {
    A._resetCache();
    assert.equal(await A.loadPublic(ON, async () => reply), null);
  }
  A._resetCache();
  assert.equal(await A.loadPublic(ON, async () => { throw new Error('offline'); }), null);
  A._resetCache();
});

// SOCIAL_PLANS ships ON (Tim OK Dec 13 2026 8:55 PM), so the flag-off cases pass cfg: OFF explicitly.
test('flag off: no DOM change and no load, even if the script were present', { skip: !JSDOM }, async () => {
  const dom = page();
  const before = dom.serialize();
  let loaded = 0;
  const r = await A.mountLakeLine(dom.window.document, { cfg: OFF, load: async () => { loaded++; return pub({ '2026-12-13': { saguaro: 9 } }); }, token: live() });
  assert.equal(r, null);
  assert.equal(loaded, 0);
  assert.equal(dom.serialize(), before);
});

test('flag on, visitor: one quiet line inside the live-conditions card', { skip: !JSDOM }, async () => {
  const dom = page();
  const d = dom.window.document;
  const host = await A.mountLakeLine(d, { cfg: ON, load: async () => pub({ '2026-12-19': { saguaro: 5 } }, '2026-12-14'), token: null });
  assert.equal(host.textContent, '5 anglers heading here this weekend');
  assert.equal(host.previousElementSibling.id, 'live-stats');
  assert.ok(host.closest('.card.live'));
  assert.equal(d.querySelectorAll('.b4u-anglers').length, 1);
  assert.equal(d.querySelector('.b4u-going-ctl'), null, 'visitors get no control');
  // idempotent re-mount
  await A.mountLakeLine(d, { cfg: ON, load: async () => pub({ '2026-12-14': { saguaro: 6 } }, '2026-12-14'), token: null });
  assert.equal(d.querySelectorAll('.b4u-anglers').length, 1);
  assert.equal(d.querySelector('.b4u-anglers').textContent, '6 anglers heading here today');
  // Lake Pleasant page maps to the "pleasant" key
  const lp = page('lake-pleasant');
  const h2 = await A.mountLakeLine(lp.window.document, { cfg: ON, load: async () => pub({ '2026-12-13': { pleasant: 3 } }), token: null });
  assert.equal(h2.textContent, '3 anglers heading here today');
});

test('flag on, visitor: under 3 or Worker unreachable -> page unchanged', { skip: !JSDOM }, async () => {
  for (const load of [async () => pub({ '2026-12-13': { saguaro: 2 } }), async () => null]) {
    const dom = page();
    const before = dom.serialize();
    assert.equal(await A.mountLakeLine(dom.window.document, { cfg: ON, load, token: null }), null);
    assert.equal(dom.serialize(), before);
  }
});

test('flag on, member: "I\'m going" picks a day, then shows your plan with Cancel', { skip: !JSDOM }, async () => {
  const dom = page();
  const d = dom.window.document;
  let mine = [];
  const calls = [];
  const api = {
    fetchMine: async () => ({ ok: true, body: { plans: mine } }),
    markGoing: async (lake, date) => { calls.push(['set', lake, date]); mine = [{ lake, date }]; return { ok: true, body: {} }; },
    cancelGoing: async (date) => { calls.push(['cancel', date]); mine = []; return { ok: true, body: {} }; },
  };
  const opts = { cfg: ON, load: async () => pub({}), token: live('trial'), api };
  const host = await A.mountLakeLine(d, opts);
  assert.equal(host.textContent.startsWith("I'm going"), true, 'no count yet: just the control');
  const sel = d.querySelector('select.b4u-going-day');
  assert.equal(sel.options.length, 8);
  assert.equal(sel.options[1].textContent, 'Today');
  assert.equal(sel.options[2].textContent, 'Tomorrow');
  sel.value = '2026-12-19';
  await sel.onchange();
  assert.deepEqual(calls, [['set', 'saguaro', '2026-12-19']]);
  assert.match(d.querySelector('.b4u-anglers').textContent, /You're going Sat, Dec 19 ✓/);
  await d.querySelector('button.b4u-going-cancel').onclick();
  assert.deepEqual(calls.at(-1), ['cancel', '2026-12-19']);
  assert.ok(d.querySelector('select.b4u-going-day'));
  assert.equal(d.querySelectorAll('.b4u-anglers').length, 1);
});

test('flag on, member: a refused tap explains why; Worker off -> line only', { skip: !JSDOM }, async () => {
  const dom = page();
  const d = dom.window.document;
  const api = {
    fetchMine: async () => ({ ok: true, body: { plans: [] } }),
    markGoing: async () => ({ ok: false, status: 403, body: { error: 'paid_only' } }),
    cancelGoing: async () => ({ ok: true, body: {} }),
  };
  await A.mountLakeLine(d, { cfg: ON, load: async () => pub({ '2026-12-13': { saguaro: 4 } }), token: live('trial'), api });
  const sel = d.querySelector('select.b4u-going-day');
  sel.value = '2026-12-13';
  await sel.onchange();
  assert.match(d.querySelector('.b4u-going-msg').textContent, /web pass members/);

  const dom2 = page();
  const h = await A.mountLakeLine(dom2.window.document, { cfg: ON, load: async () => pub({ '2026-12-13': { saguaro: 4 } }), token: live(),
    api: { ...api, fetchMine: async () => ({ ok: false, status: 404, body: {} }) } });
  assert.equal(h.textContent, '4 anglers heading here today');
  // member, Worker off entirely, nothing to show -> unchanged page
  const dom3 = page();
  const before = dom3.serialize();
  assert.equal(await A.mountLakeLine(dom3.window.document, { cfg: ON, load: async () => null, token: live(),
    api: { ...api, fetchMine: async () => { throw new Error('offline'); } } }), null);
  assert.equal(dom3.serialize(), before);
});

test('3D viewer summary chip: flag off untouched; on appends one chip, replaced on lake change', { skip: !JSDOM }, async () => {
  const dom = new JSDOM('<p id="info"><b>Saguaro</b> 1526.2 ft</p>');
  const el = dom.window.document.getElementById('info');
  const before = el.outerHTML;
  assert.equal(await A.appendLakeChip(el, 'saguaro', { cfg: OFF, load: async () => pub({ '2026-12-13': { saguaro: 9 } }) }), '');
  assert.equal(el.outerHTML, before);
  assert.equal(await A.appendLakeChip(el, 'saguaro', { cfg: ON, load: async () => pub({ '2026-12-13': { saguaro: 2 } }) }), '');
  assert.equal(el.outerHTML, before);
  await A.appendLakeChip(el, 'saguaro', { cfg: ON, load: async () => pub({ '2026-12-13': { saguaro: 9 } }) });
  await A.appendLakeChip(el, 'saguaro', { cfg: ON, load: async () => pub({ '2026-12-14': { saguaro: 4 } }) });
  assert.equal(el.querySelectorAll('.b4u-anglers-chip').length, 1);
  assert.equal(el.textContent, 'Saguaro 1526.2 ft · 4 anglers heading here tomorrow');
  assert.match(read('paid/js/viewer.js'), /appendLakeChip\(\$\('info'\), id\)/);
});

test('3D viewer chip: a slow reply for the previous lake never lands on the new one', { skip: !JSDOM }, async () => {
  const dom = new JSDOM('<p id="info">Canyon</p>');
  const el = dom.window.document.getElementById('info');
  let release;
  const slow = A.appendLakeChip(el, 'saguaro', { cfg: ON, load: () => new Promise((r) => { release = () => r(pub({ '2026-12-13': { saguaro: 9 } })); }) });
  await A.appendLakeChip(el, 'canyon', { cfg: ON, load: async () => pub({ '2026-12-13': { canyon: 3 } }) });
  release();
  assert.equal(await slow, '');
  assert.equal(el.textContent, 'Canyon · 3 anglers heading here today');
});
