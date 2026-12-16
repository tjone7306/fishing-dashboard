// Marketplace listings through the real Worker routes: create / edit / delete, what other members can see of a
// seller, spam and abuse limits, search. Fakes only (market-helpers.js).
import { describe, it, expect } from 'vitest';
import { marketEnv, member, post, get, J, admin, create, edit, act, view, browse, row, rows, REEL } from './market-helpers.js';
import { marketSweep, DAY, LIMITS } from '../src/market/service.js';

describe('create', () => {
  it('stores exactly the listed fields; anything else sent is ignored', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const r = await create(t, tim, { seller_id: ann.id, status: 'sold', id: 'ml_mineminemine', expires_at: 9e15, renewals: -5, mod_note: 'x', email: 'a@b.co', phone: '6025551234' });
    expect(r.http).toBe(200);
    expect(r.listing).toMatchObject({ status: 'active', mine: true, renewals: 0, region: 'central', price: 120 });
    expect(row(t, r.listing.id)).toMatchObject({ seller_id: tim.id, status: 'active', renewals: 0, mod_note: null, expires_at: t.now + 30 * DAY });
    expect(r.listing.id).not.toBe('ml_mineminemine');
    expect(JSON.stringify(row(t, r.listing.id))).not.toMatch(/6025551234|a@b\.co/);
  });
  it('a refused listing leaves nothing behind and uses no create slot', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    for (const bad of [{ title: 'x' }, { price: '12,50' }, { description: 'call 602-555-1234' }, { title: 'Never fired Glock' }, { area: '1234 W Main St' }, { video: 'vd_abcdef' }]) {
      expect((await create(t, tim, bad)).http, JSON.stringify(bad)).toBeGreaterThanOrEqual(400);
    }
    expect(rows(t)).toBe(0);
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM market_rl WHERE kind = 'create'").get().n).toBe(0);
  });
  it('odd bodies are a 400, never a 500', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    for (const b of [null, [], 'text', 5, { title: {} }, { ...REEL, description: 7 }, { ...REEL, photos: { length: 1 } }, { ...REEL, lake: ['pleasant'] }, { ...REEL, category: '__proto__' }]) {
      expect((await post(t, tim, '/market/listings', b)).status, JSON.stringify(b)).toBe(400);
    }
  });
  it('the same listing twice is refused, also on a double tap; a changed one or a relist after removing is fine', async () => {
    const t = marketEnv();
    t.db.jitter = true;
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const two = await Promise.all([create(t, tim), create(t, tim), create(t, tim)]);
    expect(two.filter((r) => r.http === 200)).toHaveLength(1);
    expect(two.filter((r) => r.error === 'duplicate_listing')).toHaveLength(2);
    expect(rows(t)).toBe(1);
    expect(await create(t, tim, { title: ' Shimano  Stradic 3000 spinning reel ' })).toMatchObject({ http: 409, error: 'duplicate_listing' });
    expect((await create(t, tim, { price: 110 })).http).toBe(200);
    expect((await create(t, ann)).http).toBe(200); // another member may sell the same reel
    await act(t, tim, two.find((r) => r.http === 200).listing.id, 'remove');
    expect((await create(t, tim)).http).toBe(200);
  });
});

