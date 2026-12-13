// Round 3: seller is "Before You Fish"; support email comes from premium.config.json.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { sendEmail, magicLinkEmail, trialReminderEmail, SELLER_NAME, SUPPORT_EMAIL, EMAIL_FROM_DEFAULT, SUPPORT_REPLY_TO } from '../src/email.js';
import CONFIG from '../../premium.config.json';

const EM = 'timjones+b4ufish@mail.grokbot.com';

describe('seller and support email in Worker emails', () => {
  it('uses the config address and the business name', () => {
    expect(CONFIG.support_email).toBe(EM);
    expect(SUPPORT_EMAIL).toBe(EM);
    expect(SELLER_NAME).toBe('Before You Fish');
  });
  it('every template footer names the seller and the support address, never a person', () => {
    const mails = [
      magicLinkEmail({ link: 'https://b4u.fish/x', intent: 'trial' }),
      magicLinkEmail({ link: 'https://b4u.fish/x', intent: 'signin' }),
      trialReminderEmail({ trialEnd: Date.UTC(2027, 0, 1), buyLink: 'https://b4u.fish/b', unsubscribeLink: 'https://b4u.fish/u' }),
    ];
    for (const m of mails) {
      expect(m.html).toContain('Before You Fish');
      expect(m.html).toContain(`mailto:${EM}`);
      expect(m.text).toContain(EM);
      expect(m.html + m.text).not.toMatch(/Tim Jones|support@b4u\.fish/);
    }
  });
  it('replies go to the support address', async () => {
    let body;
    await sendEmail({ RESEND_API_KEY: 're_test' }, { to: 'a@example.com', subject: 's', html: 'h', text: 't' },
      async (_u, init) => { body = JSON.parse(init.body); return new Response('{}', { status: 200 }); });
    expect(body.reply_to).toBe(`Before You Fish <${EM}>`);
  });
});

// Dec 13, 2026: the visible sender name is the product, never a person.
const capture = async (env) => {
  let body;
  await sendEmail({ RESEND_API_KEY: 're_test', ...env }, { to: 'a@example.com', subject: 's', html: 'h', text: 't' },
    async (_u, init) => { body = JSON.parse(init.body); return new Response('{}', { status: 200 }); });
  return body;
};

describe('sender and reply-to display names', () => {
  it('the code default From is "Before You Fish <pass@b4u.fish>"', async () => {
    expect(EMAIL_FROM_DEFAULT).toBe('Before You Fish <pass@b4u.fish>');
    const body = await capture({});
    expect(body.from).toBe('Before You Fish <pass@b4u.fish>');
  });
  it('wrangler.toml EMAIL_FROM (what the deployed Worker uses) is "Before You Fish <pass@b4u.fish>"', async () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    const m = /^EMAIL_FROM\s*=\s*"([^"]*)"/m.exec(toml);
    expect(m && m[1]).toBe('Before You Fish <pass@b4u.fish>');
    const body = await capture({ EMAIL_FROM: m[1] });
    expect(body.from).toBe('Before You Fish <pass@b4u.fish>');
  });
  it('reply_to carries the "Before You Fish" name on the unchanged support address', async () => {
    expect(SUPPORT_REPLY_TO).toBe(`Before You Fish <${EM}>`);
    const body = await capture({});
    expect(body.reply_to).toBe(`Before You Fish <${EM}>`);
    expect(body.reply_to).toMatch(/<timjones\+b4ufish@mail\.grokbot\.com>$/);
  });
  it('neither From nor reply_to shows a personal name', async () => {
    const body = await capture({});
    expect(body.from + ' ' + body.reply_to).not.toMatch(/Tim Jones|^b4u\.fish </);
  });
});
