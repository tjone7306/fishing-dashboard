// D1 storage for alerts (worker/migrations/0100_alerts.sql). Every function takes env and uses
// alertsDb(env) (ALERTS_DB if bound, else the chat database CHAT_DB).
import { randomId } from '../crypto.js';
import { alertsDb, LIMITS, QUIET_DEFAULT, CHANNELS } from './config.js';

const db = (env) => alertsDb(env);
export const SUB_ID = /^al_[A-Za-z0-9_-]{16}$/;

export const parseChannels = (s) => String(s || '').split(',').filter((c) => CHANNELS.includes(c));

/** Public shape of a subscription row. */
export function renderSub(r) {
  return {
    id: r.id, lake: r.lake, threshold: r.threshold, channels: parseChannels(r.channels),
    quiet: r.quiet_start == null || r.quiet_end == null ? null : { start: r.quiet_start, end: r.quiet_end },
    paused: !!r.paused, waiting_for_drop: !r.armed, last_fired_day: r.last_fired_day || null, created_at: r.created_at,
  };
}

export async function listSubs(env, acctId) {
  const r = await db(env).prepare('SELECT * FROM alert_subs WHERE account_id = ? ORDER BY created_at').bind(acctId).all();
  return r.results;
}
export async function getSub(env, acctId, subId) {
  return db(env).prepare('SELECT * FROM alert_subs WHERE id = ? AND account_id = ?').bind(subId, acctId).first();
}

/** Insert; {row} or {error}. The count is re-checked after the write (parallel creates can't pass the cap). */
export async function createSub(env, acctId, s, now, max = LIMITS.subsPerAccount) {
  const pre = await db(env).prepare('SELECT COUNT(*) AS n FROM alert_subs WHERE account_id = ?').bind(acctId).first('n');
  if (pre >= max) return { error: 'too_many' };
  const id = 'al_' + randomId(12);
  const r = await db(env).prepare(
    'INSERT OR IGNORE INTO alert_subs (id, account_id, lake, threshold, channels, quiet_start, quiet_end, paused, armed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)',
  ).bind(id, acctId, s.lake, s.threshold, s.channels.join(','), s.quiet ? s.quiet.start : null, s.quiet ? s.quiet.end : null, now, now).run();
  if (!r.meta.changes) return { error: 'exists' };
  const post = await db(env).prepare('SELECT COUNT(*) AS n FROM alert_subs WHERE account_id = ?').bind(acctId).first('n');
  if (post > max) {
    await db(env).prepare('DELETE FROM alert_subs WHERE id = ?').bind(id).run();
    return { error: 'too_many' };
  }
  return { row: await getSub(env, acctId, id) };
}

/** Patch threshold / channels / quiet / paused. A new threshold re-arms the subscription. */
export async function updateSub(env, acctId, subId, p, now) {
  const cur = await getSub(env, acctId, subId);
  if (!cur) return null;
  const threshold = p.threshold != null ? p.threshold : cur.threshold;
  const channels = p.channels ? p.channels.join(',') : cur.channels;
  const qs = p.quiet !== undefined ? (p.quiet ? p.quiet.start : null) : cur.quiet_start;
  const qe = p.quiet !== undefined ? (p.quiet ? p.quiet.end : null) : cur.quiet_end;
  const paused = p.paused != null ? (p.paused ? 1 : 0) : cur.paused;
  const armed = threshold !== cur.threshold ? 1 : cur.armed;
  await db(env).prepare('UPDATE alert_subs SET threshold = ?, channels = ?, quiet_start = ?, quiet_end = ?, paused = ?, armed = ?, updated_at = ? WHERE id = ? AND account_id = ?')
    .bind(threshold, channels, qs, qe, paused, armed, now, subId, acctId).run();
  return getSub(env, acctId, subId);
}

/** Delete one subscription (and its queued deliveries). Returns true when a row went. */
export async function deleteSub(env, acctId, subId) {
  const r = await db(env).prepare('DELETE FROM alert_subs WHERE id = ? AND account_id = ?').bind(subId, acctId).run();
  await db(env).prepare("DELETE FROM alert_deliveries WHERE sub_id = ? AND account_id = ? AND status = 'queued'").bind(subId, acctId).run();
  return r.meta.changes > 0;
}
/** "Stop all alerts": every subscription and queued delivery; push registrations are kept (none fire). */
export async function deleteAllSubs(env, acctId) {
  const r = await db(env).prepare('DELETE FROM alert_subs WHERE account_id = ?').bind(acctId).run();
  await db(env).prepare("DELETE FROM alert_deliveries WHERE account_id = ? AND status = 'queued'").bind(acctId).run();
  return r.meta.changes;
}

