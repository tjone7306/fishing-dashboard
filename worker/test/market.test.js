// Gear and boat marketplace (worker/src/market/*, docs/SOCIAL-MARKET.md). D1 runs on node:sqlite with the
// real migrations (chat 0001-0003 + market 0400); chat runs for real (chat-fakes.js) for the listing threads.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { signToken } from '../src/token.js';
import { makeEnv, req } from './helpers.js';
import { withChat, FakeD1 } from './chat-fakes.js';
import { validateListing, checkProhibited, hasContact, looksLikeAddress, cleanMultiline } from '../src/market/rules.js';
import { registerListingPhotoProvider } from '../src/market/photos.js';
import { marketSweep, DAY } from '../src/market/service.js';

const MARKET_SQL = readFileSync(new URL('../migrations/0400_market_listings.sql', import.meta.url), 'utf8');
const call = (env, r) => worker.fetch(r, env);
let devN = 0;

function marketEnv(over = {}) {
  const t = makeEnv();
  const extra = withChat(t.env, { SOCIAL_MARKET: 'on', ...over });
  extra.db.raw.exec(MARKET_SQL);
  return Object.assign(t, extra);
}
async function member(t, email, { paid = true, name = null, terms = true, chat = true } = {}) {
  const dev = 'devMARKET' + String(++devN).padStart(15, 'A');
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email.toLowerCase());
  const a = await getAccount(t.env, id);
  if (paid) a.paid_until = t.now + 365 * 864e5;
  if (name) a.screen_name = name;
  await putAccount(t.env, a, t.now);
  const j = await c.json();
  const tok = paid ? (await (await call(t.env, req('POST', '/pass/refresh', { token: j.token, headers: { [DEVICE_HEADER]: dev } }))).json()).token : j.token;
  const m = { id, token: tok, dev };
  if (name && terms) {
    const r = await J(await post(t, m, '/market/terms', { accept: true, adult: true }));
    expect(r.status).toBe(200);
    m.handle = r.handle;
  }
  if (name && chat && t.env.SOCIAL_CHAT === 'on') {
    await post(t, m, '/chat/settings', { age_confirmed: true });
    m.handle = (await J(await post(t, m, '/chat/handle'))).handle;
  }
  return m;
}
// Web tokens last 7 days; tests that move the clock weeks ahead get a fresh one (the pass page refreshes daily).
async function tok(t, m) {
  const nowSec = Math.floor(t.now / 1000);
  if (!m.exp || m.exp - nowSec < 86400) {
    if (m.exp) m.token = await signToken(t.env.HMAC_SECRET, { sub: m.id, st: 'paid', exp: nowSec + 7 * 86400, iat: nowSec });
    m.exp = nowSec + 7 * 86400;
  }
  return m.token;
}
const post = async (t, m, path, b) => call(t.env, req('POST', path, { body: b === undefined ? {} : b, token: await tok(t, m), headers: { [DEVICE_HEADER]: m.dev } }));
const get = async (t, m, path) => call(t.env, req('GET', path, { token: await tok(t, m), headers: { [DEVICE_HEADER]: m.dev } }));
const J = async (r) => ({ status: r.status, ...(await r.json()) });

const REEL = { title: 'Shimano Stradic 3000 spinning reel', category: 'rods_reels', condition: 'like_new', price: 120, area: 'North Phoenix', lake: 'pleasant', description: 'Used one season.\nSmooth drag, no corrosion.' };
const BOAT = { title: '2008 Tracker Pro 170 with 50 hp Mercury', category: 'boats_motors_trailers', condition: 'good', price: 9500, area: 'Mesa', region: 'central', description: 'Title in hand. Trailer included.' };
const KAYAK = { title: 'Old Town sit-on-top kayak', category: 'kayaks_paddle', condition: 'fair', price: 0, area: 'Flagstaff', region: 'north', description: 'Free to a good home, a few scratches.' };
const list = async (t, m, b) => J(await post(t, m, '/market/listings', b));
async function seller(t, name = 'Tim', email = 'tim@example.com') { return member(t, email, { name }); }

afterEach(() => registerListingPhotoProvider(null));

