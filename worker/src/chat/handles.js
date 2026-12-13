// Unique handles: screen name + 4-digit discriminator, e.g. "Tim#4821" (docs/chat-api.md section 3).
// The name part is the screen name (worker/src/profile.js rules) with any "#" removed, so the split is
// unambiguous. Unique on (lower-case name, discriminator) by a D1 UNIQUE constraint.
import { cleanText } from '../profile.js';

const DISC = /^\d{4}$/;
export const handleName = (screenName) => cleanText(String(screenName || '')).replace(/#/g, '').replace(/\s+/g, ' ').trim();
export const nameKey = (name) => name.toLowerCase();
export const formatHandle = (row) => (row ? `${row.name}#${row.disc}` : null);
export const randomDisc = (rand = Math.random) => String(1000 + Math.floor(rand() * 9000));

/** "Tim#4821" / "tim # 4821" -> {name_key, disc}, or null. */
export function parseHandle(raw) {
  if (typeof raw !== 'string' || raw.length > 80) return null;
  const s = cleanText(raw);
  const i = s.lastIndexOf('#');
  if (i <= 0) return null;
  const name = s.slice(0, i).replace(/#/g, '').trim();
  const disc = s.slice(i + 1).trim();
  if (!name || !DISC.test(disc)) return null;
  return { name_key: nameKey(name.replace(/\s+/g, ' ')), disc };
}

export async function getHandle(db, accountId) {
  return db.prepare('SELECT account_id, name, disc FROM chat_handles WHERE account_id = ?').bind(accountId).first();
}

export async function findHandle(db, parsed) {
  if (!parsed) return null;
  return db.prepare('SELECT account_id, name, disc FROM chat_handles WHERE name_key = ? AND disc = ?').bind(parsed.name_key, parsed.disc).first();
}

const isUnique = (e) => /UNIQUE|constraint/i.test(String(e && e.message));

/**
 * Claim or refresh the handle for `screenName`. Keeps the old discriminator when the new name + old
 * number is free, else draws random ones. Returns {row} or {error}.
 */
export async function claimHandle(db, accountId, screenName, nowMs, rand = Math.random) {
  const name = handleName(screenName);
  if (!name || [...name].length < 2) return { error: 'screen_name_required' };
  const cur = await getHandle(db, accountId);
  if (cur && cur.name === name) return { row: cur };
  const tries = [];
  if (cur) tries.push(cur.disc);
  for (let i = 0; i < 25; i++) tries.push(randomDisc(rand));
  for (const disc of [...new Set(tries)]) {
    try {
      if (cur) {
        await db.prepare('UPDATE chat_handles SET name = ?, name_key = ?, disc = ?, updated_at = ? WHERE account_id = ?')
          .bind(name, nameKey(name), disc, nowMs, accountId).run();
      } else {
        await db.prepare('INSERT INTO chat_handles (account_id, name, name_key, disc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(accountId, name, nameKey(name), disc, nowMs, nowMs).run();
      }
      return { row: { account_id: accountId, name, disc } };
    } catch (e) {
      if (!isUnique(e)) throw e;
    }
  }
  return { error: 'handle_unavailable' };
}
