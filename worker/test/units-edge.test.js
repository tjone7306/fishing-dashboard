// Small modules: crypto, tokens, device list, email, local-test guards, paid event, plans paging, names.
import { describe, it, expect } from 'vitest';
import { b64url, b64urlToBytes, hex, hmacHex, safeEqual, randomId } from '../src/crypto.js';
import { signToken, verifyToken, tokenSecrets, bearer } from '../src/token.js';
import { registerDevice, deviceAllowed, deviceIdFrom, checkSignoutToken, signoutLink, DEVICE_HEADER } from '../src/devices.js';
import { normalizeEmail, isDisposable, sendEmail, magicLinkEmail, trialReminderEmail, appCodeEmail } from '../src/email.js';
import { apiBase, e2eEnabled, isLiveKey, isTestKey, withE2EClock } from '../src/guard.js';
import { sendPaidEvent } from '../src/analytics.js';
import { setPlan, cancelPlan, bandedCounts, reconcilePlans, phxDate, validDate, expiryFor, minShow, band, planBlock } from '../src/plans.js';
import { cleanCheckoutName, maskEmail, noteCheckoutName, greetingName, cleanScreenName } from '../src/profile.js';
import { dueKey, entitlement, findBy, newAccount, startTrial } from '../src/store.js';
import { strictEnv, DAY, HOUR } from './edge-helpers.js';

const NOW = Date.UTC(2026, 11, 15, 20, 0, 0);

describe('crypto', () => {
  it('base64url round-trips every byte and takes buffers', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (const n of [0, 1, 2, 3, 255, 256]) expect([...b64urlToBytes(b64url(all.subarray(0, n)))]).toEqual([...all.subarray(0, n)]);
    expect(b64url(all)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(b64url(all.buffer)).toBe(b64url(all));
    expect(hex(new Uint8Array([0, 10, 255]))).toBe('000aff');
  });
  it('HMAC needs a secret and matches RFC 4231 test case 2', async () => {
    for (const s of ['', null, undefined]) await expect(hmacHex(s, 'x')).rejects.toThrow('missing HMAC secret');
    expect(await hmacHex('Jefe', 'what do ya want for nothing?')).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  });
  it('safeEqual: equal strings only, whatever the length or type', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    for (const [a, b] of [['abc', 'abd'], ['abc', 'ab'], ['', 'a'], ['a\0', 'a'], [null, undefined]]) expect(safeEqual(a, b)).toBe(false);
  });
  it('random ids are URL-safe, the right length and different', () => {
    const ids = new Set(Array.from({ length: 200 }, () => randomId()));
    expect(ids.size).toBe(200);
    for (const i of ids) expect(i).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(randomId(18)).toHaveLength(24);
  });
});

describe('tokens', () => {
  it('a correctly signed payload that is not a JSON object with a number exp is refused', async () => {
    const { hmac } = await import('../src/crypto.js');
    const sign = async (text) => { const b = b64url(new TextEncoder().encode(text)); return `v1.${b}.${b64url(await hmac('k', 'v1.' + b))}`; };
    for (const text of ['{', 'null', '5', '"x"', '[]', '{}', '{"exp":"99"}', '']) expect(await verifyToken('k', await sign(text), 1), text).toBeNull();
    expect(await verifyToken('k', await sign('{"exp":2}'), 1)).toEqual({ exp: 2 });
  });
  it('non-strings and wrong shapes are null; no secrets verifies nothing', async () => {
    const tok = await signToken('k', { exp: 9 });
    for (const t of [null, undefined, 5, {}, '', 'v1', 'v1.a', 'v1.a.b.c', 'v0' + tok.slice(2)]) expect(await verifyToken('k', t, 1)).toBeNull();
    for (const s of [[], [null, ''], undefined]) expect(await verifyToken(s, tok, 1)).toBeNull();
    expect(tokenSecrets({ HMAC_SECRET: 'a', HMAC_SECRET_PREVIOUS: 'a' })).toEqual(['a']);
  });
  it('bearer()', () => {
    const b = (h) => bearer(new Request('https://x.example', { headers: h === null ? {} : { Authorization: h } }));
    expect([b(null), b('Bearer'), b('Bearer a b'), b('Basic a'), b('BEARER a'), b('Bearer\ta')]).toEqual([null, null, null, null, 'a', 'a']);
  });
});

