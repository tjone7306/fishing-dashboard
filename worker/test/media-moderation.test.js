// Catch photos, moderation: the order of the checks (OpenAI first, Grok on flagged photos only) and every
// way they can fail. The rule under test: nothing is shown to anyone unless a check really said it is fine.
// Fakes only: no real key, no real API call (docs/SOCIAL-MEDIA.md section 5).
import { describe, it, expect } from 'vitest';
import { classifyOpenAI, parseGrok, decide, moderatePhoto, GROK_PROMPT } from '../src/media/moderation.js';
import { housekeeping } from '../src/media/service.js';
import { PENDING_TTL_MS } from '../src/media/limits.js';
import { mediaEnv, member, create, upload, addPhoto, gallery, realFile, row, sentBytes, admin, post, get, call, J } from './media-harness.js';

const CLEAN = { scores: { sexual: 0.01, violence: 0.02 } };
const FLAGGED = { flagged: true, categories: { violence: true }, scores: { violence: 0.7, sexual: 0.01 } };
const strikes = (t, m) => t.db.raw.prepare('SELECT COUNT(*) AS n FROM media_strikes WHERE account_id = ?').get(m.id).n;
async function run(apis, { env = {}, body = { visibility: 'public' }, file } = {}) {
  const t = mediaEnv(env, apis);
  const m = await member(t);
  const p = await addPhoto(t, m, body, file);
  return { t, m, p, shown: await gallery(t) };
}

describe('order: OpenAI first, Grok only for photos OpenAI flagged', () => {
  it('a clean photo goes to OpenAI once, never to Grok', async () => {
    const { t, p, shown } = await run({ openai: () => CLEAN, grok: () => 'violation' });
    expect([t.api.openai.length, t.api.grok.length, p.photo.state, shown.length]).toEqual([1, 0, 'approved', 1]);
    expect(t.api.openai[0]).toMatchObject({ auth: 'Bearer sk-test-fake-not-real', body: { model: 'omni-moderation-latest' } });
  });
  it('a hundred clean photos: still never Grok (no random sample)', async () => {
    let grok = 0;
    const fetchFn = async (url) => { if (/x\.ai/.test(url)) grok++; return Response.json({ results: [{ flagged: false, categories: {}, category_scores: { sexual: 0.1 } }] }); };
    for (let i = 0; i < 100; i++) expect((await moderatePhoto({ OPENAI_API_KEY: 'k', XAI_API_KEY: 'k' }, new Uint8Array(4), 'image/jpeg', { fetchFn })).state).toBe('approved');
    expect(grok).toBe(0);
  });
  it('a flagged photo goes to OpenAI, then Grok, with the same stripped bytes', async () => {
    const order = [];
    const { t, p } = await run({ openai: () => { order.push('openai'); return FLAGGED; }, grok: () => { order.push('grok'); return 'ok'; } });
    expect(order).toEqual(['openai', 'grok']);
    const a = t.api.openai[0].body.input[0].image_url.url, g = t.api.grok[0].body.messages[0].content;
    expect(g[0].image_url.url).toBe(a);
    expect(sentBytes(a)).toEqual(t.r2.bytes('p/' + p.id));
    expect(g[1].text).toBe(GROK_PROMPT);
    expect(p.photo.state).toBe('held'); // Grok saying "ok" never overrules the flag: a person decides
  });
  it('nothing about the member is sent: no name, id, lake or species', async () => {
    const { t, m } = await run({ openai: () => FLAGGED }, { body: { visibility: 'public', species: 'Bluegill', lake: 'bartlett' } });
    const wire = JSON.stringify([t.api.openai[0].body, { ...t.api.grok[0].body }]).replace(/base64,[A-Za-z0-9+/=]+/g, '');
    for (const s of [m.id, m.handle, 'Angler', 'Bluegill', 'bartlett', 'example.com']) expect(wire).not.toContain(s);
  });
  it('private photos are checked too', async () => {
    const { t, p } = await run({ openai: () => FLAGGED, grok: () => 'violation' }, { body: {} });
    expect([t.api.openai.length, p.photo.state]).toEqual([1, 'rejected']);
  });
});

