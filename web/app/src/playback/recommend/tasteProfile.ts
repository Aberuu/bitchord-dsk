import type { SpotifyAuthState } from '@bitchord/shared/bridge';
import type { InfiniteData } from '@tanstack/react-query';
import type { BrowsePage, PlaylistPage, Track } from '@/data/music/types';
import { LIKED_MUSIC_PLAYLIST } from '@/data/music/library';
import { getCachedSpotifyTracks } from '@/data/spotify/queries';
import { isTauriDesktop } from '@/desktop/tauriBridge';
import { statsApi, type RankedSong, type ReplayPeriod, type ReplaySummary } from '@/desktop/statsApi';
import { getBridge } from '@/extension/bridge';
import { spotifyAuthQueryKey } from '@/extension/useSpotifyAuth';
import { queryClient } from '@/lib/queryClient';
import {
  extractArtistKeys,
  tasteStore,
  timeBucketForHour,
  trackSignature,
  type TrackFeedback,
} from './tasteStore';

export interface TasteProfile {
  artistScores: Map<string, number>;
  familiarTrackIds: Set<string>;
  familiarTrackKeys: Set<string>;
  favoriteCandidates: Track[];
  blockedTrackIds: Set<string>;
  recentPlayedAt: Map<string, number>;
  hourArtists: Map<string, number>;
  cooccurrence: Record<string, Record<string, number>>;
  feedbackByTrack: Record<string, TrackFeedback>;
}

const STATS_TIMEOUT_MS = 200;
const SPOTIFY_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
let spotifyBackgroundSyncing = false;

const PERIOD_WEIGHTS: { period: ReplayPeriod; weight: number }[] = [
  { period: 'this_week', weight: 1.0 },
  { period: 'this_month', weight: 0.65 },
  { period: 'all_time', weight: 0.45 },
];

function isPlayableYouTubeId(id: string): boolean {
  return (
    Boolean(id) &&
    !id.startsWith('local:') &&
    !id.startsWith('spotify:') &&
    !id.startsWith('webdav:') &&
    !id.startsWith('smb:')
  );
}

function rankedSongToTrack(song: RankedSong): Track {
  return {
    videoId: song.videoId,
    title: song.title,
    artists: song.artist
      ? [{ name: song.artist, id: song.artistId ?? null }]
      : [],
    album: song.albumName ? { name: song.albumName, id: song.albumId ?? null } : null,
    durationSec: null,
    explicit: false,
    thumbnail: song.artworkUrl,
    index: null,
    plays: null,
  };
}

function addArtistAffinity(target: Map<string, number>, artistText: string, delta: number): void {
  for (const key of extractArtistKeys(artistText)) {
    target.set(key, (target.get(key) ?? 0) + delta);
  }
}

async function fetchStatsSafely(period: ReplayPeriod): Promise<ReplaySummary | null> {
  try {
    if (!isTauriDesktop()) {
      return await statsApi.getSummary(period);
    }
    return await Promise.race([
      statsApi.getSummary(period),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STATS_TIMEOUT_MS)),
    ]);
  } catch {
    return null;
  }
}

