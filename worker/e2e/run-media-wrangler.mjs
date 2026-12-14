// Catch photos smoke test in local `wrangler dev` (workerd + miniflare): REAL local D1 (every migration,
// incl. 0300_media_photos.sql, applied to a throwaway folder) and a REAL local R2 simulation for the MEDIA
// binding. No Cloudflare login, nothing deployed, no remote D1/R2. OpenAI and xAI are a tiny mock on
// 127.0.0.1 (apiBase only accepts the real host or a local mock); emails go to the local mock only.
//   cd worker && npm run e2e:media
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { unstable_dev } from 'wrangler';
import { startStripeMock } from './stripe-mock.mjs';
import { makeClient } from './scenario.mjs';
import { E2E_TEST_ENV } from './env.mjs';
import { jpegWithMetadata, pngWithMetadata, VIDEOS, has } from '../test/media-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
process.env.WRANGLER_SEND_METRICS = 'false';
const persist = mkdtempSync(path.join(tmpdir(), 'b4u-media-e2e-'));
execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CHAT_DB', '--local', '--persist-to', persist], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, CI: '1' } });

// Moderation mock: OpenAI answers "clean" unless the image is a PNG ("flagged"); Grok answers per mode.
const seen = { openai: [], grok: [] };
let grokVerdict = 'ok';
const modMock = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b || '{}');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/moderations') {
      const url = j.input?.[0]?.image_url?.url || '';
      seen.openai.push({ auth: req.headers.authorization, model: j.model, url });
      const png = url.startsWith('data:image/png');
      res.end(JSON.stringify({ results: [{ flagged: png, categories: { violence: png }, category_scores: { violence: png ? 0.7 : 0.01, sexual: 0.01 } }] }));
    } else if (req.url === '/v1/chat/completions') {
      seen.grok.push({ auth: req.headers.authorization, model: j.model });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdict: grokVerdict, categories: grokVerdict === 'violation' ? ['gore'] : [] }) } }] }));
    } else { res.statusCode = 404; res.end('{}'); }
  });
});
await new Promise((r) => modMock.listen(0, '127.0.0.1', r));
const modUrl = `http://127.0.0.1:${modMock.address().port}`;

