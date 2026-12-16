// Tests for tests/lib/headless-chrome.mjs with a fake Chrome (no real browser, no network).
//   node --test tests/headless_chrome.test.mjs
// The fake (tests/fixtures/headless-chrome/fake-chrome.mjs) makes a code_sign_clone.* folder in a
// scratch clone root like real Chrome does, so the cleanup rules are checked without 2.2 GB copies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, openSync, closeSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fixtures/headless-chrome/fake-chrome.mjs');
const HELPER = path.join(HERE, 'lib/headless-chrome.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 'b4u-hc-test-'));
const ROOT = path.join(scratch, 'X', 'com.google.Chrome.code_sign_clone');
mkdirSync(ROOT, { recursive: true });
process.env.B4U_CHROME_CLONE_ROOT = ROOT;
process.env.FAKE_CLONE_ROOT = ROOT;
delete process.env.B4U_CHROME_ALLOW_CLONE;
const H = await import(HELPER);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clones = () => readdirSync(ROOT).filter((n) => n.startsWith('code_sign_clone.')).sort();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const opts = (extra = {}) => ({ chrome: FAKE, cleanupWaitMs: 300, ...extra });
const pidFile = (n) => path.join(scratch, n + '-' + Math.random().toString(36).slice(2));
async function waitFile(f, ms = 5000) { const t = Date.now() + ms; while (!existsSync(f) && Date.now() < t) await sleep(20); return Number(readFileSync(f, 'utf8')); }

test.after(() => rmSync(scratch, { recursive: true, force: true }));

test('chromeArgs adds MacAppCodeSignClone once, merged into one --disable-features', () => {
  assert.deepEqual(H.chromeArgs(['--headless=new', 'about:blank']), ['--disable-features=MacAppCodeSignClone', '--headless=new', 'about:blank']);
  assert.deepEqual(H.chromeArgs(['--disable-features=A,B', '--x', '--disable-features=C', 'u']), ['--disable-features=A,B,MacAppCodeSignClone,C', '--x', 'u']);
  assert.deepEqual(H.chromeArgs(['--disable-features=MacAppCodeSignClone']), ['--disable-features=MacAppCodeSignClone']);
  assert.deepEqual(H.chromeArgs(['--headless=new'], { allowClone: true }), ['--headless=new']);
});

test('cloneRoots honours the override and the real one sits under the user X folder', () => {
  assert.deepEqual(H.cloneRoots(), [ROOT]);
  if (process.platform === 'darwin') {
    const save = process.env.B4U_CHROME_CLONE_ROOT; delete process.env.B4U_CHROME_CLONE_ROOT;
    try { for (const r of H.cloneRoots()) assert.match(r, /\/X\/[^/]+\.code_sign_clone$/); } finally { process.env.B4U_CHROME_CLONE_ROOT = save; }
  }
});

test('with the flag (default) Chrome makes no clone, and close ends the whole process group', async () => {
  const before = clones();
  const hp = pidFile('helper'); process.env.FAKE_HELPER_PIDFILE = hp;
  const h = H.launchChrome(['--headless=new', 'about:blank'], opts());
  const helperPid = await waitFile(hp); delete process.env.FAKE_HELPER_PIDFILE;
  assert.ok(alive(helperPid));
  assert.deepEqual(clones(), before, 'no clone made');
  await h.close();
  assert.ok(!groupAlive(h.pid), 'group gone');
  assert.ok(!alive(helperPid), 'helper that ignores SIGTERM was killed with the group');
  assert.deepEqual(clones(), before);
});

test('SIGTERM-style quit leaves a clone: the helper removes only that one', async () => {
  const keepOld = mkdtempSync(path.join(ROOT, 'code_sign_clone.'));          // another run's clone, older
  const odd = path.join(ROOT, 'not-a-clone'); mkdirSync(odd, { recursive: true });
  await sleep(1100);
  const before = clones();
  const h = H.launchChrome(['--headless=new', 'about:blank'], opts({ allowClone: true }));
  for (let i = 0; i < 100 && clones().length === before.length; i++) await sleep(20);
  const made = clones().filter((n) => !before.includes(n));
  assert.equal(made.length, 1, 'fake made one clone');
  await h.close();
  assert.deepEqual(clones(), before, 'only the new clone was removed');
  assert.ok(existsSync(keepOld) && existsSync(odd), 'older clone and unrelated entry untouched');
  assert.equal(h.sweep.removed.length, 1);
  rmSync(keepOld, { recursive: true, force: true }); rmSync(odd, { recursive: true, force: true });
});

test('a Chrome that ignores SIGTERM is SIGKILLed (its group only) and its clone removed', async () => {
  process.env.FAKE_MODE = 'ignore-term';
  try {
    const before = clones();
    const h = H.launchChrome(['--headless=new', '--remote-debugging-port=0', 'about:blank'], opts({ allowClone: true }));
    assert.equal(await h.devtools(3000), 'ws://127.0.0.1:1/devtools/browser/fake');
    const t0 = Date.now();
    await h.close({ graceMs: 300 });
    assert.ok(Date.now() - t0 < 15000, 'bounded');
    assert.equal(h.signal, 'SIGKILL');
    assert.ok(!groupAlive(h.pid));
    assert.deepEqual(clones(), before);
  } finally { delete process.env.FAKE_MODE; }
});

test('a clone with a file open in it is left alone', async () => {
  const before = clones();
  const h = H.launchChrome(['--headless=new', 'about:blank'], opts({ allowClone: true }));
  for (let i = 0; i < 100 && clones().length === before.length; i++) await sleep(20);
  // Something else (started after our launch) holds a file open in a new clone-looking folder.
  const busy = mkdtempSync(path.join(ROOT, 'code_sign_clone.'));
  writeFileSync(path.join(busy, 'f'), 'x');
  const fd = openSync(path.join(busy, 'f'), 'r');
  const holder = spawn('/bin/sleep', ['30'], { stdio: [fd, 'ignore', 'ignore'] });
  closeSync(fd);
  try {
    await h.close();
    const left = clones().filter((n) => !before.includes(n));
    assert.deepEqual(left, [path.basename(busy)], 'only the busy folder is left');
    assert.ok(h.sweep.kept.some((k) => k.path.endsWith(path.basename(busy)) && /open/.test(k.why)));
  } finally { holder.kill('SIGKILL'); await sleep(100); rmSync(busy, { recursive: true, force: true }); }
});

test('nothing is swept while another run of the helper is in flight', async () => {
  const reg = path.join(tmpdir(), 'b4u-headless-chrome-runs');
  mkdirSync(reg, { recursive: true });
  const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  const f = path.join(reg, `${other.pid}-1.json`);
  writeFileSync(f, JSON.stringify({ pid: other.pid, start: Date.now() }));
  const before = clones();
  try {
    const h = H.launchChrome(['--headless=new', 'about:blank'], opts({ allowClone: true }));
    for (let i = 0; i < 100 && clones().length === before.length; i++) await sleep(20);
    await h.close();
    const left = clones().filter((n) => !before.includes(n));
    assert.equal(left.length, 1);
    assert.match(h.sweep.kept[0].why, /another run/);
    for (const n of left) rmSync(path.join(ROOT, n), { recursive: true, force: true });
  } finally { other.kill('SIGKILL'); rmSync(f, { force: true }); }
});

test('runChrome: --dump-dom output, normal quit, no leftovers', async () => {
  const before = clones();
  const { stdout } = await H.runChrome(['--headless=new', '--dump-dom', 'http://x/'], opts({ allowClone: true }));
  assert.match(stdout, /<p>fake http:\/\/x\/<\/p>/);
  assert.deepEqual(clones(), before);
});

test('runChrome: crash rejects like execFile and the leaked clone is removed', async () => {
  process.env.FAKE_MODE = 'crash';
  try {
    const before = clones();
    await assert.rejects(H.runChrome(['--headless=new', '--dump-dom', 'http://x/'], opts({ allowClone: true })), (e) => e.code === 1 && /crashed/.test(e.stderr));
    assert.deepEqual(clones(), before);
  } finally { delete process.env.FAKE_MODE; }
});

test('runChrome: timeout stops the whole group and removes the clone', async () => {
  process.env.FAKE_MODE = 'hang';
  const hp = pidFile('helper'); process.env.FAKE_HELPER_PIDFILE = hp;
  try {
    const before = clones();
    await assert.rejects(H.runChrome(['--headless=new', '--dump-dom', 'http://x/'], opts({ allowClone: true, timeout: 500 })), (e) => e.killed === true);
    assert.ok(!alive(await waitFile(hp)));
    assert.deepEqual(clones(), before);
  } finally { delete process.env.FAKE_MODE; delete process.env.FAKE_HELPER_PIDFILE; }
});

// Aborted runs: a child node process launches the fake and is then stopped from outside.
async function abortedRun(how) {
  const pf = pidFile('chrome'), hp = pidFile('helper');
  const code = `
    const H = await import(${JSON.stringify(HELPER)});
    H.launchChrome(['--headless=new', 'about:blank'], { chrome: ${JSON.stringify(FAKE)}, allowClone: true, cleanupWaitMs: 300 });
    ${how === 'exit' ? 'setTimeout(() => process.exit(3), 800);' : how === 'throw' ? "setTimeout(() => { throw new Error('boom'); }, 800);" : 'setInterval(() => {}, 1000);'}`;
  const before = clones();
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, FAKE_MODE: 'hang', FAKE_PIDFILE: pf, FAKE_HELPER_PIDFILE: hp },
  });
  const done = new Promise((r) => child.once('exit', (c, s) => r({ c, s })));
  const chromePid = await waitFile(pf), helperPid = await waitFile(hp);
  for (let i = 0; i < 100 && clones().length === before.length; i++) await sleep(20);
  assert.equal(clones().length, before.length + 1, 'clone exists while running');
  if (how === 'SIGTERM' || how === 'SIGINT') { await sleep(200); child.kill(how); }
  const res = await done;
  assert.ok(!alive(chromePid) && !alive(helperPid), `${how}: Chrome and its helper are gone`);
  assert.deepEqual(clones(), before, `${how}: clone removed`);
  return res;
}
test('aborted run: SIGTERM to the test process', async () => { assert.equal((await abortedRun('SIGTERM')).s, 'SIGTERM'); });
test('aborted run: Ctrl-C (SIGINT) to the test process', async () => { assert.equal((await abortedRun('SIGINT')).s, 'SIGINT'); });
test('aborted run: process.exit() with Chrome still open', async () => { assert.equal((await abortedRun('exit')).c, 3); });
test('aborted run: uncaught exception', async () => { assert.equal((await abortedRun('throw')).c, 1); });
