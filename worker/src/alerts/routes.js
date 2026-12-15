// /alerts/* HTTP routes (docs/SOCIAL-ALERTS.md). Called from src/index.js with its json/body helpers.
// Flag OFF (SOCIAL_ALERTS != "on"): every /alerts/* path answers 404 not_found before anything else runs.
//
// Signed in (web pass token or app session token, the same resolver as chat: chat/auth.js chatPrincipal,
// which also does the two-device check):
//   GET  /alerts/me                          everything the UI needs (subscriptions, prefs, push, limits)
//   POST /alerts/subscriptions               {lake, threshold?, channels?, quiet?}  create (one per lake)
//   POST /alerts/subscriptions/<id>          {threshold?, channels?, quiet?, paused?} update
//   POST /alerts/subscriptions/<id>/delete   delete
//   POST /alerts/prefs                       {quiet?: {start, end} | null, paused?: bool}
//   POST /alerts/push/subscribe              {subscription: PushSubscription JSON}
//   POST /alerts/push/unsubscribe            {endpoint}
//   POST /alerts/unsubscribe-all             delete every subscription
//   POST /alerts/test                        {channel: 'email'|'push'} send a sample now (3 per hour)
// No sign-in:
//   GET  /alerts/unsubscribe?t=<token>       page with a Confirm button (email scanners can't act on a GET)
//   POST /alerts/unsubscribe?t=<token>       does it (RFC 8058 one-click: mail apps POST here)
// Internal:
//   POST /alerts/run   Authorization: Bearer <ALERTS_CRON_SECRET>   runs the evaluator (404 when unset)
// Only GET and POST are used (the Worker's CORS answer allows exactly those).
import { safeEqual } from '../crypto.js';
import { chatPrincipal } from '../chat/auth.js';
import {
  alertsEnabled, alertsDb, memberBlock, validLake, validThreshold, validMinutes, pushEnabled, emailEnabled, apnsEnabled,
  THRESHOLD_DEFAULT, THRESHOLD_MIN, THRESHOLD_MAX, PRESETS, LIMITS, limitFrom, ALERT_LAKES, LAKE_NAMES, CHANNELS, HYSTERESIS,
  phxDate, targetDay, awakeMinutes, MIN_AWAKE,
} from './config.js';
import * as St from './store.js';
import { verifyUnsub } from './tokens.js';
import { runAlerts, buildMessage, sendOn, sentToday, channelCaps } from './evaluate.js';
import { sendWebPush, cleanPushSub } from './webpush.js';
import { sendEmail } from '../email.js';

const STATUS = {
  not_found: 404, signin: 401, device_removed: 401, pass_required: 402, paid_only: 403, not_allowed: 403,
  bad_request: 400, bad_lake: 400, bad_threshold: 400, bad_channels: 400, bad_quiet: 400, bad_subscription: 400,
  push_unavailable: 409, exists: 409, too_many: 409, rate_limited: 429, alerts_unavailable: 503,
};
const MESSAGES = {
  pass_required: 'Lake alerts come with the web pass or the B4UFish app subscription.',
  paid_only: 'Lake alerts start when your pass does.',
  too_many: `You can have up to ${LIMITS.subsPerAccount} lake alerts.`,
  bad_quiet: 'Quiet hours have to leave at least an hour a day for alerts to arrive.',
  exists: 'You already have an alert for this lake.',
  push_unavailable: 'Browser notifications are not available yet. Email works.',
  rate_limited: 'Slow down a little. Try again in a moment.',
};
const fail = (error, extra = {}) => ({ status: STATUS[error] || 400, body: { error, ...(MESSAGES[error] ? { message: MESSAGES[error] } : {}), ...extra } });

/** Clean {channels} input: array of known channels, each enabled; null = invalid. */
function cleanChannels(env, v) {
  if (!Array.isArray(v) || !v.length || v.length > CHANNELS.length) return null;
  const out = [...new Set(v)];
  if (!out.every((c) => CHANNELS.includes(c))) return null;
  return out;
}
/** {start, end} in minutes, or null. start == end means "no quiet hours" and is kept as written: on one alert
 *  it differs from null (= follow the account's quiet hours). */
