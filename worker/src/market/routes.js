// /market/* HTTP routes (docs/SOCIAL-MARKET.md). Called from src/index.js with its json/body helpers.
// Flag OFF (SOCIAL_MARKET != "on"): every /market/* path answers 404 not_found before anything else runs:
// no auth, no D1.
import { safeEqual } from '../crypto.js';
import { chatPrincipal } from '../chat/auth.js';
import { registerListingResolver, threadsBetween, renderThread, unblock, listBlocks } from '../chat/service.js';
import { chatEnabled } from '../chat/service.js';
import { notifyThread } from '../chat/thread-do.js';
import { getAccount } from '../store.js';
import { cleanScreenName } from '../profile.js';
import { getHandle, formatHandle } from '../chat/handles.js';
import * as R from './rules.js';
import * as S from './service.js';
import { photosEnabled } from './photos.js';

// "Message seller" = POST /chat/threads {handle, listing_id}: chat asks the marketplace whether the listing
// may start a thread (only while SOCIAL_MARKET is on and the database is bound).
registerListingResolver({ enabled: (env) => S.marketEnabled(env) && S.marketReady(env), check: S.checkListingThread });

const LISTING_PATH = /^\/market\/listings\/(ml_[A-Za-z0-9_-]{10,40})(?:\/(renew|sold|remove|delete|report))?$/;

function strip(r) {
  const o = { ...r };
  delete o.status; delete o.target;
  return o;
}

/** Chat sockets of the pair learn the new can_send after a block made here (best effort; chat re-checks on send). */
async function tellChat(env, x, y, now) {
  if (!chatEnabled(env) || !env.CHAT_THREAD) return;
  try {
    for (const t of (await threadsBetween(env, x, y)).slice(0, 10)) {
      const to = {};
      for (const id of [t.a_id, t.b_id]) {
        if (await getAccount(env, id).catch(() => null)) to[id] = [{ type: 'thread', thread: await renderThread(env, id, t, now) }];
      }
      await notifyThread(env, t.id, { to });
    }
  } catch (e) { /* the block itself is stored */ }
}

export function meta(env) {
  return {
    categories: R.CATEGORIES.map(([id, label]) => ({ id, label })),
    conditions: R.CONDITIONS.map(([id, label]) => ({ id, label })),
    regions: R.REGIONS.map(([id, label]) => ({ id, label })),
    lakes: R.LAKES.map((id) => ({ id, region: R.LAKE_REGION[id] })),
    report_reasons: R.REPORT_REASONS,
    limits: {
      title: [R.TITLE_MIN, R.TITLE_MAX], description: R.DESC_MAX, area: [R.AREA_MIN, R.AREA_MAX], price_max: R.PRICE_MAX,
      photos: photosEnabled(env) ? R.MAX_PHOTOS : 0, max_active: S.maxActive(env), listing_days: S.LISTING_DAYS,
      renewals: S.MAX_RENEWALS, renew_window_days: S.RENEW_WINDOW_DAYS,
    },
    messaging: S.messagingOn(env),
    paused: S.marketPaused(env),
  };
}

