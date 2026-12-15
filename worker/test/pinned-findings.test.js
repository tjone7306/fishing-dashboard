// Known problems, pinned as they behave TODAY (Dec 15 2026), so a fix shows up here on purpose. Each needs
// either an edit to src/index.js (held while the gated-data branch is open) or a decision from Tim. See
// RESULT.md at the repo root. When one is fixed, turn its test around; don't just delete it.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runReminders } from '../src/index.js';
import { cleanScreenName } from '../src/profile.js';
import { accountId } from '../src/store.js';
import * as S from '../src/chat/service.js';
import { req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import * as F from './fixtures.js';
import { strictEnv, signIn, emails, call, J, record, patch, hook, note, DAY, HOUR } from './edge-helpers.js';

const paid = async (t) => { const s = await signIn(t); await patch(t, s.id, { subscription_id: 'sub_test_123', customer_id: 'cus_test_123', paid_until: t.now + 300 * DAY }); return s; };

describe('PINNED findings', () => {
  it('1. a dispute is lost for good when the charge lookup at Stripe fails once', async () => {
    const t = strictEnv();
    const { id } = await paid(t);
    const e = { id: 'evt_dispute', type: 'charge.dispute.created', data: { object: F.disputeCreated().data.object } };
    expect(await note(await hook(t, e))).toBe('no account'); // the default fake answers 500 = Stripe having a bad moment
    t.respond((u) => (u.includes('/v1/charges/') ? Response.json({ customer: 'cus_test_123' }) : null));
    expect(await (await hook(t, e)).text()).toBe('duplicate'); // Stripe got a 200, so it never retries; a manual resend is ignored too
    expect((await record(t, id)).revoked).toBe(false); // should be true (a 5xx the first time would make Stripe retry)
  });

  it('2. deleting your data and signing up again gives a new free trial each time', async () => {
    const t = strictEnv();
    for (let i = 0; i < 3; i++) {
      const { token, trial_started } = await signIn(t, 'again@example.com');
      expect(trial_started).toBe(true); // pass.html says "One free trial per email"
      expect((await call(t.env, req('POST', '/account/delete', { token }))).status).toBe(200);
      t.advance(HOUR);
    }
  });

  it('3. a web sign-in link for the base account is mailed to the "+tag" address that was typed', async () => {
    const t = strictEnv();
    const owner = await signIn(t, 'angler@example.com');
    const other = await signIn(t, 'angler+someone@example.com');
    expect(emails(t).at(-1).to).toEqual(['angler+someone@example.com']); // the app route mails the normalized address instead
    expect((await J(await call(t.env, req('POST', '/pass/refresh', { token: other.token })))).state).toBe('trial');
    expect((await record(t, owner.id)).email).toBe('angler@example.com');
    expect(await accountId(t.env, 'angler+someone@example.com')).not.toBe(owner.id); // only the normalized form is the account
  });

  it('4. a full refund of a spare second purchase ends the pass that is still being paid for', async () => {
    const t = strictEnv();
    const { id } = await paid(t);
    const spare = { id: 'ch_spare', customer: 'cus_test_123', amount: 199, amount_refunded: 199 };
    expect(await note(await hook(t, { type: 'charge.refunded', data: { object: spare } }))).toBe('refunded');
    expect((await record(t, id)).revoked).toBe(true); // a charge doesn't say which subscription it paid for
  });

  it('5. an invoice.paid delivered late, after the refund, turns the pass back on', async () => {
    const t = strictEnv();
    const { id } = await paid(t);
    await hook(t, { type: 'charge.refunded', data: { object: F.chargeRefunded(true).data.object } });
    expect(await note(await hook(t, { type: 'invoice.paid', data: { object: F.invoicePaid(Math.floor(t.now / 1000) + 365 * 86400).data.object } }))).toBe('extended');
    expect((await record(t, id)).revoked).toBe(false);
  });

  it('6. buying during the trial, then deleting the account, leaves the old reminder key until its hour comes', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    await hook(t, { type: 'checkout.session.completed', data: { object: F.checkoutCompleted(id).data.object } });
    await patch(t, id, { cancel_at_period_end: true });
    expect((await call(t.env, req('POST', '/account/delete', { token }))).status).toBe(200);
    const due = () => [...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('due:'));
    expect(due()).toHaveLength(1); // only the opaque account id, no email
    t.advance(5 * DAY + HOUR);
    const n = emails(t).length;
    await runReminders(t.env);
    expect([due().length, emails(t).length]).toEqual([0, n]); // the cron clears it and mails nobody
  });

  it('7. a reminder that goes out late still says "in 2 days"', async () => {
    const t = strictEnv();
    await signIn(t);
    t.advance(7 * DAY - HOUR); // e.g. email was down for two days: one hour of trial left
    expect((await runReminders(t.env)).sent).toHaveLength(1);
    expect(emails(t).at(-1).subject).toBe('Your b4u.fish free trial ends in 2 days');
  });

  it('8. the screen-name filter refuses some ordinary names', () => {
    expect(cleanScreenName('Bass 455').reason).toBe('profanity'); // digits read as letters: 455 = "ass"
    expect(cleanScreenName('Bass Therapist').reason).toBe('profanity'); // contains "rapist"
    expect(cleanScreenName('Dr. Fish').reason).toBe('contact'); // reads as the web address "dr.fish"
  });

  it('9. the live sign-in limit is 5 per MINUTE per address (the code asks for 5 per hour)', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/name = "RL_AUTH"\nnamespace_id = "1001"\n\s+\[ratelimits\.simple\]\n\s+limit = 5\n\s+period = 60/);
    expect(readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')).toContain("rateLimited(env, 'auth', id, 5, 3600)");
  });

  it('10. chat thread paging skips a thread updated in the same millisecond as the last one on the page', async () => {
    const t = strictEnv();
    const { db } = withChat(t.env);
    const ins = db.raw.prepare("INSERT INTO chat_threads (id, a_id, b_id, listing_key, created_by, created_at, last_message_at) VALUES (?, 'me', ?, '', 'me', 1, 500)");
    for (const x of ['a', 'b', 'c']) ins.run('th_' + x.repeat(20), 'other' + x);
    const one = await S.listThreads(t.env, 'me', { limit: '2' }, t.now);
    const two = await S.listThreads(t.env, 'me', { before: String(one.next_before) }, t.now);
    expect([one.threads.length, one.has_more, two.threads.length]).toEqual([2, true, 0]); // the third is never listed
  });
});
