// Shared set-up for the marketplace test files: fake env with the marketplace on, members, calls, a photo provider
// and an OpenAI moderation fake. Nothing here talks to a network.
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { withChat } from './chat-fakes.js';

const MARKET_SQL = readFileSync(new URL('../migrations/0400_market_listings.sql', import.meta.url), 'utf8');
export const ADMIN = 'admin-token-for-tests-0123456789';
let devN = 0;

export function marketEnv(over = {}) {
  const t = makeEnv();
  const extra = withChat(t.env, { SOCIAL_MARKET: 'on', CHAT_ADMIN_TOKEN: ADMIN, ...over });
  extra.db.raw.exec(MARKET_SQL);
  return Object.assign(t, extra);
}
export const call = (t, r) => worker.fetch(r, t.env);
export const post = (t, m, path, b = {}) => call(t, req('POST', path, { body: b, token: m && m.token, headers: m ? { [DEVICE_HEADER]: m.dev } : {} }));
export const get = (t, m, path) => call(t, req('GET', path, { token: m && m.token, headers: m ? { [DEVICE_HEADER]: m.dev } : {} }));
export const J = async (r) => ({ http: r.status, ...(await r.json()) });
export const admin = (t, path, b) => call(t, req(b ? 'POST' : 'GET', '/market/admin/' + path, { ...(b ? { body: b } : {}), headers: { Authorization: 'Bearer ' + ADMIN } }));

/** A signed-in paid member with a screen name, the rules accepted and (chat on) ready to chat. */
export async function member(t, name, email = `${name.toLowerCase()}.private@example.com`) {
  const dev = 'devMKT' + String(++devN).padStart(18, 'B');
  await call(t, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const first = await J(await call(t, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } })));
  const id = await accountId(t.env, email);
  const a = await getAccount(t.env, id);
  Object.assign(a, { paid_until: t.now + 365 * 864e5, screen_name: name, checkout_name: name + ' Billingname' });
  await putAccount(t.env, a, t.now);
  const r = await J(await call(t, req('POST', '/pass/refresh', { token: first.token, headers: { [DEVICE_HEADER]: dev } })));
  const m = { id, email, dev, token: r.token, name };
  m.handle = (await J(await post(t, m, '/market/terms', { accept: true, adult: true }))).handle;
  if (t.env.SOCIAL_CHAT === 'on') await post(t, m, '/chat/settings', { age_confirmed: true });
  return m;
}

export const REEL = { title: 'Shimano Stradic 3000 spinning reel', category: 'rods_reels', condition: 'like_new', price: 120, area: 'North Phoenix', lake: 'pleasant', description: 'Used one season.\nSmooth drag.' };
export const create = async (t, m, over = {}) => J(await post(t, m, '/market/listings', { ...REEL, ...over }));
export const edit = async (t, m, id, b) => J(await post(t, m, '/market/listings/' + id, b));
export const act = async (t, m, id, what, b) => J(await post(t, m, `/market/listings/${id}/${what}`, b));
export const view = async (t, m, id) => J(await get(t, m, '/market/listings/' + id));
export const browse = async (t, m, qs = '') => (await J(await get(t, m, '/market/listings' + qs))).listings;
export const row = (t, id) => t.db.raw.prepare('SELECT * FROM market_listings WHERE id = ?').get(id);
export const rows = (t) => t.db.raw.prepare('SELECT COUNT(*) AS n FROM market_listings').get().n;

/** In-memory photo store: approve(id, owner) first. `claimed` is what is tied up now. */
export function photoStore() {
  const p = {
    photos: new Map(), claimed: new Set(), released: [],
    approve(owner, ...ids) { for (const id of ids) p.photos.set(id, { owner: owner.id }); return ids; },
    async claim(env, { accountId: who, photoId }) {
      const o = p.photos.get(photoId);
      if (!o) return { error: 'not_found' };
      if (o.owner !== who) return { error: 'not_yours' };
      if (o.error) return { error: o.error };
      p.claimed.add(photoId);
      return { ok: true, ...o.extra };
    },
    async urls(env, ids) { return new Map(ids.filter((i) => p.photos.has(i)).map((i) => [i, p.photos.get(i).url || { thumb: `https://img.test/${i}/t.webp`, full: `https://img.test/${i}/f.webp`, w: 800, h: 600 }])); },
    async release(env, { photoIds }) { for (const i of photoIds) { p.claimed.delete(i); p.released.push(i); } },
  };
  return p;
}

/** Answer the moderation endpoint from `fn(text)` -> {score?, flagged?, cats?} | Response | throws. Returns the texts seen. */
export function moderation(t, fn) {
  const seen = [];
  t.respond((url, init) => {
    if (!String(url).includes('/v1/moderations')) return null;
    const text = JSON.parse(init.body).input;
    seen.push(text);
    const r = fn(text);
    if (r instanceof Response) return r;
    return Response.json({ results: [{ flagged: !!r.flagged, categories: r.cats || {}, category_scores: r.scores || {} }] });
  });
  return seen;
}
