// Gated core lake data (docs/GATED-DATA.md), behind the Worker var GATED_LAKE_DATA (default "0").
//
//   GET  /data/lakes         every lake (conditions, levels, flows, bite, air temperature) + today's page data
//   GET  /data/lake/<slug>   one lake, plus its hourly rows
//   POST /data/ingest        the refresh pipeline writes the private copy (X-B4U-Ingest-Secret)
//
// Flag off: the two GET routes answer the same 404 as an unknown path, before any token or storage read.
// Ingest has its own switch, the secret LAKE_DATA_INGEST_SECRET: unset = 404. It works while the flag is
// still off, so the private copy can be filled and checked before any reader is turned on.
//
// Who may read: a live trial, a paid web pass, or an App Store membership linked to the account, with the
// web pass token or the app session token, and the X-B4U-Device two-device check both already use.
// Everyone else gets 401 (who are you?) or 402 (trial or pass needed) with a reason and the small free
// preview: lake names, slugs and the one-word bite headline. Never a number.
//
// Storage: private R2. The existing TOPO bucket under "lakedata/", or a separate bucket when a LAKE_DATA
// binding exists. /topo/* can't reach these keys (TOPO_FILE in index.js only matches topo file names).
//   lakedata/lakes.json         body of GET /data/lakes
//   lakedata/lake/<slug>.json   body of GET /data/lake/<slug>
//   lakedata/preview.json       free preview; written last, so its generated_at marks a finished write
import CONFIG from '../../premium.config.json';
import { safeEqual } from './crypto.js';
import { verifyToken, tokenSecrets, bearer } from './token.js';
import { getAccount, entitlement } from './store.js';
import { deviceIdFrom, deviceAllowed } from './devices.js';
import { appSession } from './app/session.js';

export const INGEST_HEADER = 'X-B4U-Ingest-Secret';
export const MIN_INGEST_SECRET = 32;
export const MAX_INGEST_BYTES = 3 * 1024 * 1024;
const MAX_LAKES = 60;
const PREFIX = 'lakedata/';
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PRIVATE = { 'Cache-Control': 'private, no-store' };

export const lakeDataEnabled = (env) => !!env && env.GATED_LAKE_DATA === '1';
const ingestSecret = (env) => (String(env.LAKE_DATA_INGEST_SECRET || '').length >= MIN_INGEST_SECRET ? String(env.LAKE_DATA_INGEST_SECRET) : null);
const bucket = (env) => env.LAKE_DATA || env.TOPO;

async function readJson(env, key) {
  const o = await bucket(env).get(PREFIX + key);
  if (!o) return null;
  try { return await new Response(o.body).json(); } catch (e) { return null; }
}

/** Why a signed-in account can't read, or null when it can. */
export function accessBlock(acct, now) {
  if (entitlement(acct, now).state !== 'free') return null;
  if (Number(acct.app_paid_until) > now) return null; // App Store subscription linked to the account
  if (acct.paid_until || Number(acct.app_paid_until) > 0) return 'expired';
  return acct.trial_end ? 'trial_ended' : 'no_pass';
}

/** {ok: true} or {status, error, reason}. `error` keeps the codes the web and app clients already handle. */
export async function lakeDataAccess(env, req, now) {
  const tok = bearer(req);
  if (!tok) return { status: 401, error: 'signin', reason: 'no_token' };
  let acct, stale = false;
  if (tok.startsWith('as1.')) {
    const r = await appSession(env, req, tok, now); // checks its own device and the two-device list
    if (r.error) return { status: 401, error: r.error, reason: r.error === 'signin' ? 'bad_token' : r.error };
    acct = r.acct;
  } else {
    let p = await verifyToken(tokenSecrets(env), tok, Math.floor(now / 1000));
    // A trial token runs out in the same second as the trial. Read a well-signed but expired token only to
    // say which of the two happened; it never opens the data.
    if (!p) { p = await verifyToken(tokenSecrets(env), tok, 0); stale = !!p; }
    acct = p ? await getAccount(env, p.sub) : null;
    if (!acct) return { status: 401, error: 'signin', reason: 'bad_token' };
    if (!deviceAllowed(acct, deviceIdFrom(req))) return { status: 401, error: 'device_removed', reason: 'device_removed' };
  }
  const block = accessBlock(acct, now);
  if (block) return { status: 402, error: 'pass_required', reason: block };
  if (stale) return { status: 401, error: 'signin', reason: 'expired' }; // the pass is fine, the sign-in is old
  return { ok: true };
}

