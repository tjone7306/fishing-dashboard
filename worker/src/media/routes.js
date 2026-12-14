// /media/* routes: catch photos (docs/SOCIAL-MEDIA.md section 6). Called from src/index.js.
// Flag OFF (SOCIAL_MEDIA != "on"): every /media/* path answers 404 not_found before anything else runs:
// no auth, no D1, no R2.
import { safeEqual } from '../crypto.js';
import { findHandle, parseHandle, getHandle } from '../chat/handles.js';
import { chatPrincipal } from '../chat/auth.js';
import { bearer } from '../token.js';
import * as S from './service.js';
import { MAX_BYTES, UPLOAD_LIMITS } from './limits.js';

const PHOTO = /^\/media\/photos\/(ph_[A-Za-z0-9_-]{16,32})(?:\/(upload|image|delete|report|appeal))?$/;
const LAKE = /^\/media\/lakes\/([a-z]{3,12})\/photos$/;
const ADMIN_IMAGE = /^\/media\/admin\/photos\/(ph_[A-Za-z0-9_-]{16,32})\/image$/;

function strip(r) {
  const o = { ...r };
  delete o.status; delete o.row; delete o.as; delete o.obj;
  return o;
}

export async function mediaRoute(env, req, p, url, h) {
  const { json, body } = h;
  const now = h.now;
  const send = (r) => json(env, req, r.status || 200, strip(r), r.retry_after ? { 'Retry-After': String(r.retry_after) } : {});
  const err = (code, extra) => send(S.fail(code, extra));
  if (!S.mediaEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (!S.mediaReady(env)) return err('media_unavailable');

  if (p.startsWith('/media/admin/')) return adminRoute(env, req, p, h);

  // ---- public: lake gallery (no sign-in) ----
  const lm = LAKE.exec(p);
  if (lm && req.method === 'GET') return send(await S.gallery(env, lm[1], Object.fromEntries(url.searchParams), now));

  // ---- optional sign-in: one photo / its image ----
  const pm = PHOTO.exec(p);
  if (pm && req.method === 'GET' && (!pm[2] || pm[2] === 'image')) {
    let viewer = null;
    if (bearer(req)) {
      const who = await chatPrincipal(env, req, now);
      if (!who.error) viewer = who.acct.id; // a bad token is treated as signed out (public photos only)
    }
    if (!pm[2]) return send(await S.getOne(env, pm[1], viewer, now));
    const r = await S.imageOf(env, pm[1], viewer, now);
    if (r.error) return send(r);
    const pub = r.as === 'viewer' && r.row.visibility === 'public';
    return new Response(r.obj.body, {
      status: 200,
      headers: {
        'Content-Type': r.row.mime || 'application/octet-stream',
        'Cache-Control': pub ? 'public, max-age=60' : 'private, no-store', // short: a hidden photo leaves caches within a minute
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'cross-origin',
        ...(h.cors ? h.cors(env, req) : {}),
      },
    });
  }

  // ---- everything else: signed in ----
  const who = await chatPrincipal(env, req, now);
  if (who.error) return err(who.error);
  const acct = who.acct;
  const me = acct.id;

  if (p === '/media/me' && req.method === 'GET') {
    const [full, use, left, strikes, ban] = await Promise.all([
      S.gateCode(env, acct, now), S.usage(env, me), S.uploadsLeftToday(env, me, now), S.strikeCount(env, me, now), S.banOf(env, me, now),
    ]);
    const hrow = await getHandle(env.CHAT_DB, me);
    return json(env, req, 200, {
      can_post: !full && !S.mediaPaused(env), blocked_reason: full, paused: S.mediaPaused(env),
      handle: hrow ? `${hrow.name}#${hrow.disc}` : null, screen_name: acct.screen_name || null,
      usage: use, uploads_left_today: left, strikes, banned_until: ban ? ban.until : null,
      limits: { max_bytes: MAX_BYTES, per_day: UPLOAD_LIMITS[0].n, types: ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] },
    });
  }
  // Viewing your own photos, deleting them and appealing work for any signed-in owner (a lapsed pass or a
  // ban never traps photos). Posting, sharing and reporting need the gate.
  if (p === '/media/photos' && req.method === 'GET') return send(await S.listMine(env, me, Object.fromEntries(url.searchParams)));
  if (pm && pm[2] === 'delete' && req.method === 'POST') return send(await S.deletePhoto(env, me, pm[1]));
  if (pm && pm[2] === 'appeal' && req.method === 'POST') return send(await S.appeal(env, me, pm[1], await body(req), now));

  const basic = await S.gateCode(env, acct, now, 'basic');
  if (basic) return err(basic);
  if (p === '/media/setup' && req.method === 'POST') return send(await S.setup(env, acct, await body(req), now));
  if (pm && pm[2] === 'report' && req.method === 'POST') return send(await S.reportPhoto(env, me, pm[1], await body(req), now));

  const g = await S.gateCode(env, acct, now);
  if (g) return err(g);
  if (p === '/media/photos' && req.method === 'POST') return send(await S.createPhoto(env, acct, await body(req), now));
  if (pm && pm[2] === 'upload' && (req.method === 'POST' || req.method === 'PUT')) return send(await S.uploadPhoto(env, acct, pm[1], req, now));
  if (pm && !pm[2] && req.method === 'POST') return send(await S.updatePhoto(env, me, pm[1], await body(req), now));
  return json(env, req, 404, { error: 'not_found' });
}

