// /derby/* HTTP routes (docs/SOCIAL-DERBY.md section 3). Called from src/index.js with its json/body helpers.
// Flag OFF (SOCIAL_DERBY != "on"): every /derby/* path answers 404 not_found before anything else runs
// (no auth, no D1). The account-deletion hook (onDerbyAccountDeleted) runs whenever CHAT_DB is bound.
import { safeEqual, randomId } from '../crypto.js';
import { entitlement } from '../store.js';
import { cleanText } from '../profile.js';
import { chatPrincipal } from '../chat/auth.js';
import { claimHandle, getHandle, formatHandle, findHandle, parseHandle } from '../chat/handles.js';
import { adminRoute } from '../chat/routes.js';
import { getSettings, saveSettings, isBanned } from '../chat/service.js';
import {
  derbyEnabled, cfg, BANDS, BAND_INFO, lakeView, cleanPicks, isMonday, prevWeekId, seasonOf, seasonRange, shareLine,
} from './rules.js';
import {
  openWeek, getWeek, derbyTick, boardPage, purgeDerby, spend, currentStreak,
} from './engine.js';

export { derbyEnabled };
const STATUS = {
  bad_request: 400, bad_pick: 400, bad_week: 400, bad_board: 400, bad_setting: 400,
  signin: 401, device_removed: 401, paid_only: 403, not_allowed: 403, banned: 403, age_required: 403,
  not_found: 404, no_such_member: 404, join_required: 409, screen_name_required: 409, handle_unavailable: 409,
  handle_required: 409, locked: 409, rate_limited: 429, derby_unavailable: 503,
};
const MESSAGES = {
  screen_name_required: 'Pick a screen name first (it shows on the board with a number, like Tim#4821).',
  locked: 'Picks for this week are locked.',
  age_required: 'Please confirm you are 13 or older.',
  join_required: 'Join the derby first.',
};
const fail = (error, extra = {}) => ({ error, status: STATUS[error] || 400, ...(MESSAGES[error] ? { message: MESSAGES[error] } : {}), ...extra });

/** null when `acct` may play, else an error code (docs 2.8). */
export async function playBlock(env, acct, now) {
  if (!acct || acct.revoked) return 'signin';
  if (acct.flagged) return 'not_allowed';
  if (cfg(env).who === 'paid' && !(entitlement(acct, now).state === 'paid' || Number(acct.app_paid_until) > now)) return 'paid_only';
  if (await isBanned(env, acct.id, now)) return 'banned';
  return null;
}

const bandList = () => BANDS.slice().reverse().map((b) => ({ key: b, label: BAND_INFO[b].label, min: BAND_INFO[b].min, max: BAND_INFO[b].max, verdict: BAND_INFO[b].verdict }));
const pubWeek = (wk, now) => ({
  week: wk.week, starts_at: wk.starts_at, lock_at: wk.lock_at, ends_at: wk.ends_at, locked: now >= wk.lock_at,
  week_status: wk.status, season: seasonOf(wk.week).id,
  lakes: wk.lakes.map(lakeView), tiebreak_lake: wk.lakes[0],
});
const intParam = (v, d, lo, hi) => {
  if (v === null || v === undefined || v === '') return d;
  if (!/^\d{1,6}$/.test(String(v))) return NaN;
  return Math.min(hi, Math.max(lo, Number(v)));
};

async function entryOf(env, week, id) {
  const r = await env.CHAT_DB.prepare('SELECT * FROM derby_entries WHERE week = ? AND account_id = ?').bind(week, id).first();
  if (!r) return null;
  let picks = {};
  try { picks = JSON.parse(r.picks); } catch (e) { /* keep {} */ }
  return { picks, tiebreak: r.tiebreak, updated_at: r.updated_at, scored: !!r.scored, points: r.points, exact: r.exact, near: r.near, bonus: r.bonus, tb_diff: r.tb_diff };
}