async function refuse(env, req, a, h) {
  const preview = (await readJson(env, 'preview.json').catch(() => null)) || { generated_at: null, lakes: [] };
  return h.json(env, req, a.status, {
    error: a.error, reason: a.reason, preview,
    trial_days: CONFIG.trial_days, price_text: CONFIG.price_text,
  }, PRIVATE);
}

/** The free preview, built here from an allow list so the sender can't widen it by accident. */
export function previewOf(doc) {
  return {
    generated_at: doc.generated_at,
    lakes: doc.lakes.map((l) => ({
      slug: l.slug, name: l.name, bite: l.bite && typeof l.bite.verdict === 'string' ? l.bite.verdict.slice(0, 40) : null,
    })),
  };
}

/** null when the document is usable, else a short reason. */
export function ingestProblem(doc, now = Infinity) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'not_json';
  if (doc.schema_version !== 1) return 'schema_version';
  if (typeof doc.generated_at !== 'string' || !Number.isFinite(Date.parse(doc.generated_at))) return 'generated_at';
  // A copy dated in the future would make every later, correct one "older than stored".
  if (Date.parse(doc.generated_at) > now + 864e5) return 'generated_at';
  if (!Array.isArray(doc.lakes) || !doc.lakes.length || doc.lakes.length > MAX_LAKES) return 'lakes';
  const seen = new Set();
  for (const l of doc.lakes) {
    if (!l || typeof l.slug !== 'string' || l.slug.length > 40 || !SLUG_RE.test(l.slug) || seen.has(l.slug)) return 'slug';
    if (typeof l.name !== 'string' || !l.name.trim() || l.name.length > 60) return 'name';
    seen.add(l.slug);
  }
  return null;
}

async function ingest(env, req, h) {
  const secret = ingestSecret(env);
  if (!secret) return h.json(env, req, 404, { error: 'not_found' }); // not configured = the route doesn't exist
  if (!safeEqual(req.headers.get(INGEST_HEADER) || '', secret)) return h.json(env, req, 401, { error: 'bad_secret' });
  if (Number(req.headers.get('Content-Length')) > MAX_INGEST_BYTES) return h.json(env, req, 413, { error: 'too_large' });
  const raw = await req.text();
  if (raw.length > MAX_INGEST_BYTES) return h.json(env, req, 413, { error: 'too_large' });
  let doc = null;
  try { doc = JSON.parse(raw); } catch (e) { /* reported below */ }
  const bad = ingestProblem(doc, h.now);
  if (bad) return h.json(env, req, 400, { error: 'bad_document', reason: bad });
  const cur = await readJson(env, 'preview.json');
  if (cur && Date.parse(cur.generated_at) > Date.parse(doc.generated_at)) {
    return h.json(env, req, 409, { error: 'older_than_stored', stored: cur.generated_at });
  }
  const put = (key, v) => bucket(env).put(PREFIX + key, JSON.stringify(v), { httpMetadata: { contentType: 'application/json' } });
  const head = { schema_version: 1, generated_at: doc.generated_at };
  await Promise.all(doc.lakes.map((l) => put(`lake/${l.slug}.json`, { ...head, lake: l })));
  await put('lakes.json', { ...head, page: doc.page || null, lakes: doc.lakes.map(({ hourly, ...l }) => l) });
  await put('preview.json', previewOf(doc));
  return h.json(env, req, 200, { ok: true, lakes: doc.lakes.length, generated_at: doc.generated_at });
}

/** Every /data/* request. `h` = {json, now} from index.js. */
export async function lakeDataRoute(env, req, p, h) {
  if (p === '/data/ingest' && req.method === 'POST') return ingest(env, req, h);
  const one = /^\/data\/lake\/([^/]+)$/.exec(p);
  if (!lakeDataEnabled(env) || req.method !== 'GET' || !(p === '/data/lakes' || one)) {
    return h.json(env, req, 404, { error: 'not_found' });
  }
  if (one && !(one[1].length <= 40 && SLUG_RE.test(one[1]))) return h.json(env, req, 404, { error: 'not_found' });
  const a = await lakeDataAccess(env, req, h.now);
  if (!a.ok) return refuse(env, req, a, h);
  const doc = await readJson(env, one ? `lake/${one[1]}.json` : 'lakes.json');
  if (!doc) return h.json(env, req, one ? 404 : 503, { error: one ? 'not_found' : 'no_data' }, PRIVATE);
  return h.json(env, req, 200, doc, PRIVATE);
}
