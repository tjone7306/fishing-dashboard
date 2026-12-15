// b4u.fish walkthrough: the tour steps and the guide sections, as DATA, plus the small pure helpers
// that filter them. No DOM access at import time, so node can test this file directly
// (tests/walkthrough_data.test.mjs). docs/WALKTHROUGH.md explains how to add a step or a section.
//
// FLAGS. A step or section may carry `requires: 'FLAG'` (or a list: all must be on). It is shown only
// when that flag is exactly `true` in the flag set built by loadFlags():
//   - every boolean in PAID_CONFIG (paid/js/paid-config.js): SOCIAL_PLANS, SOCIAL_CHAT,
//     PAID_UI_ON_FREE_PAGES, PAYWALL_HIDES_FREE_FEATURES;
//   - every boolean in WALKTHROUGH_CONFIG.SITE_FLAGS (walkthrough/walkthrough-config.js).
// So when Tim turns a feature on later (for example SOCIAL_CHAT), its step / section appears by itself.
// An unknown or missing flag counts as OFF. No `requires` = always shown.
//
// COPY RULES: plain friendly words, US units (ft, mph, °F), no promises the site does not keep, and
// nothing about features that are only in the iPhone app.
import { WALKTHROUGH_CONFIG } from './walkthrough-config.js';

export const PREVIEW_KEY = 'b4u_walkthrough_preview';   // '1' = this browser asked for the preview (?walkthrough=1)
export const REPLAY_HASH = '#replay-tour';               // the guide's "Replay the tour" opens the dashboard with this hash
export const GUIDE_URL = '/guide/';
export const HOME_URL = '/';
export const storageKey = version => 'b4u_walkthrough_v' + version;   // versioned: a new version shows the tour once more

// ------------------------------------------------------------------ tour steps
// page:     'home' (the dashboard) or 'lake' (a lake guide page).
// targets:  CSS selectors, first VISIBLE match wins. None visible = the step is skipped.
// present:  optional selector that must also exist on the page (for "only when this is on screen").
export const TOUR_STEPS = [
  // ---- dashboard
  { id: 'bite', page: 'home', targets: ['#hero .hx-band', '#hero .hx-gauge'],
    title: 'Start with the bite score',
    body: 'This dial rates today\'s Phoenix-area bite from 0 to 100. The big headline is the short answer: go, pick your window, or save the gas.',
    tip: 'The chips beside it show today\'s high, low, wind, sky and moon.' },
  { id: 'hourly', page: 'home', targets: ['#hero-hourly'],
    title: 'Pick your hours',
    body: 'Today\'s temperature hour by hour, from 6 AM to 11 PM, with the high, the low and where it stands right now.' },
  { id: 'week', page: 'home', targets: ['#fcst-7day'],
    title: 'Pick your day',
    body: 'Seven days of weather, each with its own bite score. Tap a day for hour-by-hour temperature, wind and rain chance.',
    tip: 'The Pick line under the tiles names the best day this week.' },
  { id: 'lakes', page: 'home', targets: ['#snap-list details.lake-card > summary', '#snap-list details.lake-card', '#snap-list'],
    title: 'Pick your lake',
    body: 'Each card shows how full the lake is, the water elevation in feet and how fresh the reading is. A trophy badge means a tournament is coming, so expect a busy ramp.',
    tip: 'Tap a card to open that lake\'s guide.' },
  { id: 'going', page: 'home', requires: 'SOCIAL_PLANS', targets: ['#snap-list .b4u-going'],
    title: 'See who\'s going',
    body: 'This chip shows how many web pass members plan to fish this lake today. Counts only, never names.' },
  { id: 'pass-extras', page: 'home', requires: 'PAID_UI_ON_FREE_PAGES', present: '#b4u-premium-previews .b4u-locked',
    targets: ['#b4u-premium-previews'],
    title: 'Extras with the web pass',
    body: 'The web pass adds 3D lake cross-sections, bite scores for all 15 lakes side by side, and the best time to fish hour by hour.',
    tip: 'Tap a box to see how to unlock it.' },
  { id: 'pass-member', page: 'home', requires: 'PAID_UI_ON_FREE_PAGES', targets: ['#b4u-premium-previews .b4u-pass-bar'],
    title: 'Your web pass',
    body: 'Your pass links live here: bite scores and best times for all 15 lakes, and the 3D cross-sections.' },
  { id: 'help-home', page: 'home', targets: ['.b4u-wt-help'],
    title: 'Help is always here',
    body: 'Tap Help any time for a plain guide to every tool on b4u.fish. You can replay this tour from there.' },

  // ---- lake guide page
  { id: 'lake-map', page: 'lake', targets: ['#map-card'],
    title: 'The lake map',
    body: 'Today\'s waterline, the boat ramps and the seasonal fish zones. Zones are general areas, not exact spots, and the map is not for navigation.' },
  { id: 'lake-live', page: 'lake', targets: ['#live-stats', '.card.live'],
    title: 'Today\'s conditions',
    body: 'Water level in feet, percent full, storage, the Phoenix-area bite and the local high and low, with the date of the reading.' },
  { id: 'lake-anglers', page: 'lake', requires: 'SOCIAL_PLANS', targets: ['p.b4u-anglers'],
    title: 'Anglers heading here',
    body: 'How many anglers plan to fish this lake. It shows once 3 or more are going. Counts only, never names.',
    tip: 'Web pass members can add their own plan with "I\'m going".' },
  { id: 'lake-tournaments', page: 'lake', targets: ['[data-upcoming-tournaments]'],
    title: 'Upcoming tournaments',
    body: 'Tournament days mean a busy ramp and pressured fish. Check these dates before you pick your day.' },
  { id: 'help-lake', page: 'lake', targets: ['.b4u-wt-help'],
    title: 'Help is always here',
    body: 'Tap Help any time for a plain guide to every tool on b4u.fish.' },
];

