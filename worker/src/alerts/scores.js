// Score provider for the alert evaluator.
//
// The bite score is NOT recomputed here. The site already computes it server-side: scripts/refresh.py
// score_day() fed with each lake's own NWS weather by scripts/bite_statewide.py, published as the public
// file lake/az/bite-statewide.json (the same file paid/bite.html shows). The Worker reads that file, so an
// alert can never disagree with what the member sees on the lake page.
//
// Source URL: env ALERTS_SCORES_URL, else <SITE_ORIGIN>/lake/az/bite-statewide.json. Only https (or a
// local http://127.0.0.1 / localhost mock for wrangler dev) is accepted.
//
// Safety: a file older than SCORES_MAX_AGE_H, a lake marked weather_stale / not ok, or a missing day gives
// NO score for that lake (no alert from stale data).
import { SCORES_MAX_AGE_H, validLake } from './config.js';

const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\//;

export function scoresUrl(env) {
  const u = String((env && env.ALERTS_SCORES_URL) || `${(env && env.SITE_ORIGIN) || 'https://b4u.fish'}/lake/az/bite-statewide.json`);
  if (!/^https:\/\//.test(u) && !LOCAL.test(u)) throw new Error('ALERTS_SCORES_URL must be https');
  return u;
}

/**
 * Pure: {lake: {score, verdict, tier, name, best}} for `day` from a bite-statewide document, or
 * {error} when the document is unusable. Lakes without a fresh score for that day are left out.
 */
export function scoresForDay(doc, day, nowMs) {
  if (!doc || typeof doc !== 'object' || doc.schema_version !== 1 || !Array.isArray(doc.lakes)) return { error: 'bad_doc' };
  const gen = Date.parse(doc.generated_at);
  if (!Number.isFinite(gen)) return { error: 'bad_doc' };
  if (nowMs - gen > SCORES_MAX_AGE_H * 3600e3) return { error: 'stale' };
  const out = {};
  for (const l of doc.lakes) {
    if (!l || !validLake(l.key) || !l.ok || l.weather_stale) continue;
    const d = (l.days || []).find((x) => x && x.date === day);
    if (!d || !Number.isFinite(d.score)) continue;
    out[l.key] = {
      score: Math.round(d.score), verdict: String(d.verdict || ''), tier: String(d.tier || ''),
      name: String(l.name || l.key).slice(0, 40),
      best: d.best_hours && d.best_hours[0] && typeof d.best_hours[0].text === 'string' ? d.best_hours[0].text.slice(0, 40) : (typeof d.best_window === 'string' ? d.best_window.slice(0, 40) : ''),
    };
  }
  return { lakes: out, generated_at: doc.generated_at };
}

/** Default provider: fetch the public file. Injectable as opts.scores in runAlerts (tests). */
export async function fetchScores(env, day, nowMs, fetchFn) {
  const r = await fetchFn(scoresUrl(env), { headers: { Accept: 'application/json' }, cf: { cacheTtl: 300 } });
  if (!r.ok) return { error: 'http_' + r.status };
  const doc = await r.json().catch(() => null);
  return scoresForDay(doc, day, nowMs);
}
