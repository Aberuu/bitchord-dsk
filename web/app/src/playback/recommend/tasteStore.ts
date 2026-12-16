import type { Track } from '@/data/music/types';
import { artistLine, artistSet, normalisedTitle } from '@/playback/queue/builder';

export type AutoplayMode = 'familiar' | 'balanced' | 'discovery';

export const AUTOPLAY_MODE_CHOICES = ['familiar', 'balanced', 'discovery'] as const;
export const DEFAULT_AUTOPLAY_MODE: AutoplayMode = 'familiar';

export const AUTOPLAY_MODE_LABELS: Record<AutoplayMode, string> = {
  familiar: 'More familiar',
  balanced: 'Balanced',
  discovery: 'More discovery',
};

export const AUTOPLAY_MODE_DESCRIPTIONS: Record<AutoplayMode, string> = {
  familiar: 'Prioritizes favorites and closely related artists in your vibe',
  balanced: 'Mixes familiar favorites with fresh discoveries',
  discovery: 'Explores newer artists matched to your taste',
};

/** Validates a persisted or user-selected AutoPlay personalization mode. */
export function normalizeAutoplayMode(value: unknown): AutoplayMode {
  if (value === 'familiar' || value === 'balanced' || value === 'discovery') return value;
  return DEFAULT_AUTOPLAY_MODE;
}

export type TimeBucket = 'morning' | 'afternoon' | 'evening' | 'night';

export interface TrackFeedback {
  plays: number;
  completions: number;
  earlySkips: number;
  likes: number;
  dislikedUntilMs: number;
  lastPlayedMs: number;
  title: string;
  artists: string[];
}

export interface ArtistAffinity {
  score: number;
  plays: number;
  skips: number;
  dislikes: number;
  lastInteractedMs: number;
  hours: Record<TimeBucket, number>;
}

export interface RecentPlayEntry {
  videoId: string;
  atMs: number;
}

export interface TasteState {
  version: 1;
  tracks: Record<string, TrackFeedback>;
  artists: Record<string, ArtistAffinity>;
  recentIds: RecentPlayEntry[];
  cooccurrence: Record<string, Record<string, number>>;
  spotifyArtists: Record<string, number>;
  spotifyTrackKeys: string[];
  spotifySyncedAtMs: number;
}

const STORAGE_KEY = 'bitchord:taste-profile:v1';
const DAY_MS = 24 * 60 * 60 * 1000;
const SKIP_COOLDOWN_MS = 7 * DAY_MS;
const REMOVE_COOLDOWN_MS = 3 * DAY_MS;
const DISLIKE_COOLDOWN_MS = 30 * DAY_MS;
const MAX_TRACKS = 300;
const MAX_ARTISTS = 200;
const MAX_RECENT_IDS = 150;
const MAX_COOC_ARTISTS = 80;
const MAX_COOC_NEIGHBORS = 15;
const MAX_SPOTIFY_KEYS = 600;
const MAX_SPOTIFY_ARTISTS = 250;

const IGNORED_ARTISTS = new Set(['unknown', 'unknown artist', 'various artists', 'va']);

let memoryFallback: TasteState | null = null;
const tasteListeners = new Set<() => void>();

export function subscribeTasteChanges(listener: () => void): () => void {
  tasteListeners.add(listener);
  return () => tasteListeners.delete(listener);
}

function emptyHours(): Record<TimeBucket, number> {
  return { morning: 0, afternoon: 0, evening: 0, night: 0 };
}

function emptyState(): TasteState {
  return {
    version: 1,
    tracks: {},
    artists: {},
    recentIds: [],
    cooccurrence: {},
    spotifyArtists: {},
    spotifyTrackKeys: [],
    spotifySyncedAtMs: 0,
  };
}

/** Maps a wall-clock hour (0-23) to a coarse listening period bucket. */
export function timeBucketForHour(hour: number): TimeBucket {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (h >= 5 && h <= 11) return 'morning';
  if (h >= 12 && h <= 17) return 'afternoon';
  if (h >= 18 && h <= 22) return 'evening';
  return 'night';
}

export function extractArtistKeys(artistText: string): string[] {
  return [...artistSet(artistText)].filter((name) => name.length > 0 && !IGNORED_ARTISTS.has(name));
}

