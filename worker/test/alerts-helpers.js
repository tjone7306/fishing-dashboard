// Shared helpers for the alert tests (alerts-*.test.js). D1 is node:sqlite with the real migrations; email and
// push senders are recorders. noNetwork() makes any real outbound call fail the test: nothing here may ever
// reach Resend, a push service or the live site.
import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, expect } from 'vitest';
import worker from '../src/index.js';
import { putAccount } from '../src/store.js';
import { signToken } from '../src/token.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { FakeD1 } from './chat-fakes.js';
import * as C from '../src/alerts/config.js';

const MIG = readFileSync(new URL('../migrations/0100_alerts.sql', import.meta.url), 'utf8');

/** Arizona wall clock -> UTC ms. az(2026, 12, 14, 9, 30) = 9:30 AM on Dec 14. */
export const az = (y, mo, d, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h + 7, mi, s);

export function noNetwork() {
  const real = globalThis.fetch;
  const tried = [];
  beforeAll(() => { globalThis.fetch = async (u) => { tried.push(String(u)); throw new Error('network blocked in tests: ' + u); }; });
  afterAll(() => { globalThis.fetch = real; expect(tried).toEqual([]); });
}

/** FakeD1 that counts statements (a Worker invocation has a query limit) and can fail on demand. */
export class CountingD1 extends FakeD1 {
  constructor() { super(); this.raw.exec(MIG); this.statements = 0; this.failBatch = null; }
  prepare(sql) { if (this.failOn && this.failOn.test(sql)) throw new Error('D1_ERROR: injected'); this.statements++; return super.prepare(sql); }
  async batch(stmts) { if (this.failBatch) this.failBatch(stmts); return super.batch(stmts); }
}

/** World at Arizona time `at`, alerts on. */
export function world(over = {}, at = az(2026, 12, 14, 9)) {
  const t = makeEnv();
  t.advance(at - t.now);
  t.db = new CountingD1();
  Object.assign(t.env, { SOCIAL_ALERTS: 'on', CHAT_DB: t.db }, over);
  t.to = (ms) => t.advance(ms - t.now);
  t.rows = (sql, ...a) => t.db.raw.prepare(sql).all(...a).map((r) => ({ ...r }));
  return t;
}
export const PUSH_ENV = { SOCIAL_ALERTS_PUSH: 'on', VAPID_PUBLIC_KEY: 'x', VAPID_PRIVATE_KEY: 'y' };

let n = 0;
export const DEV = 'devALERTTESTBROWSER0001';
/** A paid member straight into KV, plus a web pass token. */
export async function person(t, over = {}) {
  const id = (++n).toString(16).padStart(32, '0');
  const acct = { id, email: `m${n}@example.com`, paid_until: t.now + 400 * 864e5, devices: [{ id: DEV, at: t.now }], ...over };
  await putAccount(t.env, acct, t.now);
  const token = await signToken(t.env.HMAC_SECRET, { sub: id, st: 'paid', iat: Math.floor(t.now / 1000), exp: Math.floor(t.now / 1000) + 400 * 86400 });
  return { id, acct, token, email: acct.email, save: (p) => putAccount(t.env, Object.assign(acct, p), t.now) };
}
/** Subscription row written directly (the routes have their own tests). */
export function sub(t, m, lake, threshold = 70, over = {}) {
  const r = { id: 'al_' + (++n).toString(36).padStart(16, '0'), channels: 'email', quiet_start: null, quiet_end: null, paused: 0, armed: 1, ...over };
  t.db.raw.prepare('INSERT INTO alert_subs (id, account_id, lake, threshold, channels, quiet_start, quiet_end, paused, armed, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(r.id, m.id, lake, threshold, r.channels, r.quiet_start, r.quiet_end, r.paused, r.armed, t.now, t.now);
  return r.id;
}
export const quiet = (t, m, start, end, paused = 0) => t.db.raw.prepare('INSERT INTO alert_prefs VALUES (?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, paused = excluded.paused').run(m.id, start, end, paused, t.now);
export const device = (t, m, name) => t.db.raw.prepare('INSERT INTO alert_push (endpoint, account_id, p256dh, auth, created_at, fails) VALUES (?,?,?,?,?,0)').run('https://fcm.googleapis.com/fcm/send/' + name, m.id, 'k', 'a', t.now);

/** Score provider. `map` = {lake: score} or (day) => {lake: score}. */
export const scores = (map) => async (day) => ({
  lakes: Object.fromEntries(Object.entries(typeof map === 'function' ? map(day) : map).map(([k, s]) => [k, { score: s, verdict: C.verdictFor(s), name: C.LAKE_NAMES[k], best: '6:00 AM – 8:00 AM' }])),
});
/** Recording senders; set .fail / .reply to change the answer. */
export function outbox() {
  const o = {
    mail: [], pushes: [], fail: false, reply: null,
    email: async (env, m) => { if (o.fail) throw new Error('resend 500'); o.mail.push(m); },
    push: async (env, s, msg) => { const r = o.reply ? o.reply(s) : { ok: true, status: 201 }; if (r.ok) o.pushes.push({ endpoint: s.endpoint, msg }); return r; },
    get subjects() { return o.mail.map((m) => m.subject); },
  };
  return o;
}
export const call = (t, r) => worker.fetch(r, t.env);
export const post = (t, m, path, body = {}) => call(t, req('POST', path, { body, token: m.token, headers: { [DEVICE_HEADER]: DEV } }));
export const J = async (r) => ({ status: r.status, ...(await r.json()) });
