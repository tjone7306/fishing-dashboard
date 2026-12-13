// Server-side 'paid' funnel event, sent from the Stripe webhook (the browser can't fake it).
// Same event shape and stores as paid/js/analytics.js: Firestore (canonical) + PostHog with
// uuid = event_id. event_id is derived from the Stripe event id, so webhook retries dedupe.
// Anonymous: no account id, email, customer id or IP is sent. Fail-silent; off unless configured.
import { hex } from './crypto.js';

export async function eventIdFor(stripeEventId) {
  const h = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('b4u-paid:' + stripeEventId)));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function paidEvent(stripeEvent, nowMs) {
  return {
    event_id: await eventIdFor(stripeEvent.id), session_id: 'server', ts: nowMs, name: 'paid',
    os: 'server', device_class: 'server', state: 'paid', path: '/stripe/webhook',
    day: new Date(nowMs - 7 * 3600e3).toISOString().slice(0, 10),
  };
}

export async function sendPaidEvent(env, stripeEvent, nowMs, fetchImpl = fetch) {
  if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_WEB_API_KEY) return { skipped: true };
  const e = await paidEvent(stripeEvent, nowMs);
  const fields = {};
  for (const [k, v] of Object.entries(e)) fields[k] = typeof v === 'number' ? { integerValue: String(v) } : { stringValue: v };
  const out = { firestore: false, posthog: false };
  try {
    const r = await fetchImpl(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents:batchWrite?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ writes: [{ update: { name: `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/paid_events/${e.event_id}`, fields }, currentDocument: { exists: false } }] }),
    });
    out.firestore = r.ok;
  } catch (err) { /* fail-silent */ }
  if (env.POSTHOG_PROJECT_KEY) {
    try {
      const r = await fetchImpl((env.POSTHOG_HOST || 'https://us.i.posthog.com') + '/batch/', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: env.POSTHOG_PROJECT_KEY, batch: [{ event: 'paid', uuid: e.event_id, timestamp: new Date(nowMs).toISOString(), properties: { distinct_id: 'server', $process_person_profile: false, state: 'paid', os: 'server', device_class: 'server', day: e.day } }] }),
      });
      out.posthog = r.ok;
    } catch (err) { /* fail-silent */ }
  }
  return out;
}