function cleanQuiet(v) {
  if (v === null) return { ok: true, value: null };
  if (!v || typeof v !== 'object' || !validMinutes(v.start) || !validMinutes(v.end) || awakeMinutes(v) < MIN_AWAKE) return { ok: false };
  return { ok: true, value: { start: v.start, end: v.end } };
}

async function meView(env, acct, now) {
  const [subs, prefs, push] = await Promise.all([St.listSubs(env, acct.id), St.getPrefs(env, acct.id), St.listPush(env, acct.id)]);
  const block = memberBlock(env, acct, now);
  return {
    subscriptions: subs.map(St.renderSub),
    prefs: { quiet: St.publicQuiet(prefs.quiet), paused: prefs.paused },
    can_subscribe: !block, blocked_reason: block,
    channels: {
      email: emailEnabled(env) && !!acct.email,
      push: pushEnabled(env), apns: apnsEnabled(env),
    },
    push: { vapid_public_key: pushEnabled(env) ? env.VAPID_PUBLIC_KEY : null, devices: push.length },
    lakes: ALERT_LAKES.map((k) => ({ key: k, name: LAKE_NAMES[k] || k })),
    presets: PRESETS, threshold: { min: THRESHOLD_MIN, max: THRESHOLD_MAX, default: THRESHOLD_DEFAULT, hysteresis: HYSTERESIS },
    limits: { max_subscriptions: LIMITS.subsPerAccount, alerts_per_day: limitFrom(env, 'ALERTS_MAX_PER_DAY', LIMITS.alertsPerDay) },
  };
}

