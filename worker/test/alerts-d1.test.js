// The alert SQL on the real D1 engine (workerd through wrangler's getPlatformProxy, in memory, on this machine only:
// remote bindings off, no account). The other suites use node:sqlite, which accepts a little more than D1 does.
import { it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { runAlerts } from '../src/alerts/evaluate.js';
import * as St from '../src/alerts/store.js';
import { world, person, scores, outbox, noNetwork } from './alerts-helpers.js';

noNetwork();
let proxy, db, dir;
beforeAll(async () => {
  process.env.WRANGLER_SEND_METRICS = 'false';
  dir = mkdtempSync(path.join(tmpdir(), 'b4u-alerts-d1-'));
  const configPath = path.join(dir, 'wrangler.json'); // its own config: never the real database id
  writeFileSync(configPath, JSON.stringify({ name: 'alerts-d1-test', compatibility_date: '2026-01-01', d1_databases: [{ binding: 'DB', database_name: 'local', database_id: 'local-test-only' }] }));
  proxy = await getPlatformProxy({ configPath, persist: false, remoteBindings: false, envFiles: [] });
  db = proxy.env.DB;
  const sql = readFileSync(new URL('../migrations/0100_alerts.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '');
  for (const s of sql.split(';').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean)) await db.prepare(s).run();
}, 60000);
afterAll(async () => { if (proxy) await proxy.dispose(); rmSync(dir, { recursive: true, force: true }); });

it('create, fire, defer, drop, re-arm, test log, stop all and purge on real D1', async () => {
  const t = world({ CHAT_DB: db }), o = outbox();
  const run = (map) => runAlerts(t.env, t.now, { scores: scores(map), ...o });
  const a = await person(t), b = await person(t);
  for (const [m, lake, threshold] of [[a, 'saguaro', 70], [a, 'alamo', 60], [b, 'saguaro', 85]]) {
    expect((await St.createSub(t.env, m.id, { lake, threshold, channels: ['email'], quiet: null }, t.now)).row).toMatchObject({ lake, armed: 1 });
  }
  expect((await St.createSub(t.env, a.id, { lake: 'saguaro', threshold: 70, channels: ['email'] , quiet: null }, t.now)).error).toBe('exists');
  expect(await run({ saguaro: 80, alamo: 65 })).toMatchObject({ fired: 2, sent: 2, held: 0 });
  expect(o.subjects).toEqual(['Saguaro turned on: 80', 'Alamo turned on: 65']); // highest first
  t.advance(36e5);
  expect(await run({ saguaro: 60, alamo: 64 })).toMatchObject({ rearmed: 1, fired: 0 });
  expect((await St.listSubs(t.env, a.id)).map((s) => [s.lake, s.last_score, s.armed]).sort()).toEqual([['alamo', 64, 0], ['saguaro', 60, 1]]);
  // Quiet until 11 AM: queued, then the lake falls and the alert is dropped and re-armed.
  await St.savePrefs(t.env, b.id, { quiet: { start: 540, end: 660 } }, t.now);
  expect(await run({ saguaro: 88 })).toMatchObject({ fired: 1, sent: 0 });
  t.advance(2 * 36e5);
  expect(await run({ saguaro: 70 })).toMatchObject({ dropped: 1, sent: 0 });
  expect((await St.listSubs(t.env, b.id))[0].armed).toBe(1);
  await St.logTest(t.env, b.id, 'email', { lake: 'saguaro', day: '2026-12-14', fired_day: '2026-12-14', score: 72 }, t.now);
  expect(await St.deleteAllSubs(t.env, a.id)).toBe(2);
  await St.purgeAlerts(t.env, a.id); await St.purgeAlerts(t.env, b.id);
  for (const tb of ['alert_subs', 'alert_prefs', 'alert_deliveries']) expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).first('n')).toBe(0);
});
