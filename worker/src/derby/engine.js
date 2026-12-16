// Weekly Conditions Derby: storage, conditions capture, scoring, weekly rollover, boards
// (docs/SOCIAL-DERBY.md sections 2-4). D1 = the social database (binding CHAT_DB, migration 0200_derby.sql).
//
// derbyTick(env, now, provider?) is the one entry point for time-driven work. It is idempotent: running it
// twice, or two runs racing, never double-scores a week (every write is either a conditional update or
// recomputed from the entries).
import {
  cfg, weekOf, weekFromMonday, featuredLakes, lakeResult, scoreEntry, streakBonus, seasonOf, seasonRange, BANDS,
} from './rules.js';
import { REPORT_KEEP_DAYS } from '../chat/limits.js';

const db = (env) => env.CHAT_DB;
const CHUNK = 200;                  // statements per D1 batch
const SCORE_CHUNK = 1000;           // entries scored per statement
const VOID_AFTER_MS = 48 * 3600e3;  // a week with no result data at all waits this long, then is void
const CAPTURE_AFTER_END_MS = 864e5; // keep capturing until a day after the week ends (late Sunday refresh)

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
async function batched(env, stmts) {
  for (let i = 0; i < stmts.length; i += CHUNK) await db(env).batch(stmts.slice(i, i + CHUNK));
}

// ---------- weeks ----------
export function weekRow(row) {
  if (!row) return null;
  return {
    week: row.week, lakes: parse(row.lakes, []), starts_at: row.starts_at, lock_at: row.lock_at, ends_at: row.ends_at,
    status: row.status, baseline: parse(row.baseline, null), split: parse(row.split, null), results: parse(row.results, null),
    entries: row.entries, scored_at: row.scored_at,
  };
}
export async function getWeek(env, week) {
  return weekRow(await db(env).prepare('SELECT * FROM derby_weeks WHERE week = ?').bind(week).first());
}
/** The player's streak as of now: 0 once they missed the latest scored week. */
export async function currentStreak(env, player) {
  if (!player || !player.last_week) return 0;
  const r = await db(env).prepare("SELECT 1 AS x FROM derby_weeks WHERE status = 'scored' AND week > ? LIMIT 1").bind(player.last_week).first();
  return r ? 0 : player.streak;
}
/** The week containing `now`, created (lakes drawn, lock frozen) on first use. */
export async function openWeek(env, now) {
  const c = cfg(env);
  const w = weekOf(now, c);
  const have = await getWeek(env, w.week);
  if (have) return have;
  const lakes = await featuredLakes(w.week, c.lakes);
  await db(env).prepare('INSERT OR IGNORE INTO derby_weeks (week, lakes, starts_at, lock_at, ends_at) VALUES (?, ?, ?, ?, ?)')
    .bind(w.week, JSON.stringify(lakes), w.startsAt, w.lockAt, w.endsAt).run();
  return getWeek(env, w.week);
}
const weekendOf = (wk) => weekFromMonday(wk.week, { tz: 0, lockHours: 1 }).weekend; // dates only: tz-free

