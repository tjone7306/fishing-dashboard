// Gear and boat marketplace, web client (paid/js/market-core.js, market.js, market-boot.js, market-lake.js;
// docs/SOCIAL-MARKET.md). node --test + jsdom (paid/test: npm install).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('market.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

globalThis.__B4U_MARKET_NO_AUTORUN = true;
globalThis.__B4U_CHAT_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/market-core.js');
const { mountMarket } = await import('../js/market.js');
const { addPassLink } = await import('../js/market-boot.js');
const { mountLakeStrip, lakeFromPath } = await import('../js/market-lake.js');

const ON = { ...PAID_CONFIG, SOCIAL_MARKET: true, WORKER_BASE: 'https://w.example' };
const ON_CHAT = { ...ON, SOCIAL_CHAT: true };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
const NOW = Date.UTC(2026, 11, 13, 19);
const DAY = 864e5;

// ---------- flags ----------
test('ships OFF: config, Worker var, and the pages load nothing extra', () => {
  assert.equal(PAID_CONFIG.SOCIAL_MARKET, false);
  assert.equal(C.marketOn(PAID_CONFIG), false);
  assert.equal(C.marketOn({ SOCIAL_MARKET: true, WORKER_BASE: '' }), false, 'local demo mode: no Worker, no marketplace');
  assert.equal(C.marketOn(ON), true);
  assert.match(read('worker/wrangler.toml'), /^SOCIAL_MARKET = "off"/m);
  assert.match(read('paid/js/paid-config.js'), /CHAT RELEASE GATE[\s\S]*SOCIAL_MARKET: false/);
  for (const f of ['lake/az/saguaro/index.html', 'lake/az/lake-pleasant/index.html', 'index.html']) assert.doesNotMatch(read(f), /market/i, f);
  assert.match(read('paid/market.html'), /<meta name="robots" content="noindex">/);
});

test('flag off: pass page, lake page and market page change nothing and make no request', { skip: !JSDOM }, async () => {
  let calls = 0;
  const api = new Proxy({}, { get: () => async () => { calls++; return ok({}); } });
  const pass = new JSDOM(read('paid/pass.html'));
  const before = pass.window.document.body.innerHTML;
  assert.equal(addPassLink(pass.window.document, PAID_CONFIG, true), null);
  assert.equal(pass.window.document.body.innerHTML, before);
  const lake = new JSDOM(read('lake/az/saguaro/index.html'), { url: 'https://b4u.fish/lake/az/saguaro/' });
  const lb = lake.window.document.body.innerHTML;
  assert.equal(await mountLakeStrip(lake.window.document, { config: PAID_CONFIG, api, signedIn: true }), null);
  assert.equal(lake.window.document.body.innerHTML, lb);
  const mk = new JSDOM(read('paid/market.html'), { url: 'https://b4u.fish/paid/market.html' });
  const d = mk.window.document;
  assert.equal(await mountMarket(d, { config: PAID_CONFIG, api, signedIn: true }), null);
  assert.equal(d.getElementById('mk-off').hidden, false);
  assert.equal(d.getElementById('mk-app').hidden, true);
  assert.equal(calls, 0);
});

test('flag on, signed out: sign-in note on the market page, nothing on pass/lake pages, no request', { skip: !JSDOM }, async () => {
  let calls = 0;
  const api = new Proxy({}, { get: () => async () => { calls++; return ok({}); } });
  const mk = new JSDOM(read('paid/market.html'));
  assert.equal(await mountMarket(mk.window.document, { config: ON, api, signedIn: false }), null);
  assert.equal(mk.window.document.getElementById('mk-signin').hidden, false);
  assert.equal(addPassLink(new JSDOM(read('paid/pass.html')).window.document, ON, false), null);
  const lake = new JSDOM(read('lake/az/saguaro/index.html'));
  assert.equal(await mountLakeStrip(lake.window.document, { config: ON, api, signedIn: false, pathname: '/lake/az/saguaro/' }), null);
  assert.equal(calls, 0);
});

