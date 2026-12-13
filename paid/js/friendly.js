// b4u.fish: the friendly, personal line on the bite cards (paid/bite.html, and the bite dial at the
// top of index.html through gate.js).
//
// Who sees it: only a signed-in person WITH a screen name, and only while "Friendly messages" is on
// (switch on the pass page, on by default). The Checkout name and the masked email are never used
// here. Good and great days get a cheerful line, rough or windy days a gentle heads-up, average days
// nothing. One line per lake per day: the pick depends only on the date, the lake and the kind of
// day, so it is the same on every visit that day and changes the next.
// The name is always inserted with textContent (a name that contains HTML shows as plain text).

/** {name} marks where the screen name goes. Gender-neutral, no profanity, no promises. */
export const LINES = {
  great: [
    '{name}, conditions are looking great today.',
    'It’s a drop-everything kind of day, {name}.',
    '{name}, the fish got the memo. Today looks great.',
    'Days like this are why the rods stay rigged, {name}.',
    '{name}, today is about as good as it gets out here.',
  ],
  good: [
    'Looking good out there today, {name}.',
    '{name}, today is a solid one. Worth wetting a line.',
    'Nice day lined up, {name}. Pick your window and go.',
    '{name}, conditions are on your side today.',
    'Good one today, {name}. The water is calling.',
  ],
  rough: [
    'Tough bite today, {name}. Slow down and fish the best window.',
    '{name}, today looks like a grind. Patience might pay off.',
    'Not the easiest day, {name}. The best window is your best shot.',
    'Slow one today, {name}. Still beats a day indoors.',
    '{name}, the fish are playing hard to get today. Keep it simple.',
  ],
  windy: [
    'Breezy one today, {name}. The coves might be your friend.',
    '{name}, hold onto your hat. It’s a windy one out there.',
    'Wind’s up today, {name}. Sheltered water could be the move.',
    '{name}, it’s gusty today. Take it easy on open water.',
    'Blustery day, {name}. Tuck in behind a point and stay safe.',
  ],
};

// Day-average wind at or above WINDY_MPH, or any single hour at or above HOUR_GUST_MPH, is a windy day.
export const WINDY_MPH = 15;
export const HOUR_GUST_MPH = 20;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Kind of day from the existing bite tier and wind: 'great' | 'good' | 'windy' | 'rough' | null.
 * peak -> great, good -> good, fair -> null (average: say nothing), tough / skip -> rough.
 * Wind wins over the tier: a windy day gets the heads-up whatever the score.
 * Accepts a bite-statewide day ({tier, score, inputs:{wind_mph}, hours:[{wind_mph}]}) or the home
 * page's #bs-data day ({tier, wind_mph}). With no tier, the score uses the same cut-offs as
 * scripts/refresh.py (85 / 70 / 55).
 */
export function classifyDay(day) {
  if (!day) return null;
  const wind = num(day.inputs && day.inputs.wind_mph) ?? num(day.wind_mph);
  const gust = Math.max(-1, ...(Array.isArray(day.hours) ? day.hours : []).map((h) => num(h && h.wind_mph) ?? -1));
  if ((wind != null && wind >= WINDY_MPH) || gust >= HOUR_GUST_MPH) return 'windy';
  const score = num(day.score);
  const tier = day.tier || (score == null ? null : score >= 85 ? 'peak' : score >= 70 ? 'good' : score >= 55 ? 'fair' : 'tough');
  if (tier === 'peak') return 'great';
  if (tier === 'good') return 'good';
  if (tier === 'tough' || tier === 'skip') return 'rough';
  return null;
}

/** Small stable hash (FNV-1a) so the pick needs no stored state. */
export function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** The day's template for this lake and kind, or null. */
export function pickLine(kind, dateStr, lakeKey) {
  const list = LINES[kind];
  if (!list || !dateStr) return null;
  return list[hash(`${dateStr}|${lakeKey || ''}|${kind}`) % list.length];
}

/**
 * What to show: {kind, template, name} or null. `profile` is pass.js getProfile() (null when signed
 * out or bumped): no profile, no screen name or the switch off -> null.
 */
export function friendlyFor(profile, day, dateStr, lakeKey) {
  if (!profile || profile.friendly === false) return null;
  const name = typeof profile.screen_name === 'string' ? profile.screen_name.trim() : '';
  if (!name) return null;
  const kind = classifyDay(day);
  const template = pickLine(kind, dateStr, lakeKey);
  return template ? { kind, template, name } : null;
}

/** Fill `el` with the line (text nodes + one <b> holding the name), or empty and hide it. */
export function renderFriendly(el, f) {
  if (!el) return false;
  el.textContent = '';
  if (!f) { el.hidden = true; el.removeAttribute('data-kind'); return false; }
  const doc = el.ownerDocument;
  const [before, after] = f.template.split('{name}');
  const b = doc.createElement('b');
  b.className = 'b4u-name';
  b.textContent = f.name;
  el.append(doc.createTextNode(before), b, doc.createTextNode(after || ''));
  el.setAttribute('data-kind', f.kind);
  el.hidden = false;
  return true;
}
