// The alert evaluator: finds lakes that "turned on" and delivers the alerts (docs/SOCIAL-ALERTS.md).
//
// runAlerts(env, nowMs, opts) runs from the Worker's existing hourly cron (scheduled() in src/index.js,
// only while SOCIAL_ALERTS = "on") and from POST /alerts/run (guarded by the ALERTS_CRON_SECRET secret).
// Everything outside D1 is injectable through opts, so tests never reach the network:
//   opts.fetch   fetch for the score file, Resend and push services (default env.__fetch || fetch)
//   opts.scores  async (day) => {lakes: {key: {score, verdict, name, best}}} | {error}   (score provider)
//   opts.push    async (env, sub, message, nowMs, fetch) => {ok, status, gone}          (web push sender)
//   opts.email   async (env, mail) => any (throws on failure)                           (email sender)
//   opts.apns    async (env, device, message, nowMs, fetch) => {ok, unavailable}       (APNs stub)
//
// 1. Crossing: for the target day (today; from 3 PM Arizona, tomorrow) and each lake with a fresh score,
//    a subscription fires when it is armed and score >= threshold. Firing disarms it (hysteresis): it
//    re-arms only once the score falls to threshold - HYSTERESIS, so a lake hovering around the line
//    alerts once per real crossing. Queue rows are unique per (subscription, day, channel): the same day
//    can never alert twice even if two runs overlap.
// 2. Delivery: queued rows due now (quiet hours push not_before to the end of the quiet period) are sent,
//    re-checking membership, pause, quiet hours and the global daily caps at send time.
import { getAccount } from '../store.js';
import { sendEmail } from '../email.js';
import {
  alertsEnabled, alertsDb, memberBlock, targetDay, phxDate, phxAt, inQuiet, quietEndsAt, HYSTERESIS, LIMITS, limitFrom,
  pushEnabled, emailEnabled, apnsEnabled, LAKE_NAMES, verdictFor,
} from './config.js';
import { fetchScores } from './scores.js';
import { parseChannels, getPrefs, listPush } from './store.js';
import { sendWebPush } from './webpush.js';
import { sendApns, apnsDevices } from './apns.js';
import { alertMessage, alertEmail } from './email.js';
import { signUnsub, unsubUrl } from './tokens.js';

const KEEP_DAYS = 30;
const RETRY_MS = 15 * 60e3;
const LEASE_MS = 10 * 60e3;

function senders(env, opts) {
  const fx = opts.fetch || env.__fetch || fetch;
  return {
    fx,
    scores: opts.scores || ((day, now) => fetchScores(env, day, now, fx)),
    // env.__alertsPush / env.__alertsEmail: test-only injection points (never set in wrangler.toml).
    push: opts.push || env.__alertsPush || sendWebPush,
    email: opts.email || env.__alertsEmail || ((e, mail) => sendEmail(e, mail, fx)),
    apns: opts.apns || sendApns,
  };
}

/** Channels this subscription can use right now (flags + what the account has). */
export function usableChannels(env, sub, acct) {
  return parseChannels(sub.channels).filter((c) =>
    (c === 'email' && emailEnabled(env) && !!(acct && acct.email)) ||
    (c === 'push' && pushEnabled(env)) ||
    (c === 'apns' && apnsEnabled(env)));
}

/** Count of today's alerts for an account (distinct subscriptions fired today; tests excluded). */
async function firedToday(env, acctId, today) {
  return alertsDb(env).prepare("SELECT COUNT(DISTINCT sub_id) AS n FROM alert_deliveries WHERE account_id = ? AND fired_day = ? AND channel NOT LIKE 'test%'")
    .bind(acctId, today).first('n');
}

