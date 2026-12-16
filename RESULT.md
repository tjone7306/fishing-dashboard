# z-web-chrome-clone-cleanup: headless Chrome no longer leaves 2.2 GB clones behind (Dec 15 2026)

Branch `web/chrome-clone-cleanup-1215`, from `origin/web/agy-review-1215` (633f4a2). It is not merged to
main, nothing was deployed and nothing was force-pushed. No Xcode or simulator was used. All tests used
fakes or a local server only. The previous RESULT.md (y-web-agy-review) is still in history at 633f4a2.

## Cause

On this Mac, Chrome 159 copies its whole app bundle **at every launch** into
`/private/var/folders/7c/…/X/com.google.Chrome.code_sign_clone/code_sign_clone.XXXXXX` (about 2.2 GB by
`du`). This is the `MacAppCodeSignClone` feature (`chrome/browser/mac/code_sign_clone_manager.mm`).
Chrome removes the copy **only when it quits normally**: when it shuts down it starts a separate
`--type=code-sign-clone-cleanup` helper (in its own session), and that helper deletes the copy.

Each case below was tested with real Chrome:

| How Chrome was stopped | Clone left? |
|---|---|
| `--dump-dom` finishes and Chrome exits by itself | no (5 runs, 0 left) |
| CDP `Browser.close` | no (gone within about 1 s) |
| `child.kill()` = SIGTERM, then `process.exit()` (browser_audit, perf_audit) | **yes, every time** |
| SIGTERM, then waiting for Chrome to exit | **yes, every time** (Chrome exits in about 25 ms and skips the cleanup) |
| SIGKILL, crash, or the test process killed with Chrome still running | yes |

So every launcher that stopped Chrome with `kill()` leaked 2.2 GB per run:

- `tests/browser_audit.mjs`: spawn, then `chrome.kill()` in an exit handler.
- `tests/perf_audit.mjs`: the same.
- Social branches: `derby-chrome.test.mjs` (`proc.kill()`), `worker/e2e/run-media-chrome.mjs`
  (`chrome.kill()`), and `walkthrough_harness.mjs` on web/walkthrough-1214 (`chrome.kill()`).
- `alerts-chrome.test.mjs` sends `Browser.close` first, so it only leaked when Chrome hung and hit the
  5 s `kill()` fallback.
- The `--dump-dom` tests (`index-hook*-chrome`, `market-chrome`) only leaked on a timeout or crash.

The 25 clones from 6:41 to 6:59 PM match y-web-agy-review's runs of browser_audit and the social Chrome
tests.

## Fix

**`tests/lib/headless-chrome.mjs`** is one shared helper (Node built-ins only), and every launcher now
uses it:

1. **No clone at all:** it adds `--disable-features=MacAppCodeSignClone`, merged into any
   `--disable-features` the caller passes. With this flag Chrome makes no clone even when it is
   SIGTERMed. It was checked with real Chrome (SIGTERM run: 0 new entries) and in every run listed
   below.
   - Output is unchanged. browser_audit `--json` was **byte-identical** with and without the flag
     (9 pages × 3 widths).
   - 24 of 27 full-page screenshots were byte-identical. The other 3 (home page) differ only in the
     "now" dot on the air-temperature chart, because the two runs were 2 minutes apart.
   - The paid `--dump-dom` tests compare DOMs and pass both ways.
   - `B4U_CHROME_ALLOW_CLONE=1` turns the flag off. That is how steps 2–4 were tested with real clones.
2. **Own process group, graceful shutdown:**
   - Chrome is spawned `detached` (pgid = its pid).
   - `close()` tries CDP `Browser.close` first (the endpoint comes from `--remote-debugging-port=N` or
     the "DevTools listening" line), then SIGTERM, then SIGKILL. Each step has a bounded wait and only
     signals **that process group**.
   - It then waits until the whole group has exited.