// ---------- account preferences ----------
export async function getPrefs(env, acctId) {
  return prefsFrom(await db(env).prepare('SELECT * FROM alert_prefs WHERE account_id = ?').bind(acctId).first());
}
/** {quiet, paused} from an alert_prefs row (null / no row = the defaults). */
export function prefsFrom(r) {
  return {
    quiet: r && r.quiet_start != null && r.quiet_end != null ? { start: r.quiet_start, end: r.quiet_end } : { start: QUIET_DEFAULT.start, end: QUIET_DEFAULT.end },
    paused: !!(r && r.paused),
  };
}
export async function savePrefs(env, acctId, p, now) {
  const cur = await getPrefs(env, acctId);
  const q = p.quiet !== undefined ? (p.quiet || { start: 0, end: 0 }) : cur.quiet; // null = no quiet hours (start == end)
  const paused = p.paused != null ? !!p.paused : cur.paused;
  await db(env).prepare('INSERT INTO alert_prefs (account_id, quiet_start, quiet_end, paused, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, paused = excluded.paused, updated_at = excluded.updated_at')
    .bind(acctId, q.start, q.end, paused ? 1 : 0, now).run();
  return getPrefs(env, acctId);
}
export const publicQuiet = (q) => (q && q.start !== q.end ? q : null);

// ---------- web push registrations ----------
export async function listPush(env, acctId) {
  return (await db(env).prepare('SELECT * FROM alert_push WHERE account_id = ?').bind(acctId).all()).results;
}
/** Register (or move to this account) one browser's push subscription. Oldest is dropped over the cap. */
export async function addPush(env, acctId, s, now, max = LIMITS.pushPerAccount) {
  await db(env).prepare('INSERT INTO alert_push (endpoint, account_id, p256dh, auth, created_at, fails) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(endpoint) DO UPDATE SET account_id = excluded.account_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at, fails = 0')
    .bind(s.endpoint, acctId, s.p256dh, s.auth, now).run();
  const rows = (await db(env).prepare('SELECT endpoint FROM alert_push WHERE account_id = ? ORDER BY created_at DESC').bind(acctId).all()).results;
  for (const r of rows.slice(max)) await db(env).prepare('DELETE FROM alert_push WHERE endpoint = ?').bind(r.endpoint).run();
  return rows.length > max ? max : rows.length;
}
export async function removePush(env, acctId, endpoint) {
  const r = await db(env).prepare('DELETE FROM alert_push WHERE endpoint = ? AND account_id = ?').bind(endpoint, acctId).run();
  return r.meta.changes > 0;
}

// ---------- write-route rate limits (per account, D1) ----------
/** Seconds to wait (0 = allowed). Records the event, re-checks after the write, undoes it when over. */
export async function retryAfter(env, kind, acctId, now) {
  const rules = LIMITS[kind];
  const over = async (strict) => {
    for (const { n, win } of rules) {
      const r = await db(env).prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM alert_rl WHERE account_id = ? AND kind = ? AND at > ?').bind(acctId, kind, now - win * 1000).first();
      if (r && (strict ? r.n > n : r.n >= n)) return Math.max(1, Math.ceil(((r.first || now) + win * 1000 - now) / 1000));
    }
    return 0;
  };
  const pre = await over(false);
  if (pre) return pre;
  const ins = await db(env).prepare('INSERT INTO alert_rl (account_id, kind, at) VALUES (?, ?, ?)').bind(acctId, kind, now).run();
  const post = await over(true);
  if (post) {
    await db(env).prepare('DELETE FROM alert_rl WHERE rowid = ?').bind(ins.meta.last_row_id).run();
    return post;
  }
  return 0;
}

/** Log a test send: it uses the same daily email / push quota as real alerts, but never a member's daily limit. */
export async function logTest(env, acctId, channel, row, now) {
  await db(env).prepare("INSERT INTO alert_deliveries (sub_id, account_id, lake, day, fired_day, score, channel, status, attempts, not_before, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', 1, ?, ?, ?)")
    .bind('test_' + randomId(12), acctId, row.lake, row.day, row.fired_day, row.score, 'test-' + channel, now, now, now).run();
}

// ---------- account deletion ----------
/** Remove every alert row of an account. Missing tables (migration not applied) are ignored. */
export async function purgeAlerts(env, acctId) {
  if (!db(env)) return;
  try {
    await db(env).batch([
      db(env).prepare('DELETE FROM alert_subs WHERE account_id = ?').bind(acctId),
      db(env).prepare('DELETE FROM alert_prefs WHERE account_id = ?').bind(acctId),
      db(env).prepare('DELETE FROM alert_push WHERE account_id = ?').bind(acctId),
      db(env).prepare('DELETE FROM alert_deliveries WHERE account_id = ?').bind(acctId),
      db(env).prepare('DELETE FROM alert_rl WHERE account_id = ?').bind(acctId),
    ]);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return;
    throw e;
  }
}