// ---------- conditions ----------
/** Default provider: the public site file (static, free). Tests inject env.__derbyConditions. */
export async function defaultProvider(env) {
  if (typeof env.__derbyConditions === 'function') return env.__derbyConditions();
  const base = (env.SITE_ORIGIN || 'https://b4u.fish').replace(/\/$/, '');
  const url = env.DERBY_CONDITIONS_URL || `${base}/lake/az/bite-statewide.json`;
  const r = await (env.__fetch || fetch)(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) return null;
  return r.json();
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Rows {lake, date, score, same_day, gen_at} from a bite-statewide.json document (bad parts skipped). */
export function readConditions(doc, now) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lakes)) return [];
  const today = DATE.test(doc.today) ? doc.today : null;
  const gen = Date.parse(doc.generated_at);
  const genAt = Number.isFinite(gen) ? Math.min(gen, now) : now;
  const out = [];
  for (const l of doc.lakes) {
    if (!l || typeof l.key !== 'string' || l.ok === false || l.weather_stale === true || !Array.isArray(l.days)) continue;
    for (const d of l.days) {
      if (!d || !DATE.test(d.date) || !Number.isInteger(d.score) || d.score < 0 || d.score > 100) continue;
      if (today && d.date < today) continue;
      out.push({ lake: l.key, date: d.date, score: d.score, same_day: today && d.date === today ? 1 : 0, gen_at: genAt });
    }
  }
  return out;
}
/** Store the weekend scores of the open weeks' featured lakes. Same-day beats forecast; newer beats older. */
export async function capture(env, weeks, doc, now) {
  const rows = readConditions(doc, now);
  const stmts = [];
  for (const wk of weeks) {
    const dates = weekendOf(wk);
    for (const r of rows) {
      if (!wk.lakes.includes(r.lake) || !dates.includes(r.date)) continue;
      stmts.push(db(env).prepare(`INSERT INTO derby_obs (week, lake, date, score, same_day, gen_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(week, lake, date) DO UPDATE SET score = excluded.score, same_day = excluded.same_day, gen_at = excluded.gen_at
        WHERE excluded.same_day > derby_obs.same_day OR (excluded.same_day = derby_obs.same_day AND excluded.gen_at >= derby_obs.gen_at)`)
        .bind(wk.week, r.lake, r.date, r.score, r.same_day, r.gen_at));
    }
  }
  await batched(env, stmts);
  return stmts.length;
}
async function obsFor(env, week) {
  return (await db(env).prepare('SELECT lake, date, score, same_day, gen_at FROM derby_obs WHERE week = ?').bind(week).all()).results || [];
}
export async function resultsFor(env, wk) {
  const obs = await obsFor(env, wk.week);
  const dates = weekendOf(wk);
  const out = {};
  for (const k of wk.lakes) out[k] = lakeResult(obs.filter((o) => o.lake === k), dates);
  return out;
}

// ---------- after the lock: baseline (forecast at lock) + pick split ----------
/**
 * Freeze the forecast at lock and the pick split, once. Only numbers the site published BEFORE the lock
 * count as the forecast. The tick calls this before its capture (so newer numbers can't overwrite the ones
 * stored before the lock), and again after it with force = true, for a week that had nothing stored yet.
 */
async function freezeAtLock(env, wk, force) {
  const obs = (await obsFor(env, wk.week)).filter((o) => o.gen_at < wk.lock_at);
  if (!obs.length && !force) return false;
  const dates = weekendOf(wk);
  const res = Object.fromEntries(wk.lakes.map((k) => [k, lakeResult(obs.filter((o) => o.lake === k), dates)]));
  const baseline = Object.fromEntries(wk.lakes.map((k) => [k, res[k] ? res[k].score : null]));
  const split = Object.fromEntries(wk.lakes.map((k) => [k, Object.fromEntries(BANDS.map((b) => [b, 0]))]));
  const rows = (await db(env).prepare('SELECT picks FROM derby_entries WHERE week = ?').bind(wk.week).all()).results || [];
  for (const r of rows) {
    const p = parse(r.picks, {});
    for (const k of wk.lakes) if (split[k] && split[k][p[k]] !== undefined) split[k][p[k]]++;
  }
  await db(env).prepare('UPDATE derby_weeks SET baseline = ?, split = ? WHERE week = ? AND baseline IS NULL')
    .bind(JSON.stringify(baseline), JSON.stringify(split), wk.week).run();
  return true;
}