describe('device list', () => {
  it('junk entries and missing times on old records do not break it', () => {
    const a = { devices: [null, { id: 'old' }, { id: 'new', at: 5 }] };
    expect(deviceAllowed(a, 'old')).toBe(true);
    expect(deviceAllowed(a, null)).toBe(false);
    expect(registerDevice(a, 'third', 9)).toEqual(['old']);
    expect(a.devices.map((d) => d.id)).toEqual(['third', 'new']);
    expect(deviceAllowed({ devices: [] }, 'x')).toBe(false); // everything signed out
    expect(deviceAllowed({ devices: 'junk' }, null)).toBe(true); // no list = legacy record
  });
  it('device ids: 16 to 64 safe characters', () => {
    const d = (v) => deviceIdFrom(new Request('https://x.example', { headers: v === null ? {} : { [DEVICE_HEADER]: v } }));
    for (const ok of ['a'.repeat(16), 'A-z_9'.repeat(10), 'a'.repeat(64)]) expect(d(ok)).toBe(ok);
    for (const bad of [null, '', 'a'.repeat(15), 'a'.repeat(65), 'a'.repeat(16) + '!', 'a b'.repeat(8)]) expect(d(bad)).toBeNull();
  });
  it('sign-out link: previous secret works in a rotation; expiry is exact', async () => {
    const t = strictEnv();
    const id = 'a'.repeat(32);
    const link = (await signoutLink(t.env, 'https://b4u.fish', id, NOW)).split('#signout=')[1];
    const sec = NOW / 1000;
    expect(await checkSignoutToken(['new', t.env.HMAC_SECRET], link, sec)).toMatchObject({ id, exp: sec + 86400 });
    expect(await checkSignoutToken([t.env.HMAC_SECRET], link, sec + 86399)).toMatchObject({ id });
    expect(await checkSignoutToken([t.env.HMAC_SECRET], link, sec + 86400)).toEqual({ error: 'link_expired' });
    expect(await checkSignoutToken(['new'], link, sec)).toEqual({ error: 'bad_link' });
    expect(await checkSignoutToken([], link, sec)).toEqual({ error: 'bad_link' });
  });
});

describe('email', () => {
  it('normalizeEmail limits and folding', () => {
    expect(normalizeEmail('  B.A.S.S+x+y@GoogleMail.com ')).toBe('bass@gmail.com');
    expect(normalizeEmail('b.ass+x@example.com')).toBe('b.ass@example.com'); // dots only fold at Gmail
    for (const bad of [null, undefined, '', 'x', '+a@x.com', '.@gmail.com', 'a@x', 'a@x.c1', 'a@' + 'b.'.repeat(126) + 'com']) expect(normalizeEmail(bad), String(bad).slice(0, 20)).toBeNull();
  });
  it('disposable domains, including subdomains but not look-alikes', () => {
    for (const d of ['mailinator.com', 'x.mailinator.com', 'a.b.yopmail.com']) expect(isDisposable('a@' + d), d).toBe(true);
    for (const d of ['notmailinator.com', 'mailinator.com.example', 'gmail.com']) expect(isDisposable('a@' + d), d).toBe(false);
    expect(isDisposable('no-at-sign')).toBe(false);
  });
  it('sendEmail: no key = error without a call; provider errors carry the status only; junk success is fine', async () => {
    let n = 0;
    await expect(sendEmail({}, { to: 'a@x.com' }, async () => { n++; })).rejects.toThrow('RESEND_API_KEY not set');
    expect(n).toBe(0);
    const env = { RESEND_API_KEY: 're_test_fake' };
    await expect(sendEmail(env, { to: 'a@x.com' }, async () => new Response('a@x.com blocked', { status: 422 }))).rejects.toThrow(/^resend 422$/);
    expect(await sendEmail(env, { to: 'a@x.com' }, async () => new Response('ok'))).toEqual({});
  });
  it('templates escape links and codes in HTML', () => {
    const evil = 'https://b4u.fish/"><script>x</script>';
    for (const m of [magicLinkEmail({ link: evil, intent: 'signin', signoutLink: evil }), trialReminderEmail({ trialEnd: NOW, buyLink: evil, unsubscribeLink: evil }), appCodeEmail({ code: '<b>1' })]) {
      expect(m.html).not.toContain('<script>');
      expect(m.html).not.toContain('<b>1');
    }
  });
  it('the reminder shows the end in Arizona time, winter and summer', () => {
    const at = (iso) => trialReminderEmail({ trialEnd: Date.parse(iso), buyLink: 'x', unsubscribeLink: 'y' }).text;
    expect(at('2026-12-20T16:30:00Z')).toMatch(/Sunday, December 20 at 9:30\sAM/);
    expect(at('2026-07-20T16:30:00Z')).toMatch(/Monday, July 20 at 9:30\sAM/);
  });
});

