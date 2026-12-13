// Local-test switches, all OFF in production (none of these are in wrangler.toml).
//
//   STRIPE_API_BASE, RESEND_API_BASE, TURNSTILE_API_BASE
//       Point the Worker at the local mock (worker/e2e/stripe-mock.mjs). Only the real host or a
//       plain-http 127.0.0.1 / localhost address is accepted; anything else throws, so a typo can't
//       send keys to a third party.
//   E2E_TEST_CLOCK = "true"
//       Enables the fake clock (offset kept in KV) and the /__e2e/* routes used by the end-to-end
//       harness (worker/e2e/run-e2e.mjs). Honoured ONLY with a Stripe TEST key (sk_test_ / rk_test_);
//       with a live key, or when unset, the routes answer 404 and the real clock is used.

export const isLiveKey = (k) => /^(sk|rk)_live_/.test(String(k || ''));
export const isTestKey = (k) => /^(sk|rk)_test_/.test(String(k || ''));

const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/;

export function apiBase(env, name, def) {
  const v = env && env[name];
  if (!v) return def;
  const s = String(v).replace(/\/+$/, '');
  if (s === def || LOCAL.test(s)) return s;
  throw new Error(`${name} must be ${def} or a local http://127.0.0.1 mock`);
}

export function e2eEnabled(env) {
  return !!env && env.E2E_TEST_CLOCK === 'true' && isTestKey(env.STRIPE_SECRET_KEY);
}

export const E2E_CLOCK_KEY = '__e2e:clock_offset_ms';

/** env with __now = real time + the KV offset, when the E2E clock is on (and no clock is injected). */
export async function withE2EClock(env) {
  if (!e2eEnabled(env) || env.__now) return env;
  const off = Number((await env.ACCOUNTS.get(E2E_CLOCK_KEY)) || 0);
  // __e2eClock: webhook signature timestamps stay on REAL time (Stripe signs with real time even when
  // a test clock is advanced), only entitlement / trial / reminder logic uses the shifted clock.
  return Object.assign({}, env, { __now: () => Date.now() + off, __e2eClock: true });
}
