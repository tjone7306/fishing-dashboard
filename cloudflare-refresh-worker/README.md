# b4ufish-daily-refresh (Cloudflare Worker)

Cron Triggers call `workflow_dispatch` on `tjone7306/fishing-dashboard`
`.github/workflows/daily-refresh.yml` (ref `main`). Replaces the Mac mini launchd job
`com.tim.b4ufish.refresh`. Success = GitHub HTTP 204; up to 3 attempts with backoff on
401 / 403 rate-limit / 429 / 5xx / network errors. Logs are structured JSON.

Schedule (UTC cron, Arizona MST has no DST): 3:55, 6:00, 12:00, 17:00, 20:00 AZ.

## Setup
1. Create a **fine-grained PAT** at https://github.com/settings/personal-access-tokens/new
   — repository: only `tjone7306/fishing-dashboard`; permission: **Actions: Read and write** only.
   Do not use the `gh` CLI OAuth token.
2. `cd cloudflare-refresh-worker`
3. `npx wrangler secret put GITHUB_PAT` (paste the token when prompted)
4. `npx wrangler deploy`

Optional manual test trigger: `npx wrangler secret put MANUAL_TRIGGER_SECRET`, then
`curl -X POST -H "x-manual-secret: <secret>" https://<route>/` (needs a route; `workers_dev = false`
by default, so set `workers_dev = true` temporarily if wanted). Disabled (404) when the secret is unset.

## Test
- Local: `npx wrangler dev --test-scheduled` then `curl "http://localhost:8787/__scheduled?cron=55+10+*+*+*"`
  (use a dummy token in `.dev.vars`: `GITHUB_PAT=dummy` — expect logged 401s, no crash).
- Live: `npx wrangler tail`, and `gh run list -R tjone7306/fishing-dashboard -w daily-refresh.yml`.

## Roll back to launchd
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tim.b4ufish.refresh.plist`
(and `npx wrangler delete` or remove the crons to stop the Worker).