// ------------------------------------------------------------------ guide sections
// group: one of GUIDE_GROUPS[].id.   where: where to find it.   what: what it shows.
// use: how it helps decide where / when to fish.   link: optional { href, label }.
export const GUIDE_GROUPS = [
  { id: 'when', title: 'When to go', lead: 'Start here: is the bite worth the drive, and which day and hours look best?' },
  { id: 'where', title: 'Where to go', lead: 'Then pick the lake: how full it is, how busy it will be and what to expect when you get there.' },
  { id: 'pass', title: 'Web pass extras', lead: 'Optional extras for anglers who want every lake scored and a look at the lake bed.' },
  { id: 'more', title: 'Good to know', lead: '' },
];

export const GUIDE_SECTIONS = [
  // ---- when
  { id: 'bite-score', group: 'when', title: 'Bite score and headline',
    where: 'Top of the dashboard: the round dial and the big headline beside it.',
    what: 'One score from 0 to 100 for today\'s Phoenix-area bite, with a plain verdict such as "Solid bite — get out there" or "Slow bite — save the gas".',
    use: 'Check it first. A high score says go today. A low one says wait for a better day or plan a short trip around the best hours.',
    link: { href: '/#hero', label: 'Open the dashboard' } },
  { id: 'today-weather', group: 'when', title: 'Today\'s weather and hourly graph',
    where: 'Beside the dial: five small chips and the "Today\'s hourly" graph.',
    what: 'Today\'s high and low in °F, wind direction and speed in mph, cloud cover and the moon phase. The graph tracks the temperature from 6 AM to 11 PM and marks the high, the low and right now.',
    use: 'Use it to pick your hours: the cool end of a hot day, the warm middle of a cold one, and a launch time before the wind picks up.' },
  { id: 'week', group: 'when', title: '7-Day Outlook',
    where: 'Just under the top panel on the dashboard.',
    what: 'A tile for each of the next seven days with the weather, the high and low, the wind, the rain chance and that day\'s bite score. Tap a tile for hour-by-hour temperature, wind and rain chance. The "Pick" line names the best day of the week.',
    use: 'Choosing between Saturday and Sunday? Compare the two bite scores, then tap each day and look for calm wind and no rain in the hours you would be on the water.',
    link: { href: '/#fcst-7day', label: 'See the 7-Day Outlook' } },
  { id: 'moon', group: 'when', title: 'Moon Calendar',
    where: 'Below the lake cards: tap "Moon Calendar" to open it.',
    what: 'The moon phase and how lit it is for every day this month, with the next full and new moon called out.',
    use: 'Full and new moons, and the three days before each, are usually the strongest feeding times. Use it when you plan a trip a week or two ahead.',
    link: { href: '/#moon-card', label: 'Open the Moon Calendar' } },

  // ---- where
  { id: 'lake-cards', group: 'where', title: 'Lake cards: water level',
    where: 'The "Lakes" list on the dashboard, one card per lake.',
    what: 'Percent full, the water elevation in feet and how far below full the lake is, plus a tag such as "Near full", "Below avg" or "Low". The small badge shows how fresh the reading is. A note appears when a lake is lowered or closed.',
    use: 'Level changes where fish hold and which ramps work. The "below full" number is also your boat-graph offset: enter it so charted depths match the real depth today.',
    link: { href: '/#snap-list', label: 'See the lake cards' } },
  { id: 'sort-distance', group: 'where', title: 'Nearest lakes first',
    where: 'The line just above the lake cards.',
    what: 'If you allow location, the cards sort by distance from you and each one shows the miles. If you say no, they stay in the usual order.',
    use: 'A quick way to weigh a longer drive against a fuller or quieter lake. Your location is used on your device to sort the list.' },
  { id: 'tournament-badges', group: 'where', title: 'Tournament badges',
    where: 'The trophy badge on a lake card, and the "Upcoming tournaments" list on each lake guide.',
    what: 'The next tournament on that lake, with its date and series. The badge turns orange when it is within a week.',
    use: 'Tournament days mean a crowded ramp at dawn and pressured fish. Pick another lake or another day, or launch after the field has gone.' },
  { id: 'lake-guides', group: 'where', title: 'Lake guides',
    where: 'Tap any lake card, or use the "Lake guides" links at the bottom of the dashboard.',
    what: 'A page per lake: a map with today\'s waterline, boat ramps and seasonal fish zones; today\'s level and weather; upcoming tournaments; the fish species; spring, summer and fall-winter patterns; driving directions; and common questions.',
    use: 'Read it the night before. The seasonal patterns tell you where to start, and the map shows the ramps and the general areas to try. The map is stylized and not for navigation.',
    link: { href: '/lake/az/', label: 'All Arizona lake guides' } },
  { id: 'anglers', group: 'where', title: 'Anglers heading here', requires: 'SOCIAL_PLANS',
    where: 'On a lake guide, under "Today\'s live conditions".',
    what: 'A single line such as "5 anglers heading here this weekend". It appears once 3 or more anglers have said they are going. Counts only, never names.',
    use: 'A busy lake can mean the bite is on, and it can also mean a full ramp. Web pass members can add their own plan with "I\'m going" and cancel it any time.' },
  { id: 'card-details', group: 'where', title: 'Fish-structure map and Focus mode', requires: 'LAKE_CARD_DETAILS',
    where: 'Inside an opened lake card on the dashboard.',
    what: '"Show fish-structure map" plots the Arizona Game and Fish habitat sites with the depth over each one at today\'s level. "Fish here today" starts Focus mode, which reminds you every hour to reload for fresh conditions.',
    use: 'Use the structure map to find brush in the 8 to 25 ft sweet spot at today\'s level, and Focus mode to keep conditions current while you fish.' },
  { id: 'watersheds', group: 'where', title: 'Salt, Verde and CAP Watersheds',
    where: 'Below the lake cards: tap "Salt, Verde & CAP Watersheds".',
    what: 'How much water the whole reservoir system holds, how full it is, and how that compares with yesterday and with a year ago.',
    use: 'It shows the trend. A system that is filling means rising lakes and newly flooded cover. A falling one means fish pull out to deeper structure.',
    link: { href: '/#ws-card', label: 'Open the watershed card' } },

  // ---- web pass
  { id: 'pass', group: 'pass', title: 'The web pass', requires: 'PAID_UI_ON_FREE_PAGES',
    where: 'The three boxes near the bottom of the dashboard, or the web pass page.',
    what: 'An optional pass with a free trial. It unlocks the three extras below. Everything else on b4u.fish stays free.',
    use: 'Worth a look if you fish beyond the Phoenix lakes or want the best hours picked for you.',
    link: { href: '/paid/pass.html', label: 'About the web pass' } },
  { id: 'pass-bite', group: 'pass', title: 'Bite scores for all 15 lakes', requires: 'PAID_UI_ON_FREE_PAGES',
    where: 'The "Bite scores, lake by lake" page (web pass).',
    what: 'Every lake scored with its own forecast, side by side, for today and the days ahead.',
    use: 'The quickest answer to "which lake this weekend?": sort out the top scores, then check the level and the tournaments for those lakes.',
    link: { href: '/paid/bite.html', label: 'Bite scores, lake by lake' } },
  { id: 'pass-hours', group: 'pass', title: 'Best time to fish, hour by hour', requires: 'PAID_UI_ON_FREE_PAGES',
    where: 'On the same page: pick a lake to see its hours (web pass).',
    what: 'An hour-by-hour score from 0 to 100 for the lake you pick. Gold bars mark the best two-hour windows.',
    use: 'Plan your launch around a gold window, so you are already on your best spot when it starts.',
    link: { href: '/paid/bite.html', label: 'Best time to fish' } },
  { id: 'pass-3d', group: 'pass', title: '3D lake cross-sections', requires: 'PAID_UI_ON_FREE_PAGES',
    where: 'The 3D page (web pass).',
    what: 'The lake bed in 3D with the water at today\'s level. Drag with one finger to turn it, pinch to zoom, and tap two points to draw a depth cross-section.',
    use: 'Find the points, channels and drop-offs worth fishing at today\'s level before you leave the house. It is a planning view, not a depth survey.',
    link: { href: '/paid/3d.html', label: 'Open the 3D view' } },
  { id: 'pass-going', group: 'pass', title: 'Planning to go', requires: ['PAID_UI_ON_FREE_PAGES', 'SOCIAL_PLANS'],
    where: 'On the bite page and on each lake guide (web pass).',
    what: 'Mark the day you plan to fish a lake. Members see a small "going today" count on the dashboard lake cards.',
    use: 'See which lakes are drawing a crowd before you commit. Only counts are shared, never who is going.' },
  { id: 'pass-chat', group: 'pass', title: 'Member messages', requires: ['PAID_UI_ON_FREE_PAGES', 'SOCIAL_CHAT'],
    where: 'The inbox button on the web pass pages.',
    what: 'One-to-one messages between web pass members.',
    use: 'Compare notes with another angler before a trip.' },

  // ---- more
  { id: 'freshness', group: 'more', title: 'How fresh the numbers are',
    where: '"Last updated" at the top of the dashboard, and the small badge on each lake card.',
    what: 'The dashboard refreshes several times a day. Lake Pleasant reads live; the other lakes come from the daily reservoir report. When a source has no reading, the site shows NA and never a guess.',
    use: 'Check the badge before you trust a level. "today" is current; an older date means the source has not published yet.' },
  { id: 'toolkit', group: 'more', title: 'Fishing and boat toolkit',
    where: 'Near the bottom of the dashboard.',
    what: 'Companion apps: B4UFish for iPhone (coming soon), LimitLock for tournament culling and Live BMS for boat batteries. The green button below them buys an Arizona fishing license.',
    use: 'Handy on the water, and a quick way to make sure your license is current before you launch.',
    link: { href: '/#apps', label: 'See the toolkit' } },
  { id: 'offline', group: 'more', title: 'At the lake with weak signal',
    where: 'Nothing to tap.',
    what: 'After you have opened the dashboard once, your phone keeps the last copy it loaded.',
    use: 'Open b4u.fish before you leave cell coverage. If the signal drops, you still see the last numbers you loaded. Check "Last updated" to see how old they are.' },
  { id: 'privacy', group: 'more', title: 'Privacy',
    where: 'The Privacy link at the bottom of every page.',
    what: 'How b4u.fish handles your information. This tour only remembers, on this device, that you have seen it.',
    use: '',
    link: { href: '/privacy/', label: 'Read the privacy page' } },
];