export function trackArtists(track: Pick<Track, 'artists'>): string[] {
  return extractArtistKeys(artistLine(track as Track));
}

/** Canonical matching key so YouTube and Spotify versions of a song align by title + lead artist. */
export function trackSignature(title: string, artist: string): string {
  const normTitle = normalisedTitle(title);
  const primary = extractArtistKeys(artist)[0] ?? '';
  return normTitle && primary ? `${normTitle}::${primary}` : '';
}

function isEarlySkip(playedSec: number, durationSec: number | null): boolean {
  if (playedSec < 25) return true;
  if (durationSec !== null && Number.isFinite(durationSec) && durationSec >= 60) {
    return playedSec / durationSec < 0.25;
  }
  return false;
}

function sanitizeState(raw: unknown): TasteState {
  if (!raw || typeof raw !== 'object') return emptyState();
  const obj = raw as Partial<TasteState>;
  return {
    version: 1,
    tracks: obj.tracks && typeof obj.tracks === 'object' ? obj.tracks : {},
    artists: obj.artists && typeof obj.artists === 'object' ? obj.artists : {},
    recentIds: Array.isArray(obj.recentIds) ? obj.recentIds.slice(-MAX_RECENT_IDS) : [],
    cooccurrence: obj.cooccurrence && typeof obj.cooccurrence === 'object' ? obj.cooccurrence : {},
    spotifyArtists: obj.spotifyArtists && typeof obj.spotifyArtists === 'object' ? obj.spotifyArtists : {},
    spotifyTrackKeys: Array.isArray(obj.spotifyTrackKeys) ? obj.spotifyTrackKeys.slice(0, MAX_SPOTIFY_KEYS) : [],
    spotifySyncedAtMs: typeof obj.spotifySyncedAtMs === 'number' && Number.isFinite(obj.spotifySyncedAtMs) ? obj.spotifySyncedAtMs : 0,
  };
}

function loadState(): TasteState {
  try {
    if (typeof localStorage === 'undefined') {
      return memoryFallback ? sanitizeState(memoryFallback) : emptyState();
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    return sanitizeState(JSON.parse(raw));
  } catch {
    return memoryFallback ? sanitizeState(memoryFallback) : emptyState();
  }
}

function pruneRecordByScore<T>(
  record: Record<string, T>,
  maxEntries: number,
  rankOf: (value: T) => number,
): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  keys.sort((a, b) => rankOf(record[b]!) - rankOf(record[a]!));
  const kept: Record<string, T> = {};
  for (const key of keys.slice(0, maxEntries)) kept[key] = record[key]!;
  return kept;
}

function saveState(state: TasteState, notify = true): void {
  state.tracks = pruneRecordByScore(
    state.tracks,
    MAX_TRACKS,
    (t) => t.lastPlayedMs + (t.dislikedUntilMs > Date.now() ? 1e11 : 0) + t.likes * 1e9,
  );
  state.artists = pruneRecordByScore(
    state.artists,
    MAX_ARTISTS,
    (a) => a.lastInteractedMs + Math.abs(a.score) * 1e8,
  );
  state.recentIds = state.recentIds.slice(-MAX_RECENT_IDS);

  const coocKeys = Object.keys(state.cooccurrence);
  if (coocKeys.length > MAX_COOC_ARTISTS) {
    coocKeys.sort((a, b) => {
      const sumA = Object.values(state.cooccurrence[a]!).reduce((s, v) => s + v, 0);
      const sumB = Object.values(state.cooccurrence[b]!).reduce((s, v) => s + v, 0);
      return sumB - sumA;
    });
    const keptCooc: Record<string, Record<string, number>> = {};
    for (const key of coocKeys.slice(0, MAX_COOC_ARTISTS)) keptCooc[key] = state.cooccurrence[key]!;
    state.cooccurrence = keptCooc;
  }

  memoryFallback = state;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    // Storage quota or restricted webview still preserves in-session taste state.
  }
  if (notify) {
    tasteListeners.forEach((listener) => listener());
  }
}

