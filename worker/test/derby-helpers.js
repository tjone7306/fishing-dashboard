// Shared set-up for the derby test files (derby-weeks, derby-scoring, derby-safety, and
// paid/test/derby-chrome.test.mjs, which runs under plain node, so nothing from vitest here): D1 on node:sqlite with the
// real chat + derby migrations, signed-in members, a conditions document. Fakes only, no network.
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { signToken } from '../src/token.js';
import { makeEnv, req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { weekFromMonday, cfg } from '../src/derby/rules.js';
import { derbyTick, openWeek } from '../src/derby/engine.js';

const DERBY_SQL = readFileSync(new URL('../migrations/0200_derby.sql', import.meta.url), 'utf8');
export const ADMIN = 'admin-token-for-tests-0123456789';
export const call = (env, r) => worker.fetch(r, env);
export const H = 3600e3, D = 864e5, MIN = 60e3;
/** Epoch ms of an Arizona wall-clock time (UTC-7 all year). */
export const az = (iso) => Date.parse(iso + '-07:00');
export const MON = az('2026-12-14T00:00:00');
export const WEEK = '2026-12-14';

export function derbyEnv(over = {}, at = MON + 2 * H) {
  const t = makeEnv();
  const { db } = withChat(t.env, { SOCIAL_CHAT: 'off', SOCIAL_DERBY: 'on', CHAT_ADMIN_TOKEN: ADMIN, ...over });
  db.raw.exec(DERBY_SQL);
  t.db = db;
  t.cond = null;
  t.env.__derbyConditions = async () => t.cond;
  t.goto = (ms) => t.advance(ms - t.now);
  t.goto(at);
  return t;
}

let devN = 0;
export async function member(t, name, { paid = true, email = `${name.toLowerCase()}@example.com` } = {}) {
  const dev = 'devDERBX' + String(++devN).padStart(16, 'A');
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email);
  const a = await getAccount(t.env, id);
  if (paid) a.paid_until = t.now + 365 * D; else a.trial_end = t.now - 1;
  a.screen_name = name;
  await putAccount(t.env, a, t.now);
  return { id, dev, email, name };
}
export const tok = (t, m) => signToken(t.env.HMAC_SECRET, { sub: m.id, st: 'paid', exp: Math.floor(t.now / 1000) + 3600, iat: Math.floor(t.now / 1000) });
const J = async (r) => ({ status: r.status, ...(await r.json()) });
export const post = async (t, m, path, b = {}) => J(await call(t.env, req('POST', path, { body: b, token: await tok(t, m), headers: { [DEVICE_HEADER]: m.dev } })));
export const get = async (t, m, path) => J(await call(t.env, req('GET', path, m ? { token: await tok(t, m), headers: { [DEVICE_HEADER]: m.dev } } : {})));
export const admin = async (t, method, path, b, token = ADMIN) => J(await call(t.env, req(method, path, { ...(b ? { body: b } : {}), token })));

export async function player(t, name, opts = {}) {
  const m = await member(t, name, opts);
  const r = await post(t, m, '/derby/join', { age_confirmed: true, hidden: !!opts.hidden });
  if (r.status !== 200) throw new Error('join: ' + JSON.stringify(r));
  m.handle = r.handle;
  return m;
}
export const weekNow = async (t) => get(t, null, '/derby/week');
/** Save picks for the current week: a band for every featured lake, or {index: band}. */
export async function pick(t, m, bands, tiebreak) {
  const w = await weekNow(t);
  const keys = w.lakes.map((l) => l.key);
  const picks = typeof bands === 'string' ? Object.fromEntries(keys.map((k) => [k, bands])) : Object.fromEntries(Object.entries(bands).map(([i, b]) => [keys[i], b]));
  return post(t, m, '/derby/picks', { week: w.week, picks, tiebreak });
}

/** A bite-statewide.json document: `scores` = {lake: {date: score}}. */
export function doc(today, scores, gen = today + 'T06:00:00-07:00') {
  return {
    schema_version: 1, generated_at: gen, today,
    lakes: Object.entries(scores).map(([key, days]) => ({ key, name: key, ok: true, weather_stale: false, days: Object.entries(days).map(([date, score]) => ({ date, score })) })),
  };
}
export const tick = (t) => derbyTick(t.env, t.now);
/**
 * Play out the weekend of the current week: `score` is a number for every lake or a per-index array, the same
 * on Saturday and Sunday; null = no data at all. Ends Monday 06:17 (scored) unless scoreNow is false.
 */
export async function weekend(t, score, { scoreNow = true } = {}) {
  const wk = await openWeek(t.env, t.now);
  for (const [i, date] of weekFromMonday(wk.week, cfg(t.env)).weekend.entries()) {
    t.goto(wk.starts_at + (5 + i) * D + 8 * H);
    t.cond = score === null ? null : doc(date, Object.fromEntries(wk.lakes.map((k, n) => [k, { [date]: Array.isArray(score) ? score[n] : score }])));
    await tick(t);
  }
  t.cond = null;
  if (!scoreNow) return null;
  t.goto(wk.ends_at + 6 * H + 17 * MIN);
  return tick(t);
}
export const names = (b) => b.rows.map((r) => r.handle.split('#')[0]);
export const count = (t, sql, ...a) => t.db.raw.prepare(sql).get(...a).n;
