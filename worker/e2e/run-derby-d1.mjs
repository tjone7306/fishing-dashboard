// The derby engine on the real D1 runtime (workerd through wrangler's local proxy, in memory, on this machine only: no
// Cloudflare account, no network). The unit tests use node:sqlite; this proves the same SQL (window functions,
// UPDATE ... FROM, the partial index, batches) is accepted by D1. Run: node worker/e2e/run-derby-d1.mjs
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { openWeek, derbyTick, getWeek, boardPage, rerankFor, purgeDerby, spend } from '../src/derby/engine.js';
import { weekFromMonday, cfg } from '../src/derby/rules.js';

const dir = mkdtempSync(path.join(tmpdir(), 'b4u-derby-d1-'));
writeFileSync(path.join(dir, 'wrangler.json'), JSON.stringify({ name: 'derby-d1-check', compatibility_date: '2025-01-01',
  d1_databases: [{ binding: 'CHAT_DB', database_name: 'local-only', database_id: '00000000-0000-0000-0000-000000000000' }] }));
const proxy = await getPlatformProxy({ configPath: path.join(dir, 'wrangler.json'), persist: false, remoteBindings: false });
try {
  const db = proxy.env.CHAT_DB;
  for (const f of ['0001_chat.sql', '0002_app.sql', '0003_chat_tickets.sql', '0200_derby.sql']) {
    const sql = readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8').replace(/--[^\n]*/g, '');
    for (const s of sql.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(s).run();
  }
  let doc = null;
  const env = { SOCIAL_DERBY: 'on', CHAT_DB: db, __derbyConditions: async () => doc };
  const start = Date.parse('2026-12-14T09:00:00-07:00'), DAY = 864e5;
  const wk = await openWeek(env, start);
  const N = 1200; // more than one SCORE_CHUNK
  for (let i = 0; i < N; i++) {
    const id = 'acct' + String(i).padStart(4, '0');
    await db.batch([
      db.prepare('INSERT INTO chat_handles (account_id, name, name_key, disc, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)').bind(id, 'P' + i, 'p' + i, '1000'),
      db.prepare('INSERT INTO derby_players (account_id, hidden, joined_at, updated_at) VALUES (?, ?, 0, 0)').bind(id, i === 1 ? 1 : 0),
      db.prepare('INSERT INTO derby_entries (week, account_id, picks, tiebreak, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(wk.week, id, JSON.stringify({ [wk.lakes[0]]: ['fair', 'hot', 'slow'][i % 3] }), i % 101, start + i, start + i),
    ]);
  }
  await db.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, ?, ?)').bind('acct0000', 'x', start + 10 * DAY, start).run();
  for (const [i, date] of weekFromMonday(wk.week, cfg(env)).weekend.entries()) {
    const now = start + (5 + i) * DAY;
    doc = { today: date, generated_at: new Date(now).toISOString(), lakes: wk.lakes.map((key) => ({ key, ok: true, days: [{ date, score: 60 }] })) };
    await derbyTick(env, now);
  }
  doc = null;
  const monday = wk.ends_at + 7 * 36e5;
  // What D1 would bill for the scoring run (free plan: 100,000 rows written a day; index rows count).
  const batch = db.batch.bind(db);
  let written = 0, queries = 0;
  env.CHAT_DB = { prepare: (q) => { queries++; return db.prepare(q); }, batch: async (st) => { const r = await batch(st); for (const x of r) written += x.meta.rows_written || 0; return r; } };
  assert.deepEqual((await derbyTick(env, monday)).scored, [wk.week]);
  env.CHAT_DB = db;
  assert.ok(queries < 45, `scoring made ${queries} queries: it must not grow with the number of players`);
  assert.equal((await getWeek(env, wk.week)).status, 'scored');
  const board = 'w:' + wk.week;
  const page = await boardPage(env, board, 'acct0001', 5, 0, monday);
  assert.equal(page.total, N - 2, 'the banned and the hidden member are not on the board');
  const all = (await db.prepare('SELECT b.rank, b.points, b.exact, b.tie FROM derby_board b WHERE b.board = ? AND b.rank IS NOT NULL').bind(board).all()).results;
  const better = (a, b) => a.points - b.points || a.exact - b.exact || b.tie - a.tie;
  for (const r of all) assert.equal(r.rank, 1 + all.filter((o) => better(o, r) > 0).length);
  assert.equal(all.filter((r) => r.points === 3).length, N / 3 - 1, 'every right pick was scored, in every chunk');
  assert.equal(page.me.hidden, true);
  await db.prepare('UPDATE derby_players SET hidden = 0').run();
  assert.equal((await rerankFor(env, 'acct0001', monday)).length, 3);
  await derbyTick(env, start + 11 * DAY); // the ban is over
  assert.equal((await boardPage(env, board, null, 5, 0, start + 11 * DAY)).total, N);
  const again = await db.prepare('SELECT COUNT(*) AS n FROM derby_board WHERE rank IS NULL').first();
  assert.equal(again.n, 0);
  await purgeDerby(env, 'acct0060', start + 11 * DAY);
  assert.equal((await boardPage(env, 'all', null, 5, 0, start + 11 * DAY)).total, N - 1);
  assert.equal(await spend(env, 'join', 'acct0002', monday), 0);
  // Ranks land with the INSERT; the re-rank safety net must find nothing to fix (it would hide a wrong rank).
  assert.ok(written / N < 16, `first scoring wrote ${(written / N).toFixed(1)} rows per entry`);
  const first = written / N;
  // A second week: the season and all-time boards now have rows to replace (the steady-state cost).
  const start2 = start + 7 * DAY;
  const wk2 = await openWeek(env, start2);
  for (let i = 0; i < N; i += 100) {
    await db.batch(Array.from({ length: Math.min(100, N - i) }, (_, j) => {
      const id = 'acct' + String(i + j).padStart(4, '0');
      return db.prepare('INSERT OR IGNORE INTO derby_entries (week, account_id, picks, tiebreak, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(wk2.week, id, JSON.stringify({ [wk2.lakes[1]]: ['tough', 'hot', 'slow'][(i + j) % 3] }), (i + j) % 101, start2 + i + j, start2 + i + j);
    }));
  }
  for (const [i, date] of weekFromMonday(wk2.week, cfg(env)).weekend.entries()) {
    const now = start2 + (5 + i) * DAY;
    doc = { today: date, generated_at: new Date(now).toISOString(), lakes: wk2.lakes.map((key) => ({ key, ok: true, days: [{ date, score: 40 }] })) };
    await derbyTick(env, now);
  }
  doc = null;
  written = 0; queries = 0;
  env.CHAT_DB = { prepare: (q) => { queries++; return db.prepare(q); }, batch: async (st) => { const r = await batch(st); for (const x of r) written += x.meta.rows_written || 0; return r; } };
  assert.deepEqual((await derbyTick(env, wk2.ends_at + 7 * 36e5)).scored, [wk2.week]);
  env.CHAT_DB = db;
  const n2 = (await db.prepare('SELECT COUNT(*) AS n FROM derby_entries WHERE week = ?').bind(wk2.week).first()).n;
  const second = written / n2;
  assert.ok(second < 24, `second scoring wrote ${second.toFixed(1)} rows per entry`);
  const top = (await db.prepare("SELECT points FROM derby_board WHERE board = 'all' AND rank = 1").first());
  assert.ok(top && top.points >= 3, 'all-time totals carry both weeks');
  console.log(`derby on the D1 runtime: OK (${N} entries; rows written per entry when scoring: ${first.toFixed(1)} in the first week, ${second.toFixed(1)} in a later one; ${queries} queries)`);
} finally { await proxy.dispose(); rmSync(dir, { recursive: true, force: true }); }
