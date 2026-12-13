-- b4u.fish 1:1 chat (docs/chat-api.md). D1 database bound as CHAT_DB.
-- Apply locally:   npx wrangler d1 migrations apply CHAT_DB --local
-- Production only with Tim's go-ahead (create the database first, then --remote).
-- Account ids are the existing opaque HMAC ids from ACCOUNTS KV. No emails are stored here.

CREATE TABLE IF NOT EXISTS chat_handles (
  account_id  TEXT PRIMARY KEY,
  name        TEXT NOT NULL,              -- screen name as shown ("Tim")
  name_key    TEXT NOT NULL,              -- lower-case name for lookups ("tim")
  disc        TEXT NOT NULL,              -- 4-digit discriminator ("4821")
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (name_key, disc)
);

CREATE TABLE IF NOT EXISTS chat_settings (
  account_id       TEXT PRIMARY KEY,
  who_can_message  TEXT NOT NULL DEFAULT 'anyone',   -- anyone | replied | nobody
  age_confirmed_at INTEGER,                          -- 13+ self-attested (ms), NULL = not yet
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_threads (
  id              TEXT PRIMARY KEY,                  -- th_<20 random chars>
  a_id            TEXT NOT NULL,                     -- the two members, a_id < b_id
  b_id            TEXT NOT NULL,
  listing_key     TEXT NOT NULL DEFAULT '',          -- '' = plain DM; later: marketplace listing id
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  last_message_at INTEGER,                           -- newest delivered (state 'sent') message
  a_last_read     INTEGER NOT NULL DEFAULT 0,        -- read marks (message ids)
  b_last_read     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (a_id, b_id, listing_key)
);
CREATE INDEX IF NOT EXISTS chat_threads_a ON chat_threads (a_id, last_message_at);
CREATE INDEX IF NOT EXISTS chat_threads_b ON chat_threads (b_id, last_message_at);
CREATE INDEX IF NOT EXISTS chat_threads_creator ON chat_threads (created_by, created_at);

CREATE TABLE IF NOT EXISTS chat_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   TEXT NOT NULL,
  sender_id   TEXT NOT NULL,
  body        TEXT NOT NULL,
  client_id   TEXT,
  state       TEXT NOT NULL DEFAULT 'sent',          -- sent | held | removed
  mod_note    TEXT,                                  -- why it was held (category names only)
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_thread ON chat_messages (thread_id, id);
CREATE INDEX IF NOT EXISTS chat_messages_sender ON chat_messages (sender_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_client ON chat_messages (thread_id, sender_id, client_id);

CREATE TABLE IF NOT EXISTS chat_blocks (
  blocker_id  TEXT NOT NULL,
  blocked_id  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS chat_blocks_blocked ON chat_blocks (blocked_id);

CREATE TABLE IF NOT EXISTS chat_reports (
  id           TEXT PRIMARY KEY,                     -- rp_<random>
  reporter_id  TEXT NOT NULL,
  reported_id  TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  message_id   INTEGER,
  reason       TEXT NOT NULL,
  note         TEXT,
  snapshot     TEXT NOT NULL,                        -- JSON: the reported message(s), for review
  status       TEXT NOT NULL DEFAULT 'open',         -- open | closed
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_reports_status ON chat_reports (status, created_at);
CREATE INDEX IF NOT EXISTS chat_reports_reporter ON chat_reports (reporter_id, created_at);

CREATE TABLE IF NOT EXISTS chat_bans (
  account_id  TEXT PRIMARY KEY,
  reason      TEXT,
  until       INTEGER,                               -- ms; NULL = permanent
  created_at  INTEGER NOT NULL
);

-- Small per-account counters for limits that have no table of their own (lookups, tickets).
CREATE TABLE IF NOT EXISTS chat_rl (
  account_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_rl_idx ON chat_rl (account_id, kind, at);