/** My result for a scored week, with per-lake detail, rank and share text. */
async function myResult(env, wk, id, now) {
  const e = await entryOf(env, wk.week, id);
  if (!e) return null;
  const out = { week: wk.week, status: wk.status, picks: e.picks, tiebreak: e.tiebreak };
  if (wk.status !== 'scored' || !e.scored) return out;
  const page = await boardPage(env, 'w:' + wk.week, id, 1, 0, now);
  out.lakes = wk.lakes.map((k) => {
    const r = wk.results && wk.results[k];
    return { ...lakeView(k), pick: e.picks[k] || null, result: r || null, forecast_at_lock: wk.baseline ? wk.baseline[k] : null };
  });
  Object.assign(out, { points: e.points, exact: e.exact, near: e.near, bonus: e.bonus, tb_diff: e.tb_diff === 101 ? null : e.tb_diff });
  if (page.me) { out.rank = page.me.rank; out.hidden = page.me.hidden; }
  // Hidden members aren't in the board's total: count them in their own "#12 of 12".
  out.players = page.me ? Math.max(page.total + (page.me.hidden ? 1 : 0), page.me.rank) : page.total;
  out.share = shareLine({ exact: e.exact, lakes: wk.lakes.filter((k) => wk.results && wk.results[k]).length, // void lakes nobody could call
    points: e.points, rank: page.me && !page.me.hidden ? page.me.rank : null, total: page.total });
  return out;
}

async function meBlock(env, acct, wk, now) {
  const id = acct.id;
  const [player, hrow, settings, blocked] = await Promise.all([
    env.CHAT_DB.prepare('SELECT hidden, streak, last_week FROM derby_players WHERE account_id = ?').bind(id).first(),
    getHandle(env.CHAT_DB, id), getSettings(env, id), playBlock(env, acct, now),
  ]);
  const entry = await entryOf(env, wk.week, id);
  return {
    joined: !!player, handle: formatHandle(hrow), screen_name: acct.screen_name || null, hidden: !!(player && player.hidden),
    age_confirmed: !!settings.age_confirmed_at, can_play: !blocked, blocked_reason: blocked,
    friendly: !acct.friendly_off, streak: await currentStreak(env, player),
    picks: entry ? entry.picks : {}, tiebreak: entry ? entry.tiebreak : null, saved_at: entry ? entry.updated_at : null,
  };
}

