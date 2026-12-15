// Marketplace text rules (worker/src/market/rules.js, screen.js): cleaning, contact info, addresses, prohibited
// items, family-friendly words, prices, photos-only. Pure functions: no Worker, no database, no network.
import { describe, it, expect } from 'vitest';
import { validateListing, cleanLine, cleanMultiline, hasContact, hasStreetAddress, checkProhibited, searchText, PRICE_MAX, MAX_PHOTOS } from '../src/market/rules.js';
import { fold, notFamilyFriendly } from '../src/market/screen.js';

const REEL = { title: 'Shimano Stradic 3000 spinning reel', category: 'rods_reels', condition: 'like_new', price: 120, area: 'North Phoenix', lake: 'pleasant', description: 'Smooth drag.' };
const v = (over, cur) => validateListing({ ...REEL, ...over }, cur);

describe('contact info never gets into a listing', () => {
  const refused = [
    ['plain', '602-555-1234'], ['spaced dashes', '602 - 555 - 1234'], ['brackets', '(602) 555-1234'], ['slashes', '602/555/1234'], ['en dashes', '602–555–1234'],
    ['bullets', '602•555•1234'], ['plus one', '+1 602 555 1234'], ['no separators', '6025551234'], ['one by one', '6 0 2 5 5 5 1 2 3 4'],
    ['letter O', '6O2-555-1234'], ['words and digits', 'six 0 2 five five five 1234'], ['all words', 'six oh two five five five one two three four'],
    ['full-width digits', '６０２-５５５-１２３４'], ['Arabic digits', '٦٠٢-٥٥٥-١٢٣٤'], ['zero-width between digits', '602‍555‍1234'],
    ['seven digits after text', 'text 555-1234'], ['seven digits after call', 'Call me: 555 1234'],
    ['email', 'bob@example.com'], ['email (at)', 'bob (at) example.com'], ['email dot com', 'bob at gmail dot com'], ['mailbox name only', 'bob.fishes at gmail'],
    ['Cyrillic look-alikes', 'bob@gmаil.cоm'], ['link', 'https://example.test/x'], ['bare domain', 'see mystore.shop for more'], ['spaced domain', 'mystore . com'],
    ['bracketed dot', 'mystore[.]com'], ['word dot', 'mystore (dot) com'], ['handle', '@bassguy22'], ['handle after a colon', 'IG:@bassguy22'], ['handle in brackets', '(@bassguy22)'],
    ['insta name', 'insta: bassguy22'], ['WhatsApp', 'message on WhatsApp'], ['Telegram', 'I am on telegram'],
  ];
  it.each(refused)('%s', (_, s) => {
    expect(hasContact(s)).toBe(true);
    expect(v({ description: `Nice reel. ${s} thanks` })).toMatchObject({ error: 'contact_info', field: 'description' });
  });
  it.each(['Lowrance HDS-12 Live 000-15982-001', 'Serial number 12345678', 'Part 8M0084521', '2015 Mercury 115 hp, 450 hours', 'Text me, 2015 115 hp 450 hours',
    '$40 each, 2 @ $40', 'runs great @5000 rpm', 'Garmin 93sv, 455/800 kHz', 'Rods 7\'0", 7\'2" and 7\'6"', 'Reels 1000, 2500, 3000 and 4000', 'Lures in sizes 100 200 3000',
    'Smooth reel.Net included', 'Message me on b4u.fish', 'Also listed on Facebook Marketplace', 'GPS signal: strong', 'Snap: size 2 swivels', '6.5 x 10.25 x 3.75'])('gear text passes: %s', (s) => {
    expect(hasContact(s)).toBe(false);
  });
  it('b4u.fish is allowed but is not a cover for another site', () => {
    for (const s of ['b4u.fish.example.com', 'notb4u.fish', 'b4u.fish/go?x', 'me@b4u.fish']) expect(hasContact(s), s).toBe(true);
  });
  it('checks title, area and description, and says which field', () => {
    expect(v({ title: 'Reel 602-555-1234' })).toMatchObject({ error: 'contact_info', field: 'title' });
    expect(v({ area: 'Mesa 6025551234' })).toMatchObject({ error: 'contact_info', field: 'area' });
    expect(v({ description: 'x\n\nbob@example.com' }).message).toMatch(/Message seller/);
  });
});

