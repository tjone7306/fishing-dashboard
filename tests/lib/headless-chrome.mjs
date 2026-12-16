// Shared launcher for every headless Chrome run in this repo (tests/*.mjs, paid/test/*chrome*,
// worker/e2e/*chrome*). Node built-ins only.
//
// Why it exists: on macOS, Chrome copies (clones) its whole 2.2 GB app bundle at every launch into
//   <DARWIN_USER_TEMP_DIR>/../X/com.google.Chrome.code_sign_clone/code_sign_clone.XXXXXX
// and only removes the copy when the browser quits normally (CDP Browser.close, or --dump-dom
// finishing): at shutdown it starts a "--type=code-sign-clone-cleanup" helper that deletes it.
// SIGTERM / child.kill() / SIGKILL / a crash skip that step, so every such run left 2.2 GB behind
// (25 copies, ~55 GB, on Dec 15 2026).
//
// What this helper does, in order of importance:
//  1. Adds --disable-features=MacAppCodeSignClone (merged into any --disable-features the caller
//     passes). With it Chrome makes no clone at all, even when it is killed. Rendering is not
//     affected (the clone is only a code-signing copy of the same binary).
//     Set B4U_CHROME_ALLOW_CLONE=1 to leave the feature on (used to test steps 2-4).
//  2. Starts Chrome in its own process group and shuts it down gracefully: CDP Browser.close when a
//     DevTools endpoint is known, then SIGTERM, then SIGKILL, always to that process group only,
//     each with a bounded wait, and waits until the whole group has exited.
//  3. Afterwards removes only clone folders THIS launch created: it snapshots the clone folder
//     before launch, waits for Chrome's own cleanup, and deletes a leftover entry only when all
//     of these hold: it is new since the snapshot, created after our launch, a plain directory
//     named code_sign_clone.* directly inside a *.code_sign_clone folder under the user's
//     X folder, no process has a file open in it (lsof), no other Chrome browser started since
//     our launch is still running, no Chrome cleanup helper is still working, and no other
//     process using this helper has a launch in flight. If any check fails it is left alone.
//     It never touches /Applications/Google Chrome.app, older clones, or the user's own Chrome.
//  4. Handles aborted runs: on process exit (including uncaught exceptions and process.exit()),
//     it SIGKILLs only the process groups it started and sweeps synchronously; on SIGINT, SIGTERM
//     and SIGHUP it closes gracefully (bounded) and then re-raises the signal.
//
// API
//   launchChrome(args, opts) -> handle { proc, pid, exited, devtools(), close() }
//   runChrome(args, opts)    -> Promise<{ stdout, stderr }>  (execFile replacement, e.g. --dump-dom)
//   closeAllChrome()         -> close every handle still open
//   CHROME_PATH, chromeArgs(args), cloneRoots(), snapshotClones(), sweepNewClones()  (for tests)
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const CHROME_PATH = process.env.CHROME_BIN || process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const CLONE_FEATURE = 'MacAppCodeSignClone';
const CLONE_NAME = /^code_sign_clone\.[A-Za-z0-9_-]+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };

// ---------------------------------------------------------------- arguments
/** Returns args with MacAppCodeSignClone added to --disable-features (merged, one flag). */
export function chromeArgs(args, { allowClone = process.env.B4U_CHROME_ALLOW_CLONE === '1' } = {}) {
  const out = [...args];
  if (allowClone) return out;
  const i = out.findIndex((a) => a.startsWith('--disable-features='));
  if (i < 0) {
    // Flags must come before the URL / positional args: put it first.
    out.unshift(`--disable-features=${CLONE_FEATURE}`);
  } else {
    const feats = out[i].slice('--disable-features='.length).split(',').filter(Boolean);
    if (!feats.includes(CLONE_FEATURE)) feats.push(CLONE_FEATURE);
    out[i] = '--disable-features=' + feats.join(',');
    // Chrome only honours the last --disable-features; drop any later duplicates into this one.
    for (let j = out.length - 1; j > i; j--) {
      if (out[j].startsWith('--disable-features=')) {
        for (const f of out[j].slice('--disable-features='.length).split(',').filter(Boolean)) if (!feats.includes(f)) feats.push(f);
        out.splice(j, 1);
      }
    }
    out[i] = '--disable-features=' + feats.join(',');
  }
  return out;
}

