import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { User, Session } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nuxt';
import { supabase } from '~/utils/supabase';
import { reportError } from '~/utils/reportError';

// Auth error codes that point at a problem on our side (captcha keys, email
// sending limits, a disabled provider) rather than a user typo.
const REPORTED_AUTH_CODES = new Set([
  'captcha_failed',
  'over_email_send_rate_limit',
  'over_request_rate_limit',
  'email_provider_disabled',
  'provider_disabled',
  'signup_disabled',
  'unexpected_failure',
]);

/** Send unexpected auth failures to Sentry; wrong passwords and the like stay out. */
function reportAuthFailure(error: unknown, action: string) {
  if (!error) return;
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
