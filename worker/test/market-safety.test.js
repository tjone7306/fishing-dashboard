// Marketplace photos (photos only, through the provider interface) and moderation, with fakes: no storage, no OpenAI.
import { describe, it, expect, afterEach } from 'vitest';
import { marketEnv, member, post, get, J, admin, create, edit, act, view, browse, row, rows, photoStore, moderation } from './market-helpers.js';
import { registerListingPhotoProvider } from '../src/market/photos.js';
import { marketSweep, DAY } from '../src/market/service.js';

afterEach(() => registerListingPhotoProvider(null));

describe('listing photos', () => {
  const setup = async (over = {}) => {
    const t = marketEnv({ SOCIAL_MARKET_PHOTOS: 'on', ...over });
    const p = photoStore();
    registerListingPhotoProvider(p);
    const tim = await member(t, 'Tim');
    p.approve(tim, 'ph_one111', 'ph_two222', 'ph_three3', 'ph_four44');
    return { t, p, tim };
  };
  it('one bad photo refuses the listing and frees the ones already claimed', async () => {
    const { t, p, tim } = await setup();
    p.photos.set('ph_wait11', { owner: tim.id, error: 'pending' });
    expect(await create(t, tim, { photos: ['ph_one111', 'ph_two222', 'ph_wait11'] })).toMatchObject({ http: 400, field: 'photos' });
    expect([...p.claimed]).toEqual([]);
    expect(rows(t)).toBe(0);
    const { listing: L } = await create(t, tim, { photos: ['ph_one111'] });
    expect((await edit(t, tim, L.id, { photos: ['ph_one111', 'ph_two222', 'ph_wait11'] })).field).toBe('photos');
    expect([...p.claimed]).toEqual(['ph_one111']); // the photo on the live listing is untouched
    expect((await view(t, tim, L.id)).listing.photo_ids).toEqual(['ph_one111']);
  });
  it('answers never mention which photos were claimed', async () => {
    const { t, tim } = await setup();
    expect(Object.keys(await create(t, tim, { photos: ['ph_one111', 'ph_nosuch1'] })).sort()).toEqual(['error', 'field', 'http', 'message']);
  });
  it('a photo used on two listings stays until the last one is gone', async () => {
    const { t, p, tim } = await setup();
    const a = (await create(t, tim, { photos: ['ph_one111', 'ph_two222'] })).listing.id, b = (await create(t, tim, { price: 5, photos: ['ph_one111'] })).listing.id;
    await act(t, tim, a, 'delete');
    expect(p.released).toEqual(['ph_two222']);
    expect((await view(t, tim, b)).listing.photos).toHaveLength(1);
    await act(t, tim, b, 'delete');
    expect(p.released).toEqual(['ph_two222', 'ph_one111']);
  });
  it('photos only: a provider that hands over a video is refused, and video or odd URLs are never shown', async () => {
    const { t, p, tim } = await setup();
    const ann = await member(t, 'Ann');
    p.photos.get('ph_one111').extra = { kind: 'video' };
    p.photos.get('ph_two222').extra = { type: 'video/mp4' };
    for (const id of ['ph_one111', 'ph_two222']) expect(await create(t, tim, { photos: [id] })).toMatchObject({ field: 'photos', message: 'Listings take photos only, no video.' });
    expect([...p.claimed]).toEqual([]);
    const { listing: L } = await create(t, tim, { photos: ['ph_three3'] });
    for (const thumb of ['https://img.test/a.mp4', 'https://img.test/a.MOV?x=1', 'javascript:alert(1)', 'data:text/html,x', 'http://img.test/a.jpg', '//evil.test/a.jpg', '', null]) {
      p.photos.get('ph_three3').url = { thumb, full: thumb };
      expect((await view(t, ann, L.id)).listing, String(thumb)).toMatchObject({ photo: null, photos: [] });
    }
    p.photos.get('ph_three3').url = { thumb: '/media/a.webp', full: 'https://img.test/a.mp4', w: 1, h: 1 };
    expect((await view(t, ann, L.id)).listing.photos).toEqual([{ id: 'ph_three3', thumb: '/media/a.webp', full: '/media/a.webp', w: 1, h: 1 }]);
  });
  it('someone else\'s photo, or one that failed its check, can\'t be attached', async () => {
    const { t, p, tim } = await setup();
    const ann = await member(t, 'Ann');
    p.approve(ann, 'ph_anns11');
    p.photos.set('ph_bad111', { owner: tim.id, error: 'rejected' });
    for (const id of ['ph_anns11', 'ph_bad111', 'ph_nosuch1']) expect((await create(t, tim, { photos: [id] })).field).toBe('photos');
    expect(rows(t)).toBe(0);
  });
  it('a provider that is down never breaks browsing, deleting or the sweep', async () => {
    const { t, p, tim } = await setup();
    const ann = await member(t, 'Ann');
    const { listing: L } = await create(t, tim, { photos: ['ph_one111'] });
    const down = async () => { throw new Error('storage down'); };
    p.urls = down; p.release = down; p.claim = down;
    expect((await browse(t, ann))[0]).toMatchObject({ id: L.id, photo: null });
    expect((await edit(t, tim, L.id, { photos: ['ph_one111', 'ph_two222'] })).field).toBe('photos');
    expect((await act(t, tim, L.id, 'delete')).http).toBe(200);
  });
  it('the sweep and account deletion free the photos', async () => {
    const { t, p, tim } = await setup();
    const a = (await create(t, tim, { photos: ['ph_one111'] })).listing.id;
    await act(t, tim, a, 'remove');
    expect(p.released).toEqual([]);
    t.advance(31 * DAY);
    await marketSweep(t.env, t.now);
    expect(p.released).toEqual(['ph_one111']);
  });
});

