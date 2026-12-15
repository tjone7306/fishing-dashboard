// Catch photo limits (docs/SOCIAL-MEDIA.md section 7).
export const MAX_BYTES = 10 * 1024 * 1024;       // per photo, as uploaded
export const MAX_PHOTOS = 300;                    // stored per account (every state except rejected)
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GB per account
export const UPLOAD_LIMITS = Object.freeze([{ n: 10, win: 86400 }, { n: 40, win: 7 * 86400 }]);
export const AWAITING_TTL_MS = 3600e3;            // a created record without its upload is removed after 1 h
export const PENDING_TTL_MS = 15 * 60e3;          // still "Checking" after this = the check died: hold it for a person
export const STRIKE_WINDOW_MS = 90 * 864e5;
export const STRIKES_FOR_BAN = 3;
export const STRIKE_BAN_MS = 30 * 864e5;
export const DEFAULT_REPORT_HOLD = 3;
export const PAGE = 24;
export const SPECIES_MAX = 40;
export const NOTE_MAX = 500;
export const MAX_LENGTH_IN = 120;
export const OLDEST_DAYS = 2 * 366;               // caught_on: at most ~2 years back

export const VISIBILITY = Object.freeze(['private', 'friends', 'public']);
export const STATES = Object.freeze(['awaiting_upload', 'pending', 'approved', 'held', 'rejected']);
