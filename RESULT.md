# x-web-docktalk-social (AGY): Social "what's working" reports for Dock Talk

Branch `web/docktalk-social-1215-agy` (from `origin/main` `41b8aaf`). Everything ships **OFF** by default; nothing was deployed, published, or merged to `main`, and no live or paid API calls were made.

---

## What landed

1. **Data pipeline (`scripts/social_reports.py`)**
   - Covers all 7 site lakes using the existing `lakes.json` / `scripts/refresh.py` `LAKES7` keys (`pleasant`, `roosevelt`, `apache`, `canyon`, `saguaro`, `bartlett`, `alamo`).
   - **YouTube adapter (`YouTubeAdapter`)**: searches the official YouTube Data API v3 (`search.list`, `publishedAfter = now - 14d`, `relevanceLanguage=en`, `q="<lake name> Arizona bass fishing"`, `maxResults=15`) using `YOUTUBE_API_KEY` only, then calls `videos.list` for full descriptions. Captions are skipped because official `captions.download` requires OAuth as the video owner. If `YOUTUBE_API_KEY` is unset or blank, exits `0` cleanly and writes nothing.
   - **Planned X adapter (`XAdapter`)**: implements the shared `SourceAdapter` interface as a disabled-by-default stub (`SOCIAL_X_ENABLED == 'true'` + `X_BEARER_TOKEN`), ready to implement against X API v2 recent search if Tim ever enables a paid X API tier.
   - **Pluggable LLM summarizer (`Summarizer`, `OpenAICompatSummarizer`)**: follows the repo's existing OpenAI convention (`worker/src/chat/moderation.js` — `OPENAI_API_KEY` + optional `OPENAI_API_BASE`, defaulting to `https://api.openai.com` and `gpt-4o-mini`; supports `/v1`, `/openai`, or full `/chat/completions` base URLs). If `OPENAI_API_KEY` is unset/blank or `SOCIAL_LLM_PROVIDER=none`, exits `0` cleanly and writes nothing.
   - **Deterministic pre- and post-filters**:
     - 14-day cutoff enforced on fetch, video parsing, selection, failure carry-over, and page display.
     - Lake matching requires the lake name, rejects cross-lake title/description-footer matches, requires an Arizona marker for shared names (`pleasant`, `roosevelt`, `canyon`), and drops conflicting-state posts. Lakes with 0 matching posts skip the LLM entirely.
     - Post-LLM verification: cited post `ref` must match an item sent for that lake (creator, URL, platform, and publish date always come from the API, never the LLM); drops `about_this_lake != true`, low confidence (`< 0.7`), missing technique, length outside `15–140` chars, quote marks/URLs/handles/hashtags, any temperature wording, or any **8-word consecutive run** shared with any source post sent for that lake.
     - Keeps at most 2 tips per source and 3 tips per lake (ranked by confidence first, then newest-first).
   - **Once-a-day freshness guard & failure isolation**: skips runs when `data/social_reports.json` is under `SOCIAL_REPORTS_MIN_HOURS` (default `20` h; bypass with `--force`). One lake failing carries over only its still-fresh (`<= 14d`) prior tips; if every lake fails, nothing is written. API keys are scrubbed from error logs.
   - **Schema v1 validator**: `python3 scripts/social_reports.py --validate FILE`.

2. **Schema v1 & documentation (`docs/SOCIAL-REPORTS.md`)**
   - Documents schema v1 (`{"schema":1,"generated":ISO,"lakes":{"<slug>":{"tips":[{"text","species","source":{"platform":"youtube","creator","url","published"}}]}}}`), matching the iOS app's `SocialReportsFeed` (`https://b4u.fish/data/social_reports.json`).
   - Documents all flags, secrets, adapter architecture (YouTube active, X stub & paid API requirement, why Facebook is not possible via Meta Graph API / ToS), guardrails, daily quota/cost, and local preview steps.
   - `data/social_reports.json` is intentionally not committed while flags are off.

3. **Workflow hook (`.github/workflows/daily-refresh.yml`)**
   - Added a `Social reports` step between `Refresh data` and `Commit if changed`, gated on `steps.guard.outputs.skip != 'true' && vars.SOCIAL_REPORTS_ENABLED == 'true'` (default off).
   - Checks secret presence (`YOUTUBE_API_KEY` and `OPENAI_API_KEY`) inside `run:` before invoking Python (GitHub Actions rejects `secrets.*` in step-level `if:`), uses `continue-on-error: true`, `timeout-minutes: 5`, and `|| echo "::warning::..."` so it can never fail the daily refresh.
   - `Commit if changed` conditionally stages `data/social_reports.json` (`if [ -e data/social_reports.json ]`).

4. **Site display behind off flag (`paid/js/paid-config.js`, `scripts/social_reports_hook.py`, `scripts/build_site.sh`)**
   - Added `SHOW_SOCIAL_REPORTS: false` in `paid/js/paid-config.js`.
   - `scripts/social_reports_hook.py` (invoked by `scripts/build_site.sh` before `deployed-hash.txt`) leaves all 7 lake pages **byte-identical** while the flag is `false` (does not even rewrite them; repo copies carry no block).
   - When turned on with valid `data/social_reports.json`, inserts one static `<div class="card" data-social-reports>` card (**"What's working (from local anglers)"**) before `<h2>About ...</h2>` on each lake page with fresh tips, crediting the creator and linking to the original post (`target="_blank" rel="noopener noreferrer nofollow"`, `min-height:44px` tap target, `overflow-wrap:anywhere`). Filters out app-only terms (`PUBLIC_FORBIDDEN_RE`) and metric units so free pages stay clean and pass `tests/site_audit.py`. Idempotent and cleanly removable when turned back off.

