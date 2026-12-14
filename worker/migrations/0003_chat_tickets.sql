-- WebSocket tickets are single use (phase A3): the first /chat/ws upgrade records the ticket's nonce here;
-- a replay of the same ticket (it travels in the URL) is refused. Rows expire with the ticket (60 s) and
-- the hourly chat cron deletes them.
CREATE TABLE IF NOT EXISTS chat_ticket_uses (
  n    TEXT PRIMARY KEY,
  exp  INTEGER NOT NULL      -- ms
);
