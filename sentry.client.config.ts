// Browser-side Sentry init. Picked up automatically by @sentry/nuxt/module
// from the project root. The DSN is public (it only identifies the project),
// so it comes from runtimeConfig.public → NUXT_PUBLIC_SENTRY_DSN.
import * as Sentry from '@sentry/nuxt';
import { useRuntimeConfig } from '#imports';

const config = useRuntimeConfig();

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

// A JS chunk from an older deploy that no longer exists. Nuxt reloads the
// page when this happens (see app/plugins/chunk-recovery.client.ts), so it
// is only noise when that reload is under way.
const CHUNK_ERROR = /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS/i;
function isRecoveredChunkError(event: { exception?: { values?: { value?: string }[] } }): boolean {
  if (typeof window === 'undefined' || !(window as { __mmChunkReload?: boolean }).__mmChunkReload) return false;
  return (event.exception?.values ?? []).some((ex) => CHUNK_ERROR.test(ex.value ?? ''));
}

Sentry.init({
  dsn: config.public.sentry.dsn,
  environment: config.public.sentry.environment || undefined,

  integrations: [
    // Session Replay: a DOM recording of what the user saw around an error.
    // Text is masked and images/media are blocked before anything leaves the
    // browser, so mixtape titles, J-card text, emails and cover art never
    // reach Sentry — only layout, clicks and navigation do.
    Sentry.replayIntegration({
      maskAllText: true,
      blockAllMedia: true,
    }),
  ],

  // No performance tracing yet; bump this once we want it.
  tracesSampleRate: 0,
  beforeSend: (event) => (isRecoveredChunkError(event) ? null : scrubEvent(event)),

  // Replay sampling. Every session that hits an error is recorded (the
  // buffer holds the last ~60s before the error), plus a 10% sample of
  // ordinary sessions so we can also see how people use the editor.
  replaysSessionSampleRate: 0.1,
  replaysOnErrorSampleRate: 1.0,

  // Don't spam Sentry from local dev unless a DSN is explicitly set.
  enabled: !!config.public.sentry.dsn,
});
