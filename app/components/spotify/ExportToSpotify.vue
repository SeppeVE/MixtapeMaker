<script setup lang="ts">
import { reportError } from '~/utils/reportError';
import { ref, computed, onMounted } from 'vue';
import type { Mixtape } from '~/types';
import { useUiStore } from '~/stores/ui';
import { useAuthStore } from '~/stores/auth';
import { exportMixtapeToSpotify, exportMixtapeSidesToSpotify, SignInRequiredError, type ExportResult, type SideExportResult } from '~/utils/spotifyExport';
import { isMixtapeUntitled } from '~/utils/mixtapeTitle';
import { mixtapeFacts } from '~/utils/mixtapeStats';
import { trackEvent } from '~/utils/analytics';
import { getSpotifyExportMode, setSpotifyExportMode, type SpotifyExportMode } from '~/utils/localStorage';
import IconUpload from '~icons/material-symbols/upload-rounded';

const props = defineProps<{
  mixtape: Mixtape;
  /**
   * Called instead of exporting while the tape still has the default name, so
   * the parent can ask for one (and call start() again once it's named).
   * Without it, a toast asks for the name.
   */
  onTitleRequired?: () => void;
}>();
const ui = useUiStore();
const auth = useAuthStore();

type State = 'idle' | 'exporting' | 'success' | 'error';

// Playlists are made on the Mixtape Maker Spotify account, so the visitor saves
// them to their own library. Shown in the success modal.
const SAVE_TIP = 'Tap Save in Spotify to add it to your library.';
// Spotify can take a few seconds before a new playlist shows its tracks, so the
// button keeps loading at least this long before handing over the link.
const MIN_EXPORT_MS = 3500;

// getSpotifyExportMode() reads localStorage — must run on the client only.
const mode = ref<SpotifyExportMode>('combined');
onMounted(() => {
  mode.value = getSpotifyExportMode();
  // Leftover from the old per-user Spotify login; no longer used.
  localStorage.removeItem('spotify_tokens');
});

const signedIn = computed(() => !!auth.user);

const canSplit = computed(() =>
  props.mixtape.sideA.some(s => s.spotifyUri) &&
  props.mixtape.sideB.some(s => s.spotifyUri));
// Falls back to a combined export when the tape can't be split, even if that
// was the last-picked mode (e.g. saved from a different mixtape).
const effectiveMode = computed<SpotifyExportMode>(() => (canSplit.value ? mode.value : 'combined'));

function selectMode(next: SpotifyExportMode) {
  mode.value = next;
  setSpotifyExportMode(next);
}

const state = ref<State>('idle');
const result = ref<ExportResult | SideExportResult[] | null>(null);
const error = ref<string | null>(null);

const busy = computed(() => state.value === 'exporting');
const label = computed(() =>
  state.value === 'exporting' ? 'Exporting...'
  : !signedIn.value ? 'Sign in to export'
  : effectiveMode.value === 'split' ? 'Export A & B'
  : 'Export to Spotify'
);

const singleResult = computed<ExportResult | null>(() => (result.value && !Array.isArray(result.value) ? result.value : null));
const sideResults = computed<SideExportResult[]>(() => (Array.isArray(result.value) ? result.value : []));
const okSideResults = computed(() => sideResults.value.filter(r => r.status === 'ok' && r.result));
const otherSideResults = computed(() => sideResults.value.filter(r => r.status !== 'ok'));
const combinedAdded = computed(() => okSideResults.value.reduce((sum, r) => sum + (r.result?.addedCount ?? 0), 0));
const combinedSkipped = computed(() => okSideResults.value.reduce((sum, r) => sum + (r.result?.skippedCount ?? 0), 0));