// ---------- unsubscribe page (no sign-in) ----------
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const escH = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function page(status, title, inner) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${escH(title)} | b4u.fish</title><style>` +
    `body{margin:0;background:#0a1420;color:#e8eef4;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}` +
    `main{max-width:480px;margin:12vh auto;padding:24px}h1{font-size:22px;margin:0 0 12px}p{color:#b8c4cf}` +
    `button{font:inherit;font-weight:600;background:#f5b44c;color:#0a1420;border:0;border-radius:10px;padding:12px 20px;min-height:44px;cursor:pointer}` +
    `button:focus-visible,a:focus-visible{outline:3px solid #fff;outline-offset:2px}a{color:#f5b44c}</style></head>` +
    `<body><main><p style="letter-spacing:.08em;text-transform:uppercase;font-size:12px">b4u.fish lake alerts</p><h1>${escH(title)}</h1>${inner}</main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': PAGE_CSP, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
}

async function unsubscribe(env, req, url, now) {
  let tok = url.searchParams.get('t');
  const site = env.SITE_ORIGIN || 'https://b4u.fish';
  const v = await verifyUnsub(env, tok);
  if (!v) return page(400, 'This link does not work', `<p>It may have been cut off. You can manage alerts on <a href="${escH(site)}/paid/pass.html#alerts">your web pass page</a>.</p>`);
  const what = v.scope === 'all' ? 'every b4u.fish lake alert' : 'alerts for this lake';
  if (req.method === 'GET') {
    let lake = '';
    if (v.scope !== 'all') {
      const sub = await alertsDb(env).prepare('SELECT lake FROM alert_subs WHERE id = ? AND account_id = ?').bind(v.scope, v.account).first();
      if (!sub) return page(200, 'Already stopped', `<p>This alert is already off. <a href="${escH(site)}/paid/pass.html#alerts">Manage alerts</a></p>`);
      lake = LAKE_NAMES[sub.lake] || sub.lake;
    }
    return page(200, v.scope === 'all' ? 'Stop all lake alerts?' : `Stop alerts for ${lake}?`,
      `<form method="post" action="/alerts/unsubscribe?t=${encodeURIComponent(tok)}"><p>This stops ${escH(what)}. You can turn them on again any time.</p>` +
      `<button type="submit">Stop alerts</button></form>`);
  }
  if (v.scope === 'all') await St.deleteAllSubs(env, v.account);
  else await St.deleteSub(env, v.account, v.scope);
  return page(200, 'Alerts stopped', `<p>Done: no more ${escH(what)}. <a href="${escH(site)}/paid/pass.html#alerts">Manage alerts</a></p>`);
}

export async function alertsRoute(env, req, p, url, h) {
  const { json, body } = h;
  const now = h.now;
  const send = (r) => json(env, req, r.status, r.body, r.body.retry_after ? { 'Retry-After': String(r.body.retry_after) } : {});
  const ok = (b) => json(env, req, 200, b);
  if (!alertsEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (!alertsDb(env)) return send(fail('alerts_unavailable'));

  if (p === '/alerts/unsubscribe' && (req.method === 'GET' || req.method === 'POST')) return unsubscribe(env, req, url, now);
  if (p === '/alerts/run' && req.method === 'POST') {
    const want = env.ALERTS_CRON_SECRET;
    const got = (/^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '') || [])[1];
    if (!want || !got || !safeEqual(got, want)) return json(env, req, 404, { error: 'not_found' });
    return ok(await runAlerts(env, now, { fetch: h.fx }));
  }

  const SUB_PATH = /^\/alerts\/subscriptions\/(al_[A-Za-z0-9_-]{16})(\/delete)?$/;
  const m = SUB_PATH.exec(p);
  const known = (req.method === 'GET' && p === '/alerts/me') || (req.method === 'POST' && (m || [
    '/alerts/subscriptions', '/alerts/prefs', '/alerts/push/subscribe', '/alerts/push/unsubscribe', '/alerts/unsubscribe-all', '/alerts/test',
  ].includes(p)));
  if (!known) return json(env, req, 404, { error: 'not_found' });

  const who = await chatPrincipal(env, req, now);
  if (who.error) return send(fail(who.error));
  const acct = who.acct;
  if (req.method === 'GET') return ok(await meView(env, acct, now));

  const block = memberBlock(env, acct, now);
  // Turning things OFF always works, member or not, and is never rate limited: delete, stop all, pause (one
  // or all), remove a browser.
  const b = await body(req);
  const pauseOnly = (p === '/alerts/prefs' || (m && !m[2])) && b.paused === true && Object.keys(b).length === 1;
  const off = (m && m[2]) || p === '/alerts/unsubscribe-all' || p === '/alerts/push/unsubscribe' || pauseOnly;
  if (block && !off) return send(fail(block));
  const wait = off ? 0 : await St.retryAfter(env, p === '/alerts/test' ? 'test' : 'writes', acct.id, now);
  if (wait) return send(fail('rate_limited', { retry_after: wait }));

  if (p === '/alerts/subscriptions') {
    if (!validLake(b.lake)) return send(fail('bad_lake'));
    const threshold = b.threshold === undefined ? THRESHOLD_DEFAULT : b.threshold;
    if (!validThreshold(threshold)) return send(fail('bad_threshold'));
    const channels = b.channels === undefined ? ['email'] : cleanChannels(env, b.channels);
    if (!channels) return send(fail('bad_channels'));
    if (channels.includes('push') && !pushEnabled(env)) return send(fail('push_unavailable'));
    if (channels.includes('apns') && !apnsEnabled(env)) return send(fail('bad_channels'));
    const q = b.quiet === undefined ? { ok: true, value: undefined } : cleanQuiet(b.quiet);
    if (!q.ok) return send(fail('bad_quiet'));
    const r = await St.createSub(env, acct.id, { lake: b.lake, threshold, channels, quiet: q.value || null }, now);
    if (r.error) return send(fail(r.error));
    return ok({ subscription: St.renderSub(r.row) });
  }
  if (m && m[2]) {
    if (!(await St.deleteSub(env, acct.id, m[1]))) return send(fail('not_found'));
    return ok({ deleted: true });
  }
  if (m) {
    const patch = {};
    if (b.threshold !== undefined) { if (!validThreshold(b.threshold)) return send(fail('bad_threshold')); patch.threshold = b.threshold; }
    if (b.channels !== undefined) {
      const c = cleanChannels(env, b.channels);
      if (!c) return send(fail('bad_channels'));
      if (c.includes('push') && !pushEnabled(env)) return send(fail('push_unavailable'));
      if (c.includes('apns') && !apnsEnabled(env)) return send(fail('bad_channels'));
      patch.channels = c;
    }
    if (b.quiet !== undefined) { const q = cleanQuiet(b.quiet); if (!q.ok) return send(fail('bad_quiet')); patch.quiet = q.value; }
    if (b.paused !== undefined) { if (typeof b.paused !== 'boolean') return send(fail('bad_request')); patch.paused = b.paused; }
    const row = await St.updateSub(env, acct.id, m[1], patch, now);
    if (!row) return send(fail('not_found'));
    return ok({ subscription: St.renderSub(row) });
  }
  if (p === '/alerts/prefs') {
    const patch = {};
    if (b.quiet !== undefined) { const q = cleanQuiet(b.quiet); if (!q.ok) return send(fail('bad_quiet')); patch.quiet = q.value; }
    if (b.paused !== undefined) { if (typeof b.paused !== 'boolean') return send(fail('bad_request')); patch.paused = b.paused; }
    const pf = await St.savePrefs(env, acct.id, patch, now);
    return ok({ prefs: { quiet: St.publicQuiet(pf.quiet), paused: pf.paused } });
  }
  if (p === '/alerts/unsubscribe-all') return ok({ deleted: await St.deleteAllSubs(env, acct.id) });
  if (p === '/alerts/push/subscribe') {
    if (!pushEnabled(env)) return send(fail('push_unavailable'));
    const s = cleanPushSub(b.subscription);
    if (!s) return send(fail('bad_subscription'));
    return ok({ devices: await St.addPush(env, acct.id, s, now) });
  }
  if (p === '/alerts/push/unsubscribe') {
    if (typeof b.endpoint !== 'string' || b.endpoint.length > 1000) return send(fail('bad_subscription'));
    await St.removePush(env, acct.id, b.endpoint);
    return ok({ ok: true });
  }
  if (p === '/alerts/test') {
    const channel = b.channel === 'push' ? 'push' : b.channel === 'email' ? 'email' : null;
    if (!channel) return send(fail('bad_channels'));
    if (channel === 'push' && !pushEnabled(env)) return send(fail('push_unavailable'));
    if (channel === 'email' && !(emailEnabled(env) && acct.email)) return send(fail('bad_channels'));
    if (await sentToday(env, channel, now) >= channelCaps(env)[channel]) return ok({ sent: false, reason: 'daily_cap' });
    const lake = validLake(b.lake) ? b.lake : 'saguaro';
    const day = targetDay(now);
    const row = { account_id: acct.id, lake, day, fired_day: phxDate(now), score: 72 };
    const built = await buildMessage(env, row, null, { test: true, today: phxDate(now) });
    const fx = h.fx;
    const r = await sendOn(env, { fx, push: env.__alertsPush || sendWebPush, email: env.__alertsEmail || ((e, mail) => sendEmail(e, mail, fx)) }, channel, acct, built, now);
    if (!r.ok) return ok({ sent: false, reason: r.skip || r.retry });
    await St.logTest(env, acct.id, channel, row, now);
    return ok({ sent: true });
  }
  return json(env, req, 404, { error: 'not_found' });
}

/** POST /account/delete hook: every alert row of the account. Runs whenever the database is bound, even
 *  with SOCIAL_ALERTS off; a database without the alert tables is skipped (never blocks a deletion). */
export async function onAccountDeletedAlerts(env, acct) {
  await St.purgeAlerts(env, acct.id);
}

/** Hourly cron (scheduled() in src/index.js) while SOCIAL_ALERTS is on. */
export async function alertsCron(env, now) {
  if (!alertsEnabled(env) || !alertsDb(env)) return null;
  return runAlerts(env, now, {});
}