describe('edit', () => {
  it('re-runs every check; a refused edit changes nothing', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    const before = row(t, L.id);
    for (const b of [{ title: 'ab' }, { price: -1 }, { description: 'IG: bassguy22' }, { description: 'No trades, shipping available' }, { lake: 'havasu', region: 'rim' }]) {
      expect((await edit(t, tim, L.id, b)).http, JSON.stringify(b)).toBeGreaterThanOrEqual(400);
    }
    expect(row(t, L.id)).toEqual(before);
  });
  it('changes only what was sent, keeps the dates and the search text in step', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim);
    t.advance(DAY);
    const e = await edit(t, tim, L.id, { title: 'Daiwa Ballistic reel', lake: 'havasu' });
    expect(e.listing).toMatchObject({ title: 'Daiwa Ballistic reel', lake: 'havasu', region: 'colorado_river', price: 120, description: REEL.description, listed_at: L.listed_at, expires_at: L.expires_at });
    expect((await browse(t, ann, '?q=ballistic')).map((l) => l.id)).toEqual([L.id]);
    expect(await browse(t, ann, '?q=stradic')).toEqual([]);
  });
  it('only the seller: for anyone else it looks missing, whatever the action', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim);
    expect(await edit(t, ann, L.id, { price: 1 })).toMatchObject({ http: 404, error: 'not_found' });
    for (const what of ['renew', 'sold', 'remove', 'delete']) expect(await act(t, ann, L.id, what), what).toMatchObject({ http: 404, error: 'not_found' });
    expect(row(t, L.id)).toMatchObject({ status: 'active', price: 120 });
  });
  it('sold, removed and taken-down listings are final', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const make = async (price) => (await create(t, tim, { price })).listing.id;
    const sold = await make(1), removed = await make(2), down = await make(3);
    await act(t, tim, sold, 'sold'); await act(t, tim, removed, 'remove'); await admin(t, 'takedown', { listing_id: down, reason: 'scam' });
    for (const id of [sold, removed, down]) {
      expect(await edit(t, tim, id, { price: 9 })).toMatchObject({ http: 409, error: 'cannot_edit' });
      expect(await act(t, tim, id, 'renew')).toMatchObject({ http: 409 });
    }
    expect((await act(t, tim, removed, 'sold')).http).toBe(409);
    expect((await act(t, tim, down, 'remove')).http).toBe(409); // a takedown can't be relabelled
  });
  it('two edits at once: one wins, the other is told to reload (no silent mix)', async () => {
    const t = marketEnv();
    t.db.jitter = true;
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    const rs = await Promise.all([edit(t, tim, L.id, { price: 100 }), edit(t, tim, L.id, { price: 90 }), edit(t, tim, L.id, { price: 80 })]);
    const won = rs.filter((r) => r.http === 200);
    expect(won.length).toBeGreaterThanOrEqual(1);
    for (const r of rs) if (r.http !== 200) expect(r).toMatchObject({ http: 409, error: 'cannot_edit' });
    expect([100, 90, 80]).toContain(row(t, L.id).price);
  });
});

describe('delete', () => {
  it('gone at once for everyone, in every state, and needs no pass, limit or review', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const live = (await create(t, tim)).listing.id, held = (await create(t, tim, { description: 'Venmo only' })).listing.id, down = (await create(t, tim, { price: 5 })).listing.id;
    await admin(t, 'takedown', { listing_id: down });
    for (let i = 0; i < LIMITS.edit[0].n; i++) t.db.raw.prepare("INSERT INTO market_rl (account_id, kind, at) VALUES (?, 'edit', ?)").run(tim.id, t.now);
    expect((await act(t, tim, live, 'sold')).http).toBe(429); // the edit limit is used up
    for (const id of [live, held, down]) expect((await act(t, tim, id, 'delete')).http).toBe(200);
    expect(rows(t)).toBe(0);
    expect((await view(t, ann, live)).http).toBe(404);
    expect((await act(t, tim, live, 'delete')).http).toBe(404);
  });
  it('a report keeps its copy of the words after the listing is deleted, then goes with the sweep', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim);
    await act(t, ann, L.id, 'report', { reason: 'scam', note: 'asked for a deposit' });
    await act(t, tim, L.id, 'delete');
    const r = (await J(await admin(t, 'reports'))).reports;
    expect(r).toHaveLength(1);
    expect(r[0].snapshot.title).toBe(REEL.title);
    t.advance(91 * DAY);
    await marketSweep(t.env, t.now);
    expect((await J(await admin(t, 'reports'))).reports).toEqual([]);
  });
});

