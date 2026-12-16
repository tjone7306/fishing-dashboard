// Marketplace web client, extra checks (Dec 15): price words and parsing, photos-only rendering, seller privacy in
// what the page shows, and the client form's contact-info screen. node --test + jsdom (paid/test: npm install).
// The flag stays OFF in paid-config.js; these tests turn it on only in a fake config.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('market-web.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
globalThis.__B4U_MARKET_NO_AUTORUN = true;
globalThis.__B4U_CHAT_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/market-core.js');
const { mountMarket } = await import('../js/market.js');

const ON = { ...PAID_CONFIG, SOCIAL_MARKET: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const NOW = Date.UTC(2026, 11, 15, 19);
const DAY = 864e5;

// ---------- price ----------
test('priceText: whole dollars with commas, Free for 0, nothing for non-prices', () => {
  const cases = [[0, 'Free'], [1, '$1'], [999, '$999'], [1000, '$1,000'], [1250, '$1,250'], [250000, '$250,000'],
    ['120', '$120'], [119.6, '$120'], [0.4, 'Free']];
  for (const [p, want] of cases) assert.equal(C.priceText(p), want, String(p));
  for (const p of [null, undefined, '', true, false, NaN, Infinity, -1, 'abc', '12abc', {}]) assert.equal(C.priceText(p), '', String(p));
  assert.doesNotMatch(C.priceText('NaN'), /NaN/);
});

test('parsePrice: what a seller types', () => {
  const good = [['120', 120], ['$120', 120], ['$ 120', 120], [' 1250 ', 1250], ['1,250', 1250], ['$1,250.00', 1250], ['0', 0], ['250000', 250000], ['250,000', 250000]];
  for (const [s, n] of good) assert.equal(C.parsePrice(s), n, s);
  const bad = ['', ' ', 'free', '12,50', '1.250', '12.5', '12.99', '-5', '1e3', '0x10', '250001', '1,000,000', '12 000', '$$12', '120 dollars', null, undefined];
  for (const s of bad) assert.equal(C.parsePrice(s), null, String(s));
});

test('form: price box and Free tick', () => {
  const base = { title: 'Shimano Stradic reel', category: 'rods_reels', condition: 'good', area: 'Mesa', region: 'central', description: '' };
  assert.equal(C.formBody({ ...base, price: '$1,250' }).body.price, 1250);
  assert.equal(C.formBody({ ...base, price: 'abc', free: true }).body.price, 0, 'Free wins over the box');
  const r = C.formBody({ ...base, price: '12.99' });
  assert.equal(r.ok, false);
  assert.equal(r.field, 'price');
  assert.equal(C.formBody({ ...base, price: '' }).field, 'price', 'an empty price is not Free');
});

// ---------- contact info (client screen; the Worker is the authority) ----------
test('form: emails, phones, links and @handles refused in every text field; ordinary words pass', () => {
  const base = { title: 'Shimano Stradic reel', category: 'rods_reels', condition: 'good', price: '50', area: 'Mesa', region: 'central', description: '' };
  const linky = ['call 602-555-1234', 'text (602) 555 1234', '6025551234', 'bob@example.com', 'see www.example.com', 'https://x.test/a', 'ig @bassguy99', 'craigslist.org/abc'];
  for (const s of linky) {
    for (const field of ['title', 'description']) {
      const v = { ...base, [field]: field === 'title' ? 'Reel ' + s : s };
      const r = C.formBody(v);
      assert.equal(r.ok, false, `${field}: ${s}`);
      assert.equal(r.field, field);
    }
  }
  for (const s of ['7\'2" medium heavy rod, 2 piece', 'Smooth reel.Net included', 'Bought on b4u.fish last year', '3000 size, 6.2:1 gear', 'Model 2024, 10 lb line']) {
    assert.equal(C.formBody({ ...base, description: s }).ok, true, s);
  }
});

// ---------- photos only ----------
test('photoSrc: https or same-site image links only', () => {
  for (const u of ['https://img.test/a/t.webp', 'https://img.test/a.jpg?w=320', '/img/a.png']) assert.equal(C.photoSrc(u), u, u);
  for (const u of ['http://img.test/a.jpg', '//img.test/a.jpg', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://v.test/clip.mp4',
    'https://v.test/clip.MOV?x=1', 'https://v.test/live.m3u8', 'https://img.test/a.svg', 'https://x.test/page.html', 'https://x.test/a b.jpg',
    'https://x.test/a".jpg', '', null, undefined, 42, { full: 'https://x' }]) assert.equal(C.photoSrc(u), '', String(u));
});

function api(listing, cards) {
  return {
    me: async () => ok({ handle: 'Ann#1234', screen_name: 'Ann', terms_accepted: true, can_sell: true, sell_block: null, active: 0, max_active: 10, messaging: false, paused: false }),
    meta: async () => ok({ lakes: [{ id: 'pleasant', region: 'central' }] }),
    search: async () => ok({ listings: cards || [], next_cursor: null }),
    listing: async () => ok({ listing }),
    mine: async () => ok({ listings: [], active: 0, max_active: 10 }),
  };
}
async function page(hash, listing, cards) {
  const dom = new JSDOM(read('paid/market.html'), { url: 'https://b4u.fish/paid/market.html' + hash });
  await mountMarket(dom.window.document, { config: ON, api: api(listing, cards), signedIn: true, now: () => NOW });
  await settle();
  return dom.window.document;
}
const L = { id: 'ml_reelaaaaaaaaaaaa', title: 'Stradic 3000', price: 120, category: 'rods_reels', condition: 'good', area: 'Mesa', region: 'central', lake: null,
  listed_at: NOW - DAY, status: 'active', description: 'Smooth.', photos: [], mine: false, expires_at: NOW + 20 * DAY,
  seller: { handle: 'Tim#4821', display_name: 'Tim', active_listings: 1 } };

test('UI: a video or odd link from the server is never shown; good photos are, numbered among themselves', { skip: !JSDOM }, async () => {
  const photos = [
    { thumb: 'https://img.test/1/t.webp', full: 'https://img.test/1/f.webp' },
    { thumb: 'https://v.test/2.mp4', full: 'https://v.test/2.mp4' },
    { thumb: 'https://img.test/3/t.webp', full: 'javascript:alert(1)' },
    { thumb: 'data:image/png;base64,AA' },
    null,
  ];
  const d = await page('#l=' + L.id, { ...L, photos });
  const imgs = [...d.querySelectorAll('.mk-photos img')];
  assert.deepEqual(imgs.map((i) => i.getAttribute('src')), ['https://img.test/1/f.webp', 'https://img.test/3/t.webp']);
  assert.deepEqual(imgs.map((i) => i.getAttribute('alt')), ['Photo 1 of 2', 'Photo 2 of 2']);
  assert.equal(d.querySelector('video, source, iframe, object, embed'), null);
  const none = await page('#l=' + L.id, { ...L, photos: [{ thumb: 'https://v.test/a.webm' }] });
  assert.equal(none.querySelector('.mk-photos'), null, 'no empty photo strip');
});

test('UI: a card with a video or javascript: photo shows the category icon instead', { skip: !JSDOM }, async () => {
  const cards = [{ ...L, id: 'ml_aaaaaaaaaaaaaaaa', photo: 'https://v.test/a.mp4' }, { ...L, id: 'ml_bbbbbbbbbbbbbbbb', photo: 'javascript:alert(1)' },
    { ...L, id: 'ml_cccccccccccccccc', photo: 'https://img.test/c/t.webp' }];
  const d = await page('', null, cards);
  const c = [...d.querySelectorAll('.mk-card')];
  assert.equal(c.length, 3);
  assert.equal(c[0].querySelector('img'), null);
  assert.ok(c[0].querySelector('.mk-icon'));
  assert.equal(c[1].querySelector('img'), null);
  assert.equal(c[2].querySelector('img').getAttribute('src'), 'https://img.test/c/t.webp');
});

// ---------- seller privacy ----------
test('UI: only the seller\'s screen name, handle and listing count are shown, even if a reply carried more', { skip: !JSDOM }, async () => {
  const leaky = { ...L, seller: { ...L.seller, active_listings: 3, email: 'tim.private@example.com', phone: '602-555-0100', account_id: 'acct_123', checkout_name: 'Timothy Billingname', device: 'devXYZ' } };
  const d = await page('#l=' + L.id, leaky);
  const text = d.getElementById('mk-view').textContent;
  const html = d.getElementById('mk-view').innerHTML;
  assert.match(d.querySelector('.mk-seller').textContent, /^Seller: Tim Tim#4821 · 3 listings up$/);
  for (const s of ['tim.private@example.com', '602-555-0100', 'acct_123', 'Billingname', 'devXYZ', 'mailto:', 'tel:']) {
    assert.ok(!text.includes(s) && !html.includes(s), s);
  }
});

test('UI: page copy promises no email or phone is ever shown, and the listing has no mailto/tel links', { skip: !JSDOM }, async () => {
  const d = await page('#l=' + L.id, L);
  assert.match(d.querySelector('.mk-soon').textContent, /never shows email addresses or phone numbers/);
  // (the footer's own support address is b4u.fish's, not a member's)
  assert.equal(d.getElementById('mk-view').querySelector('a[href^="mailto:"], a[href^="tel:"], a[href^="sms:"]'), null);
});

// ---------- product rules ----------
test('marketplace files never mention water temperature or layout-maker credits; listing media is photos only', () => {
  const files = ['paid/market.html', 'paid/js/market.js', 'paid/js/market-core.js', 'paid/js/market-boot.js', 'paid/js/market-lake.js'];
  for (const f of files) {
    const s = read(f);
    assert.doesNotMatch(s, /water\s*temp/i, f);
    assert.doesNotMatch(s, /\bby (?:Claude|AntiGravity|B4U\.FISH)\b/i, f);
    assert.doesNotMatch(s, /<video|type=["']?video|accept=["'][^"']*video/i, f);
  }
  assert.equal(PAID_CONFIG.SOCIAL_MARKET, false, 'the flag ships off');
});
