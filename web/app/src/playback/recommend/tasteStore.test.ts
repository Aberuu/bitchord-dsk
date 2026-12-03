// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import type { Track } from '@/data/music/types';
import {
  DEFAULT_AUTOPLAY_MODE,
  normalizeAutoplayMode,
  tasteStore,
  timeBucketForHour,
  trackSignature,
} from './tasteStore';

function makeTrack(videoId: string, artistName: string, title = `Song ${videoId}`, durationSec = 200): Track {
  return {
    videoId,
    title,
    artists: [{ name: artistName, id: null }],
    album: null,
    durationSec,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

describe('tasteStore', () => {
  beforeEach(() => {
    localStorage.clear();
    tasteStore.resetFeedback();
  });

  it('normalizes AutoplayMode with More familiar as default', () => {
    expect(DEFAULT_AUTOPLAY_MODE).toBe('familiar');
    expect(normalizeAutoplayMode(undefined)).toBe('familiar');
    expect(normalizeAutoplayMode('invalid')).toBe('familiar');
    expect(normalizeAutoplayMode('balanced')).toBe('balanced');
    expect(normalizeAutoplayMode('discovery')).toBe('discovery');
  });

  it('records completions, time-of-day buckets, and artist co-occurrence', () => {
    const prev = makeTrack('t1', 'NIKI');
    const curr = makeTrack('t2', 'keshi');
    const eveningMs = new Date(2026, 5, 10, 20, 30, 0).getTime();

    expect(timeBucketForHour(20)).toBe('evening');
    const recorded = tasteStore.recordCompletion(curr, 0.85, 170, prev, eveningMs);
    expect(recorded).toBe(true);

    const state = tasteStore.getState();
    expect(state.tracks.t2?.completions).toBe(1);
    expect(state.artists.keshi?.score).toBeGreaterThan(1);
    expect(state.artists.keshi?.hours.evening).toBe(1);
    expect(state.cooccurrence.niki?.keshi).toBe(1);
    expect(state.cooccurrence.keshi?.niki).toBe(1);
  });

  it('ignores non-enjoyed short samples for completion but catches early skips and dislikes', () => {
    const t = makeTrack('skip1', 'Bad Match', 'Noise', 240);
    const now = 1_700_000_000_000;

    expect(tasteStore.recordCompletion(t, 0.2, 48, null, now)).toBe(false);
    expect(tasteStore.recordEarlySkip(t, 12, 240, now)).toBe(true);

    let state = tasteStore.getState();
    expect(state.tracks.skip1?.earlySkips).toBe(1);
    expect(state.tracks.skip1?.dislikedUntilMs).toBeGreaterThan(now + 6 * 86_400_000);
    expect(state.artists['bad match']?.score).toBeLessThan(0);

    tasteStore.recordDislike(t, now);
    state = tasteStore.getState();
    expect(state.tracks.skip1?.dislikedUntilMs).toBeGreaterThan(now + 29 * 86_400_000);
    expect(state.artists['bad match']?.dislikes).toBe(1);
  });

  it('ingests Spotify library tracks and resets feedback cleanly', () => {
    tasteStore.ingestSpotifyTracks([
      { title: 'Die For You (Official Video)', artist: 'Joji, Dhruv' },
      { title: 'Sanctuary', artist: 'Joji' },
    ]);
    tasteStore.recordLike(makeTrack('yt1', 'Joji', 'Sanctuary'), true);

    let state = tasteStore.getState();
    expect(state.spotifyArtists.joji).toBe(2);
    expect(state.spotifyTrackKeys).toContain(trackSignature('Die For You', 'Joji'));
    expect(state.tracks.yt1?.likes).toBe(1);

    tasteStore.resetFeedback();
    state = tasteStore.getState();
    expect(Object.keys(state.tracks)).toHaveLength(0);
    expect(Object.keys(state.artists)).toHaveLength(0);
    expect(Object.keys(state.spotifyArtists)).toHaveLength(0);
  });
});
