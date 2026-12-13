// The screen name in email copy: "Hi <screen name>," in the sign-in link email and the trial reminder.
// Screen name only (never the Checkout name or the masked email), only with Friendly messages on, never
// in a subject line, HTML-escaped in the HTML part and kept to one clean line in the text part.
import { describe, it, expect } from 'vitest';
import worker, { runReminders } from '../src/index.js';
import { magicLinkEmail, trialReminderEmail } from '../src/email.js';
import { greetingName } from '../src/profile.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';

const EMAIL = 'BassFan22@Example.com';
const DAY = 864e5, HOUR = 3600e3;
const EVIL = '<img src=x onerror=alert(1)>Tim';
const call = (env, r) => worker.fetch(r, env);
const dh = { [DEVICE_HEADER]: 'devAAAAAAAAAAAAAAAAAAAAAA' };
const lastMail = (t) => JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
const start = (t, intent = 'signin') => call(t.env, req('POST', '/auth/start', { body: { email: EMAIL, turnstile: 'tok', intent } }));

async function signIn(t) {
  expect((await start(t, 'trial')).status).toBe(200);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(lastMail(t).text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: dh }));
  return (await c.json()).token;
}
const record = async (t) => getAccount(t.env, await accountId(t.env, 'bassfan22@example.com'));
async function patch(t, fields) {
  const a = await record(t);
  Object.assign(a, fields);
  await putAccount(t.env, a, t.now);
}

describe('greetingName (unit)', () => {
  it('screen name only, Friendly messages on, cleaned and capped', () => {
    expect(greetingName({ screen_name: 'AZ Fisherman' })).toBe('AZ Fisherman');
    expect(greetingName({ screen_name: 'AZ Fisherman', friendly_off: true })).toBeNull();
    expect(greetingName({ checkout_name: 'Tim Jones', email: 'a@example.com' })).toBeNull();
    expect(greetingName({ screen_name: '   ' })).toBeNull();
    expect(greetingName(null)).toBeNull();
    expect(greetingName({ screen_name: EVIL })).toBe('img src=x onerror=alert(1)Tim'.slice(0, 24));
    expect(greetingName({ screen_name: 'Tim\r\nBcc: x' })).toBe('Tim Bcc: x');
  });
});

describe('email templates with a name', () => {
  const base = { trialEnd: Date.UTC(2026, 11, 20, 16), buyLink: 'https://b4u.fish/b', unsubscribeLink: 'https://b4u.fish/u' };
  it('greets by name in the body, never in the subject', () => {
    for (const m of [magicLinkEmail({ link: 'https://b4u.fish/x', intent: 'signin', name: 'AZ Fisherman' }), trialReminderEmail({ ...base, name: 'AZ Fisherman' })]) {
      expect(m.html).toContain('<p>Hi AZ Fisherman,</p>');
      expect(m.text.startsWith('Hi AZ Fisherman,\n\n')).toBe(true);
      expect(m.subject).not.toContain('AZ Fisherman');
    }
  });
  it('no name: no greeting line, copy otherwise unchanged', () => {
    const a = magicLinkEmail({ link: 'https://b4u.fish/x', intent: 'signin' });
    const b = magicLinkEmail({ link: 'https://b4u.fish/x', intent: 'signin', name: null });
    expect(a).toEqual(b);
    expect(a.html).not.toContain('Hi ');
    expect(a.text.startsWith('Open this link')).toBe(true);
    expect(trialReminderEmail(base).text.startsWith('Your free b4u.fish trial ends')).toBe(true);
  });
  it('a name with HTML is escaped in the HTML part and has no markup in the text part', () => {
    for (const m of [magicLinkEmail({ link: 'https://b4u.fish/x', intent: 'trial', name: EVIL }), trialReminderEmail({ ...base, name: EVIL })]) {
      expect(m.html).toContain('Hi &lt;img src=x onerror=alert(1)&gt;Tim,');
      expect(m.html).not.toContain('<img');
      expect(m.text).not.toMatch(/[<>]/);
      expect(m.text.split('\n')[0]).toBe('Hi img src=x onerror=alert(1)Tim,');
      expect(m.subject).not.toMatch(/img|Tim/);
    }
  });
});

describe('Worker: name in the sign-in email and the trial reminder', () => {
  it('sign-in email: "Hi <screen name>," once one is set; none before, none with the switch off', async () => {
    const t = makeEnv();
    const token = await signIn(t);
    expect(lastMail(t).text).not.toMatch(/^Hi /); // brand new account: no name yet
    await call(t.env, req('POST', '/account/profile', { token, body: { screen_name: 'AZ Fisherman' }, headers: dh }));
    expect((await start(t)).status).toBe(200);
    let m = lastMail(t);
    expect(m.html).toContain('<p>Hi AZ Fisherman,</p>');
    expect(m.text.startsWith('Hi AZ Fisherman,')).toBe(true);
    expect(m.subject).toBe('Your b4u.fish sign-in link');
    // Checkout name only: no greeting (and never the masked email)
    await patch(t, { screen_name: null, checkout_name: 'Tim Jones' });
    await start(t);
    m = lastMail(t);
    expect(m.text).not.toMatch(/^Hi /);
    expect(m.html).not.toMatch(/Tim Jones|…@/);
    // Friendly messages off: no greeting
    await patch(t, { screen_name: 'AZ Fisherman', friendly_off: true });
    await start(t);
    expect(lastMail(t).text).not.toMatch(/^Hi /);
  });

  it('sign-in email for an address with no account: no greeting, same answer', async () => {
    const t = makeEnv();
    const r = await start(t);
    expect(await r.json()).toEqual({ ok: true });
    expect(lastMail(t).text.startsWith('Open this link')).toBe(true);
  });

  it('an old record holding HTML in the screen name is escaped in the email', async () => {
    const t = makeEnv();
    await signIn(t);
    await patch(t, { screen_name: EVIL });
    await start(t);
    const m = lastMail(t);
    expect(m.html).not.toContain('<img');
    expect(m.html).toContain('<p>Hi img src=x onerror=alert(,</p>'); // greeted; markup removed, capped at 24
    expect(m.text).not.toMatch(/[<>]/);
  });

  it('trial reminder greets by screen name; without one it has no greeting', async () => {
    for (const [fields, greet] of [[{ screen_name: 'AZ Fisherman' }, 'Hi AZ Fisherman,'], [{ checkout_name: 'Tim Jones' }, null], [{ screen_name: 'AZ Fisherman', friendly_off: true }, null]]) {
      const t = makeEnv();
      await signIn(t);
      await patch(t, fields);
      t.advance(5 * DAY + HOUR);
      expect((await runReminders(t.env)).sent.length).toBe(1);
      const m = lastMail(t);
      expect(m.subject).toBe('Your b4u.fish free trial ends in 2 days');
      if (greet) { expect(m.html).toContain(`<p>${greet}</p>`); expect(m.text.startsWith(greet)).toBe(true); }
      else { expect(m.text.startsWith('Your free b4u.fish trial ends')).toBe(true); expect(m.html).not.toContain('Tim Jones'); }
    }
  });
});
