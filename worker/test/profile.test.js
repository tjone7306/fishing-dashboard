// Signed-in name: screen name (POST /account/profile), Checkout name (Stripe), masked email fallback.
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import { cleanScreenName, cleanCheckoutName, maskEmail, profileOf, hasProfanity, looksLikeContact } from '../src/profile.js';
import { applyEvent, signStripePayload } from '../src/stripe.js';
import { newAccount, accountId, getAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import * as F from './fixtures.js';

const EMAIL = 'BassFan22@Example.com';
const FULL = /bassfan22@example\.com/i;
const call = (env, r) => worker.fetch(r, env);
const D = { A: 'devAAAAAAAAAAAAAAAAAAAAAA', B: 'devBBBBBBBBBBBBBBBBBBBBBB', C: 'devCCCCCCCCCCCCCCCCCCCCCC' };
const dh = (dev) => ({ [DEVICE_HEADER]: dev });

async function signIn(t, dev = D.A, intent = 'trial') {
  const s = await call(t.env, req('POST', '/auth/start', { body: { email: EMAIL, turnstile: 'tok', intent } }));
  expect(s.status).toBe(200);
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: dh(dev) }));
  expect(c.status).toBe(200);
  return c.json();
}
const save = (t, token, body, dev = D.A) => call(t.env, req('POST', '/account/profile', { token, body, headers: dh(dev) }));
const refresh = (t, token, dev = D.A) => call(t.env, req('POST', '/pass/refresh', { token, headers: dh(dev) }));
const record = async (t) => getAccount(t.env, await accountId(t.env, 'bassfan22@example.com'));
async function hook(t, event) {
  const raw = JSON.stringify(event);
  const sig = await signStripePayload(raw, t.env.STRIPE_WEBHOOK_SECRET, Math.floor(t.now / 1000));
  return call(t.env, req('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': sig } }));
}
const withName = (event, name) => { event.data.object.customer_details = { email: 'x@example.com', name }; return event; };