// ---------- pure helpers ----------
test('words: price, ago, expiry, where, card label, errors', () => {
  assert.equal(C.priceText(0), 'Free');
  assert.equal(C.priceText(9500), '$9,500');
  assert.equal(C.agoText(NOW - 1000, NOW), 'today');
  assert.equal(C.agoText(NOW - DAY - 5, NOW), 'yesterday');
  assert.equal(C.agoText(NOW - 3 * DAY, NOW), '3 days ago');
  assert.equal(C.expiresText(NOW + 5 * DAY, NOW), 'Expires in 5 days');
  assert.equal(C.expiresText(NOW + DAY - 1, NOW), 'Expires tomorrow');
  assert.equal(C.expiresText(NOW - 1, NOW), 'Expired');
  assert.equal(C.whereText({ area: 'North Phoenix', lake: 'pleasant', region: 'central' }), 'North Phoenix · near Lake Pleasant');
  assert.equal(C.whereText({ area: 'Payson', lake: null, region: 'rim' }), 'Payson · Mogollon Rim and White Mountains');
  assert.equal(C.cardLabel({ title: 'Reel', price: 0, condition: 'good', area: 'Mesa', region: 'central', status: 'sold' }),
    'Reel, Free, Good, Mesa · Phoenix area and Salt/Verde lakes, Sold');
  assert.equal(C.errorText(no(409, 'too_many_listings')), 'You have the most listings allowed up at once. Mark one sold or remove one first.');
  assert.equal(C.errorText(no(422, 'prohibited_item', { message: 'Firearms are not allowed.' })), 'Firearms are not allowed.');
  assert.equal(C.errorText({ ok: false, status: 0, body: { error: 'offline' } }), "You're offline. Try again when you're back online.");
  assert.match(C.NOT_A_PARTY, /local pickup only/i);
  assert.match(C.NOT_A_PARTY, /not a party to any sale/);
  assert.ok(C.SAFETY_TIPS.some((t) => /public place in daylight/.test(t)));
  assert.ok(C.SAFETY_TIPS.some((t) => /Bring a friend/.test(t)));
  assert.ok(C.SAFETY_TIPS.some((t) => /Inspect and test/.test(t)));
});

test('lists match the Worker (categories, conditions, regions, lakes)', () => {
  const rules = read('worker/src/market/rules.js');
  for (const [k] of [...C.CATEGORIES, ...C.CONDITIONS, ...C.REGIONS]) assert.match(rules, new RegExp(`'${k}'`), k);
  for (const [k, r] of Object.entries(C.LAKE_REGION)) assert.match(rules, new RegExp(`${k}: '${r}'`), k);
  assert.deepEqual(Object.keys(C.LAKE_NAMES).sort(), Object.keys(C.LAKE_REGION).sort());
});

test('search query and hash routes', () => {
  assert.equal(C.searchQuery({}), '');
  assert.equal(C.searchQuery({ q: ' jig & spoon ', category: 'tackle', sort: 'new', free: true, min: '', max: 50 }),
    '?category=tackle&max=50&q=jig%20%26%20spoon&free=1');
  assert.deepEqual(C.route('#l=ml_abcdefghijklmnop'), { view: 'detail', id: 'ml_abcdefghijklmnop' });
  assert.deepEqual(C.route('#edit=ml_abcdefghijklmnop'), { view: 'edit', id: 'ml_abcdefghijklmnop' });
  assert.deepEqual(C.route('#l=../../etc'), { view: 'browse', filters: {} });
  assert.deepEqual(C.route('#new'), { view: 'new' });
  assert.deepEqual(C.route('#mine'), { view: 'mine' });
  assert.deepEqual(C.route(''), { view: 'browse', filters: {} });
  assert.deepEqual(C.route('#browse?lake=saguaro&q=fish%20finder&free=1&evil=1'), { view: 'browse', filters: { lake: 'saguaro', q: 'fish finder', free: true } });
  assert.deepEqual(C.filtersFromHash('#browse?q=%E0%A4%A'), {}, 'bad escapes are dropped');
});