5. **Fixture-only tests (`tests/test_social_reports.py`, `tests/fixtures/social/*`)**
   - 47 tests covering YouTube parsing, OpenAI-compatible request/base URL variants, 14-day boundaries, lake matching (including cross-lake footers and shared-name AZ disambiguation), 8-word no-copy enforcement (single- and cross-post), temperature/quote/link/technique/length/confidence checks, schema v1 validation, end-to-end failure/carry-over/freshness/scrubbing, `XAdapter` stub, workflow gating, and flag-off byte-identical / flag-on rendering + `site_audit` checks.
   - Issues caught and fixed while continuing prior uncommitted work: fixed `social_reports_hook.py` `BLOCK_RE` whitespace bug (leading indent was left behind on repeat runs/removal, breaking idempotency and flag-off restoration), fixed `select_tips` to sort by confidence before per-source capping, fixed `llm_saguaro.json` over-140-char fixture length, tightened secret checks in `daily-refresh.yml` and `social_reports.py`, and fixed two test assertions (`test_once_a_day_skip_and_force`, `test_build_site_runs_the_hook`).

---

## Files changed

- New: `scripts/social_reports.py`
- New: `scripts/social_reports_hook.py`
- New: `docs/SOCIAL-REPORTS.md`
- New: `tests/test_social_reports.py`
- New: `tests/fixtures/social/youtube_search.json`, `youtube_videos.json`, `llm_saguaro.json`, `social_reports_valid.json`
- Modified: `.github/workflows/daily-refresh.yml`
- Modified: `paid/js/paid-config.js`
- Modified: `scripts/build_site.sh`
- Replaced: `RESULT.md`

---

## Checks run (offline / fixtures only)

| Check | Result |
|---|---|
| `python3 -m unittest tests/test_social_reports.py -v` | 47 tests, OK |
| `python3 -m unittest discover -s tests` | 130 tests, OK |
| `ruby -ryaml -e 'YAML.load_file(".github/workflows/daily-refresh.yml")'` | Valid YAML (8 steps) |
| `node --test paid/test/round4.test.mjs paid/test/seller.test.mjs paid/test/bite-model.test.mjs paid/test/topo-core.test.mjs` | 27 tests, OK (`PAID_CONFIG.SHOW_SOCIAL_REPORTS === false`) |
| `python3 scripts/sync_copperstate_sale.py --check` | in sync (`active=False`) |
| `env -u YOUTUBE_API_KEY -u OPENAI_API_KEY python3 scripts/social_reports.py` | Exit `0`, writes nothing (`data/social_reports.json` absent) |
| `python3 scripts/social_reports.py --validate tests/fixtures/social/social_reports_valid.json` | Exit `0`, `valid` |
| `bash scripts/build_site.sh` (flag OFF) | `social reports hook: off, 0 lake page(s) changed`; no block in `_site/lake/az/` |
| `scripts/social_reports_hook.py --site-dir _site --force-on` + `python3 tests/site_audit.py _site` | 2 fixture lakes updated; `meta: 0`, `lakes: 0` (only pre-existing `paid/3d.html` link issue); `_site` removed afterward |

No Xcode builds or live network/API calls were run (not applicable to this web repo).

---

## How Tim turns it on

1. **Get a YouTube Data API v3 key** in Google Cloud Console (enable YouTube Data API v3 and restrict the key to that API).
2. **Add GitHub repository secrets** (`Settings → Secrets and variables → Actions → Secrets`):
   - `YOUTUBE_API_KEY` — YouTube Data API v3 key
   - `OPENAI_API_KEY` — OpenAI API key (or another OpenAI-compatible provider key; optionally set repo variables `OPENAI_API_BASE` and `SOCIAL_LLM_MODEL`)
3. **Enable the data job** (`Settings → Secrets and variables → Actions → Variables`):
   - Set `SOCIAL_REPORTS_ENABLED` = `true`.
4. **Test the first run**: trigger `daily-refresh` via `workflow_dispatch` and inspect the generated `data/social_reports.json` (which Pages will then serve at `https://b4u.fish/data/social_reports.json` for both the site and the iOS app).
5. **Turn on web lake-page display** (optional, separate from the iOS app flag): set `SHOW_SOCIAL_REPORTS: true` in `paid/js/paid-config.js` and push to `main`.

---

## Estimated daily quota and cost

Because `SOCIAL_REPORTS_MIN_HOURS` defaults to `20` hours, the job runs **at most once per day** across all 7 lakes regardless of how many `daily-refresh.yml` cron slots run:

- **YouTube Data API v3**: 7 × `search.list` (100 units each = 700) + up to 7 × `videos.list` (1 unit each = 7) = **≤ 707 units/day** out of the **10,000 units/day free quota** (~7.1% used, **$0/month**).
- **LLM summarizer (`gpt-4o-mini` default)**: up to 7 calls/day (~15k–25k input tokens + ~1.5k–2k output tokens total) ≈ **$0.003–$0.005/day (~$0.10–$0.15/month)**.
- **GitHub Actions**: ~5–15 seconds once/day inside the existing `daily-refresh` job (**$0 extra**).
- **X API v2**: disabled stub (**$0** unless Tim later enables a paid X API tier).
- **Total once enabled**: **under $0.20/month** ($0 while flags are off).

---

## Coordination with `x-b4u-docktalk-social` (iOS app)

Checked read-only against the app worktree's `SocialReportsFeed.swift`: URL (`https://b4u.fish/data/social_reports.json`), schema v1 keys (`schema`, `generated`, `lakes.<slug>.tips[].{text,species,source.{platform,creator,url,published}}`), lake keys (`pleasant`, `roosevelt`, `apache`, `canyon`, `saguaro`, `bartlett`, `alamo`), ISO-8601 `Z` timestamps, and 14-day cutoff match 100%. The app repo was not modified.
