// Analytics config for the paid pages: ONE file, placeholders only. Firebase web API keys and
// PostHog project keys are public by design (they ship to browsers); access is enforced by
// Firestore security rules (create-only on paid_events, see docs/ANALYTICS.md).
export const ANALYTICS_CONFIG = {
  enabled: false,                 // off until Tim fills this in and approves the privacy text
  firebase: {
    projectId: 'FIREBASE_PROJECT_ID_PLACEHOLDER', // likely "b4ufish" (same project as pv.js)
    apiKey: 'FIREBASE_WEB_API_KEY_PLACEHOLDER',
    collection: 'paid_events',
  },
  posthog: {
    host: 'https://us.i.posthog.com',
    projectKey: 'phc_PLACEHOLDER',
  },
  cloudflare: {
    webAnalyticsToken: '',        // CF Web Analytics beacon token; only cross-checks pageviews
  },
  maxEventsPerSession: 50,
  batchSize: 10,
  flushIntervalMs: 5000,
};
