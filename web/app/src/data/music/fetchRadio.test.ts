import { afterEach, describe, expect, it, vi } from 'vitest';

function rawRadioRow(videoId: string, title: string, artist = `Artist ${videoId}`) {
  return {
    type: 'PlaylistPanelVideo',
    video_id: videoId,
    title: { toString: () => title },
    artists: [{ name: artist, channel_id: null }],
    album: { name: 'Test Album', id: 'MPREb_test' },
    duration: { seconds: 200 },
    badges: [],
    thumbnail: [{ url: `https://example.com/${videoId}.jpg`, width: 120 }],
    endpoint: {
      payload: {
        watchEndpointMusicSupportedConfigs: {
          watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
        },
      },
    },
  };
}

describe('fetchRadio continuation pagination', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('stops after page 1 when minCandidates is omitted or met', async () => {
    const getUpNext = vi.fn(async () => ({
      contents: Array.from({ length: 12 }, (_, i) => rawRadioRow(`p1_${i}`, `Track ${i}`)),
      continuation: 'cont-2',
    }));
    const execute = vi.fn();

    vi.doMock('@/playback/youtube/innertube', () => ({
      getInnertube: vi.fn(),
      getSignedInnertube: vi.fn(),
      getMusicClient: vi.fn(async () => ({
        music: { getUpNext },
        actions: { execute },
      })),
    }));

    const { fetchRadio } = await import('./api');
    const radio = await fetchRadio('seed1');
    expect(radio.candidates).toHaveLength(12);
    expect(execute).not.toHaveBeenCalled();

    const enough = await fetchRadio('seed1', 10);
    expect(enough.candidates).toHaveLength(12);
    expect(execute).not.toHaveBeenCalled();
  });

  it('follows /next continuations up to 3 extra pages, deduplicating videoIds', async () => {
    const getUpNext = vi.fn(async () => ({
      contents: [
        rawRadioRow('seed1', 'Seed Track'),
        ...Array.from({ length: 14 }, (_, i) => rawRadioRow(`t_${i}`, `Song ${i}`)),
      ],
      continuation: 'cont-page-2',
    }));

    const execute = vi.fn(async (_path: string, args: { continuation: string }) => {
      if (args.continuation === 'cont-page-2') {
        return {
          continuation_contents: {
            contents: [
              // Duplicate of t_0 from page 1 should be skipped cleanly.
              rawRadioRow('t_0', 'Song 0'),
              ...Array.from({ length: 12 }, (_, i) => rawRadioRow(`t2_${i}`, `Song 2-${i}`)),
            ],
            continuation: 'cont-page-3',
          },
        };
      }
      if (args.continuation === 'cont-page-3') {
        return {
          continuation_contents: {
            contents: Array.from({ length: 10 }, (_, i) => rawRadioRow(`t3_${i}`, `Song 3-${i}`)),
            continuation: 'cont-page-4',
          },
        };
      }
      return { continuation_contents: { contents: [] } };
    });

    vi.doMock('@/playback/youtube/innertube', () => ({
      getInnertube: vi.fn(),
      getSignedInnertube: vi.fn(),
      getMusicClient: vi.fn(async () => ({
        music: { getUpNext },
        actions: { execute },
      })),
    }));

    const { fetchRadio } = await import('./api');
    const radio = await fetchRadio('seed1', 25);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(radio.candidates).toHaveLength(27);
    expect(new Set(radio.candidates.map((c) => c.track.videoId)).size).toBe(27);

    const larger = await fetchRadio('seed1', 35);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(larger.candidates).toHaveLength(37);
  });

  it('keeps page-1 candidates if continuation throws', async () => {
    const getUpNext = vi.fn(async () => ({
      contents: Array.from({ length: 10 }, (_, i) => rawRadioRow(`p1_${i}`, `Song ${i}`)),
      continuation: 'cont-fail',
    }));
    const execute = vi.fn(async () => {
      throw new Error('Continuation did not have any content');
    });

    vi.doMock('@/playback/youtube/innertube', () => ({
      getInnertube: vi.fn(),
      getSignedInnertube: vi.fn(),
      getMusicClient: vi.fn(async () => ({
        music: { getUpNext },
        actions: { execute },
      })),
    }));

    const { fetchRadio } = await import('./api');
    const radio = await fetchRadio('seed1', 25);
    expect(radio.candidates).toHaveLength(10);
  });
});