3. **Per-run clone sweep:**
   - The clone folders are snapshotted before launch.
   - After exit, the helper waits for Chrome's own cleanup helper. It deletes a leftover entry only if
     all of these hold:
     - it is new since the snapshot and was made after our launch;
     - it is named `code_sign_clone.*` and sits directly inside a `*.code_sign_clone` folder;
     - it is a real directory (not a symlink) whose real path stays in that folder, and it is not under
       `/Applications`;
     - `lsof +D` shows nothing open in it;
     - no other Chrome browser that started since our launch is still running;
     - no Chrome cleanup helper is still working;
     - no other process using this helper has a launch in flight (registry in
       `$TMPDIR/b4u-headless-chrome-runs/`).
   - If any check fails, the entry is left and the reason is logged (`B4U_CHROME_DEBUG=1`).
   - It never quits Chrome, never touches Tim's own Chrome, and never touches older clones.
4. **Aborted runs:**
   - `process.on('exit')` covers normal exit, `process.exit()` and uncaught exceptions: it SIGKILLs
     only our groups and sweeps synchronously.
   - SIGINT, SIGTERM and SIGHUP get a graceful close (15 s cap), then the signal is re-raised, so exit
     codes stay 130 and 143.
   - API: `launchChrome(args)` → `{ proc, pid, exited, devtools(), close() }`; `runChrome(args)` is an
     `execFile` replacement that resolves `{ stdout }` and rejects with `code`, `killed` and `stderr`.

Launchers changed on this branch:
- `tests/browser_audit.mjs` and `tests/perf_audit.mjs` now use `launchChrome` and
  `await chrome.close()` before `process.exit`.
- `paid/test/index-hook-chrome.test.mjs` and `paid/test/index-hook-r4-chrome.test.mjs` now use
  `runChrome`.

New tests: `tests/headless_chrome.test.mjs`, run with `node --test tests/headless_chrome.test.mjs`
(**14/14 pass**). They use a fake Chrome (`tests/fixtures/headless-chrome/fake-chrome.mjs`) that makes a
clone, has a helper that ignores SIGTERM in its group, and can hang or crash. They cover:
- flag merging;
- whole-group kill;
- only the new clone is swept, while an older clone and an unrelated folder are kept;
- SIGTERM-ignoring Chrome → SIGKILL;
- a clone with an open file is kept;
- no sweep while another run is in flight;
- `runChrome` output, crash and timeout;
- aborts by SIGTERM, SIGINT, `process.exit()` and uncaught exception.

`tests/` is already excluded from the site build.

## Commits

- `fb0612a`: helper, fake Chrome, 14 tests
- `92c2d7e`: browser_audit, perf_audit and the two paid Chrome tests use the helper
- this RESULT.md commit, plus `docs/chrome-clone-followups/*.patch` (below)

## Verification (clone counts = entries in the clone folder; real Chrome)

Every run was bracketed with a count before and after. "Peak" was sampled every 0.5 s during the run.

| Run | Before → after | Peak | Result |
|---|---|---|---|
| browser_audit, 27 page × width loads, `--shots` | 28 → 28 | 28 (no clone made) | TOTAL identical to the run below |
| browser_audit, `B4U_CHROME_ALLOW_CLONE=1` | 28 → 28 | 29 (made, then removed after `Browser.close`) | same |
| perf_audit `/`, roosevelt, `--sw-check` | 28 → 28 | 28 | SW fresh V2 |
| perf_audit with clone on, **Ctrl-C (SIGINT)** mid-run | 28 → 28 | 29 mid-run | exit 130, no Chrome left |
| perf_audit with clone on, **SIGTERM** mid-run | 28 → 28 | 29 mid-run | exit 143, no Chrome left |
| paid suite (whole, includes 5 Chrome runs) | 28 → 28 | | 164 pass / 0 fail / 3 skip |
| paid Chrome tests ×2 more, plus ×1 with clone on | 28 → 28 each | | 3/3 each |
| Patched social tests (below): market, derby, alerts, photos, walkthrough e2e | 30 → 30 each | | 1/1, 1/1, 10/10, 22/22, 112/0 |

For comparison, the old way leaked a clone every time: 3 of 3 SIGTERM test runs left a clone before the
fix.

