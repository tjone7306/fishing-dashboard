// Catch photos: what is shown to whom, and deletion (docs/SOCIAL-MEDIA.md sections 5 and 6). Fakes only.
import { describe, it, expect } from 'vitest';
import { statusText } from '../src/media/service.js';
import { mediaEnv, member, create, addPhoto, gallery, realFile, row, admin, post, get, call, J } from './media-harness.js';

const FLAGGED = { flagged: true, scores: { violence: 0.7 } };
const image = (t, m, id) => get(t, m, `/media/photos/${id}/image`);

describe('display', () => {
  it('the gallery gives exactly the public fields, and the image is the stored file', async () => {
    const t = mediaEnv();
    const m = await member(t, 'Tim');
    const p = await addPhoto(t, m, { visibility: 'public', species: 'Largemouth bass', length_in: 18.4, caught_on: '2026-12-12', keep_location: true });
    const [g] = await gallery(t);
    expect(g).toEqual({ id: p.id, lake: 'saguaro', species: 'Largemouth bass', length_in: 18.5, caught_on: '2026-12-12', by: m.handle, shared_at: t.now, image_url: `/media/photos/${p.id}/image` });
    const r = await call(t, 'GET', g.image_url);
    expect(r.headers.get('Content-Type')).toBe('image/jpeg');
    expect(r.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(t.r2.bytes('p/' + p.id));
  });
  it('going private takes it out of the gallery and closes the image at once', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const p = await addPhoto(t, m, { visibility: 'public' });
    const other = await member(t, 'Other');
    expect((await image(t, other, p.id)).status).toBe(200);
    await post(t, m, `/media/photos/${p.id}`, { visibility: 'private' });
    expect([(await gallery(t)).length, (await image(t, other, p.id)).status, (await image(t, m, p.id)).status]).toEqual([0, 404, 200]);
    expect((await image(t, m, p.id)).headers.get('Cache-Control')).toBe('private, no-store');
  });
  it('a held photo stays hidden even when its owner makes it public; editing never approves it', async () => {
    const t = mediaEnv({}, { openai: () => FLAGGED, grok: () => 'ok' });
    const m = await member(t);
    const p = await addPhoto(t, m);
    const u = await J(await post(t, m, `/media/photos/${p.id}`, { visibility: 'public', state: 'approved', r2_key: 'p/x', owner_id: 'y', urgent: 0 }));
    expect(u.photo).toMatchObject({ state: 'held', visibility: 'public' });
    expect(row(t, p.id)).toMatchObject({ state: 'held', r2_key: 'p/' + p.id, owner_id: m.id });
    expect([(await gallery(t)).length, (await call(t, 'GET', `/media/photos/${p.id}/image`)).status]).toEqual([0, 404]);
  });
  it('every state has a plain status line for the owner', () => {
    for (const state of ['awaiting_upload', 'pending', 'approved', 'held', 'rejected']) expect(statusText({ state, visibility: 'public' }).length, state).toBeGreaterThan(5);
    expect(statusText({ state: 'approved', visibility: 'private' })).toBe('Only you can see this');
  });
  it('the file is gone from R2 but the record is not: a 404, not a crash', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const p = await addPhoto(t, m, { visibility: 'public' });
    t.r2.objects.clear();
    expect((await image(t, null, p.id)).status).toBe(404);
  });
});

describe('deletion', () => {
  it('delete removes the photo everywhere: record, file, gallery, owner list, image, admin', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const p = await addPhoto(t, m, { visibility: 'public' });
    const keep = await addPhoto(t, m, { visibility: 'public' }, realFile('real.png'));
    expect(await J(await post(t, m, `/media/photos/${p.id}/delete`))).toEqual({ status: 200, ok: true });
    expect(row(t, p.id)).toBeUndefined();
    expect([...t.r2.objects.keys()]).toEqual(['p/' + keep.id]);
    expect((await gallery(t)).map((x) => x.id)).toEqual([keep.id]);
    expect((await J(await get(t, m, '/media/photos'))).photos.map((x) => x.id)).toEqual([keep.id]);
    expect((await image(t, m, p.id)).status).toBe(404);
    expect((await admin(t, `/media/admin/photos/${p.id}/image`)).status).toBe(404);
    expect((await post(t, m, `/media/photos/${p.id}/delete`)).status).toBe(404);
  });
  it('works from every state, while photos are paused, while banned, and after the pass ended', async () => {
    const t = mediaEnv({}, { openai: () => FLAGGED, grok: () => 'ok' });
    const m = await member(t);
    const held = await addPhoto(t, m), later = await addPhoto(t, m), last = await addPhoto(t, m);
    const waiting = await create(t, m);
    const del = async (id) => (await post(t, m, `/media/photos/${id}/delete`)).status;
    t.env.SOCIAL_MEDIA_PAUSED = 'true';
    expect([await del(held.id), await del(waiting.photo.id)]).toEqual([200, 200]);
    await admin(t, '/media/admin/ban', { account_id: m.id });
    expect(await del(later.id)).toBe(200);
    const { getAccount, putAccount } = await import('../src/store.js');
    const a = await getAccount(t.env, m.id);
    await putAccount(t.env, Object.assign(a, { paid_until: t.now - 1, trial_until: t.now - 1 }), t.now);
    expect(await del(last.id)).toBe(200);
    expect(t.r2.objects.size).toBe(0);
  });
  it('R2 down: the delete fails openly and the photo stays listed, so it can be tried again', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const p = await addPhoto(t, m);
    t.r2.failDelete = true;
    expect((await post(t, m, `/media/photos/${p.id}/delete`)).status).toBeGreaterThanOrEqual(500);
    expect((await J(await get(t, m, '/media/photos'))).photos.length).toBe(1);
    t.r2.failDelete = false;
    expect((await post(t, m, `/media/photos/${p.id}/delete`)).status).toBe(200);
    expect([t.r2.objects.size, row(t, p.id)]).toEqual([0, undefined]);
  });
  it('a reported photo can be deleted; the report stays for Tim without the picture', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const p = await addPhoto(t, m, { visibility: 'public' });
    await post(t, await member(t, 'Other'), `/media/photos/${p.id}/report`, { reason: 'spam' });
    await post(t, m, `/media/photos/${p.id}/delete`);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_reports WHERE thread_id = ?').get(p.id).n).toBe(1);
    expect(t.r2.objects.size).toBe(0);
  });
  it('deleting the account also takes a rejected file R2 would not delete earlier', async () => {
    const t = mediaEnv({}, { openai: () => FLAGGED, grok: () => 'violation' });
    const m = await member(t);
    t.r2.failDelete = true;
    await addPhoto(t, m);
    t.r2.failDelete = false;
    expect(t.r2.objects.size).toBe(1);
    expect((await post(t, m, '/account/delete')).status).toBe(200);
    expect(t.r2.objects.size).toBe(0);
  });
});
