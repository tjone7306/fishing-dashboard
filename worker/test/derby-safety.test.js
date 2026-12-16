// Weekly Conditions Derby: hiding, bans, reports and moderation while chat is off, deletion, what leaks.
import { describe, it, expect } from 'vitest';
import { getAccount, putAccount } from '../src/store.js';
import { derbyEnv, player, member, pick, get, post, admin, tick, weekend, names, count, D, H, WEEK } from './derby-helpers.js';

const board = (t, m, q = '') => get(t, m, '/derby/leaderboard' + q);
/** Ann 12, Bob 4, Cal 0 points, scored. */
async function scored(t) {
  const a = await player(t, 'Ann'), b = await player(t, 'Bob'), c = await player(t, 'Cal');
  await pick(t, a, 'fair'); await pick(t, b, 'hot'); await pick(t, c, 'slow');
  await weekend(t, 60);
  return [a, b, c];
}

describe('derby moderation with chat off', () => {
  it('Tim can list reports, ban, unban and close a report', async () => {
    const t = derbyEnv();
    const [a, b, c] = await scored(t);
    const rep = await post(t, b, '/derby/report', { handle: a.handle, note: 'rude' });
    const list = await admin(t, 'GET', '/derby/admin/reports');
    expect(list.status).toBe(200);
    expect(list.reports).toHaveLength(1);
    expect(list.reports[0]).toMatchObject({ id: rep.report_id, reason: 'name', note: 'rude', snapshot: [{ body: a.handle, from: 'reported' }] });
    expect(await admin(t, 'POST', '/derby/admin/ban', { handle: a.handle })).toMatchObject({ status: 200, ok: true });
    expect(names(await board(t, c))).toEqual(['Bob', 'Cal']);
    expect((await board(t, a)).error).toBe('banned');
    expect((await admin(t, 'POST', '/derby/admin/close-report', { report_id: rep.report_id })).ok).toBe(true);
    expect((await admin(t, 'GET', '/derby/admin/reports')).reports).toEqual([]);
    expect((await admin(t, 'POST', '/derby/admin/unban', { handle: a.handle })).ok).toBe(true);
    await tick(t);
    expect(names(await board(t, c))).toEqual(['Ann', 'Bob', 'Cal']);
  });
  it('needs the admin token, the derby flag, and offers nothing but those four actions', async () => {
    const t = derbyEnv();
    const [a] = await scored(t);
    for (const bad of ['wrong-token-wrong-token-wrong', '']) expect((await admin(t, 'GET', '/derby/admin/reports', null, bad)).status).toBe(404);
    expect((await post(t, a, '/derby/admin/ban', { handle: a.handle })).status).toBe(404); // a member's own token
    expect((await admin(t, 'GET', '/derby/admin/ban')).status).toBe(404);
    for (const p of ['release', 'remove', 'nope', 'reports/x']) expect((await admin(t, 'POST', '/derby/admin/' + p, { message_id: 1 })).status, p).toBe(404);
    t.env.CHAT_ADMIN_TOKEN = 'short';
    expect((await admin(t, 'GET', '/derby/admin/reports', null, 'short')).status).toBe(404);
    const off = derbyEnv({ SOCIAL_DERBY: 'off' });
    expect((await admin(off, 'GET', '/derby/admin/reports')).status).toBe(404);
    expect(count(t, 'SELECT COUNT(*) AS n FROM chat_bans')).toBe(0);
  });
  it('derby reports expire after 90 days even though chat housekeeping is not running', async () => {
    const t = derbyEnv();
    const [a, b] = await scored(t);
    await post(t, b, '/derby/report', { handle: a.handle });
    t.advance(89 * D); await tick(t);
    expect(count(t, 'SELECT COUNT(*) AS n FROM chat_reports')).toBe(1);
    t.advance(2 * D); await tick(t);
    expect(count(t, 'SELECT COUNT(*) AS n FROM chat_reports')).toBe(0);
  });
});

describe('derby bans and ranks', () => {
  it('a new ban hides at once and the next tick closes the gap in the ranks', async () => {
    const t = derbyEnv();
    const [a, , c] = await scored(t);
    await admin(t, 'POST', '/derby/admin/ban', { handle: a.handle, days: 3 });
    await tick(t);
    expect((await board(t, c)).rows.map((r) => r.rank)).toEqual([1, 2]);
    expect((await board(t, c, '?board=all')).rows.map((r) => r.rank)).toEqual([1, 2]);
  });
  it('a ban that was running when the week was scored does not erase the week once it ends', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob');
    await pick(t, a, 'fair'); await pick(t, b, 'hot');
    await admin(t, 'POST', '/derby/admin/ban', { handle: a.handle, days: 10 });
    await weekend(t, 60);
    expect(names(await board(t, b))).toEqual(['Bob']);
    t.advance(10 * D); await tick(t);
    expect((await board(t, b, '?board=week&week=' + WEEK)).rows.map((r) => [r.handle.split('#')[0], r.rank])).toEqual([['Ann', 1], ['Bob', 2]]);
  });
  it('hidden and banned: the end of the ban does not un-hide', async () => {
    const t = derbyEnv();
    const [a, b] = await scored(t);
    await post(t, a, '/derby/settings', { hidden: true });
    await admin(t, 'POST', '/derby/admin/ban', { handle: a.handle, days: 1 });
    t.advance(2 * D); await tick(t);
    expect(names(await board(t, b))).toEqual(['Bob', 'Cal']);
  });
});

