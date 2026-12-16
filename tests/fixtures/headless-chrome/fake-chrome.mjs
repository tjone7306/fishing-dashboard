#!/usr/bin/env node
// Stand-in for Google Chrome in tests/test_headless_chrome.test.mjs. Behaves like real Chrome where
// it matters for clone cleanup: makes a code_sign_clone.XXXXXX folder at launch (unless
// --disable-features includes MacAppCodeSignClone), has a helper child in its process group,
// removes its clone only on a normal quit, and quits at once on SIGTERM without removing it.
// FAKE_MODE: normal | ignore-term | crash | hang ; FAKE_CLONE_ROOT: where clones go.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || 'normal';
const noClone = args.some((a) => a.startsWith('--disable-features=') && a.split('=')[1].split(',').includes('MacAppCodeSignClone'));
let clone = null;
if (!noClone && process.env.FAKE_CLONE_ROOT) {
  clone = mkdtempSync(path.join(process.env.FAKE_CLONE_ROOT, 'code_sign_clone.'));
  writeFileSync(path.join(clone, 'payload.bin'), 'x'.repeat(1024));
}
if (process.env.FAKE_PIDFILE) writeFileSync(process.env.FAKE_PIDFILE, String(process.pid));
// A "renderer" in the same process group that ignores SIGTERM (only SIGKILL of the group ends it).
const helper = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
if (process.env.FAKE_HELPER_PIDFILE) writeFileSync(process.env.FAKE_HELPER_PIDFILE, String(helper.pid));
const quit = (code) => { if (clone) rmSync(clone, { recursive: true, force: true }); process.exit(code); }; // normal quit cleans up
if (mode === 'ignore-term') process.on('SIGTERM', () => {});
else process.on('SIGTERM', () => process.exit(0)); // like Chrome: fast exit, clone left behind
if (mode === 'crash') { process.stderr.write('fake chrome crashed\n'); process.exit(1); }
if (args.includes('--dump-dom') && mode === 'normal') {
  process.stdout.write('<html><body><p>fake ' + args[args.length - 1] + '</p></body></html>\n');
  setTimeout(() => { helper.kill('SIGKILL'); quit(0); }, 100);
} else {
  process.stderr.write('DevTools listening on ws://127.0.0.1:1/devtools/browser/fake\n');
  setInterval(() => {}, 1000);
}