describe('street addresses', () => {
  it.each(['Pickup at 1234 W Main St', '21 North 7th Avenue', '4521 Desert Willow Lane', 'I live at 18801 N. Tatum Blvd'])('refused: %s', (s) => {
    expect(hasStreetAddress(s)).toBe(true);
    expect(v({ description: s })).toMatchObject({ error: 'bad_field', field: 'description' });
  });
  it.each(['115 hp direct drive', '12 volt system, 24 way panel', 'Meet near Bell Road', '2008 Tracker Pro 170', '150 yards of braid', '55 lb thrust, 60 inch shaft', '$450 Minn Kota Drive'])('passes: %s', (s) => {
    expect(hasStreetAddress(s)).toBe(false);
  });
});

describe('prohibited items', () => {
  it.each([
    ['Never fired pistol', 'firearms'], ['No box. Pistol works great', 'firearms'], ['Not used much, rifle', 'firearms'], ['G​l​ock 19', 'firearms'],
    ['Ruger pіstol', 'firearms'], // Cyrillic i
    ['No trades, shipping available', 'shipping'], ['Cash only, no trades, shipping $20', 'shipping'], ['No holds, can ship', 'shipping'], ['No holds. Shipping extra', 'shipping'],
    ['No lowballs, buyer pays shipping', 'shipping'], ['Willing to ship', 'shipping'], ['I will wire the money', 'shipping'],
    ['Live shiners, 2 dozen', 'live_animals'], ['Cooler full of live bait', 'live_animals'],
  ])('refused: %s', (s, rule) => expect(checkProhibited(s)).toMatchObject({ verdict: 'refuse', rule }));
  it.each([
    'No shipping', 'No shipping, escrow, gift cards or crypto', 'No trades or shipping', 'Cannot ship it', "Can't ship, won't ship it", 'Shipping is not available', 'Shipping not available',
    'Local pickup, no trades, shipping, or holds', 'No guns please', 'This is not a gun',
    'Pistol grip casting rod', 'Pistol grips x2', 'Penn live bait reel', 'Live bait rods', 'Great for live bait', 'Keeps live fish healthy', 'Live fish targets on screen', 'No live bait ever used',
    'Explosive topwater strikes', 'Dynamite Baits boilies', 'Easy to wire the transducer', 'Spray gun and heat gun', 'Comes in the original shipping box', 'Humminbird Helix 455 kHz',
  ])('fine: %s', (s) => expect(checkProhibited(s)).toEqual({ verdict: 'ok' }));
  it('softer signals go to review, not live', () => {
    for (const s of ['Venmo only', 'Not cheap. Deposit required', 'My agent will collect it', 'Case of beer', 'Kill switch under recall']) expect(checkProhibited(s).verdict, s).toBe('review');
    expect(checkProhibited('No deposit required').verdict).toBe('ok');
  });
});

describe('family friendly', () => {
  it('numbers and product words are not swearing (455 kHz used to be refused)', () => {
    for (const s of ['Lowrance 83/200/455/800 kHz', '455', 'Humminbird 717', 'sizes 4-5-5', 'Fire retardant life vest', 'Peacock bass jig', 'Bass assist hooks']) expect(notFamilyFriendly(s), s).toBe(false);
    expect(v({ title: 'Garmin GT52 455 kHz transducer' }).value.title).toBe('Garmin GT52 455 kHz transducer');
  });
  it('real ones are still refused, also in disguise', () => {
    for (const s of ['piece of shit', 'sh1t reel', 'f u c k', 'b​itch']) expect(v({ description: s }), s).toMatchObject({ error: 'bad_field', field: 'description' });
  });
});

