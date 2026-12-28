/*
 * ClinicOS — Supabase Connection Configuration
 *
 * Paste your project's URL and Publishable (anon) Key from:
 *   Supabase Dashboard -> Project Settings -> API
 *
 * NEVER put your service_role / secret key in this file!
 * Security is enforced on the database side via Row-Level Security (supabase/schema.sql).
 *
 * Tip: You can also enter these credentials directly inside the app via
 *      "Connect Supabase" (stored in browser localStorage) without editing this file.
 */
window.CLINICOS_SUPABASE_CONFIG = {
  SUPABASE_URL: 'https://vabgvxlvnaswlvsytesk.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_jzxocW7r5NJFKNLKq5MZdg_36RR3Mi2',
  // Set true to require Supabase sign-in before accessing records when configured
  REQUIRE_AUTH_WHEN_CONFIGURED: true,
  // Enable live Postgres Changes subscriptions across all connected devices
  ENABLE_REALTIME: true,
  // Enable Magic Link & email-based password reset (turn true once custom SMTP is configured)
  ENABLE_EMAIL_FLOWS: false,
  // Milliseconds to batch rapid edits before pushing to Supabase
  SYNC_DEBOUNCE_MS: 250,
  // Public landing page & WhatsApp "Book Demo" config
  // Enter your WhatsApp number with country code and NO '+' or spaces (e.g. '919876543210')
  BRAND_NAME: 'ClinicOS',
  WHATSAPP_NUMBER: '919667877732',
  WHATSAPP_DEFAULT_TEXT: 'Hi! I would like to book a free live demo of ClinicOS for my clinic.',
  SUPPORT_EMAIL: ''
};
