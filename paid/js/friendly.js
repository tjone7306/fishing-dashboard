// b4u.fish: the friendly, personal line on the bite cards (paid/bite.html, and the bite dial at the
// top of index.html through gate.js).
//
// Who sees it: only a signed-in person WITH a screen name, and only while "Friendly messages" is on
// (switch on the pass page, on by default). The Checkout name and the masked email are never used
// here. Every day gets a named line, good or bad. When a cold or windy warning applies, the line
// names BOTH the weather and the bite (a strong bite on a cold day says so), so neither is hidden.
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
  // Bite tier + weather: both are named, so good bite news is never lost to the weather and a real
  // weather warning is never lost to the bite.
  peak_cold: [
    '{name}, bite’s strong but it’s cold out there.',
    'Great bite, {name}, cold air. Layer up and go anyway.',
    '{name}, the fish are on and it’s cold. Gloves, then go.',
    'Top bite on the board, {name}, but it’s a cold one. Dress for it.',
    '{name}, it’s cold, but the bite is about as good as it gets.',
  ],
  good_cold: [
    '{name}, the bite’s decent, but it’s cold. Layers and a thermos.',
    'Good bite, cold air, {name}. Worth it if you dress right.',
    '{name}, solid bite, chilly air. Start late and stay warm.',
    'Hey {name}, the fish should bite, but it’s cold. Bundle up.',
  ],
  fair_cold: [
    '{name}, so-so bite and cold air. Dress warm, expect modest.',
    'Fair bite, cold day, {name}. Coffee, layers and patience.',
    'Hey {name}, middle-of-the-road bite and a cold one. Bundle up.',
    '{name}, the bite’s average and it’s chilly. Your call, but dress for it.',
  ],
  tough_cold: [
    '{name}, tough bite and it’s cold. That’s a long, slow outing.',
    'Hey {name}, slow fish and cold air. Go if you like a challenge.',
    'Cold and a tough bite, {name}. Layers, snacks and patience.',
    '{name}, the bite’s a grind and it’s chilly. Your call.',
  ],
  skip_cold: [
    'Honestly, {name}? Cold and a weak bite. This one’s a skip.',
    '{name}, poor bite and it’s cold. The couch is warmer.',
    '{name}, the fish won’t bite much and it’s cold. Re-spool by the heater.',
    'Hey {name}, cold air, slow fish. Save the gas.',
  ],
  peak_windy: [
    '{name}, the bite’s strong, but it’s windy out there. Pick your cove.',
    'Great bite, {name}, but the wind’s up. Fish the sheltered side.',
    '{name}, the fish are on, and so is the wind. Tuck in behind a point.',
    'Best bite going, {name}, but it’s gusty. Small boats, stay close.',
  ],
  good_windy: [
    '{name}, decent bite, but it’s windy. Find calm water and fish it.',
    'Good bite, rough wind, {name}. Pick a cove and stay out of the chop.',
    'Hey {name}, the fish should bite, but the wind won’t help. Stay sheltered.',
    '{name}, solid bite, gusty air. Worth it if you know a calm cove.',
  ],
  fair_windy: [
    '{name}, average bite and it’s windy. Find a cove or sleep in.',
    'Fair bite, gusty air, {name}. Fish the sheltered side if you go.',
    'Hey {name}, so-so bite, and the wind’s up. Expect chop.',
    '{name}, middle-of-the-road bite, and the wind won’t make it easier.',
  ],
  tough_windy: [
    '{name}, tough bite and it’s windy. Hard to sell that one.',
    'Hey {name}, slow fish and a stiff wind. Go only if you like the grind.',
    'Windy with a tough bite, {name}. Stay sheltered if you go.',
    '{name}, the bite’s a grind and the wind’s up. Your call.',
  ],
  skip_windy: [
    '{name}, weak bite and it’s windy. Easy one to skip.',
    'Honestly, {name}? Windy, and the fish aren’t biting. Skip it.',
    'Hey {name}, poor bite, rough wind. Tie leaders at home.',
    '{name}, the wind’s up and the bite’s down. The couch wins this one.',
  ],
  // Cold AND windy. A strong bite (peak or good) says so; otherwise the bite is named plainly and the
  // weather leads, since the score and verdict sit right beside the line.
  strong_cold_windy: [
    '{name}, the bite’s good, but it’s cold and windy. Dress warm, fish a cove.',
    'Good bite, rough weather, {name}. Cold wind, so layer up and stay sheltered.',
    'Hey {name}, strong bite, cold wind. Worth it with layers and a calm cove.',
    '{name}, the fish are biting, but it’s cold and gusty. Dress for both.',
  ],
  cold_windy: [
    '{name}, it’s cold and windy. Bite or no bite, that’s the headline.',
    'Cold wind, {name}. The bite won’t make up for numb hands.',
    'Hey {name}, cold and gusty. Whatever the fish do, dress for both.',
    '{name}, wind and cold together. Dress first, think about the fish second.',
  ],
};

/** Kinds whose line carries a cold or wind warning (the CSS gives them the blue heads-up border). */
export const WEATHER_KINDS = Object.keys(LINES).filter((k) => /(^|_)(cold|windy)$/.test(k));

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
 * Kind of day, a key of LINES (null only with no tier, no score and no weather):
 *  - no warning:          'peak' | 'good' | 'fair' | 'tough' | 'skip'
 *  - cold OR windy:       '<tier>_cold' | '<tier>_windy'   (e.g. 'peak_cold', 'skip_windy')
 *  - cold AND windy:      'strong_cold_windy' for peak or good, else 'cold_windy'
 *  - warning, no tier:    'cold' | 'windy' | 'cold_windy'
 * Nothing wins over anything else any more: a real cold or wind warning and the bite are both named.
 * Wind (day-average WINDY_MPH+ or any hour HOUR_GUST_MPH+) decides whether and where open water is
 * safe; cold (high at or below COLD_HIGH_F) is what a person feels and dresses for; the tier is why
 * they would go at all. With both warnings, a strong bite (peak, good) gets its own bank so the good
 * news survives; for fair, tough and skip the cold_windy bank names the bite plainly and the score
 * and verdict sit right beside the line.
 * Accepts a bite-statewide day ({tier, score, inputs:{wind_mph, high_f}, hours:[{wind_mph}]}) or the
 * home page's #bs-data day ({tier, wind_mph, high_f}). With no known tier, the score decides.
 */
export function classifyDay(day) {
  if (!day) return null;
  const inp = day.inputs || {};
  const wind = num(inp.wind_mph) ?? num(day.wind_mph);
  const gust = Math.max(-1, ...(Array.isArray(day.hours) ? day.hours : []).map((h) => num(h && h.wind_mph) ?? -1));
  const windy = (wind != null && wind >= WINDY_MPH) || gust >= HOUR_GUST_MPH;
  const high = num(inp.high_f) ?? num(day.high_f);
  const cold = high != null && high <= COLD_HIGH_F;
  const score = num(day.score);
  const tier = TIERS.includes(day.tier) ? day.tier : score == null ? null : tierOf(score);
  if (cold && windy) return tier === 'peak' || tier === 'good' ? 'strong_cold_windy' : 'cold_windy';
  if (cold || windy) { const w = cold ? 'cold' : 'windy'; return tier ? `${tier}_${w}` : w; }
  return tier;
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
