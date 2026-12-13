// Server-side account record in Cloudflare KV (binding ACCOUNTS). D1 would also work; KV is enough
// at this size (free tier: 100k reads/day, 1k writes/day).
//
// Keys:
//   acct:<id>              account record (JSON), id = HMAC(ACCOUNT_ID_SECRET, "email:" + normalized email)
//                          (ACCOUNT_ID_SECRET falls back to HMAC_SECRET; it is never rotated, see the runbook)
//   sub:<subscription id>  -> account id     (webhook lookups)
//   cus:<customer id>      -> account id     (refund / dispute lookups)
//   evt:<stripe event id>  -> "1"            (webhook idempotency, 30-day TTL)
//   ml:<nonce>             magic link record (15-minute TTL)
//   so:<nonce>             -> account id     ("sign out other devices" link, single use, 24-hour TTL)
// Record field `devices`: [{id, at}] newest first, at most 2 (worker/src/devices.js). Absent on
// records created before the two-device limit (those are not limited until the next sign-in).
// Record fields `screen_name`, `checkout_name`, `friendly_off`: the signed-in name (worker/src/profile.js).
//   due:<ISO time>:<id>    trial reminder index (sorted by due time)
//   rl:<bucket>:<key>      rate-limit counters (fallback when no Rate Limiting binding)
// No IP addresses or fingerprints are stored anywhere.
import { hmacHex } from './crypto.js';

/** Stable account id. Uses ACCOUNT_ID_SECRET (never rotated: changing it orphans every account) and
 *  falls back to HMAC_SECRET, so a deployment that started with HMAC_SECRET only can rotate it by first
 *  setting ACCOUNT_ID_SECRET to the old HMAC_SECRET value (docs/RUNBOOK-KEYS-AND-REFUNDS.md). */
export async function accountId(env, normalizedEmail) {
  return (await hmacHex(env.ACCOUNT_ID_SECRET || env.HMAC_SECRET, 'email:' + normalizedEmail)).slice(0, 32);
}

export function newAccount(id, email, nowMs) {
  return {
    id, email, created: nowMs,
    trial_start: null, trial_end: null, trial_reminded: false, reminders_opt_out: false,
    paid_until: null, customer_id: null, subscription_id: null, cancel_at_period_end: false,
    revoked: false, flagged: false, updated: nowMs,
  };
}

export async function getAccount(env, id) {
  if (!id) return null;
  return env.ACCOUNTS.get('acct:' + id, 'json');
}

export async function putAccount(env, acct, nowMs) {
  acct.updated = nowMs;
  await env.ACCOUNTS.put('acct:' + acct.id, JSON.stringify(acct));
  if (acct.subscription_id) await env.ACCOUNTS.put('sub:' + acct.subscription_id, acct.id);
  if (acct.customer_id) await env.ACCOUNTS.put('cus:' + acct.customer_id, acct.id);
  return acct;
}

export async function deleteAccount(env, acct) {
  await env.ACCOUNTS.delete('acct:' + acct.id);
  if (acct.subscription_id) await env.ACCOUNTS.delete('sub:' + acct.subscription_id);
  if (acct.customer_id) await env.ACCOUNTS.delete('cus:' + acct.customer_id);
  if (acct.trial_end) await env.ACCOUNTS.delete(dueKey(acct));
}

/**
 * Entitlement from the record. paid_until already includes the grace period.
 * Returns {state: 'paid'|'trial'|'free', until (ms)|null}.
 */
export function entitlement(acct, nowMs) {
  if (!acct || acct.revoked) return { state: 'free', until: null };
  if (acct.paid_until && acct.paid_until > nowMs) return { state: 'paid', until: acct.paid_until };
  if (acct.trial_end && acct.trial_end > nowMs) return { state: 'trial', until: acct.trial_end };
  return { state: 'free', until: null };
}

/** Start the one-and-only trial for this account. Returns false if it already had one or is paid. */
export function startTrial(acct, nowMs, days) {
  if (acct.trial_start || acct.paid_until || acct.subscription_id) return false;
  acct.trial_start = nowMs;
  acct.trial_end = nowMs + days * 864e5;
  return true;
}

export function reminderDueAt(trialEndMs, hoursBefore = 48) {
  return trialEndMs - hoursBefore * 3600e3;
}
export function dueKey(acct, hoursBefore = 48) {
  return `due:${new Date(reminderDueAt(acct.trial_end, hoursBefore)).toISOString()}:${acct.id}`;
}

export async function findBy(env, prefix, value) {
  if (!value) return null;
  const id = await env.ACCOUNTS.get(prefix + value);
  return id ? getAccount(env, id) : null;
}