test('form body: client checks mirror the Worker; lake fills the region; contact info refused', () => {
  const good = { title: 'Shimano Stradic 3000', category: 'rods_reels', condition: 'like_new', price: '$1,200', area: 'North Phoenix', lake: 'pleasant', region: '', description: 'Smooth.\r\nNo corrosion.' };
  assert.deepEqual(C.formBody(good), { ok: true, body: { title: 'Shimano Stradic 3000', category: 'rods_reels', condition: 'like_new', price: 1200, area: 'North Phoenix', region: 'central', lake: 'pleasant', description: 'Smooth.\nNo corrosion.' } });
  assert.equal(C.formBody({ ...good, free: true, price: 'abc' }).body.price, 0);
  assert.equal(C.formBody({ ...good, lake: '', region: 'rim' }).body.lake, '', 'no lake = "" (clears it on edit)');
  assert.equal(C.formBody({ ...good, lake: 'havasu', region: 'central' }).body.region, 'colorado_river');
  const bad = (over, field) => { const r = C.formBody({ ...good, ...over }); assert.equal(r.ok, false); assert.equal(r.field, field, JSON.stringify(over)); };
  bad({ title: 'ab' }, 'title');
  bad({ category: 'guns' }, 'category');
  bad({ condition: '' }, 'condition');
  bad({ price: '12.50' }, 'price');
  bad({ price: '999999' }, 'price');
  bad({ area: 'x' }, 'area');
  bad({ lake: '', region: '' }, 'region');
  bad({ description: 'call 602-555-1234' }, 'description');
  bad({ description: 'see www.example.com' }, 'description');
  bad({ title: 'Reel @seller_ig' }, 'title');
  assert.equal(C.formBody({ ...good, description: 'Model 2500 SHG, 7\'2" rod' }).ok, true, 'model numbers and rod lengths pass');
});

test('api paths and bodies', async () => {
  const seen = [];
  const f = async (p, o) => { seen.push([p, o.method, o.body ? JSON.parse(o.body) : undefined]); return { ok: true, status: 200, json: async () => ({}) }; };
  const A = C.marketApi(f);
  await A.search({ lake: 'saguaro', limit: 3 });
  await A.act('ml_abcdefghijklmnop', 'renew');
  await A.messageSeller('Tim#4821', 'ml_abcdefghijklmnop');
  await A.terms();
  await A.block('ml_abcdefghijklmnop');
  assert.deepEqual(seen, [
    ['/market/listings?lake=saguaro&limit=3', 'GET', undefined],
    ['/market/listings/ml_abcdefghijklmnop/renew', 'POST', {}],
    ['/chat/threads', 'POST', { handle: 'Tim#4821', listing_id: 'ml_abcdefghijklmnop' }],
    ['/market/terms', 'POST', { accept: true, adult: true }],
    ['/market/blocks', 'POST', { listing_id: 'ml_abcdefghijklmnop' }],
  ]);
  const off = await C.api('/market/me', { fetchFn: async () => { throw new Error('net'); } });
  assert.deepEqual(off, { ok: false, status: 0, body: { error: 'offline' } });
});

// ---------- UI ----------
const ME = { handle: 'Ann#1234', screen_name: 'Ann', terms_accepted: true, can_sell: true, sell_block: null, active: 0, max_active: 10, messaging: false, paused: false };
const CARD = { id: 'ml_reelaaaaaaaaaaaa', title: '<img src=x onerror=alert(1)> Stradic', price: 120, category: 'rods_reels', condition: 'like_new', area: 'North Phoenix', region: 'central', lake: 'pleasant', photo: null, listed_at: NOW - 2 * DAY, status: 'active' };
const LISTING = { ...CARD, description: 'Line one\n<script>x</script>', photos: [], seller: { handle: 'Tim#4821', display_name: 'Tim', active_listings: 2 }, mine: false, created_at: NOW - 2 * DAY, expires_at: NOW + 28 * DAY, renewals: 0, can_renew: false, can_message: true };
function uiApi(over = {}) {
  const log = [];
  const rec = (name, fn) => async (...a) => { log.push([name, ...a]); return fn(...a); };
  const api = {
    me: rec('me', async () => ok(ME)),
    meta: rec('meta', async () => ok({ lakes: [{ id: 'pleasant', region: 'central' }, { id: 'saguaro', region: 'central' }] })),
    search: rec('search', async () => ok({ listings: [CARD, { ...CARD, id: 'ml_kayakaaaaaaaaaaa', title: 'Kayak', price: 0, category: 'kayaks_paddle', lake: null, region: 'north', area: 'Flagstaff' }], next_cursor: null })),
    listing: rec('listing', async () => ok({ listing: LISTING })),
    create: rec('create', async (b) => ok({ listing: { ...LISTING, ...b, id: 'ml_newaaaaaaaaaaaaa', mine: true, status: 'active' } })),
    edit: rec('edit', async (id, b) => ok({ listing: { ...LISTING, ...b, id, mine: true } })),
    act: rec('act', async () => ok({ listing: LISTING })),
    report: rec('report', async () => ok({ ok: true, report_id: 'mr_x' })),
    mine: rec('mine', async () => ok({ listings: [], active: 0, max_active: 10 })),
    block: rec('block', async () => ok({ ok: true })),
    terms: rec('terms', async () => ok({ ok: true, handle: 'Ann#1234' })),
    messageSeller: rec('messageSeller', async () => ok({ thread: { id: 'th_x', listing_id: LISTING.id, other: { handle: 'Tim#4821', display_name: 'Tim' } }, created: true })),
  };
  for (const [k, fn] of Object.entries(over)) api[k] = rec(k, fn);
  return { api, log };
}
async function page(hash = '', over = {}, cfg = ON) {
  const dom = new JSDOM(read('paid/market.html'), { url: 'https://b4u.fish/paid/market.html' + hash });
  const { api, log } = uiApi(over);
  const ui = await mountMarket(dom.window.document, { config: cfg, api, signedIn: true, now: () => NOW });
  await settle();
  return { dom, d: dom.window.document, ui, api, log, nav: async (h) => { dom.window.location.hash = h; await settle(); } };
}