// ---------- scoring ----------
async function prevScoredWeek(env, week) {
  const r = await db(env).prepare("SELECT week FROM derby_weeks WHERE status = 'scored' AND week < ? ORDER BY week DESC LIMIT 1").bind(week).first();
  return r ? r.week : null;
}
/** Score one ended week. Returns 'scored' | 'void' | 'waiting'. */
export async function scoreWeek(env, wk, now) {
  let results = await resultsFor(env, wk);
  const any = wk.lakes.some((k) => results[k]);
  if (!any) {
    if (now < wk.ends_at + VOID_AFTER_MS) return 'waiting';
    await db(env).prepare("UPDATE derby_weeks SET status = 'void', results = ?, scored_at = ? WHERE week = ? AND status = 'open'")
      .bind(JSON.stringify(results), now, wk.week).run();
    return 'void';
  }
  // The first run to get here fixes the results; a racing run, or a retry after a crash, scores with the same ones.
  await db(env).prepare("UPDATE derby_weeks SET results = ? WHERE week = ? AND status = 'open' AND results IS NULL")
    .bind(JSON.stringify(results), wk.week).run();
  results = (await getWeek(env, wk.week)).results || results;
  const prev = await prevScoredWeek(env, wk.week);
  const entries = (await db(env).prepare(`SELECT e.account_id, e.picks, e.tiebreak, p.streak, p.last_week
    FROM derby_entries e LEFT JOIN derby_players p ON p.account_id = e.account_id WHERE e.week = ?`).bind(wk.week).all()).results || [];
  const rows = entries.map((e) => {
    // Streak including this week. A re-run after a partial write (last_week already = this week) keeps it.
    const streak = e.last_week === wk.week ? (e.streak || 1) : (prev && e.last_week === prev ? (e.streak || 0) + 1 : 1);
    const s = scoreEntry({ picks: parse(e.picks, {}), tiebreak: e.tiebreak }, results, wk.lakes, streak);
    return [e.account_id, s.points, s.exact, s.near, s.bonus, s.tb_diff, streak];
  });
  // Two statements per SCORE_CHUNK entries (the rows travel as one JSON value), not two per entry: D1 limits
  // the number of queries one Worker run may make.
  for (let i = 0; i < rows.length; i += SCORE_CHUNK) {
    const json = JSON.stringify(rows.slice(i, i + SCORE_CHUNK));
    const v = (n) => `json_extract(j.value, '$[${n}]')`;
    await db(env).batch([
      db(env).prepare(`UPDATE derby_entries SET scored = 1, points = ${v(1)}, exact = ${v(2)}, near = ${v(3)}, bonus = ${v(4)}, tb_diff = ${v(5)}
        FROM json_each(?) j WHERE derby_entries.week = ? AND derby_entries.account_id = ${v(0)}`).bind(json, wk.week),
      db(env).prepare(`UPDATE derby_players SET streak = ${v(6)}, last_week = ?, updated_at = ?
        FROM json_each(?) j WHERE derby_players.account_id = ${v(0)} AND (derby_players.last_week IS NULL OR derby_players.last_week < ?)`)
        .bind(wk.week, now, json, wk.week),
    ]);
  }
  // "Scored" and the boards land in ONE transaction: a week is never marked scored without its boards (a
  // failure leaves it open and the next hourly tick does it again), and readers never see half a board.
  await db(env).batch([
    db(env).prepare("UPDATE derby_weeks SET status = 'scored', entries = ?, scored_at = ? WHERE week = ? AND status = 'open'")
      .bind(entries.length, now, wk.week),
    ...boardStatements(env, wk.week, now),
  ]);
  return 'scored';
}

// ---------- boards ----------
const BAN_ACTIVE = '(SELECT 1 FROM chat_bans x WHERE x.account_id = b.account_id AND (x.until IS NULL OR x.until > ?))';
/**
 * One statement that recomputes rank/tied for a board over its rankable rows (not banned, has a handle); the
 * others get rank NULL. Hidden members keep a stored rank: hiding and unhiding write no ranks (a re-rank
 * rewrites every row below, about 9 billed rows per row over three boards), and board pages subtract the
 * hidden members ranked above (HIDDEN_ABOVE). It only writes rows that change (D1 bills per row written).
 */