export async function marketRoute(env, req, p, url, h) {
  const { json, body } = h;
  const now = h.now;
  const send = (r) => json(env, req, r.status || 200, strip(r), r.retry_after ? { 'Retry-After': String(r.retry_after) } : {});
  const err = (code, extra) => send(S.fail(code, extra));
  if (!S.marketEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (!S.marketReady(env)) return err('market_unavailable');
  if (p.startsWith('/market/admin/')) return adminRoute(env, req, p, url, h);

  const who = await chatPrincipal(env, req, now);
  if (who.error) return err(who.error);
  const acct = who.acct;
  const me = acct.id;
  const m = LISTING_PATH.exec(p);

  // Taking your own listing down (sold, remove, delete) needs only a valid sign-in: a lapsed pass or a ban
  // never traps a listing on the site.
  if (m && req.method === 'POST' && (m[2] === 'sold' || m[2] === 'remove')) return send(await S.endListing(env, acct, m[1], m[2] === 'sold' ? 'sold' : 'removed', now));
  if (m && req.method === 'POST' && m[2] === 'delete') return send(await S.deleteListing(env, acct, m[1]));
  if (p === '/market/mine' && req.method === 'GET') return send(await S.myListings(env, me, now));

  const g = await S.gateCode(env, acct, now, 'browse');
  if (g) return err(g);

  if (p === '/market/meta' && req.method === 'GET') return json(env, req, 200, meta(env));
  if (p === '/market/me' && req.method === 'GET') {
    const [terms, hrow, sell, active] = await Promise.all([
      S.termsOf(env, me), getHandle(env.CHAT_DB, me), S.gateCode(env, acct, now, 'sell'),
      env.CHAT_DB.prepare(`SELECT COUNT(*) AS n FROM market_listings WHERE seller_id = ? AND status IN ('active', 'pending') AND expires_at > ?`).bind(me, now).first(),
    ]);
    const nameOk = !!acct.screen_name && cleanScreenName(acct.screen_name).name !== undefined;
    const sellBlock = sell || (nameOk ? null : 'screen_name_required');
    return json(env, req, 200, {
      handle: formatHandle(hrow), screen_name: acct.screen_name || null, terms_accepted: !!(terms && terms.adult),
      can_sell: !sellBlock, sell_block: sellBlock, active: (active && active.n) || 0, max_active: S.maxActive(env),
      messaging: S.messagingOn(env), paused: S.marketPaused(env),
    });
  }
  if (p === '/market/terms' && req.method === 'POST') {
    const mb = S.sellMemberBlock(env, acct, now);
    if (mb) return err(mb);
    return send(await S.acceptTerms(env, acct, await body(req), now));
  }
  if (p === '/market/listings' && req.method === 'GET') return send(await S.search(env, me, Object.fromEntries(url.searchParams), now));
  if (p === '/market/cards' && req.method === 'GET') return send(await S.cardsByIds(env, me, url.searchParams.get('ids'), now));
  if (p === '/market/listings' && req.method === 'POST') {
    const sg = await S.gateCode(env, acct, now, 'sell');
    if (sg) return err(sg);
    return send(await S.createListing(env, acct, await body(req), now, h.fx));
  }
  if (p === '/market/blocks' && req.method === 'GET') return json(env, req, 200, await listBlocks(env, me));
  if (p === '/market/blocks' && req.method === 'POST') {
    const r = await S.blockByListing(env, me, await body(req), now);
    if (!r.error) await tellChat(env, me, r.target, now);
    return send(r.error ? r : { ok: true });
  }
  if (p === '/market/blocks/remove' && req.method === 'POST') {
    const r = await unblock(env, me, await body(req), now); // the chat unblock: same list, same limits
    if (!r.error && r.target) await tellChat(env, me, r.target, now);
    return send(r.error ? r : { ok: true });
  }
  if (m) {
    const [, id, sub] = m;
    if (!sub && req.method === 'GET') return send(await S.getListing(env, me, id, now));
    if (sub === 'report' && req.method === 'POST') {
      const r = await S.reportListing(env, me, id, await body(req), now);
      if (!r.error && r.blocked) await tellChat(env, me, r.target, now);
      return send(r.error ? r : { ok: true, report_id: r.report_id });
    }
    if ((!sub || sub === 'renew') && req.method === 'POST') {
      const sg = await S.gateCode(env, acct, now, 'sell');
      if (sg) return err(sg);
      if (!sub) return send(await S.editListing(env, acct, id, await body(req), now, h.fx));
      return send(await S.renewListing(env, acct, id, now));
    }
  }
  return json(env, req, 404, { error: 'not_found' });
}

async function adminRoute(env, req, p, url, h) {
  const { json, body } = h;
  const tok = env.CHAT_ADMIN_TOKEN;
  if (!tok || String(tok).length < 24) return json(env, req, 404, { error: 'not_found' });
  const a = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '');
  if (!a || !safeEqual(a[1], tok)) return json(env, req, 404, { error: 'not_found' });
  const send = (r) => json(env, req, r.status || 200, strip(r));
  if (p === '/market/admin/reports' && req.method === 'GET') return json(env, req, 200, await S.adminReports(env, url.searchParams.get('status')));
  if (p === '/market/admin/pending' && req.method === 'GET') return json(env, req, 200, await S.adminPending(env));
  if (req.method !== 'POST') return json(env, req, 404, { error: 'not_found' });
  const b = await body(req);
  if (p === '/market/admin/takedown' || p === '/market/admin/restore') {
    const r = await S.adminSetStatus(env, b, p.endsWith('takedown') ? 'takedown' : 'restore', h.now);
    return r.error ? send(r) : json(env, req, 200, { ok: true, status: r.listing_status }); // body status = the listing's
  }
  if (p === '/market/admin/close-report' && typeof b.report_id === 'string') {
    await env.CHAT_DB.prepare("UPDATE market_reports SET status = 'closed' WHERE id = ?").bind(b.report_id).run();
    return json(env, req, 200, { ok: true });
  }
  return json(env, req, 404, { error: 'not_found' });
}

// ---------- hooks used by src/index.js ----------
export const marketEnabled = S.marketEnabled;
/**
 * POST /account/delete: remove the account's listings, terms, reports it filed. Runs whenever the database
 * is bound, even while SOCIAL_MARKET is off; a database without the market tables (migration not applied)
 * is skipped so it can never block a deletion; any other storage error fails the deletion (retry).
 */
export async function onMarketAccountDeleted(env, acct) {
  if (!env.CHAT_DB) return;
  try {
    await S.purgeMarket(env, acct.id);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return;
    throw e;
  }
}

/** Hourly cron (the existing trigger) while the marketplace is on: expiry + retention sweep. */
export async function marketCron(env, now) {
  if (!S.marketEnabled(env) || !S.marketReady(env)) return;
  await S.marketSweep(env, now);
}