async function adminRoute(env, req, p, h) {
  const { json, body } = h;
  const now = h.now;
  const tok = env.MEDIA_ADMIN_TOKEN || env.CHAT_ADMIN_TOKEN;
  if (!tok || String(tok).length < 24) return json(env, req, 404, { error: 'not_found' });
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '');
  if (!m || !safeEqual(m[1], tok)) return json(env, req, 404, { error: 'not_found' });
  const send = (r) => json(env, req, r.status || 200, strip(r));
  if (p === '/media/admin/queue' && req.method === 'GET') return json(env, req, 200, await S.adminQueue(env));
  const im = ADMIN_IMAGE.exec(p);
  if (im && req.method === 'GET') {
    const row = await S.loadPhoto(env, im[1]);
    const obj = row && row.r2_key ? await env.MEDIA.get(row.r2_key) : null;
    if (!obj) return json(env, req, 404, { error: 'not_found' });
    return new Response(obj.body, { status: 200, headers: { 'Content-Type': row.mime || 'application/octet-stream', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
  }
  if (req.method !== 'POST') return json(env, req, 404, { error: 'not_found' });
  const b = await body(req);
  if (p === '/media/admin/decide') return send(await S.adminDecide(env, b, now));
  if (p === '/media/admin/ban' || p === '/media/admin/unban') {
    let id = typeof b.account_id === 'string' && /^[0-9a-f]{32}$/.test(b.account_id) ? b.account_id : null;
    if (!id) { const row = await findHandle(env.CHAT_DB, parseHandle(b.handle)); id = row ? row.account_id : null; }
    if (!id) return send(S.fail('not_found'));
    return send(p.endsWith('/ban') ? await S.adminBan(env, id, b, now) : await S.adminUnban(env, id));
  }
  return json(env, req, 404, { error: 'not_found' });
}

// ---------- hooks used by src/index.js ----------
/**
 * POST /account/delete: every photo row + R2 object, strikes and counters. Runs whenever the bindings exist,
 * even while SOCIAL_MEDIA is off. Missing tables (migration not applied) are skipped so they never block a
 * deletion; any other storage error fails the deletion so it can be retried.
 */
export async function onMediaAccountDeleted(env, acct) {
  if (!env.CHAT_DB) return;
  try {
    await S.purgeMedia(env, acct.id);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return;
    throw e;
  }
}

/** Hourly cron while photos are on. */
export async function mediaCron(env, now) {
  if (!S.mediaEnabled(env) || !S.mediaReady(env)) return;
  await S.housekeeping(env, now);
}