describe('cleanScreenName (unit)', () => {
  it('trims, collapses whitespace and keeps a normal name', () => {
    expect(cleanScreenName('  AZ   Fisherman \n')).toEqual({ name: 'AZ Fisherman' });
    expect(cleanScreenName('Bass\tChaser 77')).toEqual({ name: 'Bass Chaser 77' });
    expect(cleanScreenName('Ｔｉｍ')).toEqual({ name: 'Tim' }); // full-width letters fold to plain ones
  });
  it('length: 2 to 24 characters after cleaning', () => {
    expect(cleanScreenName('A').reason).toBe('too_short');
    expect(cleanScreenName('   ').reason).toBe('too_short');
    expect(cleanScreenName(' <> ').reason).toBe('too_short');
    expect(cleanScreenName('Al')).toEqual({ name: 'Al' });
    expect(cleanScreenName('x'.repeat(24))).toEqual({ name: 'x'.repeat(24) });
    expect(cleanScreenName('x'.repeat(25)).reason).toBe('too_long');
    expect(cleanScreenName('x'.repeat(5000)).reason).toBe('too_long');
    expect(cleanScreenName('a  ' + 'b'.repeat(22))).toEqual({ name: 'a ' + 'b'.repeat(22) }); // counted after collapsing
    expect(cleanScreenName('--').reason).toBe('no_letters');
    for (const v of [null, undefined, 7, {}, ['Tim']]) expect(cleanScreenName(v).reason).toBe('not_text');
  });
  it('strips control, zero-width and HTML-dangerous characters', () => {
    expect(cleanScreenName('<b>Tim</b>')).toEqual({ name: 'bTim/b' });
    expect(cleanScreenName('<script>alert(1)</script>').name).toBe('scriptalert(1)/script');
    expect(cleanScreenName('Tim"\'`&\\ Jones')).toEqual({ name: 'Tim Jones' });
    expect(cleanScreenName('Ti\u0000m​ ‮Jo\u0007nes').name).toBe('Ti m Jo nes');
    for (const raw of ['<img src=x onerror=alert(1)>', '"><svg/onload=1>', "O'Brien & Sons"]) {
      const r = cleanScreenName(raw);
      expect(r.name || '').not.toMatch(/[<>&"'`\\\u0000-\u001f]/);
    }
  });
  it('basic profanity filter, without blocking fishing words', () => {
    for (const bad of ['fuck', 'Sh1t Head', 'f u c k', 'F.U.C.K', 'BigAsshole', 'fuuuuck', 'b!tch', 'ass', 'Kiss My Ass']) {
      expect(cleanScreenName(bad).reason, bad).toBe('profanity');
    }
    for (const ok of ['Bass Assassin', 'Crappie King', 'Saltwater Sam', 'Cockpit Carl', 'Grape Ape', 'Fish It', 'Bass Hit',
      'Dick Jones', 'AZ Fisherman', 'Scuba Steve', 'Classy Bass']) {
      expect(cleanScreenName(ok), ok).toEqual({ name: ok });
    }
    expect(hasProfanity('Lake Pleasant')).toBe(false);
    expect(cleanScreenName('fuck').message).not.toMatch(/fuck/i); // the answer never repeats the word
  });
  it('rejects links, email addresses and phone numbers with a clear message', () => {
    for (const bad of ['tim@example.com', 'www.b4u.fish', 'http://x.co', 'cheapbait.com', 'cheapbait . com', 'bait dot com',
      'call 602-555-1234', '(602) 555 1234', '6025551234', '@timfishes', 'b4u.fish']) {
      const r = cleanScreenName(bad);
      expect(r.reason, bad).toBe('contact');
      expect(r.message).toBe('Screen names cannot include links, email addresses or phone numbers.');
    }
    for (const ok of ['Angler 2026', 'Mr. Bass', 'J.R. Fisher', 'Boat 22']) expect(cleanScreenName(ok), ok).toEqual({ name: ok });
    expect(looksLikeContact('Bass Chaser')).toBe(false);
    expect(cleanScreenName('cheapbait<.>com').reason).toBe('contact'); // still a link once the brackets are stripped
  });
  it('reserved names', () => {
    for (const bad of ['Admin', 'B4U Fish', 'Before You Fish', 'support']) expect(cleanScreenName(bad).reason, bad).toBe('reserved');
  });
});

describe('maskEmail / cleanCheckoutName / profileOf (unit)', () => {
  it('masks the email: at most 2 characters, an ellipsis, then the domain', () => {
    expect(maskEmail('bassfan22@example.com')).toBe('ba…@example.com');
    expect(maskEmail('BassFan@Sample.ORG')).toBe('Ba…@sample.org');
    expect(maskEmail('abc@x.org')).toBe('ab…@x.org');
    expect(maskEmail('ab@x.org')).toBe('a…@x.org'); // never the whole local part
    expect(maskEmail('a@x.org')).toBe('…@x.org');
    expect(maskEmail('<bob>@x.org')).toBe('bo…@x.org');
    expect(maskEmail(null)).toBe('Signed in');
    expect(maskEmail('not an email')).toBe('Signed in');
  });
  it('Checkout name: cleaned, capped at 40, emails / links / phones refused', () => {
    expect(cleanCheckoutName('  Tim   Jones ')).toBe('Tim Jones');
    expect(cleanCheckoutName('<b>Tim</b> "TJ" Jones')).toBe('bTim/b TJ Jones');
    expect(cleanCheckoutName('A'.repeat(90))).toBe('A'.repeat(40));
    for (const bad of ['', '   ', null, undefined, 42, 'tim@example.com', 'www.site.com', '602-555-1234', '....']) expect(cleanCheckoutName(bad)).toBe(null);
  });
  it('display order: screen name, Checkout name, masked email; friendly defaults on', () => {
    const a = newAccount('x', 'bassfan22@example.com', 0);
    expect(profileOf(a)).toEqual({ screen_name: null, display_name: 'ba…@example.com', name_source: 'email', friendly: true });
    a.checkout_name = 'Tim Jones';
    expect(profileOf(a)).toEqual({ screen_name: null, display_name: 'Tim Jones', name_source: 'checkout', friendly: true });
    a.screen_name = 'AZ Fisherman'; a.friendly_off = true;
    expect(profileOf(a)).toEqual({ screen_name: 'AZ Fisherman', display_name: 'AZ Fisherman', name_source: 'screen', friendly: false });
    expect(JSON.stringify(profileOf(a))).not.toMatch(/bassfan22/);
  });
});

describe('POST /account/profile', () => {
  it('needs a token and a listed device; a bumped device gets device_removed and no name', async () => {
    const t = makeEnv();
    expect((await save(t, null, { screen_name: 'Tim' })).status).toBe(401);
    const a = await signIn(t, D.A); t.advance(3600e3);
    expect((await save(t, a.token, { screen_name: 'AZ Fisherman' })).status).toBe(200);
    await signIn(t, D.B, 'signin'); t.advance(3600e3);
    await signIn(t, D.C, 'signin'); // bumps A
    for (const r of [await save(t, a.token, { screen_name: 'Other' }, D.A), await refresh(t, a.token, D.A)]) {
      expect(r.status).toBe(401);
      const j = await r.json();
      expect(j).toEqual({ error: 'device_removed' });
      expect(JSON.stringify(j)).not.toMatch(/AZ Fisherman/);
    }
    expect((await record(t)).screen_name).toBe('AZ Fisherman');
  });

  it('stores the cleaned name and returns it from profile, refresh and the next sign-in', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    expect(a.profile).toEqual({ screen_name: null, display_name: 'Ba…@example.com', name_source: 'email', friendly: true });
    const r = await save(t, a.token, { screen_name: '  AZ   <i>Fisherman</i> ' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, profile: { screen_name: 'AZ iFisherman/i', display_name: 'AZ iFisherman/i', name_source: 'screen', friendly: true } });
    await save(t, a.token, { screen_name: 'AZ Fisherman' });
    expect((await record(t)).screen_name).toBe('AZ Fisherman');
    const f = await (await refresh(t, a.token)).json();
    expect(f.token).toBeTruthy();
    expect(f.profile.screen_name).toBe('AZ Fisherman');
    expect(f.profile.display_name).toBe('AZ Fisherman');
    const again = await signIn(t, D.A, 'signin');
    expect(again.profile.display_name).toBe('AZ Fisherman');
    for (const j of [a, f, again]) expect(JSON.stringify(j)).not.toMatch(FULL); // the full email is never in an answer
  });

  it('refuses bad names with a reason and a plain message, and changes nothing', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    await save(t, a.token, { screen_name: 'Keeper' });
    const cases = [['x', 'too_short'], ['y'.repeat(25), 'too_long'], ['sh1thead', 'profanity'], ['me@site.com', 'contact'],
      ['visit www.spam.com', 'contact'], ['602 555 1234', 'contact'], [42, 'not_text'], ['<>', 'too_short'], ['admin', 'reserved']];
    for (const [name, reason] of cases) {
      const r = await save(t, a.token, { screen_name: name });
      expect(r.status, String(name)).toBe(400);
      const j = await r.json();
      expect(j.error).toBe('bad_screen_name');
      expect(j.reason, String(name)).toBe(reason);
      expect(j.message.length).toBeGreaterThan(10);
    }
    expect((await record(t)).screen_name).toBe('Keeper');
  });

  it('clears with null or "", falls back to the masked email; friendly switch is kept on the record', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    await save(t, a.token, { screen_name: 'Keeper', friendly: false });
    let rec = await record(t);
    expect(rec.screen_name).toBe('Keeper');
    expect(rec.friendly_off).toBe(true);
    let j = await (await save(t, a.token, { screen_name: null })).json();
    expect(j.profile).toEqual({ screen_name: null, display_name: 'Ba…@example.com', name_source: 'email', friendly: false });
    expect('screen_name' in (await record(t))).toBe(false);
    await save(t, a.token, { screen_name: 'Keeper' });
    j = await (await save(t, a.token, { screen_name: '', friendly: true })).json();
    expect(j.profile.screen_name).toBe(null);
    expect(j.profile.friendly).toBe(true);
    expect('friendly_off' in (await record(t))).toBe(false);
    expect((await save(t, a.token, { friendly: 'yes' })).status).toBe(400);
    // an empty body is a harmless read, and an unchanged save writes nothing
    const before = (await record(t)).updated;
    t.advance(5000);
    expect((await (await save(t, a.token, {})).json()).ok).toBe(true);
    expect((await record(t)).updated).toBe(before);
  });

  it('is rate limited per account', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    const codes = [];
    for (let i = 0; i < 22; i++) codes.push((await save(t, a.token, { screen_name: 'Name ' + i })).status);
    expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
    expect(codes.slice(20)).toEqual([429, 429]);
    expect((await record(t)).screen_name).toBe('Name 19');
  });
});

