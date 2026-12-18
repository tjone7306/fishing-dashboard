# Social "what's working" reports (Dock Talk + lake pages)

Data pipeline and static page block for short, current fishing tips ("what's working right now") at each of the 7 Phoenix-area site lakes, summarized from recent public angler posts. **Everything ships OFF by default** until Tim adds API keys and flips the flags.

- Producer: `scripts/social_reports.py` → writes `data/social_reports.json` (schema v1).
- Workflow hook: `.github/workflows/daily-refresh.yml` (gated on repo variable `SOCIAL_REPORTS_ENABLED == 'true'` and secrets; never fails the refresh).
- Web display: `scripts/social_reports_hook.py` (run by `scripts/build_site.sh` at Pages deploy; gated on `PAID_CONFIG.SHOW_SOCIAL_REPORTS` in `paid/js/paid-config.js`).
- App consumer: B4UFish iOS Dock Talk reads `https://b4u.fish/data/social_reports.json` behind its own off-by-default flag (`FeatureFlags.dockTalkSocialTips`).

---

## 1. Schema v1 (`data/social_reports.json`)

Published path (once generated): `https://b4u.fish/data/social_reports.json`. While `SOCIAL_REPORTS_ENABLED` is off, `data/social_reports.json` is not committed or published.

```json
{
  "schema": 1,
  "generated": "2026-12-15T20:00:00Z",
  "lakes": {
    "pleasant": { "tips": [] },
    "roosevelt": { "tips": [] },
    "apache": { "tips": [] },
    "canyon": { "tips": [] },
    "saguaro": {
      "tips": [
        {
          "text": "Green-pumpkin Ned rigs worked over rocky points by the marina in 15-20 ft have been producing largemouth.",
          "species": "largemouth bass",
          "source": {
            "platform": "youtube",
            "creator": "Desert Bass Diaries",
            "url": "https://www.youtube.com/watch?v=sag1AAAAAA1",
            "published": "2026-12-12T15:04:00Z"
          }
        }
      ]
    },
    "bartlett": { "tips": [] },
    "alamo": { "tips": [] }
  }
}
```

### Field specification

| Path | Type | Rules |
|---|---|---|
| `schema` | integer | Always `1`. Consumers must ignore unknown schema versions. |
| `generated` | string | UTC ISO-8601 timestamp with timezone (`Z`), when the file was built. |
| `lakes` | object | Keyed by the 7 site lake keys (`lakes.json` `key` / `scripts/refresh.py` `LAKES7`): `pleasant`, `roosevelt`, `apache`, `canyon`, `saguaro`, `bartlett`, `alamo`. |
| `lakes.<slug>.tips` | array | `0` to `3` tips, newest `source.published` first. Empty array `[]` when no high/medium-confidence recent tips exist. |
| `tips[].text` | string | `1–140` characters (pipeline enforces `15–140`), one sentence in our own fresh words naming a concrete technique (lure/bait, depth in feet, structure, time of day, or retrieve). No quotes, links, handles, hashtags, or temperature references. Never shares any 8-word consecutive run with source text. |
| `tips[].species` | string | `1–40` characters, lowercase (e.g. `"largemouth bass"`, `"crappie"`, `"striped bass"`). |
| `tips[].source.platform` | string | `"youtube"` (or `"x"` when the planned X adapter is enabled later). |
| `tips[].source.creator` | string | `1–100` characters. Channel title (YouTube) or `@handle` (X), taken directly from the platform API — never from the LLM. |
| `tips[].source.url` | string | `https://` link on the platform's own domain (`www.youtube.com`, `youtube.com`, `m.youtube.com`, `youtu.be`, `x.com`, `twitter.com`). Opens the original post. |
| `tips[].source.published` | string | ISO-8601 timestamp with timezone (`Z`) from the platform API. Always within the last 14 days at generation time; consumers also re-enforce the 14-day cutoff at display/read time. |

### Slug mapping (site pages vs. JSON)

| JSON key (`lakes.json` & `social_reports.json`) | Lake guide page path |
|---|---|
| `pleasant` | `lake/az/lake-pleasant/` |
| `roosevelt` | `lake/az/roosevelt/` |
| `apache` | `lake/az/apache/` |
| `canyon` | `lake/az/canyon/` |
| `saguaro` | `lake/az/saguaro/` |
| `bartlett` | `lake/az/bartlett/` |
| `alamo` | `lake/az/alamo/` |

### Validation & consumer contract

Validate any file locally:

```bash
python3 scripts/social_reports.py --validate data/social_reports.json
```