// ------------------------------------------------------------------ pure helpers
const asList = v => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** True when every flag the item requires is exactly true (unknown / missing flag = off). */
export function flagsAllow(item, flags) {
  return asList(item && item.requires).every(name => !!flags && flags[name] === true);
}
export const filterByFlags = (items, flags) => items.filter(it => flagsAllow(it, flags));

/** Steps for a page kind ('home' | 'lake'), flag-filtered, in order. Unknown kind = no tour. */
export const tourSteps = (kind, flags) => filterByFlags(TOUR_STEPS.filter(s => s.page === kind), flags);

/** Guide content: [{ ...group, sections: [...] }], flag-filtered; groups left empty are dropped. */
export function guideGroups(flags) {
  return GUIDE_GROUPS
    .map(g => ({ ...g, sections: filterByFlags(GUIDE_SECTIONS.filter(s => s.group === g.id), flags) }))
    .filter(g => g.sections.length);
}

/** 'home' | 'hub' | 'lake' | 'guide' | null for a location.pathname. */
export function pageKind(pathname) {
  const p = String(pathname || '');
  if (p === '/' || p === '/index.html') return 'home';
  if (/^\/lake\/az\/(index\.html)?$/.test(p)) return 'hub';
  if (/^\/lake\/az\/[a-z0-9-]+\/(index\.html)?$/.test(p)) return 'lake';
  if (/^\/guide\/(index\.html)?$/.test(p)) return 'guide';
  return null;
}

