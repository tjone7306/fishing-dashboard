// Worker settings for the LOCAL end-to-end runs (mock target). Not secrets: made-up test-shaped
// values that only ever reach the local mock on 127.0.0.1. Never use these anywhere else.
export const E2E_TEST_ENV = {
  HMAC_SECRET: 'e2e-local-hmac-secret-not-real',
  STRIPE_SECRET_KEY: 'sk_test_e2e_local_mock_only',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_e2e_local_mock_only',
  STRIPE_PRICE_ID: 'price_test_mock',
  STRIPE_API_VERSION: '2025-03-31.basil',
  RESEND_API_KEY: 're_test_e2e_local_mock_only',
  TURNSTILE_SECRET_KEY: 'turnstile_test_e2e_local_mock_only',
  SITE_ORIGIN: 'https://b4u.fish',
  ALLOWED_ORIGINS: 'https://b4u.fish',
  WORKER_ORIGIN: 'http://127.0.0.1',
  EMAIL_FROM: 'Before You Fish <pass@b4u.fish>',
  E2E_TEST_CLOCK: 'true',
};
