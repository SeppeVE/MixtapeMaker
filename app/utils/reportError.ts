// Sends handled failures to Sentry. Sentry only sees errors nobody catches on
// its own, and almost every failure in this app is caught and turned into a
// toast, so without this a broken save or export is invisible to us until a
// user writes in. Never pass emails, titles or user-written text in `extra`.
import * as Sentry from '@sentry/nuxt';

export interface ReportOptions {
  /** Where it happened, e.g. 'mixtape-save'. Shown as the `area` tag in Sentry. */
  area: string;
  extra?: Record<string, unknown>;
  level?: 'error' | 'warning';
}

const EMAIL = /[^\s@<>"'()]+@[^\s@<>"'()]+\.[a-z]{2,}/gi;

/** Removes anything that looks like an email address. */
export function scrubEmails(text: string): string {
  return text.replace(EMAIL, '[email]');
}

/**
 * Errors the app already expects and handles as a normal outcome: a row that
 * isn't there, the browser being offline, the user cancelling a request.
 */
function isExpected(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; name?: unknown };
  if (e.code === 'PGRST116') return true;        // .single() found no row
  if (e.name === 'AbortError') return true;
  return false;
}

/**
 * Supabase hands back plain objects ({ message, code, hint, details }), which
 * Sentry would show as "Object captured as exception". Turn them into real
 * Errors that keep the code, so issues group by what went wrong.
 */
function toError(err: unknown): { error: Error; context: Record<string, unknown> } {
  const context: Record<string, unknown> = {};
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; code?: unknown; hint?: unknown; status?: unknown; statusCode?: unknown; name?: unknown };
    if (e.code !== undefined) context.code = e.code;
    if (e.status !== undefined) context.status = e.status;
    if (e.statusCode !== undefined) context.status = e.statusCode;
    if (typeof e.hint === 'string' && e.hint) context.hint = scrubEmails(e.hint);
    // `details` is left out on purpose: Postgres puts row values there.
  }
  if (err instanceof Error) {
    err.message = scrubEmails(err.message);
    return { error: err, context };
  }
  // DOM events (a FileReader or XHR ProgressEvent, an <img> error) carry no
  // message; name the event so the issue says what failed, not "Unknown error".
  if (typeof Event !== 'undefined' && err instanceof Event) {
    const error = new Error(`${err.constructor?.name || 'Event'} "${err.type}"`);
    error.name = 'EventError';
    const target = err.target as { constructor?: { name?: string } } | null;
    if (target?.constructor?.name) context.eventTarget = target.constructor.name;
    return { error, context };
  }
  const raw = err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
    ? (err as { message: string }).message
    : typeof err === 'string' ? err : 'Unknown error';
  const error = new Error(scrubEmails(raw));
  const code = context.code ?? context.status;
  error.name = code !== undefined ? `SupabaseError ${code}` : 'SupabaseError';
  return { error, context };
}

/**
 * A readable one-line summary for console logs. Logging a Supabase error
 * object as-is prints "[object Object]" in Sentry's console breadcrumbs.
 */
export function describeError(err: unknown): string {
  const { error, context } = toError(err);
  const code = context.code ?? context.status;
  return code !== undefined && !error.name.includes(String(code)) ? `${error.name} ${code}: ${error.message}` : `${error.name}: ${error.message}`;
}

/** Report a caught error to Sentry, unless it's one the app treats as normal. */
export function reportError(err: unknown, { area, extra, level = 'error' }: ReportOptions): void {
  if (isExpected(err)) return;
  try {
    const { error, context } = toError(err);
    Sentry.captureException(error, { level, tags: { area }, extra: { ...context, ...extra } });
  } catch {
    // Reporting must never break the flow it's reporting on.
  }
}

/** Report something that isn't an exception but should be looked at. */
export function reportMessage(message: string, { area, extra, level = 'warning' }: ReportOptions): void {
  try {
    Sentry.captureMessage(scrubEmails(message), { level, tags: { area }, extra });
  } catch { /* never break the caller */ }
}