function ensureTrack(state: TasteState, track: Track): TrackFeedback {
  const artists = trackArtists(track);
  const existing = state.tracks[track.videoId];
  if (existing) {
    if (!existing.title && track.title) existing.title = track.title;
    if (!existing.artists.length && artists.length) existing.artists = artists;
    return existing;
  }
  const created: TrackFeedback = {
    plays: 0,
    completions: 0,
    earlySkips: 0,
    likes: 0,
    dislikedUntilMs: 0,
    lastPlayedMs: 0,
    title: track.title,
    artists,
  };
  state.tracks[track.videoId] = created;
  return created;
}

function ensureArtist(state: TasteState, key: string): ArtistAffinity {
  const existing = state.artists[key];
  if (existing) {
    existing.hours = { ...emptyHours(), ...existing.hours };
    return existing;
  }
  const created: ArtistAffinity = {
    score: 0,
    plays: 0,
    skips: 0,
    dislikes: 0,
    lastInteractedMs: 0,
    hours: emptyHours(),
  };
  state.artists[key] = created;
  return created;
}

function addCooccurrence(state: TasteState, fromArtists: readonly string[], toArtists: readonly string[]): void {
  for (const a of fromArtists) {
    for (const b of toArtists) {
      if (a === b) continue;
      const forward = (state.cooccurrence[a] ??= {});
      forward[b] = (forward[b] ?? 0) + 1;
      const keys = Object.keys(forward);
      if (keys.length > MAX_COOC_NEIGHBORS) {
        keys.sort((x, y) => forward[y]! - forward[x]!);
        const trimmed: Record<string, number> = {};
        for (const k of keys.slice(0, MAX_COOC_NEIGHBORS)) trimmed[k] = forward[k]!;
        state.cooccurrence[a] = trimmed;
      }
    }
  }
}

