-- b4u.fish catch photos (docs/SOCIAL-MEDIA.md). Same D1 database as chat (CHAT_DB): handles, blocks,
-- bans and reports are shared. Apply with the chat migrations; production only with Tim's go-ahead.
-- No emails, no locations, no file names are stored here. Image bytes live in R2 (binding MEDIA).

CREATE TABLE IF NOT EXISTS media_photos (
  id            TEXT PRIMARY KEY,                    -- ph_<random>
  owner_id      TEXT NOT NULL,                       -- opaque account id
  lake          TEXT NOT NULL,                       -- lake key (pleasant, saguaro, ...)
  species       TEXT,
  length_in     REAL,
  caught_on     TEXT,                                -- YYYY-MM-DD (Arizona), optional
  visibility    TEXT NOT NULL DEFAULT 'private',     -- private | friends | public
  keep_location INTEGER NOT NULL DEFAULT 0,          -- 1 = owner chose to keep the file's metadata
  state         TEXT NOT NULL DEFAULT 'awaiting_upload', -- awaiting_upload | pending | approved | held | rejected
  mod_note      TEXT,                                -- category names / pass results only
  urgent        INTEGER NOT NULL DEFAULT 0,          -- 1 = possible sexual/minors: hidden from everyone, kept for review
  r2_key        TEXT,                                -- p/<id>; NULL until uploaded and after rejection
  mime          TEXT,
  bytes         INTEGER NOT NULL DEFAULT 0,
  report_count  INTEGER NOT NULL DEFAULT 0,          -- distinct reporters
  appeal_note   TEXT,
  appeal_at     INTEGER,
  appeal_done   INTEGER NOT NULL DEFAULT 0,          -- 1 = an admin decided after the appeal (leaves the queue)
  created_at    INTEGER NOT NULL,
  uploaded_at   INTEGER,
  decided_at    INTEGER                              -- last moderation decision (gallery order)
);
CREATE INDEX IF NOT EXISTS media_photos_owner ON media_photos (owner_id, created_at);
CREATE INDEX IF NOT EXISTS media_photos_gallery ON media_photos (lake, state, visibility, decided_at);
CREATE INDEX IF NOT EXISTS media_photos_queue ON media_photos (state, created_at);

CREATE TABLE IF NOT EXISTS media_strikes (
  account_id  TEXT NOT NULL,
  photo_id    TEXT NOT NULL,
  at          INTEGER NOT NULL,
  PRIMARY KEY (account_id, photo_id)
);

CREATE TABLE IF NOT EXISTS media_bans (
  account_id  TEXT PRIMARY KEY,
  reason      TEXT,
  until       INTEGER,                               -- ms; NULL = permanent
  created_at  INTEGER NOT NULL
);

-- Upload counters (deleting a photo doesn't refund the day's quota) and report de-duplication.
CREATE TABLE IF NOT EXISTS media_rl (
  account_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_rl_idx ON media_rl (account_id, kind, at);
