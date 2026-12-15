// Shared helpers for the *-edge tests. Same offline fakes as helpers.js, plus a stricter KV that behaves
// like the real one where it matters: keys expire, TTLs under 60 s are refused, and list() pages.
import { expect } from 'vitest';
import worker from '../src/index.js';
import { signStripePayload } from '../src/stripe.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { FakeKV, makeEnv, req } from './helpers.js';

export const DAY = 864e5, HOUR = 3600e3, MIN = 60e3;
export const call = (env, r) => worker.fetch(r, env);
export const J = async (r) => ({ status: r.status, ...(await r.json()) });

/** KV with expiry (fake clock), the 60-second minimum TTL and small list() pages. */
export class StrictKV extends FakeKV {
  constructor(clock, pageSize = 1000) { super(); this.clock = clock; this.pageSize = pageSize; this.exp = new Map(); this.reads = []; this.writes = []; }
  sweep(k) { const e = this.exp.get(k); if (e !== undefined && e <= this.clock()) { this.m.delete(k); this.exp.delete(k); } }
  async get(k, type) { this.reads.push(k); this.sweep(k); return super.get(k, type); }
  async put(k, v, opts = {}) {
    if (opts.expirationTtl !== undefined && !(opts.expirationTtl >= 60)) throw new Error('KV PUT failed: 400 Invalid expiration_ttl');
    if (opts.expiration !== undefined && !(opts.expiration * 1000 >= this.clock() + 60e3)) throw new Error('KV PUT failed: 400 Invalid expiration');
    this.writes.push(k);
    this.exp.delete(k);
    if (opts.expirationTtl !== undefined) this.exp.set(k, this.clock() + opts.expirationTtl * 1000);
    if (opts.expiration !== undefined) this.exp.set(k, opts.expiration * 1000);
    return super.put(k, v, opts);
  }
  async list({ prefix = '', cursor } = {}) {
    for (const k of [...this.m.keys()]) this.sweep(k);
    const all = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
    const from = cursor ? all.findIndex((k) => k > cursor) : 0;
    const page = from < 0 ? [] : all.slice(from, from + this.pageSize);
    const done = from < 0 || from + this.pageSize >= all.length;
    return { keys: page.map((name) => ({ name })), list_complete: done, cursor: done ? undefined : page[page.length - 1] };
  }
}

/** makeEnv() with the strict KV on the same fake clock. */
export function strictEnv(over = {}, pageSize) {
  const t = makeEnv(over);
  if (!over.ACCOUNTS) t.env.ACCOUNTS = new StrictKV(() => t.now, pageSize);
  return t;
}
export const emails = (t) => t.calls.filter((c) => c.url.includes('resend')).map((c) => JSON.parse(c.init.body));
export async function magicNonce(t, email, intent = 'trial', headers = {}) {
  const r = await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent }, headers }));
  expect(r.status).toBe(200);
  return /#confirm=([A-Za-z0-9_-]+)/.exec(emails(t).at(-1).text)[1];
}
/** Magic-link sign-in. Returns {token, state, ..., id}. */
export async function signIn(t, email = 'angler@example.com', { intent = 'trial', headers = {} } = {}) {
  const nonce = await magicNonce(t, email, intent, headers);
  const r = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers }));
  expect(r.status).toBe(200);
  return { ...(await r.json()), id: await accountId(t.env, email.toLowerCase()) };
}
export const record = (t, id) => getAccount(t.env, id);
export async function patch(t, id, changes) {
  const a = Object.assign(await getAccount(t.env, id), changes);
  await putAccount(t.env, a, t.now);
  return a;
}
let evN = 0;
/** POST a signed webhook. `event` gets a fresh id unless it has one. */
export async function hook(t, event, { secret = t.env.STRIPE_WEBHOOK_SECRET, raw } = {}) {
  const b = raw !== undefined ? raw : JSON.stringify({ id: 'evt_edge_' + (++evN), object: 'event', ...event });
  const sig = await signStripePayload(b, secret, Math.floor(t.now / 1000));
  return call(t.env, req('POST', '/stripe/webhook', { raw: b, headers: { 'Stripe-Signature': sig } }));
}
export const note = async (r) => { expect(r.status).toBe(200); return (await r.json()).note; };
