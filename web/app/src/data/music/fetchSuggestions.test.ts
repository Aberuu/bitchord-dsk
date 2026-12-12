// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

const browseClientMock = vi.fn();
const anonBrowseClientMock = vi.fn();
const musicClientMock = vi.fn();

vi.mock('@/playback/youtube/innertube', () => ({
  getBrowseInnertube: () => anonBrowseClientMock(),
  getInnertube: () => anonBrowseClientMock(),
  getMusicBrowseClient: () => browseClientMock(),
  getMusicClient: () => musicClientMock(),
  getSignedInnertube: () => musicClientMock(),
}));

import { fetchSuggestions } from './api';

describe('fetchSuggestions YouTube-only behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    browseClientMock.mockReset();
    anonBrowseClientMock.mockReset();
    musicClientMock.mockReset();
  });

  it('uses lightweight YouTube browse client directly without calling backup tracks', async () => {
    browseClientMock.mockResolvedValue({
      music: {
        getSearchSuggestions: vi.fn().mockResolvedValue([
          {
            contents: [
              {
                type: 'SearchSuggestion',
                suggestion: {
                  text: 'tarot feast',
                  runs: [
                    { text: 'tarot', bold: true },
                    { text: ' feast', bold: false },
                  ],
                },
              },
              {
                type: 'MusicResponsiveListItem',
                item_type: 'song',
                id: 'yt-tarot-id',
                title: 'Tarot',
                artists: [{ name: '.Feast', channel_id: 'ch-feast' }],
                album: { name: 'Membangun & Menghancurkan', id: 'alb-1' },
                duration: { seconds: 289 },
                thumbnails: [{ url: 'https://i.ytimg.com/vi/yt-tarot-id/hqdefault.jpg', width: 480, height: 360 }],
              },
            ],
          },
        ]),
      },
    });

    const result = await fetchSuggestions('tarot');
    expect(browseClientMock).toHaveBeenCalledTimes(1);
    expect(result.queries.map((q) => q.text)).toEqual(['tarot feast']);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.id).toBe('yt-tarot-id');
    expect(result.items[0]!.title).toBe('Tarot');
  });

  it('falls back solely to plain YouTube query completions when YouTube browse suggest fails', async () => {
    browseClientMock.mockRejectedValue(new Error('YouTube suggest down'));
    anonBrowseClientMock.mockRejectedValue(new Error('Anonymous suggest down'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(['tarot', ['tarot', 'tarot feast', 'tarot lirik']]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await fetchSuggestions('tarot');
    expect(result.items).toEqual([]);
    expect(result.queries.map((q) => q.text)).toEqual(['tarot', 'tarot feast', 'tarot lirik']);
  });
});
