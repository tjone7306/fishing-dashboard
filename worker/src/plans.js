// "Who's going": anonymous per-lake, per-day plan counts (SOCIAL.md, phase 1).
//
// OFF BY DEFAULT. Every /plans/* route answers 404 (exactly like an unknown route) and the cron does
// nothing unless the Worker var SOCIAL_PLANS = "on". The client side has its own switch
// (paid/js/paid-config.js SOCIAL_PLANS), also off.
//
// What a member does: one tap "Planning to go" on a lake for a day (today .. today+6, Arizona time).
// One plan per account per day: picking another lake moves the plan, "Cancel" removes it.
// What everyone sees: counts per lake per day, banded so one person can't be singled out:
//   count 0                     -> nothing
//   count below MIN_SHOW         -> nothing (cold-start threshold, Worker var SOCIAL_PLANS_MIN_SHOW)
//   count 1..EXACT_FROM-1        -> "a few" (never the exact 1 or 2)
//   count >= EXACT_FROM (3)      -> the number
// Never stored or shown: times, launch ramps, names, who else is going.
//
// Who counts: paid web-pass accounts and, by default, trial accounts too (Tim, Dec 13 2026: "trials
// count"). SOCIAL_PLANS_TRIAL = "false" turns trials back into view-only. Revoked/flagged accounts never count.
// Reads (counts) need a paid or trial account too; the route is token + device checked like the rest.
//
// KV keys (binding ACCOUNTS; every key expires on its own one day after the planned date):
//   pa:<account id>:<date>          -> lake key                 (your own plan; edit / cancel / "mine")
//   pd:<date>:<lake>:<h>            -> "1"                      (count index; h = HMAC(secret, "plan:" + id
//                                                                + ":" + date), 16 hex: unlinkable across
//                                                                days and to the account without the secret)
//   pagg:<date>                     -> {"lake": count, ...}     (aggregate read by /plans/counts; rebuilt
//                                                                from the pd: index on each change and by
//                                                                the hourly cron, so a lost race self-heals)
// KV has no atomic increment, so counts are never read-modify-written: the aggregate is always a fresh
// list of the pd: index (eventually consistent, ~60 s), patched with the caller's own change.
import { hmacHex } from './crypto.js';

export const EXACT_FROM = 3;          // below this, never show an exact number
export const DAYS_AHEAD = 7;          // today + 6
const PHX_OFFSET_MS = 7 * 3600e3;     // Arizona: UTC-7 all year (no DST)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Lakes with bite scores (lake/az/bite-statewide.json). A plan for any other key is refused.
export const PLAN_LAKES = Object.freeze([
  'pleasant', 'roosevelt', 'apache', 'canyon', 'saguaro', 'bartlett', 'alamo',
  'horseshoe', 'mead', 'powell', 'mohave', 'lyman', 'sancarlos', 'havasu', 'cragin',
]);

export const plansEnabled = (env) => !!env && env.SOCIAL_PLANS === 'on';
export const trialsCount = (env) => !env || env.SOCIAL_PLANS_TRIAL !== 'false'; // default: trials count
export function minShow(env) {
  const n = Math.floor(Number(env && env.SOCIAL_PLANS_MIN_SHOW));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : 1;
}

/** Arizona calendar date (YYYY-MM-DD) for a UTC ms time, plus `addDays`. */
export function phxDate(nowMs, addDays = 0) {
  return new Date(nowMs - PHX_OFFSET_MS + addDays * 864e5).toISOString().slice(0, 10);
}
/** The plannable dates: today .. today+6 (Arizona). */
export function planDates(nowMs) {
  return Array.from({ length: DAYS_AHEAD }, (_, i) => phxDate(nowMs, i));
}
export const validDate = (d, nowMs) => typeof d === 'string' && DATE_RE.test(d) && planDates(nowMs).includes(d);
export const validLake = (k) => typeof k === 'string' && PLAN_LAKES.includes(k);

/** Absolute expiry (epoch seconds) for keys about `date`: Arizona midnight after it, plus one day. */
export function expiryFor(date) {
  const [y, m, d] = date.split('-').map(Number);
  return Math.floor((Date.UTC(y, m - 1, d + 1) + PHX_OFFSET_MS) / 1000) + 86400;
}

/** Banded view of one count (what the API may reveal). null = show nothing. */
export function band(count, min = 1) {
  if (!Number.isFinite(count) || count < 1 || count < min) return null;
  return count >= EXACT_FROM ? { count } : { few: true };
}

/** Who may mark a plan. Returns null when allowed, else an error code. */
export function planBlock(acct, ent, env) {
  if (!acct || acct.revoked || ent.state === 'free') return 'pass_required';
  if (acct.flagged) return 'not_allowed';
  if (ent.state === 'trial' && !trialsCount(env)) return 'paid_only';
  return null;
}

const indexHash = async (env, id, date) => (await hmacHex(env.HMAC_SECRET, `plan:${id}:${date}`)).slice(0, 16);
const pdPrefix = (date) => `pd:${date}:`;

/** Count pd: keys for `date` -> {lake: n}. `patch` = {lake, key, add} for the caller's own change
 *  (KV list is eventually consistent, so the just-written / just-deleted key is applied by hand). */
