// Creates Spotify playlists for a mixtape on the site's own Spotify account
// (see server/utils/spotifySite.ts). Visitors never sign in to Spotify: they
// open the returned link and save the playlist, or copy its tracks into a
// playlist of their own.
//
// Needs a signed-in Mixtape Maker user, because every playlist is public and
// carries a title the visitor chose, on an account the site answers for.

interface PlaylistInput {
  name: string;
  trackUris: string[];
  /** Raw base64 JPEG (no data: prefix) for the cover, made in the browser. */
  coverJpegBase64?: string;
}

export interface CreatedPlaylist {
  status: 'ok' | 'failed';
  playlistUrl?: string;
  playlistId?: string;
  addedCount?: number;
  coverSet?: boolean;
  coverError?: string;
  error?: string;
}

const TRACK_URI = /^spotify:track:[A-Za-z0-9]{22}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PLAYLISTS = 2;               // one combined playlist, or Side A and Side B
const MAX_TRACKS = 200;                // far above any real cassette
const MAX_NAME_LENGTH = 100;
const MAX_COVER_BASE64 = 350_000;      // Spotify's 256 KB image limit, base64-encoded
const DESCRIPTION = 'Made with Mixtape Maker — https://mixtape-maker.com';

// Per IP, per user and site-wide caps. In-memory like the search limiter, so
// they reset on cold starts; they only need to stop casual flooding.
const IP_LIMIT = 10;
const IP_WINDOW_MS = 10 * 60_000;
const USER_DAILY_LIMIT = 20;
const SITE_DAILY_LIMIT = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string'
    // eslint-disable-next-line no-control-regex
    ? raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH)
    : '';
  return name || 'Untitled Mixtape';
}

function parseBody(body: unknown): PlaylistInput[] {
  const list = (body as { playlists?: unknown })?.playlists;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_PLAYLISTS) {
    throw createError({ statusCode: 400, statusMessage: 'Send one or two playlists' });
  }
  return list.map((p: Record<string, unknown>) => {
    const uris = p?.trackUris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_TRACKS || !uris.every(u => typeof u === 'string' && TRACK_URI.test(u))) {
      throw createError({ statusCode: 400, statusMessage: 'Invalid track list' });
    }
    let cover: string | undefined;
    if (p.coverJpegBase64 !== undefined) {
      if (typeof p.coverJpegBase64 !== 'string' || p.coverJpegBase64.length > MAX_COVER_BASE64 || !BASE64.test(p.coverJpegBase64)) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid cover image' });
      }
      cover = p.coverJpegBase64;
    }
    return { name: cleanName(p.name), trackUris: uris as string[], coverJpegBase64: cover };
  });
}

/** Returns the Supabase user id for the bearer token, or throws 401. */
async function requireUser(event: import('h3').H3Event): Promise<string> {
  const auth = getHeader(event, 'authorization');
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) throw createError({ statusCode: 401, statusMessage: 'Sign in to export to Spotify' });

  const { supabaseUrl, supabaseAnonKey } = useRuntimeConfig(event).public as { supabaseUrl: string; supabaseAnonKey: string };
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: supabaseAnonKey },
  });
  if (!res.ok) throw createError({ statusCode: 401, statusMessage: 'Sign in to export to Spotify' });
  const user = await res.json() as { id?: string };
  if (!user.id) throw createError({ statusCode: 401, statusMessage: 'Sign in to export to Spotify' });
  return user.id;
}

function enforceKeyLimit(key: string, limit: number, windowMs: number, message: string) {
  if (!checkRateLimit(key, limit, windowMs).allowed) {
    throw createError({ statusCode: 429, statusMessage: 'Too Many Requests', message });
  }
}

/** Records which step failed, so the visitor and the logs can tell them apart. */
class ExportStepError extends Error {
  constructor(public step: string, public cause: unknown) {
    super(`${step}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

async function createPlaylist(input: PlaylistInput): Promise<CreatedPlaylist> {
  const playlist = await siteSpotifyFetch<{ id: string; external_urls?: { spotify?: string } }>('/me/playlists', {
    method: 'POST',
    // Public, so the visitor can open the link and save it.
    body: JSON.stringify({ name: input.name, description: DESCRIPTION, public: true }),
  }).catch((err) => { throw new ExportStepError('creating the playlist', err); });
  const playlistId = playlist.id;
  const playlistUrl = playlist.external_urls?.spotify ?? `https://open.spotify.com/playlist/${playlistId}`;

  let addedCount = 0;
  try {
    for (let i = 0; i < input.trackUris.length; i += 100) {
      const batch = input.trackUris.slice(i, i + 100);
      await siteSpotifyFetch(`/playlists/${playlistId}/items`, { method: 'POST', body: JSON.stringify({ uris: batch }) });
      addedCount += batch.length;
    }
  } catch (err) {
    // Don't leave an empty playlist behind on the site account. Spotify has no
    // delete: removing it from the account's library is how a playlist goes.
    await siteSpotifyFetch(`/me/library?uris=${encodeURIComponent(`spotify:playlist:${playlistId}`)}`, { method: 'DELETE' })
      .catch(cleanupErr => console.warn('Could not remove empty playlist', playlistId, cleanupErr));
    throw new ExportStepError('adding tracks', err);
  }

  // Best effort: without it Spotify shows its own collage cover.
  let coverSet = false;
  let coverError: string | undefined;
  if (input.coverJpegBase64) {
    try {
      await siteSpotifyFetch(`/playlists/${playlistId}/images`, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        body: input.coverJpegBase64,
      });
      coverSet = true;
    } catch (err) {
      coverError = err instanceof Error ? err.message : 'Could not set playlist cover.';
      console.warn('Spotify playlist cover not set:', coverError);
    }
  }

  return { status: 'ok', playlistUrl, playlistId, addedCount, coverSet, coverError };
}

export default defineEventHandler(async (event) => {
  if (!useRuntimeConfig(event).public.spotifyExportEnabled || !isSiteAccountConfigured()) {
    throw createError({ statusCode: 503, statusMessage: 'Spotify export is not available right now' });
  }

  enforceRateLimit(event, 'spotify-export', IP_LIMIT, IP_WINDOW_MS);
  const userId = await requireUser(event);
  const playlists = parseBody(await readBody(event));

  enforceKeyLimit(`spotify-export-user:${userId}`, USER_DAILY_LIMIT, DAY_MS, 'You have hit today\'s export limit. Try again tomorrow.');
  enforceKeyLimit('spotify-export-site', SITE_DAILY_LIMIT, DAY_MS, 'Spotify export is busy today. Try again tomorrow.');

  // Sequential, and caught per playlist, so a failed Side B doesn't hide an
  // already-created Side A.
  const results: CreatedPlaylist[] = [];
  for (const input of playlists) {
    try {
      results.push(await createPlaylist(input));
    } catch (err) {
      console.error('Spotify export failed:', err instanceof Error ? err.message : err);
      const step = err instanceof ExportStepError ? err.step : 'exporting';
      const cause = err instanceof ExportStepError ? err.cause : err;
      const status = cause instanceof SpotifyApiError ? cause.status : 0;
      results.push({
        status: 'failed',
        error: status === 429
          ? 'Spotify is busy right now. Try again in a minute.'
          : `Spotify refused ${step}${status ? ` (error ${status})` : ''}. Try again later.`,
      });
    }
  }

  void warnIfNearPlaylistCap();
  return { playlists: results };
});