/** Only booleans count as flags; site flags cannot override a PAID_CONFIG flag of the same name. */
export function buildFlags(paidConfig, siteFlags) {
  const out = {};
  for (const src of [siteFlags, paidConfig]) {
    for (const [k, v] of Object.entries(src || {})) if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** The live flag set. If paid-config.js cannot be loaded, its flags count as off (flagged items hide). */
export async function loadFlags(importer) {
  let paid = null;
  try {
    const mod = await (importer ? importer() : import('/paid/js/paid-config.js'));
    paid = mod && mod.PAID_CONFIG;
  } catch (e) { paid = null; }
  return buildFlags(paid, WALKTHROUGH_CONFIG.SITE_FLAGS);
}

/** Walkthrough on for this browser: the master switch, or the preview key set by ?walkthrough=1. */
export function isEnabled(config, storage) {
  if (config && config.WALKTHROUGH === true) return true;
  if (!config || config.PREVIEW_PARAM !== true) return false;
  try { return !!storage && storage.getItem(PREVIEW_KEY) === '1'; } catch (e) { return false; }
}

/** Seen-state: { home: 'shown' | 'done' | 'skipped', lake: ... } under the versioned key. */
export function readSeen(storage, version) {
  try {
    const v = JSON.parse((storage && storage.getItem(storageKey(version))) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (e) { return {}; }
}
export function markSeen(storage, version, kind, status) {
  try {
    if (!storage) return false;
    const seen = readSeen(storage, version);
    seen[kind] = status;
    storage.setItem(storageKey(version), JSON.stringify(seen));
    return true;
  } catch (e) { return false; }
}
/** Auto-start once per page kind; never again after the visitor skipped any tour; never when the
 *  browser cannot remember (no storage), so it cannot nag on every visit. */
export function shouldAutoStart(storage, version, kind) {
  if (!storage || (kind !== 'home' && kind !== 'lake')) return false;
  let ok = false;
  try { storage.setItem('b4u_walkthrough_probe', '1'); storage.removeItem('b4u_walkthrough_probe'); ok = true; } catch (e) { ok = false; }
  if (!ok) return false;
  const seen = readSeen(storage, version);
  if (seen[kind]) return false;
  return !Object.values(seen).includes('skipped');
}