async function countIndex(env, date, patch) {
  const seen = new Set();
  let cursor;
  do {
    const page = await env.ACCOUNTS.list({ prefix: pdPrefix(date), cursor });
    for (const { name } of page.keys) seen.add(name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  for (const p of [].concat(patch || [])) p.add ? seen.add(p.key) : seen.delete(p.key);
  const out = {};
  for (const name of seen) {
    const lake = name.slice(pdPrefix(date).length).split(':')[0];
    if (validLake(lake)) out[lake] = (out[lake] || 0) + 1;
  }
  return out;
}

async function writeAgg(env, date, counts) {
  await env.ACCOUNTS.put('pagg:' + date, JSON.stringify(counts), { expiration: expiryFor(date) });
}

/** Set (or move) this account's plan for `date` to `lake`. */
export async function setPlan(env, acct, lake, date) {
  const h = await indexHash(env, acct.id, date);
  const exp = { expiration: expiryFor(date) };
  const prev = await env.ACCOUNTS.get(`pa:${acct.id}:${date}`);
  const patch = [];
  if (prev && prev !== lake && validLake(prev)) {
    await env.ACCOUNTS.delete(`${pdPrefix(date)}${prev}:${h}`);
    patch.push({ key: `${pdPrefix(date)}${prev}:${h}`, add: false });
  }
  await env.ACCOUNTS.put(`pa:${acct.id}:${date}`, lake, exp);
  await env.ACCOUNTS.put(`${pdPrefix(date)}${lake}:${h}`, '1', exp);
  patch.push({ key: `${pdPrefix(date)}${lake}:${h}`, add: true });
  const counts = await countIndex(env, date, patch);
  await writeAgg(env, date, counts);
  return { lake, date, moved_from: prev && prev !== lake ? prev : null };
}

/** Cancel this account's plan for `date` (no-op when there is none). */
export async function cancelPlan(env, acct, date) {
  const prev = await env.ACCOUNTS.get(`pa:${acct.id}:${date}`);
  if (!prev) return { cancelled: false };
  const h = await indexHash(env, acct.id, date);
  const key = `${pdPrefix(date)}${prev}:${h}`;
  await env.ACCOUNTS.delete(`pa:${acct.id}:${date}`);
  await env.ACCOUNTS.delete(key);
  await writeAgg(env, date, await countIndex(env, date, { key, add: false }));
  return { cancelled: true, lake: prev };
}

/** This account's plans for the plannable window: [{date, lake}]. */
export async function myPlans(env, acct, nowMs) {
  const out = [];
  for (const date of planDates(nowMs)) {
    const lake = await env.ACCOUNTS.get(`pa:${acct.id}:${date}`);
    if (lake) out.push({ date, lake });
  }
  return out;
}

/** Banded counts for one date: {date, lakes: {lake: {count}|{few:true}}}. Lakes below threshold are omitted. */
export async function bandedCounts(env, date) {
  const raw = (await env.ACCOUNTS.get('pagg:' + date, 'json')) || {};
  const min = minShow(env);
  const lakes = {};
  for (const k of PLAN_LAKES) {
    const b = band(Number(raw[k]), min);
    if (b) lakes[k] = b;
  }
  return { date, lakes };
}

// ---------- public "anglers heading here" counts (docs/SOCIAL-COUNTS.md) ----------
// No account needed: lake pages, the iPhone app and anyone else may read it. Stricter than the members'
// view: exact counts only, never "a few", and nothing under PUBLIC_MIN (3) whatever MIN_SHOW says.
export const PUBLIC_MIN = 3;
export const PUBLIC_MAX_AGE = 300; // seconds; the counts are an hourly-ish signal, 5 minutes stale is fine

/** {v, today, days: {date: {lake: n}}}: every plannable date, only lakes at or above the threshold. */
export async function publicCounts(env, nowMs) {
  const min = Math.max(PUBLIC_MIN, minShow(env));
  const dates = planDates(nowMs);
  const raws = await Promise.all(dates.map((d) => env.ACCOUNTS.get('pagg:' + d, 'json')));
  const days = {};
  dates.forEach((date, i) => {
    const out = {};
    for (const k of PLAN_LAKES) {
      const n = Math.floor(Number((raws[i] || {})[k]));
      if (Number.isFinite(n) && n >= min) out[k] = n;
    }
    days[date] = out;
  });
  return { v: 1, today: dates[0], days };
}

/** Remove every plan of an account (account deletion). Safe to call with the flag off. */
export async function purgePlans(env, acct, nowMs) {
  for (const { date } of await myPlans(env, acct, nowMs)) await cancelPlan(env, acct, date);
}

/** Hourly: rebuild each plannable date's aggregate from the index (fixes lost races). Writes only on change. */
export async function reconcilePlans(env, nowMs) {
  const fixed = [];
  for (const date of planDates(nowMs)) {
    const counts = await countIndex(env, date);
    const cur = (await env.ACCOUNTS.get('pagg:' + date, 'json')) || {};
    const same = JSON.stringify(Object.entries(counts).sort()) === JSON.stringify(Object.entries(cur).sort());
    if (!same) { await writeAgg(env, date, counts); fixed.push(date); }
  }
  return { fixed };
}
