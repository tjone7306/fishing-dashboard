// Chat limits (docs/chat-api.md sections 4 and 10). Per account, counted in D1, never per IP.
export const MAX_BODY = 1000;           // characters (code points) per message
export const MAX_NOTE = 500;            // report note
export const PAGE_DEFAULT = 50, PAGE_MAX = 100;
export const THREADS_DEFAULT = 30, THREADS_MAX = 50;
export const SNAPSHOT_MESSAGES = 20;    // messages copied into a report
export const REPORT_KEEP_DAYS = 90;
export const TICKET_TTL_SEC = 60;

/** {n} events per {win} seconds. */
export const LIMITS = Object.freeze({
  msg: [{ n: 20, win: 60 }, { n: 300, win: 86400 }],
  thread: [{ n: 10, win: 3600 }, { n: 30, win: 86400 }],
  lookup: [{ n: 60, win: 3600 }],
  report: [{ n: 20, win: 86400 }],
  ticket: [{ n: 60, win: 3600 }],
  settings: [{ n: 10, win: 3600 }],       // who-can-message changes (each one notifies every open thread)
});

export const REPORT_REASONS = Object.freeze(['spam', 'harassment', 'hate', 'sexual', 'scam', 'underage', 'other']);
export const WHO_CAN_MESSAGE = Object.freeze(['anyone', 'replied', 'nobody']);
