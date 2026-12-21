import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { User, Session } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nuxt';
import { supabase } from '~/utils/supabase';
import { reportError, reportMessage } from '~/utils/reportError';

// Auth error codes that point at a problem on our side (captcha keys, email
// sending limits, a disabled provider) rather than a user typo.
const REPORTED_AUTH_CODES = new Set([
  'captcha_failed',
  'over_request_rate_limit',
  'email_provider_disabled',
  'provider_disabled',
  'signup_disabled',
  'unexpected_failure',
]);

// Supabase's per-address cooldown between emails ("For security purposes,
// you can only request this after 14 seconds."). It comes with the same
// code as the project-wide email limit, but it only means this person pressed
// the button again too soon, so it isn't something for us to look at.
const COOLDOWN = /only request this after (\d+) seconds?/i;

/** The seconds left on that cooldown, or null for any other error. */
export function authCooldownSeconds(error: unknown): number | null {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return null;
  const match = COOLDOWN.exec(message);
  return match ? Number(match[1]) : null;
}

/**
 * The project-wide cap on sign-up emails was hit (Supabase answers 429
 * "email rate limit exceeded"). Nothing the person typed is wrong and nothing
 * they do fixes it; sending stays blocked until the hourly window resets.
 */
export function isEmailLimitError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'over_email_send_rate_limit' && authCooldownSeconds(error) === null;
}

// Every retry hits the same limit, so one person pressing "Sign up" a few
// times used to open a fresh error each time. One warning per page load is
// enough to tell us the limit is being reached.
let emailLimitReported = false;

/** Send unexpected auth failures to Sentry; wrong passwords and the like stay out. */
function reportAuthFailure(error: unknown, action: string) {
  if (!error) return;
  if (authCooldownSeconds(error) !== null) return;
  if (isEmailLimitError(error)) {
    if (!emailLimitReported) {
      emailLimitReported = true;
      reportMessage('Sign-up email limit reached', { area: 'auth', extra: { action } });
    }
    return;
  }
  const { status, code } = error as { status?: number; code?: string };
  const unexpected = !status || status >= 500 || (code !== undefined && REPORTED_AUTH_CODES.has(code));
  if (unexpected) reportError(error, { area: 'auth', extra: { action } });
}

/** Tag Sentry events with the Supabase user id only (never the email). */
function setSentryUser(id: string | undefined) {
  try { Sentry.setUser(id ? { id } : null); } catch { /* Sentry disabled */ }
}

/** Supabase auth session. Replaces the React AuthContext. */
export const useAuthStore = defineStore('auth', () => {
  const user = ref<User | null>(null);
  const session = ref<Session | null>(null);
  // In SSR (no window) render logged-out with no loading spinner; on the client
  // start in loading state until the initial getSession() resolves.
  const loading = ref(import.meta.client);

  let started = false;

  /** Wire up the session listener. Call once on the client (auth plugin). */
  function init() {
    if (started || !import.meta.client) return;
    started = true;

    supabase.auth.getSession().then(({ data }) => {
      session.value = data.session;
      user.value = data.session?.user ?? null;
      setSentryUser(user.value?.id);
      loading.value = false;
    });

    supabase.auth.onAuthStateChange((_event, s) => {
      session.value = s;
      user.value = s?.user ?? null;
      setSentryUser(user.value?.id);
      loading.value = false;
    });
  }

  async function signUp(email: string, password: string, captchaToken?: string) {
    try {
      const { error } = await supabase.auth.signUp({
        email,
        password,
        options: captchaToken ? { captchaToken } : undefined,
      });
      reportAuthFailure(error, 'sign-up');
      return { error };
    } catch (error) {
      reportError(error, { area: 'auth', extra: { action: 'sign-up' } });
      return { error: error as Error };
    }
  }

  async function signIn(email: string, password: string, captchaToken?: string) {
    try {
      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
        options: captchaToken ? { captchaToken } : undefined,
      });
      reportAuthFailure(error, 'sign-in');
      return { error };
    } catch (error) {
      reportError(error, { area: 'auth', extra: { action: 'sign-in' } });
      return { error: error as Error };
    }
  }

  async function signInWithGoogle() {
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.origin },
      });
      reportAuthFailure(error, 'google');
      return { error };
    } catch (error) {
      reportError(error, { area: 'auth', extra: { action: 'google' } });
      return { error: error as Error };
    }
  }

  async function signOut() {
    await supabase.auth.signOut();
  }

  return { user, session, loading, init, signUp, signIn, signInWithGoogle, signOut };
});