describe('seller privacy', () => {
  it('no answer another member can get holds the seller\'s email, billing name, account id or device', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim', 'tim.secret@example.com'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim);
    const sold = (await create(t, tim, { price: 60 })).listing.id;
    await act(t, tim, sold, 'sold');
    const thread = await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id });
    expect(thread.status).toBe(200);
    const answers = [thread];
    for (const p of ['/market/listings', '/market/listings?q=shimano', `/market/listings/${L.id}`, `/market/listings/${sold}`, `/market/cards?ids=${L.id},${sold}`, '/market/me', '/market/mine', '/market/meta', '/market/blocks']) answers.push(await get(t, ann, p));
    answers.push(await post(t, ann, `/market/listings/${L.id}/report`, { reason: 'other' }), await post(t, ann, '/market/blocks', { listing_id: L.id }), await get(t, ann, '/market/blocks'));
    for (const r of answers) {
      const s = await r.text();
      expect(r.status).toBeLessThan(400);
      for (const secret of ['tim.secret', '@example.com', 'Billingname', tim.id, tim.dev, 'seller_id', 'account_id', 'mod_note', 'phone', 'email']) expect(s, secret).not.toContain(secret);
      expect(r.headers.get('Cache-Control')).toMatch(/no-store/);
    }
  });
  it('the listing page names exactly these things about a seller', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing } = await view(t, ann, (await create(t, tim)).listing.id);
    expect(listing.seller).toEqual({ handle: tim.handle, display_name: 'Tim', active_listings: 1 });
    expect(Object.keys(listing).sort()).toEqual(['area', 'can_message', 'can_renew', 'category', 'condition', 'created_at', 'description', 'expires_at', 'id', 'lake', 'listed_at',
      'mine', 'photo', 'photos', 'price', 'region', 'renewals', 'seller', 'status', 'title']);
  });
  it('review and takedown reasons are for the seller only', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim, { description: 'Venmo only' });
    expect((await view(t, tim, L.id)).listing.mod_reason).toBeTruthy();
    expect(await view(t, ann, L.id)).toEqual({ http: 404, error: 'not_found' });
    expect((await J(await get(t, ann, '/market/cards?ids=' + L.id))).listings).toEqual([]);
  });
  it('a reporter is never named to the seller', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    const who = [];
    for (const n of ['Ann', 'Bob', 'Cat']) { const m = await member(t, n); who.push(m); await act(t, m, L.id, 'report', { reason: 'scam', note: `${n} says so` }); }
    const s = JSON.stringify([await view(t, tim, L.id), await J(await get(t, tim, '/market/mine'))]);
    expect(s).toContain('A few members reported it');
    for (const m of who) for (const x of [m.name + ' says', m.handle, m.id]) expect(s).not.toContain(x);
  });
  it('signed out: every route is a 401 and says nothing about a listing', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    for (const p of ['/market/listings', `/market/listings/${L.id}`, '/market/mine', '/market/me', '/market/meta', `/market/cards?ids=${L.id}`]) expect(await J(await get(t, null, p)), p).toMatchObject({ http: 401 });
    for (const p of ['/market/listings', `/market/listings/${L.id}`, `/market/listings/${L.id}/delete`, '/market/terms', '/market/blocks']) expect((await post(t, null, p)).status, p).toBe(401);
    expect(rows(t)).toBe(1);
  });
});

describe('spam and abuse limits', () => {
  it('15 new listings a day, however they are spread out; deleting gives nothing back', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MAX_ACTIVE: '50' });
    const tim = await member(t, 'Tim');
    let ok = 0;
    for (let i = 0; i < 20; i++) {
      const r = await create(t, tim, { price: i + 1 });
      if (r.http === 200) { ok++; await act(t, tim, r.listing.id, 'delete'); } else expect(r).toMatchObject({ http: 429, error: 'rate_limited' });
      t.advance(13 * 60e3); // under 5 an hour
    }
    expect(ok).toBe(15);
  });
  it('limits are per member, and the wait is honest', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    for (let i = 0; i < 5; i++) await create(t, tim, { price: i });
    const r = await create(t, tim, { price: 99 });
    expect(r).toMatchObject({ http: 429, error: 'rate_limited' });
    expect((await create(t, ann)).http).toBe(200);
    t.advance((r.retry_after - 1) * 1000);
    expect((await create(t, tim, { price: 99 })).http).toBe(429);
    t.advance(2000);
    expect((await create(t, tim, { price: 99 })).http).toBe(200);
  });
  it('30 edits an hour', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    const codes = [];
    for (let i = 0; i < 32; i++) codes.push((await edit(t, tim, L.id, { price: i + 1 })).http);
    expect(codes.filter((c) => c === 200)).toHaveLength(30);
    expect(codes.slice(-2)).toEqual([429, 429]);
  });
  it('20 reports a day; one member can report a listing once and can\'t push it into review alone', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MAX_ACTIVE: '50' });
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim);
    const ids = new Set();
    for (let i = 0; i < 5; i++) ids.add((await act(t, ann, L.id, 'report', { reason: 'scam' })).report_id);
    expect(ids.size).toBe(1);
    expect((await view(t, ann, L.id)).listing.status).toBe('active');
    for (let i = 0; i < 19; i++) t.db.raw.prepare("INSERT INTO market_rl (account_id, kind, at) VALUES (?, 'report', ?)").run(ann.id, t.now);
    const other = (await create(t, tim, { price: 7 })).listing.id;
    expect((await act(t, ann, other, 'report', { reason: 'scam' })).http).toBe(429);
  });
  it('a seller can\'t report or block themselves, and nobody can report what they can\'t see', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim);
    expect((await act(t, tim, L.id, 'report', { reason: 'other' })).http).toBe(404);
    expect((await post(t, tim, '/market/blocks', { listing_id: L.id })).status).toBe(404);
    const held = (await create(t, tim, { description: 'Venmo only' })).listing.id;
    expect((await act(t, ann, held, 'report', { reason: 'other' })).http).toBe(404);
    expect((await act(t, ann, L.id, 'report', { reason: 'because' })).error).toBe('bad_reason');
  });
  it('a moderator clearing a listing is not undone by the same three reporters', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    const three = [await member(t, 'Ann'), await member(t, 'Bob'), await member(t, 'Cat')];
    for (const m of three) await act(t, m, L.id, 'report', { reason: 'scam' });
    expect(row(t, L.id).status).toBe('pending');
    await admin(t, 'restore', { listing_id: L.id });
    for (const m of three) await act(t, m, L.id, 'report', { reason: 'scam' });
    expect(row(t, L.id).status).toBe('active');
  });
});