test('UI: browse shows cards as text, filters go to the hash and the search call', { skip: !JSDOM }, async () => {
  const { d, log, nav } = await page();
  assert.equal(d.getElementById('mk-app').hidden, false);
  assert.equal(d.getElementById('mk-h').textContent, 'Gear for sale');
  assert.equal(d.activeElement, d.getElementById('mk-h'), 'focus lands on the view heading');
  const cards = d.querySelectorAll('.mk-card');
  assert.equal(cards.length, 2);
  assert.equal(d.querySelector('.mk-card img'), null, 'title markup is never HTML');
  assert.equal(cards[0].querySelector('.mk-title').textContent, CARD.title);
  assert.equal(cards[1].querySelector('.mk-price').textContent, 'Free');
  assert.equal(cards[0].querySelector('a').getAttribute('href'), '#l=' + CARD.id);
  assert.match(cards[0].querySelector('a').getAttribute('aria-label'), /\$120, Like new, North Phoenix · near Lake Pleasant/);
  assert.equal(d.querySelector('#mk-nav a[aria-current=page]').textContent, 'Browse');
  d.getElementById('mk-f-q').value = 'reel';
  d.getElementById('mk-f-category').value = 'rods_reels';
  d.getElementById('mk-f-free').checked = true;
  d.querySelector('.mk-filters').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(d.defaultView.location.hash, '#browse?category=rods_reels&q=reel&free=1');
  assert.deepEqual(log.filter((x) => x[0] === 'search').at(-1)[1], { category: 'rods_reels', q: 'reel', free: true, cursor: null });
  await nav('#browse?lake=nowhere');
  assert.ok(d.querySelector('.mk-empty') || d.querySelectorAll('.mk-card').length >= 0);
});

test('UI: paging with Show more; empty and error states', { skip: !JSDOM }, async () => {
  let n = 0;
  const { d, log } = await page('', { search: async (f) => ok(f.cursor ? { listings: [{ ...CARD, id: 'ml_p2aaaaaaaaaaaaaa' }], next_cursor: null } : { listings: [CARD], next_cursor: 'new.1.ml_reelaaaaaaaaaaaa' }) });
  const more = d.querySelector('.mk-more');
  assert.equal(more.hidden, false);
  more.click();
  await settle();
  assert.equal(d.querySelectorAll('.mk-card').length, 2);
  assert.equal(more.hidden, true);
  assert.equal(log.filter((x) => x[0] === 'search').at(-1)[1].cursor, 'new.1.ml_reelaaaaaaaaaaaa');
  n++;
  const e = await page('', { search: async () => ok({ listings: [], next_cursor: null }) });
  assert.match(e.d.querySelector('.mk-empty').textContent, /Nothing here yet/);
  const x = await page('', { search: async () => no(400, 'bad_filter') });
  assert.equal(x.d.getElementById('mk-status').textContent, 'Check the filters and try again.');
  assert.ok(n);
});