const mock = await startStripeMock({ priceId: E2E_TEST_ENV.STRIPE_PRICE_ID, webhookSecret: E2E_TEST_ENV.STRIPE_WEBHOOK_SECRET });
const ADMIN = 'e2e-local-admin-not-real-0123456789';
let dev, failed = 0, passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); ok ? passed++ : failed++; };
try {
  dev = await unstable_dev(path.join(ROOT, 'src/index.js'), {
    config: path.join(ROOT, 'wrangler.toml'), local: true, persistTo: persist, ip: '127.0.0.1',
    vars: { ...E2E_TEST_ENV, RESEND_API_BASE: mock.url, TURNSTILE_API_BASE: mock.url, STRIPE_API_BASE: mock.url,
      SOCIAL_MEDIA: 'on', SOCIAL_MEDIA_TRIAL: 'true', MEDIA_SECOND_PASS_SAMPLE: '0',
      OPENAI_API_KEY: 'sk-e2e-local-mock-not-real', XAI_API_KEY: 'xai-e2e-local-mock-not-real',
      OPENAI_API_BASE: modUrl, XAI_API_BASE: modUrl,
      HMAC_SECRET: 'e2e-local-hmac-not-real-0123456789', CHAT_ADMIN_TOKEN: ADMIN },
    logLevel: 'warn', experimental: { disableExperimentalWarning: true, testMode: true },
  });
  const base = `http://${dev.address}:${dev.port}`;
  const W = makeClient(base);
  console.log(`wrangler dev (local) on ${base}`);

  async function member(email, name, devId) {
    await W('POST', '/auth/start', { body: { email, turnstile: 'ok', intent: 'trial' } });
    const mails = (await (await fetch(mock.url + '/__mock/emails')).json()).filter((m) => m.to[0] === email);
    const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(mails.at(-1).text)[1];
    const headers = { 'X-B4U-Device': devId };
    const token = (await W('POST', '/auth/confirm', { body: { nonce }, headers })).json.token;
    const m = { token, headers, call: (meth, p, body) => W(meth, p, { body, token, headers }), raw: (p, raw) => W('POST', p, { raw, token, headers }) };
    await m.call('POST', '/account/profile', { screen_name: name });
    m.handle = (await m.call('POST', '/media/setup', { age_confirmed: true })).json.handle;
    return m;
  }
  const tim = await member('tim.media@example.com', 'Tim', 'devE2EMEDIATIMxxxxxxxxxx');
  const ann = await member('ann.media@example.com', 'Ann', 'devE2EMEDIAANNxxxxxxxxxx');
  check(/^Tim#\d{4}$/.test(tim.handle || ''), `setup claims the shared handle in real D1 (${tim.handle})`);

  // JPEG with Exif/GPS/XMP: stored stripped in local R2, approved by the clean first pass, shared.
  const c = (await tim.call('POST', '/media/photos', { lake: 'saguaro', species: 'Largemouth bass', length_in: 18.5, visibility: 'public' })).json;
  check(c.photo && c.photo.state === 'awaiting_upload' && c.upload.method === 'POST', 'create returns the upload URL');
  const src = jpegWithMetadata();
  const u = await tim.raw(c.upload.url, src);
  check(u.status === 200 && u.json.photo.state === 'approved', `upload -> approved (${u.status} ${u.json?.photo?.state})`);
  check(seen.openai.length === 1 && seen.openai[0].auth === 'Bearer sk-e2e-local-mock-not-real' && seen.openai[0].model === 'omni-moderation-latest'
    && seen.openai[0].url.startsWith('data:image/jpeg;base64,') && seen.grok.length === 0, 'first pass: OpenAI image moderation wire format; no second pass on clean');
  const sent = Buffer.from(seen.openai[0].url.split(',')[1], 'base64');
  check(!has(sent, 'GPS') && !has(sent, 'http://ns.adobe.com/xap'), 'moderation got the stripped bytes');
  const img = await fetch(`${base}/media/photos/${c.photo.id}/image`);
  const stored = new Uint8Array(await img.arrayBuffer());
  check(img.status === 200 && img.headers.get('content-type') === 'image/jpeg' && img.headers.get('x-content-type-options') === 'nosniff'
    && img.headers.get('cache-control') === 'public, max-age=300', 'public image served from local R2 with nosniff + public cache');
  check(stored.length < src.length && !has(stored, 'GPS') && stored[0] === 0xff && stored[1] === 0xd8, `stored file has no Exif GPS / XMP (${src.length} -> ${stored.length} bytes)`);
  const gal = (await W('GET', '/media/lakes/saguaro/photos')).json;
  check(gal.photos.length === 1 && gal.photos[0].by === tim.handle && !JSON.stringify(gal).includes('owner'), 'signed-out lake gallery shows it with the handle');

  // Private by default: Ann and signed-out get 404.
  const p = (await tim.call('POST', '/media/photos', { lake: 'saguaro' })).json;
  await tim.raw(p.upload.url, jpegWithMetadata());
  const [annSee, anonSee, ownSee] = await Promise.all([ann.call('GET', `/media/photos/${p.photo.id}`), W('GET', `/media/photos/${p.photo.id}/image`), tim.call('GET', `/media/photos/${p.photo.id}`)]);
  check(annSee.status === 404 && anonSee.status === 404 && ownSee.status === 200 && ownSee.json.photo.visibility === 'private', 'private by default: others 404, owner sees it');

  // Flagged (PNG) -> Grok second pass. violation -> rejected, gone from R2; unsure -> held, never public.
  grokVerdict = 'violation';
  const r = (await tim.call('POST', '/media/photos', { lake: 'saguaro', visibility: 'public' })).json;
  const ru = (await tim.raw(r.upload.url, pngWithMetadata())).json;
  check(ru.photo.state === 'rejected' && seen.grok.length === 1 && seen.grok[0].auth === 'Bearer xai-e2e-local-mock-not-real' && /doesn't meet the community rules/.test(ru.photo.status_text),
    'flagged + Grok violation -> rejected with the generic reason');
  check((await tim.call('GET', `/media/photos/${r.photo.id}/image`)).status === 404, 'rejected file removed from R2 (owner gets 404 too)');
  grokVerdict = 'unsure';
  const h = (await tim.call('POST', '/media/photos', { lake: 'saguaro', visibility: 'public' })).json;
  const hu = (await tim.raw(h.upload.url, pngWithMetadata())).json;
  check(hu.photo.state === 'held' && (await W('GET', `/media/photos/${h.photo.id}`)).status === 404, 'unclear -> held, not public');
  const q = (await W('GET', '/media/admin/queue', { token: ADMIN })).json;
  check(q.photos.some((x) => x.id === h.photo.id), 'held photo in the admin queue');
  await W('POST', '/media/admin/decide', { token: ADMIN, body: { photo_id: h.photo.id, action: 'approve' } });
  check((await W('GET', `/media/photos/${h.photo.id}`)).status === 200, 'admin approve -> public');

  // Video refused at both steps; size cap.
  const v1 = await tim.call('POST', '/media/photos', { lake: 'saguaro', content_type: 'video/mp4' });
  const v = (await tim.call('POST', '/media/photos', { lake: 'saguaro' })).json;
  const v2 = await tim.raw(v.upload.url, VIDEOS.mov());
  check(v1.status === 415 && v1.json.error === 'video_not_supported' && v2.status === 415 && v2.json.error === 'video_not_supported', 'video refused by declared type and by magic bytes');
  const big = (await tim.call('POST', '/media/photos', { lake: 'saguaro' })).json;
  const b2 = await tim.raw(big.upload.url, new Uint8Array(10 * 1024 * 1024 + 1));
  check(b2.status === 413, `over 10 MB refused (${b2.status})`);

  // Reports (shared chat report table): auto-hold at 3 distinct members.
  const cat = await member('cat.media@example.com', 'Cat', 'devE2EMEDIACATxxxxxxxxxx');
  const dan = await member('dan.media@example.com', 'Dan', 'devE2EMEDIADANxxxxxxxxxx');
  for (const m of [ann, cat, dan]) await m.call('POST', `/media/photos/${c.photo.id}/report`, { reason: 'spam' });
  check((await W('GET', `/media/photos/${c.photo.id}`)).status === 404 && (await tim.call('GET', `/media/photos/${c.photo.id}`)).json.photo.state === 'held', '3 reports auto-hold the photo');

  // Account deletion removes every row and R2 object.
  const del = await tim.call('POST', '/account/delete', {});
  check(del.status === 200, 'account deleted');
  const after = await Promise.all([c, p, h].map((x) => W('GET', `/media/photos/${x.photo.id}/image`, { token: ADMIN })));
  const adminImg = await Promise.all([c, p, h].map((x) => W('GET', `/media/admin/photos/${x.photo.id}/image`, { token: ADMIN })));
  check(after.every((x) => x.status === 404) && adminImg.every((x) => x.status === 404), 'every photo and R2 object gone after /account/delete');
} catch (e) {
  console.error(e);
  failed++;
} finally {
  if (dev) await dev.stop();
  await mock.close();
  modMock.close();
  rmSync(persist, { recursive: true, force: true });
}
console.log(`\nmedia e2e (local wrangler dev): ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
