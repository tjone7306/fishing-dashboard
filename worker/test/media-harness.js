// Shared helpers for the catch photo test files: an env with the photo flag on, the real migrations on
// node:sqlite, an in-memory R2 bucket and fake OpenAI / xAI. No network, no real key, no real API call.
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { FakeMediaD1, FakeMediaR2, fakeModerationApis } from './media-fakes.js';

export const ADMIN = 'admin-token-for-tests-only-0123456789';
const ORIGIN = 'https://b4ufish-pass.test-acct.workers.dev';
let devN = 0, mailN = 0;

/**
 * Small REAL files in test/photos/: 96x64 pictures written by Apple ImageIO (cwebp for the WebP), turned
 * (orientation 6), with made-up GPS, "SECRETCAM" / "SECRETSPOT" texts and a thumbnail; and 3-frame H.264
 * clips written by AVFoundation with a made-up location.
 */
export const realFile = (name) => new Uint8Array(readFileSync(new URL('./photos/' + name, import.meta.url)));

export function mediaEnv(over = {}, apis = {}) {
  const t = makeEnv();
  const db = new FakeMediaD1();
  const r2 = new FakeMediaR2();
  Object.assign(t.env, {
    SOCIAL_MEDIA: 'on', CHAT_DB: db, MEDIA: r2, CHAT_ADMIN_TOKEN: ADMIN,
    OPENAI_API_KEY: 'sk-test-fake-not-real', XAI_API_KEY: 'xai-test-fake-not-real', ...over,
  });
  return Object.assign(t, { db, r2, api: fakeModerationApis(t, apis) });
}
export const J = async (r) => ({ status: r.status, ...(await r.json()) });
export const call = (t, method, path, o = {}) => worker.fetch(req(method, path, o), t.env);
const as = (m) => (m ? { token: m.token, headers: { [DEVICE_HEADER]: m.dev } } : {});
export const post = (t, m, path, body = {}) => call(t, 'POST', path, { body, ...as(m) });
export const get = (t, m, path) => call(t, 'GET', path, as(m));
export const admin = (t, path, body) => call(t, body ? 'POST' : 'GET', path, { token: ADMIN, ...(body ? { body } : {}) });

/** A paid member with a handle, ready to post. */
export async function member(t, name = 'Angler') {
  const email = `m${++mailN}@example.com`;
  const dev = 'devPHOTOS' + String(++devN).padStart(15, 'A');
  await call(t, 'POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } });
  const mail = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
  const c = await J(await call(t, 'POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email);
  const a = await getAccount(t.env, id);
  Object.assign(a, { paid_until: t.now + 365 * 864e5, screen_name: name });
  await putAccount(t.env, a, t.now);
  const r = await J(await call(t, 'POST', '/pass/refresh', { token: c.token, headers: { [DEVICE_HEADER]: dev } }));
  const m = { id, token: r.token, dev };
  m.handle = (await J(await post(t, m, '/media/setup', { age_confirmed: true }))).handle;
  return m;
}
export const create = async (t, m, b = {}) => J(await post(t, m, '/media/photos', { lake: 'saguaro', ...b }));
export async function upload(t, m, id, data, headers = {}) {
  return J(await worker.fetch(new Request(`${ORIGIN}/media/photos/${id}/upload`, {
    method: 'POST', body: data, duplex: 'half',
    headers: { Origin: 'https://b4u.fish', Authorization: 'Bearer ' + m.token, [DEVICE_HEADER]: m.dev, 'Content-Type': 'application/octet-stream', ...headers },
  }), t.env));
}
/** create + upload; {id, status, photo | error}. */
export async function addPhoto(t, m, b = {}, data = realFile('real.jpg')) {
  const c = await create(t, m, b);
  if (c.status !== 200) throw new Error('create failed: ' + JSON.stringify(c));
  return { id: c.photo.id, ...(await upload(t, m, c.photo.id, data)) };
}
export const row = (t, id) => t.db.raw.prepare('SELECT * FROM media_photos WHERE id = ?').get(id);
export const gallery = async (t, lake = 'saguaro') => (await J(await call(t, 'GET', `/media/lakes/${lake}/photos`))).photos;
export const sentBytes = (dataUrl) => new Uint8Array(Buffer.from(dataUrl.split(',')[1], 'base64'));