- **Suites (unchanged vs. the base's RESULT.md):**
  - Python `unittest discover -s tests`: **220 OK**
  - Worker vitest: **197/197**
  - paid `node --test paid/test/*.test.mjs`: **164/0/3**
  - helper tests: **14/14**
- **Free disk:** 17 GiB at start (7:26 PM) and 11 GiB at the end. The drop is from other jobs; this
  job's scratch was at most about 0.7 GB (npm deps plus exports) and has been deleted.
- **Clone folder:** 25 at start and 30 at the end. **None of the 5 extra came from the helper.**
  - 3 are from my own experiments before the helper existed, which reproduced the bug:
    `code_sign_clone.6TXYQZ`, `.hFe6MR` and `.RVAxgp` (7:27–7:28 PM).
  - 2 appeared at 7:42 and 7:43 PM, outside any run of mine. The likely source is z-web-review-followups,
    which started at 7:41 PM on the base without this helper.
  - As instructed, I did not delete any of them by hand; the CoS cleanup can remove all 30.

## Follow-ups: other branches that still launch Chrome without the helper

Each branch first needs `tests/lib/headless-chrome.mjs`, by merging this branch or copying that one
file. Then apply the matching patch from `docs/chrome-clone-followups/` with `git apply`. Each patch was
applied to an export of the branch head and that Chrome test was run once with real Chrome: all pass,
with 0 clones left.

| Branch (head) | File | Change |
|---|---|---|
| `web/social-alerts-tests-1215` (924b8d9) | `paid/test/alerts-chrome.test.mjs` | `import { launchChrome } from '../../tests/lib/headless-chrome.mjs'` in place of `spawn`; `chromeRun = launchChrome([...same args], { chrome: CHROME }); chrome = chromeRun.proc;`; in `after()` replace the 5 s `chrome.kill()` fallback with `if (chromeRun) await chromeRun.close();` (add `chromeRun = null` to the `let`). 10/10 pass. |
| `web/social-derby-tests-1215` (b5daf46) | `paid/test/derby-chrome.test.mjs` | `const run = launchChrome([...same args], { chrome: CHROME }); const proc = run.proc;`; in `close()` replace `proc.kill(); await gone;` with `await run.close();`. 1/1 pass. |
| `web/social-market-tests-1215` (e94e4d2) | `paid/test/market-chrome.test.mjs` | `run()` uses `(await runChrome([...same args], { chrome: CHROME, maxBuffer: 1 << 26 })).stdout` in place of `execFile`, removing the profile in `finally`. 1/1 pass. |
| `web/social-photos-tests-1215` (85d13fe) | `worker/e2e/run-media-chrome.mjs` | `const chromeRun = launchChrome([...same args], { chrome: CHROME }); const chrome = chromeRun.proc;`; in `finally` replace the `chrome.kill()` + 8 s race with `await chromeRun.close();`. 22/22 pass. |
| `web/walkthrough-1214` (2fe1c70) | `tests/walkthrough_harness.mjs` (+ e2e, shots) | `launchChrome` in the harness calls the helper (`launchHeadless`), and its `kill()` now returns `run.close()`; `walkthrough_e2e.mjs` and `walkthrough_shots.mjs` `await chrome.kill()`. e2e 112/0. |

Other web branches only carry the files fixed here: `index-hook*-chrome`, `browser_audit` and
`perf_audit`. They pick up the fix when they merge main after this lands. Until then, each SIGTERM-style
run on those branches can still leak.

## Notes / limits

- The flag name is Chrome-internal. If a future Chrome renames it, the clone comes back, but steps 2–4
  still remove it (that path was tested with `B4U_CHROME_ALLOW_CLONE=1`).
- If the node process itself is SIGKILLed, no handler can run. With the flag on there is still no clone,
  but the headless Chrome is orphaned (as before).
- `lsof` cannot tell which clone a running Chrome uses: the main binary is hard-linked into every clone,
  so lsof can report any clone's name. That is why the sweep also refuses to run while any other Chrome
  started during our run is alive. A false "in use" only means an entry is kept, never wrongly deleted.
- The helper needs Node 22 or later (global `WebSocket`), the same as the existing launchers.