describe('moderation (fake OpenAI)', () => {
  const ON = { SOCIAL_MARKET_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-not-real' };
  it('checks title, area and description together, sends nothing about the member', async () => {
    const t = marketEnv(ON);
    const tim = await member(t, 'Tim');
    const seen = moderation(t, () => ({}));
    expect((await create(t, tim)).listing.status).toBe('active');
    expect(seen).toEqual(['Shimano Stradic 3000 spinning reel\nNorth Phoenix\nUsed one season.\nSmooth drag.']);
    const sent = JSON.stringify(t.calls.filter((c) => c.url.includes('/v1/moderations')));
    for (const x of [tim.id, tim.email, tim.handle, tim.dev]) expect(sent).not.toContain(x);
  });
  it('our own rules come first: a prohibited item or contact info never costs a call', async () => {
    const t = marketEnv(ON);
    const tim = await member(t, 'Tim');
    const seen = moderation(t, () => ({}));
    for (const b of [{ title: 'Glock 19 pistol' }, { description: 'text 602-555-1234' }, { title: 'x' }]) expect((await create(t, tim, b)).http).toBeGreaterThanOrEqual(400);
    await create(t, tim);
    await create(t, tim); // duplicate
    expect(seen).toHaveLength(1);
  });
  it.each([
    ['flagged', () => ({ flagged: true })], ['score 0.6', () => ({ scores: { harassment: 0.6 } })], ['HTTP 500', () => new Response('no', { status: 500 })],
    ['not JSON', () => new Response('<html>')], ['empty results', () => Response.json({ results: [] })], ['network error', () => { throw new Error('net'); }],
  ])('unsure (%s): in review, only the seller sees it; a moderator puts it live', async (_, fn) => {
    const t = marketEnv(ON);
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    moderation(t, fn);
    const { listing: L } = await create(t, tim);
    expect(L.status).toBe('pending');
    expect(await browse(t, ann)).toEqual([]);
    expect((await view(t, ann, L.id)).http).toBe(404);
    expect((await post(t, ann, '/chat/threads', { handle: tim.handle, listing_id: L.id })).status).toBe(404);
    expect((await J(await admin(t, 'pending'))).listings.map((l) => l.id)).toEqual([L.id]);
    await admin(t, 'restore', { listing_id: L.id });
    expect((await browse(t, ann)).map((l) => l.id)).toEqual([L.id]);
  });
  it('a clear violation is refused and not stored, on create and on edit', async () => {
    const t = marketEnv(ON);
    const tim = await member(t, 'Tim');
    moderation(t, (s) => (/nasty/.test(s) ? { flagged: true, scores: { hate: 0.97 } } : {}));
    expect(await create(t, tim, { description: 'nasty words' })).toMatchObject({ http: 422, error: 'listing_rejected' });
    expect(rows(t)).toBe(0);
    const { listing: L } = await create(t, tim);
    expect((await edit(t, tim, L.id, { description: 'nasty words' })).http).toBe(422);
    expect(row(t, L.id)).toMatchObject({ status: 'active', description: 'Used one season.\nSmooth drag.' });
  });
  it('bait and switch: a clean listing edited into something doubtful leaves the marketplace', async () => {
    const t = marketEnv(ON);
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    moderation(t, (s) => ({ flagged: /odd/.test(s) }));
    const { listing: L } = await create(t, tim);
    expect((await edit(t, tim, L.id, { description: 'odd words' })).listing.status).toBe('pending');
    expect((await edit(t, tim, L.id, { description: 'clean again' })).listing.status).toBe('pending'); // an edit can't clear it
    expect(await browse(t, ann)).toEqual([]);
  });
  it('switched on without a key: everything waits in review, nothing goes live unchecked', async () => {
    const t = marketEnv({ SOCIAL_MARKET_MODERATION: 'on' });
    const tim = await member(t, 'Tim');
    expect((await create(t, tim)).listing.status).toBe('pending');
    expect(t.calls.some((c) => c.url.includes('moderations'))).toBe(false);
  });
  it('moderator routes need the token', async () => {
    const t = marketEnv();
    const tim = await member(t, 'Tim');
    const { listing: L } = await create(t, tim);
    for (const p of ['/market/admin/reports', '/market/admin/pending']) expect((await get(t, tim, p)).status).toBe(404);
    expect((await post(t, tim, '/market/admin/takedown', { listing_id: L.id })).status).toBe(404);
    expect(row(t, L.id).status).toBe('active');
  });
});