describe('cleaning', () => {
  it('invisible characters are dropped (words stay whole), bidi overrides and markup too', () => {
    expect(cleanLine('St­radic‮ <b>3000</b>\u0000x')).toBe('Stradic b3000/b x');
    expect(cleanMultiline('One Two​\r\nThree\t4')).toBe('One\nTwo\nThree 4');
  });
  it('emoji families stay whole; a joiner between letters or digits goes', () => {
    expect(cleanMultiline('Fun for 👨‍👩‍👧')).toBe('Fun for 👨‍👩‍👧');
    expect(cleanMultiline('a‍b 1‍2')).toBe('ab 12');
  });
  it('fold reads other scripts\' digits and look-alike letters', () => {
    expect(fold('１２٣४ Ѕhор é')).toBe('1234 Shop e');
  });
  it('lengths count characters, not bytes; emoji-only titles are refused', () => {
    expect(v({ title: 'é'.repeat(80) }).value.title).toHaveLength(80);
    expect(v({ title: '🎣🎣🎣🎣🎣' }).field).toBe('title');
    expect(v({ title: '🎣'.repeat(81) }).field).toBe('title');
    expect(v({ description: 'x'.repeat(2000) }).value.description).toHaveLength(2000);
    expect(v({ description: null }).value.description).toBe('');
  });
});

describe('prices', () => {
  it.each([[0, 0], [1, 1], [PRICE_MAX, PRICE_MAX], ['45', 45], ['$45', 45], ['$1,250', 1250], ['250,000', 250000], ['1250.00', 1250], [' $ 9 ', 9]])('%j -> %i', (p, n) => expect(v({ price: p }).value.price).toBe(n));
  it.each([-1, 0.5, 12.5, PRICE_MAX + 1, NaN, Infinity, null, undefined, '', 'free', '12,50', '1,25', '1.250', '1e3', '-5', '250001', true, [5], {}])('refused: %j', (p) => expect(v({ price: p }).field).toBe('price'));
});

describe('photos only', () => {
  it('ids only: no files, links or video; at most the limit; repeats collapse', () => {
    for (const photos of [['https://x.test/a.jpg'], ['clip.mp4'], ['data:image/png;base64,AA'], [{ id: 'ph_abcdef' }], 'nope', [''], Array.from({ length: MAX_PHOTOS + 1 }, (_, i) => `ph_abcdef${i}`)]) {
      expect(v({ photos }).field, JSON.stringify(photos)).toBe('photos');
    }
    expect(v({ photos: ['ph_abcdef', 'ph_abcdef'] }).value.photos).toEqual(['ph_abcdef']);
    for (const k of ['video', 'videos', 'media']) expect(v({ [k]: ['vd_abcdef'] })).toMatchObject({ field: 'photos', message: expect.stringMatching(/no video/) });
  });
});

describe('edits', () => {
  const cur = { ...REEL, region: 'central', photos: [] };
  it('missing fields keep their value; another lake brings its region', () => {
    expect(validateListing({ price: 90 }, cur).value).toMatchObject({ title: REEL.title, price: 90, lake: 'pleasant', region: 'central' });
    expect(validateListing({ lake: 'havasu' }, cur).value).toMatchObject({ lake: 'havasu', region: 'colorado_river' });
    expect(validateListing({ lake: '' }, cur).value).toMatchObject({ lake: null, region: 'central' });
    expect(validateListing({ lake: 'havasu', region: 'central' }, cur).field).toBe('region');
  });
  it('wanted ads are refused, "Looking" inside a title is fine', () => {
    for (const title of ['Wanted: kayak', 'WTB Lowrance', 'ISO trolling motor', 'Want to buy reels', 'In search of a trailer']) expect(v({ title }).field, title).toBe('title');
    expect(v({ title: 'Good looking jon boat' }).value).toBeTruthy();
  });
  it('search text holds only plain lower-case words', () => {
    expect(searchText({ title: `St. Croix 7'2" Rod%_`, description: 'Señor', area: 'Mesa' })).toBe('st croix 7 2 rod senor mesa');
  });
});
