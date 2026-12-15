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
//    When more lakes cross than the daily limit allows, the highest scores go first.
// 2. Delivery: queued rows due now (quiet hours push not_before to the end of the quiet period) are sent,
//    re-checking membership, pause, quiet hours, the global daily caps and the score itself at send time: the
//    message carries the score as it is now, and an alert whose lake has fallen back under the line while it
//    waited is dropped and re-armed, never sent.
//
// D1 budget: Cloudflare limits the queries one Worker invocation may make, so the crossing phase reads
// everything it needs in one query and both phases stop at LIMITS.firesPerRun / LIMITS.perRun. What is left
// stays armed or queued for the next run.
import { getAccount } from '../store.js';
import { sendEmail } from '../email.js';
import {
  alertsEnabled, alertsDb, memberBlock, targetDay, phxDate, phxAt, inQuiet, quietEndsAt, quietOf, HYSTERESIS, LIMITS, limitFrom,
  pushEnabled, emailEnabled, apnsEnabled, LAKE_NAMES, verdictFor,
} from './config.js';
import { fetchScores } from './scores.js';
import { parseChannels, prefsFrom, listPush } from './store.js';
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

/** Channels this subscription can use right now (flags + what the account has; `devices` = browsers with push
 *  on). An alert with nowhere to go stays armed instead of being used up. */
export function usableChannels(env, sub, acct, devices = 0) {
  return parseChannels(sub.channels).filter((c) =>
    (c === 'email' && emailEnabled(env) && !!(acct && acct.email)) ||
    (c === 'push' && pushEnabled(env) && devices > 0) ||
    (c === 'apns' && apnsEnabled(env)));
}

/** Account record for the run: {acct} or {error} (a storage hiccup is not "no longer a member"). Cached. */
async function accountFor(env, cache, id) {
  if (!cache.has(id)) cache.set(id, await getAccount(env, id).then((acct) => ({ acct }), () => ({ error: true })));
  return cache.get(id);
}

const CANDIDATES = 500; // per run; picked at random so held ones (lapsed, paused) can't crowd out the rest

