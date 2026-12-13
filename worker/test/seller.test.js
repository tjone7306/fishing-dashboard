// Round 3: seller is "Before You Fish"; support email comes from premium.config.json.
import { describe, it, expect } from 'vitest';
import { sendEmail, magicLinkEmail, trialReminderEmail, SELLER_NAME, SUPPORT_EMAIL } from '../src/email.js';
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
    expect(body.reply_to).toBe(EM);
  });
});