export const tasteStore = {
  getState(): TasteState {
    return loadState();
  },

  recordPlayed(track: Track, nowMs = Date.now()): void {
    if (!track.videoId) return;
    const state = loadState();
    const entry = ensureTrack(state, track);
    entry.plays += 1;
    entry.lastPlayedMs = nowMs;

    state.recentIds = state.recentIds.filter((item) => item.videoId !== track.videoId);
    state.recentIds.push({ videoId: track.videoId, atMs: nowMs });
    if (state.recentIds.length > MAX_RECENT_IDS) {
      state.recentIds = state.recentIds.slice(-MAX_RECENT_IDS);
    }

    saveState(state);
  },

  recordCompletion(
    track: Track,
    completedRatio: number,
    playedSec: number,
    previousTrack?: Track | null,
    nowMs = Date.now(),
  ): boolean {
    if (!track.videoId) return false;
    const enjoyed = completedRatio >= 0.72 || playedSec >= 110;
    if (!enjoyed) return false;

    const state = loadState();
    const bucket = timeBucketForHour(new Date(nowMs).getHours());
    const entry = ensureTrack(state, track);
    entry.completions += 1;
    entry.lastPlayedMs = nowMs;
    if (entry.dislikedUntilMs <= nowMs) entry.dislikedUntilMs = 0;

    const artists = trackArtists(track);
    for (const key of artists) {
      const artist = ensureArtist(state, key);
      artist.score = Math.min(40, artist.score + 1.2);
      artist.plays += 1;
      artist.lastInteractedMs = nowMs;
      artist.hours[bucket] = (artist.hours[bucket] ?? 0) + 1;
    }

    if (previousTrack && previousTrack.videoId !== track.videoId) {
      const prevArtists = trackArtists(previousTrack);
      addCooccurrence(state, prevArtists, artists);
      addCooccurrence(state, artists, prevArtists);
    }

    saveState(state);
    return true;
  },

  recordManualIntent(track: Track, weight = 1.5, nowMs = Date.now()): void {
    if (!track.videoId) return;
    const state = loadState();
    const bucket = timeBucketForHour(new Date(nowMs).getHours());
    const entry = ensureTrack(state, track);
    entry.dislikedUntilMs = 0;
    entry.lastPlayedMs = Math.max(entry.lastPlayedMs, nowMs);

    for (const key of trackArtists(track)) {
      const artist = ensureArtist(state, key);
      artist.score = Math.min(40, artist.score + weight);
      artist.lastInteractedMs = nowMs;
      artist.hours[bucket] = (artist.hours[bucket] ?? 0) + 0.5;
    }
    saveState(state);
  },

  recordLike(track: Pick<Track, 'videoId' | 'title' | 'artists'>, liked: boolean, nowMs = Date.now()): void {
    if (!track.videoId) return;
    const state = loadState();
    const asTrack: Track = {
      videoId: track.videoId,
      title: track.title,
      artists: track.artists,
      album: null,
      durationSec: null,
      explicit: false,
      thumbnail: null,
      index: null,
      plays: null,
    };
    const entry = ensureTrack(state, asTrack);
    if (liked) {
      entry.likes += 1;
      entry.dislikedUntilMs = 0;
    } else {
      entry.likes = Math.max(0, entry.likes - 1);
    }
    for (const key of trackArtists(asTrack)) {
      const artist = ensureArtist(state, key);
      artist.score = liked ? Math.min(40, artist.score + 2.5) : Math.max(-20, artist.score - 0.8);
      artist.lastInteractedMs = nowMs;
    }
    saveState(state);
  },

  recordEarlySkip(track: Track, playedSec: number, durationSec: number | null, nowMs = Date.now()): boolean {
    if (!track.videoId || !isEarlySkip(playedSec, durationSec)) return false;
    const state = loadState();
    const entry = ensureTrack(state, track);
    entry.earlySkips += 1;
    entry.dislikedUntilMs = Math.max(entry.dislikedUntilMs, nowMs + SKIP_COOLDOWN_MS);
    entry.lastPlayedMs = nowMs;

    for (const key of trackArtists(track)) {
      const artist = ensureArtist(state, key);
      artist.score = Math.max(-25, artist.score - 0.7);
      artist.skips += 1;
      artist.lastInteractedMs = nowMs;
    }
    saveState(state);
    return true;
  },

  recordDislike(track: Track, nowMs = Date.now()): void {
    if (!track.videoId) return;
    const state = loadState();
    const entry = ensureTrack(state, track);
    entry.dislikedUntilMs = Math.max(entry.dislikedUntilMs, nowMs + DISLIKE_COOLDOWN_MS);
    entry.earlySkips += 2;

    for (const key of trackArtists(track)) {
      const artist = ensureArtist(state, key);
      artist.score = Math.max(-30, artist.score - 2.0);
      artist.dislikes += 1;
      artist.lastInteractedMs = nowMs;
    }
    saveState(state);
  },

  recordRemovedFromQueue(track: Track, nowMs = Date.now()): void {
    if (!track.videoId) return;
    const state = loadState();
    const entry = ensureTrack(state, track);
    entry.dislikedUntilMs = Math.max(entry.dislikedUntilMs, nowMs + REMOVE_COOLDOWN_MS);

    for (const key of trackArtists(track)) {
      const artist = ensureArtist(state, key);
      artist.score = Math.max(-25, artist.score - 0.35);
      artist.skips += 1;
      artist.lastInteractedMs = nowMs;
    }
    saveState(state);
  },

  ingestSpotifyTracks(
    tracks: readonly { title: string; artist: string }[],
    nowMs = Date.now(),
  ): void {
    if (!tracks.length) return;
    const state = loadState();
    const keySet = new Set(state.spotifyTrackKeys);
    for (const item of tracks) {
      for (const artistKey of extractArtistKeys(item.artist)) {
        state.spotifyArtists[artistKey] = Math.min(50, (state.spotifyArtists[artistKey] ?? 0) + 1);
      }
      const sig = trackSignature(item.title, item.artist);
      if (sig) keySet.add(sig);
    }
    state.spotifyArtists = pruneRecordByScore(state.spotifyArtists, MAX_SPOTIFY_ARTISTS, (v) => v);
    state.spotifyTrackKeys = [...keySet].slice(-MAX_SPOTIFY_KEYS);
    state.spotifySyncedAtMs = nowMs;
    saveState(state);
  },

  resetFeedback(): void {
    saveState(emptyState());
  },

  importState(next: unknown, opts?: { notify?: boolean }): TasteState {
    const sanitized = sanitizeState(next);
    saveState(sanitized, opts?.notify ?? false);
    return sanitized;
  },
};
