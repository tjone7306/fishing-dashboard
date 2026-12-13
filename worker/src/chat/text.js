// Message text rules (docs/chat-api.md section 4): text only, up to MAX_BODY characters.
import { MAX_BODY } from './limits.js';

// Control, format (bidi overrides, zero-width), private-use, surrogates, line/paragraph separators.
// Kept: "\n" (line breaks) and U+200D (zero-width joiner, needed by emoji sequences such as families).
const STRIP = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** Clean a message body. Returns {body} or {error:'bad_body', message}. */
export function cleanBody(raw) {
  if (typeof raw !== 'string') return { error: 'bad_body', message: 'Type a message first.' };
  if (raw.length > MAX_BODY * 8) return { error: 'bad_body', message: `Messages can be up to ${MAX_BODY} characters.` };
  const s = raw.normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(STRIP, (c) => (c === '\n' || c === '‍' ? c : ''))
    .split('\n').map((l) => l.replace(/\s+$/u, '')).join('\n')
    .replace(/\n{4,}/g, '\n\n\n')   // at most 2 blank lines in a row
    .trim();
  if (!s) return { error: 'bad_body', message: 'Type a message first.' };
  if ([...s].length > MAX_BODY) return { error: 'bad_body', message: `Messages can be up to ${MAX_BODY} characters.` };
  return { body: s };
}

/** Optional idempotency key from the client. Returns the id, null (absent) or false (malformed). */
export function cleanClientId(v) {
  if (v === undefined || v === null || v === '') return null;
  return typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : false;
}