function extractCachedYouTubeTaste(
  rawArtistScores: Map<string, number>,
  familiarTrackIds: Set<string>,
  familiarTrackKeys: Set<string>,
  favoriteCandidates: Track[],
  seenCandidateIds: Set<string>,
): void {
  const pushTrack = (track: Track, boost: number) => {
    if (!isPlayableYouTubeId(track.videoId)) return;
    familiarTrackIds.add(track.videoId);
    const sig = trackSignature(track.title, track.artists.map((a) => a.name).join(', '));
    if (sig) familiarTrackKeys.add(sig);
    for (const artist of track.artists) {
      addArtistAffinity(rawArtistScores, artist.name, boost);
    }
    if (!seenCandidateIds.has(track.videoId)) {
      seenCandidateIds.add(track.videoId);
      favoriteCandidates.push(track);
    }
  };

  type LibraryData = InfiniteData<{ data: BrowsePage }>;
  const songsCache = queryClient.getQueryData<LibraryData>(['music', 'library', 'songs']);
  for (const page of songsCache?.pages ?? []) {
    for (const track of page.data.tracks ?? []) pushTrack(track, 1.4);
  }

  const artistsCache = queryClient.getQueryData<LibraryData>(['music', 'library', 'artists']);
  for (const page of artistsCache?.pages ?? []) {
    for (const item of page.data.grid ?? []) {
      if (item.kind === 'artist') addArtistAffinity(rawArtistScores, item.title, 2.5);
    }
  }

  type PlaylistCache = InfiniteData<{ header: PlaylistPage | null; tracks: Track[] }>;
  for (const playlistId of [LIKED_MUSIC_PLAYLIST, `VL${LIKED_MUSIC_PLAYLIST}`]) {
    const likedCache = queryClient.getQueryData<PlaylistCache>(['music', 'playlist', playlistId]);
    for (const page of likedCache?.pages ?? []) {
      for (const track of page.tracks ?? []) pushTrack(track, 1.6);
    }
  }
}

function maybeWarmSpotifyTasteInBackground(spotifySyncedAtMs: number, nowMs: number): void {
  if (spotifyBackgroundSyncing) return;
  if (nowMs - spotifySyncedAtMs < SPOTIFY_SYNC_INTERVAL_MS) return;
  const auth = queryClient.getQueryData<SpotifyAuthState>(spotifyAuthQueryKey);
  const bridge = getBridge();
  if (!auth?.signedIn || !bridge) return;

  spotifyBackgroundSyncing = true;
  void import('@/data/spotify/api')
    .then(async ({ LIKED_ID, fetchSpotifyTracks }) => {
      let ingested = 0;
      await fetchSpotifyTracks(LIKED_ID, (soFar) => {
        if (soFar.length > ingested) {
          tasteStore.ingestSpotifyTracks(soFar.slice(ingested));
          ingested = soFar.length;
        }
      });
    })
    .catch(() => {})
    .finally(() => {
      spotifyBackgroundSyncing = false;
    });
}

/**
 * Combines local behavioral feedback, Replay statistics, cached YouTube Music
 * library data, and read-only Spotify taste cache into a normalized snapshot.
 */