describe('Checkout name from Stripe', () => {
  it('checkout.session.completed stores customer_details.name, cleaned and capped', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    const id = (await record(t)).id;
    const r = await hook(t, withName(F.checkoutCompleted(id), '  Tim   <b>Jones</b> '));
    expect(r.status).toBe(200);
    expect((await record(t)).checkout_name).toBe('Tim bJones/b');
    const f = await (await refresh(t, a.token)).json();
    expect(f.state).toBe('paid');
    expect(f.profile).toEqual({ screen_name: null, display_name: 'Tim bJones/b', name_source: 'checkout', friendly: true });
    // a screen name wins over the Checkout name; clearing it falls back to the Checkout name
    expect((await (await save(t, a.token, { screen_name: 'AZ Fisherman' })).json()).profile.display_name).toBe('AZ Fisherman');
    expect((await (await save(t, a.token, { screen_name: null })).json()).profile.display_name).toBe('Tim bJones/b');
  });

  it('no name, or a name that is really an email: masked email fallback', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    const id = (await record(t)).id;
    await hook(t, withName(F.checkoutCompleted(id), 'bassfan22@example.com'));
    const rec = await record(t);
    expect(rec.paid_until).toBeGreaterThan(t.now);
    expect(rec.checkout_name).toBeUndefined();
    const f = await (await refresh(t, a.token)).json();
    expect(f.profile.display_name).toBe('Ba…@example.com');
    expect(JSON.stringify(f)).not.toMatch(FULL);
  });

  it('/claim reads the name from the session when the webhook has not landed', async () => {
    const t = makeEnv();
    const a = await signIn(t);
    const id = (await record(t)).id;
    const s = withName(F.checkoutCompleted(id), 'Tim Jones').data.object;
    t.respond((url) => (url.includes('/v1/checkout/sessions/') ? Response.json(s) : null));
    const r = await call(t.env, req('POST', '/claim', { token: a.token, body: { session_id: s.id }, headers: dh(D.A) }));
    const j = await r.json();
    expect(j.state).toBe('paid');
    expect(j.profile.display_name).toBe('Tim Jones');
    expect((await record(t)).checkout_name).toBe('Tim Jones');
  });

  it('older accounts fill in from customer_name on the next invoice.paid, without replacing a kept name', async () => {
    const t = makeEnv();
    await signIn(t);
    const id = (await record(t)).id;
    await hook(t, F.checkoutCompleted(id)); // paid before names were kept: no customer_details
    expect((await record(t)).checkout_name).toBeUndefined();
    const inv = F.invoicePaid(Math.floor(t.now / 1000) + 365 * 86400);
    inv.data.object.customer_name = 'Tim Jones';
    await hook(t, inv);
    expect((await record(t)).checkout_name).toBe('Tim Jones');
    const a = newAccount('x', 'e@x.org', 0);
    a.checkout_name = 'Kept Name';
    const inv2 = F.invoicePaid(2e9); inv2.data.object.customer_name = 'Other Name';
    applyEvent(a, inv2, 0);
    expect(a.checkout_name).toBe('Kept Name');
    applyEvent(a, withName(F.checkoutCompleted('x'), 'New Buyer'), 0); // a new Checkout does replace it
    expect(a.checkout_name).toBe('New Buyer');
  });
});
