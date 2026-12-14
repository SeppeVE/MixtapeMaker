import { defineStore, skipHydrate } from 'pinia';
import { ref, watch } from 'vue';
import { navigateTo } from '#app';
import type { Mixtape, CassetteLength, JCard } from '~/types';
import { useUiStore } from '~/stores/ui';
import { useAuthStore } from '~/stores/auth';
import { trackEvent } from '~/utils/analytics';
import { generateId } from '~/utils/timeUtils';
import { DEFAULT_MIXTAPE_TITLE, isMixtapeUntitled } from '~/utils/mixtapeTitle';
import { findProfanity, PROFANITY_MESSAGE } from '~/utils/profanity';
import { isMixtapeInCloud } from '~/utils/cloudId';
import {
  saveMixtape,
  toggleMixtapePublic,
  enableMixtapeShare,
  disableMixtapeShare,
} from '~/utils/database';
import {
  loadMixtapeFromLocal,
  saveMixtapeToLocal,
  loadActiveCardFromLocal,
  saveActiveCardToLocal,
  loadMixtapeDirtyFromLocal,
  saveMixtapeDirtyToLocal,
} from '~/utils/localStorage';
import { reportError, describeError } from '~/utils/reportError';

// Content fingerprint used to detect whether a copy is still an exact duplicate
// of its source (e.g. add-then-remove-again should not "unlock" it).
function contentSignature(m: Mixtape): string {
  return JSON.stringify({
    title: m.title,
    dedicatedTo: m.dedicatedTo ?? '',
    cassetteLength: m.cassetteLength,
    sideA: m.sideA.map((s) => s.id),
    sideB: m.sideB.map((s) => s.id),
  });
}

function blankMixtape(): Mixtape {
  return {
    id: generateId(),
    title: DEFAULT_MIXTAPE_TITLE,
    cassetteLength: 90 as CassetteLength,
    sideA: [],
    sideB: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    isPublic: false,
    isCopy: false,
  };
}

// Public tapes show up on Explore for everyone, so their user-written text
// (not the Spotify track names) has to pass the profanity check. Returns the
// offending field label, or null when clean.
function publicProfanity(m: Mixtape): string | null {
  return findProfanity({ 'mixtape title': m.title, 'dedication': m.dedicatedTo });
}