async function handleClick() {
  if (busy.value) return;
  if (!signedIn.value) {
    ui.openAuth('Sign in to export this tape as a Spotify playlist.');
    return;
  }
  // Every export is a public playlist on the site account, so it needs a real name.
  if (isMixtapeUntitled(props.mixtape.title)) {
    if (props.onTitleRequired) props.onTitleRequired();
    else ui.showToast('Give your mixtape a name before exporting to Spotify', 'error');
    return;
  }

  state.value = 'exporting';
  error.value = null;
  const minDelay = new Promise(resolve => setTimeout(resolve, MIN_EXPORT_MS));
  try {
    if (effectiveMode.value === 'split') {
      const [sides] = await Promise.all([exportMixtapeSidesToSpotify(props.mixtape), minDelay]);
      result.value = sides;
      if (!sides.some(s => s.status === 'ok')) {
        throw new Error(sides.find(s => s.status === 'failed')?.error ?? 'Export failed');
      }
    } else {
      const [single] = await Promise.all([exportMixtapeToSpotify(props.mixtape), minDelay]);
      result.value = single;
    }
    state.value = 'success';
    trackEvent('spotify_exported', { mode: effectiveMode.value });
    // The export is already done; the modal only confirms it and hands over the link(s).
    if (Array.isArray(result.value)) {
      const ok = result.value.filter((s): s is SideExportResult & { result: ExportResult } => s.status === 'ok' && !!s.result);
      const addedCount = ok.reduce((sum, s) => sum + s.result.addedCount, 0);
      const skippedCount = ok.reduce((sum, s) => sum + s.result.skippedCount, 0);
      const notes = result.value.filter(s => s.status !== 'ok').map(s => s.error).filter((n): n is string => !!n);
      const noteParts = [
        SAVE_TIP,
        skippedCount > 0 ? `${addedCount} added · ${skippedCount} skipped (not on Spotify)` : null,
        ...notes,
      ].filter((n): n is string => !!n);
      const allReused = ok.length > 0 && ok.every(s => s.result.reused);
      ui.openSuccessModal({
        title: allReused ? 'Already on Spotify' : ok.length > 1 ? 'Playlists created' : 'Playlist created',
        trigger: 'spotify',
        links: ok.map(s => ({ url: s.result.playlistUrl, openLabel: `Open Side ${s.side}` })),
        note: noteParts.join(' · '),
        facts: mixtapeFacts(props.mixtape),
      });
    } else {
      const { playlistUrl, addedCount, skippedCount, reused } = result.value;
      ui.openSuccessModal({
        title: reused ? 'Already on Spotify' : 'Playlist created',
        trigger: 'spotify',
        link: { url: playlistUrl, openLabel: 'Open in Spotify' },
        note: skippedCount > 0
          ? `${SAVE_TIP} · ${addedCount} added · ${skippedCount} skipped (not on Spotify)`
          : SAVE_TIP,
        facts: mixtapeFacts(props.mixtape),
      });
    }
  } catch (err) {
    if (err instanceof SignInRequiredError) {
      state.value = 'idle';
      ui.openAuth('Sign in to export this tape as a Spotify playlist.');
      return;
    }
    // Server-side failures are reported by the API too; this catches the ones
    // that never got that far (network, bad request, cover rendering).
    reportError(err, { area: 'spotify-export-client', level: 'warning' });
    error.value = err instanceof Error ? err.message : 'Export failed';
    state.value = 'error';
  }
}

defineExpose({ start: handleClick });
</script>

<template>
  <div class="export-spotify">
    <div v-if="canSplit" class="export-mode-toggle">
      <button
        type="button"
        class="btn action-btn export-mode-btn"
        :class="{ 'export-mode-btn--active': effectiveMode === 'combined' }"
        :disabled="busy"
        @click="selectMode('combined')"
      >
        One playlist
      </button>
      <button
        type="button"
        class="btn action-btn export-mode-btn"
        :class="{ 'export-mode-btn--active': effectiveMode === 'split' }"
        :disabled="busy"
        @click="selectMode('split')"
      >
        A and B separately
      </button>
    </div>

    <div v-if="state === 'success' && sideResults.length" class="export-result">
      <a
        v-for="side in okSideResults"
        :key="side.side"
        class="btn action-btn export-btn--success"
        :href="side.result!.playlistUrl"
        target="_blank"
        rel="noopener noreferrer"
      >
        Open Side {{ side.side }} ↗
      </a>
      <p v-for="side in otherSideResults" :key="`note-${side.side}`" class="export-skipped">
        {{ side.status === 'empty' ? side.error : `Side ${side.side} failed: ${side.error}` }}
      </p>
      <p v-if="combinedSkipped > 0" class="export-skipped">
        {{ combinedAdded }} added · {{ combinedSkipped }} skipped (not on Spotify)
      </p>
    </div>
    <div v-else-if="state === 'success' && singleResult" class="export-result">
      <a class="btn action-btn export-btn--success" :href="singleResult.playlistUrl" target="_blank" rel="noopener noreferrer">
        Open Playlist ↗
      </a>
      <p v-if="singleResult.skippedCount > 0" class="export-skipped">
        {{ singleResult.addedCount }} added · {{ singleResult.skippedCount }} skipped (not on Spotify)
      </p>
    </div>
    <div v-else-if="state === 'error'" class="export-result">
      <p class="export-error">{{ error }}</p>
      <button class="btn action-btn" @click="state = 'idle'">Retry</button>
    </div>
    <button v-else class="btn action-btn" :disabled="busy" @click="handleClick">
      <IconUpload v-if="signedIn && !busy" class="icon-inline" aria-hidden="true" />
      {{ label }}
    </button>
  </div>
</template>

<style scoped>
/* ── Spotify export ── */
.export-spotify {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.export-result {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.export-skipped {
  font-size: 10px;
  opacity: 0.6;
  margin: 0;
  font-family: var(--font-display);
}

.export-error {
  font-size: 11px;
  color: #d4524a;
  margin: 0;
}

.export-mode-toggle {
  display: flex;
  gap: 4px;
}

.export-mode-btn {
  flex: 1;
  justify-content: center;
  opacity: 0.6;
}

.export-mode-btn--active {
  opacity: 1;
  background: var(--color-secondary);
}
</style>
