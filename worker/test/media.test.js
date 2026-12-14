// Catch photos (worker/src/media/*, docs/SOCIAL-MEDIA.md): routes, upload path, visibility matrix,
// moderation state machine with fake OpenAI / xAI, quotas, reports, appeals, admin, deletion, flag off.
// D1 runs on node:sqlite with the real migrations; R2 is in memory. No real API call anywhere.
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { FakeD1 } from './chat-fakes.js';
import { FakeMediaD1, FakeMediaR2, fakeModerationApis } from './media-fakes.js';
import { jpegWithMetadata, plainJpeg, pngWithMetadata, webpWithMetadata, heicWithMetadata, VIDEOS, OTHERS, has, bytes, pngChunk } from './media-fixtures.js';
import { decide, classifyOpenAI, parseGrok, moderatePhoto } from '../src/media/moderation.js';
import { housekeeping, isFriend } from '../src/media/service.js';
import { MAX_BYTES } from '../src/media/limits.js';
import { stripMetadata } from '../src/media/strip.js';

const call = (env, r) => worker.fetch(r, env);
const ADMIN = 'admin-token-for-tests-only-0123456789';
let devN = 0;

async function member(t, email, { paid = true, name = 'Angler', ready = true } = {}) {
  const dev = 'devMEDIA' + String(++devN).padStart(16, 'A');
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
  if (ready && t.env.SOCIAL_MEDIA === 'on') {
    const s = await J(await post(t, m, '/media/setup', { age_confirmed: true }));
    m.handle = s.handle;
  }
  return m;
}
const hdr = (m) => (m ? { token: m.token, headers: { [DEVICE_HEADER]: m.dev } } : {});
const post = (t, m, path, b) => call(t.env, req('POST', path, { body: b === undefined ? {} : b, ...hdr(m) }));
const get = (t, m, path) => call(t.env, req('GET', path, hdr(m)));
const J = async (r) => ({ status: r.status, ...(await r.json()) });
function upload(t, m, id, data, extra = {}) {
  const h = { Origin: 'https://b4u.fish', 'Content-Type': 'application/octet-stream', ...extra };
  if (m) { h.Authorization = 'Bearer ' + m.token; h[DEVICE_HEADER] = m.dev; }
  return call(t.env, new Request(`https://b4ufish-pass.test-acct.workers.dev/media/photos/${id}/upload`, { method: 'POST', headers: h, body: data }));
}

function mediaEnv(over = {}, apis = {}) {
  const t = makeEnv();
  const db = new FakeMediaD1();
  const r2 = new FakeMediaR2();
  Object.assign(t.env, {
    SOCIAL_MEDIA: 'on', CHAT_DB: db, MEDIA: r2,
    OPENAI_API_KEY: 'sk-test-fake-not-real', XAI_API_KEY: 'xai-test-fake-not-real',
    CHAT_ADMIN_TOKEN: ADMIN, __rand: () => 0.99, ...over,
  });
  const api = fakeModerationApis(t, apis);
  return Object.assign(t, { db, r2, api });
}
async function newPhoto(t, m, b = {}) {
  return J(await post(t, m, '/media/photos', { lake: 'saguaro', ...b }));
}
async function addPhoto(t, m, b = {}, data = jpegWithMetadata()) {
  const c = await newPhoto(t, m, b);
  expect(c.status, JSON.stringify(c)).toBe(200);
  const u = await J(await upload(t, m, c.photo.id, data));
  return { id: c.photo.id, ...u };
}
const row = (t, id) => t.db.raw.prepare('SELECT * FROM media_photos WHERE id = ?').get(id);
function makeFriends(t, x, y, { both = true } = {}) {
  const [a, b] = x.id < y.id ? [x.id, y.id] : [y.id, x.id];
  const tid = 'th_' + Math.random().toString(36).slice(2).padEnd(20, 'x');
  t.db.raw.prepare("INSERT INTO chat_threads (id, a_id, b_id, listing_key, created_by, created_at) VALUES (?, ?, ?, '', ?, ?)").run(tid, a, b, x.id, t.now);
  t.db.raw.prepare("INSERT INTO chat_messages (thread_id, sender_id, body, state, created_at) VALUES (?, ?, 'hi', 'sent', ?)").run(tid, x.id, t.now);
  if (both) t.db.raw.prepare("INSERT INTO chat_messages (thread_id, sender_id, body, state, created_at) VALUES (?, ?, 'hey', 'sent', ?)").run(tid, y.id, t.now);
  return tid;
}
const b64decode = (dataUrl) => new Uint8Array(Buffer.from(dataUrl.split(',')[1], 'base64'));

// ------------------------------------------------------------------------------------------------
describe('photos flag off (default)', () => {
  it('every /media/* route is a plain 404 and nothing is touched', async () => {
    const t = makeEnv();
    const touched = [];
    const trap = new Proxy({}, { get(_, k) { touched.push(k); return () => { throw new Error('touched'); }; } });
    t.env.CHAT_DB = trap; t.env.MEDIA = trap;
    const m = await member(t, 'off@example.com', { ready: false });
    for (const [meth, path] of [['GET', '/media/me'], ['POST', '/media/setup'], ['POST', '/media/photos'], ['GET', '/media/photos'],
      ['GET', '/media/photos/ph_aaaaaaaaaaaaaaaaaaaa'], ['GET', '/media/photos/ph_aaaaaaaaaaaaaaaaaaaa/image'],
      ['POST', '/media/photos/ph_aaaaaaaaaaaaaaaaaaaa/upload'], ['POST', '/media/photos/ph_aaaaaaaaaaaaaaaaaaaa/delete'],
      ['POST', '/media/photos/ph_aaaaaaaaaaaaaaaaaaaa/report'], ['GET', '/media/lakes/saguaro/photos'], ['GET', '/media/admin/queue']]) {
      const r = await call(t.env, req(meth, path, { ...hdr(m), body: meth === 'POST' ? {} : undefined }));
      expect(r.status, path).toBe(404);
      expect(await r.json()).toEqual({ error: 'not_found' });
    }
    expect(touched).toEqual([]);
    expect(t.calls.some((c) => /openai|x\.ai/.test(c.url))).toBe(false);
  });
  it('the shipped wrangler.toml and paid-config keep it off', async () => {
    const { readFileSync } = await import('node:fs');
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_MEDIA = "off"/m);
    expect(toml).toMatch(/^SOCIAL_MEDIA_TRIAL = "false"/m);
    expect(toml).toMatch(/binding = "MEDIA"\s*\nbucket_name = "b4ufish-media"\s*# PLACEHOLDER: create before enabling/);
    const cfg = readFileSync(new URL('../../paid/js/paid-config.js', import.meta.url), 'utf8');
    expect(cfg).toMatch(/SOCIAL_MEDIA: false,/);
  });
  it('/account/delete still works with photos off: no bindings, chat DB without the photo tables', async () => {
    const t1 = makeEnv();
    const a = await member(t1, 'a@example.com', { ready: false });
    expect((await post(t1, a, '/account/delete')).status).toBe(200);
    const t2 = makeEnv({ CHAT_DB: new FakeD1() });
    const b = await member(t2, 'b@example.com', { ready: false });
    expect((await post(t2, b, '/account/delete')).status).toBe(200);
  });
  it('/account/delete purges photos even while SOCIAL_MEDIA is switched off', async () => {
    const t = mediaEnv();
    const m = await member(t, 'p@example.com');
    const p = await addPhoto(t, m);
    expect(t.r2.objects.size).toBe(1);
    t.env.SOCIAL_MEDIA = 'off';
    expect((await post(t, m, '/account/delete')).status).toBe(200);
    expect(t.r2.objects.size).toBe(0);
    expect(row(t, p.id)).toBeUndefined();
  });
  it('the cron does nothing with the flag off', async () => {
    const t = makeEnv();
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    const t2 = mediaEnv();
    const waits2 = [];
    await worker.scheduled({}, t2.env, { waitUntil: (p) => waits2.push(p) });
    await Promise.all(waits2);
    expect(waits2.length).toBe(waits.length + 1);
  });
  it('flag on but bindings missing: 503 media_unavailable', async () => {
    const t = makeEnv({ SOCIAL_MEDIA: 'on' });
    const r = await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')));
    expect(r.status).toBe(503);
    expect(r.error).toBe('media_unavailable');
  });
});

