// Sends handled server failures to Sentry. The Nitro integration only sees
// errors that escape a handler as a 5xx, so anything we catch and turn into a
// friendly response (like a failed Spotify export inside a 200) needs this to
// be noticed at all. Never pass emails, tokens or user-written text in `extra`.
import * as Sentry from '@sentry/nuxt';

interface ReportOptions {
  /** Where it happened, e.g. 'spotify-export'. Shown as the `area` tag. */
  area: string;
  extra?: Record<string, unknown>;
  level?: 'error' | 'warning';
}

/** Report a caught error. */
export function reportServerError(err: unknown, { area, extra, level = 'error' }: ReportOptions): void {
  const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : JSON.stringify(err));
  Sentry.captureException(error, { level, tags: { area }, extra });
}

/** Report something that isn't an exception but needs a human, e.g. a config warning. */
export function reportServerMessage(message: string, { area, extra, level = 'warning' }: ReportOptions): void {
  Sentry.captureMessage(message, { level, tags: { area }, extra });
}

/**
 * Serverless functions can freeze as soon as the response is sent, so wait
 * (briefly) for queued events to go out. Harmless when Sentry is disabled.
 */
export async function flushSentry(): Promise<void> {
  await Sentry.flush(2000).catch(() => undefined);
}
