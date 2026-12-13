// b4u.fish paid tier: statewide bite scores + hour-by-hour best times (pure functions, no DOM).
// Data: lake/az/bite-statewide.json, written by scripts/refresh.py -> scripts/bite_statewide.py
// (the Python score_day() fed with each lake's own NWS weather). Public file, like lakes.json:
// gating is on screen only (docs/PAID-TIER.md "Honest gating"), so the page fetches it only
// for pass/trial holders (or in local demo mode) and shows placeholder boxes otherwise.

// Same tier colours as the b4u.fish home dial (index.html); score text on them is navy #0a1420.
export const TIER_COLORS = { peak: '#36c98d', good: '#4fc27a', fair: '#f5b44c', tough: '#f0913f', skip: '#e2655f' };

/** 'demo' (no Worker configured), 'entitled' (trial/paid token), else 'locked'. */
export function accessMode(cfg, pass) {
  if (!cfg || !cfg.WORKER_BASE) return 'demo';
  return pass && (pass.state === 'paid' || pass.state === 'trial') ? 'entitled' : 'locked';
}

/** Why a lake has no score on `dateStr` (always starts "Score unavailable: "). Uses the writer's own
 * reason when the whole lake is out (no weather, no coordinates, no hourly forecast, stale). */
export function unavailableText(lake, dateStr, doc) {
  if (lake && lake.unavailable) return lake.unavailable;
  if (doc && dateStr === doc.today) return 'Score unavailable: no forecast left for today';
  return 'Score unavailable: no forecast for this day';
}

/** Statewide comparison for one date: [{key, name, score, verdict, tier, best_window, best_hours, unavailable}],
 * best first; lakes without data for that date come last with score null and an honest reason. */
export function statewideRows(doc, dateStr) {
  const rows = [];
  for (const l of (doc && doc.lakes) || []) {
    const d = (l.days || []).find((x) => x.date === dateStr);
    rows.push(d
      ? { key: l.key, name: l.name, score: d.score, verdict: d.verdict, tier: d.tier, best_window: d.best_window,
          best_hours: d.best_hours || [], reason: d.reason, stale: !!l.weather_stale, astro: d.astro || null,
          unavailable: null }
      : { key: l.key, name: l.name, score: null, verdict: '', tier: null, best_window: null, best_hours: [],
          reason: null, stale: !!l.weather_stale, astro: null, unavailable: unavailableText(l, dateStr, doc) });
  }
  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.key.localeCompare(b.key));
  return rows;
}

/** Dates present in the file (sorted). */
export function availableDates(doc) {
  const s = new Set();
  for (const l of (doc && doc.lakes) || []) for (const d of l.days || []) s.add(d.date);
  return [...s].sort();
}

export function hourLabel(h) {
  const h12 = h % 12 || 12;
  return `${h12}${h < 12 ? 'a' : 'p'}`;
}

/** One lake/day as bars: [{h, label, index, pct, best, solunar, title}]. `best` marks hours inside a
 * best 2-hour window. pct is the bar height (0-100). */
export function hourBars(day) {
  if (!day) return [];
  const bestHours = new Set();
  for (const w of day.best_hours || []) {
    const s = Number(w.start.slice(11, 13)), e = Number(w.end.slice(11, 13)) || 24;
    for (let h = s; h < e; h++) bestHours.add(h);
  }
  return (day.hours || []).map((r) => ({
    h: r.h, label: hourLabel(r.h), index: r.index, pct: Math.max(4, Math.min(100, r.index)),
    best: bestHours.has(r.h), solunar: r.solunar || null,
    title: `${hourLabel(r.h)}: ${r.index}/100` + (r.temp_f != null ? `, ${r.temp_f}°F` : '') +
      (r.wind_mph != null ? `, wind ${r.wind_mph} mph${r.wind_dir ? ' ' + r.wind_dir : ''}` : '') +
      (r.why && r.why.length ? ` (${r.why.join(', ')})` : ''),
  }));
}

export function lakeDay(doc, key, dateStr) {
  const l = ((doc && doc.lakes) || []).find((x) => x.key === key);
  return l ? (l.days || []).find((d) => d.date === dateStr) || null : null;
}

export function dayLabel(dateStr, todayStr) {
  if (dateStr === todayStr) return 'Today';
  const d = new Date(dateStr + 'T12:00:00-07:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/Phoenix' });
}

/** The best-window text when every lake with data shares the same top window, else null. bite.html
 * then explains why (round 3: Tim saw "Best 3:00 PM - 5:00 PM" on all 7 lakes). It is a real limit, not a
 * bug: the hour index gives solunar (35) + sunrise/sunset (25) 60 of its 90 points, and windows are whole
 * hours. Round 5: with 15 lakes across the state and each lake's own sun/moon times, those times now spread
 * by up to ~25 minutes (Lyman to Lake Mead), so the top window does differ on some days (Dec 13: Lake
 * Mohave 4-6 PM, the rest 3-5 PM); the note is shown only when every lake really shares it. */
export function sharedBestWindow(rows) {
  const tops = (rows || []).filter((r) => r.best_hours && r.best_hours[0]).map((r) => r.best_hours[0].text);
  return tops.length > 1 && tops.every((t) => t === tops[0]) ? tops[0] : null;
}

const ASTRO_KEYS = ['sunrise', 'sunset', 'moonrise', 'moonset', 'moon_upper'];
const toMin = (s) => (s ? Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5)) : null);

/** Largest spread (minutes) of any one sun/moon event across the rows that have it; null when the rows
 * carry no per-lake times (older files). */
export function astroSpreadMinutes(rows) {
  let worst = null;
  for (const k of ASTRO_KEYS) {
    const v = (rows || []).map((r) => toMin(r.astro && r.astro[k])).filter((x) => x != null);
    if (v.length > 1) worst = Math.max(worst ?? 0, Math.max(...v) - Math.min(...v));
  }
  return worst;
}

/** One short line for the page when sharedBestWindow() is not null, with the real spread of the lakes'
 * sun and moon times that day. */
export function sharedBestNote(rows) {
  const n = (rows || []).filter((r) => r.best_hours && r.best_hours[0]).length;
  const spread = astroSpreadMinutes(rows);
  const by = spread == null ? 'only minutes' : spread <= 1 ? 'about a minute' : `at most ${spread} minutes`;
  return `Same best time at all ${n} lakes this day: it follows the moon and sunset, which differ by ${by} across them, and best times are whole hours.`;
}

/** "7:24 AM" from "07:24" (null-safe). */
export function hm12(s) {
  const m = toMin(s);
  if (m == null) return null;
  const h = Math.floor(m / 60) % 24, mm = String(m % 60).padStart(2, '0');
  return `${h % 12 || 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
}

/** The lake's own sun and moon times for the day, one line (round 5: computed for its lat/lon). */
export function astroLine(astro) {
  if (!astro) return '';
  const parts = [['Sunrise', astro.sunrise], ['Sunset', astro.sunset], ['Moon overhead', astro.moon_upper],
    ['Moonrise', astro.moonrise], ['Moonset', astro.moonset]]
    .filter(([, v]) => v).map(([k, v]) => `${k} ${hm12(v)}`);
  return parts.join(' · ');
}