function rerankStatement(env, board, now) {
  return db(env).prepare(`UPDATE derby_board SET rank = r.rk, tied = r.td FROM (
      SELECT a.account_id AS id, v.rk AS rk, COALESCE(v.td, 0) AS td FROM derby_board a LEFT JOIN (
        SELECT b.account_id AS id, RANK() OVER (ORDER BY b.points DESC, b.exact DESC, b.tie ASC) AS rk,
               COUNT(*) OVER (PARTITION BY b.points, b.exact, b.tie) > 1 AS td
        FROM derby_board b
        JOIN chat_handles h ON h.account_id = b.account_id
        WHERE b.board = ? AND NOT EXISTS ${BAN_ACTIVE}
      ) v ON v.id = a.account_id WHERE a.board = ?
    ) r WHERE derby_board.board = ? AND derby_board.account_id = r.id AND (rank IS NOT r.rk OR tied IS NOT r.td)`)
    .bind(board, now, board, board);
}
export async function rerank(env, board, now = Date.now()) {
  await rerankStatement(env, board, now).run();
}
/**
 * Bring ranks back in line after bans: a lifted or expired ban puts the member back on every board
 * (old weekly boards are never rebuilt), a new ban closes the gap it left. Runs in every tick.
 */
async function reconcileRanks(env, now) {
  const [back, gone] = await Promise.all([
    db(env).prepare(`SELECT DISTINCT b.board FROM derby_board b JOIN chat_handles h ON h.account_id = b.account_id
      WHERE b.rank IS NULL AND NOT EXISTS ${BAN_ACTIVE}`).bind(now).all(),
    db(env).prepare(`SELECT DISTINCT b.board FROM chat_bans x JOIN derby_board b ON b.account_id = x.account_id
      WHERE b.rank IS NOT NULL AND (x.until IS NULL OR x.until > ?)`).bind(now).all(),
  ]);
  const boards = [...new Set([...(back.results || []), ...(gone.results || [])].map((r) => r.board))];
  for (const b of boards) await rerank(env, b, now);
  return boards.length;
}
/** Statements (one batch) that rebuild the week's, season's and all-time boards from the scored entries. */
/**
 * INSERT for one board from `src` (a SELECT of account_id, points, exact, tie, at), ranked as it lands: the
 * same order and visibility as rerankStatement, so the re-rank after it normally writes nothing. Ranking in a
 * second pass rewrote every row and its index entries once more (D1 bills index rows as rows written).
 */
function rankedInsert(env, board, src, binds, now) {
  return db(env).prepare(`INSERT INTO derby_board (board, account_id, points, exact, tie, at, rank, tied)
    SELECT ?, v.account_id, v.points, v.exact, v.tie, v.at,
      CASE WHEN v.vis THEN RANK() OVER (PARTITION BY v.vis ORDER BY v.points DESC, v.exact DESC, v.tie ASC) END,
      CASE WHEN v.vis THEN COUNT(*) OVER (PARTITION BY v.vis, v.points, v.exact, v.tie) > 1 ELSE 0 END
    FROM (SELECT b.*, (h.account_id IS NOT NULL AND NOT EXISTS ${BAN_ACTIVE}) AS vis
      FROM (${src}) b
      LEFT JOIN chat_handles h ON h.account_id = b.account_id) v`).bind(board, now, ...binds); // `?` order is text order: the ban check's comes first
}
function boardStatements(env, week, now) {
  const d = db(env);
  const s = seasonOf(week);
  const SUM = `SELECT e.account_id AS account_id, SUM(e.points) AS points, SUM(e.exact) AS exact, COUNT(*) AS tie, MIN(e.created_at) AS at
    FROM derby_entries e JOIN derby_weeks w ON w.week = e.week AND w.status = 'scored' WHERE e.scored = 1`;
  return [
    d.prepare('DELETE FROM derby_board WHERE board = ?').bind('w:' + week),
    rankedInsert(env, 'w:' + week, `SELECT account_id, points, exact, tb_diff AS tie, updated_at AS at FROM derby_entries
      WHERE week = ? AND scored = 1`, [week], now),
    d.prepare('DELETE FROM derby_board WHERE board = ?').bind('s:' + s.id),
    rankedInsert(env, 's:' + s.id, `${SUM} AND e.week >= ? AND e.week < ? GROUP BY e.account_id`, [s.from, s.to], now),
    d.prepare("DELETE FROM derby_board WHERE board = 'all'"),
    rankedInsert(env, 'all', `${SUM} GROUP BY e.account_id`, [], now),
    // Safety net with the canonical ranking; writes only rows whose rank differs (normally none).
    ...['w:' + week, 's:' + s.id, 'all'].map((b) => rerankStatement(env, b, now)),
  ];
}
/** Re-rank every board `id` is on (after hide/unhide). */
export async function rerankFor(env, id, now) {
  const boards = ((await db(env).prepare('SELECT board FROM derby_board WHERE account_id = ?').bind(id).all()).results || []).map((r) => r.board);
  for (const b of boards) await rerank(env, b, now);
  return boards;
}

