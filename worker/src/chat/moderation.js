// Message moderation hook (docs/chat-api.md section 8). OFF unless SOCIAL_CHAT_MODERATION = "on".
// When on: OpenAI omni-moderation (free endpoint) on every message BEFORE it is delivered. The key is the
// Worker secret OPENAI_API_KEY (never in the repo). Fetch is injectable (env.__fetch) so tests never call
// OpenAI. Policy:
//   reject  clear violations (any category score >= REJECT_AT, or any sexual/minors signal): not stored
//   hold    flagged by OpenAI, or any score >= HOLD_AT, or the check failed / timed out / no key:
//           stored as 'held', visible only to the sender until Tim reviews it
//   ok      everything else
import { apiBase } from '../guard.js';

export const REJECT_AT = 0.85;
export const HOLD_AT = 0.5;
export const MODEL = 'omni-moderation-latest';
export const moderationOn = (env) => !!env && env.SOCIAL_CHAT_MODERATION === 'on';

/** Verdict for one OpenAI moderation result object. */
export function decide(result) {
  if (!result || typeof result !== 'object') return { verdict: 'hold', note: 'check_failed' };
  const scores = result.category_scores || {};
  const cats = result.categories || {};
  const flaggedCats = Object.keys(cats).filter((k) => cats[k] === true);
  const high = Object.keys(scores).filter((k) => Number(scores[k]) >= HOLD_AT);
  if (cats['sexual/minors'] || Number(scores['sexual/minors']) >= HOLD_AT) return { verdict: 'reject', note: 'sexual/minors' };
  const top = Object.keys(scores).filter((k) => Number(scores[k]) >= REJECT_AT);
  if (top.length) return { verdict: 'reject', note: top.join(',') };
  if (result.flagged || flaggedCats.length || high.length) return { verdict: 'hold', note: [...new Set([...flaggedCats, ...high])].join(',') || 'flagged' };
  return { verdict: 'ok', note: null };
}

/** {verdict: 'ok'|'hold'|'reject', note} for `text`. Never throws. */
export async function moderate(env, text, fetchFn = env.__fetch || fetch) {
  if (!moderationOn(env)) return { verdict: 'ok', note: null };
  if (!env.OPENAI_API_KEY) return { verdict: 'hold', note: 'no_key' };
  try {
    const init = {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input: text }),
    };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(4000);
    const r = await fetchFn(apiBase(env, 'OPENAI_API_BASE', 'https://api.openai.com') + '/v1/moderations', init);
    if (!r.ok) return { verdict: 'hold', note: 'check_failed' };
    const j = await r.json();
    return decide(j && Array.isArray(j.results) ? j.results[0] : null);
  } catch (e) {
    return { verdict: 'hold', note: 'check_failed' };
  }
}

export const REJECT_MESSAGE = "This message can't be sent because it looks like it breaks the community rules.";
