// D1 state for app accounts (migrations/0002_app.sql): atomic counters, email codes, used SIWA nonces.
// Each operation is a single SQL statement, so it is atomic on D1's single primary even when many
// requests arrive at once from many networks (KV read-modify-write is not; see docs/chat-api.md 14.7).
const db = (env) => env.CHAT_DB;
export const appDbReady = (env) => !!(env && env.CHAT_DB);

/** Count one hit on `key` in a fixed window. Returns true when the count is now above `limit`. */
export async function overLimit(env, key, limit, windowSec, now) {
  const slot = Math.floor(now / 1000 / windowSec) * windowSec; // window start, seconds
  const r = await db(env).prepare('INSERT INTO app_counters (k, slot, n) VALUES (?, ?, 1) ON CONFLICT(k, slot) DO UPDATE SET n = n + 1 RETURNING n')
    .bind(key, slot).first();
  return !!r && r.n > limit;
}

export async function saveCode(env, id, hash, exp, now) {
  await db(env).prepare(`INSERT INTO app_codes (account_id, hash, tries, exp, created_at) VALUES (?, ?, 0, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET hash = excluded.hash, tries = 0, exp = excluded.exp, created_at = excluded.created_at`)
    .bind(id, hash, exp, now).run();
}

/**
 * Spend one attempt on the pending code, atomically, BEFORE comparing. Returns {hash, tries} or null when
 * there is no live code (none, expired, or out of attempts).
 */
export async function takeAttempt(env, id, maxTries, now) {
  return db(env).prepare('UPDATE app_codes SET tries = tries + 1 WHERE account_id = ? AND exp > ? AND tries < ? RETURNING hash, tries')
    .bind(id, now, maxTries).first();
}

/** Consume the code (single use): true only for the one request that deleted it. */
export async function consumeCode(env, id, hash) {
  const r = await db(env).prepare('DELETE FROM app_codes WHERE account_id = ? AND hash = ?').bind(id, hash).run();
  return !!(r && r.meta && r.meta.changes === 1);
}
/** On account deletion (whatever the flag). A bound database without the app tables (migration 0002 not
 *  applied yet, e.g. while every social flag is off) has no codes to drop and must never block a deletion. */
export async function dropCode(env, id) {
  if (!appDbReady(env)) return;
  try {
    await db(env).prepare('DELETE FROM app_codes WHERE account_id = ?').bind(id).run();
  } catch (e) {
    if (!/no such table/i.test(String(e && e.message))) throw e;
  }
}

/** Record a Sign in with Apple nonce. false when it was already used (replay). */
export async function firstUseOfNonce(env, nonce, expMs) {
  const r = await db(env).prepare('INSERT OR IGNORE INTO app_nonces (nonce, exp) VALUES (?, ?)').bind(nonce, expMs).run();
  return !!(r && r.meta && r.meta.changes === 1);
}

/** Hourly cleanup (cron): old counter windows, expired codes and nonces. */
export async function appHousekeeping(env, now) {
  if (!appDbReady(env)) return;
  const d = db(env);
  await d.batch([
    d.prepare('DELETE FROM app_counters WHERE slot < ?').bind(Math.floor(now / 1000) - 2 * 86400), // windows that started over 2 days ago
    d.prepare('DELETE FROM app_codes WHERE exp < ?').bind(now),
    d.prepare('DELETE FROM app_nonces WHERE exp < ?').bind(now),
  ]);
}
