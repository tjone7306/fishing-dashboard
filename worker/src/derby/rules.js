// Weekly Conditions Derby: the rules as pure functions (docs/SOCIAL-DERBY.md section 2). No I/O here
// except SHA-256 (WebCrypto) for the deterministic lake draw.
import { PLAN_LAKES } from '../plans.js';

export const derbyEnabled = (env) => !!env && env.SOCIAL_DERBY === 'on';

// ---------- lakes (same keys as lake/az/bite-statewide.json) ----------
export const LAKE_INFO = Object.freeze({
  pleasant: { name: 'Lake Pleasant', group: 'phoenix' },
  roosevelt: { name: 'Roosevelt', group: 'phoenix' },
  apache: { name: 'Apache', group: 'phoenix' },
  canyon: { name: 'Canyon', group: 'phoenix' },
  saguaro: { name: 'Saguaro', group: 'phoenix' },
  bartlett: { name: 'Bartlett', group: 'phoenix' },
  alamo: { name: 'Alamo', group: 'phoenix' },
  horseshoe: { name: 'Horseshoe Lake', group: 'statewide' },
  mead: { name: 'Lake Mead', group: 'statewide' },
  powell: { name: 'Lake Powell', group: 'statewide' },
  mohave: { name: 'Lake Mohave', group: 'statewide' },
  lyman: { name: 'Lyman Lake', group: 'statewide' },
  sancarlos: { name: 'San Carlos', group: 'statewide' },
  havasu: { name: 'Lake Havasu', group: 'statewide' },
  cragin: { name: 'C.C. Cragin', group: 'statewide' },
});
export const POOL = Object.freeze([...PLAN_LAKES].sort());
export const lakeView = (key) => ({ key, name: (LAKE_INFO[key] || {}).name || key, group: (LAKE_INFO[key] || {}).group || 'statewide' });

// ---------- bands (the site's tiers, scripts/refresh.py; peak folded into hot) ----------
export const BANDS = Object.freeze(['slow', 'tough', 'fair', 'hot']); // ordered low -> high
export const BAND_INFO = Object.freeze({
  hot: { label: 'Hot', min: 70, max: 100, verdict: 'Solid bite or better' },
  fair: { label: 'Fair', min: 55, max: 69, verdict: 'Workable' },
  tough: { label: 'Tough', min: 35, max: 54, verdict: 'Tough day' },
  slow: { label: 'Slow', min: 0, max: 34, verdict: 'Save the gas' },
});
export function bandOf(score) {
  if (!Number.isFinite(score)) return null;
  return score >= 70 ? 'hot' : score >= 55 ? 'fair' : score >= 35 ? 'tough' : 'slow';
}

// ---------- points ----------
export const POINTS = Object.freeze({ exact: 3, near: 1 });
export const STREAK_BONUS_MAX = 2;
/** Points for one pick against one result band: 3 exact, 1 neighbouring band, else 0. */
export function pickPoints(pick, resultBand) {
  const a = BANDS.indexOf(pick), b = BANDS.indexOf(resultBand);
  if (a < 0 || b < 0) return 0;
  if (a === b) return POINTS.exact;
  return Math.abs(a - b) === 1 ? POINTS.near : 0;
}
export const streakBonus = (streak) => Math.max(0, Math.min(STREAK_BONUS_MAX, (streak | 0) - 1));

/** Round half up (52.5 -> 53), so the mean of two whole scores is never ambiguous. */
export const roundHalfUp = (x) => Math.floor(x + 0.5);

/**
 * Result for one lake from its captured days: [{date, score, same_day, gen_at}] for the weekend dates.
 * Per date the same-day value wins over a forecast, then the newest. Mean of the dates present.
 * null = no data (void lake).
 */
export function lakeResult(obs, weekendDates) {
  const per = [];
  for (const d of weekendDates) {
    const best = obs.filter((o) => o.date === d && Number.isFinite(o.score))
      .sort((x, y) => (y.same_day - x.same_day) || (y.gen_at - x.gen_at))[0];
    if (best) per.push(best.score);
  }
  if (!per.length) return null;
  const score = roundHalfUp(per.reduce((a, b) => a + b, 0) / per.length);
  return { score, band: bandOf(score) };
}

/**
 * Score one entry. `results` = {lake: {score, band} | null}, `lakes` = featured keys (first = tiebreak lake),
 * `streak` = the streak INCLUDING this week. Returns {points, exact, near, bonus, tb_diff}.
 */
export function scoreEntry(entry, results, lakes, streak) {
  let pts = 0, exact = 0, near = 0;
  const picks = entry.picks || {};
  for (const k of lakes) {
    const r = results[k];
    if (!r || !picks[k]) continue;
    const p = pickPoints(picks[k], r.band);
    pts += p;
    if (p === POINTS.exact) exact++; else if (p === POINTS.near) near++;
  }
  const bonus = pts > 0 ? streakBonus(streak) : 0;
  const tr = results[lakes[0]];
  const tb = Number.isInteger(entry.tiebreak) && tr ? Math.abs(entry.tiebreak - tr.score) : 101;
  return { points: pts + bonus, exact, near, bonus, tb_diff: tb };
}

/** Sort key compare for a weekly board (docs 2.6): points, exact, tiebreak distance, earlier, id. */
export function compareRows(a, b) {
  return (b.points - a.points) || (b.exact - a.exact) || (a.tie - b.tie) || (a.at - b.at) || (a.account_id < b.account_id ? -1 : a.account_id > b.account_id ? 1 : 0);
}
/** Competition ranks (1, 2, 2, 4) on (points, exact, tie) for rows already sorted with compareRows. */
export function competitionRanks(sorted) {
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i], p = sorted[i - 1];
    const same = p && p.points === r.points && p.exact === r.exact && p.tie === r.tie;
    out.push(same ? out[i - 1] : i + 1);
  }
  return out;
}

