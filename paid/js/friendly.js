// b4u.fish: the friendly, personal line on the bite cards (paid/bite.html, and the bite dial at the
// top of index.html through gate.js).
//
// Who sees it: only a signed-in person WITH a screen name, and only while "Friendly messages" is on
// (switch on the pass page, on by default). The Checkout name and the masked email are never used
// here. Every day gets a named line, good or bad: peak, good, fair, tough, skip, cold and windy.
// Only the wording changes with conditions, never whether the name appears. Tone: direct and
// honest, a little dry, never sugar-coated.
// One line per lake per day: the pick depends only on the date, the lake and the kind of day, so it
// is the same on every visit that day and changes the next. No line says "today", so the same bank
// works for whichever day the bite page is showing.
// The name is always inserted with textContent (a name that contains HTML shows as plain text).

/** {name} marks where the screen name goes. Gender-neutral, no profanity, no promises, no "today". */
export const LINES = {
  peak: [
    '{name}, this is the one. Go fishing.',
    'Hey {name}, the numbers all line up. Hard to find a better excuse.',
    '{name}, if you were waiting for a sign, this is it.',
    'Best bite on the board, {name}. Don’t spend it mowing the lawn.',
    '{name}, conditions are about as good as they get. Your move.',
  ],
  good: [
    'Hey {name}, solid day. Not perfect, but worth the drive.',
    '{name}, the bite should be decent. Pick your window and go.',
    'Good, not great, {name}. Most people would take it.',
    '{name}, worth wetting a line. Don’t overthink it.',
    'Decent setup, {name}. Fish the best window and see what happens.',
  ],
  fair: [
    '{name}, it’s an average day. The fish will bite or they won’t.',
    'Hey {name}, nothing special out there. Nothing awful either.',
    '{name}, middle of the road. Fish the best window or sleep in.',
    'Fair is fair, {name}. Some fish, some waiting.',
    '{name}, a so-so day. Bring patience and modest expectations.',
  ],
  tough: [
    '{name}, bite’s gonna be tough, but that decision’s yours.',
    'Hey {name}, it’s a grind. Go if you like a challenge.',
    '{name}, the fish aren’t cooperating much. Plan for slow.',
    'Tough bite, {name}. The best window is about all there is.',
    '{name}, slow day ahead. Pack snacks and patience.',
  ],
  skip: [
    'Honestly, {name}? This one’s a skip.',
    '{name}, the numbers say stay home. Your call.',
    'Hey {name}, rough one. Good day to re-spool and tie leaders.',
    '{name}, you can go. The fish probably won’t care.',
    'Not much happening, {name}. Save the gas unless you just need out.',
  ],
  cold: [
    'Hey {name}, it’s going to be cold out there.',
    '{name}, dress in layers. It’s a cold one.',
    'Cold day, {name}. Fish slow and keep your hands warm.',
    '{name}, it’s chilly. Coffee first, then the lake.',
    'Bundle up, {name}. Cold air, slow fish.',
  ],
  windy: [
    'Hey {name}, it’s going to be windy. Open water will be no fun.',
    '{name}, the wind’s up. Find a sheltered cove or find a couch.',
    'Windy one, {name}. Small boats, think twice.',
    '{name}, expect chop. Tuck in behind a point if you go.',
    'Gusty out there, {name}. Hold onto your hat and your rod.',
  ],
};

// Day-average wind at or above WINDY_MPH, or any single hour at or above HOUR_GUST_MPH, is a windy day.
export const WINDY_MPH = 15;
export const HOUR_GUST_MPH = 20;
// A forecast high at or below COLD_HIGH_F is a cold day: the same cut-off scripts/refresh.py already
// uses when it writes "cold (55°)" into the bite reason, so the line and the page agree.
export const COLD_HIGH_F = 55;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const TIERS = ['peak', 'good', 'fair', 'tough', 'skip'];

/** Tier from a score with scripts/refresh.py's cut-offs (85 / 70 / 55 / 35). */
export const tierOf = (score) => (score >= 85 ? 'peak' : score >= 70 ? 'good' : score >= 55 ? 'fair' : score >= 35 ? 'tough' : 'skip');

/**
 * Kind of day: 'windy' | 'cold' | 'peak' | 'good' | 'fair' | 'tough' | 'skip' (null only with no data).
 * Priority: windy, then cold, then the bite tier. Wind first because it decides whether and where
 * open water is safe; cold next because it is what a person feels and dresses for; the tier last
 * because the score and verdict sit right beside the line, so nothing about the bite is lost.
 * Accepts a bite-statewide day ({tier, score, inputs:{wind_mph, high_f}, hours:[{wind_mph}]}) or the
 * home page's #bs-data day ({tier, wind_mph, high_f}). With no known tier, the score decides.
 */
export function classifyDay(day) {
  if (!day) return null;
  const inp = day.inputs || {};
  const wind = num(inp.wind_mph) ?? num(day.wind_mph);
  const gust = Math.max(-1, ...(Array.isArray(day.hours) ? day.hours : []).map((h) => num(h && h.wind_mph) ?? -1));
  if ((wind != null && wind >= WINDY_MPH) || gust >= HOUR_GUST_MPH) return 'windy';
  const high = num(inp.high_f) ?? num(day.high_f);
  if (high != null && high <= COLD_HIGH_F) return 'cold';
  if (TIERS.includes(day.tier)) return day.tier;
  const score = num(day.score);
  return score == null ? null : tierOf(score);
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