describe('browse', () => {
  it('"7\'2" finds a 7\'2" rod, not everything; injection-shaped searches are just words', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const rod = (await create(t, tim, { title: `St. Croix 7'2" MH rod`, description: '' })).listing.id;
    await create(t, tim, { title: 'Reel 72 size', description: '' });
    expect((await browse(t, ann, `?q=${encodeURIComponent(`7'2"`)}`)).map((l) => l.id)).toEqual([rod]);
    for (const s of ["' OR 1=1 --", "x'; DROP TABLE market_listings;--", '%_\\']) expect((await get(t, ann, '/market/listings?q=' + encodeURIComponent(s))).status, s).toBe(200);
    expect(rows(t)).toBe(2);
  });
  it('a page of "My listings" or cards takes a fixed, small number of database queries', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MAX_ACTIVE: '50' });
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const ids = [];
    const queries = async (f) => { let n = 0; const p = t.db.prepare.bind(t.db); t.db.prepare = (s) => { n++; return p(s); }; try { await f(); } finally { t.db.prepare = p; } return n; };
    const one = async () => [await queries(() => get(t, tim, '/market/mine')), await queries(() => get(t, ann, '/market/cards?ids=' + ids.join(',')))];
    ids.push((await create(t, tim)).listing.id);
    const few = await one();
    for (let i = 0; i < 25; i++) { ids.push((await create(t, tim, { price: i })).listing.id); t.advance(1800e3 * 4); }
    const real = ids.length;
    expect((await J(await get(t, tim, '/market/mine'))).listings).toHaveLength(real);
    expect((await J(await get(t, ann, '/market/cards?ids=' + ids.join(',')))).listings).toHaveLength(real);
    expect(await one()).toEqual(few);
  });
  it('cards hide blocked and banned sellers, held and removed listings, in one go', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim'), bob = await member(t, 'Bob'), cat = await member(t, 'Cat'), ann = await member(t, 'Ann');
    const a = (await create(t, tim)).listing.id, b = (await create(t, bob)).listing.id, c = (await create(t, cat)).listing.id;
    const held = (await create(t, tim, { description: 'Venmo only' })).listing.id, gone = (await create(t, tim, { price: 1 })).listing.id, sold = (await create(t, tim, { price: 2 })).listing.id;
    await act(t, tim, gone, 'remove'); await act(t, tim, sold, 'sold');
    await post(t, ann, '/market/blocks', { listing_id: b });
    t.db.raw.prepare('INSERT INTO chat_bans (account_id, until, created_at) VALUES (?, NULL, ?)').run(cat.id, t.now);
    const cards = async (m) => (await J(await get(t, m, '/market/cards?ids=' + [a, b, c, held, gone, sold, 'ml_nosuchlisting'].join(',')))).listings.map((l) => l.id).sort();
    expect(await cards(ann)).toEqual([a, sold].sort());
    expect(await cards(tim)).toEqual([a, b, held, gone, sold].sort());
  });
});
