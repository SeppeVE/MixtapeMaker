#!/usr/bin/env node
// One-time sign-in for the site's own Spotify account, the account that owns
// every exported playlist. Prints the refresh token to put in
// SPOTIFY_SITE_REFRESH_TOKEN. Run it on your own computer:
//
//   SPOTIFY_CLIENT_ID=<client id> SPOTIFY_CLIENT_SECRET=<client secret> \
//   node scripts/spotify-site-token.mjs
//
// Before running: in the Spotify developer dashboard, add the site account
// under User Management and add http://127.0.0.1:8888/callback as a redirect
// URI. Open the printed link in a private window and sign in as the site
// account, not your personal one.

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

const PORT = 8888;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
// playlist-read-private lets the server count the account's playlists.
const SCOPES = 'playlist-modify-public playlist-modify-private playlist-read-private ugc-image-upload';

const clientId = process.env.SPOTIFY_CLIENT_ID;
const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.');
  process.exit(1);
}
if (!/^[0-9a-f]{32}$/i.test(clientId) || !/^[0-9a-f]{32}$/i.test(clientSecret)) {
  console.error('SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET should each be the 32-character value from the app\'s Settings in the Spotify dashboard, without quotes or brackets.');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const authUrl = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
  client_id: clientId,
  response_type: 'code',
  redirect_uri: REDIRECT_URI,
  scope: SCOPES,
  state,
  show_dialog: 'true',
});

function reply(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', REDIRECT_URI);
  if (url.pathname !== '/callback') return reply(res, 404, 'Not found');

  if (url.searchParams.get('state') !== state) return reply(res, 400, 'State mismatch. Start the script again.');
  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  if (error || !code) {
    reply(res, 400, `Spotify said: ${error ?? 'no code'}`);
    console.error(`Sign-in failed: ${error ?? 'no code'}`);
    server.close();
    process.exitCode = 1;
    return;
  }

  try {
    const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI }),
    });
    const data = await tokenRes.json();
    if (!tokenRes.ok || !data.refresh_token) throw new Error(data.error_description ?? data.error ?? `HTTP ${tokenRes.status}`);

    const meRes = await fetch('https://api.spotify.com/v1/me', { headers: { Authorization: `Bearer ${data.access_token}` } });
    const me = meRes.ok ? await meRes.json() : null;

    reply(res, 200, 'Done. Go back to the terminal for the token. You can close this tab.');
    console.log(`\nSigned in as: ${me?.display_name ?? '?'} (${me?.id ?? 'unknown id'})`);
    console.log('Check that this is the site account, not your personal one.\n');
    console.log('SPOTIFY_SITE_REFRESH_TOKEN=' + data.refresh_token + '\n');
  } catch (err) {
    reply(res, 500, 'Token exchange failed. See the terminal.');
    console.error('Token exchange failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
  server.close();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Open this link in a private browser window and sign in as the SITE account:\n');
  console.log(authUrl + '\n');
  console.log(`Waiting for Spotify on ${REDIRECT_URI} ...`);
});
