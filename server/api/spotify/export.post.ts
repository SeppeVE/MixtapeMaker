// Creates Spotify playlists for a mixtape on the site's own Spotify account
// (see server/utils/spotifySite.ts). Visitors never sign in to Spotify: they
// open the returned link and save the playlist, or copy its tracks into a
// playlist of their own.
//
// Needs a signed-in Mixtape Maker user, because every playlist is public and
// carries a title the visitor chose, on an account the site answers for.

import { isMixtapeUntitled } from '../../../app/utils/mixtapeTitle';

interface PlaylistInput {
  name: string;
  trackUris: string[];
  /** Raw base64 JPEG (no data: prefix) for the cover, made in the browser. */
  coverJpegBase64?: string;
}

export interface CreatedPlaylist {
  status: 'ok' | 'failed';
  /** True when an earlier export of the exact same playlist was reused. */
  reused?: boolean;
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
  // The site account shouldn't fill up with "Untitled Mixtape" playlists, so a
  // tape needs a real name before it's exported (the client asks for one).
  if (isMixtapeUntitled(name.replace(/\s*\(Side [AB]\)$/, ''))) {
    throw createError({ statusCode: 400, statusMessage: 'Give your mixtape a name before exporting to Spotify' });
  }
  return name;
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

interface SupabaseContext { url: string; anonKey: string; userToken: string }

/** Returns the Supabase user id for the bearer token, or throws 401. */
async function requireUser(event: import('h3').H3Event): Promise<{ userId: string; supabase: SupabaseContext }> {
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
  return { userId: user.id, supabase: { url: supabaseUrl, anonKey: supabaseAnonKey, userToken: token } };
}

// ── Duplicate detection ──
// An exact duplicate is the same playlist name with the same tracks in the same
// order. Hashes live in the spotify_exports table (SUPABASE_SETUP.md, step 3k),
// reached through two RPCs with the user's own token. Without that table every
// export just makes a new playlist.

async function contentHash(input: PlaylistInput): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([input.name, input.trackUris]));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function supabaseRpc<T>(sb: SupabaseContext, fn: string, args: Record<string, string>): Promise<T | null> {
  try {
    const res = await fetch(`${sb.url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: sb.anonKey, Authorization: `Bearer ${sb.userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      // 404 here usually means the SQL from SUPABASE_SETUP.md step 3k hasn't been run.
      const detail = await res.text().catch(() => '');
      console.warn(`Supabase ${fn} failed (${res.status}): ${detail.slice(0, 300)}`);
      reportServerMessage(`Supabase ${fn} failed (${res.status})`, {
        area: 'spotify-export',
        extra: { fn, status: res.status, detail: detail.slice(0, 300), hint: res.status === 404 ? 'Run SUPABASE_SETUP.md step 3k' : undefined },
      });
      return null;
    }
    const text = await res.text();
    return text ? JSON.parse(text) as T : null;
  } catch (err) {
    console.warn(`Supabase ${fn} failed:`, err);
    reportServerError(err, { area: 'spotify-export', level: 'warning', extra: { fn } });
    return null;
  }
}

/** An earlier export of this exact playlist, if it still exists on the site account under the same name. */
async function findExisting(sb: SupabaseContext, hash: string, name: string): Promise<CreatedPlaylist | null> {
  const rows = await supabaseRpc<{ playlist_id: string; playlist_url: string }[]>(sb, 'get_spotify_export', { p_hash: hash });
  const row = rows?.[0];
  if (!row) {
    console.info(`Duplicate check: no earlier export for ${hash.slice(0, 12)}`);
    return null;
  }
  try {
    const [playlist, siteUserId] = await Promise.all([
      siteSpotifyFetch<{ name: string; owner?: { id?: string }; items?: { total?: number }; tracks?: { total?: number } }>(
        `/playlists/${encodeURIComponent(row.playlist_id)}`,
      ),
      getSiteUserId(),
    ]);
    if (playlist.owner?.id !== siteUserId || playlist.name !== name) {
      console.info(`Duplicate check: earlier playlist ${row.playlist_id} doesn't match (owner ${playlist.owner?.id} vs ${siteUserId}, name "${playlist.name}" vs "${name}")`);
      return null;
    }
    const total = playlist.items?.total ?? playlist.tracks?.total;
    return { status: 'ok', reused: true, playlistId: row.playlist_id, playlistUrl: row.playlist_url, addedCount: total, coverSet: true };
  } catch (err) {
    console.info(`Duplicate check: could not read earlier playlist ${row.playlist_id}:`, err instanceof Error ? err.message : err);
    return null; // deleted or unreadable: make a fresh one
  }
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
      .catch((cleanupErr) => {
        console.warn('Could not remove empty playlist', playlistId, cleanupErr);
        reportServerError(cleanupErr, { area: 'spotify-export', level: 'warning', extra: { step: 'removing empty playlist', playlistId } });
      });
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
      reportServerError(err, { area: 'spotify-export', level: 'warning', extra: { step: 'setting the cover', playlistId } });
    }
  }

  return { status: 'ok', playlistUrl, playlistId, addedCount, coverSet, coverError };
}

export default defineEventHandler(async (event) => {
  if (!useRuntimeConfig(event).public.spotifyExportEnabled || !isSiteAccountConfigured()) {
    throw createError({ statusCode: 503, statusMessage: 'Spotify export is not available right now' });
  }

  enforceRateLimit(event, 'spotify-export', IP_LIMIT, IP_WINDOW_MS);
  const { userId, supabase } = await requireUser(event);
  const playlists = parseBody(await readBody(event));

  enforceKeyLimit(`spotify-export-user:${userId}`, USER_DAILY_LIMIT, DAY_MS, 'You have hit today\'s export limit. Try again tomorrow.');
  enforceKeyLimit('spotify-export-site', SITE_DAILY_LIMIT, DAY_MS, 'Spotify export is busy today. Try again tomorrow.');

  // Sequential, and caught per playlist, so a failed Side B doesn't hide an
  // already-created Side A.
  const results: CreatedPlaylist[] = [];
  for (const input of playlists) {
    try {
      const hash = await contentHash(input);
      const existing = await findExisting(supabase, hash, input.name);
      if (existing) {
        results.push(existing);
        continue;
      }
      const created = await createPlaylist(input);
      await supabaseRpc(supabase, 'record_spotify_export', {
        p_hash: hash, p_playlist_id: created.playlistId as string, p_playlist_url: created.playlistUrl as string,
      });
      results.push(created);
    } catch (err) {
      console.error('Spotify export failed:', err instanceof Error ? err.message : err);
      const step = err instanceof ExportStepError ? err.step : 'exporting';
      const cause = err instanceof ExportStepError ? err.cause : err;
      const status = cause instanceof SpotifyApiError ? cause.status : 0;
      // The visitor gets a friendly message inside a 200, so without this the
      // failure never reaches Sentry (that's how the 403s went unnoticed).
      reportServerError(err, {
        area: 'spotify-export',
        level: status === 429 ? 'warning' : 'error',
        extra: { step, spotifyStatus: status || undefined, trackCount: input.trackUris.length },
      });
      results.push({
        status: 'failed',
        error: status === 429
          ? 'Spotify is busy right now. Try again in a minute.'
          : `Spotify refused ${step}${status ? ` (error ${status})` : ''}. Try again later.`,
      });
    }
  }

  // Runs after the response where the platform allows it; flushes its own report.
  event.waitUntil(warnIfNearPlaylistCap().then(flushSentry));
  await flushSentry();
  return { playlists: results };
});