export async function buildTasteProfile(options?: { nowMs?: number }): Promise<TasteProfile> {
  const nowMs = options?.nowMs ?? Date.now();
  const state = tasteStore.getState();
  const bucket = timeBucketForHour(new Date(nowMs).getHours());

  maybeWarmSpotifyTasteInBackground(state.spotifySyncedAtMs, nowMs);

  const rawArtistScores = new Map<string, number>();
  const negativeArtistPenalties = new Map<string, number>();
  const familiarTrackIds = new Set<string>();
  const familiarTrackKeys = new Set<string>(state.spotifyTrackKeys);
  const favoriteCandidates: Track[] = [];
  const seenCandidateIds = new Set<string>();
  const blockedTrackIds = new Set<string>();
  const recentPlayedAt = new Map<string, number>();
  const hourArtists = new Map<string, number>();

  for (const entry of state.recentIds) {
    recentPlayedAt.set(entry.videoId, entry.atMs);
  }

  for (const [videoId, fb] of Object.entries(state.tracks)) {
    if (fb.dislikedUntilMs > nowMs) {
      blockedTrackIds.add(videoId);
    }
    if (fb.completions > 0 || fb.likes > 0) {
      familiarTrackIds.add(videoId);
      const sig = trackSignature(fb.title, fb.artists.join(', '));
      if (sig) familiarTrackKeys.add(sig);
    }
    if (fb.lastPlayedMs > 0) {
      const prev = recentPlayedAt.get(videoId) ?? 0;
      if (fb.lastPlayedMs > prev) recentPlayedAt.set(videoId, fb.lastPlayedMs);
    }
  }

  let maxHourPlays = 0;
  for (const [artistKey, affinity] of Object.entries(state.artists)) {
    if (affinity.score >= 0) {
      rawArtistScores.set(artistKey, (rawArtistScores.get(artistKey) ?? 0) + affinity.score);
    } else {
      negativeArtistPenalties.set(artistKey, Math.max(-1, affinity.score / 8));
    }
    const hourCount = affinity.hours[bucket] ?? 0;
    if (hourCount > 0) {
      hourArtists.set(artistKey, hourCount);
      if (hourCount > maxHourPlays) maxHourPlays = hourCount;
    }
  }
  if (maxHourPlays > 0) {
    for (const [artistKey, count] of hourArtists.entries()) {
      hourArtists.set(artistKey, count / maxHourPlays);
    }
  }

  for (const [artistKey, count] of Object.entries(state.spotifyArtists)) {
    rawArtistScores.set(artistKey, (rawArtistScores.get(artistKey) ?? 0) + Math.min(8, 1.2 + Math.log1p(count) * 1.4));
  }

  for (const track of getCachedSpotifyTracks()) {
    familiarTrackIds.add(track.videoId);
    const sig = trackSignature(track.title, track.artists.map((a) => a.name).join(', '));
    if (sig) familiarTrackKeys.add(sig);
    for (const a of track.artists) addArtistAffinity(rawArtistScores, a.name, 1.2);
    if (!seenCandidateIds.has(track.videoId)) {
      seenCandidateIds.add(track.videoId);
      favoriteCandidates.push(track);
    }
  }

  extractCachedYouTubeTaste(
    rawArtistScores,
    familiarTrackIds,
    familiarTrackKeys,
    favoriteCandidates,
    seenCandidateIds,
  );

  const summaries = await Promise.all(PERIOD_WEIGHTS.map((item) => fetchStatsSafely(item.period)));
  summaries.forEach((summary, idx) => {
    if (!summary) return;
    const weight = PERIOD_WEIGHTS[idx]!.weight;
    const topSongs = summary.songs.slice(0, 50);
    topSongs.forEach((song, rank) => {
      const rankDecay = Math.max(0.25, 1 - rank * 0.015);
      const signal = (Math.log1p(song.plays) * 1.4 + Math.min(8, song.ms / 180_000)) * weight * rankDecay;
      addArtistAffinity(rawArtistScores, song.artist, signal);
      if (isPlayableYouTubeId(song.videoId)) {
        familiarTrackIds.add(song.videoId);
        const sig = trackSignature(song.title, song.artist);
        if (sig) familiarTrackKeys.add(sig);
        if (!seenCandidateIds.has(song.videoId)) {
          seenCandidateIds.add(song.videoId);
          favoriteCandidates.push(rankedSongToTrack(song));
        }
      }
    });
    summary.artists.slice(0, 35).forEach((artist, rank) => {
      const rankDecay = Math.max(0.3, 1 - rank * 0.02);
      const signal = (Math.log1p(artist.plays) * 1.6 + Math.min(10, artist.ms / 300_000)) * weight * rankDecay;
      addArtistAffinity(rawArtistScores, artist.title, signal);
    });
  });

  // Normalize positive artist affinity to 0..1 using log scaling, then merge any negative penalties.
  let maxRaw = 0;
  for (const val of rawArtistScores.values()) {
    if (val > maxRaw) maxRaw = val;
  }
  const denom = maxRaw > 0 ? Math.log1p(maxRaw) : 1;
  const artistScores = new Map<string, number>();
  for (const [artistKey, raw] of rawArtistScores.entries()) {
    const positive = raw > 0 ? Math.min(1, Math.log1p(raw) / denom) : 0;
    const penalty = negativeArtistPenalties.get(artistKey) ?? 0;
    artistScores.set(artistKey, Math.max(-1, positive + penalty));
  }
  for (const [artistKey, penalty] of negativeArtistPenalties.entries()) {
    if (!artistScores.has(artistKey)) {
      artistScores.set(artistKey, penalty);
    }
  }

  return {
    artistScores,
    familiarTrackIds,
    familiarTrackKeys,
    favoriteCandidates: favoriteCandidates.slice(0, 120),
    blockedTrackIds,
    recentPlayedAt,
    hourArtists,
    cooccurrence: state.cooccurrence,
    feedbackByTrack: state.tracks,
  };
}
