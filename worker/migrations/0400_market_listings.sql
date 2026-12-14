-- b4u.fish gear and boat marketplace (docs/SOCIAL-MARKET.md). Same D1 database as chat (CHAT_DB):
-- handles, blocks and bans are the chat tables (one identity, one block list, one ban list).
-- Apply locally:   npx wrangler d1 migrations apply CHAT_DB --local
-- Production only with Tim's go-ahead (--remote). Account ids are the opaque ACCOUNTS KV ids; no emails here.

CREATE TABLE IF NOT EXISTS market_listings (
  id           TEXT PRIMARY KEY,                    -- ml_<random>
  seller_id    TEXT NOT NULL,
  title        TEXT NOT NULL,
  category     TEXT NOT NULL,
  condition    TEXT NOT NULL,
  price        INTEGER NOT NULL,                    -- whole US dollars, 0 = free
  area         TEXT NOT NULL,                       -- city / area text only, never an address
  region       TEXT NOT NULL,
  lake         TEXT,                                -- optional lake key
  description  TEXT NOT NULL DEFAULT '',
  photos       TEXT NOT NULL DEFAULT '[]',          -- JSON array of photo ids (photo provider, C3)
  search       TEXT NOT NULL DEFAULT '',            -- lower-case title + description for text search
  status       TEXT NOT NULL,                       -- active | pending | sold | removed | expired | taken_down
  mod_note     TEXT,                                -- why it is in review / taken down
  renewals     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  listed_at    INTEGER NOT NULL,                    -- create or renew (sort key for "Newest")
  updated_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  ended_at     INTEGER                              -- when it stopped being live (sold, removed, expired, taken down)
);
CREATE INDEX IF NOT EXISTS market_listings_browse ON market_listings (status, expires_at, listed_at);
CREATE INDEX IF NOT EXISTS market_listings_cat ON market_listings (category, status, listed_at);
CREATE INDEX IF NOT EXISTS market_listings_region ON market_listings (region, status, listed_at);
CREATE INDEX IF NOT EXISTS market_listings_lake ON market_listings (lake, status, listed_at);
CREATE INDEX IF NOT EXISTS market_listings_price ON market_listings (status, price);
CREATE INDEX IF NOT EXISTS market_listings_seller ON market_listings (seller_id, status);
CREATE INDEX IF NOT EXISTS market_listings_created ON market_listings (seller_id, created_at);
CREATE INDEX IF NOT EXISTS market_listings_ended ON market_listings (status, ended_at);

CREATE TABLE IF NOT EXISTS market_terms (
  account_id   TEXT PRIMARY KEY,
  accepted_at  INTEGER NOT NULL,                    -- marketplace rules accepted (ms)
  adult        INTEGER NOT NULL DEFAULT 0           -- 18+ self-attested
);

CREATE TABLE IF NOT EXISTS market_reports (
  id           TEXT PRIMARY KEY,                    -- mr_<random>
  reporter_id  TEXT NOT NULL,
  listing_id   TEXT NOT NULL,
  seller_id    TEXT NOT NULL,
  reason       TEXT NOT NULL,
  note         TEXT,
  snapshot     TEXT NOT NULL,                       -- JSON: the listing text at report time
  status       TEXT NOT NULL DEFAULT 'open',        -- open | closed
  created_at   INTEGER NOT NULL,
  UNIQUE (reporter_id, listing_id)
);
CREATE INDEX IF NOT EXISTS market_reports_status ON market_reports (status, created_at);
CREATE INDEX IF NOT EXISTS market_reports_listing ON market_reports (listing_id);
CREATE INDEX IF NOT EXISTS market_reports_reporter ON market_reports (reporter_id, created_at);

-- Rate-limit events for kinds without a table of their own (edits, renewals, status changes).
CREATE TABLE IF NOT EXISTS market_rl (
  account_id   TEXT NOT NULL,
  kind         TEXT NOT NULL,
  at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS market_rl_idx ON market_rl (account_id, kind, at);
