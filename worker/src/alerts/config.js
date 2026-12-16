// "Your lake turned on" alerts: flags, limits and small pure helpers (docs/SOCIAL-ALERTS.md).
//
// OFF BY DEFAULT. Every /alerts/* route answers 404 (exactly like an unknown route) and the cron does
// nothing unless the Worker var SOCIAL_ALERTS = "on". The pages have their own switch
// (paid/js/paid-config.js SOCIAL_ALERTS), also off.
import { PLAN_LAKES, phxDate } from '../plans.js';

export const alertsEnabled = (env) => !!env && env.SOCIAL_ALERTS === 'on';
export const alertsDb = (env) => (env && (env.ALERTS_DB || env.CHAT_DB)) || null;
export const trialsAllowed = (env) => !!env && env.SOCIAL_ALERTS_TRIAL === 'true';
export const pushEnabled = (env) => !!env && env.SOCIAL_ALERTS_PUSH === 'on' && !!env.VAPID_PUBLIC_KEY && !!env.VAPID_PRIVATE_KEY;
export const emailEnabled = (env) => !!env && env.SOCIAL_ALERTS_EMAIL !== 'off';
export const apnsEnabled = (env) => !!env && env.SOCIAL_ALERTS_APNS === 'on';

// Lakes with a bite score (lake/az/bite-statewide.json): the same 15 keys "Planning to go" accepts.
export const ALERT_LAKES = PLAN_LAKES;
export const validLake = (k) => typeof k === 'string' && ALERT_LAKES.includes(k);

// Thresholds follow the site's own tiers (scripts/refresh.py score_day): 55 Workable, 70 Solid bite,
// 85 Drop everything. Any whole number in range is allowed.
export const THRESHOLD_MIN = 40, THRESHOLD_MAX = 95, THRESHOLD_DEFAULT = 70;
export const PRESETS = Object.freeze([
  { threshold: 55, label: 'Workable or better' },
  { threshold: 70, label: 'Solid bite or better' },
  { threshold: 85, label: 'Drop everything' },
]);
export const HYSTERESIS = 8;          // after an alert, the score must fall to threshold - 8 before the next one
export const EVENING_HOUR = 15;       // from 3 PM Arizona the evaluator looks at TOMORROW's score (a heads-up)
export const QUIET_DEFAULT = Object.freeze({ start: 21 * 60, end: 6 * 60 }); // 9 PM - 6 AM Arizona
export const SCORES_MAX_AGE_H = 30;   // an older bite file is "stale": no alerts from it

export const CHANNELS = Object.freeze(['email', 'push', 'apns']);

export const LIMITS = Object.freeze({
  subsPerAccount: 10,                 // subscriptions per account (there are 15 lakes)
  pushPerAccount: 5,                  // browsers with push on
  alertsPerDay: 3,                    // alerts per account per Arizona day (all lakes, any channel counts once)
  attempts: 3,                        // delivery tries before 'failed'
  perRun: 120,                        // alerts queued, and deliveries handled, per evaluator run at most
  d1PerRun: 40,                       // D1 calls one run may make (a batch is one call): Cloudflare allows 50 per
                                      // invocation on Workers Free, 1,000 on Paid; the other cron jobs share it
  fetchPerRun: 40,                    // outbound requests one run may make (score file + one per email + one per push
                                      // browser): Workers Free allows 50 subrequests per invocation, Paid 1,000
  emailPerDay: 50,                    // global email cap per day (Resend free tier is 100/day, shared with sign-in)
  pushPerDay: 5000,                   // global push cap per day
  writes: [{ n: 30, win: 3600 }],     // subscription / prefs / push writes per account
  test: [{ n: 3, win: 3600 }],        // "Send me a test" per account
});
/** Numeric override from an env var (positive integer), else the default. */
export function limitFrom(env, name, def) {
  const n = Math.floor(Number(env && env[name]));
  return Number.isFinite(n) && n > 0 ? n : def;
}

