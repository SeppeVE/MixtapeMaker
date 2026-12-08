// Access to the site's own Spotify account, used to create exported playlists.
//
// The Spotify app is in Development Mode, where only allowlisted accounts can
// call the Web API. Instead of every visitor signing in to Spotify, the server
// creates playlists on one dedicated, allowlisted "site" account and visitors
// save them to their own library. Its refresh token comes from a one-time
// sign-in (scripts/spotify-site-token.mjs) and lives in SPOTIFY_SITE_REFRESH_TOKEN.
//
// To move exports to a fresh account later (Spotify caps an account at roughly
// 10,000 playlists), allowlist the new account, run the script again and swap
// the env var. Playlists already made stay on the old account.

const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
export const SPOTIFY_API = 'https://api.spotify.com/v1';

// Logged once the active account gets close to Spotify's unofficial cap.
const PLAYLIST_WARN_THRESHOLD = 9_000;
const PLAYLIST_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

let cachedToken: string | null = null;
let tokenExpiry = 0;
// Spotify may hand back a new refresh token; keep using the newest one for the
// life of this instance. The env var still holds a valid one for cold starts.
let currentRefreshToken: string | null = null;
let lastPlaylistCheck = 0;

export function isSiteAccountConfigured(): boolean {
  return Boolean(
    process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET && process.env.SPOTIFY_SITE_REFRESH_TOKEN,
  );
}

export async function getSiteAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  const refreshToken = currentRefreshToken ?? process.env.SPOTIFY_SITE_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) {
    throw createError({ statusCode: 503, statusMessage: 'Spotify export is not set up yet' });
  }

  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error(`Spotify site account token refresh failed (${res.status}): ${detail}`);
    // The 502 below reaches Sentry too, but this keeps Spotify's own reason with it.
    reportServerMessage(`Spotify site account token refresh failed (${res.status})`, {
      area: 'spotify-site-account', level: 'error', extra: { status: res.status, detail: detail.slice(0, 300) },
    });
    throw createError({ statusCode: 502, statusMessage: 'Could not reach Spotify. Try again later.' });
  }

  const data = await res.json() as { access_token: string; expires_in: number; refresh_token?: string };
  if (data.refresh_token && data.refresh_token !== refreshToken) {
    currentRefreshToken = data.refresh_token;
    console.warn('Spotify issued a new refresh token for the site account. Update SPOTIFY_SITE_REFRESH_TOKEN if refreshes start failing.');
    reportServerMessage('Spotify issued a new refresh token for the site account', {
      area: 'spotify-site-account',
      extra: { action: 'Run scripts/spotify-site-token.mjs and update SPOTIFY_SITE_REFRESH_TOKEN in Vercel if exports start failing' },
    });
  }
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + data.expires_in * 1000 - 60_000;
  return cachedToken;
}

export class SpotifyApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function siteSpotifyFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await getSiteAccessToken();
  const res = await fetch(`${SPOTIFY_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    let message = raw;
    try { message = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? raw; } catch { /* plain text */ }
    throw new SpotifyApiError(res.status, `Spotify error ${res.status}${message ? `: ${message}` : ''}`);
  }
  if (res.status === 202 || res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

let siteUserId: string | null = null;

/** The site account's Spotify user id, fetched once per instance. */
export async function getSiteUserId(): Promise<string> {
  if (!siteUserId) siteUserId = (await siteSpotifyFetch<{ id: string }>('/me')).id;
  return siteUserId;
}

/** At most once a day per instance, log a warning when the account nears the playlist cap. */
export async function warnIfNearPlaylistCap(): Promise<void> {
  if (Date.now() - lastPlaylistCheck < PLAYLIST_CHECK_INTERVAL_MS) return;
  lastPlaylistCheck = Date.now();
  try {
    const page = await siteSpotifyFetch<{ total: number }>('/me/playlists?limit=1');
    if (page.total >= PLAYLIST_WARN_THRESHOLD) {
      console.warn(`Spotify site account holds ${page.total} playlists (cap is about 10,000). Time to switch exports to a new account.`);
      reportServerMessage('Spotify site account is near the playlist cap', {
        area: 'spotify-site-account', extra: { playlists: page.total, threshold: PLAYLIST_WARN_THRESHOLD },
      });
    }
  } catch (err) {
    console.warn('Could not count site account playlists:', err);
    reportServerError(err, { area: 'spotify-site-account', level: 'warning', extra: { step: 'counting playlists' } });
  }
}