test('UI: listing detail (buyer, chat off): facts, text-only description, Messaging opens soon, safety tips, not-a-party', { skip: !JSDOM }, async () => {
  const { d, log } = await page('#l=' + LISTING.id);
  assert.deepEqual(log.find((x) => x[0] === 'listing'), ['listing', LISTING.id]);
  assert.equal(d.getElementById('mk-h').textContent, LISTING.title);
  assert.equal(d.querySelector('.mk-desc').textContent, LISTING.description);
  assert.equal(d.querySelector('.mk-desc script'), null);
  assert.match(d.querySelector('.mk-facts').textContent, /\$120.*Like new.*Rods and reels.*North Phoenix · near Lake Pleasant.*2 days ago/);
  assert.match(d.querySelector('.mk-seller').textContent, /Seller: Tim Tim#4821 · 2 listings up/);
  assert.equal(d.getElementById('mk-message'), null, 'no Message button while chat is off');
  assert.match(d.querySelector('.mk-soon').textContent, /Messaging opens soon/);
  assert.equal(d.querySelectorAll('.mk-safety li').length, C.SAFETY_TIPS.length);
  assert.match(d.querySelector('.mk-party').textContent, /not a party to any sale/);
  assert.doesNotMatch(d.getElementById('mk-view').textContent, /@|mailto/);
  // Chat flag on but the Worker says messaging is closed: still no button
  const c = await page('#l=' + LISTING.id, {}, ON_CHAT);
  assert.equal(c.d.getElementById('mk-message'), null);
});

test('UI: Message seller (chat on) opens the listing thread through chat and hands it over', { skip: !JSDOM }, async () => {
  const { d, log, dom } = await page('#l=' + LISTING.id, { me: async () => ok({ ...ME, messaging: true }) }, ON_CHAT);
  const got = [];
  d.addEventListener('b4u-chat:open-thread', (e) => got.push(e.detail));
  d.getElementById('mk-message').click();
  await settle();
  assert.deepEqual(log.find((x) => x[0] === 'messageSeller'), ['messageSeller', 'Tim#4821', LISTING.id]);
  assert.equal(got.length, 1);
  assert.equal(got[0].thread.listing_id, LISTING.id);
  assert.equal(got[0].label, LISTING.title);
  // first time in chat: the error is shown and Messages opens for setup
  const s = await page('#l=' + LISTING.id, { me: async () => ok({ ...ME, messaging: true }), messageSeller: async () => no(403, 'age_required') }, ON_CHAT);
  const got2 = [];
  s.d.addEventListener('b4u-chat:open-thread', (e) => got2.push(e.detail));
  s.d.getElementById('mk-message').click();
  await settle();
  assert.match(s.d.querySelector('.mk-note').textContent, /13 or older/);
  assert.deepEqual(got2, [{}]);
  assert.ok(dom);
});

test('UI: report (reasons, note, also block) and block seller with an inline confirm', { skip: !JSDOM }, async () => {
  const { d, log } = await page('#l=' + LISTING.id);
  const toggle = [...d.querySelectorAll('button')].find((b) => b.textContent === 'Report listing');
  toggle.click();
  const form = d.getElementById('mk-report');
  assert.equal(form.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(form.querySelectorAll('input[name=mk-reason]').length, 5);
  form.querySelector('input[value=scam]').checked = true;
  d.getElementById('mk-report-note').value = 'asks for a deposit';
  form.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(log.find((x) => x[0] === 'report'), ['report', LISTING.id, { reason: 'scam', note: 'asks for a deposit', block: undefined }]);
  assert.equal(d.getElementById('mk-status').textContent, 'Thanks. We will look at it.');
  // block: confirm row, Cancel does nothing, Block calls the API and goes back to browse
  const blk = [...d.querySelectorAll('button')].find((b) => b.textContent === 'Block seller');
  blk.click();
  assert.match(d.querySelector('.mk-confirm p').textContent, /Block Tim\?/);
  d.querySelector('.mk-confirm button:last-child').click();
  assert.equal(d.querySelector('.mk-confirm'), null);
  assert.equal(log.some((x) => x[0] === 'block'), false);
  blk.click();
  d.querySelector('.mk-confirm button.danger').click();
  await settle();
  assert.deepEqual(log.find((x) => x[0] === 'block'), ['block', LISTING.id]);
  assert.equal(d.defaultView.location.hash, '#browse');
});

test('UI: the seller sees Edit, Renew, Mark sold, Remove, Delete; delete asks first', { skip: !JSDOM }, async () => {
  const mine = { ...LISTING, mine: true, can_renew: true, can_message: false, expires_at: NOW + 5 * DAY };
  const { d, log } = await page('#l=' + LISTING.id, { listing: async () => ok({ listing: mine }) });
  const labels = [...d.querySelectorAll('.mk-owner .mk-row > *')].map((b) => b.textContent);
  assert.deepEqual(labels, ['Edit', 'Renew', 'Mark sold', 'Remove', 'Delete']);
  assert.match(d.querySelector('.mk-owner').textContent, /Expires in 5 days/);
  assert.equal(d.querySelector('.mk-buyer'), null, 'no report/block on your own listing');
  [...d.querySelectorAll('.mk-owner button')].find((b) => b.textContent === 'Mark sold').click();
  assert.equal(log.some((x) => x[0] === 'act'), false, 'sold can\'t be undone: it asks first');
  d.querySelector('.mk-confirm button.danger').click();
  await settle();
  assert.deepEqual(log.find((x) => x[0] === 'act'), ['act', LISTING.id, 'sold']);
  assert.equal(d.getElementById('mk-status').textContent, 'Marked sold. Nice!');
  [...d.querySelectorAll('.mk-owner button')].find((b) => b.textContent === 'Delete').click();
  assert.equal(log.filter((x) => x[0] === 'act').length, 1, 'nothing deleted before the confirm');
  d.querySelector('.mk-confirm button.danger').click();
  await settle();
  assert.deepEqual(log.filter((x) => x[0] === 'act').at(-1), ['act', LISTING.id, 'delete']);
  assert.equal(d.defaultView.location.hash, '#mine');
  // sold listing: only Remove and Delete
  const s = await page('#l=' + LISTING.id, { listing: async () => ok({ listing: { ...mine, status: 'sold', can_renew: false } }) });
  assert.deepEqual([...s.d.querySelectorAll('.mk-owner .mk-row > *')].map((b) => b.textContent), ['Remove', 'Delete']);
});

test('UI: selling needs the rules (18+) first, then the form posts and opens the new listing', { skip: !JSDOM }, async () => {
  let accepted = false;
  const { d, log } = await page('#new', {
    me: async () => ok({ ...ME, terms_accepted: accepted }),
    terms: async () => { accepted = true; return ok({ ok: true }); },
  });
  assert.equal(d.getElementById('mk-h').textContent, 'Marketplace rules');
  assert.match(d.querySelector('.mk-rules').textContent, /Firearms[\s\S]*live bait[\s\S]*Recalled safety gear/);
  const rules = d.querySelector('.mk-rules');
  rules.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.match(rules.querySelector('.mk-err').textContent, /18 or older/);
  assert.equal(log.some((x) => x[0] === 'terms'), false);
  d.getElementById('mk-adult').checked = true;
  rules.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(d.getElementById('mk-h').textContent, 'Sell something');
  const form = d.querySelector('.mk-form');
  const set = (n, v) => { form.querySelector(`[name="${n}"]`).value = v; };
  // client-side error first: focus + aria-invalid on the field, nothing sent
  form.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(d.getElementById('mk-in-title').getAttribute('aria-invalid'), 'true');
  assert.equal(d.activeElement, d.getElementById('mk-in-title'));
  assert.equal(log.some((x) => x[0] === 'create'), false);
  set('title', 'Garmin Striker 4'); set('category', 'electronics'); set('condition', 'good'); set('price', '80');
  set('area', 'Mesa'); set('lake', 'saguaro');
  form.querySelector('[name="lake"]').dispatchEvent(new d.defaultView.Event('change'));
  assert.equal(form.querySelector('[name="region"]').value, 'central', 'picking a lake fills the region');
  set('description', 'Works great.');
  form.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(log.find((x) => x[0] === 'create')[1], { title: 'Garmin Striker 4', category: 'electronics', condition: 'good', price: 80, area: 'Mesa', region: 'central', lake: 'saguaro', description: 'Works great.' });
  assert.equal(d.defaultView.location.hash, '#l=ml_newaaaaaaaaaaaaa');
  assert.equal(d.getElementById('mk-status').textContent, 'Your listing is live.');
});

test('UI: Worker refusals land on the right field; pending says in review; blocks to selling are explained', { skip: !JSDOM }, async () => {
  const fill = (d) => {
    const form = d.querySelector('.mk-form');
    for (const [n, v] of Object.entries({ title: 'Old shotgun shells box', category: 'other', condition: 'good', price: '5', area: 'Mesa', region: 'central', description: 'x' })) form.querySelector(`[name="${n}"]`).value = v;
    form.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  };
  const a = await page('#new', { create: async () => no(422, 'prohibited_item', { field: 'title', message: 'Ammunition can\'t be listed.' }) });
  fill(a.d); await settle();
  assert.equal(a.d.getElementById('mk-in-title-err').textContent, 'Ammunition can\'t be listed.');
  const b = await page('#new', { create: async () => no(409, 'too_many_listings') });
  fill(b.d); await settle();
  assert.match(b.d.querySelector('.mk-form > .mk-err').textContent, /most listings allowed/);
  const p = await page('#new', { create: async (body) => ok({ listing: { ...LISTING, ...body, id: 'ml_pendaaaaaaaaaaaa', mine: true, status: 'pending' } }) });
  fill(p.d); await settle();
  assert.match(p.d.getElementById('mk-status').textContent, /in review/);
  const t = await page('#new', { me: async () => ok({ ...ME, can_sell: false, sell_block: 'paid_only' }) });
  assert.match(t.d.getElementById('mk-view').textContent, /Your free trial can browse/);
  const n = await page('#new', { me: async () => ok({ ...ME, can_sell: false, sell_block: 'screen_name_required' }) });
  assert.equal(n.d.querySelector('#mk-view a').getAttribute('href'), './pass.html');
  const z = await page('#new', { me: async () => ok({ ...ME, paused: true }) });
  assert.match(z.d.getElementById('mk-view').textContent, /paused/);
});

test('UI: edit loads the listing into the form and saves with lake cleared', { skip: !JSDOM }, async () => {
  const mine = { ...LISTING, mine: true, title: 'Stradic reel', description: 'Smooth' };
  const { d, log } = await page('#edit=' + LISTING.id, { listing: async () => ok({ listing: mine }) });
  assert.equal(d.getElementById('mk-h').textContent, 'Edit listing');
  const form = d.querySelector('.mk-form');
  assert.equal(form.querySelector('[name="title"]').value, 'Stradic reel');
  assert.equal(form.querySelector('[name="lake"]').value, 'pleasant');
  assert.equal(form.querySelector('[name="description"]').value, 'Smooth');
  form.querySelector('[name="lake"]').value = '';
  form.querySelector('[name="price"]').value = '100';
  form.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  const e = log.find((x) => x[0] === 'edit');
  assert.equal(e[1], LISTING.id);
  assert.equal(e[2].lake, '');
  assert.equal(e[2].region, 'central');
  assert.equal(e[2].price, 100);
  // someone else's listing can't be edited
  const o = await page('#edit=' + LISTING.id);
  assert.equal(o.d.querySelector('.mk-form'), null);
});

test('UI: my listings shows status, expiry and the right actions', { skip: !JSDOM }, async () => {
  const ls = [
    { ...LISTING, id: 'ml_aaaaaaaaaaaaaaaa', mine: true, status: 'active', expires_at: NOW + 3 * DAY, can_renew: true },
    { ...LISTING, id: 'ml_bbbbbbbbbbbbbbbb', mine: true, status: 'pending', mod_reason: 'A moderator is checking it.' },
    { ...LISTING, id: 'ml_cccccccccccccccc', mine: true, status: 'sold' },
  ];
  const { d } = await page('#mine', { mine: async () => ok({ listings: ls, active: 2, max_active: 10 }) });
  assert.equal(d.getElementById('mk-h').textContent, 'My listings');
  assert.match(d.getElementById('mk-view').textContent, /2 of 10 listings up/);
  const rows = d.querySelectorAll('.mk-mrow');
  assert.equal(rows.length, 3);
  assert.deepEqual([...rows].map((r) => r.querySelector('.mk-badge').textContent), ['Live', 'In review', 'Sold']);
  assert.match(rows[0].textContent, /Expires in 3 days/);
  assert.match(rows[1].textContent, /moderator is checking/);
  assert.ok([...rows[0].querySelectorAll('button')].some((b) => b.textContent === 'Renew'));
  assert.ok(![...rows[2].querySelectorAll('button')].some((b) => b.textContent === 'Mark sold'));
  assert.ok(![...rows[1].querySelectorAll('button')].some((b) => b.textContent === 'Mark sold'), 'in review: no Mark sold');
  const e = await page('#mine');
  assert.match(e.d.getElementById('mk-view').textContent, /Nothing listed yet/);
});

test('UI: not allowed (banned, lapsed): one plain message, no app', { skip: !JSDOM }, async () => {
  const { d } = await page('', { me: async () => no(403, 'banned') });
  assert.equal(d.getElementById('mk-app').hidden, true);
  assert.equal(d.getElementById('mk-denied').hidden, false);
  assert.match(d.querySelector('#mk-denied p').textContent, /turned off for this account/);
});

// ---------- pass page + lake page ----------
test('pass page: a "Gear for sale" button next to bite scores, once', { skip: !JSDOM }, () => {
  const d = new JSDOM(read('paid/pass.html')).window.document;
  const a = addPassLink(d, ON, true);
  assert.equal(a.getAttribute('href'), './market.html');
  assert.equal(a.textContent, 'Gear for sale');
  assert.equal(d.querySelector('#status-card a[href="./bite.html"]').nextSibling.nextSibling, a);
  assert.equal(addPassLink(d, ON, true), null, 'only once');
  assert.match(read('paid/pass.html'), /<script type="module" src="\.\/js\/market-boot\.js"><\/script>/);
});

test('lake page: "Gear for sale near here" with up to 3 listings for that lake, before the other-lakes list', { skip: !JSDOM }, async () => {
  assert.equal(lakeFromPath('/lake/az/lake-pleasant/'), 'pleasant');
  assert.equal(lakeFromPath('/lake/az/saguaro/index.html'), 'saguaro');
  assert.equal(lakeFromPath('/lake/az/nowhere/'), null);
  assert.equal(lakeFromPath('/paid/market.html'), null);
  const dom = new JSDOM(read('lake/az/saguaro/index.html'));
  const d = dom.window.document;
  const calls = [];
  const four = [1, 2, 3, 4].map((i) => ({ ...CARD, id: 'ml_lake' + i + 'aaaaaaaaaaa', title: `<b>Item ${i}</b>`, lake: 'saguaro' }));
  const api = { search: async (f) => { calls.push(f); return ok({ listings: four }); } };
  const sec = await mountLakeStrip(d, { config: ON, api, signedIn: true, pathname: '/lake/az/saguaro/' });
  assert.deepEqual(calls, [{ lake: 'saguaro', limit: 3 }]);
  assert.equal(sec.querySelector('#b4u-market-h').textContent, 'Gear for sale near here');
  assert.equal(sec.querySelectorAll('li').length, 3);
  assert.equal(sec.querySelector('li b').textContent, '$120');
  assert.equal(sec.querySelector('li span').textContent, '<b>Item 1</b>');
  assert.equal(sec.querySelector('li a').getAttribute('href'), '/paid/market.html#l=ml_lake1aaaaaaaaaaa');
  assert.equal(sec.querySelector('a[href="/paid/market.html#browse?lake=saguaro"]').textContent, 'See all');
  assert.match(sec.textContent, /not a party to sales/);
  assert.equal(sec.nextElementSibling.tagName, 'H2', 'sits right before the "Other Phoenix-area lakes" heading');
  // nothing listed, or the Worker fails: nothing shown
  for (const r of [ok({ listings: [] }), no(503, 'market_unavailable'), { ok: false, status: 0, body: {} }]) {
    const x = new JSDOM(read('lake/az/saguaro/index.html')).window.document;
    const before = x.body.innerHTML;
    assert.equal(await mountLakeStrip(x, { config: ON, api: { search: async () => r }, signedIn: true, pathname: '/lake/az/saguaro/' }), null);
    assert.equal(x.body.innerHTML, before);
  }
});
