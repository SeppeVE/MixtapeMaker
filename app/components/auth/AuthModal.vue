<script setup lang="ts">
import { reportError } from '~/utils/reportError';
import { ref, useTemplateRef } from 'vue';
import { useRuntimeConfig } from '#app';
import { useUiStore } from '~/stores/ui';
import { useAuthStore, authCooldownSeconds, isEmailLimitError } from '~/stores/auth';
import { trackEvent } from '~/utils/analytics';
import TurnstileWidget from '~/components/auth/TurnstileWidget.vue';
import { checkSignupEmail } from '~/utils/emailValidation';

// Self-contained: driven by the ui store (open state) + auth store (actions).
const ui = useUiStore();
const auth = useAuthStore();

const captchaRequired = !!useRuntimeConfig().public.turnstileSiteKey;
const turnstile = useTemplateRef<InstanceType<typeof TurnstileWidget>>('turnstile');
const captchaToken = ref('');

const isSignUp = ref(false);
const email = ref('');
const password = ref('');
const error = ref<string | null>(null);
const loading = ref(false);
const success = ref(false);
// "Did you mean ...?" for a likely-mistyped domain. `typoAccepted` holds the
// exact address the user chose to keep anyway, so the second submit goes through.
const suggestion = ref<string | null>(null);
const typoAccepted = ref<string | null>(null);

function reset() {
  email.value = '';
  suggestion.value = null;
  typoAccepted.value = null;
  password.value = '';
  error.value = null;
  success.value = false;
  captchaToken.value = '';
}

function close() {
  reset();
  ui.closeAuth();
}

function useSuggestion() {
  if (suggestion.value) email.value = suggestion.value;
  suggestion.value = null;
}

function keepTypedEmail() {
  typoAccepted.value = email.value.trim().toLowerCase();
  suggestion.value = null;
}

async function handleSubmit() {
  error.value = null;
  success.value = false;
  suggestion.value = null;

  // Sign-up sends a confirmation email, and every one sent to a dead address
  // bounces. Catch malformed / fake / mistyped addresses before that happens.
  if (isSignUp.value) {
    const check = checkSignupEmail(email.value);
    if (check.error) {
      error.value = check.error;
      return;
    }
    if (check.suggestion && typoAccepted.value !== check.email) {
      suggestion.value = check.suggestion;
      return;
    }
    email.value = check.email;
  } else {
    email.value = email.value.trim();
  }

  loading.value = true;

  if (captchaRequired && !captchaToken.value) {
    error.value = 'Please complete the captcha.';
    loading.value = false;
    return;
  }

  try {
    const { error: err } = isSignUp.value
      ? await auth.signUp(email.value, password.value, captchaToken.value || undefined)
      : await auth.signIn(email.value, password.value, captchaToken.value || undefined);
    if (err) {
      const wait = authCooldownSeconds(err);
      error.value = wait !== null
        ? `Please wait ${wait} second${wait === 1 ? '' : 's'} before trying again.`
        : isEmailLimitError(err)
          ? "We can't send confirmation emails right now because a lot of people signed up in the last hour. Please try again later, or continue with Google."
          : err.message;
    } else if (isSignUp.value) {
      trackEvent('signed_up');
      success.value = true;
      email.value = '';
      password.value = '';
      isSignUp.value = false;
    } else {
      trackEvent('signed_in', { method: 'email' });
      close();
    }
  } catch (err) {
    reportError(err, { area: 'auth', extra: { action: isSignUp.value ? 'sign-up' : 'sign-in' } });
    error.value = 'An unexpected error occurred';
  } finally {
    loading.value = false;
    // Turnstile tokens are single-use — always get a fresh one for the next attempt.
    captchaToken.value = '';
    turnstile.value?.reset();
  }
}

async function handleGoogleSignIn() {
  error.value = null;
  loading.value = true;
  try {
    const { error: err } = await auth.signInWithGoogle();
    if (err) {
      error.value = err.message;
      loading.value = false;
    } else {
      // Fired before the redirect; Google can't tell us new vs returning here.
      trackEvent('signed_in', { method: 'google' });
    }
    // On success the browser redirects, so no need to close.
  } catch (err) {
    reportError(err, { area: 'auth', extra: { action: 'google' } });
    error.value = 'An unexpected error occurred';
    loading.value = false;
  }
}
</script>

<template>
  <div v-if="ui.isAuthModalOpen" class="modal-overlay" @click="close">
    <div class="modal-content" @click.stop>
      <button class="modal-close" @click="close">×</button>

      <h2>{{ isSignUp ? 'Create Account' : 'Sign In' }}</h2>

      <p v-if="ui.authContext" class="auth-context">{{ ui.authContext }}</p>

      <div v-if="success" class="success-message">
        Account created! Please check your email to verify your account, then sign in.
      </div>

      <div v-if="error" class="error-message">{{ error }}</div>

      <div v-if="suggestion" class="suggestion-message">
        Did you mean <strong>{{ suggestion }}</strong>?
        <div class="suggestion-actions">
          <button type="button" @click="useSuggestion">Yes, use that</button>
          <button type="button" @click="keepTypedEmail">No, keep {{ email.trim() }}</button>
        </div>
      </div>

      <button type="button" class="google-button" :disabled="loading" @click="handleGoogleSignIn">
        <svg class="google-icon" viewBox="0 0 24 24">
          <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
          <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
          <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
          <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
        </svg>
        Continue with Google
      </button>

      <div class="divider"><span>or</span></div>

      <form @submit.prevent="handleSubmit">
        <div class="form-group">
          <label for="email">Email</label>
          <input
            id="email"
            v-model="email"
            type="email"
            autocomplete="email"
            autocapitalize="off"
            spellcheck="false"
            required
            :disabled="loading"
            @input="suggestion = null"
          />
        </div>

        <div class="form-group">
          <label for="password">Password</label>
          <input id="password" v-model="password" type="password" required :minlength="6" :disabled="loading" />
          <small v-if="isSignUp">Password must be at least 6 characters</small>
        </div>

        <TurnstileWidget
          ref="turnstile"
          class="form-group"
          @verify="(token) => (captchaToken = token)"
          @expire="captchaToken = ''"
          @error="captchaToken = ''"
        />

        <button type="submit" class="submit-button" :disabled="loading || (captchaRequired && !captchaToken)">
          {{ loading ? 'Loading...' : isSignUp ? 'Sign Up' : 'Sign In' }}
        </button>
      </form>

      <p class="auth-privacy">
        By continuing you agree to how we handle your data, described in the
        <NuxtLink to="/privacy" @click="ui.closeAuth()">privacy policy</NuxtLink>.
      </p>

      <div class="auth-toggle">
        <template v-if="isSignUp">
          Already have an account? <button @click="isSignUp = false">Sign In</button>
        </template>
        <template v-else>
          Don't have an account? <button @click="isSignUp = true">Sign Up</button>
        </template>
      </div>
    </div>
  </div>
</template>