/** Phase 1: find crossings and enqueue deliveries. */
export async function findCrossings(env, now, scored, day) {
  const db = alertsDb(env);
  const today = phxDate(now);
  const out = { fired: 0, rearmed: 0, held: 0 };
  const accts = new Map(), prefs = new Map(), counts = new Map();
  const maxDay = limitFrom(env, 'ALERTS_MAX_PER_DAY', LIMITS.alertsPerDay);
  for (const [lake, s] of Object.entries(scored)) {
    const re = await db.prepare('UPDATE alert_subs SET armed = 1 WHERE lake = ? AND armed = 0 AND ? <= threshold - ?').bind(lake, s.score, HYSTERESIS).run();
    out.rearmed += re.meta.changes || 0;
    await db.prepare('UPDATE alert_subs SET last_score = ? WHERE lake = ?').bind(s.score, lake).run();
    const cands = (await db.prepare('SELECT * FROM alert_subs WHERE lake = ? AND armed = 1 AND paused = 0 AND threshold <= ? ORDER BY created_at LIMIT 2000').bind(lake, s.score).all()).results;
    for (const sub of cands) {
      if (!accts.has(sub.account_id)) accts.set(sub.account_id, await getAccount(env, sub.account_id).catch(() => null));
      const acct = accts.get(sub.account_id);
      if (memberBlock(env, acct, now)) { out.held++; continue; } // stays armed: fires once they are a member again
      if (!prefs.has(sub.account_id)) prefs.set(sub.account_id, await getPrefs(env, sub.account_id));
      const pf = prefs.get(sub.account_id);
      if (pf.paused) { out.held++; continue; }
      if (!counts.has(sub.account_id)) counts.set(sub.account_id, await firedToday(env, sub.account_id, today));
      if (counts.get(sub.account_id) >= maxDay) { out.held++; continue; }
      const chans = usableChannels(env, sub, acct);
      if (!chans.length) { out.held++; continue; }
      // Disarm first; only the run that flips it enqueues (overlapping runs can't double-send).
      const flip = await db.prepare('UPDATE alert_subs SET armed = 0, last_fired_day = ? WHERE id = ? AND armed = 1').bind(day, sub.id).run();
      if (!flip.meta.changes) continue;
      const q = sub.quiet_start != null && sub.quiet_end != null ? { start: sub.quiet_start, end: sub.quiet_end } : pf.quiet;
      const notBefore = quietEndsAt(now, q.start, q.end);
      await db.batch(chans.map((c) => db.prepare(
        'INSERT OR IGNORE INTO alert_deliveries (sub_id, account_id, lake, day, fired_day, score, channel, status, not_before, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'queued\', ?, ?)',
      ).bind(sub.id, sub.account_id, lake, day, today, s.score, c, notBefore, now)));
      counts.set(sub.account_id, counts.get(sub.account_id) + 1);
      out.fired++;
    }
  }
  return out;
}

async function setStatus(env, id, status, detail, now, extra = {}) {
  await alertsDb(env).prepare('UPDATE alert_deliveries SET status = ?, detail = ?, attempts = attempts + ?, sent_at = ?, not_before = COALESCE(?, not_before) WHERE id = ?')
    .bind(status, detail, extra.attempt ? 1 : 0, status === 'sent' ? now : null, extra.notBefore || null, id).run();
}

/** Links + message for one delivery. */
export async function buildMessage(env, row, sub, extra = {}) {
  const site = env.SITE_ORIGIN || 'https://b4u.fish';
  const lakeName = LAKE_NAMES[row.lake] || row.lake;
  const msg = alertMessage({
    lakeName, score: row.score, verdict: extra.verdict || verdictFor(row.score), best: extra.best || '', day: row.day,
    today: extra.today || row.fired_day, threshold: sub ? sub.threshold : row.score, site, lake: row.lake, test: !!extra.test,
  });
  const unsubLake = sub ? unsubUrl(env, await signUnsub(env, sub.id, row.account_id)) : null;
  const unsubAll = unsubUrl(env, await signUnsub(env, 'all', row.account_id));
  msg.unsubscribe = unsubLake || unsubAll;
  return { msg, lakeName, unsubLake: unsubLake || unsubAll, unsubAll, manage: `${site}/paid/pass.html#alerts` };
}

/** Send one message on one channel. {ok} | {skip: reason} | {retry: reason}. */
export async function sendOn(env, s, channel, acct, built, now) {
  const { msg } = built;
  if (channel === 'email') {
    if (!acct.email) return { skip: 'no_email' };
    try {
      await s.email(env, { to: acct.email, ...alertEmail(built) });
      return { ok: true };
    } catch (e) { return { retry: 'email_error' }; }
  }
  if (channel === 'push') {
    const subs = await listPush(env, acct.id);
    if (!subs.length) return { skip: 'no_device' };
    let ok = false, gone = 0;
    for (const p of subs) {
      const r = await s.push(env, p, msg, now, s.fx).catch(() => ({ ok: false }));
      if (r.ok) { ok = true; await alertsDb(env).prepare('UPDATE alert_push SET last_ok_at = ?, fails = 0 WHERE endpoint = ?').bind(now, p.endpoint).run(); }
      else if (r.gone) { gone++; await alertsDb(env).prepare('DELETE FROM alert_push WHERE endpoint = ?').bind(p.endpoint).run(); }
      else await alertsDb(env).prepare('UPDATE alert_push SET fails = fails + 1 WHERE endpoint = ?').bind(p.endpoint).run();
    }
    if (ok) return { ok: true };
    return gone === subs.length ? { skip: 'no_device' } : { retry: 'push_error' };
  }
  if (channel === 'apns') {
    const devs = await apnsDevices(env, acct.id);
    for (const d of devs) { const r = await s.apns(env, d, msg, now, s.fx).catch(() => ({ ok: false })); if (r.ok) return { ok: true }; }
    return { skip: 'apns_unavailable' };
  }
  return { skip: 'bad_channel' };
}