// ---------- calendar ----------
export const DAY = 864e5;
export function cfg(env) {
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    return v === undefined || v === null || v === '' || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n));
  };
  return {
    tz: num(env && env.DERBY_TZ_OFFSET_HOURS, -7, -12, 14),
    lockHours: Math.round(num(env && env.DERBY_LOCK_HOURS, 96, 1, 120)), // 120 = Saturday 00:00: never after the scored weekend starts
    lakes: Math.round(num(env && env.DERBY_LAKES_PER_WEEK, 4, 3, 5)),
    scoreDelayH: num(env && env.DERBY_SCORE_DELAY_HOURS, 6, 0, 47),
    who: env && env.SOCIAL_DERBY_WHO === 'paid' ? 'paid' : 'members',
  };
}
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
/** The derby week containing `nowMs`: {week, startsAt, endsAt, lockAt, weekend: [sat, sun]}. */
export function weekOf(nowMs, c) {
  const off = c.tz * 3600e3;
  const local = new Date(nowMs + off);
  const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
  const mondayLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - dow);
  return weekFromMonday(isoDay(mondayLocal), c);
}
export function weekFromMonday(week, c) {
  const [y, m, d] = week.split('-').map(Number);
  const mondayLocal = Date.UTC(y, m - 1, d);
  const startsAt = mondayLocal - c.tz * 3600e3;
  return {
    week, startsAt, endsAt: startsAt + 7 * DAY, lockAt: startsAt + c.lockHours * 3600e3,
    weekend: [isoDay(mondayLocal + 5 * DAY), isoDay(mondayLocal + 6 * DAY)],
  };
}
export const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isMonday = (w) => WEEK_RE.test(w) && new Date(w + 'T00:00:00Z').getUTCDay() === 1 && isoDay(Date.parse(w + 'T00:00:00Z')) === w;
export const prevWeekId = (w) => isoDay(Date.parse(w + 'T00:00:00Z') - 7 * DAY);
/** Season = calendar quarter of the week's Monday: {id: '2026-Q4', from: '2026-10-01', to: '2027-01-01'}. */
export function seasonOf(week) {
  const [y, m] = week.split('-').map(Number);
  const q = Math.floor((m - 1) / 3);
  const from = `${y}-${String(q * 3 + 1).padStart(2, '0')}-01`;
  const to = q === 3 ? `${y + 1}-01-01` : `${y}-${String(q * 3 + 4).padStart(2, '0')}-01`;
  return { id: `${y}-Q${q + 1}`, from, to };
}
export const SEASON_RE = /^(\d{4})-Q([1-4])$/;
export function seasonRange(id) {
  const m = SEASON_RE.exec(id || '');
  if (!m) return null;
  return seasonOf(`${m[1]}-${String((Number(m[2]) - 1) * 3 + 1).padStart(2, '0')}-01`);
}

// ---------- deterministic lake draw ----------
async function sha256(s) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
/** `n` featured lakes for `week`: seeded Fisher-Yates over the sorted pool; at least one Phoenix lake. */
export async function featuredLakes(week, n, pool = POOL) {
  const a = [...pool];
  let block = await sha256('derby:' + week), bi = 0, round = 0;
  const next32 = async () => {
    if (bi + 4 > block.length) { block = await sha256(`derby:${week}:${++round}`); bi = 0; }
    const v = ((block[bi] << 24) >>> 0) + (block[bi + 1] << 16) + (block[bi + 2] << 8) + block[bi + 3];
    bi += 4;
    return v;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = (await next32()) % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  const pick = a.slice(0, Math.min(n, a.length));
  if (!pick.some((k) => (LAKE_INFO[k] || {}).group === 'phoenix')) {
    const home = a.find((k) => (LAKE_INFO[k] || {}).group === 'phoenix');
    if (home) pick[pick.length - 1] = home;
  }
  return pick;
}

// ---------- input validation ----------
/** {picks, tiebreak} cleaned, or {error}. Picks only for featured lakes, at least one. */
export function cleanPicks(b, lakes) {
  const raw = b && b.picks;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'bad_pick' };
  const picks = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === '') continue;
    if (!lakes.includes(k) || !BANDS.includes(v)) return { error: 'bad_pick' };
    picks[k] = v;
  }
  if (!Object.keys(picks).length) return { error: 'bad_pick' };
  let tiebreak = null;
  if (b.tiebreak !== undefined && b.tiebreak !== null && b.tiebreak !== '') {
    // A whole number, or the same thing as digits. Number() alone would turn true into 1 and " " into 0.
    const t = typeof b.tiebreak === 'string' && /^\d{1,3}$/.test(b.tiebreak) ? Number(b.tiebreak) : b.tiebreak;
    if (!Number.isInteger(t) || t < 0 || t > 100) return { error: 'bad_pick' };
    tiebreak = t;
  }
  // Store in featured order so the JSON is stable.
  const ordered = {};
  for (const k of lakes) if (picks[k]) ordered[k] = picks[k];
  return { picks: ordered, tiebreak };
}

/** Share line (plain text; the page only copies it, nothing is posted). */
export function shareLine({ exact, lakes, points, rank, total }, site = 'https://b4u.fish/') {
  const where = rank && total ? `, #${rank} of ${total}` : '';
  return `I called ${exact} of ${lakes} lakes in this week's b4u.fish Conditions Derby (${points} pts${where}). ${site}`;
}
