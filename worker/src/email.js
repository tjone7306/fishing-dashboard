// Email: normalization (one trial per email), disposable-domain block, Resend sending and templates.
// Resend is called with fetch; the API key comes from env.RESEND_API_KEY (Worker secret).
import { apiBase } from './guard.js';
import CONFIG from '../../premium.config.json';

// Seller and support contact (premium.config.json support_email; the same address as the site's privacy page).
export const SELLER_NAME = 'Before You Fish';
export const SUPPORT_EMAIL = CONFIG.support_email;
// Visible sender and reply-to names are the product, never a person (Dec 13, 2026). The reply-to address is unchanged,
// so replies still reach the support inbox.
export const EMAIL_FROM_DEFAULT = `${SELLER_NAME} <pass@b4u.fish>`;
export const SUPPORT_REPLY_TO = `${SELLER_NAME} <${SUPPORT_EMAIL}>`;

const DISPOSABLE = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', '10minutemail.com',
  'temp-mail.org', 'tempmail.com', 'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com',
  'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com',
  'tempail.com', 'burnermail.io', 'spamgourmet.com', 'mailnesia.com', 'mytemp.email', 'tempr.email',
  'discard.email', 'moakt.com', 'inboxkitten.com', 'mail.tm', 'tmpmail.org', 'temp-mail.io',
]);

const EMAIL_RE = /^[^\s@]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$/;

/** Canonical form for the one-trial-per-email lock: lowercase, strip +tag, Gmail dots. */
export function normalizeEmail(raw) {
  const e = String(raw || '').trim().toLowerCase();
  if (!EMAIL_RE.test(e) || e.length > 254) return null;
  let [local, domain] = e.split('@');
  if (domain === 'googlemail.com') domain = 'gmail.com';
  local = local.split('+')[0];
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  if (!local) return null;
  return `${local}@${domain}`;
}

export function isDisposable(email) {
  const d = String(email).split('@')[1] || '';
  return DISPOSABLE.has(d) || [...DISPOSABLE].some((x) => d.endsWith('.' + x));
}

export async function sendEmail(env, { to, subject, html, text, headers }, fetchImpl = fetch) {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY not set');
  const r = await fetchImpl(apiBase(env, 'RESEND_API_BASE', 'https://api.resend.com') + '/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM || EMAIL_FROM_DEFAULT, to: [to], reply_to: SUPPORT_REPLY_TO, subject, html, text, ...(headers ? { headers } : {}) }), // headers: alerts' List-Unsubscribe (src/alerts)
  });
  if (!r.ok) throw new Error('resend ' + r.status);
  return r.json().catch(() => ({}));
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TEXT_FOOTER = `\n\n--\nb4u.fish web pass, sold by ${SELLER_NAME}, Arizona, USA. Questions: ${SUPPORT_EMAIL}`;

function wrap(bodyHtml) {
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:auto;color:#13212e">${bodyHtml}` +
    `<p style="color:#6b7a88;font-size:12px;margin-top:28px">b4u.fish web pass, sold by ${SELLER_NAME}, Arizona, USA. ` +
    `Questions: <a href="mailto:${esc(SUPPORT_EMAIL)}">${esc(SUPPORT_EMAIL)}</a>. You get this email because this address was entered on b4u.fish.</p></div>`;
}

/** Magic link. The link opens a page with a Confirm button (POST), so email scanners that
 *  pre-open links can't use it up; the nonce is also reusable for its 15 minutes.
 *  signoutLink (optional): "Not you? Sign out other devices" (signed, single use, 24 hours; it also
 *  opens a page with a Confirm button, see worker/src/devices.js). */
/** Greeting line for a person with a screen name (profile.js greetingName); none without one.
 *  Names go in the body only, never in a subject line (subjects show in notifications and previews
 *  that other people can see). HTML part: escaped. Text part: the name is already cleaned of markup
 *  characters and line breaks by greetingName, so it stays one plain line. */