Consumer rules (both `scripts/social_reports_hook.py` and the iOS app's `SocialReportsFeed`):
- Treat a missing file (404), malformed JSON, or unsupported `schema` as empty (show nothing, never fail).
- Re-check the 14-day freshness cutoff on `source.published` against current time so stale tips drop automatically even if refreshes pause.
- Always credit `source.creator` and link to `source.url`.
- On free b4u.fish lake pages, `scripts/social_reports_hook.py` additionally skips any tip containing app-only terms (`PUBLIC_FORBIDDEN_RE`: `solunar`, `barometer`, `inflow`, `outflow`, `satellite`, `clarity`) or metric units so the free pages stay clean and pass `tests/site_audit.py`.

---

## 2. Flags, secrets, and environment variables (all OFF by default)

### Pipeline (`daily-refresh.yml` + `scripts/social_reports.py`)

| Name | Kind | Default | Purpose |
|---|---|---|---|
| `SOCIAL_REPORTS_ENABLED` | GitHub repo variable | unset (off) | Must be exactly `'true'` for the workflow step in `.github/workflows/daily-refresh.yml` to run. |
| `YOUTUBE_API_KEY` | GitHub secret / env | unset | YouTube Data API v3 key. If unset or blank, `scripts/social_reports.py` exits `0` cleanly and writes nothing. |
| `OPENAI_API_KEY` | GitHub secret / env | unset | API key for the default OpenAI-compatible summarizer. If unset or blank, exits `0` and writes nothing. |
| `OPENAI_API_BASE` | GitHub repo variable / env | `https://api.openai.com` | Optional override for any OpenAI-compatible chat-completions provider (e.g. `https://api.x.ai/v1`). |
| `SOCIAL_LLM_PROVIDER` | GitHub repo variable / env | `openai` | Pluggable summarizer selector (`openai` or `none`). |
| `SOCIAL_LLM_MODEL` | GitHub repo variable / env | `gpt-4o-mini` | Chat-completions model ID. |
| `SOCIAL_REPORTS_MIN_HOURS` | GitHub repo variable / env | `20` | Minimum hours between runs. Keeps API usage to once per day even though `daily-refresh.yml` runs multiple times daily. Use `--force` locally to bypass. |
| `SOCIAL_X_ENABLED` | env | unset (off) | Must be `'true'` (along with `X_BEARER_TOKEN`) to activate the planned `XAdapter` stub. |
| `X_BEARER_TOKEN` | env | unset | Bearer token for the planned X API v2 adapter (not wired in workflow yet). |

### Site display (`paid/js/paid-config.js` + `scripts/social_reports_hook.py`)

| Flag | File | Shipped | Effect |
|---|---|---|---|
| `PAID_CONFIG.SHOW_SOCIAL_REPORTS` | `paid/js/paid-config.js` | `false` | `false`: `scripts/social_reports_hook.py` touches nothing — published lake pages are **byte-identical** (no card, no script, no network call). `true`: inserts one static `<div class="card" data-social-reports>` card ("What's working (from local anglers)") before `<h2>About ...</h2>` on each lake page that has at least one fresh tip. |

Turning `SHOW_SOCIAL_REPORTS` back to `false` removes the block cleanly and restores byte-identical HTML. The repo copies of `lake/az/*/index.html` never carry the block; `scripts/build_site.sh` applies `scripts/social_reports_hook.py` only to `_site` at deploy time.

### How to turn it on

1. **Create a YouTube Data API v3 key** in Google Cloud Console (restrict it to the YouTube Data API v3).
2. **Add GitHub repository secrets** (Settings → Secrets and variables → Actions → Secrets):
   - `YOUTUBE_API_KEY`
   - `OPENAI_API_KEY`
3. **Enable the daily-refresh step** (Settings → Secrets and variables → Actions → Variables):
   - Add `SOCIAL_REPORTS_ENABLED` = `true`.
4. **Verify the first run**: trigger `daily-refresh` via `workflow_dispatch` (or wait for the next scheduled run) and inspect the committed `data/social_reports.json`.
5. **Enable site display** (optional, independent of the iOS app): set `SHOW_SOCIAL_REPORTS: true` in `paid/js/paid-config.js` and push to `main` so `pages.yml` rebuilds `_site`.

### Local preview (no live deploy)

```bash
# Preview the site display block using the test fixture:
mkdir -p _site/data
bash scripts/build_site.sh
cp tests/fixtures/social/social_reports_valid.json _site/data/social_reports.json
python3 scripts/social_reports_hook.py --site-dir _site --force-on
```

---

## 3. Sources and adapter architecture

`scripts/social_reports.py` defines a `SourceAdapter` base class (`platform`, `enabled(env)`, `search(lake_key, since, now) -> list[SourceItem]`). Every source normalizes posts into `SourceItem(platform, item_id, url, creator, title, text, published, captions)`. Downstream lake matching, LLM summarization, no-copy verification, and schema validation are completely shared across sources.

### YouTube (`YouTubeAdapter` — implemented)

- Official **YouTube Data API v3** only (`https://www.googleapis.com/youtube/v3`), authenticated strictly with `YOUTUBE_API_KEY`.
- Per lake:
  1. `GET /search`: `part=snippet`, `type=video`, `q="<lake name> Arizona bass fishing"`, `publishedAfter=<now - 14 days>`, `relevanceLanguage=en`, `regionCode=US`, `maxResults=15`, `safeSearch=moderate`.
  2. `GET /videos`: `part=snippet`, `id=<comma-separated video IDs>` to fetch full untruncated descriptions (skipped if search returned 0 videos).
- **Captions are skipped**: in YouTube Data API v3, `captions.list` only returns track metadata and `captions.download` requires OAuth 2.0 authorization from the video's owner (a plain API key receives 401/403). Because captions are not obtainable via the official API without OAuth, `captions` stays `""`.

### X / Twitter (`XAdapter` — planned second source, stub disabled by default)

- **Why it is a stub today**: X API v2 recent search (`GET https://api.x.com/2/tweets/search/recent`) requires a **paid** X API tier (Basic tier or pay-per-use API credits — the free tier is write-only and cannot search tweets).
- **Design**: `XAdapter` already implements `SourceAdapter` in `scripts/social_reports.py`, gated behind both `SOCIAL_X_ENABLED == 'true'` and `X_BEARER_TOKEN` (disabled by default; calling `search()` logs a stub notice and returns `[]`).
- **Schema readiness**: `validate()` and `PLATFORM_LABEL` already accept `platform: "x"` with `https://x.com/...` / `https://twitter.com/...` source URLs.
- **To finish later**: implement `XAdapter.search()` calling `GET https://api.x.com/2/tweets/search/recent` with `query='"<lake name>" (bass OR fishing) -is:retweet lang:en'`, `start_time=<iso(since)>`, `tweet.fields=created_at,author_id`, `expansions=author_id`, `user.fields=username,name`, mapping each post to `SourceItem("x", id, f"https://x.com/{username}/status/{id}", f"@{username}", "", text, created_at)`. No changes are needed in lake matching, summarization, validation, or rendering.

### Why Facebook is not possible

- Meta's Graph API does **not** offer a public search endpoint for personal angler posts, public Facebook groups, or arbitrary third-party pages.
- Reading Facebook Page or Group content via Graph API requires page/group admin OAuth tokens, App Review, and ongoing permissions per individual page — it cannot discover local fishing reports across Phoenix-area groups/pages.
- Automated scraping of Facebook pages/groups violates Meta's Terms of Service and breaks behind login walls and anti-bot gates. Facebook is therefore intentionally excluded (and rejected by `validate()`).

---

## 4. Pipeline guardrails & failure isolation

1. **14-day cutoff**: enforced at API fetch (`publishedAfter`), video parsing (`[since, now + 1 h]`), tip selection, carry-over on failure, and page rendering.
2. **Deterministic lake matching** (before any LLM call):
   - Post must name the lake (`LAKES[key]["aliases"]`).
   - Rejects posts whose title names a different Arizona lake (prevents YouTube description footers/playlists from cross-contaminating lakes).
   - Shared-name lakes (`pleasant` vs. NY/WA, `roosevelt` vs. WA, `canyon` vs. TX/CA) require an Arizona marker (`AZ_WORDS` / `AZ_PHRASES` such as Arizona, AZ, Phoenix, Mesa, Tonto Basin, Scorpion Bay, Tortilla Flat, etc.).
   - Posts naming conflicting states/regions without an Arizona marker are dropped.
   - Lakes with 0 matching posts skip the LLM call entirely.
3. **Post-LLM deterministic checks** (the LLM is never trusted):
   - Cited `ref` must match one of the `SourceItem`s actually sent for that lake; `platform`, `creator`, `url`, and `published` are always copied from the API item, never from the LLM.
   - Requires `about_this_lake: true`, `confidence >= 0.7` (skips `"low"`), and a non-empty `technique`. Confidence counts only as the words high/medium or a number from 0 to 1 (NaN, a percent or a 1-10 score is dropped). `text`, `species`, `technique` and `ref` must be plain strings.
   - Tip text must be `15–140` chars, contain a recognized fishing technique (`TECHNIQUE_RE`), have no quote marks, URLs, `@handles`, or `#hashtags`, and contain no temperature terms (`BANNED_RE`), which includes wording that states the water's warmth without the word ("cold water", "as the water warms up").
   - **No-copy rule**: rejects any tip sharing any **8-word consecutive run** (case- and punctuation-insensitive) with any source post sent for that lake.
   - Caps at `2` tips per source post and `3` tips total per lake (prioritizing highest confidence first, then sorting output newest-first).
4. **Never breaks `daily-refresh.yml`**:
   - Step has `continue-on-error: true`, `timeout-minutes: 5`, and `|| echo "::warning::..."`.
   - Missing secrets exit `0` cleanly before calling any API.
   - One lake failing keeps that lake's prior tips that are still within 14 days; if every lake fails, nothing is written.
   - API keys are scrubbed from every error/log line.
   - Time budget: after `TIME_BUDGET_S` (200 s) no new lake is started; the remaining lakes keep their previous fresh tips and the file is still written, so a slow API never runs into the step's 5-minute limit (worst case 200 s + one lake of 3 calls x 20 s).
   - The script exits `0` on any unexpected error, including a failed write (no half-written temp file is left behind).
   - `scripts/social_reports_hook.py` (run by `scripts/build_site.sh` under `set -e`) also always exits `0`, so it can never block a site deploy.
   - If every lake fails nothing is written, so the next refresh slot tries again (each try costs up to 707 YouTube units; 9 slots a day stay under the 10,000 free units).

---

## 5. Estimated daily quota and cost

With `SOCIAL_REPORTS_MIN_HOURS=20` (default), the pipeline refreshes **at most once per day** across all 7 lakes, regardless of how many `daily-refresh.yml` cron slots run.

| Service | Usage per daily run (7 lakes) | Free tier / pricing | Estimated cost |
|---|---|---|---|
| **YouTube Data API v3** | 7 × `search.list` (100 units each = 700) + up to 7 × `videos.list` (1 unit each = 7) = **≤ 707 units/day** | 10,000 units/day free quota (~7.1% used) | **$0 / month** |
| **LLM Summarizer** (`gpt-4o-mini` default) | Up to 7 chat-completion calls/day (~15k–25k input tokens + ~1.5k–2k output tokens total) | ~$0.15 / 1M input, ~$0.60 / 1M output | **~$0.003–$0.005 / day (~$0.10–$0.15 / month)** |
| **GitHub Actions** | ~5–15 s inside the existing `daily-refresh` job (once/day) | Shares existing job minute | **$0 extra** |
| **X API v2** (optional, disabled) | Not called while `SOCIAL_X_ENABLED` is off | Paid X API Basic (~$200/mo) or pay-per-use credits | **$0 while disabled** |

**Total expected recurring cost with YouTube + `gpt-4o-mini` enabled:** **under $0.20 / month** (and **$0 / month** while flags remain off).

---

## 6. Tests (fixtures only — no network, no live API calls)

Run the suite:

```bash
python3 -m unittest tests/test_social_reports.py -v
```

Coverage in `tests/test_social_reports.py` (using fixtures under `tests/fixtures/social/`):
- YouTube `search.list` / `videos.list` request shape & parsing (entity unescaping, language filtering, malformed items, captions skipped).
- OpenAI-compatible summarizer request shape, base URL variants, and JSON reply parsing.
- 14-day cutoff boundary (videos, `fresh_tips`, `select_tips`, carry-over).
- Lake matching (all 7 lakes, shared-name AZ disambiguation, out-of-state rejection, cross-lake title/footer rejection, multi-lake titles).
- No-copy 8-word n-gram check (single-post and cross-post), temperature rejection, quote/link/handle rejection, technique check, length limits, confidence sorting & low-confidence skip.
- Schema v1 validation (`validate()` and `--validate` CLI, YouTube + X platforms, invalid mutations).
- End-to-end runs (valid output, missing/blank keys write nothing, 20-hour skip + `--force`, partial failure carry-over, total failure writes nothing, secret scrubbing, `XAdapter` stub).
- Workflow gating (`.github/workflows/daily-refresh.yml` `SOCIAL_REPORTS_ENABLED == 'true'`, secret guard, `continue-on-error`, commit pathspec, no `data/social_reports.json` while off).
- Site page hook (`SHOW_SOCIAL_REPORTS: false` byte-identical pages, flag-on rendering with creator credit & 44px tap-target external links, idempotency, flag-off restoration, `PUBLIC_FORBIDDEN` & metric filtering, `site_audit.lake_issues` clean with flag on, `build_site.sh` integration).
