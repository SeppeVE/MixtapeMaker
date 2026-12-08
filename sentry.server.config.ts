// Server-side (Nitro) Sentry init. Picked up automatically by
// @sentry/nuxt/module from the project root and injected at the top of the
// server entry (see `sentry.autoInjectServerSentry` in nuxt.config.ts), which
// is what Vercel's serverless runtime needs — there is no `node --import`
// hook to preload it there.
import * as Sentry from '@sentry/nuxt';

const dsn = process.env.SENTRY_DSN || process.env.NUXT_PUBLIC_SENTRY_DSN;

// Last line of defence against PII: strip anything that looks like an email
// address from error messages before an event leaves. Default PII (IP,
// cookies) is already off because sendDefaultPii isn't set.
const EMAIL = /[^\s@<>"'()]+@[^\s@<>"'()]+\.[a-z]{2,}/gi;
function scrubEvent<T extends { message?: string; exception?: { values?: { value?: string }[] } }>(event: T): T {
  if (event.message) event.message = event.message.replace(EMAIL, '[email]');
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = ex.value.replace(EMAIL, '[email]');
  }
  return event;
}

Sentry.init({
  dsn,
  environment: process.env.SENTRY_ENVIRONMENT || process.env.VERCEL_ENV || undefined,
  tracesSampleRate: 0,
  beforeSend: scrubEvent,
  enabled: !!dsn,
});