// Visibility at read time: hidden members keep their stored rank (see rerankStatement), so a page drops them and
// subtracts those ranked above each row. Few members hide, and derby_players_hidden makes these small reads.
const IS_HIDDEN = '(SELECT 1 FROM derby_players hp WHERE hp.account_id = b.account_id AND hp.hidden = 1)';
const HIDDEN_ABOVE = `(SELECT COUNT(*) FROM derby_players hp JOIN derby_board o ON o.board = b.board AND o.account_id = hp.account_id
  WHERE hp.hidden = 1 AND o.rank < b.rank)`;
// Still tied once hidden members are left out: shown rows sharing the stored rank (a tie group is a short index run).
const SHOWN_AT_RANK = `(SELECT COUNT(*) FROM derby_board t WHERE t.board = b.board AND t.rank = b.rank
  AND NOT EXISTS (SELECT 1 FROM derby_players tp WHERE tp.account_id = t.account_id AND tp.hidden = 1))`;
/**
 * A board page: {total, rows:[{rank, tied, handle, points, exact, tie}], me}. Hidden/banned members never
 * appear; `me` for a hidden member carries the rank they would have.
 */
export async function boardPage(env, board, me, limit, offset, now) {
  const d = db(env);
  const live = `b.board = ? AND b.rank IS NOT NULL AND NOT EXISTS ${BAN_ACTIVE} AND NOT EXISTS ${IS_HIDDEN}`;
  const [rows, tot, mine] = await Promise.all([
    d.prepare(`SELECT b.rank - ${HIDDEN_ABOVE} AS rank, b.tied AND ${SHOWN_AT_RANK} > 1 AS tied, b.points, b.exact, b.tie, h.name, h.disc FROM derby_board b
      JOIN chat_handles h ON h.account_id = b.account_id WHERE ${live}
      ORDER BY b.rank ASC, b.at ASC, b.account_id ASC LIMIT ? OFFSET ?`).bind(board, now, limit, offset).all(),
    d.prepare(`SELECT COUNT(*) AS n FROM derby_board b WHERE ${live}`).bind(board, now).first(),
    me ? d.prepare(`SELECT b.*, b.rank - ${HIDDEN_ABOVE} AS shown_rank, COALESCE(p.hidden, 0) AS hidden FROM derby_board b
      LEFT JOIN derby_players p ON p.account_id = b.account_id WHERE b.board = ? AND b.account_id = ?`).bind(board, me).first() : null,
  ]);
  let my = null;
  if (mine) {
    let rank = mine.shown_rank; // a hidden member: the rank they would have (themselves not counted above)
    if (!rank) {
      const better = await d.prepare(`SELECT COUNT(*) AS n FROM derby_board b WHERE ${live}
        AND (b.points > ? OR (b.points = ? AND (b.exact > ? OR (b.exact = ? AND b.tie < ?))))`)
        .bind(board, now, mine.points, mine.points, mine.exact, mine.exact, mine.tie).first();
      rank = (better ? better.n : 0) + 1;
    }
    my = { rank, points: mine.points, exact: mine.exact, hidden: !!mine.hidden };
  }
  return {
    total: tot ? tot.n : 0,
    rows: ((rows && rows.results) || []).map((r) => ({ rank: r.rank, tied: !!r.tied, handle: `${r.name}#${r.disc}`, points: r.points, exact: r.exact, tie: r.tie })),
    me: my,
  };
}
export { seasonRange };

