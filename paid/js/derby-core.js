// Weekly Conditions Derby, web client logic without the DOM (docs/SOCIAL-DERBY.md). The page UI is
// paid/js/derby.js. OFF unless PAID_CONFIG.SOCIAL_DERBY is true (and the Worker var SOCIAL_DERBY = "on").
// Plain functions with an injectable fetch, so paid/test/derby.test.mjs can drive them without a browser.
import { PAID_CONFIG } from './paid-config.js';
import { authedFetch, workerFetch, noteAuthFailure, getToken, readPayload } from './pass.js';

export const derbyOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_DERBY && cfg.WORKER_BASE);
/** Any unexpired web token counts, free accounts too (free members can play; the Worker decides). */
export const derbySignedIn = (token = getToken(), now = Date.now()) => {
  const p = token && readPayload(token);
  return !!(p && p.exp && p.exp * 1000 > now);
};

// ---------- HTTP ----------
/** One Worker call: {ok, status, body}. A 401 signs this device out the usual way (pass.js). */
export async function api(path, { method = 'GET', body, fetchFn, signedIn = true } = {}) {
  const f = fetchFn || (signedIn ? authedFetch : workerFetch);
  const opts = { method };
  if (body !== undefined) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
  try {
    const r = await f(path, opts);
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && signedIn && !fetchFn) noteAuthFailure(401, j);
    return { ok: r.ok, status: r.status, body: j };
  } catch (e) {
    return { ok: false, status: 0, body: {} };
  }
}
const enc = encodeURIComponent;
export const derbyApi = (fetchFn, signedIn = true) => ({
  week: () => api('/derby/week', { fetchFn, signedIn }),
  join: (b) => api('/derby/join', { method: 'POST', body: b, fetchFn }),
  settings: (b) => api('/derby/settings', { method: 'POST', body: b, fetchFn }),
  save: (week, picks, tiebreak) => api('/derby/picks', { method: 'POST', body: { week, picks, tiebreak }, fetchFn }),
  me: (week) => api('/derby/me' + (week ? '?week=' + enc(week) : ''), { fetchFn }),
  board: (board, { offset = 0, limit = 25, week, season } = {}) => api(`/derby/leaderboard?board=${enc(board)}&limit=${limit}&offset=${offset}`
    + (week ? '&week=' + enc(week) : '') + (season ? '&season=' + enc(season) : ''), { fetchFn }),
  report: (handle, note) => api('/derby/report', { method: 'POST', body: { handle, note }, fetchFn }),
});

// ---------- words ----------
export const BAND_ORDER = Object.freeze(['hot', 'fair', 'tough', 'slow']);
export const BAND_TEXT = Object.freeze({
  hot: { label: 'Hot', range: '70+', verdict: 'Solid bite or better' },
  fair: { label: 'Fair', range: '55-69', verdict: 'Workable' },
  tough: { label: 'Tough', range: '35-54', verdict: 'Tough day' },
  slow: { label: 'Slow', range: 'under 35', verdict: 'Save the gas' },
});
export const bandLabel = (b) => (BAND_TEXT[b] ? BAND_TEXT[b].label : '');

const TEXT = {
  signin: 'Sign in again to play.',
  device_removed: 'You were signed out on this device.',
  paid_only: 'The derby is open to web pass members right now.',
  not_allowed: 'This account can\'t play the derby.',
  banned: 'This account can\'t play the derby.',
  age_required: 'Please confirm you are 13 or older.',
  join_required: 'Join the derby first.',
  screen_name_required: 'Pick a screen name above first. The board shows it with a number, like Tim#4821.',
  handle_required: 'Pick a screen name above first.',
  handle_unavailable: 'That screen name is busy right now. Try a slightly different one.',
  locked: 'Picks for this week are locked.',
  bad_week: 'A new derby week has started. Reload to see it.',
  bad_pick: 'Pick a band for at least one lake.',
  rate_limited: 'Slow down a little and try again in a moment.',
  no_such_member: 'That name isn\'t on the board.',
  derby_unavailable: 'The derby is resting right now. Try again later.',
  offline: 'You seem to be offline. Try again.',
};
export function errorText(res) {
  const b = (res && res.body) || {};
  if (TEXT[b.error]) return TEXT[b.error];
  if (typeof b.message === 'string' && b.message) return b.message;
  return res && res.status === 0 ? TEXT.offline : 'Something went wrong. Try again.';
}