// ---------------------------------------------------------------- clone folders
let rootsCache = null;
/** The *.code_sign_clone folders Chrome uses on this Mac (empty elsewhere). */
export function cloneRoots() {
  if (process.env.B4U_CHROME_CLONE_ROOT) return process.env.B4U_CHROME_CLONE_ROOT.split(path.delimiter).filter(Boolean);
  if (rootsCache) return rootsCache;
  rootsCache = [];
  if (process.platform !== 'darwin') return rootsCache;
  let t;
  try { t = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim(); } catch { return rootsCache; }
  if (!t) return rootsCache;
  const x = path.join(path.dirname(t.replace(/\/+$/, '')), 'X');
  // Known bundle ids plus anything else Chrome-like already there (Canary, Chromium, Chrome for Testing).
  const names = new Set(['com.google.Chrome.code_sign_clone']);
  try { for (const n of readdirSync(x)) if (n.endsWith('.code_sign_clone')) names.add(n); } catch {}
  rootsCache = [...names].map((n) => path.join(x, n));
  return rootsCache;
}

/** Map of root -> Set(entry names) right now. */
export function snapshotClones(roots = cloneRoots()) {
  const snap = new Map();
  for (const r of roots) {
    let names = [];
    try { names = readdirSync(r); } catch {}
    snap.set(r, new Set(names));
  }
  return snap;
}

function newEntries(snap, roots = [...snap.keys()]) {
  const out = [];
  for (const r of roots) {
    let names = [];
    try { names = readdirSync(r); } catch { continue; }
    const before = snap.get(r) || new Set();
    for (const n of names) if (!before.has(n) && CLONE_NAME.test(n)) out.push(path.join(r, n));
  }
  return out;
}

// ---------------------------------------------------------------- process checks
function psList() {
  // pid, elapsed time, full command. Elapsed -> start time (1 s resolution).
  let txt;
  try { txt = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,etime=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }); } catch { return null; }
  const now = Date.now(), out = [];
  for (const line of txt.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const e = m[2].match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
    const secs = e ? ((+e[1] || 0) * 86400 + (+e[2] || 0) * 3600 + (+e[3]) * 60 + (+e[4])) : 0;
    out.push({ pid: +m[1], start: now - secs * 1000, command: m[3] });
  }
  return out;
}

const isBrowserCommand = (cmd, chrome) => !/\s--type=/.test(cmd) &&
  (cmd.startsWith(chrome) || /\/Contents\/MacOS\/[^/]*(Chrome|Chromium)[^/]*?(\s|$)/.test(cmd));

function openFilesIn(dir) {
  // true when any process has something open under dir (or when lsof cannot answer: be safe).
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-n', '-w', '+D', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
    return out.trim().split('\n').length > 1;
  } catch (e) {
    if (e.status === 1 && !(e.stdout || '').trim()) return false; // lsof: nothing open
    return true;
  }
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function groupAlive(pgid) { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// ---------------------------------------------------------------- cross-process registry
// Each launch in flight writes a small file so a concurrent run of this helper (another node
// process, e.g. node --test running files in parallel) never sweeps a clone that may be ours.
const REG = path.join(tmpdir(), 'b4u-headless-chrome-runs');
let regSeq = 0;
function regAdd(start) {
  try { mkdirSync(REG, { recursive: true }); } catch {}
  const f = path.join(REG, `${process.pid}-${++regSeq}.json`);
  try { writeFileSync(f, JSON.stringify({ pid: process.pid, start })); } catch { return null; }
  return f;
}
function regDel(f) { if (f) try { unlinkSync(f); } catch {} }
function otherRunsInFlight() {
  let names = [];
  try { names = readdirSync(REG); } catch { return false; }
  for (const n of names) {
    const pid = +n.split('-')[0];
    if (!pid || pid === process.pid) continue;
    if (pidAlive(pid)) return true;
    try { unlinkSync(path.join(REG, n)); } catch {} // stale (that process is gone)
  }
  return false;
}

// ---------------------------------------------------------------- sweep
/**
 * Remove clone entries created by one launch. Synchronous (also used from the exit handler).
 * Returns { removed: [...], kept: [{ path, why }] }.
 */
export function sweepNewClones(snap, { start, chrome = CHROME_PATH, self = null, log = () => {} } = {}) {
  const res = { removed: [], kept: [] };
  const cands = newEntries(snap);
  if (!cands.length) return res;
  const keep = (p, why) => { res.kept.push({ path: p, why }); log(`headless-chrome: left ${p} (${why})`); };
  const others = [...live].filter((h) => h !== self && !h.done);
  if (others.length) { for (const p of cands) keep(p, 'another Chrome from this process is running'); return res; }
  if (otherRunsInFlight()) { for (const p of cands) keep(p, 'another run of this helper is in flight'); return res; }
  const ps = psList();
  if (!ps) { for (const p of cands) keep(p, 'ps failed'); return res; }
  if (ps.some((p) => /\s--type=code-sign-clone-cleanup/.test(p.command))) { for (const p of cands) keep(p, "Chrome's own cleanup is still running"); return res; }
  const ownPgids = new Set([...live].map((h) => h.pid));
  const otherBrowser = ps.find((p) => p.pid !== process.pid && !ownPgids.has(p.pid) && p.start >= start - 2000 && isBrowserCommand(p.command, chrome));
  if (otherBrowser) { for (const p of cands) keep(p, `another Chrome (pid ${otherBrowser.pid}) started during this run`); return res; }
  for (const p of cands) {
    try {
      const root = path.dirname(p);
      if (!root.endsWith('.code_sign_clone') || !CLONE_NAME.test(path.basename(p))) { keep(p, 'unexpected name'); continue; }
      if (p.includes('/Applications/')) { keep(p, 'inside /Applications'); continue; }
      const st = lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink()) { keep(p, 'not a plain directory'); continue; }
      const real = realpathSync(p), realRoot = realpathSync(root);
      if (path.dirname(real) !== realRoot) { keep(p, 'resolves outside the clone folder'); continue; }
      if (st.birthtimeMs && st.birthtimeMs < start - 2000) { keep(p, 'older than this launch'); continue; }
      if (openFilesIn(real)) { keep(p, 'files open in it'); continue; }
      rmSync(real, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      res.removed.push(p);
      log(`headless-chrome: removed leftover ${p}`);
    } catch (e) { keep(p, 'error: ' + e.message); }
  }
  return res;
}

// ---------------------------------------------------------------- launch / close
const live = new Set();
let hooked = false;
function hookProcess() {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => {
    // Synchronous last resort: SIGKILL our own process groups, wait briefly, sweep.
    for (const h of [...live]) if (!h.done) h.killSync();
  });
  const sigs = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const onSig = (sig) => {
    for (const s of sigs) process.removeListener(s, handlers[s]);
    const hard = setTimeout(() => process.kill(process.pid, sig), 15000);
    closeAllChrome().catch(() => {}).finally(() => { clearTimeout(hard); process.kill(process.pid, sig); });
  };
  const handlers = Object.fromEntries(sigs.map((s) => [s, () => onSig(s)]));
  for (const s of sigs) process.on(s, handlers[s]);
}

