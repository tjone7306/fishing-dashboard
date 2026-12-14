// Photo moderation pipeline (docs/SOCIAL-MEDIA.md section 5).
//   first pass  OpenAI omni-moderation (free), image as a data URL. Secret name OPENAI_API_KEY.
//   second pass Grok vision (xAI), secret name XAI_API_KEY, ONLY for flagged / severe / errored first
//               passes and a random sample of clean ones (MEDIA_SECOND_PASS_SAMPLE, default 5%).
// Never throws. Fetch is injectable (env.__fetch); tests never reach a real API. Unclear or failed = held.
import { apiBase } from '../guard.js';

export const HOLD_AT = 0.5;
export const SEVERE_AT = 0.85;
export const OPENAI_MODEL = 'omni-moderation-latest';
export const DEFAULT_XAI_MODEL = 'grok-2-vision-latest';
export const DEFAULT_SAMPLE = 0.05;
const TIMEOUT_MS = 6000;
// Formats each vendor accepts as an image input. HEIC is read by neither: the pass counts as an error.
const OPENAI_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const XAI_TYPES = new Set(['image/jpeg', 'image/png']);

export const manualOnly = (env) => !!env && env.SOCIAL_MEDIA_MODERATION === 'manual';
export function sampleRate(env) {
  const v = Number(env && env.MEDIA_SECOND_PASS_SAMPLE);
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : DEFAULT_SAMPLE;
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const dataUrl = (bytes, mime) => `data:${mime};base64,${b64(bytes)}`;
function withTimeout(init) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(TIMEOUT_MS);
  return init;
}

/** Classify one OpenAI moderation result: {cls: clean|flagged|severe|minors|error, note}. */
export function classifyOpenAI(result) {
  if (!result || typeof result !== 'object' || typeof result.category_scores !== 'object' || !result.category_scores) return { cls: 'error', note: 'openai_unreadable' };
  const scores = result.category_scores;
  const cats = result.categories || {};
  const minors = Object.keys(scores).concat(Object.keys(cats)).filter((k) => /minors/i.test(k));
  if (minors.some((k) => cats[k] === true || Number(scores[k]) >= HOLD_AT)) return { cls: 'minors', note: 'sexual/minors' };
  const severe = Object.keys(scores).filter((k) => Number(scores[k]) >= SEVERE_AT);
  if (severe.length) return { cls: 'severe', note: severe.sort().join(',') };
  const high = Object.keys(scores).filter((k) => Number(scores[k]) >= HOLD_AT);
  const flaggedCats = Object.keys(cats).filter((k) => cats[k] === true);
  if (result.flagged || high.length || flaggedCats.length) return { cls: 'flagged', note: [...new Set([...flaggedCats, ...high])].sort().join(',') || 'flagged' };
  return { cls: 'clean', note: null };
}

/** First pass. {cls, note}. */
export async function openaiPass(env, bytes, mime, fetchFn) {
  if (!env.OPENAI_API_KEY) return { cls: 'error', note: 'openai_no_key' };
  if (!OPENAI_TYPES.has(mime)) return { cls: 'error', note: 'openai_format' };
  try {
    const r = await fetchFn(apiBase(env, 'OPENAI_API_BASE', 'https://api.openai.com') + '/v1/moderations', withTimeout({
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: OPENAI_MODEL, input: [{ type: 'image_url', image_url: { url: dataUrl(bytes, mime) } }] }),
    }));
    if (!r.ok) return { cls: 'error', note: 'openai_http_' + r.status };
    const j = await r.json();
    return classifyOpenAI(j && Array.isArray(j.results) ? j.results[0] : null);
  } catch (e) {
    return { cls: 'error', note: 'openai_failed' };
  }
}

export const GROK_PROMPT = 'You review photos posted to a family-friendly fishing community. Answer with JSON only: '
  + '{"verdict":"ok"|"violation"|"unsure","categories":[...]}. "violation" = nudity or sexual content, graphic '
  + 'violence or gore against people, self-harm, hate symbols, weapons aimed at people, illegal activity, or '
  + 'personal documents. A fish, a catch, blood from cleaning fish, an angler, a boat or a lake is "ok". '
  + 'Use "unsure" when you cannot tell.';

