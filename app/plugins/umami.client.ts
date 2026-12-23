import { defineNuxtPlugin, useRuntimeConfig, useHead } from '#app';

// Self-hosted Umami analytics, running alongside Vercel Analytics. Only loads
// when both env vars are set, so local dev and unconfigured previews stay
// untracked. Umami follows client-side route changes on its own.
// data-session-storage="tab" keeps Umami's session token in sessionStorage so a
// reload stays the same session for visitors whose IP rotates per request
// (school/company web filters); it is gone when the tab closes.
export default defineNuxtPlugin(() => {
  const { scriptUrl, websiteId } = useRuntimeConfig().public.umami;
  if (!scriptUrl || !websiteId) return;

  useHead({
    script: [
      {
        src: scriptUrl,
        defer: true,
        'data-website-id': websiteId,
        'data-session-storage': 'tab',
      },
    ],
  });
});