/** Phase 2: deliver what is due. */
export async function deliverQueued(env, now, s, scored = {}, scoredDay = null) {
  const db = alertsDb(env);
  const today = phxDate(now);
  const out = { sent: 0, skipped: 0, retried: 0, failed: 0, deferred: 0, expired: 0 };
  // A run that died mid-send leaves 'sending' rows: they go back to the queue once their lease ends.
  await db.prepare("UPDATE alert_deliveries SET status = 'queued' WHERE status = 'sending' AND not_before <= ?").bind(now).run();
  const rows = (await db.prepare("SELECT * FROM alert_deliveries WHERE status = 'queued' AND not_before <= ? ORDER BY id LIMIT ?").bind(now, limitFrom(env, 'ALERTS_PER_RUN', LIMITS.perRun)).all()).results;
  const caps = { email: limitFrom(env, 'ALERTS_EMAIL_DAILY_CAP', LIMITS.emailPerDay), push: limitFrom(env, 'ALERTS_PUSH_DAILY_CAP', LIMITS.pushPerDay) };
  const dayStart = phxAt(now, 0);
  const used = {};
  for (const c of ['email', 'push']) used[c] = await db.prepare("SELECT COUNT(*) AS n FROM alert_deliveries WHERE status = 'sent' AND channel = ? AND sent_at >= ?").bind(c, dayStart).first('n');
  const accts = new Map(), prefs = new Map();
  for (const row of rows) {
    // Claim the row first (a 10-minute lease): an overlapping run that read the same row skips it.
    const claim = await db.prepare("UPDATE alert_deliveries SET status = 'sending', not_before = ? WHERE id = ? AND status = 'queued'").bind(now + LEASE_MS, row.id).run();
    if (!claim.meta.changes) continue;
    if (row.day < today) { await setStatus(env, row.id, 'expired', 'day_passed', now); out.expired++; continue; }
    const sub = await db.prepare('SELECT * FROM alert_subs WHERE id = ? AND account_id = ?').bind(row.sub_id, row.account_id).first();
    if (!sub) { await setStatus(env, row.id, 'skipped', 'unsubscribed', now); out.skipped++; continue; }
    if (!accts.has(row.account_id)) accts.set(row.account_id, await getAccount(env, row.account_id).catch(() => null));
    const acct = accts.get(row.account_id);
    if (memberBlock(env, acct, now)) { await setStatus(env, row.id, 'skipped', 'not_member', now); out.skipped++; continue; }
    if (!prefs.has(row.account_id)) prefs.set(row.account_id, await getPrefs(env, row.account_id));
    const pf = prefs.get(row.account_id);
    if (pf.paused || sub.paused) { await setStatus(env, row.id, 'skipped', 'paused', now); out.skipped++; continue; }
    if (!parseChannels(sub.channels).includes(row.channel)) { await setStatus(env, row.id, 'skipped', 'channel_off', now); out.skipped++; continue; }
    const q = sub.quiet_start != null && sub.quiet_end != null ? { start: sub.quiet_start, end: sub.quiet_end } : pf.quiet;
    if (inQuiet(now, q.start, q.end)) { await setStatus(env, row.id, 'queued', 'quiet', now, { notBefore: quietEndsAt(now, q.start, q.end) }); out.deferred++; continue; }
    if (row.channel in caps && used[row.channel] >= caps[row.channel]) { await setStatus(env, row.id, 'queued', 'daily_cap', now, { notBefore: phxAt(now, 0, 1) }); out.deferred++; continue; }
    const sc = row.day === scoredDay && scored[row.lake] ? scored[row.lake] : {};
    const built = await buildMessage(env, row, sub, { verdict: sc.verdict, best: sc.best, today });
    const r = await sendOn(env, s, row.channel, acct, built, now);
    if (r.ok) { await setStatus(env, row.id, 'sent', null, now, { attempt: true }); used[row.channel] = (used[row.channel] || 0) + 1; out.sent++; }
    else if (r.skip) { await setStatus(env, row.id, 'skipped', r.skip, now, { attempt: true }); out.skipped++; }
    else if (row.attempts + 1 >= LIMITS.attempts) { await setStatus(env, row.id, 'failed', r.retry, now, { attempt: true }); out.failed++; }
    else { await setStatus(env, row.id, 'queued', r.retry, now, { attempt: true, notBefore: now + RETRY_MS * (row.attempts + 1) }); out.retried++; }
  }
  return out;
}

/** The whole run. Returns a summary (no personal data) for logs and the internal route. */
export async function runAlerts(env, now, opts = {}) {
  if (!alertsEnabled(env) || !alertsDb(env)) return { skipped: 'off' };
  const s = senders(env, opts);
  const day = targetDay(now);
  let scored = {}, scoreError = null;
  try {
    const r = await s.scores(day, now);
    if (r && r.error) scoreError = r.error; else scored = (r && r.lakes) || {};
  } catch (e) { scoreError = 'fetch_failed'; }
  const crossings = scoreError ? { fired: 0, rearmed: 0, held: 0 } : await findCrossings(env, now, scored, day);
  const delivery = await deliverQueued(env, now, s, scored, day);
  const db = alertsDb(env);
  await db.prepare('DELETE FROM alert_deliveries WHERE created_at < ?').bind(now - KEEP_DAYS * 864e5).run();
  await db.prepare('DELETE FROM alert_rl WHERE at < ?').bind(now - 864e5).run();
  return { day, lakes_scored: Object.keys(scored).length, score_error: scoreError, ...crossings, ...delivery };
}
