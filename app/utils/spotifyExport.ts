import { Mixtape, Side, Song } from '../types';
import { generateCassetteCoverJpegBase64 } from './cassetteCoverImage';
import { supabase } from './supabase';
import { reportError } from '~/utils/reportError';

// Playlists are created by our server on the site's own Spotify account
// (server/api/spotify/export.post.ts), so visitors never sign in to Spotify.

export interface ExportResult {
  playlistUrl: string;
  playlistId: string;
  addedCount: number;
  skippedCount: number;
  skippedSongs: Song[];
  /** False when the cassette cover couldn't be set — Spotify then shows its own auto-generated collage instead. */
  coverSet: boolean;
  /** Human-readable reason the cover wasn't set, when coverSet is false. */
  coverError?: string;
  /** True when this exact playlist was exported before and that one is reused. */
  reused: boolean;
}

export interface SideExportResult {
  side: Side;
  status: 'ok' | 'failed' | 'empty';
  result?: ExportResult;
  /** Set when status is 'failed' (the error message) or 'empty' (why nothing was exported). */
  error?: string;
}

interface ServerPlaylist {
  status: 'ok' | 'failed';
  reused?: boolean;
  playlistUrl?: string;
  playlistId?: string;
  addedCount?: number;
  coverSet?: boolean;
  coverError?: string;
  error?: string;
}

interface PlaylistRequest {
  name: string;
  songs: Song[];
  coverSide: Side;
}

/** Thrown when the visitor needs to sign in to Mixtape Maker before exporting. */
export class SignInRequiredError extends Error {}

async function buildPayload(mixtape: Mixtape, req: PlaylistRequest) {
  const trackUris = req.songs.filter(s => s.spotifyUri).map(s => s.spotifyUri as string);
  let coverJpegBase64: string | undefined;
  try {
    coverJpegBase64 = await generateCassetteCoverJpegBase64(mixtape, req.coverSide);
  } catch (err) {
    console.warn('Could not render playlist cover:', err);
    reportError(err, { area: 'spotify-export-client', level: 'warning', extra: { step: 'rendering the cover' } });
  }
  return { name: req.name, trackUris, coverJpegBase64 };
}

async function requestPlaylists(mixtape: Mixtape, requests: PlaylistRequest[]): Promise<ServerPlaylist[]> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new SignInRequiredError('Sign in to export to Spotify.');

  const playlists = await Promise.all(requests.map(r => buildPayload(mixtape, r)));
  const res = await fetch('/api/spotify/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ playlists }),
  });
  if (res.status === 401) throw new SignInRequiredError('Sign in to export to Spotify.');
  const body = await res.json().catch(() => ({})) as { playlists?: ServerPlaylist[]; message?: string; statusMessage?: string };
  if (!res.ok || !body.playlists) {
    throw new Error(body.message || body.statusMessage || `Export failed (${res.status})`);
  }
  return body.playlists;
}

function toResult(p: ServerPlaylist, songs: Song[]): ExportResult {
  const skippedSongs = songs.filter(s => !s.spotifyUri);
  return {
    playlistUrl: p.playlistUrl as string,
    playlistId: p.playlistId as string,
    addedCount: p.addedCount ?? 0,
    skippedCount: skippedSongs.length,
    skippedSongs,
    coverSet: p.coverSet ?? false,
    coverError: p.coverError,
    reused: p.reused ?? false,
  };
}

export async function exportMixtapeToSpotify(mixtape: Mixtape): Promise<ExportResult> {
  const songs = [...mixtape.sideA, ...mixtape.sideB];
  if (!songs.some(s => s.spotifyUri)) throw new Error('This tape has no Spotify tracks to export.');
  const [p] = await requestPlaylists(mixtape, [{ name: mixtape.title || 'Untitled Mixtape', songs, coverSide: 'A' }]);
  if (!p || p.status !== 'ok') throw new Error(p?.error ?? 'Export failed');
  return toResult(p, songs);
}

/**
 * Exports Side A and Side B as two separate playlists in one request. The
 * server creates them one by one and reports each, so a Side B failure
 * doesn't discard an already-created Side A playlist.
 */
export async function exportMixtapeSidesToSpotify(mixtape: Mixtape): Promise<SideExportResult[]> {
  const baseTitle = mixtape.title || 'Untitled Mixtape';
  const sides: { side: Side; songs: Song[] }[] = [
    { side: 'A', songs: mixtape.sideA },
    { side: 'B', songs: mixtape.sideB },
  ];
  const toExport = sides.filter(s => s.songs.some(song => song.spotifyUri));
  const created = toExport.length
    ? await requestPlaylists(mixtape, toExport.map(s => ({ name: `${baseTitle} (Side ${s.side})`, songs: s.songs, coverSide: s.side })))
    : [];

  return sides.map(({ side, songs }): SideExportResult => {
    const i = toExport.findIndex(s => s.side === side);
    if (i === -1) return { side, status: 'empty', error: `Side ${side} had no Spotify tracks` };
    const p = created[i];
    if (!p || p.status !== 'ok') return { side, status: 'failed', error: p?.error ?? 'Export failed' };
    return { side, status: 'ok', result: toResult(p, songs) };
  });
}
