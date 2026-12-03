import { describe, expect, it } from 'vitest';
import type { Track } from '@/data/music/types';
import type { CandidateOrigin, CandidatePool } from './candidateSources';
import { selectSmartQueue } from './ranker';
import type { TasteProfile } from './tasteProfile';
import { trackSignature } from './tasteStore';

function track(videoId: string, artist: string, title = `Song ${videoId}`): Track {
  return {
    videoId,
    title,
    artists: [{ name: artist, id: null }],
    album: null,
    durationSec: 210,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

function emptyProfile(): TasteProfile {
  return {
    artistScores: new Map(),
    familiarTrackIds: new Set(),
    familiarTrackKeys: new Set(),
    favoriteCandidates: [],
    blockedTrackIds: new Set(),
    recentPlayedAt: new Map(),
    hourArtists: new Map(),
    cooccurrence: {},
    feedbackByTrack: {},
  };
}

function origin(
  t: Track,
  sources: CandidateOrigin['sources'],
  primaryRank: number | null = null,
): CandidateOrigin {
  return {
    track: t,
    isVideo: false,
    sources,
    primaryRank,
    anchorRank: sources.has('session_anchor') ? 0 : null,
  };
}

describe('Smart AutoPlay ranker', () => {
  it('ranks multi-source consensus + user favorite artists higher in More familiar mode', () => {
    const seed = track('seed', 'Lany');
    const profile = emptyProfile();
    profile.artistScores.set('keshi', 0.95);
    profile.familiarTrackIds.add('c_fav');

    const pool: CandidatePool = {
      seedIsVideo: false,
      similarArtists: new Set(['keshi']),
      resolvedSeedVideoId: 'seed',
      items: [
        origin(track('c_generic', 'Random One'), new Set(['primary_radio']), 0),
        origin(track('c_fav', 'keshi', 'LIMBO'), new Set(['primary_radio', 'related']), 4),
      ],
    };

    const familiarOrder = selectSmartQueue({
      seed,
      sessionAnchor: null,
      existing: [seed],
      pool,
      profile,
      mode: 'familiar',
      limit: 2,
      random: () => 0.1,
    });

    expect(familiarOrder.map((r) => r.track.videoId)).toEqual(['c_fav', 'c_generic']);
  });

  it('pushes fresh discoveries ahead of already-familiar repeats in More discovery mode', () => {
    const seed = track('seed', 'Joji');
    const profile = emptyProfile();
    profile.familiarTrackIds.add('already_known');
    profile.familiarTrackKeys.add(trackSignature('Old Favorite', 'Artist B'));
    profile.recentPlayedAt.set('already_known', 1_000_000 - 2 * 3600_000);

    const pool: CandidatePool = {
      seedIsVideo: false,
      similarArtists: new Set(['fresh artist']),
      resolvedSeedVideoId: 'seed',
      items: [
        origin(track('already_known', 'Artist B', 'Old Favorite'), new Set(['primary_radio']), 1),
        origin(track('fresh_pick', 'Fresh Artist', 'New Gem'), new Set(['primary_radio', 'related']), 2),
      ],
    };

    const picks = selectSmartQueue({
      seed,
      sessionAnchor: null,
      existing: [seed],
      pool,
      profile,
      mode: 'discovery',
      limit: 2,
      nowMs: 1_000_000,
      random: () => 0.2,
    });

    expect(picks[0]!.track.videoId).toBe('fresh_pick');
  });

  it('excludes blocked/disliked tracks and enforces spacing between same artists', () => {
    const seed = track('seed', 'Seed Artist');
    const profile = emptyProfile();
    profile.blockedTrackIds.add('blocked_id');
    profile.artistScores.set('repeat artist', 0.9);

    const pool: CandidatePool = {
      seedIsVideo: false,
      similarArtists: new Set(),
      resolvedSeedVideoId: 'seed',
      items: [
        origin(track('blocked_id', 'Blocked Artist'), new Set(['primary_radio']), 0),
        origin(track('r1', 'Repeat Artist', 'One'), new Set(['primary_radio']), 0),
        origin(track('r2', 'Repeat Artist', 'Two'), new Set(['primary_radio']), 1),
        origin(track('d1', 'Distinct A'), new Set(['primary_radio']), 3),
        origin(track('d2', 'Distinct B'), new Set(['primary_radio']), 4),
        origin(track('d3', 'Distinct C'), new Set(['primary_radio']), 5),
      ],
    };

    const picks = selectSmartQueue({
      seed,
      sessionAnchor: null,
      existing: [seed],
      pool,
      profile,
      mode: 'familiar',
      limit: 5,
      random: () => 0.1,
    });

    expect(picks.some((p) => p.track.videoId === 'blocked_id')).toBe(false);
    const repeatIndices = picks
      .map((p, idx) => (p.track.artists[0]!.name === 'Repeat Artist' ? idx : -1))
      .filter((i) => i >= 0);
    expect(repeatIndices).toHaveLength(2);
    expect(repeatIndices[1]! - repeatIndices[0]!).toBeGreaterThanOrEqual(4);
  });

  it('works cleanly on a cold-start empty profile without dropping requested slots', () => {
    const seed = track('seed', 'Seed');
    const pool: CandidatePool = {
      seedIsVideo: false,
      similarArtists: new Set(),
      resolvedSeedVideoId: 'seed',
      items: Array.from({ length: 15 }, (_, i) =>
        origin(track(`track_${i}`, `Artist_${i}`), new Set(['primary_radio']), i),
      ),
    };

    const picks = selectSmartQueue({
      seed,
      sessionAnchor: null,
      existing: [seed],
      pool,
      profile: emptyProfile(),
      mode: 'familiar',
      limit: 10,
      random: () => 0.3,
    });

    expect(picks).toHaveLength(10);
  });
});