export async function derbyRoute(env, req, p, url, h) {
  const { json, body } = h;
  const now = h.now;
  const send = (r) => {
    const o = { ...r }; delete o.status;
    return json(env, req, r.status || 200, o, r.retry_after ? { 'Retry-After': String(r.retry_after) } : {});
  };
  const err = (code, extra) => send(fail(code, extra));
  if (!derbyEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (!env.CHAT_DB) return err('derby_unavailable');

  if (p === '/derby/admin/tick' && req.method === 'POST') {
    const tok = env.CHAT_ADMIN_TOKEN;
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '');
    if (!tok || String(tok).length < 24 || !m || !safeEqual(m[1], tok)) return json(env, req, 404, { error: 'not_found' });
    return json(env, req, 200, await derbyTick(env, now, h.provider));
  }
  // Reported names and bans. Same token, code and answers as /chat/admin/*, which is a 404 while chat is off;
  // without these nobody could review a reported derby name or ban its owner.
  const adm = /^\/derby\/admin\/(reports|close-report|ban|unban)$/.exec(p);
  if (adm) {
    return adminRoute(env, req, '/chat/admin/' + adm[1], url, h); // boards hide a ban at once; ranks close up at the next tick
  }

  const known = (req.method === 'GET' && ['/derby/week', '/derby/me', '/derby/leaderboard'].includes(p))
    || (req.method === 'POST' && ['/derby/join', '/derby/settings', '/derby/picks', '/derby/report'].includes(p));
  if (!known) return json(env, req, 404, { error: 'not_found' });

  // Signed-out visitors may read the current week (lakes + lock), nothing else.
  const signedIn = !!req.headers.get('Authorization');
  if (p === '/derby/week' && !signedIn) {
    const wk = await openWeek(env, now);
    return json(env, req, 200, { ...pubWeek(wk, now), bands: bandList() });
  }
  const who = await chatPrincipal(env, req, now);
  if (who.error) return err(who.error);
  const acct = who.acct;
  const me = acct.id;

  if (p === '/derby/week') {
    const wk = await openWeek(env, now);
    const out = { ...pubWeek(wk, now), bands: bandList(), me: await meBlock(env, acct, wk, now) };
    if (out.locked && wk.split) out.split = wk.split;
    if (out.locked && wk.baseline) out.forecast_at_lock = wk.baseline;
    const last = await getWeek(env, prevWeekId(wk.week));
    // 'open' here = the weekend is over but not scored yet (Monday early morning, or the bite data is late).
    if (last) out.last_week = { week: last.week, status: last.status, mine: await myResult(env, last, me, now) };
    return json(env, req, 200, out);
  }

  // Everything below needs a member who may play, except "Hide me": a member whose pass ended is still shown
  // on old boards, so they must still be able to leave them.
  const blocked = await playBlock(env, acct, now);
  if (blocked && p !== '/derby/settings') return err(blocked);

  if (p === '/derby/join') {
    const wait = await spend(env, 'join', me, now);
    if (wait) return err('rate_limited', { retry_after: wait });
    const b = await body(req);
    const s = await getSettings(env, me);
    if (!s.age_confirmed_at) {
      if (b.age_confirmed !== true) return err('age_required');
      await saveSettings(env, me, { age_confirmed: true }, now);
    }
    if (!acct.screen_name) return err('screen_name_required');
    const hc = await claimHandle(env.CHAT_DB, me, acct.screen_name, now);
    if (hc.error) return err(hc.error);
    const hidden = b.hidden === true ? 1 : 0;
    await env.CHAT_DB.prepare('INSERT INTO derby_players (account_id, hidden, joined_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO NOTHING')
      .bind(me, hidden, now, now).run();
    return json(env, req, 200, { ok: true, handle: formatHandle(hc.row) });
  }

  const player = await env.CHAT_DB.prepare('SELECT hidden FROM derby_players WHERE account_id = ?').bind(me).first();
  if (!player && p !== '/derby/leaderboard') return err('join_required');

  if (p === '/derby/settings') {
    const b = await body(req);
    if (typeof b.hidden !== 'boolean') return err('bad_setting');
    if (!!player.hidden === b.hidden) return json(env, req, 200, { ok: true, hidden: b.hidden });
    const wait = await spend(env, 'join', me, now);
    if (wait) return err('rate_limited', { retry_after: wait });
    // No re-rank: stored ranks ignore hiding and board pages leave hidden members out (engine.js HIDDEN_ABOVE).
    await env.CHAT_DB.prepare('UPDATE derby_players SET hidden = ?, updated_at = ? WHERE account_id = ?').bind(b.hidden ? 1 : 0, now, me).run();
    return json(env, req, 200, { ok: true, hidden: b.hidden });
  }

  if (p === '/derby/picks') {
    if (!(await getHandle(env.CHAT_DB, me))) return err('handle_required');
    const b = await body(req);
    const wk = await openWeek(env, now);
    if (b.week !== wk.week) return err('bad_week', { week: wk.week });
    if (now >= wk.lock_at || wk.status !== 'open') return err('locked');
    const c = cleanPicks(b, wk.lakes);
    if (c.error) return err(c.error);
    const wait = await spend(env, 'pick', me, now);
    if (wait) return err('rate_limited', { retry_after: wait });
    // Conditional on the stored lock: a save racing the lock can't land after it. Saving the same picks again
    // keeps the old updated_at (ties go to the entry that was settled first).
    const r = await env.CHAT_DB.prepare(`INSERT INTO derby_entries (week, account_id, picks, tiebreak, created_at, updated_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE EXISTS (SELECT 1 FROM derby_weeks WHERE week = ?1 AND status = 'open' AND lock_at > ?5)
      ON CONFLICT(week, account_id) DO UPDATE SET picks = excluded.picks, tiebreak = excluded.tiebreak,
        updated_at = CASE WHEN derby_entries.picks = excluded.picks AND derby_entries.tiebreak IS excluded.tiebreak
          THEN derby_entries.updated_at ELSE excluded.updated_at END
      WHERE derby_entries.scored = 0`).bind(wk.week, me, JSON.stringify(c.picks), c.tiebreak, now).run();
    if (!r.meta || r.meta.changes !== 1) return err('locked');
    return json(env, req, 200, { ok: true, week: wk.week, picks: c.picks, tiebreak: c.tiebreak, saved_at: now, lock_at: wk.lock_at });
  }

  if (p === '/derby/me') {
    const cur = await openWeek(env, now);
    const w = url.searchParams.get('week') || cur.week;
    if (!isMonday(w)) return err('bad_week');
    const wk = w === cur.week ? cur : await getWeek(env, w);
    if (!wk) return err('not_found');
    const mine = await myResult(env, wk, me, now);
    return json(env, req, 200, { ...pubWeek(wk, now), entry: mine });
  }

  if (p === '/derby/leaderboard') {
    const wait = await spend(env, 'read', me, now);
    if (wait) return err('rate_limited', { retry_after: wait });
    const kind = url.searchParams.get('board') || 'week';
    const limit = intParam(url.searchParams.get('limit'), 25, 1, 50);
    const offset = intParam(url.searchParams.get('offset'), 0, 0, 100000);
    if (Number.isNaN(limit) || Number.isNaN(offset)) return err('bad_request');
    let board, id;
    if (kind === 'week') {
      let w = url.searchParams.get('week');
      if (w && !isMonday(w)) return err('bad_week');
      if (!w) {
        const r = await env.CHAT_DB.prepare("SELECT week FROM derby_weeks WHERE status = 'scored' ORDER BY week DESC LIMIT 1").first();
        w = r ? r.week : null;
      }
      if (!w) return json(env, req, 200, { board: 'week', id: null, total: 0, rows: [], me: null });
      board = 'w:' + w; id = w;
    } else if (kind === 'season') {
      const s = url.searchParams.get('season') || seasonOf((await openWeek(env, now)).week).id;
      if (!seasonRange(s)) return err('bad_board');
      board = 's:' + s; id = s;
    } else if (kind === 'all') {
      board = 'all'; id = 'all';
    } else return err('bad_board');
    const page = await boardPage(env, board, me, limit, offset, now);
    return json(env, req, 200, { board: kind, id, limit, offset, ...page });
  }

  if (p === '/derby/report') {
    const wait = await spend(env, 'report', me, now); // before the lookup: no free handle probing
    if (wait) return err('rate_limited', { retry_after: wait });
    const b = await body(req);
    const target = await findHandle(env.CHAT_DB, parseHandle(b.handle));
    if (!target || target.account_id === me) return err('no_such_member');
    // Only names that are on a board can be reported from here (hidden members are never shown).
    const onBoard = await env.CHAT_DB.prepare(`SELECT 1 AS x FROM derby_board b JOIN derby_players p ON p.account_id = b.account_id
      WHERE b.account_id = ? AND p.hidden = 0 LIMIT 1`).bind(target.account_id).first();
    if (!onBoard) return err('no_such_member');
    let note = null;
    if (typeof b.note === 'string' && b.note.trim()) note = [...cleanText(b.note)].slice(0, 500).join('');
    // The existing chat report queue (GET /chat/admin/reports); thread_id 'derby' marks where it came from.
    const rid = 'rp_' + randomId(12);
    await env.CHAT_DB.prepare('INSERT INTO chat_reports (id, reporter_id, reported_id, thread_id, message_id, reason, note, snapshot, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)')
      .bind(rid, me, target.account_id, 'derby', 'name', note, JSON.stringify([{ from: 'reported', body: `${target.name}#${target.disc}`, state: 'derby_name', at: now }]), now).run();
    return json(env, req, 200, { ok: true, report_id: rid });
  }
  return json(env, req, 404, { error: 'not_found' });
}

// ---------- hooks used by src/index.js ----------
/** POST /account/delete: purge derby rows (whenever CHAT_DB is bound, even with the flag off). */
export async function onDerbyAccountDeleted(env, acct, now) {
  if (!env.CHAT_DB) return;
  await purgeDerby(env, acct.id, now);
}
/** Hourly cron while SOCIAL_DERBY = "on". */
export async function derbyCron(env, now) {
  if (!derbyEnabled(env) || !env.CHAT_DB) return;
  await derbyTick(env, now);
}
