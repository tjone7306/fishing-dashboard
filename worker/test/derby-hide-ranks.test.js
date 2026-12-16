// Weekly Conditions Derby: "Hide me" costs one row write. Stored ranks ignore hiding; board pages leave hidden
// members out and close the ranks up at read time. Before Dec 15 a hide re-ranked every row below the member
// on three boards (about 9 billed D1 rows per row), so a few taps by one member could use up a day's free writes.
import { describe, it, expect } from 'vitest';
import { compareRows, competitionRanks } from '../src/derby/rules.js';
import { rerank, boardPage } from '../src/derby/engine.js';
import { derbyEnv, player, pick, get, post, weekend, WEEK } from './derby-helpers.js';

const board = (t, m, q = '') => get(t, m, '/derby/leaderboard' + q);
const rows = (b) => b.rows.map((r) => [r.handle.split('#')[0], r.rank, r.tied]);
const snapshot = (t) => JSON.stringify(t.db.raw.prepare('SELECT * FROM derby_board ORDER BY board, account_id').all());

describe('derby hide me without re-ranking', () => {
  it('hiding and unhiding write no board rows, and the page closes the gap', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob'), c = await player(t, 'Cal');
    await pick(t, a, 'fair'); await pick(t, b, 'tough'); await pick(t, c, 'slow');
    await weekend(t, 60);
    expect(rows(await board(t, c))).toEqual([['Ann', 1, false], ['Bob', 2, false], ['Cal', 3, false]]);
    const before = snapshot(t);
    expect((await post(t, a, '/derby/settings', { hidden: true })).status).toBe(200);
    expect(snapshot(t)).toBe(before);
    for (const kind of ['', '?board=season', '?board=all']) {
      const p = await board(t, c, kind);
      expect(rows(p)).toEqual([['Bob', 1, false], ['Cal', 2, false]]);
      expect(p.total).toBe(2);
    }
    expect((await board(t, a)).me).toMatchObject({ rank: 1, hidden: true }); // where they would be
    expect((await board(t, c)).me).toMatchObject({ rank: 2 });
    expect((await get(t, c, '/derby/me?week=' + WEEK)).entry).toMatchObject({ rank: 2 });
    await post(t, a, '/derby/settings', { hidden: false });
    expect(snapshot(t)).toBe(before);
    expect(rows(await board(t, c))).toEqual([['Ann', 1, false], ['Bob', 2, false], ['Cal', 3, false]]);
  });

  it('a tie whose partner hides is no longer shown as a tie; it is again after unhiding', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob'), c = await player(t, 'Cal');
    await pick(t, a, 'fair', 50); t.advance(60e3); await pick(t, b, 'fair', 50); await pick(t, c, 'slow'); // Ann entered first
    await weekend(t, 50); // both guessed the tiebreak exactly
    expect(rows(await board(t, c))).toEqual([['Ann', 1, true], ['Bob', 1, true], ['Cal', 3, false]]);
    await post(t, a, '/derby/settings', { hidden: true });
    expect(rows(await board(t, c))).toEqual([['Bob', 1, false], ['Cal', 2, false]]);
    expect((await board(t, a)).me).toMatchObject({ rank: 1, hidden: true });
    await post(t, a, '/derby/settings', { hidden: false });
    expect(rows(await board(t, c))).toEqual([['Ann', 1, true], ['Bob', 1, true], ['Cal', 3, false]]);
  });

  it('a member who joined hidden is ranked in storage but never shown, and paging skips them', async () => {
    const t = derbyEnv();
    const ps = [];
    for (const [n, h] of [['Ann', false], ['Bob', true], ['Cal', false], ['Dee', true], ['Eve', false]]) ps.push(await player(t, n, { hidden: h }));
    for (const [i, m] of ps.entries()) await pick(t, m, i < 2 ? 'fair' : i < 4 ? 'tough' : 'slow');
    await weekend(t, 60);
    const paged = [];
    for (let off = 0; off < 3; off++) {
      const p = await board(t, ps[0], `?offset=${off}&limit=1`);
      expect(p.total).toBe(3);
      paged.push(...p.rows);
    }
    expect(paged.map((r) => [r.handle.split('#')[0], r.rank])).toEqual([['Ann', 1], ['Cal', 2], ['Eve', 3]]);
    expect((await board(t, ps[0], '?offset=3&limit=1')).rows).toEqual([]);
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM derby_board WHERE rank IS NULL").get().n).toBe(0);
  });
});

describe('derby page ranks match the rules with random hidden and banned members', () => {
  it('over 25 random boards of 40 rows', async () => {
    const t = derbyEnv();
    const board = 'w:' + WEEK;
    const ins = t.db.raw.prepare('INSERT INTO derby_board (board, account_id, points, exact, tie, at) VALUES (?, ?, ?, ?, ?, ?)');
    const hd = t.db.raw.prepare('INSERT INTO chat_handles (account_id, name, name_key, disc, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)');
    const pl = t.db.raw.prepare('INSERT INTO derby_players (account_id, hidden, joined_at, updated_at) VALUES (?, ?, 0, 0)');
    const ban = t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, ?, 0)');
    let seed = 11;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let round = 0; round < 25; round++) {
      t.db.raw.exec('DELETE FROM derby_board; DELETE FROM chat_handles; DELETE FROM derby_players; DELETE FROM chat_bans;');
      const all = [];
      for (let i = 0; i < 40; i++) {
        const r = { account_id: 'acct' + String(i).padStart(3, '0'), points: rnd(4), exact: rnd(2), tie: rnd(3), at: rnd(5),
          hidden: rnd(4) === 0, banned: rnd(8) === 0, handle: rnd(20) !== 0 };
        all.push(r);
        ins.run(board, r.account_id, r.points, r.exact, r.tie, r.at);
        if (r.handle) hd.run(r.account_id, 'N' + i, 'n' + i, String(1000 + i));
        pl.run(r.account_id, r.hidden ? 1 : 0);
        if (r.banned) ban.run(r.account_id, 'x', rnd(2) ? null : t.now + 1e6);
      }
      // Half the rounds: hiding changed after the last ranking (the normal case now), half: ranked after it.
      if (round % 2) await rerank(t.env, board, t.now);
      else {
        for (const r of all) if (r.hidden) t.db.raw.prepare('UPDATE derby_players SET hidden = 0 WHERE account_id = ?').run(r.account_id);
        await rerank(t.env, board, t.now);
        for (const r of all) if (r.hidden) t.db.raw.prepare('UPDATE derby_players SET hidden = 1 WHERE account_id = ?').run(r.account_id);
      }
      const shown = all.filter((r) => !r.hidden && !r.banned && r.handle).sort(compareRows);
      const want = competitionRanks(shown);
      const page = await boardPage(t.env, board, null, 100, 0, t.now);
      expect(page.total).toBe(shown.length);
      expect(page.rows.map((r) => [r.handle.split('#')[1], r.rank, r.tied]))
        .toEqual(shown.map((r, i) => [String(1000 + Number(r.account_id.slice(4))), want[i], want.filter((x) => x === want[i]).length > 1]));
      // A hidden member's own rank is where they would be among the shown rows.
      for (const h of all.filter((r) => r.hidden && !r.banned && r.handle)) {
        const me = (await boardPage(t.env, board, h.account_id, 1, 0, t.now)).me;
        expect(me.rank).toBe(1 + shown.filter((o) => compareRows(o, h) < 0 && (o.points !== h.points || o.exact !== h.exact || o.tie !== h.tie)).length);
        expect(me.hidden).toBe(true);
      }
    }
  });
});
