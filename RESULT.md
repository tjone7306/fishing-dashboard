# v-b4uweb-a11y-perf: b4u.fish accessibility and performance audit (Dec 15 2026)

Branch `web/a11y-perf-audit-1215` (from `origin/main` 17faf5f). Preview branch only: nothing was
merged to main or deployed, and nothing was force-pushed. I didn't touch pricing logic, Stripe, the
Worker, secrets or the trial offer wording, and didn't rewrite any copy.

Full report, ranked by impact: **`docs/a11y-perf-audit.md`**.

## What landed
- **Web pass pages** (`/paid/`), which the Dec 14 round had left out:
  - The Oswald font no longer blocks first paint on any of the 4 pages.
  - The `<a><button>` nesting is gone (2 on the pass page, 1 on the 3D page).
  - The 3D page now has a `<main>` landmark, an `<h1>` and a labelled canvas.
  - The bite page marks the chosen day and lake with `aria-pressed` and keeps keyboard focus after a
    choice.
  - Tap targets are 44 px: logo, nav links, "Try free" links, 3D zoom, and the 3D top bar on touch
    screens.
- **Homepage:**
  - "Fish here today" and the forecast tiles announce whether they're open (`aria-expanded`).
  - The forecast detail scroll respects reduced motion.
- **New test** `tests/test_a11y_perf.py` (9 static guards across every published page).

## Numbers
- Headless Chrome at 375 px, 7 pages: tap targets under 44 px went from 20 to 9. The 9 left are 6
  touch-only 3D controls (verified with the touch rules forced on), 1 inline link and 2 the browser
  audit can't credit. Contrast failures 0, overflow 0.
- At 320, 375 and 430 px on 9 pages: the homepage, lake pages, privacy, pass and bite pages have 0
  tap targets under 44 px.
- Tests: Python 77 pass (was 68). Node 164 pass, 3 skipped, 0 fail (unchanged).

## Needs Tim (not changed)
1. On the homepage, every lake card is a `<details>` whose summary a script turns into a link to the
   guide page. Screen readers hear "disclosure", and the card bodies (fish-structure map, "Fish here
   today") can't be opened. Recommendation: use a real link, or drop the `<details>`.
2. The 3D page's three.js bundle is 578 KB (142 KB gzip). A tree-shaken build needs a build step.
3. `netlify.toml` `[[headers]]` do nothing on GitHub Pages, so they can't be used for caching.

## Commits
- 58ac23c a11y/perf fixes and tests
- (this commit) audit doc and RESULT.md
