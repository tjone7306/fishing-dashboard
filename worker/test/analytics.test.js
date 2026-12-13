import { describe, it, expect } from 'vitest';
import { eventIdFor, paidEvent, sendPaidEvent } from '../src/analytics.js';
import * as F from './fixtures.js';

describe('server-side paid event', () => {
  it('deterministic uuid-shaped event_id from the Stripe event id (retries dedupe)', async () => {
    const a = await eventIdFor('evt_1'), b = await eventIdFor('evt_1'), c = await eventIdFor('evt_2');
    expect(a).toBe(b); expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('is anonymous and has the shared event shape', async () => {
    const e = await paidEvent(F.checkoutCompleted('acct_secret_id'), Date.UTC(2026, 11, 13, 6));
    expect(e.name).toBe('paid'); expect(e.state).toBe('paid'); expect(e.day).toBe('2026-12-12');
    expect(JSON.stringify(e)).not.toMatch(/acct_secret_id|cus_|example\.com/);
  });
  it('skips when unconfigured, sends to Firestore + PostHog when configured, never throws', async () => {
    expect(await sendPaidEvent({}, F.checkoutCompleted('a'), 0, () => { throw new Error('no'); })).toEqual({ skipped: true });
    const calls = [];
    const env = { FIREBASE_PROJECT_ID: 'p', FIREBASE_WEB_API_KEY: 'k', POSTHOG_PROJECT_KEY: 'phc_x' };
    const r = await sendPaidEvent(env, F.checkoutCompleted('a'), 0, async (u, i) => { calls.push({ u, i }); return { ok: true }; });
    expect(r).toEqual({ firestore: true, posthog: true });
    expect(calls[0].u).toContain('documents:batchWrite');
    expect(JSON.parse(calls[1].i.body).batch[0].uuid).toBe(await eventIdFor('evt_test_checkout_1'));
    expect(await sendPaidEvent(env, F.checkoutCompleted('a'), 0, async () => { throw new Error('down'); })).toEqual({ firestore: false, posthog: false });
  });
});