/** Current working mixtape + active designer card. Replaces useAppMixtapeState. */
export const useMixtapeStore = defineStore('mixtape', () => {
  const ui = useUiStore();
  const auth = useAuthStore();

  const mixtape = ref<Mixtape>(blankMixtape());
  const activeCard = ref<JCard | null>(null);
  const isSaving = ref(false);
  // True while the draft has edits the cloud hasn't seen. Persisted so a
  // reload doesn't silently forget that a tape was never saved.
  const dirty = ref(false);

  // Signature of the untouched copy, captured whenever the current mixtape is
  // (or becomes) an unedited copy. Null once it's not tracking a copy at all.
  let copySignature: string | null = null;
  function trackCopySignature(m: Mixtape) {
    copySignature = m.isCopy ? contentSignature(m) : null;
  }
  trackCopySignature(mixtape.value);

  // Signature of the tape as the cloud last saw it, so an edit that's undone by
  // hand (or a no-op re-send of the same songs) leaves the tape clean. Null for
  // a tape the cloud doesn't have, or after a reload, when only the persisted
  // dirty flag is known.
  let cloudSignature: string | null = null;

  // Client-only: hydrate from localStorage and persist on change.
  if (import.meta.client) {
    const stored = loadMixtapeFromLocal();
    if (stored) mixtape.value = stored;
    trackCopySignature(mixtape.value);
    activeCard.value = loadActiveCardFromLocal();
    dirty.value = loadMixtapeDirtyFromLocal();
    watch(mixtape, (v) => saveMixtapeToLocal(v), { deep: true });
    watch(activeCard, (v) => saveActiveCardToLocal(v), { deep: true });
    watch(dirty, (v) => saveMixtapeDirtyToLocal(v));
  }

  // Worth warning about: unsaved edits on a tape that actually has content.
  function hasUnsavedChanges(): boolean {
    const m = mixtape.value;
    return dirty.value && (m.sideA.length > 0 || m.sideB.length > 0 || !isMixtapeUntitled(m.title));
  }

  // Apply a content patch and, if the current mixtape started as an unedited
  // copy, re-derive isCopy from whether it still matches the original content
  // (so add-then-remove, or any edit reverted by hand, stays flagged as a copy).
  function updateMixtape(patch: Partial<Mixtape>) {
    // Clicking into the title or dedication and back out re-sends the same
    // value; that's not an edit, so it mustn't mark the tape unsaved.
    const current = mixtape.value;
    if ((Object.keys(patch) as (keyof Mixtape)[]).every((k) => patch[k] === current[k])) return;
    const next: Mixtape = { ...mixtape.value, ...patch, updatedAt: new Date().toISOString() };
    if (copySignature !== null) next.isCopy = contentSignature(next) === copySignature;
    mixtape.value = next;
    dirty.value = cloudSignature === null || contentSignature(next) !== cloudSignature;
  }

  // Returns whether the mixtape was actually saved, so callers can react to a
  // blocked or failed attempt (e.g. prompt the user to fix the title).
  async function save(): Promise<boolean> {
    if (!auth.user) {
      ui.openAuth();
      return false;
    }
    if (isMixtapeUntitled(mixtape.value.title)) {
      ui.showToast('Give your mixtape a name before saving to the cloud', 'error');
      return false;
    }
    // An already-public tape can't be renamed into something profane.
    const profane = mixtape.value.isPublic ? publicProfanity(mixtape.value) : null;
    if (profane) {
      ui.showToast(PROFANITY_MESSAGE(profane), 'error');
      return false;
    }
    isSaving.value = true;
    try {
      const sent = mixtape.value;
      const firstSave = !isMixtapeInCloud(sent);
      const saved = await saveMixtape(sent, auth.user.id);
      trackEvent('mixtape_saved', { first: firstSave });
      if (mixtape.value === sent) {
        mixtape.value = saved;
        trackCopySignature(mixtape.value);
        cloudSignature = contentSignature(saved);
        dirty.value = false;
      } else if (mixtape.value.id === sent.id) {
        // Edited while the save was in flight: keep those edits (they're not
        // in the cloud yet, so the tape stays unsaved) but adopt the cloud id,
        // so the next save updates this row instead of starting another.
        mixtape.value = { ...mixtape.value, id: saved.id, userId: saved.userId };
        cloudSignature = contentSignature(sent);
      }
      // Otherwise another tape was opened meanwhile; leave it alone.
      ui.showToast('Mixtape saved to cloud', 'success');
      return true;
    } catch (err) {
      console.error('Save failed:', describeError(err));
      reportError(err, { area: 'mixtape-save' });
      ui.showToast('Failed to save mixtape', 'error');
      return false;
    } finally {
      isSaving.value = false;
    }
  }

  function newMixtape() {
    mixtape.value = blankMixtape();
    trackCopySignature(mixtape.value);
    cloudSignature = null;
    dirty.value = false;
    navigateTo('/mixtape');
    ui.showToast('New mixtape created', 'success');
  }

  function loadMixtape(loaded: Mixtape) {
    mixtape.value = loaded;
    trackCopySignature(mixtape.value);
    // A cloud tape starts clean, even an unedited copy saved from Explore (its
    // isCopy flag only means "matches its source", not "unsaved") or an older
    // tape that still has a pre-UUID id. A local draft, including a fresh copy
    // that hasn't been saved yet, isn't in the cloud, so it starts unsaved.
    const inCloud = isMixtapeInCloud(loaded);
    cloudSignature = inCloud ? contentSignature(loaded) : null;
    dirty.value = !inCloud;
    navigateTo('/mixtape');
    ui.showToast('Mixtape loaded', 'success');
  }

  // Returns whether the change went through, so callers with an optimistic
  // UI can roll back when it's refused (profanity) or fails.
  async function togglePublic(tape: Mixtape, makePublic: boolean): Promise<boolean> {
    const profane = makePublic ? publicProfanity(tape) : null;
    if (profane) {
      ui.showToast(PROFANITY_MESSAGE(profane), 'error');
      return false;
    }
    try {
      await toggleMixtapePublic(tape.id, makePublic);
      if (mixtape.value.id === tape.id) mixtape.value = { ...mixtape.value, isPublic: makePublic };
      if (makePublic) {
        trackEvent('mixtape_made_public');
        // Going public is a share: hand over the explore link right away.
        ui.openSuccessModal({
          title: 'Mixtape is now public',
          trigger: 'share',
          link: { url: `${window.location.origin}/explore/${tape.id}`, openLabel: 'Open public page' },
          note: 'It now shows up on the Explore page. Anyone with this link can view it.',
          fallbackToast: 'Mixtape is now public',
        });
      } else {
        ui.showToast('Mixtape is now private', 'success');
      }
      return true;
    } catch (err) {
      console.error('Toggle public failed:', err);
      reportError(err, { area: 'mixtape-visibility' });
      ui.showToast('Failed to update visibility', 'error');
      return false;
    }
  }

  async function enableShare(mixtapeId: string): Promise<string> {
    const token = await enableMixtapeShare(mixtapeId);
    if (mixtape.value.id === mixtapeId) mixtape.value = { ...mixtape.value, shareToken: token };
    return token;
  }

  async function disableShare(mixtapeId: string): Promise<void> {
    await disableMixtapeShare(mixtapeId);
    if (mixtape.value.id === mixtapeId) mixtape.value = { ...mixtape.value, shareToken: null };
  }

  function openDesigner(card: JCard | null) {
    activeCard.value = card;
    saveActiveCardToLocal(card);
    navigateTo('/cards/designer');
  }

  return {
    // localStorage is the source of truth for these on the client. Without
    // skipHydrate, a server-rendered page that touches this store (the
    // homepage) ships its blank defaults in the payload, Pinia writes them over
    // the draft loaded above, and the watchers then persist the blank tape.
    mixtape: skipHydrate(mixtape),
    activeCard: skipHydrate(activeCard),
    isSaving,
    dirty: skipHydrate(dirty),
    hasUnsavedChanges,
    updateMixtape,
    save,
    newMixtape,
    loadMixtape,
    togglePublic,
    enableShare,
    disableShare,
    openDesigner,
  };
});
