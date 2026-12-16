// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { CustomAlbum } from '@/data/customAlbumsDb';
import type { TasteState } from '@/playback/recommend/tasteStore';
import { applyPortablePlayerSettings, exportPortablePlayerSettings, usePlayer } from '@/state/player';
import { mergeCustomAlbums, mergeTasteStates, type RemoteCustomAlbumRow } from './cloudSync';

function makeAlbum(id: string, title: string, updatedAtMs: number): CustomAlbum {
  return {
    id,
    title,
    artist: 'Test Artist',
    year: '2026',
    description: '',
    coverDataUrl: null,
    tracks: [],
    createdAtMs: 1_000,
    updatedAtMs,
  };
}

describe('BitChord Cloud Sync merge logic', () => {
  it('merges custom albums using LWW timestamps and propagates deletions across devices', () => {
    const localAlbums: CustomAlbum[] = [
      makeAlbum('alb-local-new', 'Worship Mix (Local Edit)', 5_000),
      makeAlbum('alb-shared', 'Old Title', 2_000),
      makeAlbum('alb-deleted-remotely', 'Still Here Locally', 1_500),
    ];
    const localTombstones: Record<string, number> = {
      'alb-deleted-locally': 4_000,
    };

    const remoteRows: RemoteCustomAlbumRow[] = [
      {
        id: 'alb-shared',
        title: 'New Remote Title',
        artist: 'Hill',
        year: '2026',
        description: 'Synced from phone',
        cover_data_url: null,
        tracks_json: [],
        created_at_ms: 1_000,
        updated_at_ms: 3_500,
        deleted_at_ms: null,
      },
      {
        id: 'alb-deleted-remotely',
        title: 'Still Here Locally',
        artist: '',
        year: '',
        description: '',
        cover_data_url: null,
        tracks_json: [],
        created_at_ms: 1_000,
        updated_at_ms: 1_500,
        deleted_at_ms: 3_000,
      },
      {
        id: 'alb-deleted-locally',
        title: 'Deleted On This PC',
        artist: '',
        year: '',
        description: '',
        cover_data_url: null,
        tracks_json: [],
        created_at_ms: 1_000,
        updated_at_ms: 2_500,
        deleted_at_ms: null,
      },
    ];

    const res = mergeCustomAlbums(localAlbums, localTombstones, remoteRows);

    expect(res.localChanged).toBe(true);
    expect(res.mergedAlbums.map((a) => `${a.id}:${a.title}`)).toEqual([
      'alb-local-new:Worship Mix (Local Edit)',
      'alb-shared:New Remote Title',
    ]);
    expect(res.mergedTombstones['alb-deleted-locally']).toBe(4_000);
    expect(res.mergedTombstones['alb-deleted-remotely']).toBe(3_000);
    expect(res.toUpsertRemote.map((r) => `${r.id}:${r.deleted_at_ms ?? 'live'}`)).toEqual([
      'alb-local-new:live',
      'alb-deleted-locally:4000',
    ]);
  });

  it('additively merges Smart AutoPlay taste states without losing play counts or cooccurrence', () => {
    const local: TasteState = {
      version: 1,
      tracks: {
        v1: {
          plays: 4,
          completions: 3,
          earlySkips: 0,
          likes: 1,
          dislikedUntilMs: 0,
          lastPlayedMs: 2_000,
          title: 'Song A',
          artists: ['Artist 1'],
        },
      },
      artists: {
        'artist 1': {
          score: 8,
          plays: 4,
          skips: 0,
          dislikes: 0,
          lastInteractedMs: 2_000,
          hours: { morning: 2, afternoon: 0, evening: 0, night: 0 },
        },
      },
      recentIds: [{ videoId: 'v1', atMs: 2_000 }],
      cooccurrence: { 'artist 1': { 'artist 2': 2 } },
      spotifyArtists: {},
      spotifyTrackKeys: [],
      spotifySyncedAtMs: 0,
    };

    const remote: TasteState = {
      version: 1,
      tracks: {
        v1: {
          plays: 2,
          completions: 1,
          earlySkips: 0,
          likes: 2,
          dislikedUntilMs: 0,
          lastPlayedMs: 5_000,
          title: 'Song A',
          artists: ['Artist 1'],
        },
        v2: {
          plays: 1,
          completions: 1,
          earlySkips: 0,
          likes: 0,
          dislikedUntilMs: 0,
          lastPlayedMs: 4_500,
          title: 'Song B',
          artists: ['Artist 2'],
        },
      },
      artists: {
        'artist 1': {
          score: 12,
          plays: 2,
          skips: 1,
          dislikes: 0,
          lastInteractedMs: 5_000,
          hours: { morning: 1, afternoon: 3, evening: 0, night: 0 },
        },
      },
      recentIds: [
        { videoId: 'v1', atMs: 5_000 },
        { videoId: 'v2', atMs: 4_500 },
      ],
      cooccurrence: { 'artist 1': { 'artist 2': 5, 'artist 3': 1 } },
      spotifyArtists: { 'artist 2': 10 },
      spotifyTrackKeys: ['song b::artist 2'],
      spotifySyncedAtMs: 6_000,
    };

    const merged = mergeTasteStates(local, remote);
    expect(merged.tracks.v1?.plays).toBe(4);
    expect(merged.tracks.v1?.likes).toBe(2);
    expect(merged.tracks.v2?.title).toBe('Song B');
    expect(merged.artists['artist 1']?.score).toBe(12);
    expect(merged.artists['artist 1']?.hours).toEqual({
      morning: 2,
      afternoon: 3,
      evening: 0,
      night: 0,
    });
    expect(merged.cooccurrence['artist 1']).toEqual({ 'artist 2': 5, 'artist 3': 1 });
    expect(merged.recentIds).toEqual([
      { videoId: 'v2', atMs: 4_500 },
      { videoId: 'v1', atMs: 5_000 },
    ]);
    expect(merged.spotifyArtists).toEqual({ 'artist 2': 10 });
  });

  it('syncs portable playback settings while keeping local audio hardware routing untouched', () => {
    const exported = exportPortablePlayerSettings();
    expect(exported).not.toHaveProperty('desktopOutputMode');
    expect(exported).not.toHaveProperty('preferUsbDac');

    usePlayer.setState({ desktopOutputMode: 'wasapi_exclusive' });
    applyPortablePlayerSettings({
      autoplayMode: 'discovery',
      autoplayQueueSize: 30,
      crossfadeSec: 6,
      automix: false,
      streamingQuality: 'high',
    });

    const state = usePlayer.getState();
    expect(state.autoplayMode).toBe('discovery');
    expect(state.autoplayQueueSize).toBe(30);
    expect(state.crossfadeSec).toBe(6);
    expect(state.streamingQuality).toBe('high');
    expect(state.desktopOutputMode).toBe('wasapi_exclusive');
  });
});