function debugPortFromArgs(args) {
  const a = args.find((x) => x.startsWith('--remote-debugging-port='));
  const n = a ? Number(a.split('=')[1]) : NaN;
  return n > 0 ? n : null;
}

/**
 * Start Chrome. opts: { chrome, stdio, allowClone, log, cleanupWaitMs }.
 * stderr is always piped (to find the DevTools URL); it is kept in handle.stderr (last 64 KB)
 * and also forwarded to opts.onStderr if given.
 */
export function launchChrome(args, opts = {}) {
  const chrome = opts.chrome || CHROME_PATH;
  const log = opts.log || ((m) => { if (process.env.B4U_CHROME_DEBUG) console.error(m); });
  const finalArgs = chromeArgs(args, opts.allowClone === undefined ? {} : { allowClone: opts.allowClone });
  hookProcess();
  const roots = cloneRoots();
  const snap = snapshotClones(roots);
  const start = Date.now();
  const reg = regAdd(start);
  const stdio = opts.stdio ? [...opts.stdio] : ['ignore', 'ignore', 'pipe'];
  stdio[2] = 'pipe';
  const proc = spawn(chrome, finalArgs, { stdio, detached: true }); // detached: own process group (pgid = pid)
  let wsResolve; const wsP = new Promise((r) => { wsResolve = r; });
  const h = {
    proc, pid: proc.pid, chrome, args: finalArgs, start, done: false, stderr: '', sweep: null,
    exitCode: undefined, signal: undefined,
  };
  h.exited = new Promise((r) => proc.once('exit', (code, sig) => { h.exitCode = code; h.signal = sig; wsResolve(null); r({ code, signal: sig }); }));
  proc.once('error', (e) => { h.error = e; h.exitCode = h.exitCode ?? -1; wsResolve(null); });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (s) => {
    h.stderr = (h.stderr + s).slice(-65536);
    const m = h.stderr.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) wsResolve(m[1]);
    if (opts.onStderr) opts.onStderr(s);
  });
  const port = debugPortFromArgs(finalArgs);
  /** Browser-level DevTools websocket URL (null if Chrome has no debugging port or exited). */
  h.devtools = async (timeoutMs = 15000) => {
    if (port) {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until && h.exitCode === undefined) {
        try { const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); return v.webSocketDebuggerUrl; } catch { await sleep(150); }
      }
      return null;
    }
    if (!finalArgs.some((a) => a.startsWith('--remote-debugging-port='))) return null;
    return Promise.race([wsP, sleep(timeoutMs).then(() => null)]);
  };
  const waitExit = (ms) => h.exitCode !== undefined ? Promise.resolve(true) : Promise.race([h.exited.then(() => true), sleep(ms).then(() => false)]);
  const signalGroup = (sig) => { try { process.kill(-h.pid, sig); return true; } catch { return false; } };
  const waitGroup = async (ms) => { const until = Date.now() + ms; while (groupAlive(h.pid) && Date.now() < until) await sleep(100); return !groupAlive(h.pid); };
  const finish = () => {
    if (h.done) return h.sweep;
    h.done = true;
    live.delete(h);
    try { h.sweep = sweepNewClones(snap, { start, chrome, self: h, log }); } finally { regDel(reg); }
    return h.sweep;
  };
  // Give Chrome's own cleanup helper (started as the browser quits) time to remove its clone.
  const waitOwnCleanup = async () => {
    const t0 = Date.now(), until = t0 + (opts.cleanupWaitMs ?? 10000);
    while (Date.now() < until && newEntries(snap).length) {
      if (Date.now() - t0 > 1500) {
        const ps = psList();
        if (ps && !ps.some((p) => /\s--type=code-sign-clone-cleanup/.test(p.command))) break; // nobody is cleaning
      }
      await sleep(200);
    }
  };
  let closing = null;
  /** Graceful, bounded shutdown of this Chrome and its whole process group, then the clone sweep. */
  h.close = (o = {}) => closing || (closing = (async () => {
    if (!h.pid) { finish(); return h; }
    if (h.exitCode === undefined) {
      const ws = await (port || finalArgs.some((a) => a.startsWith('--remote-debugging-port=')) ? h.devtools(2000) : null);
      if (ws) {
        try {
          const sock = new WebSocket(ws);
          await Promise.race([new Promise((r, j) => { sock.onopen = r; sock.onerror = j; }), sleep(2000)]);
          sock.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
          await waitExit(o.graceMs ?? 5000);
          try { sock.close(); } catch {}
        } catch {}
      }
    }
    if (h.exitCode === undefined) { signalGroup('SIGTERM'); await waitExit(3000); }
    if (h.exitCode === undefined) { signalGroup('SIGKILL'); await waitExit(3000); }
    // The browser is gone; make sure its helpers (same process group) are too.
    if (!(await waitGroup(3000))) { signalGroup('SIGTERM'); if (!(await waitGroup(2000))) { signalGroup('SIGKILL'); await waitGroup(3000); } }
    await waitOwnCleanup();
    finish();
    return h;
  })());
  h.killSync = () => {
    if (h.done) return;
    if (h.pid && (h.exitCode === undefined || groupAlive(h.pid))) {
      try { process.kill(-h.pid, 'SIGKILL'); } catch {}
      const until = Date.now() + 3000;
      while (groupAlive(h.pid) && Date.now() < until) sleepSync(50);
    }
    finish();
  };
  live.add(h);
  return h;
}