describe('local-test guards', () => {
  it('only test keys count, never live, missing or look-alike ones', () => {
    for (const k of ['sk_live_x', 'rk_live_x', '', undefined, null, 'x sk_test_', 'pk_test_x']) expect(isTestKey(k), String(k)).toBe(false);
    for (const k of ['sk_live_x', 'rk_live_x']) expect(isLiveKey(k)).toBe(true);
    for (const k of ['sk_test_x', undefined, 'x sk_live_']) expect(isLiveKey(k)).toBe(false);
    expect(e2eEnabled({ E2E_TEST_CLOCK: 'true', STRIPE_SECRET_KEY: 'sk_live_x' })).toBe(false);
    expect(e2eEnabled({ E2E_TEST_CLOCK: true, STRIPE_SECRET_KEY: 'sk_test_x' })).toBe(false);
    expect(e2eEnabled(null)).toBe(false);
  });
  it('API base: the real host, or plain-http localhost; everything else throws', () => {
    const d = 'https://api.stripe.com';
    expect(apiBase(null, 'B', d)).toBe(d);
    expect(apiBase({ B: d + '//' }, 'B', d)).toBe(d);
    expect(apiBase({ B: 'http://localhost:99/' }, 'B', d)).toBe('http://localhost:99');
    for (const B of ['https://localhost', 'http://localhost.evil.example', 'http://127.0.0.1@evil.example', 'http://127.0.0.2', 'https://api.stripe.com.evil.example', 'http://localhost:99/x']) expect(() => apiBase({ B }, 'B', d), B).toThrow(/must be/);
  });
  it('a live environment is passed through untouched', async () => {
    const env = { STRIPE_SECRET_KEY: 'sk_live_fake', E2E_TEST_CLOCK: 'true' };
    expect(await withE2EClock(env)).toBe(env);
  });
});

describe('server-side paid event', () => {
  const env = { FIREBASE_PROJECT_ID: 'p', FIREBASE_WEB_API_KEY: 'k', POSTHOG_PROJECT_KEY: 'ph' };
  it('each store failing on its own does not stop the other or throw', async () => {
    const run = (f) => sendPaidEvent(env, { id: 'evt_1' }, NOW, f);
    expect(await run(async (u) => { if (u.includes('firestore')) throw new Error('down'); return new Response('{}'); })).toEqual({ firestore: false, posthog: true });
    expect(await run(async (u) => { if (u.includes('posthog')) throw new Error('down'); return new Response('{}'); })).toEqual({ firestore: true, posthog: false });
    expect(await run(async () => new Response('', { status: 500 }))).toEqual({ firestore: false, posthog: false });
  });
  it('no PostHog key: Firestore only', async () => {
    const urls = [];
    await sendPaidEvent({ ...env, POSTHOG_PROJECT_KEY: '' }, { id: 'evt_1' }, NOW, async (u) => { urls.push(u); return new Response('{}'); });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('firestore');
  });
});

describe('plans', () => {
  it('counts are right across several KV list pages', async () => {
    const t = strictEnv({}, 2);
    const d = phxDate(t.now);
    for (let i = 0; i < 7; i++) await setPlan(t.env, { id: 'acct' + i }, i < 5 ? 'pleasant' : 'canyon', d);
    expect((await bandedCounts(t.env, d)).lakes).toEqual({ pleasant: { count: 5 }, canyon: { few: true } });
    expect(await cancelPlan(t.env, { id: 'nobody' }, d)).toEqual({ cancelled: false });
    t.env.ACCOUNTS.m.set('pagg:' + d, '{"pleasant":99}');
    expect((await reconcilePlans(t.env, t.now)).fixed).toEqual([d]);
    expect((await bandedCounts(t.env, d)).lakes.pleasant).toEqual({ count: 5 });
  });
  it('the day changes at Arizona midnight (07:00 UTC), and year ends work', () => {
    const mid = Date.UTC(2027, 0, 1, 7, 0, 0);
    expect([phxDate(mid - 1), phxDate(mid)]).toEqual(['2026-12-31', '2027-01-01']);
    expect(validDate('2027-01-06', mid - 1)).toBe(true);
    expect(validDate('2027-01-07', mid - 1)).toBe(false);
    expect(validDate('2026-12-30', mid - 1)).toBe(false);
    for (const bad of [null, 20261231, '2026-12-31 ', '2026-12-31T00:00', ['2026-12-31'], '2026-1-1']) expect(validDate(bad, mid - 1)).toBe(false);
    expect(expiryFor('2026-12-31') * 1000).toBe(mid + DAY);
  });
  it('plans written late in the day still have an expiry the real KV accepts', async () => {
    const t = strictEnv();
    t.advance(Date.UTC(2026, 11, 14, 6, 59, 59) - t.now); // 11:59:59 PM Arizona, Dec 13
    const d = phxDate(t.now);
    expect(d).toBe('2026-12-13');
    await setPlan(t.env, { id: 'a' }, 'pleasant', d);
    expect(t.env.ACCOUNTS.exp.get('pa:a:' + d)).toBe(t.now + 1000 + DAY);
  });
  it('settings and bands', () => {
    expect([minShow({}), minShow({ SOCIAL_PLANS_MIN_SHOW: 'x' }), minShow({ SOCIAL_PLANS_MIN_SHOW: '0' }), minShow({ SOCIAL_PLANS_MIN_SHOW: '2.9' }), minShow({ SOCIAL_PLANS_MIN_SHOW: '1e9' })]).toEqual([1, 1, 1, 2, 1000]);
    expect([band(NaN), band(0), band(-1), band(2), band(3), band(3, 4)]).toEqual([null, null, null, { few: true }, { count: 3 }, null]);
    expect(planBlock(null, { state: 'paid' }, {})).toBe('pass_required');
  });
});

