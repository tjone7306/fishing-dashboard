-- "Your lake turned on" alerts (docs/SOCIAL-ALERTS.md, phase C1). Same D1 database as chat (CHAT_DB,
-- "b4ufish-chat"); nothing here is read or written while SOCIAL_ALERTS is off (except deletion, which
-- purges these tables whenever the database is bound).
-- Apply locally:   npx wrangler d1 migrations apply CHAT_DB --local
-- Production only with Tim's go-ahead (after 0001-0003).
-- Account ids are the opaque HMAC ids from ACCOUNTS KV. No emails, names or IP addresses are stored here.

-- One subscription per account per lake: "tell me when <lake>'s bite score reaches <threshold>".
CREATE TABLE IF NOT EXISTS alert_subs (
  id             TEXT PRIMARY KEY,                -- al_<16 random chars>
  account_id     TEXT NOT NULL,
  lake           TEXT NOT NULL,                   -- key in lake/az/bite-statewide.json ("saguaro")
  threshold      INTEGER NOT NULL,                -- fire when the day's bite score >= threshold (40..95)
  channels       TEXT NOT NULL DEFAULT 'email',   -- comma list: email, push, apns (apns: proposal only)
  quiet_start    INTEGER,                         -- minutes after Arizona midnight; NULL = account default
  quiet_end      INTEGER,
  paused         INTEGER NOT NULL DEFAULT 0,
  armed          INTEGER NOT NULL DEFAULT 1,      -- hysteresis: 1 = may fire; 0 = fired, waits for the score
                                                  -- to fall to threshold - ALERT_HYSTERESIS before re-arming
  last_score     INTEGER,                         -- last score the evaluator saw for this lake
  last_fired_day TEXT,                            -- Arizona date the last alert was about
  created_at     INTEGER NOT NULL,                -- ms
  updated_at     INTEGER NOT NULL,
  UNIQUE (account_id, lake)
);
CREATE INDEX IF NOT EXISTS alert_subs_lake ON alert_subs (lake, armed, threshold);

-- Account-wide preferences (all optional; no row = defaults in src/alerts/config.js).
CREATE TABLE IF NOT EXISTS alert_prefs (
  account_id   TEXT PRIMARY KEY,
  quiet_start  INTEGER,                           -- minutes after Arizona midnight (default 21:00)
  quiet_end    INTEGER,                           -- (default 06:00); start == end = no quiet hours
  paused       INTEGER NOT NULL DEFAULT 0,        -- "pause all alerts"
  updated_at   INTEGER NOT NULL
);

-- Browser push subscriptions (Web Push). endpoint + keys come from PushManager.subscribe(); they are
-- random per browser and say nothing about the person. Deleted when the push service answers 404/410.
CREATE TABLE IF NOT EXISTS alert_push (
  endpoint     TEXT PRIMARY KEY,
  account_id   TEXT NOT NULL,
  p256dh       TEXT NOT NULL,
  auth         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_ok_at   INTEGER,
  fails        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS alert_push_acct ON alert_push (account_id);

-- Delivery log + queue. One row per (subscription, fishing day, channel): the UNIQUE key is the dedupe
-- (a lake that "turns on" alerts each subscriber at most once per day per channel).
-- status: queued -> sent | failed | expired | skipped. Rows are deleted after 30 days by the cron.
CREATE TABLE IF NOT EXISTS alert_deliveries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  sub_id       TEXT NOT NULL,
  account_id   TEXT NOT NULL,
  lake         TEXT NOT NULL,
  day          TEXT NOT NULL,                     -- Arizona date the score is for (YYYY-MM-DD)
  fired_day    TEXT NOT NULL,                     -- Arizona date the crossing was found (daily limits)
  score        INTEGER NOT NULL,
  channel      TEXT NOT NULL,                     -- email | push | apns | test-email | test-push
  status       TEXT NOT NULL DEFAULT 'queued',
  detail       TEXT,                              -- short machine reason (never message text)
  attempts     INTEGER NOT NULL DEFAULT 0,
  not_before   INTEGER NOT NULL,                  -- ms: quiet hours push this forward
  created_at   INTEGER NOT NULL,
  sent_at      INTEGER,
  UNIQUE (sub_id, day, channel)
);
CREATE INDEX IF NOT EXISTS alert_deliveries_queue ON alert_deliveries (status, not_before);
CREATE INDEX IF NOT EXISTS alert_deliveries_acct ON alert_deliveries (account_id, fired_day);

-- Write-route rate limit events (per account, never per IP), pruned after a day.
CREATE TABLE IF NOT EXISTS alert_rl (
  account_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS alert_rl_idx ON alert_rl (account_id, kind, at);