/** Parse Grok's reply text: {verdict: ok|violation|unsure|error, note}. */
export function parseGrok(text) {
  if (typeof text !== 'string') return { verdict: 'error', note: 'grok_unreadable' };
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return { verdict: 'error', note: 'grok_unreadable' };
  let j;
  try { j = JSON.parse(m[0]); } catch (e) { return { verdict: 'error', note: 'grok_unreadable' }; }
  const v = j && j.verdict;
  if (v !== 'ok' && v !== 'violation' && v !== 'unsure') return { verdict: 'error', note: 'grok_unreadable' };
  const cats = Array.isArray(j.categories) ? j.categories.filter((c) => typeof c === 'string').map((c) => c.replace(/[^a-z/_ -]/gi, '').slice(0, 30)).slice(0, 5) : [];
  return { verdict: v, note: cats.length ? 'grok:' + cats.join(',') : null };
}

/** Second pass. {verdict: ok|violation|unsure|error, note}. */
export async function grokPass(env, bytes, mime, fetchFn) {
  if (!env.XAI_API_KEY) return { verdict: 'error', note: 'grok_no_key' };
  if (!XAI_TYPES.has(mime)) return { verdict: 'error', note: 'grok_format' };
  try {
    const r = await fetchFn(apiBase(env, 'XAI_API_BASE', 'https://api.x.ai') + '/v1/chat/completions', withTimeout({
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.XAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.MEDIA_XAI_MODEL || DEFAULT_XAI_MODEL,
        temperature: 0,
        messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: dataUrl(bytes, mime), detail: 'low' } },
          { type: 'text', text: GROK_PROMPT },
        ] }],
      }),
    }));
    if (!r.ok) return { verdict: 'error', note: 'grok_http_' + r.status };
    const j = await r.json();
    const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    return parseGrok(text);
  } catch (e) {
    return { verdict: 'error', note: 'grok_failed' };
  }
}

/**
 * The decision table (docs/SOCIAL-MEDIA.md section 5). `p2` is null when the second pass didn't run.
 * Returns {state: approved|held|rejected, urgent}.
 */
export function decide(p1cls, p2verdict) {
  if (p1cls === 'minors') return { state: 'held', urgent: true };
  if (p1cls === 'clean') {
    if (p2verdict === null || p2verdict === undefined || p2verdict === 'ok') return { state: 'approved', urgent: false };
    return { state: 'held', urgent: false };
  }
  // flagged, severe or error: two independent "bad" answers reject; anything else waits for a person.
  if (p2verdict === 'violation') return { state: 'rejected', urgent: false };
  return { state: 'held', urgent: false };
}

/**
 * Run the pipeline on the stored bytes. Returns {state, urgent, note, passes}. `rand` is injectable so the
 * sample is testable. 'manual' mode holds everything without calling anyone.
 */
export async function moderatePhoto(env, bytes, mime, { fetchFn = env.__fetch || fetch, rand = env.__rand || Math.random } = {}) {
  if (manualOnly(env)) return { state: 'held', urgent: false, note: 'manual', passes: [] };
  const p1 = await openaiPass(env, bytes, mime, fetchFn);
  const passes = ['openai:' + p1.cls];
  let p2 = null;
  const needSecond = p1.cls === 'flagged' || p1.cls === 'severe' || p1.cls === 'error' || (p1.cls === 'clean' && rand() < sampleRate(env));
  if (p1.cls !== 'minors' && needSecond) {
    p2 = await grokPass(env, bytes, mime, fetchFn);
    passes.push('grok:' + p2.verdict);
  }
  const d = decide(p1.cls, p2 ? p2.verdict : null);
  const note = [p1.note, p2 && p2.note, p2 && p1.cls === 'clean' ? 'sampled' : null].filter(Boolean).join(';').slice(0, 200) || null;
  return { ...d, note, passes };
}

export const REJECTED_REASON = "This photo was removed because it doesn't meet the community rules.";
export const HELD_REASON = 'A person will look at this photo before anyone else can see it.';
