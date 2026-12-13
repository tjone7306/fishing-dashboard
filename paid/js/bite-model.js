// b4u.fish paid tier: statewide bite scores + hour-by-hour best times (pure functions, no DOM).
// Data: lake/az/bite-statewide.json, written by scripts/refresh.py -> scripts/bite_statewide.py
// (the Python score_day() fed with each lake's own NWS weather). Public file, like lakes.json:
// gating is on screen only (docs/PAID-TIER.md "Honest gating"), so the page fetches it only
// for pass/trial holders (or in local demo mode) and shows placeholder boxes otherwise.

export const TIER_COLORS = { peak: '#0a7d32', good: '#2f9e44', fair: '#c08a00', tough: '#d9480f', skip: '#a61e1e' };

/** 'demo' (no Worker configured), 'entitled' (trial/paid token), else 'locked'. */
export function accessMode(cfg, pass) {
  if (!cfg || !cfg.WORKER_BASE) return 'demo';
  return pass && (pass.state === 'paid' || pass.state === 'trial') ? 'entitled' : 'locked';
}

/** Statewide comparison for one date: [{key, name, score, verdict, tier, best_window, best_hours}],
 * best first; lakes without data for that date come last with score null. */
export function statewideRows(doc, dateStr) {
  const rows = [];
  for (const l of (doc && doc.lakes) || []) {
    const d = (l.days || []).find((x) => x.date === dateStr);
    rows.push(d
      ? { key: l.key, name: l.name, score: d.score, verdict: d.verdict, tier: d.tier, best_window: d.best_window,
          best_hours: d.best_hours || [], reason: d.reason, stale: !!l.weather_stale }
      : { key: l.key, name: l.name, score: null, verdict: 'No data', tier: null, best_window: null, best_hours: [],
          reason: null, stale: !!l.weather_stale });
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
