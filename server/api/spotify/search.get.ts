// Spotify track search proxy. Credentials stay on the server.
// Reads SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET from the environment
// (same names as the previous Vercel functions — no rename needed).
// Replaces both api/spotify/search.ts and the old Vite dev middleware.

const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_SEARCH_URL = 'https://api.spotify.com/v1/search';

// This endpoint is unauthenticated and shares a single app-level Spotify
// token across every visitor, so it needs its own throttle independent of
// Spotify's — otherwise one abusive client could burn the shared quota for
// everyone. 20 requests/minute per IP comfortably covers normal searching.
const RATE_LIMIT = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;

// Spotify sometimes answers a search with a 502/503 that succeeds a moment
// later, so a failed search is retried twice before giving up.
const RETRY_DELAYS_MS = [300, 900];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let cachedToken: string | null = null;
let tokenExpiry = 0;

async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw createError({ statusCode: 500, statusMessage: 'Spotify credentials not configured' });
  }

  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw createError({ statusCode: 502, statusMessage: 'Failed to get Spotify access token' });

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + data.expires_in * 1000 - 60_000;
  return cachedToken as string;
}

export default defineEventHandler(async (event) => {
  enforceRateLimit(event, 'spotify-search', RATE_LIMIT, RATE_LIMIT_WINDOW_MS);

  const q = getQuery(event).q;
  if (!q || typeof q !== 'string' || !q.trim()) {
    throw createError({ statusCode: 400, statusMessage: 'Missing or empty query parameter: q' });
  }

  const url = `${SPOTIFY_SEARCH_URL}?q=${encodeURIComponent(q)}&type=track&limit=5`;
  let res: Response | null = null;
  let lastStatus = 0;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]!);
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${await getAccessToken()}` } });
    } catch (err) {
      // Missing credentials is our config bug, not Spotify's: let it through.
      if ((err as { statusCode?: number }).statusCode === 500) throw err;
      // Spotify unreachable, or the token request failed: retry like a 5xx.
      res = null;
      lastStatus = 0;
      continue;
    }
    if (res.ok) return res.json();
    lastStatus = res.status;
    // The cached app token was revoked or expired early: fetch a new one.
    if (res.status === 401) cachedToken = null;
    else if (res.status < 500) break;
  }

  // Spotify's own rate limit: pass it on so the client shows "wait a moment".
  if (lastStatus === 429) {
    const retryAfter = res?.headers.get('retry-after');
    if (retryAfter) setResponseHeader(event, 'Retry-After', retryAfter);
    throw createError({ statusCode: 429, statusMessage: 'Spotify rate limit reached' });
  }

  // Any other 4xx (bad request, a 401 that a fresh token didn't fix) points
  // at our side, so it stays a real error in Sentry.
  if (lastStatus >= 400 && lastStatus < 500) {
    throw createError({ statusCode: 502, statusMessage: `Spotify search failed: ${lastStatus}` });
  }

  // Spotify is down or flaky (502/503/504 even after retrying). That's not a
  // bug in this app, so answer with a plain 503 body instead of throwing:
  // a thrown 5xx would open a new Sentry error for every search during an
  // outage. One warning per failure still shows up, grouped, if it lasts.
  reportServerMessage('Spotify search unavailable', {
    area: 'spotify-search',
    extra: { status: lastStatus || 'network-error' },
  });
  await flushSentry();
  setResponseStatus(event, 503);
  return { error: 'Spotify search is unavailable right now' };
});
