import { useRuntimeConfig } from '#app';
import { SpotifySearchResponse, SpotifyTrack, Song } from '../types';

/** Whether the Spotify playlist export is shown (NUXT_PUBLIC_SPOTIFY_EXPORT_ENABLED). */
export function isSpotifyExportEnabled(): boolean {
  return Boolean(useRuntimeConfig().public.spotifyExportEnabled);
}

/**
 * Search for tracks via our server-side API endpoint.
 * Credentials never leave the server.
 */
export const searchSpotify = async (query: string): Promise<Song[]> => {
  if (!query.trim()) return [];

  const response = await fetch(
    `/api/spotify/search?q=${encodeURIComponent(query)}`
  );

  if (!response.ok) {
    if (response.status === 429) {
      throw new Error('Too many searches — please wait a moment and try again.');
    }
    if (response.status === 503) {
      throw new Error('Spotify is not responding right now. Please try again in a moment.');
    }
    throw new Error('Spotify search failed');
  }

  const data: SpotifySearchResponse = await response.json();
  return data.tracks.items.map(convertSpotifyTrackToSong);
};

/**
 * Convert Spotify track to our Song format
 */
const convertSpotifyTrackToSong = (track: SpotifyTrack): Song => {
  return {
    id: track.id,
    title: track.name,
    artist: track.artists.map((a) => a.name).join(', '),
    album: track.album.name,
    duration: Math.floor(track.duration_ms / 1000),
    albumCover:
      track.album.images.find((img) => img.height >= 64)?.url ||
      track.album.images[0]?.url ||
      '',
    spotifyUri: track.uri,
  };
};
