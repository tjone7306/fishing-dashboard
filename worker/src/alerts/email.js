// Alert email (sent through the existing Resend helper, src/email.js sendEmail; RESEND_API_KEY is a Worker
// secret, tests use the fake fetch in test/helpers.js and never reach Resend).
//
// Every alert email carries: who sent it (Before You Fish, b4u.fish), why it arrived, a one-click
// "stop alerts for this lake" link, a "stop all alerts" link, a link to manage alerts, and the RFC 8058
// List-Unsubscribe + List-Unsubscribe-Post headers (Gmail / Apple Mail show their own Unsubscribe button).
// The subject names the lake and the score only (no screen name: subjects show on lock screens).
import { SELLER_NAME, SUPPORT_EMAIL } from '../email.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const line = (s) => String(s).replace(/[\r\n]+/g, ' ');

/** Words for the day the score is about ("today" / "tomorrow" / "Saturday"). */
export function dayWords(day, today) {
  if (day === today) return 'today';
  const t = new Date(today + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + 1);
  if (day === t.toISOString().slice(0, 10)) return 'tomorrow';
  return new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
}

/** The short message shared by every channel (push shows exactly this). */
export function alertMessage({ lakeName, score, verdict, best, day, today, threshold, site, lake, test = false }) {
  const when = dayWords(day, today);
  const title = test ? 'Test alert from b4u.fish' : `${lakeName} turned on: ${score}`;
  const body = test
    ? `This is what an alert looks like. ${lakeName} is ${score} ${when}.`
    : `Bite score ${score}/100 ${when} (${verdict || 'good'})${best ? `. Best: ${best}` : ''}. You asked for ${threshold}+.`;
  return { title: line(title), body: line(body), url: `${site}/paid/bite.html#lake=${encodeURIComponent(lake)}`, lake, day, score, tag: `b4u-alert-${lake}-${day}` };
}

export function alertEmail({ msg, unsubLake, unsubAll, manage, lakeName }) {
  const btn = 'display:inline-block;background:#f5b44c;color:#0a1420;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600';
  const html = `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:auto;color:#13212e">` +
    `<p style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7a88;margin:0 0 6px">b4u.fish lake alert</p>` +
    `<h1 style="font-size:22px;margin:0 0 10px">${esc(msg.title)}</h1>` +
    `<p style="font-size:16px">${esc(msg.body)}</p>` +
    `<p><a href="${esc(msg.url)}" style="${btn}">See the hours</a></p>` +
    `<p style="color:#6b7a88;font-size:12px;margin-top:28px">You get this because you turned on an alert for ${esc(lakeName)} on b4u.fish. ` +
    `<a href="${esc(unsubLake)}">Stop alerts for ${esc(lakeName)}</a> &middot; <a href="${esc(unsubAll)}">Stop all b4u.fish alerts</a> &middot; ` +
    `<a href="${esc(manage)}">Manage alerts</a><br>` +
    `Sent by ${esc(SELLER_NAME)} (b4u.fish), Arizona, USA. Questions: <a href="mailto:${esc(SUPPORT_EMAIL)}">${esc(SUPPORT_EMAIL)}</a>. ` +
    `We never sell or share your email.</p></div>`;
  const text = `${msg.title}\n\n${msg.body}\nSee the hours: ${msg.url}\n\n--\nYou get this because you turned on an alert for ${line(lakeName)} on b4u.fish.\n` +
    `Stop alerts for ${line(lakeName)}: ${unsubLake}\nStop all b4u.fish alerts: ${unsubAll}\nManage alerts: ${manage}\n` +
    `Sent by ${SELLER_NAME} (b4u.fish), Arizona, USA. Questions: ${SUPPORT_EMAIL}. We never sell or share your email.`;
  return {
    subject: msg.title,
    html, text,
    headers: { 'List-Unsubscribe': `<${unsubLake}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}