// ---------------------------------------------------------------------------------------------------------
describe('flag off (default)', () => {
  it('every /market/* route is a plain 404 and the database is never touched', async () => {
    const t = makeEnv();
    const touched = [];
    t.env.CHAT_DB = new Proxy({}, { get(_, k) { touched.push(k); return () => { throw new Error('touched'); }; } });
    const m = await member(t, 'off@example.com', { name: 'Off', terms: false });
    for (const [meth, path] of [['GET', '/market/meta'], ['GET', '/market/me'], ['GET', '/market/listings'], ['POST', '/market/listings'],
      ['GET', '/market/listings/ml_abcdefghijklmnop'], ['POST', '/market/listings/ml_abcdefghijklmnop/delete'], ['POST', '/market/terms'],
      ['GET', '/market/mine'], ['POST', '/market/blocks'], ['GET', '/market/admin/reports'], ['GET', '/market/cards?ids=x']]) {
      const r = await call(t.env, req(meth, path, { token: m.token, headers: { [DEVICE_HEADER]: m.dev }, body: meth === 'POST' ? {} : undefined }));
      expect(r.status, path).toBe(404);
      expect(await r.json()).toEqual({ error: 'not_found' });
    }
    expect(touched).toEqual([]);
  });
  it('the shipped wrangler.toml and paid-config keep every marketplace switch off', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_MARKET = "off"/m);
    expect(toml).toMatch(/^SOCIAL_MARKET_TRIAL = "false"/m);
    expect(toml).toMatch(/^SOCIAL_MARKET_MODERATION = "off"/m);
    expect(toml).toMatch(/^SOCIAL_MARKET_PHOTOS = "off"/m);
    expect(toml).toMatch(/^SOCIAL_MARKET_PAUSED = "false"/m);
    expect(toml).not.toMatch(/^crons = \[.*7 11/m); // the proposed daily trigger stays commented out
    const cfg = readFileSync(new URL('../../paid/js/paid-config.js', import.meta.url), 'utf8');
    expect(cfg).toMatch(/^\s*SOCIAL_MARKET: false,/m);
  });
  it('the cron does nothing for the marketplace while it is off', async () => {
    const t = marketEnv({ SOCIAL_MARKET: 'off', SOCIAL_CHAT: 'off' });
    const queries = [];
    const orig = t.db.prepare.bind(t.db);
    t.db.prepare = (sql) => { queries.push(sql); return orig(sql); };
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(queries.filter((q) => /market_/.test(q))).toEqual([]);
  });
  it('chat keeps refusing listing threads exactly as before while the marketplace is off', async () => {
    const t = marketEnv({ SOCIAL_MARKET: 'off' });
    const tim = await member(t, 'tim@example.com', { name: 'Tim', terms: false });
    const ann = await member(t, 'ann@example.com', { name: 'Ann', terms: false });
    const r = await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: 'ml_abcdefghijklmnop' }));
    expect(r).toMatchObject({ status: 400, error: 'bad_request', message: 'Listing threads are not available yet.' });
    // Plain threads are untouched.
    const p = await J(await post(t, ann, '/chat/threads', { handle: tim.handle }));
    expect(p.status).toBe(200);
    expect(p.thread.listing_id).toBe(null);
  });
  it('flag on without the database answers 503 market_unavailable', async () => {
    const t = makeEnv({ SOCIAL_MARKET: 'on' });
    const m = await member(t, 'x@example.com', { name: 'Xena', terms: false });
    expect((await J(await get(t, m, '/market/listings'))).error).toBe('market_unavailable');
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('rules (pure)', () => {
  it('validates every field and fills the region from the lake', () => {
    const ok = validateListing(REEL);
    expect(ok.value).toMatchObject({ title: REEL.title, region: 'central', lake: 'pleasant', price: 120, photos: [] });
    expect(validateListing({ ...REEL, price: '$45' }).value.price).toBe(45);
    const bad = (b) => validateListing({ ...REEL, ...b });
    expect(bad({ title: 'abc' }).field).toBe('title');
    expect(bad({ title: 'x'.repeat(81) }).field).toBe('title');
    expect(bad({ title: 'WTB: Lowrance Elite 9' }).field).toBe('title');
    expect(bad({ category: 'guns' }).field).toBe('category');
    expect(bad({ condition: 'mint' }).field).toBe('condition');
    expect(bad({ price: -1 }).field).toBe('price');
    expect(bad({ price: 12.5 }).field).toBe('price');
    expect(bad({ price: 250001 }).field).toBe('price');
    expect(bad({ area: 'X' }).field).toBe('area');
    expect(bad({ area: '1234 W Main St' }).field).toBe('area');
    expect(bad({ lake: 'nowhere' }).field).toBe('lake');
    expect(bad({ lake: 'pleasant', region: 'north' }).field).toBe('region');
    expect(bad({ lake: null, region: undefined }).field).toBe('region');
    expect(bad({ description: 'x'.repeat(2001) }).field).toBe('description');
    expect(bad({ photos: Array(7).fill('ph_abcdef') }).field).toBe('photos');
    expect(bad({ title: 'Reel for that shit lake' })).toMatchObject({ error: 'bad_field', message: 'Please keep it family friendly.' });
  });
  it('keeps rod lengths and quotes, removes markup and control characters', () => {
    const v = validateListing({ ...REEL, title: `St. Croix 7'2" <b>MH</b> rod‮` }).value;
    expect(v.title).toBe(`St. Croix 7'2" bMH/b rod`);
    expect(cleanMultiline('a\r\n\n\n\n\n\nb​')).toBe('a\n\n\nb');
  });
  it('refuses contact info (links, emails, @names, phone numbers) but not model numbers', () => {
    for (const s of ['call 602-555-1234', 'text (480) 555 1234', 'me at bob@example.com', 'see www.example.com', 'my.site.com', 'IG @bassguy22',
      'six zero two five five five one two three four', 'https://x.y']) expect(hasContact(s), s).toBe(true);
    for (const s of ['Lowrance HDS-12 Live 000-15982-001', '2015 115 hp, 450 hours', '7\'2" MH fast', '2 @ $40 each', 'Garmin 93sv']) expect(hasContact(s), s).toBe(false);
    expect(validateListing({ ...REEL, description: 'Text me 602 555 1234' })).toMatchObject({ error: 'contact_info', field: 'description' });
    expect(looksLikeAddress('North Phoenix')).toBe(false);
    expect(looksLikeAddress('Near 7th St and Bell Rd')).toBe(true);
  });
  it('prohibited items are refused, gear words are fine, negations count', () => {
    for (const [s, rule] of [['Ruger 10/22 rifle', 'firearms'], ['500 rounds of 9mm ammo', 'firearms'], ['Live bait shiners', 'live_animals'],
      ['live shad by the dozen', 'live_animals'], ['will ship anywhere', 'shipping'], ['Payment by gift card', 'shipping'], ['CBD gummies', 'drugs'],
      ['paid in bitcoin', 'shipping'], ['Arizona fishing license', 'licenses']]) {
      expect(checkProhibited(s), s).toMatchObject({ verdict: 'refuse', rule });
    }
    for (const s of ['Speargun and fins', 'Plano ammo can full of jigs', 'Flare gun kit', 'Weed guard jigs, weedless frogs', 'Garmin LiveScope Plus',
      'Rapala Shad Rap crankbaits', 'No shipping, local pickup only', 'Will not ship', 'Live bait bucket with aerator', 'Livewell pump',
      'Gunmetal grey reel', 'Magnum spinnerbaits']) {
      expect(checkProhibited(s), s).toEqual({ verdict: 'ok' });
    }
    expect(checkProhibited('Zelle only, deposit to hold')).toMatchObject({ verdict: 'review', rule: 'payment_signal' });
    expect(checkProhibited('Yeti tundra, fits 30 beer cans')).toMatchObject({ verdict: 'review' });
    expect(checkProhibited('Yeti beer cooler')).toEqual({ verdict: 'ok' });
    expect(checkProhibited('Life jacket under recall')).toMatchObject({ verdict: 'review', rule: 'recall' });
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('who may browse and sell', () => {
  it('signed out = 401; trial browses but cannot list; trials list with SOCIAL_MARKET_TRIAL; lapsed = 402; banned = 403', async () => {
    const t = marketEnv();
    expect((await J(await call(t.env, req('GET', '/market/listings')))).status).toBe(401);
    const trial = await member(t, 'trial@example.com', { paid: false, name: 'Trina', terms: false });
    expect((await J(await get(t, trial, '/market/listings'))).status).toBe(200);
    expect((await J(await post(t, trial, '/market/terms', { accept: true, adult: true }))).error).toBe('paid_only');
    expect((await J(await get(t, trial, '/market/me')))).toMatchObject({ can_sell: false, sell_block: 'paid_only' });
    t.env.SOCIAL_MARKET_TRIAL = 'true';
    expect((await J(await post(t, trial, '/market/terms', { accept: true, adult: true }))).status).toBe(200);
    expect((await list(t, trial, REEL)).status).toBe(200);
    t.env.SOCIAL_MARKET_TRIAL = 'false';
    t.advance(8 * DAY); // trial over
    const lapsed = await J(await get(t, trial, '/market/listings'));
    expect([401, 402]).toContain(lapsed.status);
    const tim = await seller(t);
    await t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, NULL, ?)').run(tim.id, 'test', t.now);
    expect((await J(await get(t, tim, '/market/listings'))).error).toBe('banned');
  });
  it('listing needs the rules accepted (18+) and a screen name; accepting claims the shared handle', async () => {
    const t = marketEnv({ SOCIAL_CHAT: 'off' });
    const noName = await member(t, 'nn@example.com', { terms: false });
    expect((await J(await post(t, noName, '/market/terms', { accept: true, adult: true }))).error).toBe('screen_name_required');
    expect((await J(await get(t, noName, '/market/me')))).toMatchObject({ can_sell: false, sell_block: 'terms_required', handle: null });
    const ann = await member(t, 'ann@example.com', { name: 'Ann', terms: false });
    expect((await list(t, ann, REEL))).toMatchObject({ status: 403, error: 'terms_required' });
    expect((await J(await post(t, ann, '/market/terms', { accept: true }))).status).toBe(400);
    const ok = await J(await post(t, ann, '/market/terms', { accept: true, adult: true }));
    expect(ok.handle).toMatch(/^Ann#\d{4}$/);
    expect(await J(await get(t, ann, '/market/me'))).toMatchObject({ can_sell: true, sell_block: null, terms_accepted: true, handle: ok.handle, active: 0, max_active: 10, messaging: false });
    expect((await list(t, ann, REEL)).status).toBe(200);
  });
  it('meta lists categories, regions, lakes and limits', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const m = await J(await get(t, tim, '/market/meta'));
    expect(m.categories.map((c) => c.id)).toEqual(['rods_reels', 'tackle', 'electronics', 'boats_motors_trailers', 'kayaks_paddle', 'apparel', 'other']);
    expect(m.lakes.find((l) => l.id === 'havasu').region).toBe('colorado_river');
    expect(m.limits).toMatchObject({ max_active: 10, listing_days: 30, renewals: 1, photos: 0 });
    expect(m.messaging).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('listing lifecycle', () => {
  it('create, view, edit, mark sold, remove, delete; no account id or email ever leaves the Worker', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const c = await list(t, tim, REEL);
    expect(c.status).toBe(200);
    const L = c.listing;
    expect(L).toMatchObject({ title: REEL.title, price: 120, region: 'central', lake: 'pleasant', status: 'active', mine: true, renewals: 0, can_renew: false, can_message: false });
    expect(L.expires_at - t.now).toBe(30 * DAY);
    const seen = await J(await get(t, ann, `/market/listings/${L.id}`));
    expect(seen.listing).toMatchObject({ mine: false, can_message: true, seller: { handle: tim.handle, display_name: 'Tim', active_listings: 1 } });
    const raw = JSON.stringify(seen);
    expect(raw).not.toContain(tim.id);
    expect(raw).not.toContain('tim@example.com');
    expect(seen.listing.mod_reason).toBeUndefined();

    // Only the seller edits; everyone else gets the same 404 as a missing listing.
    expect((await J(await post(t, ann, `/market/listings/${L.id}`, { price: 1 }))).status).toBe(404);
    const e = await J(await post(t, tim, `/market/listings/${L.id}`, { price: 99, description: 'Price drop.' }));
    expect(e.listing).toMatchObject({ price: 99, description: 'Price drop.', title: REEL.title });
    expect((await J(await post(t, tim, `/market/listings/${L.id}`, { title: 'Glock and reel' }))).error).toBe('prohibited_item');

    expect((await J(await post(t, ann, `/market/listings/${L.id}/sold`))).status).toBe(404);
    const s = await J(await post(t, tim, `/market/listings/${L.id}/sold`));
    expect(s.listing.status).toBe('sold');
    expect((await J(await get(t, ann, '/market/listings'))).listings).toEqual([]);
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).listing.status).toBe('sold'); // a saved link says Sold
    expect((await J(await post(t, tim, `/market/listings/${L.id}`, { price: 5 }))).error).toBe('cannot_edit');

    const r = await J(await post(t, tim, `/market/listings/${L.id}/remove`));
    expect(r.listing.status).toBe('removed');
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).status).toBe(404);
    expect((await J(await get(t, tim, `/market/listings/${L.id}`))).listing.status).toBe('removed');

    expect((await J(await post(t, ann, `/market/listings/${L.id}/delete`))).status).toBe(404);
    expect((await J(await post(t, tim, `/market/listings/${L.id}/delete`))).ok).toBe(true);
    expect((await J(await get(t, tim, `/market/listings/${L.id}`))).status).toBe(404);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM market_listings').get().n).toBe(0);
  });
  it('prohibited items are refused, contact info too; scam signals go in review (seller only)', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    expect(await list(t, tim, { ...REEL, title: 'Remington 870 shotgun' })).toMatchObject({ status: 422, error: 'prohibited_item', rule: 'firearms' });
    expect(await list(t, tim, { ...REEL, description: 'Can ship via UPS' })).toMatchObject({ status: 422, error: 'prohibited_item', rule: 'shipping' });
    expect(await list(t, tim, { ...REEL, description: 'Email tim@example.com' })).toMatchObject({ status: 422, error: 'contact_info' });
    const p = await list(t, tim, { ...REEL, description: 'Zelle only. Deposit to hold.' });
    expect(p.listing).toMatchObject({ status: 'pending', mod_reason: expect.stringContaining('automatic check') });
    expect((await J(await get(t, ann, `/market/listings/${p.listing.id}`))).status).toBe(404);
    expect((await J(await get(t, ann, '/market/listings'))).listings).toEqual([]);
    expect((await J(await get(t, tim, '/market/mine'))).listings[0].status).toBe('pending');
  });
  it('renew once: only in the last 7 days or after expiry within retention', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const { listing: L } = await list(t, tim, REEL);
    expect(await J(await post(t, tim, `/market/listings/${L.id}/renew`))).toMatchObject({ status: 409, error: 'cannot_renew' });
    t.advance(24 * DAY);
    expect((await J(await get(t, tim, `/market/listings/${L.id}`))).listing.can_renew).toBe(true);
    const r = await J(await post(t, tim, `/market/listings/${L.id}/renew`));
    expect(r.listing).toMatchObject({ status: 'active', renewals: 1, listed_at: t.now, can_renew: false });
    expect(r.listing.expires_at).toBe(t.now + 30 * DAY);
    t.advance(25 * DAY);
    expect(await J(await post(t, tim, `/market/listings/${L.id}/renew`))).toMatchObject({ status: 409, message: expect.stringContaining('once') });
    // A second listing renewed after it expired.
    const { listing: B } = await list(t, tim, BOAT);
    t.advance(35 * DAY);
    const e = await J(await get(t, tim, `/market/listings/${B.id}`));
    expect(e.listing).toMatchObject({ status: 'expired', can_renew: true });
    expect((await J(await post(t, tim, `/market/listings/${B.id}/renew`))).listing.status).toBe('active');
  });
  it('lazy expiry: after 30 days it leaves search and detail with no cron, and the row flips on read', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    t.advance(30 * DAY - 1);
    expect((await J(await get(t, ann, '/market/listings'))).listings).toHaveLength(1);
    t.advance(2);
    expect((await J(await get(t, ann, '/market/listings'))).listings).toEqual([]);
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).status).toBe(404);
    expect(t.db.raw.prepare('SELECT status FROM market_listings WHERE id = ?').get(L.id).status).toBe('expired');
    const mine = await J(await get(t, tim, '/market/mine'));
    expect(mine.listings[0]).toMatchObject({ status: 'expired', can_renew: true });
    expect(mine.active).toBe(0);
  });
  it('sweep: flips overdue rows, hard-deletes ended listings after 30 days (taken down after 90), drops old reports', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: A } = await list(t, tim, REEL);
    const { listing: B } = await list(t, tim, BOAT);
    const { listing: C } = await list(t, tim, KAYAK);
    await post(t, tim, `/market/listings/${B.id}/sold`);
    await post(t, ann, `/market/listings/${C.id}/report`, { reason: 'scam' });
    t.db.raw.prepare("UPDATE market_listings SET status = 'taken_down', ended_at = ? WHERE id = ?").run(t.now, C.id);
    t.advance(31 * DAY);
    expect(await marketSweep(t.env, t.now)).toMatchObject({ expired: 1, deleted: 1 }); // A expires now; B (sold 31 days ago) goes
    const ids = () => t.db.raw.prepare('SELECT id FROM market_listings ORDER BY id').all().map((r) => r.id).sort();
    expect(ids()).toEqual([A.id, C.id].sort());
    t.advance(30 * DAY);
    await marketSweep(t.env, t.now);
    expect(ids()).toEqual([C.id]); // A: 30 days after it expired
    t.advance(30 * DAY);
    const before = t.db.raw.prepare('SELECT COUNT(*) AS n FROM market_reports').get().n;
    await marketSweep(t.env, t.now);
    expect(ids()).toEqual([]); // taken down 91 days ago
    expect(before).toBe(1);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM market_reports').get().n).toBe(0);
  });
  it('the hourly cron runs the sweep while the marketplace is on', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    await list(t, tim, REEL);
    t.advance(31 * DAY);
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(t.db.raw.prepare('SELECT status FROM market_listings').get().status).toBe('expired');
  });
  it('the pause switch stops new listings and edits; sold, remove and delete still work', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const { listing: L } = await list(t, tim, REEL);
    t.env.SOCIAL_MARKET_PAUSED = 'true';
    expect(await list(t, tim, BOAT)).toMatchObject({ status: 503, error: 'market_paused' });
    expect((await J(await post(t, tim, `/market/listings/${L.id}`, { price: 1 }))).status).toBe(503);
    expect((await J(await get(t, tim, '/market/listings'))).listings).toHaveLength(1);
    expect((await J(await post(t, tim, `/market/listings/${L.id}/sold`))).listing.status).toBe('sold');
    expect((await J(await post(t, tim, `/market/listings/${L.id}/delete`))).ok).toBe(true);
  });
  it('a lapsed or banned seller can still take listings down', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const { listing: L } = await list(t, tim, REEL);
    const { listing: B } = await list(t, tim, BOAT);
    await t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, NULL, ?)').run(tim.id, 'x', t.now);
    expect((await J(await post(t, tim, `/market/listings/${L.id}/remove`))).listing.status).toBe('removed');
    expect((await J(await get(t, tim, '/market/mine'))).listings).toHaveLength(2);
    expect((await J(await post(t, tim, `/market/listings/${B.id}/delete`))).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('moderation hook (SOCIAL_MARKET_MODERATION)', () => {
  const openai = (result, status = 200) => (url) => (url.includes('/v1/moderations') ? Response.json({ results: [result] }, { status }) : null);
  it('off = no OpenAI call; on: clean = live, flagged = in review, clear violation = refused, failed check = in review', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    expect((await list(t, tim, REEL)).listing.status).toBe('active');
    expect(t.calls.some((c) => c.url.includes('moderations'))).toBe(false);
    t.env.SOCIAL_MARKET_MODERATION = 'on';
    t.env.OPENAI_API_KEY = 'sk-test-not-real';
    let result = { flagged: false, categories: {}, category_scores: { harassment: 0.01 } };
    let status = 200;
    t.respond((url) => (url.includes('/v1/moderations') ? Response.json({ results: [result] }, { status }) : null));
    expect((await list(t, tim, BOAT)).listing.status).toBe('active');
    const sent = JSON.parse(t.calls.filter((c) => c.url.includes('moderations')).at(-1).init.body);
    expect(sent.input).toContain(BOAT.title);
    result = { flagged: true, categories: { harassment: true }, category_scores: { harassment: 0.6 } };
    expect((await list(t, tim, KAYAK)).listing.status).toBe('pending');
    result = { flagged: true, categories: { violence: true }, category_scores: { violence: 0.95 } };
    expect(await list(t, tim, { ...REEL, title: 'Another reel for sale' })).toMatchObject({ status: 422, error: 'listing_rejected' });
    status = 500;
    expect((await list(t, tim, { ...REEL, title: 'Third reel for sale' })).listing.status).toBe('pending');
    expect(openai).toBeTypeOf('function');
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('search and browse', () => {
  async function seed(t) {
    const tim = await seller(t);
    const bob = await member(t, 'bob@example.com', { name: 'Bob' });
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const ids = {};
    ids.reel = (await list(t, tim, REEL)).listing.id; t.advance(1000);
    ids.boat = (await list(t, tim, BOAT)).listing.id; t.advance(1000);
    ids.kayak = (await list(t, bob, KAYAK)).listing.id; t.advance(1000);
    ids.finder = (await list(t, bob, { title: 'Garmin Striker 4 fish finder', category: 'electronics', condition: 'good', price: 80, area: 'Lake Havasu City', lake: 'havasu', description: '100% working, 50_50 split screen' })).listing.id; t.advance(1000);
    ids.jigs = (await list(t, tim, { title: 'Box of football jigs', category: 'tackle', condition: 'new', price: 25, area: 'Payson', region: 'rim', description: 'Green pumpkin.' })).listing.id;
    return { tim, bob, ann, ids };
  }
  const q = async (t, m, s) => (await J(await get(t, m, '/market/listings' + s)));
  it('newest first; filters by category, region, lake, price range, free and text', async () => {
    const t = marketEnv();
    const { ann, ids } = await seed(t);
    const all = await q(t, ann, '');
    expect(all.listings.map((l) => l.id)).toEqual([ids.jigs, ids.finder, ids.kayak, ids.boat, ids.reel]);
    expect(all.listings[0]).toEqual({ id: ids.jigs, title: 'Box of football jigs', price: 25, category: 'tackle', condition: 'new', area: 'Payson', region: 'rim', lake: null, photo: null, listed_at: expect.any(Number), status: 'active' });
    expect(all.next_cursor).toBe(null);
    expect((await q(t, ann, '?category=electronics')).listings.map((l) => l.id)).toEqual([ids.finder]);
    expect((await q(t, ann, '?region=central')).listings.map((l) => l.id)).toEqual([ids.boat, ids.reel]);
    expect((await q(t, ann, '?lake=havasu')).listings.map((l) => l.id)).toEqual([ids.finder]);
    expect((await q(t, ann, '?min=50&max=200')).listings.map((l) => l.id)).toEqual([ids.finder, ids.reel]);
    expect((await q(t, ann, '?free=1')).listings.map((l) => l.id)).toEqual([ids.kayak]);
    expect((await q(t, ann, '?q=garmin%20finder')).listings.map((l) => l.id)).toEqual([ids.finder]);
    expect((await q(t, ann, '?q=TRACKER')).listings.map((l) => l.id)).toEqual([ids.boat]);
    expect((await q(t, ann, '?q=Payson')).listings.map((l) => l.id)).toEqual([ids.jigs]); // area is searchable
    expect((await q(t, ann, '?q=%25')).listings).toHaveLength(5); // a lone % is not a wildcard (dropped as a 1-char term)
    // Search is by words: punctuation (incl. the LIKE wildcards % and _) splits words and never reaches SQL.
    expect((await q(t, ann, '?q=50_50')).listings.map((l) => l.id)).toEqual([ids.finder, ids.boat]); // "50" (50_50 screen, 50 hp)
    expect((await q(t, ann, '?q=zz_qq')).listings).toEqual([]);
  });
  it('sorts by price both ways and pages with a cursor (no duplicates, no gaps)', async () => {
    const t = marketEnv();
    const { ann, ids } = await seed(t);
    expect((await q(t, ann, '?sort=price_asc')).listings.map((l) => l.price)).toEqual([0, 25, 80, 120, 9500]);
    expect((await q(t, ann, '?sort=price_desc')).listings.map((l) => l.price)).toEqual([9500, 120, 80, 25, 0]);
    for (const sort of ['new', 'price_asc', 'price_desc']) {
      const seen = [];
      let cur = null;
      for (let i = 0; i < 5; i++) {
        const r = await q(t, ann, `?sort=${sort}&limit=2${cur ? '&cursor=' + encodeURIComponent(cur) : ''}`);
        seen.push(...r.listings.map((l) => l.id));
        cur = r.next_cursor;
        if (!cur) break;
      }
      expect(seen.sort(), sort).toEqual(Object.values(ids).sort());
    }
  });
  it('bad filters and cursors answer 400', async () => {
    const t = marketEnv();
    const { ann } = await seed(t);
    for (const s of ['?category=guns', '?region=mars', '?lake=x', '?min=abc', '?min=50&max=10', '?sort=random', '?cursor=new.1.zz', '?limit=0',
      '?sort=price_asc&cursor=new.1.ml_abcdefghijkl']) {
      expect((await q(t, ann, s)).status, s).toBe(400);
    }
    expect((await q(t, ann, '?limit=500')).status).toBe(200);
  });
  it('short cards by id for chat inbox labels, only what you may see', async () => {
    const t = marketEnv();
    const { tim, ann, ids } = await seed(t);
    await post(t, tim, `/market/listings/${ids.boat}/remove`);
    const r = await J(await get(t, ann, `/market/cards?ids=${ids.reel},${ids.boat},nonsense`));
    expect(r.listings.map((l) => l.id)).toEqual([ids.reel]);
    expect((await J(await get(t, tim, `/market/cards?ids=${ids.boat}`))).listings[0].status).toBe('removed');
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('caps and rate limits', () => {
  it('max live listings per seller; marking one sold frees a slot', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MAX_ACTIVE: '2' });
    const tim = await seller(t);
    const a = await list(t, tim, REEL);
    await list(t, tim, BOAT);
    expect(await list(t, tim, KAYAK)).toMatchObject({ status: 409, error: 'too_many_listings' });
    await post(t, tim, `/market/listings/${a.listing.id}/sold`);
    expect((await list(t, tim, KAYAK)).status).toBe(200);
  });
  it('a parallel burst cannot squeeze past the cap or the hourly create limit', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MAX_ACTIVE: '3' });
    t.db.jitter = true;
    const tim = await seller(t);
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => list(t, tim, { ...REEL, title: `Reel number ${i + 1} for sale` })));
    expect(rs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(3);
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM market_listings WHERE status = 'active'").get().n).toBeLessThanOrEqual(3);
  });
  it('5 new listings per hour, then 429 with Retry-After', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    for (let i = 0; i < 5; i++) {
      const r = await list(t, tim, { ...REEL, title: `Reel number ${i + 1} for sale` });
      expect(r.status).toBe(200);
      await post(t, tim, `/market/listings/${r.listing.id}/delete`); // deleting does not give the slot back
    }
    const r = await post(t, tim, '/market/listings', REEL);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('Retry-After'))).toBeGreaterThan(0);
    t.advance(3601e3);
    expect((await list(t, tim, REEL)).status).toBe(200);
  });
});