describe('names', () => {
  it('Checkout names: wrong type, huge, empty after cleaning, or only symbols = none; an all-space cut is none', () => {
    for (const bad of [null, 5, {}, '', '   ', '<>', '123', '-'.repeat(10), 'x'.repeat(501), 'call 480-555-0100', 'me@x.com']) expect(cleanCheckoutName(bad), String(bad).slice(0, 20)).toBeNull();
    expect(cleanCheckoutName('José  Ñandú')).toBe('José Ñandú');
    const a = {};
    expect([noteCheckoutName(a, 'Ann Lee'), noteCheckoutName(a, 'Ann Lee'), noteCheckoutName(a, 'Bo', { onlyIfMissing: true }), noteCheckoutName(a, null)]).toEqual([true, false, false, false]);
    expect(a.checkout_name).toBe('Ann Lee');
  });
  it('masking never shows a whole local part', () => {
    expect([maskEmail('a@x.com'), maskEmail('ab@x.com'), maskEmail('abc@X.com'), maskEmail(''), maskEmail(null), maskEmail('@x.com')]).toEqual(['…@x.com', 'a…@x.com', 'ab…@x.com', 'Signed in', 'Signed in', '…@x.com']);
  });
  it('greeting: nothing useful in the stored name = no greeting', () => {
    for (const a of [null, {}, { screen_name: 5 }, { screen_name: '<>' }, { screen_name: 'Tim', friendly_off: true }]) expect(greetingName(a)).toBeNull();
  });
  it('screen names: emoji count as one character; a link split by invisible characters is still caught', () => {
    expect(cleanScreenName('🐟🐟').reason).toBe('no_letters');
    expect(cleanScreenName('Bo 🐟').name).toBe('Bo 🐟');
    expect(cleanScreenName('Fish' + '🐟'.repeat(20)).name).toBeTruthy();
    expect(cleanScreenName('Fish' + '🐟'.repeat(21)).reason).toBe('too_long');
    expect(cleanScreenName('bass.​com').reason).toBe('contact');
    expect(cleanScreenName('x'.repeat(201)).reason).toBe('too_long');
  });
});

describe('account record', () => {
  it('entitlement order: revoked, paid, trial, free; boundaries are exclusive', () => {
    const a = { paid_until: NOW + 1, trial_end: NOW + 9 };
    expect(entitlement(a, NOW)).toEqual({ state: 'paid', until: NOW + 1 });
    expect(entitlement(a, NOW + 1)).toEqual({ state: 'trial', until: NOW + 9 });
    expect(entitlement(a, NOW + 9)).toEqual({ state: 'free', until: null });
    expect(entitlement({ ...a, revoked: true }, NOW).state).toBe('free');
    expect(entitlement(null, NOW).state).toBe('free');
  });
  it('no trial for anyone who had one, paid, or has a subscription', () => {
    for (const over of [{ trial_start: 1 }, { paid_until: 1 }, { subscription_id: 's' }]) expect(startTrial({ ...newAccount('i', 'e', NOW), ...over }, NOW, 7)).toBe(false);
  });
  it('due keys sort by time', () => {
    const k = (end) => dueKey({ id: 'x', trial_end: end });
    expect(k(NOW)).toBe('due:2026-12-13T20:00:00.000Z:x');
    expect([k(NOW + HOUR), k(NOW), k(NOW + DAY)].sort()).toEqual([k(NOW), k(NOW + HOUR), k(NOW + DAY)]);
  });
  it('index lookups: empty value or a dangling index = nobody', async () => {
    const t = strictEnv();
    expect(await findBy(t.env, 'sub:', null)).toBeNull();
    await t.env.ACCOUNTS.put('sub:s1', 'gone');
    expect(await findBy(t.env, 'sub:', 's1')).toBeNull();
  });
});