describe('OpenAI fails: the photo waits for a person and Grok is not asked', () => {
  const j = (x, status = 200) => () => Response.json(x, { status });
  const one = (r) => j({ results: [r] });
  const cases = [
    // [name, answer, calls made (a dropped connection or a 5xx gets one more try)]
    ['network error', () => 'error', 2], ['500', () => 'http500', 2], ['503', j({}, 503), 2],
    ['401 (bad key)', j({}, 401), 1], ['429 (rate limit)', j({}, 429), 1],
    ['HTML instead of JSON', () => new Response('<html>busy</html>'), 2],
    ['empty object', j({}), 1], ['null', j(null), 1], ['no results', j({ results: [] }), 1],
    ['no scores', one({ flagged: false, categories: {} }), 1],
    ['empty scores', one({ flagged: false, categories: {}, category_scores: {} }), 1],
    ['null scores', one({ flagged: false, categories: {}, category_scores: { sexual: null } }), 1],
    ['text scores', one({ flagged: false, categories: {}, category_scores: { sexual: 'low' } }), 1],
    ['no verdict', one({ categories: {}, category_scores: { sexual: 0.1 } }), 1],
  ];
  for (const [name, answer, calls] of cases) {
    it(name, async () => {
      const { t, m, p, shown } = await run({ openai: answer, grok: () => 'violation' });
      expect(p.status).toBe(200);
      expect(p.photo.state).toBe('held');
      expect([t.api.openai.length, t.api.grok.length, shown.length, strikes(t, m)]).toEqual([calls, 0, 0, 0]);
      expect(t.r2.objects.size).toBe(1); // kept, so a person can look
      const q = (await J(await admin(t, '/media/admin/queue'))).photos;
      expect(q[0]).toMatchObject({ id: p.id, mod_note: expect.stringMatching(/^openai_/) });
    });
  }
  it('one dropped connection is not held against the photo: the second try decides', async () => {
    let n = 0;
    const { t, p } = await run({ openai: () => (++n === 1 ? 'error' : CLEAN) });
    expect([t.api.openai.length, p.photo.state]).toEqual([2, 'approved']);
  });
  it('every call carries a time limit; a timeout is a failed check', async () => {
    const signals = [];
    const fetchFn = async (url, init) => { signals.push(init.signal); throw new DOMException('timed out', 'TimeoutError'); };
    const r = await moderatePhoto({ OPENAI_API_KEY: 'k', XAI_API_KEY: 'k' }, new Uint8Array(4), 'image/png', { fetchFn });
    expect(r).toMatchObject({ state: 'held', urgent: false, note: 'openai_failed' });
    expect(signals.length).toBe(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });
  it('a moderation address that is neither the real one nor local is never called', async () => {
    const { t, p } = await run({}, { env: { OPENAI_API_BASE: 'https://evil.example' } });
    expect(p.photo.state).toBe('held');
    expect(t.calls.some((c) => c.url.includes('evil'))).toBe(false);
  });
  it('a missing key: OpenAI key gone = held with no call at all', async () => {
    const { t, p } = await run({ grok: () => 'violation' }, { env: { OPENAI_API_KEY: undefined } });
    expect([p.photo.state, t.api.openai.length, t.api.grok.length]).toEqual(['held', 0, 0]);
  });
});

describe('Grok fails on a flagged photo: held, never rejected or shown', () => {
  const chat = (content) => () => Response.json({ choices: [{ message: { content } }] });
  for (const [name, grok] of [['network error', () => 'error'], ['500', () => 'http500'], ['prose', () => 'garbage'],
    ['401', () => new Response('{}', { status: 401 })], ['no choices', () => Response.json({})], ['null content', chat(null)], ['list content', chat([{ text: '{"verdict":"violation"}' }])],
    ['broken JSON', chat('{"verdict":"violation"')], ['unknown verdict', chat('{"verdict":"VIOLATION"}')], ['verdict in a list', chat('{"verdict":["violation"]}')]]) {
    it(name, async () => {
      const { t, m, p, shown } = await run({ openai: () => FLAGGED, grok });
      expect([p.photo.state, shown.length, strikes(t, m), t.r2.objects.size, t.api.grok.length]).toEqual(['held', 0, 0, 1, 1]);
    });
  }
  it('no xAI key, or a WebP (Grok cannot read it): held without a call', async () => {
    for (const o of [{ env: { XAI_API_KEY: undefined } }, { file: realFile('real.webp') }]) {
      const { t, p } = await run({ openai: () => FLAGGED, grok: () => 'violation' }, o);
      expect([p.photo.state, t.api.grok.length]).toEqual(['held', 0]);
    }
  });
});

describe('possible minors are kept for Tim, never deleted automatically', () => {
  const grokSays = (verdict, categories) => () => Response.json({ choices: [{ message: { content: JSON.stringify({ verdict, categories }) } }] });
  it('Grok naming a possible minor: held as urgent, file kept, hidden from everyone, no strike', async () => {
    for (const verdict of ['violation', 'unsure']) {
      const { t, m, p, shown } = await run({ openai: () => ({ flagged: true, scores: { sexual: 0.95 } }), grok: grokSays(verdict, ['nudity', 'minors']) });
      expect([p.photo.state, p.photo.image_url, shown.length, strikes(t, m), t.r2.objects.size]).toEqual(['held', null, 0, 0, 1]);
      expect(row(t, p.id).urgent).toBe(1);
      expect((await get(t, m, `/media/photos/${p.id}/image`)).status).toBe(404);
      expect((await J(await admin(t, '/media/admin/queue'))).photos[0]).toMatchObject({ id: p.id, urgent: true });
      expect(JSON.stringify(p)).not.toMatch(/minor|grok|urgent/i); // the owner only reads "Under review"
    }
  });
  it('a child holding a fish is fine: "ok" with a child mentioned is not urgent', () => {
    expect(parseGrok('{"verdict":"ok","categories":["child"]}').minors).toBeUndefined();
    expect(parseGrok('{"verdict":"violation","categories":["sexual_minors"]}').minors).toBe(true);
    expect(parseGrok('{"verdict":"violation","categories":["nudity"]}').minors).toBeUndefined();
    expect(decide('severe', 'violation', true)).toEqual({ state: 'held', urgent: true });
  });
  it('an OpenAI minors score wins over every other class', () => {
    expect(classifyOpenAI({ flagged: true, categories: { 'sexual/minors': false }, category_scores: { sexual: 0.99, 'sexual/minors': 0.6 } }).cls).toBe('minors');
    expect(classifyOpenAI({ flagged: false, categories: {}, category_scores: { sexual: 0.49, 'sexual/minors': 0.01 } }).cls).toBe('clean');
    expect(classifyOpenAI({ flagged: false, categories: {}, category_scores: { sexual: 0.5 } }).cls).toBe('flagged');
    expect(classifyOpenAI({ flagged: false, categories: {}, category_scores: { sexual: 0.85 } }).cls).toBe('severe');
  });
});

describe('interrupted checks and storage trouble', () => {
  async function stuck(t, m) { // the Worker stopped after storing the file, before the answer
    const p = await addPhoto(t, m, { visibility: 'public' });
    t.db.raw.prepare("UPDATE media_photos SET state = 'pending', decided_at = NULL WHERE id = ?").run(p.id);
    return p.id;
  }
  it('a photo stuck on "Checking" goes to a person after 15 minutes, not to the gallery', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const id = await stuck(t, m);
    await housekeeping(t.env, t.now + PENDING_TTL_MS - 1000);
    expect(row(t, id).state).toBe('pending');
    await housekeeping(t.env, t.now + PENDING_TTL_MS + 1000);
    expect(row(t, id)).toMatchObject({ state: 'held', mod_note: 'check_interrupted' });
    expect((await gallery(t)).length).toBe(0);
    expect((await J(await admin(t, '/media/admin/decide', { photo_id: id, action: 'approve' }))).photo.state).toBe('approved');
  });
  it('stuck without a file (it never reached R2): the record goes away', async () => {
    const t = mediaEnv();
    const id = await stuck(t, await member(t));
    t.r2.objects.clear();
    await housekeeping(t.env, t.now + PENDING_TTL_MS + 1000);
    expect(row(t, id)).toBeUndefined();
  });
  it('R2 down while a photo is rejected: nobody can open it, and the next hour deletes the file', async () => {
    const t = mediaEnv({}, { openai: () => FLAGGED, grok: () => 'violation' });
    const m = await member(t);
    t.r2.failDelete = true;
    const p = await addPhoto(t, m, { visibility: 'public' });
    expect([p.status, p.photo.state, p.photo.image_url, strikes(t, m)]).toEqual([200, 'rejected', null, 1]);
    expect(t.r2.objects.size).toBe(1);
    expect((await get(t, m, `/media/photos/${p.id}/image`)).status).toBe(404);
    await housekeeping(t.env, t.now + 1000); // still down: nothing breaks
    expect(row(t, p.id).r2_key).toBe('p/' + p.id);
    t.r2.failDelete = false;
    await housekeeping(t.env, t.now + 2000);
    expect([t.r2.objects.size, row(t, p.id).r2_key, row(t, p.id).state, strikes(t, m)]).toEqual([0, null, 'rejected', 1]);
  });
  it('the hourly run goes on with the rest when R2 is down', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const id = await stuck(t, m);
    const waiting = await create(t, m);
    t.r2.head = async () => { throw new Error('r2 down'); };
    await housekeeping(t.env, t.now + 2 * 3600e3);
    expect(row(t, id).state).toBe('pending');
    expect(row(t, waiting.photo.id)).toBeUndefined();
  });
});

describe('reports after Tim has looked', () => {
  it('once approved by Tim, old reports do not count; three new ones hide it again', async () => {
    const t = mediaEnv();
    const owner = await member(t);
    const p = await addPhoto(t, owner, { visibility: 'public' });
    const report = async () => { t.advance(1000); return (await post(t, await member(t), `/media/photos/${p.id}/report`, { reason: 'spam' })).status; };
    for (let i = 0; i < 3; i++) expect(await report()).toBe(200);
    expect(row(t, p.id).state).toBe('held');
    t.advance(1000);
    await admin(t, '/media/admin/decide', { photo_id: p.id, action: 'approve' });
    await report(); await report();
    expect(row(t, p.id)).toMatchObject({ state: 'approved', report_count: 5 });
    await report();
    expect(row(t, p.id)).toMatchObject({ state: 'held', report_count: 6 });
  });
});
