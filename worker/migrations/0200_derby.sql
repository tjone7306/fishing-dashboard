-- b4u.fish Weekly Conditions Derby (docs/SOCIAL-DERBY.md). Same D1 database as chat (binding CHAT_DB):
-- boards join chat_handles (Tim#4821) and chat_bans directly, so 0001_chat.sql must be applied first.
-- Apply locally:   npx wrangler d1 migrations apply CHAT_DB --local
-- Production only with Tim's go-ahead. Account ids are the opaque HMAC ids; no emails, IPs or devices here.

-- One row per derby week (week = the Monday's Arizona date, YYYY-MM-DD).
CREATE TABLE IF NOT EXISTS derby_weeks (
  week        TEXT PRIMARY KEY,
  lakes       TEXT NOT NULL,                 -- JSON ["pleasant", ...], frozen when the week is opened
  starts_at   INTEGER NOT NULL,              -- ms
  lock_at     INTEGER NOT NULL,              -- ms; no pick writes at or after this
  ends_at     INTEGER NOT NULL,              -- ms (next Monday 00:00)
  status      TEXT NOT NULL DEFAULT 'open',  -- open | scored | void
  baseline    TEXT,                          -- JSON {lake: forecast weekend score at lock | null}
  split       TEXT,                          -- JSON {lake: {band: count}} computed once after the lock
  results     TEXT,                          -- JSON {lake: {score, band} | null}
  entries     INTEGER NOT NULL DEFAULT 0,    -- entries scored
  scored_at   INTEGER
);
CREATE INDEX IF NOT EXISTS derby_weeks_status ON derby_weeks (status, ends_at);

-- Captured bite scores (from the site's lake/az/bite-statewide.json) for the featured lakes' weekend days.
CREATE TABLE IF NOT EXISTS derby_obs (
  week      TEXT NOT NULL,
  lake      TEXT NOT NULL,
  date      TEXT NOT NULL,                   -- YYYY-MM-DD (Saturday or Sunday)
  score     INTEGER NOT NULL,                -- 0..100
  same_day  INTEGER NOT NULL,                -- 1 = the file's "today" entry (computed that morning)
  gen_at    INTEGER NOT NULL,                -- the file's generated_at (ms)
  PRIMARY KEY (week, lake, date)
);

CREATE TABLE IF NOT EXISTS derby_players (
  account_id  TEXT PRIMARY KEY,
  hidden      INTEGER NOT NULL DEFAULT 0,    -- 1 = never shown on any board
  joined_at   INTEGER NOT NULL,
  streak      INTEGER NOT NULL DEFAULT 0,    -- scored weeks in a row with an entry
  last_week   TEXT,                          -- last scored week with an entry
  updated_at  INTEGER NOT NULL
);
-- Hidden members only: board pages subtract the hidden members ranked above a row (hiding writes no ranks).
CREATE INDEX IF NOT EXISTS derby_players_hidden ON derby_players (account_id) WHERE hidden = 1;

-- One entry per account per week.
CREATE TABLE IF NOT EXISTS derby_entries (
  week        TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  picks       TEXT NOT NULL,                 -- JSON {lake: "hot"|"fair"|"tough"|"slow"}
  tiebreak    INTEGER,                       -- 0..100 guess for the first featured lake
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  scored      INTEGER NOT NULL DEFAULT 0,
  points      INTEGER NOT NULL DEFAULT 0,    -- lake points + bonus
  exact       INTEGER NOT NULL DEFAULT 0,
  near        INTEGER NOT NULL DEFAULT 0,
  bonus       INTEGER NOT NULL DEFAULT 0,
  tb_diff     INTEGER NOT NULL DEFAULT 101,
  PRIMARY KEY (week, account_id)
);
CREATE INDEX IF NOT EXISTS derby_entries_account ON derby_entries (account_id, week);

-- Materialised boards, rebuilt by the scoring run. board = 'w:<week>' | 's:<YYYY-Qn>' | 'all'.
-- Sort: points DESC, exact DESC, tie ASC (weekly: tiebreak distance; season/all: weeks played),
-- at ASC (weekly: entry last changed; season/all: first entry), account_id.
CREATE TABLE IF NOT EXISTS derby_board (
  board       TEXT NOT NULL,
  account_id  TEXT NOT NULL,
  points      INTEGER NOT NULL,
  exact       INTEGER NOT NULL,
  tie         INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  rank        INTEGER,                       -- competition rank among rows not banned and with a handle (hidden
                                             -- ones included; pages subtract them); NULL = banned/no handle
  tied        INTEGER NOT NULL DEFAULT 0,    -- 1 = shares its rank
  PRIMARY KEY (board, account_id)
);
CREATE INDEX IF NOT EXISTS derby_board_order ON derby_board (board, rank, at, account_id);
CREATE INDEX IF NOT EXISTS derby_board_account ON derby_board (account_id);
-- Hidden and banned rows only: the hourly check for members whose ban ended stays a tiny read.
CREATE INDEX IF NOT EXISTS derby_board_unranked ON derby_board (board, account_id) WHERE rank IS NULL;

-- Per-account rate-limit events (never per IP).
CREATE TABLE IF NOT EXISTS derby_rl (
  account_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS derby_rl_idx ON derby_rl (account_id, kind, at);