/** Phase 1: find crossings and enqueue deliveries. */
export async function findCrossings(env, now, scored, day) {
  const db = alertsDb(env);
  const today = phxDate(now);
  const out = { fired: 0, rearmed: 0, held: 0 };
  const scores = Object.fromEntries(Object.entries(scored).map(([lake, s]) => [lake, s.score]));
  if (!Object.keys(scores).length) return out;
  const json = JSON.stringify(scores);
  const maxDay = limitFrom(env, 'ALERTS_MAX_PER_DAY', LIMITS.alertsPerDay);
  const maxFires = limitFrom(env, 'ALERTS_PER_RUN', LIMITS.firesPerRun);
  const [re, , sel] = await db.batch([
    db.prepare('UPDATE alert_subs SET armed = 1 FROM json_each(?) AS v WHERE alert_subs.lake = v.key AND armed = 0 AND v.value <= threshold - ?').bind(json, HYSTERESIS),
    db.prepare('UPDATE alert_subs SET last_score = v.value FROM json_each(?) AS v WHERE alert_subs.lake = v.key AND last_score IS NOT v.value').bind(json),
    // One row per armed subscription over its line that has not alerted about this day yet.
    db.prepare(`SELECT s.*, v.value AS score_now, p.account_id AS p_row, p.quiet_start AS p_qs, p.quiet_end AS p_qe, p.paused AS p_paused,
        (SELECT COUNT(*) FROM alert_push d WHERE d.account_id = s.account_id) AS devices,
        (SELECT COUNT(DISTINCT x.sub_id || ' ' || x.day) FROM alert_deliveries x WHERE x.account_id = s.account_id AND x.fired_day = ? AND x.channel NOT LIKE 'test%') AS fired_today
      FROM json_each(?) AS v JOIN alert_subs s ON s.lake = v.key LEFT JOIN alert_prefs p ON p.account_id = s.account_id
      WHERE s.armed = 1 AND s.paused = 0 AND s.threshold <= v.value
        AND NOT EXISTS (SELECT 1 FROM alert_deliveries y WHERE y.sub_id = s.id AND y.day = ?)
      ORDER BY RANDOM() LIMIT ${CANDIDATES}`).bind(today, json, day),
  ]);
  out.rearmed = re.meta.changes || 0;
  const cands = sel.results.sort((a, b) => b.score_now - a.score_now || a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const accts = new Map(), extra = new Map(); // extra: alerts this run added per account
  for (const sub of cands) {
    if (out.fired >= maxFires) break; // still armed: the next run takes them
    const { acct } = await accountFor(env, accts, sub.account_id);
    if (memberBlock(env, acct, now)) { out.held++; continue; } // stays armed: fires once they are a member again
    const pf = prefsFrom(sub.p_row ? { quiet_start: sub.p_qs, quiet_end: sub.p_qe, paused: sub.p_paused } : null);
    if (pf.paused) { out.held++; continue; }
    if (sub.fired_today + (extra.get(sub.account_id) || 0) >= maxDay) { out.held++; continue; }
    const chans = usableChannels(env, sub, acct, sub.devices);
    if (!chans.length) { out.held++; continue; }
    const q = quietOf(sub, pf);
    const notBefore = quietEndsAt(now, q.start, q.end);
    // One transaction: the rows go in only while the subscription is still armed, and the same transaction
    // disarms it. Overlapping runs can't both queue it, and a crash can't disarm it without queueing.
    const res = await db.batch([
      ...chans.map((c) => db.prepare(
        "INSERT OR IGNORE INTO alert_deliveries (sub_id, account_id, lake, day, fired_day, score, channel, status, not_before, created_at) SELECT id, account_id, lake, ?, ?, ?, ?, 'queued', ?, ? FROM alert_subs WHERE id = ? AND armed = 1 AND paused = 0",
      ).bind(day, today, sub.score_now, c, notBefore, now, sub.id)),
      db.prepare('UPDATE alert_subs SET armed = 0, last_fired_day = ? WHERE id = ? AND armed = 1 AND paused = 0').bind(day, sub.id),
    ]);
    if (!res[res.length - 1].meta.changes) continue;
    extra.set(sub.account_id, (extra.get(sub.account_id) || 0) + 1);
    out.fired++;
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
  const unsubLake = sub ? unsubUrl(env, await signUnsub(env, sub.id, row.account_id)) : null; // null = a test send
  const unsubAll = unsubUrl(env, await signUnsub(env, 'all', row.account_id));
  msg.unsubscribe = unsubLake || unsubAll;
  return { msg, lakeName, unsubLake, unsubAll, manage: `${site}/paid/pass.html#alerts` };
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

/** Alerts sent today on one channel, test sends included (they use the same email quota). */
export async function sentToday(env, channel, now) {
  return alertsDb(env).prepare("SELECT COUNT(*) AS n FROM alert_deliveries WHERE status = 'sent' AND channel IN (?, ?) AND sent_at >= ?")
    .bind(channel, 'test-' + channel, phxAt(now, 0)).first('n');
}
export const channelCaps = (env) => ({ email: limitFrom(env, 'ALERTS_EMAIL_DAILY_CAP', LIMITS.emailPerDay), push: limitFrom(env, 'ALERTS_PUSH_DAILY_CAP', LIMITS.pushPerDay) });

/** Re-arm a subscription whose alert ended without reaching anyone (nothing sent or still pending for that
 *  day on any channel), so being paused, a mail outage or a day that ran out doesn't use the alert up. */
const rearmUnheard = (db, row) => db.prepare("UPDATE alert_subs SET armed = 1 WHERE id = ? AND armed = 0 AND NOT EXISTS (SELECT 1 FROM alert_deliveries WHERE sub_id = ? AND day = ? AND id != ? AND status IN ('sent', 'sending', 'queued'))")
  .bind(row.sub_id, row.sub_id, row.day, row.id);

/** End a delivery that did not go out: expired, skipped or failed. Its row keeps that day from firing again. */
async function giveUp(env, row, status, detail, now, attempt = false) {
  await setStatus(env, row.id, status, detail, now, { attempt });
  await rearmUnheard(alertsDb(env), row).run();
}
/** The lake fell back under the line before this alert went out: forget it, row included, so a real crossing
 *  later the same day can still alert. */
async function dropFallen(env, row) {
  const db = alertsDb(env);
  await db.batch([rearmUnheard(db, row), db.prepare('DELETE FROM alert_deliveries WHERE id = ?').bind(row.id)]);
}

/** Phase 2: deliver what is due. */
export async function deliverQueued(env, now, s, scored = {}, scoredDay = null) {
  const db = alertsDb(env);
  const today = phxDate(now);
  const out = { sent: 0, skipped: 0, retried: 0, failed: 0, deferred: 0, expired: 0, dropped: 0 };
  // A run that died mid-send leaves 'sending' rows: they go back to the queue once their lease ends.
  await db.prepare("UPDATE alert_deliveries SET status = 'queued' WHERE status = 'sending' AND not_before <= ?").bind(now).run();
  const rows = (await db.prepare("SELECT * FROM alert_deliveries WHERE status = 'queued' AND not_before <= ? ORDER BY id LIMIT ?").bind(now, limitFrom(env, 'ALERTS_PER_RUN', LIMITS.perRun)).all()).results;
  const caps = channelCaps(env);
  const used = {};
  for (const c of rows.length ? Object.keys(caps) : []) used[c] = await sentToday(env, c, now);
  const accts = new Map();
  for (const row of rows) {
    // Claim the row first (a 10-minute lease): an overlapping run that read the same row skips it.
    const [claim, cur] = await db.batch([
      db.prepare("UPDATE alert_deliveries SET status = 'sending', not_before = ? WHERE id = ? AND status = 'queued'").bind(now + LEASE_MS, row.id),
      db.prepare('SELECT s.*, p.account_id AS p_row, p.quiet_start AS p_qs, p.quiet_end AS p_qe, p.paused AS p_paused FROM alert_subs s LEFT JOIN alert_prefs p ON p.account_id = s.account_id WHERE s.id = ? AND s.account_id = ?').bind(row.sub_id, row.account_id),
    ]);
    if (!claim.meta.changes) continue;
    const sub = cur.results[0];
    if (row.day < today) { await giveUp(env, row, 'expired', 'day_passed', now); out.expired++; continue; }
    if (!sub) { await setStatus(env, row.id, 'skipped', 'unsubscribed', now); out.skipped++; continue; }
    const { acct, error } = await accountFor(env, accts, row.account_id);
    if (error) { await setStatus(env, row.id, 'queued', 'account_error', now, { notBefore: now + RETRY_MS }); out.deferred++; continue; }
    if (memberBlock(env, acct, now)) { await giveUp(env, row, 'skipped', 'not_member', now); out.skipped++; continue; }
    const pf = prefsFrom(sub.p_row ? { quiet_start: sub.p_qs, quiet_end: sub.p_qe, paused: sub.p_paused } : null);
    if (pf.paused || sub.paused) { await giveUp(env, row, 'skipped', 'paused', now); out.skipped++; continue; }
    if (!parseChannels(sub.channels).includes(row.channel)) { await giveUp(env, row, 'skipped', 'channel_off', now); out.skipped++; continue; }
    const q = quietOf(sub, pf);
    if (inQuiet(now, q.start, q.end)) { await setStatus(env, row.id, 'queued', 'quiet', now, { notBefore: quietEndsAt(now, q.start, q.end) }); out.deferred++; continue; }
    // The score now (no fresh score for that day: the one that fired). It may have moved while this waited.
    const sc = row.day === scoredDay && scored[row.lake] ? scored[row.lake] : {};
    const score = Number.isFinite(sc.score) ? sc.score : row.score;
    if (score < sub.threshold) { await dropFallen(env, row); out.dropped++; continue; }
    if (row.channel in caps && used[row.channel] >= caps[row.channel]) { await setStatus(env, row.id, 'queued', 'daily_cap', now, { notBefore: phxAt(now, 0, 1) }); out.deferred++; continue; }
    let r;
    try {
      const built = await buildMessage(env, { ...row, score }, sub, { verdict: sc.verdict, best: sc.best, today });
      r = await sendOn(env, s, row.channel, acct, built, now);
    } catch (e) { r = { retry: 'send_error' }; } // one bad row must not stop everyone behind it
    if (r.ok) { await setStatus(env, row.id, 'sent', null, now, { attempt: true }); used[row.channel] = (used[row.channel] || 0) + 1; out.sent++; }
    else if (r.skip) { await giveUp(env, row, 'skipped', r.skip, now, true); out.skipped++; }
    else if (row.attempts + 1 >= LIMITS.attempts) { await giveUp(env, row, 'failed', r.retry, now, true); out.failed++; }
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
