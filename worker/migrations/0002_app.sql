-- App accounts (src/app/, docs/chat-api.md section 14). Same D1 database as chat (CHAT_DB): the app flag
-- SOCIAL_APP_ACCOUNTS only goes on together with SOCIAL_CHAT. D1 (one primary) gives the ATOMIC counters
-- that KV can't: sign-in limits, code attempts and Sign in with Apple nonce replay must hold under parallel
-- requests from many networks. No emails and no IP addresses are stored here (keys are HMACs).

-- Pending 6-digit email codes: one per account id (HMAC of the email); `hash` is an HMAC of the code.
CREATE TABLE IF NOT EXISTS app_codes (
  account_id  TEXT PRIMARY KEY,
  hash        TEXT NOT NULL,
  tries       INTEGER NOT NULL DEFAULT 0,
  exp         INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Fixed-window counters for the app sign-in limits. k = "<what>:<HMAC'd email id or HMAC'd network>".
CREATE TABLE IF NOT EXISTS app_counters (
  k     TEXT NOT NULL,
  slot  INTEGER NOT NULL,
  n     INTEGER NOT NULL,
  PRIMARY KEY (k, slot)
);
CREATE INDEX IF NOT EXISTS app_counters_slot ON app_counters (slot);

-- Used Sign in with Apple nonces (SHA-256 hex from the identity token), kept until the token expires.
CREATE TABLE IF NOT EXISTS app_nonces (
  nonce  TEXT PRIMARY KEY,
  exp    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS app_nonces_exp ON app_nonces (exp);
