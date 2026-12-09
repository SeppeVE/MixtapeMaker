import { supabase } from './supabase';
import { useAuthStore } from '~/stores/auth';

export type AnonCreationKind = 'mixtape' | 'jcard';

// Ids this browser has already counted, so a mixtape or J-card made while
// signed out is counted once, not on every save. Capped so it can't grow
// without bound; an id old enough to fall off is long past its first save.
const COUNTED_KEY = 'mm-anon-counted';
const MAX_REMEMBERED = 500;

function loadCounted(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(COUNTED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Bump the anonymous per-day counter behind the admin panel's "signed out"
 * stats (count_anon_creation() in SUPABASE_SETUP.md, Step 3f part 10). Sends
 * only the kind: no id, no user, no device info. No-op when signed in (or
 * while the session is still being restored), on the server, or for an id
 * this browser already counted. Never throws: a stat must not break the editor.
 */
export function countSignedOutCreation(kind: AnonCreationKind, id: string): void {
  if (!import.meta.client) return;
  const auth = useAuthStore();
  if (auth.user || auth.loading) return;
  const key = `${kind}:${id}`;
  const counted = loadCounted();
  if (counted.includes(key)) return;
  try {
    localStorage.setItem(COUNTED_KEY, JSON.stringify([...counted, key].slice(-MAX_REMEMBERED)));
  } catch {
    // Can't remember it (storage full or blocked), so don't count it either:
    // otherwise every later save would count again.
    return;
  }
  supabase
    .rpc('count_anon_creation', { what: kind })
    .then(({ error }) => { if (error) console.debug('anon count dropped:', error.message); }, () => {});
}