// Fixes from the independent review (Dec 13 2026): review can't be skipped by expiry, renewal or "sold".
describe('review holds (independent review fixes)', () => {
  it('a listing that expires in review comes back in review on renew, never straight live', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const p = await list(t, tim, { ...REEL, description: 'Zelle only. Deposit to hold.' });
    expect(p.listing.status).toBe('pending');
    t.advance(31 * DAY);
    expect((await J(await get(t, tim, `/market/listings/${p.listing.id}`))).listing.status).toBe('expired');
    const r = await J(await post(t, tim, `/market/listings/${p.listing.id}/renew`));
    expect(r.listing.status).toBe('pending');
    expect((await J(await get(t, ann, `/market/listings/${p.listing.id}`))).status).toBe(404);
  });
  it('editing an expired listing into review-worthy text keeps the hold for the renewal', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const { listing: L } = await list(t, tim, REEL);
    t.advance(31 * DAY);
    expect((await J(await post(t, tim, `/market/listings/${L.id}`, { description: 'Zelle only. Deposit to hold.' }))).listing.status).toBe('expired');
    expect((await J(await post(t, tim, `/market/listings/${L.id}/renew`))).listing.status).toBe('pending');
  });
  it('mark sold is refused while in review (sold is public); remove still works', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const p = await list(t, tim, { ...REEL, description: 'Zelle only. Deposit to hold.' });
    expect(await J(await post(t, tim, `/market/listings/${p.listing.id}/sold`))).toMatchObject({ status: 409, error: 'cannot_edit' });
    t.advance(31 * DAY);
    expect(await J(await post(t, tim, `/market/listings/${p.listing.id}/sold`))).toMatchObject({ status: 409, error: 'cannot_edit' });
    expect((await J(await get(t, ann, `/market/listings/${p.listing.id}`))).status).toBe(404);
    expect((await J(await post(t, tim, `/market/listings/${p.listing.id}/remove`))).listing.status).toBe('removed');
    // and a sold row that somehow carries a review note is never shown to others
    const { listing: L } = await list(t, tim, BOAT);
    t.db.raw.prepare("UPDATE market_listings SET status = 'sold', mod_note = 'rule:x' WHERE id = ?").run(L.id);
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).status).toBe(404);
  });
  it('an edit racing a takedown loses (status checked in the write)', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-not-real', CHAT_ADMIN_TOKEN: 'admin-token-for-tests-0123456789' });
    const tim = await seller(t);
    const { listing: L } = await list(t, tim, REEL);
    // The moderation call is where the takedown lands.
    t.respond((url) => {
      if (!url.includes('/v1/moderations')) return null;
      t.db.raw.prepare("UPDATE market_listings SET status = 'taken_down', mod_note = 'takedown:scam' WHERE id = ?").run(L.id);
      return Response.json({ results: [{ flagged: false, categories: {}, category_scores: {} }] });
    });
    expect(await J(await post(t, tim, `/market/listings/${L.id}`, { price: 99 }))).toMatchObject({ status: 409, error: 'cannot_edit' });
    expect(t.db.raw.prepare('SELECT status, price FROM market_listings WHERE id = ?').get(L.id)).toEqual({ status: 'taken_down', price: 120 });
  });
  it('a rate-limited create or edit makes no moderation call', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-not-real' });
    const tim = await seller(t);
    t.respond((url) => (url.includes('/v1/moderations') ? Response.json({ results: [{ flagged: false, categories: {}, category_scores: {} }] }) : null));
    const n = () => t.calls.filter((c) => c.url.includes('moderations')).length;
    for (let i = 0; i < 5; i++) await list(t, tim, { ...REEL, title: `Reel number ${i + 1} for sale` });
    const before = n();
    expect((await post(t, tim, '/market/listings', REEL)).status).toBe(429);
    expect(n()).toBe(before);
    const id = t.db.raw.prepare('SELECT id FROM market_listings LIMIT 1').get().id;
    for (let i = 0; i < 30; i++) t.db.raw.prepare("INSERT INTO market_rl (account_id, kind, at) VALUES (?, 'edit', ?)").run(tim.id, t.now);
    expect((await post(t, tim, `/market/listings/${id}`, { price: 5 })).status).toBe(429);
    expect(n()).toBe(before);
  });
  it('parallel renewals of expired listings cannot pass the live cap', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MAX_ACTIVE: '3' });
    t.db.jitter = true;
    const tim = await seller(t);
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await list(t, tim, { ...REEL, title: `Old reel number ${i + 1}` })).listing.id);
    t.advance(31 * DAY);
    ids.push((await list(t, tim, { ...REEL, title: 'Fresh reel number 1' })).listing.id);
    ids.push((await list(t, tim, { ...REEL, title: 'Fresh reel number 2' })).listing.id);
    const rs = await Promise.all(ids.slice(0, 3).map(async (id) => J(await post(t, tim, `/market/listings/${id}/renew`))));
    for (const r of rs) expect(r.status === 200 || r.error === 'too_many_listings').toBe(true);
    const live = t.db.raw.prepare("SELECT COUNT(*) AS n FROM market_listings WHERE status IN ('active', 'pending')").get().n;
    expect(live).toBeLessThanOrEqual(3);
    // refused renewals are rolled back completely (still expired, renewal not used)
    for (const [i, r] of rs.entries()) if (r.status !== 200) expect(t.db.raw.prepare('SELECT status, renewals FROM market_listings WHERE id = ?').get(ids[i])).toEqual({ status: 'expired', renewals: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('reports, blocks, bans', () => {
  it('report reasons; one report per member; 3 different members put a live listing in review', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const { listing: L } = await list(t, tim, REEL);
    const [a, b, c] = [await member(t, 'a@example.com', { name: 'Amy' }), await member(t, 'b@example.com', { name: 'Ben' }), await member(t, 'c@example.com', { name: 'Cal' })];
    expect((await J(await post(t, a, `/market/listings/${L.id}/report`, { reason: 'nope' }))).error).toBe('bad_reason');
    expect((await J(await post(t, tim, `/market/listings/${L.id}/report`, { reason: 'scam' }))).status).toBe(404);
    const r1 = await J(await post(t, a, `/market/listings/${L.id}/report`, { reason: 'scam', note: 'Asked for a deposit <script>' }));
    const r1b = await J(await post(t, a, `/market/listings/${L.id}/report`, { reason: 'scam' }));
    expect(r1b.report_id).toBe(r1.report_id);
    await post(t, b, `/market/listings/${L.id}/report`, { reason: 'prohibited' });
    expect((await J(await get(t, c, `/market/listings/${L.id}`))).listing.status).toBe('active');
    await post(t, c, `/market/listings/${L.id}/report`, { reason: 'other' });
    expect((await J(await get(t, c, `/market/listings/${L.id}`))).status).toBe(404);
    const own = await J(await get(t, tim, `/market/listings/${L.id}`));
    expect(own.listing).toMatchObject({ status: 'pending', mod_reason: expect.stringContaining('reported') });
    // An edit can't clear the review.
    expect((await J(await post(t, tim, `/market/listings/${L.id}`, { price: 10 }))).listing.status).toBe('pending');
    const rows = t.db.raw.prepare('SELECT * FROM market_reports').all();
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === r1.report_id).note).toBe('Asked for a deposit script');
    expect(JSON.parse(rows[0].snapshot).title).toBe(REEL.title);
  });
  it('block seller (the one chat block list): listings hidden both ways, chat closed, unblock restores', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    const { listing: A } = await list(t, ann, BOAT);
    expect((await J(await post(t, ann, '/market/blocks', { listing_id: L.id }))).ok).toBe(true);
    expect((await J(await get(t, ann, '/market/listings'))).listings.map((l) => l.id)).toEqual([A.id]);
    expect((await J(await get(t, tim, '/market/listings'))).listings.map((l) => l.id)).toEqual([L.id]);
    expect((await J(await get(t, tim, `/market/listings/${A.id}`))).status).toBe(404);
    expect((await J(await get(t, ann, '/market/blocks'))).blocked.map((b) => b.handle)).toEqual([tim.handle]);
    expect((await J(await get(t, ann, '/chat/blocks'))).blocked.map((b) => b.handle)).toEqual([tim.handle]);
    expect((await J(await post(t, ann, '/chat/threads', { handle: tim.handle }))).error).toBe('no_such_member');
    expect((await J(await post(t, ann, '/market/blocks/remove', { handle: tim.handle }))).ok).toBe(true);
    expect((await J(await get(t, ann, '/market/listings'))).listings).toHaveLength(2);
  });
  it('report with block:true also blocks', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    await post(t, ann, `/market/listings/${L.id}/report`, { reason: 'scam', block: true });
    expect((await J(await get(t, ann, '/market/listings'))).listings).toEqual([]);
  });
  it('a banned seller\'s listings disappear at once', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    await t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, ?, ?)').run(tim.id, 'x', t.now + DAY, t.now);
    expect((await J(await get(t, ann, '/market/listings'))).listings).toEqual([]);
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).status).toBe(404);
    t.advance(DAY + 1);
    expect((await J(await get(t, ann, '/market/listings'))).listings).toHaveLength(1);
  });
  it('admin: token required, reports list, take down and restore', async () => {
    const t = marketEnv({ CHAT_ADMIN_TOKEN: 'admin-token-for-tests-only-0123456789' });
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    await post(t, ann, `/market/listings/${L.id}/report`, { reason: 'prohibited' });
    const admin = (meth, path, body) => call(t.env, req(meth, path, { body, headers: { Authorization: 'Bearer admin-token-for-tests-only-0123456789' } }));
    expect((await call(t.env, req('GET', '/market/admin/reports', { headers: { Authorization: 'Bearer wrong' } }))).status).toBe(404);
    expect((await J(await admin('GET', '/market/admin/reports'))).reports).toHaveLength(1);
    expect((await J(await admin('POST', '/market/admin/takedown', { listing_id: L.id, reason: 'Looks like a rifle scope mount' }))).status).toBe('taken_down');
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).status).toBe(404);
    expect((await J(await get(t, tim, `/market/listings/${L.id}`))).listing.mod_reason).toBe('Looks like a rifle scope mount');
    expect((await J(await admin('POST', '/market/admin/restore', { listing_id: L.id }))).status).toBe('active');
    expect((await J(await admin('GET', '/market/admin/reports'))).reports).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('Message seller = the 1:1 chat with a listing_id', () => {
  it('opens or reuses one thread per buyer + listing, separate from the plain DM; messages flow with chat rules', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    const { listing: B } = await list(t, tim, BOAT);
    const o1 = await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id }));
    expect(o1).toMatchObject({ status: 200, created: true, thread: { listing_id: L.id, other: { handle: tim.handle } } });
    const o2 = await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id }));
    expect(o2).toMatchObject({ created: false, thread: { id: o1.thread.id } });
    const o3 = await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: B.id }));
    expect(o3.thread.id).not.toBe(o1.thread.id);
    const plain = await J(await post(t, ann, '/chat/threads', { handle: tim.handle }));
    expect(plain.thread).toMatchObject({ listing_id: null });
    expect(new Set([o1.thread.id, o3.thread.id, plain.thread.id]).size).toBe(3);
    const m = await J(await post(t, ann, `/chat/threads/${o1.thread.id}/messages`, { body: 'Is the reel still available?' }));
    expect(m.status).toBe(200);
    const inbox = await J(await get(t, tim, '/chat/threads'));
    const th = inbox.threads.find((x) => x.id === o1.thread.id);
    expect(th).toMatchObject({ listing_id: L.id, unread: 1, last_message: { body: 'Is the reel still available?' } });
    // The seller answers in the same thread (it already exists, so the seller can open it too).
    expect((await J(await post(t, tim, '/chat/threads', { handle: ann.handle, listing_id: L.id }))).thread.id).toBe(o1.thread.id);
  });
  it('refuses a listing that is not live, a handle that is not the seller, your own listing; existing threads still open', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const bob = await member(t, 'bob@example.com', { name: 'Bob' });
    const { listing: L } = await list(t, tim, REEL);
    expect(await J(await post(t, ann, '/chat/threads', { handle: bob.handle, listing_id: L.id }))).toMatchObject({ status: 404, message: 'This listing is no longer available.' });
    expect((await J(await post(t, tim, '/chat/threads', { handle: ann.handle, listing_id: L.id }))).status).toBe(404); // seller can't start one
    expect((await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: 'ml_doesnotexist000' }))).status).toBe(404);
    expect((await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: 'L1' }))).error).toBe('bad_request');
    const o = await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id }));
    await post(t, tim, `/market/listings/${L.id}/sold`);
    expect((await J(await post(t, bob, '/chat/threads', { handle: tim.handle, listing_id: L.id }))).status).toBe(404);
    expect((await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id }))).thread.id).toBe(o.thread.id);
  });
  it('chat rules apply: who-can-message, blocks and the chat thread limit', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    await post(t, tim, '/chat/settings', { who_can_message: 'nobody' });
    expect((await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id }))).error).toBe('no_such_member');
    await post(t, tim, '/chat/settings', { who_can_message: 'anyone' });
    await post(t, tim, '/chat/blocks', { handle: ann.handle });
    expect((await J(await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id }))).error).toBe('no_such_member');
  });
  it('messaging stays off while chat is off (release gate): can_message false, chat routes 404', async () => {
    const t = marketEnv({ SOCIAL_CHAT: 'off' });
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).listing.can_message).toBe(false);
    expect((await J(await get(t, ann, '/market/meta'))).messaging).toBe(false);
    expect((await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('account deletion', () => {
  it('deletes the seller\'s listings, terms and filed reports; reports about them stay until the sweep', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    const { listing: L } = await list(t, tim, REEL);
    const { listing: A } = await list(t, ann, BOAT);
    await post(t, ann, `/market/listings/${L.id}/report`, { reason: 'scam' });
    await post(t, tim, `/market/listings/${A.id}/report`, { reason: 'other' });
    expect((await J(await post(t, tim, '/account/delete'))).deleted).toBe(true);
    const rows = (sql, ...a) => t.db.raw.prepare(sql).all(...a);
    expect(rows('SELECT id FROM market_listings WHERE seller_id = ?', tim.id)).toEqual([]);
    expect(rows('SELECT * FROM market_terms WHERE account_id = ?', tim.id)).toEqual([]);
    expect(rows('SELECT * FROM market_reports WHERE reporter_id = ?', tim.id)).toEqual([]);
    expect(rows('SELECT * FROM market_reports WHERE seller_id = ?', tim.id)).toHaveLength(1);
    expect((await J(await get(t, ann, `/market/listings/${L.id}`))).status).toBe(404);
    expect((await J(await get(t, ann, '/market/listings'))).listings.map((l) => l.id)).toEqual([A.id]);
  });
  it('runs with the marketplace switched off, and never blocks a deletion when the market tables are missing', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    await list(t, tim, REEL);
    t.env.SOCIAL_MARKET = 'off';
    t.env.SOCIAL_CHAT = 'off';
    expect((await J(await post(t, tim, '/account/delete'))).deleted).toBe(true);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM market_listings').get().n).toBe(0);
    // A database with only the chat tables (0400 not applied yet).
    const u = makeEnv();
    u.env.CHAT_DB = new FakeD1();
    const m = await member(u, 'z@example.com', { name: 'Zed', terms: false });
    expect((await J(await call(u.env, req('POST', '/account/delete', { token: m.token, headers: { [DEVICE_HEADER]: m.dev } })))).deleted).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
describe('photos (interface only; C3 joins later)', () => {
  function fakeProvider() {
    const p = {
      approved: new Map(), released: [], claims: [],
      async claim(env, { accountId, photoId, listingId }) {
        p.claims.push(photoId);
        const o = p.approved.get(photoId);
        if (!o) return { error: 'not_found' };
        if (o.owner !== accountId) return { error: 'not_yours' };
        return o.pending ? { error: 'pending' } : { ok: true, listingId };
      },
      async urls(env, ids) { return new Map(ids.filter((i) => p.approved.has(i)).map((i) => [i, { thumb: `https://img.test/${i}/t`, full: `https://img.test/${i}/f`, w: 800, h: 600 }])); },
      async release(env, { photoIds }) { p.released.push(...photoIds); },
    };
    return p;
  }
  it('without a provider or with the flag off, photos are refused (409) and text listings work', async () => {
    const t = marketEnv();
    const tim = await seller(t);
    expect(await list(t, tim, { ...REEL, photos: ['ph_abcdef1'] })).toMatchObject({ status: 409, error: 'photos_unavailable' });
    registerListingPhotoProvider(fakeProvider());
    expect((await list(t, tim, { ...REEL, photos: ['ph_abcdef1'] })).status).toBe(409); // flag still off
    expect((await list(t, tim, REEL)).status).toBe(200);
  });
  it('with a provider: claimed on create, URLs on cards and detail, released on edit, delete and account deletion', async () => {
    const t = marketEnv({ SOCIAL_MARKET_PHOTOS: 'on' });
    const p = fakeProvider();
    registerListingPhotoProvider(p);
    const tim = await seller(t);
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    for (const id of ['ph_one111', 'ph_two222', 'ph_three3']) p.approved.set(id, { owner: tim.id });
    p.approved.set('ph_anns11', { owner: ann.id });
    p.approved.set('ph_wait11', { owner: tim.id, pending: true });
    expect((await list(t, tim, { ...REEL, photos: ['ph_anns11'] })).field).toBe('photos');
    expect((await list(t, tim, { ...REEL, photos: ['ph_wait11'] })).message).toMatch(/still being checked/);
    const { listing: L } = await list(t, tim, { ...REEL, photos: ['ph_one111', 'ph_two222'] });
    expect(L.photo).toBe('https://img.test/ph_one111/t');
    expect(L.photos.map((x) => x.id)).toEqual(['ph_one111', 'ph_two222']);
    expect((await J(await get(t, ann, '/market/listings'))).listings[0].photo).toBe('https://img.test/ph_one111/t');
    const e = await J(await post(t, tim, `/market/listings/${L.id}`, { photos: ['ph_two222', 'ph_three3'] }));
    expect(e.listing.photos.map((x) => x.id)).toEqual(['ph_two222', 'ph_three3']);
    expect(p.released).toEqual(['ph_one111']);
    await post(t, tim, `/market/listings/${L.id}/delete`);
    expect(p.released).toEqual(['ph_one111', 'ph_two222', 'ph_three3']);
    p.approved.set('ph_four44', { owner: tim.id });
    await list(t, tim, { ...REEL, photos: ['ph_four44'] });
    await post(t, tim, '/account/delete');
    expect(p.released).toContain('ph_four44');
  });
});