describe('derby hide me', () => {
  it('a hidden member in last place is #3 of 3, never #3 of 2, and their share line has no rank', async () => {
    const t = derbyEnv();
    const [, , c] = await scored(t);
    await post(t, c, '/derby/settings', { hidden: true });
    const e = (await get(t, c, '/derby/me?week=' + WEEK)).entry;
    expect(e).toMatchObject({ rank: 3, players: 3, hidden: true });
    expect(e.share).not.toMatch(/#/);
  });
  it('a hidden member further up still counts themselves in the number of players', async () => {
    const t = derbyEnv();
    const [a] = await scored(t);
    await post(t, a, '/derby/settings', { hidden: true });
    expect((await get(t, a, '/derby/me?week=' + WEEK)).entry).toMatchObject({ rank: 1, players: 3 });
  });
  it('a member whose pass ended can still leave the boards (paid-only derby)', async () => {
    const t = derbyEnv({ SOCIAL_DERBY_WHO: 'paid' });
    const [a, b] = await scored(t);
    const acct = await getAccount(t.env, a.id);
    acct.paid_until = t.now - 1; acct.trial_end = t.now - 1;
    await putAccount(t.env, acct, t.now);
    expect((await pick(t, a, 'fair')).error).toBe('paid_only');
    expect(await post(t, a, '/derby/settings', { hidden: true })).toMatchObject({ status: 200, hidden: true });
    expect(names(await board(t, b))).toEqual(['Bob', 'Cal']);
    expect((await get(t, a, '/derby/week')).me).toMatchObject({ joined: true, hidden: true, can_play: false, blocked_reason: 'paid_only' });
  });
  it('hiding needs a sign-in and a join', async () => {
    const t = derbyEnv();
    const m = await member(t, 'Eve');
    expect((await post(t, m, '/derby/settings', { hidden: true })).error).toBe('join_required');
    expect((await post(t, { ...m, dev: 'devOTHER0000000000000001' }, '/derby/settings', { hidden: true })).status).toBe(401);
  });
});

describe('derby leaks nothing', () => {
  it('no answer carries an email, an account id or somebody else\'s picks', async () => {
    const t = derbyEnv();
    const [a, b] = await scored(t);
    await pick(t, b, 'slow');
    const out = [];
    for (const p of ['/derby/week', '/derby/me', '/derby/me?week=' + WEEK, '/derby/leaderboard', '/derby/leaderboard?board=season', '/derby/leaderboard?board=all']) out.push(await get(t, a, p));
    out.push(await get(t, null, '/derby/week'));
    const s = JSON.stringify(out);
    expect(s).not.toMatch(/@|example\.com/);
    for (const m of [a, b]) expect(s).not.toContain(m.id);
    expect(out[0].split).toBeUndefined(); // the new week is still open: nothing about what others picked
    expect(out[1].entry).toBe(null);
  });
  it('before the lock nobody can see the split or the forecast; /derby/me of a future or unknown week is not found', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair');
    const w = await get(t, a, '/derby/week');
    expect(w).not.toHaveProperty('split');
    expect(w).not.toHaveProperty('forecast_at_lock');
    expect((await get(t, a, '/derby/me?week=2026-12-21')).error).toBe('not_found');
    expect((await get(t, a, '/derby/me?week=1999-01-04')).error).toBe('not_found');
    expect((await get(t, a, '/derby/me?week=nonsense')).error).toBe('bad_week');
  });
  it('deleting an account between the lock and the scoring leaves no trace on the boards', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob');
    await pick(t, a, 'fair'); await pick(t, b, 'hot');
    t.advance(4 * D + 6 * H);
    expect((await post(t, a, '/account/delete')).status).toBe(200);
    await weekend(t, 60);
    expect((await board(t, b)).rows.map((r) => [r.handle.split('#')[0], r.rank])).toEqual([['Bob', 1]]);
    for (const tb of ['derby_entries', 'derby_players', 'derby_board', 'derby_rl']) expect(count(t, `SELECT COUNT(*) AS n FROM ${tb} WHERE account_id = ?`, a.id), tb).toBe(0);
  });
});