const PHX_OFFSET_MS = 7 * 3600e3;
/** Minutes after Arizona midnight for a UTC ms time. */
export const phxMinutes = (nowMs) => Math.floor(((nowMs - PHX_OFFSET_MS) % 864e5 + 864e5) % 864e5 / 60e3);
export { phxDate };
/** UTC ms of `minutes` after Arizona midnight on the Arizona date of nowMs (+ addDays). */
export function phxAt(nowMs, minutes, addDays = 0) {
  const d = phxDate(nowMs, addDays);
  const [y, m, dd] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, dd) + PHX_OFFSET_MS + minutes * 60e3;
}

/** Is `nowMs` inside quiet hours [start, end) (Arizona minutes, may wrap midnight)? start == end: never. */
export function inQuiet(nowMs, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start === end) return false;
  const m = phxMinutes(nowMs);
  return start < end ? m >= start && m < end : m >= start || m < end;
}
/** First ms at or after nowMs that is outside quiet hours. */
export function quietEndsAt(nowMs, start, end) {
  if (!inQuiet(nowMs, start, end)) return nowMs;
  const m = phxMinutes(nowMs);
  return phxAt(nowMs, end, start > end && m >= start ? 1 : 0);
}

/** Awake minutes a quiet period leaves in a day. The cron is hourly, so a shorter gap could be missed every
 *  day and the alert would never arrive: the routes refuse quiet hours that leave less than MIN_AWAKE. */
export const MIN_AWAKE = 60;
export const awakeMinutes = (q) => (q && q.start !== q.end ? 1440 - ((q.end - q.start + 1440) % 1440) : 1440);
/** The quiet hours that apply: the alert's own (start == end: none for this alert), else the account's. */
export const quietOf = (sub, prefs) => (sub && sub.quiet_start != null && sub.quiet_end != null ? { start: sub.quiet_start, end: sub.quiet_end } : prefs.quiet);

export const validMinutes = (v) => Number.isInteger(v) && v >= 0 && v < 1440;
export const validThreshold = (v) => Number.isInteger(v) && v >= THRESHOLD_MIN && v <= THRESHOLD_MAX;

/** Target fishing day for an evaluation at nowMs: today until EVENING_HOUR, then tomorrow. */
export function targetDay(nowMs) {
  return phxMinutes(nowMs) >= EVENING_HOUR * 60 ? phxDate(nowMs, 1) : phxDate(nowMs);
}

/** Who may have alerts. null = allowed, else an error code. Paid web pass, an App Store subscription
 *  (acct.app_paid_until, ms, recorded by src/app), or a trial while SOCIAL_ALERTS_TRIAL = "true". */
export function memberBlock(env, acct, nowMs) {
  if (!acct || acct.revoked) return 'pass_required';
  if (acct.flagged) return 'not_allowed';
  if (acct.paid_until && acct.paid_until > nowMs) return null;
  if (Number(acct.app_paid_until) > nowMs) return null;
  if (acct.trial_end && acct.trial_end > nowMs) return trialsAllowed(env) ? null : 'paid_only';
  return 'pass_required';
}

// Display names (the same as lake/az/bite-statewide.json) for messages sent after the file moved on.
export const LAKE_NAMES = Object.freeze({
  pleasant: 'Lake Pleasant', roosevelt: 'Roosevelt', apache: 'Apache', canyon: 'Canyon', saguaro: 'Saguaro',
  bartlett: 'Bartlett', alamo: 'Alamo', horseshoe: 'Horseshoe Lake', mead: 'Lake Mead', powell: 'Lake Powell',
  mohave: 'Lake Mohave', lyman: 'Lyman Lake', sancarlos: 'San Carlos', havasu: 'Lake Havasu', cragin: 'C.C. Cragin',
});
/** Verdict words for a score: the site's tiers (scripts/refresh.py score_day). */
export function verdictFor(score) {
  return score >= 85 ? 'Drop everything' : score >= 70 ? 'Solid bite' : score >= 55 ? 'Workable' : score >= 35 ? 'Tough day' : 'Save the gas';
}