const PHX = 'America/Phoenix';
/** "Thu 11:59 PM" for the last minute before the lock (Arizona). */
export function lockWhen(lockAt) {
  const d = new Date(lockAt - 60e3);
  return d.toLocaleString('en-US', { timeZone: PHX, weekday: 'short', hour: 'numeric', minute: '2-digit' });
}
/** "2 days", "5 hours", "40 minutes", "under a minute". */
export function timeLeft(ms) {
  if (ms <= 60e3) return 'under a minute';
  const m = Math.floor(ms / 60e3), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d >= 1) return `${d} day${d === 1 ? '' : 's'}${h % 24 && d < 2 ? ` ${h % 24} hour${h % 24 === 1 ? '' : 's'}` : ''}`;
  if (h >= 1) return `${h} hour${h === 1 ? '' : 's'}`;
  return `${m} minute${m === 1 ? '' : 's'}`;
}
/** Status line under the card title. */
export function lockLine(week, now = Date.now()) {
  if (!week) return '';
  if (week.locked || now >= week.lock_at) return 'Picks are locked. Results after the weekend, Monday morning.';
  return `Picks lock ${lockWhen(week.lock_at)} Arizona time (${timeLeft(week.lock_at - now)} left). You can change them until then.`;
}
/** Greeting after a save: by name only with "Friendly messages" on and a screen name. */
export function savedLine(me, count, total) {
  const who = me && me.friendly && me.screen_name ? `${me.screen_name}, your` : 'Your';
  return `${who} picks are in (${count} of ${total} lakes).`;
}
/** "62% picked Tough" from a split {band: count}, or ''. */
export function splitLine(split) {
  if (!split) return '';
  const total = Object.values(split).reduce((a, b) => a + (Number(b) || 0), 0);
  if (!total) return '';
  const [band, n] = Object.entries(split).sort((a, b) => b[1] - a[1] || BAND_ORDER.indexOf(a[0]) - BAND_ORDER.indexOf(b[0]))[0];
  return `${Math.round((n / total) * 100)}% picked ${bandLabel(band)}`;
}
/** Result line for one lake: "You: Tough. Came in Fair (57). +1 point.". */
export function lakeResultLine(l, withScore = true) { // false: the page sets the score itself, in large type
  const pick = l.pick ? bandLabel(l.pick) : 'no pick';
  if (!l.result) return `You: ${pick}. No data for this lake this weekend (no points either way).`;
  const pts = !l.pick ? 0 : l.pick === l.result.band ? 3 : Math.abs(BAND_ORDER.indexOf(l.pick) - BAND_ORDER.indexOf(l.result.band)) === 1 ? 1 : 0;
  const fc = Number.isFinite(l.forecast_at_lock) ? ` Forecast at lock: ${l.forecast_at_lock}.` : '';
  return `You: ${pick}. Came in ${bandLabel(l.result.band)}${withScore ? ` (${l.result.score})` : ''}.${fc} ${pts ? '+' + pts : 0} ${pts === 1 ? 'point' : 'points'}.`; // "52. 0" read as 52.0
}
/** Summary for a scored week. */
export function resultSummary(r) {
  if (!r || r.points === undefined) return '';
  const rank = r.hidden ? ` You'd be #${r.rank} of ${r.players} (you're hidden from the board).` : r.rank ? ` #${r.rank} of ${r.players}.` : '';
  const bonus = r.bonus ? ` Includes a +${r.bonus} streak bonus.` : '';
  return `${r.points} point${r.points === 1 ? '' : 's'}, ${r.exact} exact.${rank}${bonus}`;
}
/** Rank cell: "1", "T-2". */
export const rankText = (row) => (row.tied ? `T-${row.rank}` : String(row.rank));
/** "Week of Dec 7" for a week id (the Monday's date). */
export function weekName(id) {
  const t = Date.parse(`${id}T12:00:00Z`);
  return Number.isFinite(t) ? `Week of ${new Date(t).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })}` : '';
}
/** Line under the board: which board this is and how many are on it. */
export function boardLine({ kind, id, total }) {
  if (!total) return kind === 'week' && !id ? 'The first weekly board appears after the first weekend is scored (Monday morning).' : 'Nobody on this board yet.';
  const which = kind === 'week' ? weekName(id) : kind === 'season' ? String(id || '').replace(/^(\d{4})-Q(\d)$/, 'Season $2 of $1') : '';
  return `${which ? which + '. ' : ''}${total} on this board.`;
}
/** Note while last week is not scored yet, or never will be; '' when there is a result (or they didn't play). */
export function lastWeekNote(last) {
  if (!last || !last.mine) return '';
  if (last.status === 'open') return 'Last week\'s picks are waiting to be scored. Results come Monday morning, or a little later if the bite scores are late.';
  if (last.status === 'void') return 'Last week didn\'t count: no bite scores came in for the weekend. Nobody lost a streak.';
  return '';
}
// The weekly board is the last week that was scored, never the running one, so it isn't called "This week".
export const BOARD_TABS = Object.freeze([['week', 'Last week'], ['season', 'Season'], ['all', 'All-time']]);

/** Copy text to the clipboard; false if the browser refuses (the text stays selectable on the page). */
export async function copyText(text, nav = globalThis.navigator) {
  try { await nav.clipboard.writeText(text); return true; } catch (e) { return false; }
}