// ------------------------------------------------------------------------------------------------
describe('who can post', () => {
  it('needs a signed-in member: signed out 401, free 402, trial 403 unless SOCIAL_MEDIA_TRIAL', async () => {
    const t = mediaEnv();
    expect((await J(await call(t.env, req('POST', '/media/photos', { body: { lake: 'saguaro' } })))).status).toBe(401);
    const trial = await member(t, 'trial@example.com', { paid: false, ready: false });
    expect((await J(await post(t, trial, '/media/setup', { age_confirmed: true }))).error).toBe('paid_only');
    t.env.SOCIAL_MEDIA_TRIAL = 'true';
    expect((await J(await post(t, trial, '/media/setup', { age_confirmed: true }))).status).toBe(200);
    const free = await member(t, 'free@example.com', { paid: false, ready: false });
    const a = await getAccount(t.env, free.id); a.trial_end = t.now - 1; await putAccount(t.env, a, t.now);
    expect((await J(await get(t, free, '/media/me'))).blocked_reason).toBe('pass_required');
    expect((await newPhoto(t, free)).status).toBe(402);
  });
  it('App Store subscribers (app_paid_until) can post', async () => {
    const t = mediaEnv();
    const m = await member(t, 'app@example.com', { paid: false, ready: false });
    const a = await getAccount(t.env, m.id); a.app_paid_until = t.now + 864e5; a.trial_end = t.now - 1; await putAccount(t.env, a, t.now);
    expect((await J(await post(t, m, '/media/setup', { age_confirmed: true }))).status).toBe(200);
  });
  it('setup: 13+ and a screen name, then the shared chat handle', async () => {
    const t = mediaEnv();
    const m = await member(t, 'setup@example.com', { name: null, ready: false });
    let me = await J(await get(t, m, '/media/me'));
    expect(me).toMatchObject({ status: 200, can_post: false, blocked_reason: 'age_required', handle: null });
    expect((await J(await post(t, m, '/media/photos', { lake: 'saguaro' }))).error).toBe('age_required');
    expect((await J(await post(t, m, '/media/setup', {}))).status).toBe(400);
    expect((await J(await post(t, m, '/media/setup', { age_confirmed: true }))).error).toBe('screen_name_required');
    const a = await getAccount(t.env, m.id); a.screen_name = 'Walleye Wanda'; await putAccount(t.env, a, t.now);
    const s = await J(await post(t, m, '/media/setup', { age_confirmed: true }));
    expect(s.handle).toMatch(/^Walleye Wanda#\d{4}$/);
    me = await J(await get(t, m, '/media/me'));
    expect(me).toMatchObject({ can_post: true, blocked_reason: null, handle: s.handle, uploads_left_today: 10, strikes: 0 });
    expect(me.limits.types).toEqual(['image/jpeg', 'image/png', 'image/webp', 'image/heic']);
  });
});

// ------------------------------------------------------------------------------------------------
describe('create + upload', () => {
  it('creates a private record by default and returns a size-limited upload URL', async () => {
    const t = mediaEnv();
    const m = await member(t, 'c@example.com');
    const c = await newPhoto(t, m, { species: 'Largemouth bass', length_in: 18.3, caught_on: '2026-12-12' });
    expect(c.status).toBe(200);
    expect(c.photo).toMatchObject({ lake: 'saguaro', species: 'Largemouth bass', length_in: 18.25, caught_on: '2026-12-12', visibility: 'private', keep_location: false, state: 'awaiting_upload' });
    expect(c.upload).toEqual({ url: `/media/photos/${c.photo.id}/upload`, method: 'POST', max_bytes: MAX_BYTES });
    expect(c.photo.id).toMatch(/^ph_[A-Za-z0-9_-]{20}$/);
    expect(JSON.stringify(c)).not.toContain(m.id);
  });
  it('validates the fields', async () => {
    const t = mediaEnv();
    const m = await member(t, 'v@example.com');
    const cases = [
      [{ lake: 'atlantis' }, 'bad_lake'], [{ lake: 'saguaro', visibility: 'everyone' }, 'bad_visibility'],
      [{ lake: 'saguaro', species: 'call me at www.spam.com' }, 'bad_species'], [{ lake: 'saguaro', species: 42 }, 'bad_species'],
      [{ lake: 'saguaro', length_in: 0 }, 'bad_length'], [{ lake: 'saguaro', length_in: 500 }, 'bad_length'],
      [{ lake: 'saguaro', caught_on: '2026-12-25' }, 'bad_date'], [{ lake: 'saguaro', caught_on: '2020-01-01' }, 'bad_date'],
      [{ lake: 'saguaro', caught_on: '2026-02-30' }, 'bad_date'], [{ lake: 'saguaro', keep_location: 'yes' }, 'bad_request'],
    ];
    for (const [b, e] of cases) expect((await newPhoto(t, m, b)).error, JSON.stringify(b)).toBe(e);
  });
  it('JPEG upload: metadata stripped before storage, approved by a clean first pass, no second pass', async () => {
    const t = mediaEnv();
    const m = await member(t, 'u@example.com');
    const p = await addPhoto(t, m, { visibility: 'public' });
    expect(p.status).toBe(200);
    expect(p.photo).toMatchObject({ state: 'approved', status_text: 'Shared', image_url: `/media/photos/${p.id}/image` });
    const stored = t.r2.bytes('p/' + p.id);
    expect(has(stored, 'GPS')).toBe(false);
    expect(has(stored, 'SECRET')).toBe(false);
    expect(has(stored, 'xmpmeta')).toBe(false);
    expect(t.r2.objects.get('p/' + p.id).contentType).toBe('image/jpeg');
    expect(row(t, p.id)).toMatchObject({ mime: 'image/jpeg', bytes: stored.length, state: 'approved' });
    expect(t.api.openai.length).toBe(1);
    expect(t.api.grok.length).toBe(0);
    const sent = t.api.openai[0].body;
    expect(sent.model).toBe('omni-moderation-latest');
    expect(sent.input[0].type).toBe('image_url');
    expect(b64decode(sent.input[0].image_url.url)).toEqual(stored); // OpenAI sees the stripped bytes
    expect(t.api.openai[0].auth).toBe('Bearer sk-test-fake-not-real');
  });
  it('PNG and WebP are stripped too; HEIC Exif/XMP items are zeroed', async () => {
    const t = mediaEnv();
    const m = await member(t, 'types@example.com');
    for (const [data, mime] of [[pngWithMetadata(), 'image/png'], [webpWithMetadata(), 'image/webp'], [heicWithMetadata().file, 'image/heic']]) {
      const p = await addPhoto(t, m, {}, data);
      expect(p.status, mime).toBe(200);
      const stored = t.r2.bytes('p/' + p.id);
      expect(has(stored, 'GPS'), mime).toBe(false);
      expect(has(stored, 'SECRET'), mime).toBe(false);
      expect(row(t, p.id).mime).toBe(mime);
    }
  });
  it('keep_location opt-in stores the stripped file plus the GPS tags only; moderation sees no metadata', async () => {
    const t = mediaEnv();
    const m = await member(t, 'keep@example.com');
    const src = jpegWithMetadata();
    const p = await addPhoto(t, m, { keep_location: true }, src);
    expect(p.photo.keep_location).toBe(true);
    const stored = t.r2.bytes('p/' + p.id);
    expect(stored).toEqual(stripMetadata(src, 'image/jpeg', { keepGps: true }));
    expect(stored.length).toBeGreaterThan(stripMetadata(src, 'image/jpeg').length); // the GPS tags are in
    for (const s of ['xmpmeta', 'COMMENT', 'IPTC', 'SECRET']) expect(has(stored, s), s).toBe(false); // nothing else
    const sent = b64decode(t.api.openai[0].body.input[0].image_url.url);
    expect(sent).toEqual(stripMetadata(src, 'image/jpeg'));
  });
  it('animated PNG / WebP are refused with a plain reason and nothing is stored', async () => {
    const t = mediaEnv();
    const m = await member(t, 'anim@example.com');
    const apng = bytes(pngWithMetadata().subarray(0, 33), pngChunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]), pngWithMetadata().subarray(33));
    const c = await newPhoto(t, m);
    const u = await J(await upload(t, m, c.photo.id, apng));
    expect(u).toMatchObject({ status: 415, error: 'animated_not_supported' });
    expect(t.r2.objects.size).toBe(0);
    expect(t.api.openai.length).toBe(0);
  });
  it('refuses video: by declared type at create and by magic bytes at upload (every container)', async () => {
    const t = mediaEnv();
    const m = await member(t, 'video@example.com');
    for (const ct of ['video/mp4', 'video/quicktime', 'video/webm']) {
      const r = await newPhoto(t, m, { content_type: ct });
      expect(r.status).toBe(415);
      expect(r.error).toBe('video_not_supported');
      expect(r.message).toMatch(/Videos aren't supported/);
    }
    const c = await newPhoto(t, m);
    for (const [name, make] of Object.entries(VIDEOS)) {
      const r = await J(await upload(t, m, c.photo.id, make(), { 'Content-Type': 'image/jpeg' }));
      expect(r.status, name).toBe(415);
      expect(r.error, name).toBe('video_not_supported');
    }
    expect(t.r2.puts).toBe(0);
    expect(row(t, c.photo.id).state).toBe('awaiting_upload');
    expect(t.api.openai.length + t.api.grok.length).toBe(0);
  });
  it('refuses other types and unreadable photos without storing anything', async () => {
    const t = mediaEnv();
    const m = await member(t, 'other@example.com');
    const c = await newPhoto(t, m);
    for (const [name, make] of Object.entries(OTHERS)) {
      const r = await J(await upload(t, m, c.photo.id, make()));
      expect(r.status, name).toBe(415);
      expect(r.error).toBe('unsupported_type');
    }
    const broken = jpegWithMetadata().subarray(0, 80);
    const r = await J(await upload(t, m, c.photo.id, broken));
    expect(r).toMatchObject({ status: 422, error: 'unreadable_image' });
    expect(t.r2.puts).toBe(0);
    // still uploadable afterwards
    expect((await J(await upload(t, m, c.photo.id, plainJpeg()))).status).toBe(200);
  });
  it('size cap: a large Content-Length or a body over 10 MB is refused before storing', async () => {
    const t = mediaEnv();
    const m = await member(t, 'big@example.com');
    const c = await newPhoto(t, m);
    const r1 = await J(await upload(t, m, c.photo.id, plainJpeg(), { 'Content-Length': String(MAX_BYTES + 1) }));
    expect(r1).toMatchObject({ status: 413, error: 'too_large' });
    const big = new Uint8Array(MAX_BYTES + 10); big.set(plainJpeg());
    const stream = new ReadableStream({ start(ctl) { for (let i = 0; i < big.length; i += 1 << 20) ctl.enqueue(big.subarray(i, i + (1 << 20))); ctl.close(); } });
    const h = { Origin: 'https://b4u.fish', Authorization: 'Bearer ' + m.token, [DEVICE_HEADER]: m.dev };
    const r2 = await J(await call(t.env, new Request(`https://b4ufish-pass.test-acct.workers.dev/media/photos/${c.photo.id}/upload`, { method: 'POST', headers: h, body: stream, duplex: 'half' })));
    expect(r2).toMatchObject({ status: 413, error: 'too_large' });
    expect(t.r2.puts).toBe(0);
  });
  it('one upload per record; nobody else can upload to it', async () => {
    const t = mediaEnv();
    const m = await member(t, 'once@example.com');
    const o = await member(t, 'other1@example.com', { name: 'Other' });
    const c = await newPhoto(t, m);
    expect((await J(await upload(t, o, c.photo.id, plainJpeg()))).status).toBe(404);
    const [a, b] = await Promise.all([upload(t, m, c.photo.id, plainJpeg()), upload(t, m, c.photo.id, plainJpeg())]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(t.r2.puts).toBe(1);
  });
  it('an R2 failure puts the record back so the upload can be retried', async () => {
    const t = mediaEnv();
    const m = await member(t, 'r2down@example.com');
    const c = await newPhoto(t, m);
    t.r2.failPut = true;
    expect((await J(await upload(t, m, c.photo.id, plainJpeg()))).status).toBe(503);
    expect(row(t, c.photo.id).state).toBe('awaiting_upload');
    t.r2.failPut = false;
    expect((await J(await upload(t, m, c.photo.id, plainJpeg()))).photo.state).toBe('approved');
  });
});

// ------------------------------------------------------------------------------------------------
describe('quotas', () => {
  it('10 new photos a day, deleting does not refund, the next day works again; 40 a week', async () => {
    const t = mediaEnv();
    const m = await member(t, 'q@example.com');
    const ids = [];
    for (let i = 0; i < 10; i++) { const c = await newPhoto(t, m); expect(c.status).toBe(200); ids.push(c.photo.id); }
    const over = await J(await post(t, m, '/media/photos', { lake: 'saguaro' }));
    expect(over).toMatchObject({ status: 429, error: 'rate_limited' });
    expect(Number(over.retry_after)).toBeGreaterThan(0);
    await post(t, m, `/media/photos/${ids[0]}/delete`);
    expect((await newPhoto(t, m)).status).toBe(429);
    expect((await J(await get(t, m, '/media/me'))).uploads_left_today).toBe(0);
    for (let d = 1; d <= 3; d++) {
      t.advance(864e5 + 1000);
      for (let i = 0; i < 10; i++) expect((await newPhoto(t, m)).status, `day ${d} #${i}`).toBe(200);
    }
    t.advance(864e5 + 1000);
    expect((await newPhoto(t, m)).error).toBe('rate_limited'); // 40 in the last 7 days
  });
  it('parallel creates never pass the daily limit', async () => {
    const t = mediaEnv();
    t.db.jitter = true;
    const m = await member(t, 'par@example.com');
    const rs = await Promise.all(Array.from({ length: 25 }, () => post(t, m, '/media/photos', { lake: 'saguaro' })));
    expect(rs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(10);
  });
  it('300 stored photos per account', async () => {
    const t = mediaEnv();
    const m = await member(t, 'full@example.com');
    const ins = t.db.raw.prepare("INSERT INTO media_photos (id, owner_id, lake, state, created_at, bytes) VALUES (?, ?, 'saguaro', 'approved', ?, 1000)");
    for (let i = 0; i < 300; i++) ins.run('ph_fill' + String(i).padStart(16, '0'), m.id, t.now - 1000);
    expect((await newPhoto(t, m)).error).toBe('quota_full');
  });
});

// ------------------------------------------------------------------------------------------------
describe('visibility matrix', () => {
  async function world() {
    const t = mediaEnv();
    const owner = await member(t, 'owner@example.com', { name: 'Owner' });
    const friend = await member(t, 'friend@example.com', { name: 'Friend' });
    const stranger = await member(t, 'stranger@example.com', { name: 'Stranger' });
    t.env.SOCIAL_CHAT = 'on'; // "friends" = chat contacts, only while chat is on
    makeFriends(t, owner, friend);
    return { t, owner, friend, stranger };
  }
  it('who sees what (photo + image), for every visibility and state', async () => {
    const { t, owner, friend, stranger } = await world();
    const can = async (who, id) => (await get(t, who, `/media/photos/${id}`)).status === 200 && (await get(t, who, `/media/photos/${id}/image`)).status === 200;
    const expectations = {
      // visibility: [owner, friend, stranger, anonymous] for an approved photo
      private: [true, false, false, false],
      friends: [true, true, false, false],
      public: [true, true, true, true],
    };
    for (const [vis, exp] of Object.entries(expectations)) {
      const p = await addPhoto(t, owner, { visibility: vis });
      expect(p.photo.state).toBe('approved');
      expect([await can(owner, p.id), await can(friend, p.id), await can(stranger, p.id), await can(null, p.id)], vis).toEqual(exp);
      // held / pending: only the owner, always
      for (const st of ['held', 'pending']) {
        t.db.raw.prepare('UPDATE media_photos SET state = ? WHERE id = ?').run(st, p.id);
        expect([await can(owner, p.id), await can(friend, p.id), await can(stranger, p.id), await can(null, p.id)], `${vis} ${st}`).toEqual([true, false, false, false]);
      }
      t.db.raw.prepare("UPDATE media_photos SET state = 'approved' WHERE id = ?").run(p.id);
    }
  });
  it('others get a 404 (never 403) and never the owner id; the owner sees the moderation state', async () => {
    const { t, owner, stranger } = await world();
    const p = await addPhoto(t, owner, { visibility: 'private' });
    const r = await J(await get(t, stranger, `/media/photos/${p.id}`));
    expect(r).toEqual({ status: 404, error: 'not_found' });
    const pub = await addPhoto(t, owner, { visibility: 'public', species: 'Crappie' });
    const v = await J(await get(t, stranger, `/media/photos/${pub.id}`));
    expect(v.photo).toMatchObject({ species: 'Crappie', by: owner.handle, image_url: `/media/photos/${pub.id}/image` });
    expect(v.photo.state).toBeUndefined();
    expect(v.photo.visibility).toBeUndefined();
    expect(JSON.stringify(v)).not.toContain(owner.id);
    const o = await J(await get(t, owner, `/media/photos/${pub.id}`));
    expect(o.photo).toMatchObject({ state: 'approved', visibility: 'public', status_text: 'Shared' });
  });
  it('friends = a two-way chat thread with no block; one-sided, blocked or no thread = private', async () => {
    const t = mediaEnv();
    const a = await member(t, 'fa@example.com', { name: 'Fa' });
    const b = await member(t, 'fb@example.com', { name: 'Fb' });
    const c = await member(t, 'fc@example.com', { name: 'Fc' });
    makeFriends(t, a, b);
    expect(await isFriend(t.env, a.id, b.id)).toBe(false); // chat off: friends behaves as private
    t.env.SOCIAL_CHAT = 'on';
    t.db.raw.prepare('DELETE FROM chat_messages').run(); t.db.raw.prepare('DELETE FROM chat_threads').run();
    expect(await isFriend(t.env, a.id, b.id)).toBe(false);
    makeFriends(t, a, c, { both: false });
    expect(await isFriend(t.env, a.id, c.id)).toBe(false);
    makeFriends(t, a, b);
    expect(await isFriend(t.env, a.id, b.id)).toBe(true);
    expect(await isFriend(t.env, b.id, a.id)).toBe(true);
    t.db.raw.prepare('INSERT INTO chat_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(b.id, a.id, t.now);
    expect(await isFriend(t.env, a.id, b.id)).toBe(false);
    expect(await isFriend(t.env, null, b.id)).toBe(false);
    expect(await isFriend({ SOCIAL_CHAT: 'on', CHAT_DB: { prepare() { throw new Error('no such table: chat_threads'); } } }, a.id, b.id)).toBe(false);
  });
  it('a bad token is treated as signed out (public only)', async () => {
    const { t, owner } = await world();
    const p = await addPhoto(t, owner, { visibility: 'public' });
    const r = await call(t.env, req('GET', `/media/photos/${p.id}/image`, { token: 'v1.garbage' }));
    expect(r.status).toBe(200);
  });
  it('image headers: public cacheable, private no-store, always nosniff + sniffed type', async () => {
    const { t, owner } = await world();
    const pub = await addPhoto(t, owner, { visibility: 'public' }, pngWithMetadata());
    const r = await call(t.env, req('GET', `/media/photos/${pub.id}/image`));
    expect(r.headers.get('Content-Type')).toBe('image/png');
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const priv = await addPhoto(t, owner, { visibility: 'private' });
    const r2 = await get(t, owner, `/media/photos/${priv.id}/image`);
    expect(r2.headers.get('Cache-Control')).toBe('private, no-store');
    expect(r2.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
  });
});

// ------------------------------------------------------------------------------------------------
describe('lake gallery', () => {
  it('approved + public only, this lake only, newest first, paged, with handles and no account ids', async () => {
    const t = mediaEnv();
    const a = await member(t, 'ga@example.com', { name: 'Gina' });
    const b = await member(t, 'gb@example.com', { name: 'Hank' });
    const shown = [];
    for (let i = 0; i < 26; i++) { t.advance(3 * 3600e3); /* stays under the 10/day upload limit */ shown.push((await addPhoto(t, i % 2 ? a : b, { visibility: 'public' }, plainJpeg())).id); }
    await addPhoto(t, a, { visibility: 'private' }, plainJpeg());
    await addPhoto(t, a, { visibility: 'friends' }, plainJpeg());
    await addPhoto(t, a, { visibility: 'public', lake: 'bartlett' }, plainJpeg());
    const held = await addPhoto(t, a, { visibility: 'public' }, plainJpeg());
    t.db.raw.prepare("UPDATE media_photos SET state = 'held' WHERE id = ?").run(held.id);
    const p1 = await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')));
    expect(p1.photos.length).toBe(24);
    expect(p1.photos[0].id).toBe(shown.at(-1));
    expect(p1.next_cursor).toBeTruthy();
    const p2 = await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos?cursor=' + encodeURIComponent(p1.next_cursor))));
    expect(p2.photos.length).toBe(2);
    expect(p2.next_cursor).toBe(null);
    const all = [...p1.photos, ...p2.photos].map((x) => x.id);
    expect(new Set(all)).toEqual(new Set(shown));
    expect(p1.photos.every((x) => /^(Gina|Hank)#\d{4}$/.test(x.by))).toBe(true);
    expect(JSON.stringify(p1)).not.toContain(a.id);
    expect(JSON.stringify(p1)).not.toContain('"state"');
    expect((await J(await call(t.env, req('GET', '/media/lakes/atlantis/photos')))).status).toBe(404);
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos?cursor=x')))).status).toBe(400);
  });
  it('a banned member (photo ban or chat ban) leaves the gallery and their photos 404', async () => {
    const t = mediaEnv();
    const a = await member(t, 'ban1@example.com', { name: 'Banned' });
    const p = await addPhoto(t, a, { visibility: 'public' });
    t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, NULL, ?)').run(a.id, 'x', t.now);
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(0);
    expect((await call(t.env, req('GET', `/media/photos/${p.id}`))).status).toBe(404);
    expect((await newPhoto(t, a)).error).toBe('banned');
    // the owner can still see, delete and list their own photos
    expect((await J(await get(t, a, '/media/photos'))).photos.length).toBe(1);
    expect((await J(await post(t, a, `/media/photos/${p.id}/delete`))).ok).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------
describe('moderation state machine', () => {
  it('decide(): the full table', () => {
    const table = [
      ['clean', null, 'approved'], ['clean', 'ok', 'approved'], ['clean', 'violation', 'held'], ['clean', 'unsure', 'held'], ['clean', 'error', 'held'],
      ['flagged', 'violation', 'rejected'], ['flagged', 'ok', 'held'], ['flagged', 'unsure', 'held'], ['flagged', 'error', 'held'],
      ['severe', 'violation', 'rejected'], ['severe', 'ok', 'held'], ['severe', 'unsure', 'held'], ['severe', 'error', 'held'],
      ['error', 'ok', 'held'], ['error', 'violation', 'rejected'], ['error', 'unsure', 'held'], ['error', 'error', 'held'],
      ['minors', null, 'held'],
    ];
    for (const [p1, p2, st] of table) expect(decide(p1, p2).state, `${p1}/${p2}`).toBe(st);
    expect(decide('minors', null).urgent).toBe(true);
    expect(decide('flagged', 'ok').urgent).toBe(false);
  });
  it('classifyOpenAI and parseGrok', () => {
    expect(classifyOpenAI({ flagged: false, categories: {}, category_scores: { sexual: 0.1 } }).cls).toBe('clean');
    expect(classifyOpenAI({ flagged: true, categories: { violence: true }, category_scores: { violence: 0.4 } }).cls).toBe('flagged');
    expect(classifyOpenAI({ flagged: false, categories: {}, category_scores: { violence: 0.6 } })).toEqual({ cls: 'flagged', note: 'violence' });
    expect(classifyOpenAI({ flagged: true, categories: {}, category_scores: { 'violence/graphic': 0.9 } }).cls).toBe('severe');
    expect(classifyOpenAI({ flagged: true, categories: { 'sexual/minors': true }, category_scores: { sexual: 0.2 } }).cls).toBe('minors');
    expect(classifyOpenAI(null).cls).toBe('error');
    expect(classifyOpenAI({ flagged: false }).cls).toBe('error');
    expect(parseGrok('{"verdict":"ok","categories":[]}')).toEqual({ verdict: 'ok', note: null });
    expect(parseGrok('Sure! ```json\n{"verdict":"violation","categories":["nudity"]}\n```').verdict).toBe('violation');
    expect(parseGrok('{"verdict":"maybe"}').verdict).toBe('error');
    expect(parseGrok('no json').verdict).toBe('error');
    expect(parseGrok(null).verdict).toBe('error');
  });
  const scenarios = [
    // [name, openai, grok, rand, expected state, grok called?]
    ['clean, not sampled', { scores: { sexual: 0.01 } }, 'ok', 0.99, 'approved', false],
    ['clean, sampled, grok ok', { scores: { sexual: 0.01 } }, 'ok', 0.01, 'approved', true],
    ['clean, sampled, grok violation', { scores: { sexual: 0.01 } }, 'violation', 0.01, 'held', true],
    ['flagged, grok violation', { flagged: true, scores: { sexual: 0.7 } }, 'violation', 0.99, 'rejected', true],
    ['flagged, grok ok', { flagged: true, scores: { sexual: 0.7 } }, 'ok', 0.99, 'held', true],
    ['severe, grok unsure', { flagged: true, scores: { violence: 0.95 } }, 'unsure', 0.99, 'held', true],
    ['severe, grok garbage', { flagged: true, scores: { violence: 0.95 } }, 'garbage', 0.99, 'held', true],
    ['openai down, grok ok', 'error', 'ok', 0.99, 'held', true],
    ['openai 500, grok violation', 'http500', 'violation', 0.99, 'rejected', true],
    ['both down', 'error', 'error', 0.99, 'held', true],
  ];
  for (const [name, openai, grok, rand, want, grokCalled] of scenarios) {
    it(`pipeline: ${name} -> ${want}`, async () => {
      const t = mediaEnv({ __rand: () => rand }, { openai: () => openai, grok: () => grok });
      const m = await member(t, 'mod@example.com');
      const p = await addPhoto(t, m, { visibility: 'public' });
      expect(p.photo.state).toBe(want);
      expect(t.api.grok.length > 0).toBe(grokCalled);
      if (grokCalled) {
        expect(t.api.grok[0].auth).toBe('Bearer xai-test-fake-not-real');
        expect(t.api.grok[0].body.model).toBe('grok-2-vision-latest');
        expect(has(b64decode(t.api.grok[0].body.messages[0].content[0].image_url.url), 'GPS')).toBe(false);
      }
      const gallery = await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')));
      expect(gallery.photos.length).toBe(want === 'approved' ? 1 : 0);
      if (want === 'rejected') {
        expect(t.r2.objects.size).toBe(0);
        expect(p.photo.image_url).toBe(null);
        expect(p.photo.status_text).toBe("Removed. This photo was removed because it doesn't meet the community rules.");
        expect(JSON.stringify(p)).not.toMatch(/nudity|sexual|grok|openai/i); // generic reason only
        expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM media_strikes WHERE account_id = ?').get(m.id).n).toBe(1);
      }
      if (want === 'held') {
        expect(t.r2.objects.size).toBe(1);
        expect(p.photo.status_text).toMatch(/^Under review/);
        expect(JSON.stringify(p)).not.toMatch(/grok|openai/i);
      }
    });
  }
  it('sexual/minors: held as urgent, no second vendor, file kept for review, hidden even from the owner', async () => {
    const t = mediaEnv({}, { openai: () => ({ flagged: true, categories: { 'sexual/minors': true }, scores: { 'sexual/minors': 0.9 } }) });
    const m = await member(t, 'urgent@example.com');
    const p = await addPhoto(t, m, { visibility: 'public' });
    expect(p.photo.state).toBe('held');
    expect(p.photo.image_url).toBe(null);
    expect(t.api.grok.length).toBe(0);
    expect(row(t, p.id).urgent).toBe(1);
    expect(t.r2.objects.size).toBe(1);
    expect((await get(t, m, `/media/photos/${p.id}/image`)).status).toBe(404);
    const q = await J(await call(t.env, req('GET', '/media/admin/queue', { token: ADMIN })));
    expect(q.photos[0]).toMatchObject({ id: p.id, urgent: true });
  });
  it('no keys at all: every photo is held (never public unchecked)', async () => {
    const t = mediaEnv({ OPENAI_API_KEY: undefined, XAI_API_KEY: undefined });
    const m = await member(t, 'nokey@example.com');
    expect((await addPhoto(t, m, { visibility: 'public' })).photo.state).toBe('held');
    expect(t.api.openai.length + t.api.grok.length).toBe(0);
  });
  it('manual mode holds everything without calling anyone', async () => {
    const t = mediaEnv({ SOCIAL_MEDIA_MODERATION: 'manual' });
    const m = await member(t, 'manual@example.com');
    expect((await addPhoto(t, m)).photo.state).toBe('held');
    expect(t.api.openai.length + t.api.grok.length).toBe(0);
  });
  it('HEIC: OpenAI and Grok cannot read it, so it is held for a person (no call made with it)', async () => {
    const t = mediaEnv();
    const m = await member(t, 'heic@example.com');
    expect((await addPhoto(t, m, {}, heicWithMetadata().file)).photo.state).toBe('held');
    expect(t.api.openai.length + t.api.grok.length).toBe(0);
  });
  it('the sample rate is configurable (0 = never, 1 = always)', async () => {
    for (const [rate, calls] of [['0', 0], ['1', 1]]) {
      const t = mediaEnv({ MEDIA_SECOND_PASS_SAMPLE: rate, __rand: () => 0.5 });
      const m = await member(t, `rate${rate}@example.com`);
      await addPhoto(t, m);
      expect(t.api.grok.length).toBe(calls);
    }
  });
  it('moderatePhoto never throws, even with a broken fetch', async () => {
    const env = { OPENAI_API_KEY: 'k', XAI_API_KEY: 'k' };
    const r = await moderatePhoto(env, plainJpeg(), 'image/jpeg', { fetchFn: () => { throw new Error('boom'); }, rand: () => 0.5 });
    expect(r.state).toBe('held');
  });
  it('3 rejections in 90 days = 30-day photo ban; strikes shown; the ban ends', async () => {
    const t = mediaEnv({}, { openai: () => ({ flagged: true, scores: { sexual: 0.9 } }), grok: () => 'violation' });
    const m = await member(t, 'strikes@example.com');
    for (let i = 0; i < 3; i++) expect((await addPhoto(t, m)).photo.state).toBe('rejected');
    const me = await J(await get(t, m, '/media/me'));
    expect(me).toMatchObject({ strikes: 3, can_post: false, blocked_reason: 'banned' });
    expect(me.banned_until).toBe(t.now + 30 * 864e5);
    expect((await newPhoto(t, m)).error).toBe('banned');
    for (let d = 0; d < 31; d += 5) { // sign-in tokens last 7 days: refresh along the way
      t.advance(5 * 864e5);
      m.token = (await (await call(t.env, req('POST', '/pass/refresh', { token: m.token, headers: { [DEVICE_HEADER]: m.dev } }))).json()).token;
    }
    expect((await newPhoto(t, m)).status).toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------
describe('owner changes', () => {
  it('visibility and details can change; paused blocks sharing but not going private', async () => {
    const t = mediaEnv();
    const m = await member(t, 'vis@example.com');
    const p = await addPhoto(t, m);
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(0);
    const u = await J(await post(t, m, `/media/photos/${p.id}`, { visibility: 'public', species: 'Bluegill' }));
    expect(u.photo).toMatchObject({ visibility: 'public', species: 'Bluegill' });
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(1);
    expect((await J(await post(t, m, `/media/photos/${p.id}`, { visibility: 'nope' }))).error).toBe('bad_visibility');
    t.env.SOCIAL_MEDIA_PAUSED = 'true';
    expect((await J(await post(t, m, `/media/photos/${p.id}`, { visibility: 'private' }))).photo.visibility).toBe('private');
    expect((await J(await post(t, m, `/media/photos/${p.id}`, { visibility: 'public' }))).error).toBe('media_paused');
    expect((await newPhoto(t, m)).error).toBe('media_paused');
    expect((await J(await get(t, m, '/media/me'))).can_post).toBe(false);
  });
  it('only the owner can change or delete; delete removes the R2 object at once', async () => {
    const t = mediaEnv();
    const m = await member(t, 'del@example.com');
    const o = await member(t, 'del2@example.com', { name: 'Other' });
    const p = await addPhoto(t, m, { visibility: 'public' });
    expect((await post(t, o, `/media/photos/${p.id}`, { visibility: 'private' })).status).toBe(404);
    expect((await post(t, o, `/media/photos/${p.id}/delete`)).status).toBe(404);
    expect(t.r2.objects.has('p/' + p.id)).toBe(true);
    expect((await J(await post(t, m, `/media/photos/${p.id}/delete`))).ok).toBe(true);
    expect(t.r2.objects.has('p/' + p.id)).toBe(false);
    expect(t.r2.deletes).toContain('p/' + p.id);
    expect((await call(t.env, req('GET', `/media/photos/${p.id}/image`))).status).toBe(404);
  });
  it('list mine: every state but awaiting uploads, newest first, paged', async () => {
    const t = mediaEnv({}, { openai: (b) => ({ scores: { sexual: 0.01 } }) });
    const m = await member(t, 'mine@example.com');
    for (let i = 0; i < 3; i++) { t.advance(1000); await addPhoto(t, m, {}, plainJpeg()); }
    await newPhoto(t, m); // awaiting upload
    const r = await J(await get(t, m, '/media/photos'));
    expect(r.photos.length).toBe(3);
    expect(r.photos[0].created_at).toBeGreaterThan(r.photos[2].created_at);
    expect(r.photos.every((x) => x.state === 'approved' && x.by === m.handle)).toBe(true);
  });
  it('list mine pages through photos with the same timestamp without skipping any', async () => {
    const t = mediaEnv();
    const m = await member(t, 'ties@example.com');
    for (let i = 0; i < 30; i++) {
      t.db.raw.prepare("INSERT INTO media_photos (id, owner_id, lake, visibility, state, created_at) VALUES (?, ?, 'saguaro', 'private', 'approved', ?)")
        .run('ph_tie' + String(i).padStart(16, '0'), m.id, t.now);
    }
    const p1 = await J(await get(t, m, '/media/photos'));
    expect(p1.photos.length).toBe(24);
    const p2 = await J(await get(t, m, '/media/photos?cursor=' + encodeURIComponent(p1.next_cursor)));
    expect(new Set([...p1.photos, ...p2.photos].map((x) => x.id)).size).toBe(30);
    expect(p2.next_cursor).toBe(null);
    expect((await J(await get(t, m, '/media/photos?cursor=123'))).status).toBe(400);
  });
  it('a decision made while moderation runs wins (admin reject, owner delete): no overwrite, no 500', async () => {
    let during = null;
    const t = mediaEnv({}, { openai: () => { during && during(); return { scores: { sexual: 0.01 } }; } });
    const m = await member(t, 'race@example.com');
    const c1 = await newPhoto(t, m);
    during = () => t.db.raw.prepare("UPDATE media_photos SET state = 'rejected', r2_key = NULL WHERE id = ?").run(c1.photo.id);
    const u1 = await J(await upload(t, m, c1.photo.id, plainJpeg()));
    expect(u1.photo.state).toBe('rejected');
    expect(row(t, c1.photo.id).state).toBe('rejected');
    const c2 = await newPhoto(t, m);
    during = () => t.db.raw.prepare('DELETE FROM media_photos WHERE id = ?').run(c2.photo.id);
    const u2 = await J(await upload(t, m, c2.photo.id, plainJpeg()));
    expect(u2).toMatchObject({ status: 404, error: 'not_found' });
  });
});

// ------------------------------------------------------------------------------------------------
describe('reports, appeals, admin', () => {
  it('reports reuse chat_reports; duplicates count once; 3 distinct members auto-hold', async () => {
    const t = mediaEnv();
    const owner = await member(t, 'rep-owner@example.com', { name: 'Owner' });
    const p = await addPhoto(t, owner, { visibility: 'public' });
    const rs = [];
    for (let i = 0; i < 3; i++) rs.push(await member(t, `rep${i}@example.com`, { name: 'Rep' + i }));
    expect((await J(await post(t, rs[0], `/media/photos/${p.id}/report`, { reason: 'nope' }))).error).toBe('bad_reason');
    expect((await J(await post(t, owner, `/media/photos/${p.id}/report`, { reason: 'spam' }))).status).toBe(404);
    const first = await J(await post(t, rs[0], `/media/photos/${p.id}/report`, { reason: 'sexual', note: 'not a fish' }));
    expect(first.ok).toBe(true);
    expect((await J(await post(t, rs[0], `/media/photos/${p.id}/report`, { reason: 'sexual' }))).report_id).toBe(first.report_id);
    const rep = t.db.raw.prepare('SELECT * FROM chat_reports WHERE id = ?').get(first.report_id);
    expect(rep).toMatchObject({ reporter_id: rs[0].id, reported_id: owner.id, thread_id: p.id, reason: 'sexual', note: 'not a fish', status: 'open' });
    expect(JSON.parse(rep.snapshot)[0]).toMatchObject({ photo: p.id, lake: 'saguaro' });
    await post(t, rs[1], `/media/photos/${p.id}/report`, { reason: 'sexual' });
    expect(row(t, p.id)).toMatchObject({ state: 'approved', report_count: 2 });
    await post(t, rs[2], `/media/photos/${p.id}/report`, { reason: 'spam' });
    expect(row(t, p.id)).toMatchObject({ state: 'held', mod_note: 'reports', report_count: 3 });
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(0);
    // they also show up in the chat admin report queue (the existing mechanism)
    t.env.SOCIAL_CHAT = 'on'; t.env.CHAT_THREAD = {};
    const q = await J(await call(t.env, req('GET', '/chat/admin/reports', { token: ADMIN })));
    expect(q.reports.filter((r) => r.thread_id === p.id).length).toBe(3);
  });
  it('reports share the chat limit of 20 a day', async () => {
    const t = mediaEnv({ MEDIA_REPORT_HOLD: '100' });
    const owner = await member(t, 'lim-owner@example.com', { name: 'Owner' });
    const r = await member(t, 'lim@example.com', { name: 'Reporter' });
    t.db.raw.prepare('INSERT INTO media_photos (id, owner_id, lake, state, visibility, r2_key, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const ids = [];
    for (let i = 0; i < 21; i++) {
      const id = 'ph_rep' + String(i).padStart(17, '0');
      t.db.raw.prepare("INSERT INTO media_photos (id, owner_id, lake, state, visibility, r2_key, created_at, decided_at) VALUES (?, ?, 'saguaro', 'approved', 'public', ?, ?, ?)").run(id, owner.id, 'p/' + id, t.now, t.now);
      ids.push(id);
    }
    for (let i = 0; i < 20; i++) expect((await post(t, r, `/media/photos/${ids[i]}/report`, { reason: 'spam' })).status).toBe(200);
    expect((await J(await post(t, r, `/media/photos/${ids[20]}/report`, { reason: 'spam' }))).error).toBe('rate_limited');
  });
  it('appeals: held or rejected, once; the admin queue, approve, reject, clear strike', async () => {
    let verdict = 'violation';
    const t = mediaEnv({}, { openai: () => ({ flagged: true, scores: { sexual: 0.7 } }), grok: () => verdict });
    const m = await member(t, 'appeal@example.com');
    const rej = await addPhoto(t, m, { visibility: 'public' });
    verdict = 'ok';
    const held = await addPhoto(t, m, { visibility: 'public' });
    expect([rej.photo.state, held.photo.state]).toEqual(['rejected', 'held']);
    expect(held.photo.can_appeal).toBe(true);
    expect((await J(await post(t, m, `/media/photos/${held.id}/appeal`, { note: 'It is a carp!' }))).ok).toBe(true);
    expect((await J(await post(t, m, `/media/photos/${held.id}/appeal`, {}))).error).toBe('already_appealed');
    expect((await J(await post(t, m, `/media/photos/${rej.id}/appeal`, {}))).ok).toBe(true);
    // admin: 404 without the token
    expect((await call(t.env, req('GET', '/media/admin/queue'))).status).toBe(404);
    expect((await call(t.env, req('GET', '/media/admin/queue', { token: 'wrong-token-wrong-token-wrong' }))).status).toBe(404);
    const q = await J(await call(t.env, req('GET', '/media/admin/queue', { token: ADMIN })));
    expect(q.photos.map((x) => x.id).sort()).toEqual([rej.id, held.id].sort());
    expect(q.photos.find((x) => x.id === held.id)).toMatchObject({ appeal_note: 'It is a carp!', image_url: `/media/admin/photos/${held.id}/image` });
    expect((await call(t.env, req('GET', `/media/admin/photos/${held.id}/image`, { token: ADMIN }))).status).toBe(200);
    const ok = await J(await call(t.env, req('POST', '/media/admin/decide', { token: ADMIN, body: { photo_id: held.id, action: 'approve' } })));
    expect(ok.photo.state).toBe('approved');
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(1);
    expect((await J(await call(t.env, req('POST', '/media/admin/decide', { token: ADMIN, body: { photo_id: rej.id, action: 'approve' } })))).status).toBe(400);
    expect((await J(await call(t.env, req('POST', '/media/admin/decide', { token: ADMIN, body: { photo_id: rej.id, action: 'clear_strike' } })))).ok).toBe(true);
    expect((await J(await get(t, m, '/media/me'))).strikes).toBe(0);
    const q2 = await J(await call(t.env, req('GET', '/media/admin/queue', { token: ADMIN })));
    expect(q2.photos.map((x) => x.id)).toEqual([]); // the decided appeals left the queue
    const no = await J(await call(t.env, req('POST', '/media/admin/decide', { token: ADMIN, body: { photo_id: held.id, action: 'reject' } })));
    expect(no.photo.state).toBe('rejected');
    expect(t.r2.objects.has('p/' + held.id)).toBe(false);
    expect((await J(await post(t, m, `/media/photos/${p0(t, m)}/appeal`, {}))).status).toBe(404);
  });
  it('admin ban by handle hides the gallery and stops posting; unban', async () => {
    const t = mediaEnv();
    const m = await member(t, 'aban@example.com', { name: 'Bad Actor' });
    await addPhoto(t, m, { visibility: 'public' });
    const b = await J(await call(t.env, req('POST', '/media/admin/ban', { token: ADMIN, body: { handle: m.handle, days: 7 } })));
    expect(b.until).toBe(t.now + 7 * 864e5);
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(0);
    expect((await newPhoto(t, m)).error).toBe('banned');
    await call(t.env, req('POST', '/media/admin/unban', { token: ADMIN, body: { account_id: m.id } }));
    expect((await J(await call(t.env, req('GET', '/media/lakes/saguaro/photos')))).photos.length).toBe(1);
  });
});
const p0 = () => 'ph_doesnotexist000000';

// ------------------------------------------------------------------------------------------------
describe('account deletion + housekeeping', () => {
  it('/account/delete removes every photo row, R2 object, strike and counter; bans stay; others untouched', async () => {
    const t = mediaEnv({}, { openai: () => ({ scores: { sexual: 0.01 } }) });
    const m = await member(t, 'gone@example.com');
    const o = await member(t, 'stay@example.com', { name: 'Stay' });
    for (let i = 0; i < 3; i++) await addPhoto(t, m, { visibility: 'public' });
    const keep = await addPhoto(t, o, { visibility: 'public' });
    t.db.raw.prepare('INSERT INTO media_strikes (account_id, photo_id, at) VALUES (?, ?, ?)').run(m.id, 'ph_x', t.now);
    t.db.raw.prepare('INSERT INTO media_bans (account_id, reason, until, created_at) VALUES (?, ?, NULL, ?)').run(m.id, 'x', t.now);
    expect(t.r2.objects.size).toBe(4);
    expect((await post(t, m, '/account/delete')).status).toBe(200);
    expect(t.r2.objects.size).toBe(1);
    expect(t.r2.objects.has('p/' + keep.id)).toBe(true);
    for (const tb of ['media_photos WHERE owner_id', 'media_strikes WHERE account_id', 'media_rl WHERE account_id']) {
      expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb} = ?`).get(m.id).n, tb).toBe(0);
    }
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM media_bans WHERE account_id = ?').get(m.id).n).toBe(1);
  });
  it('an upload landing after the account was deleted leaves no orphan object', async () => {
    const t = mediaEnv();
    const m = await member(t, 'race@example.com');
    const c = await newPhoto(t, m);
    const realPut = t.r2.put.bind(t.r2);
    t.r2.put = async (k, v, o) => { await realPut(k, v, o); t.db.raw.prepare('DELETE FROM media_photos WHERE id = ?').run(c.photo.id); };
    const r = await upload(t, m, c.photo.id, plainJpeg());
    expect(r.status).toBe(404);
    expect(t.r2.objects.size).toBe(0);
  });
  it('housekeeping removes records that never got their upload after an hour', async () => {
    const t = mediaEnv();
    const m = await member(t, 'stale@example.com');
    const c = await newPhoto(t, m);
    const done = await addPhoto(t, m);
    expect(await housekeeping(t.env, t.now + 30 * 60e3)).toBe(0);
    expect(row(t, c.photo.id)).toBeTruthy();
    await housekeeping(t.env, t.now + 2 * 3600e3);
    expect(row(t, c.photo.id)).toBeUndefined();
    expect(row(t, done.id)).toBeTruthy();
  });
});
