// "Who's going" (SOCIAL.md phase 1), client side. OFF unless PAID_CONFIG.SOCIAL_PLANS is true (and the
// Worker var SOCIAL_PLANS = "on"). With the flag off nothing here touches the page or the network.
//
// The Worker only ever returns banded counts per lake: {count: n} (n >= 3) or {few: true}. Lakes below
// the threshold are simply absent. No names, times or ramps exist anywhere in this feature.
import { PAID_CONFIG } from './paid-config.js';
import { authedFetch, noteAuthFailure } from './pass.js';

export const plansOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_PLANS && cfg.WORKER_BASE);

/** "today" / "tomorrow" / "Sat" relative to `today` (both YYYY-MM-DD, Arizona). */
export function dayWord(date, today) {
  if (date === today) return 'today';
  const t = new Date(today + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + 1);
  if (date === t.toISOString().slice(0, 10)) return 'tomorrow';
  return 'on ' + new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
}

/** Chip text for one lake, or '' when there is nothing to show. `entry` is the Worker's banded value. */
export function chipText(entry, lakeName, when) {
  if (!entry) return '';
  const who = entry.few ? 'A few members' : Number.isFinite(entry.count) && entry.count >= 3 ? `${entry.count} members` : '';
  return who ? `${who} planning ${lakeName} ${when}` : '';
}
/** Short chip for tight rows: "30 going" / "A few going". */
export function shortChip(entry) {
  if (!entry) return '';
  if (entry.few) return 'A few going';
  return Number.isFinite(entry.count) && entry.count >= 3 ? `${entry.count} going` : '';
}

/** Lake list summary line: "30 members planning Saguaro tomorrow, 10 at Bartlett, a few at Pleasant". */
export function summaryLine(lakes, names, when, max = 3) {
  const rows = Object.entries(lakes || {})
    .map(([k, e]) => ({ k, e, n: e.count || 1 }))
    .filter((r) => shortChip(r.e))
    .sort((a, b) => b.n - a.n || a.k.localeCompare(b.k))
    .slice(0, max);
  if (!rows.length) return '';
  const nm = (k) => names[k] || k;
  const [first, ...rest] = rows;
  return [chipText(first.e, nm(first.k), when), ...rest.map((r) => `${r.e.few ? 'a few' : r.e.count} at ${nm(r.k)}`)].join(', ');
}

async function call(path, opts) {
  const r = await authedFetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) noteAuthFailure(401, j);
  return { ok: r.ok, status: r.status, body: j };
}
export const fetchCounts = (date) => call('/plans/counts?date=' + encodeURIComponent(date), { method: 'GET' });
export const fetchMine = () => call('/plans/mine', { method: 'GET' });
const post = (path, body) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export const markGoing = (lake, date) => post('/plans/set', { lake, date });
export const cancelGoing = (date) => post('/plans/cancel', { date });

/** Message for a refused tap. */
export function refusalText(status, body) {
  const e = body && body.error;
  if (e === 'paid_only') return '"Planning to go" counts are for web pass members. Your trial can see them.';
  if (e === 'pass_required') return 'You need an active web pass for this.';
  if (e === 'rate_limited') return 'Too many changes. Try again in a few minutes.';
  if (status === 401) return 'Sign in again to mark a plan.';
  return 'Could not save that. Try again later.';
}