const greetHtml = (name) => (name ? `<p>Hi ${esc(name)},</p>` : '');
const greetText = (name) => (name ? `Hi ${String(name).replace(/[\r\n<>&"'`\\]/g, '')},\n\n` : '');

export function magicLinkEmail({ link, intent, signoutLink, name = null }) {
  const what = intent === 'trial' ? 'start your free 7-day b4u.fish trial' : 'sign in to your b4u.fish web pass';
  const soHtml = signoutLink ? `<p style="font-size:13px">Not you? <a href="${esc(signoutLink)}">Sign out other devices</a> (works once, for 24 hours).</p>` : '';
  const soText = signoutLink ? `\n\nNot you? Sign out other devices (works once, for 24 hours):\n${signoutLink}` : '';
  return {
    subject: intent === 'trial' ? 'Start your b4u.fish free trial' : 'Your b4u.fish sign-in link',
    html: wrap(greetHtml(name) + `<p>Tap the button to ${what}. The link works for 15 minutes.</p>` +
      `<p><a href="${esc(link)}" style="display:inline-block;background:#0d6efd;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Continue</a></p>` +
      `<p style="font-size:13px">If you didn't ask for this, ignore this email.</p>` + soHtml),
    text: `${greetText(name)}Open this link to ${what} (works for 15 minutes):\n${link}\n\nIf you didn't ask for this, ignore this email.${soText}${TEXT_FOOTER}`,
  };
}

/** Trial-ending reminder, sent about 48 hours before the trial ends (correction 6). The web trial
 *  takes no card, so nothing is charged automatically; the email says so plainly. */
export function trialReminderEmail({ trialEnd, buyLink, unsubscribeLink, priceText = '$1.99/year', name = null }) {
  const when = new Date(trialEnd).toLocaleString('en-US', {
    timeZone: 'America/Phoenix', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  return {
    subject: 'Your b4u.fish free trial ends in 2 days',
    html: wrap(greetHtml(name) + `<p>Your free b4u.fish trial ends on <b>${esc(when)}</b> (Arizona time).</p>` +
      `<p>Nothing is charged automatically: the trial didn't take a card. To keep the 3D lake cross-sections and other web pass features, get the pass for ${esc(priceText)}. It renews each year until you cancel, and you can cancel any time.</p>` +
      `<p><a href="${esc(buyLink)}" style="display:inline-block;background:#0d6efd;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Keep the web pass</a></p>` +
      `<p style="font-size:12px"><a href="${esc(unsubscribeLink)}">Don't send me trial reminders</a></p>`),
    text: `${greetText(name)}Your free b4u.fish trial ends on ${when} (Arizona time).\nNothing is charged automatically. Keep the web pass (${priceText}, renews yearly until you cancel): ${buyLink}\nStop trial reminders: ${unsubscribeLink}${TEXT_FOOTER}`,
  };
}

/** 6-digit sign-in code for the B4UFish iPhone app (src/app/routes.js). The code goes in the body only,
 *  never in the subject line (subjects show on lock screens and in previews other people can see). */
export function appCodeEmail({ code, minutes = 10, name = null }) {
  return {
    subject: 'Your B4UFish sign-in code',
    html: wrap(greetHtml(name) + `<p>Enter this code in the B4UFish app to sign in. It works for ${minutes} minutes.</p>` +
      `<p style="font-size:28px;letter-spacing:6px;font-weight:700;font-family:ui-monospace,Menlo,monospace">${esc(code)}</p>` +
      `<p style="font-size:13px">If you didn't ask for this, ignore this email. Never share this code: b4u.fish will never ask you for it.</p>`),
    text: `${greetText(name)}Your B4UFish app sign-in code: ${code}\nIt works for ${minutes} minutes. If you didn't ask for this, ignore this email. Never share this code.${TEXT_FOOTER}`,
  };
}
