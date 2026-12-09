import { defineNuxtPlugin, reloadNuxtApp, useRuntimeConfig } from '#app';
import type { Router } from 'vue-router';
import { joinURL } from 'ufo';

// After a deploy, the old build's JS chunks are gone from Vercel. A tab that
// was opened before the deploy then fails to load the next page's chunk
// ("Importing a module script failed" on Safari, "Failed to fetch
// dynamically imported module" on Chrome).
//
// Nuxt already recovers from that by reloading the page at the target route,
// but only after the import has failed, and the failure still reached Sentry.
// Two changes here:
//  1. When Nuxt's build check says a new deploy is live, the next page change
//     becomes a full page load right away, so the old chunk is never fetched.
//  2. When a chunk does fail, a flag tells sentry.client.config.ts to drop
//     that error, because Nuxt is reloading the page and the user just sees
//     the new version.
declare global {
  interface Window { __mmChunkReload?: boolean }
}

export default defineNuxtPlugin((nuxtApp) => {
  const router = nuxtApp.$router as Router;
  const baseURL = useRuntimeConfig().app.baseURL;

  nuxtApp.hook('app:chunkError', () => {
    window.__mmChunkReload = true;
  });

  nuxtApp.hook('app:manifest:update', () => {
    // Registered after the unsaved-changes guard, so a navigation the user
    // cancels in that dialog never gets here.
    router.beforeEach((to, from) => {
      if (to.path === from.path) return true;
      reloadNuxtApp({ path: joinURL(baseURL, to.fullPath), persistState: true });
      return false;
    });
  });
});