// ---------- the tick (hourly cron while SOCIAL_DERBY = "on"; also POST /derby/admin/tick) ----------
export async function derbyTick(env, now, provider = defaultProvider) {
  const out = { opened: null, captured: 0, frozen: [], scored: [], void: [], waiting: [] };
  const cur = await openWeek(env, now);
  out.opened = cur.week;
  const open = ((await db(env).prepare("SELECT * FROM derby_weeks WHERE status = 'open' ORDER BY week ASC").all()).results || []).map(weekRow);
  const unfrozen = [];
  for (const w of open) {
    if (now < w.lock_at || w.baseline) continue;
    if (await freezeAtLock(env, w, false)) out.frozen.push(w.week); else unfrozen.push(w);
  }
  const capturing = open.filter((w) => now < w.ends_at + CAPTURE_AFTER_END_MS);
  if (capturing.length) {
    let doc = null;
    try { doc = await provider(env); } catch (e) { doc = null; }
    if (doc) out.captured = await capture(env, capturing, doc, now);
  }
  for (const w of unfrozen) { await freezeAtLock(env, w, true); out.frozen.push(w.week); }
  const delay = cfg(env).scoreDelayH * 3600e3;
  for (const w of open) { // oldest first, so streaks see the previous week scored
    if (now < w.ends_at + delay) continue;
    const r = await scoreWeek(env, w, now);
    out[r === 'scored' ? 'scored' : r === 'void' ? 'void' : 'waiting'].push(w.week);
  }
  await reconcileRanks(env, now);
  await db(env).batch([
    db(env).prepare('DELETE FROM derby_rl WHERE at < ?').bind(now - 864e5),
    // Chat housekeeping expires these too, but it only runs while chat is on.
    db(env).prepare("DELETE FROM chat_reports WHERE thread_id = 'derby' AND created_at < ?").bind(now - REPORT_KEEP_DAYS * 864e5),
  ]);
  return out;
}

// ---------- account deletion ----------
/** Remove every derby row of `id` and re-rank the boards it was on. Safe when the tables don't exist. */
export async function purgeDerby(env, id, now) {
  if (!env.CHAT_DB) return { purged: false };
  const d = db(env);
  let boards;
  try {
    boards = ((await d.prepare('SELECT board FROM derby_board WHERE account_id = ?').bind(id).all()).results || []).map((r) => r.board);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return { purged: false };
    throw e;
  }
  await d.batch([
    d.prepare('DELETE FROM derby_entries WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM derby_players WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM derby_board WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM derby_rl WHERE account_id = ?').bind(id),
  ]);
  // Totals of the remaining members don't include the deleted one; ranks close the gap.
  for (const b of boards) { try { await rerank(env, b, now); } catch (e) { /* rows are gone; ranks fix at the next rebuild */ } }
  return { purged: true, boards: boards.length };
}

// ---------- rate limits (D1, per account) ----------
export const LIMITS = Object.freeze({
  pick: [{ n: 30, win: 3600 }],
  join: [{ n: 10, win: 3600 }],
  report: [{ n: 10, win: 86400 }],
  read: [{ n: 120, win: 3600 }],
});
/** Seconds to wait (0 = allowed, and the event is recorded). Write-then-recheck, like chat. */
export async function spend(env, kind, id, now) {
  const d = db(env);
  const over = async (strict) => {
    for (const { n, win } of LIMITS[kind]) {
      const r = await d.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM derby_rl WHERE account_id = ? AND kind = ? AND at > ?').bind(id, kind, now - win * 1000).first();
      if (r && (strict ? r.n > n : r.n >= n)) return Math.max(1, Math.ceil(((r.first || now) + win * 1000 - now) / 1000));
    }
    return 0;
  };
  const pre = await over(false);
  if (pre) return pre;
  const ins = await d.prepare('INSERT INTO derby_rl (account_id, kind, at) VALUES (?, ?, ?)').bind(id, kind, now).run();
  const post = await over(true);
  if (post) { await d.prepare('DELETE FROM derby_rl WHERE rowid = ?').bind(ins.meta.last_row_id).run(); return post; }
  return 0;
}
export { streakBonus };