/** Close every Chrome this process started that is still open. */
export async function closeAllChrome() {
  await Promise.all([...live].map((h) => h.close().catch(() => {})));
}

/**
 * execFile replacement for one-shot runs (--dump-dom, --screenshot). Resolves { stdout, stderr };
 * rejects like execFile on a non-zero exit, a signal or the timeout. Chrome is always fully
 * stopped and swept before it settles. opts: { chrome, timeout (ms, default 120000), maxBuffer }.
 */
export async function runChrome(args, opts = {}) {
  const maxBuffer = opts.maxBuffer ?? (1 << 26);
  const h = launchChrome(args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', over = false;
  h.proc.stdout.setEncoding('utf8');
  h.proc.stdout.on('data', (s) => { if (stdout.length + s.length > maxBuffer) { over = true; return; } stdout += s; });
  const outDone = new Promise((r) => { h.proc.stdout.once('close', r); h.proc.once('error', r); });
  const timeout = opts.timeout ?? 120000;
  let timer; const timedOut = await Promise.race([
    h.exited.then(() => false),
    new Promise((r) => { h.proc.once('error', () => r(false)); }),
    new Promise((r) => { timer = setTimeout(() => r(true), timeout); }),
  ]);
  clearTimeout(timer);
  await h.close();
  await Promise.race([outDone, sleep(1000)]);
  const fail = h.error || timedOut || over || h.exitCode !== 0;
  if (fail) {
    const err = h.error || new Error(timedOut ? `Chrome timed out after ${timeout} ms` : over ? 'Chrome stdout over maxBuffer'
      : `Chrome exited with ${h.signal || h.exitCode}: ${h.stderr.slice(-500)}`);
    err.code = h.exitCode; err.signal = h.signal; err.killed = timedOut; err.stdout = stdout; err.stderr = h.stderr;
    throw err;
  }
  return { stdout, stderr: h.stderr };
}
