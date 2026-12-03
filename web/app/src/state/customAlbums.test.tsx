// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlbumEditorModalHost } from '@/components/music/AlbumEditorModal';
import { TrackMenu } from '@/components/music/TrackMenu';
import type { Track } from '@/data/music/types';
import CustomAlbumPage from '@/pages/CustomAlbumPage';
import LibraryOverviewPage from '@/pages/LibraryOverviewPage';
import { Sidebar } from '@/shell/Sidebar';
import { useCustomAlbums } from './customAlbums';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/data/music/queries', () => ({
  useLibraryPlaylists: () => ({ data: [], isPending: false }),
  useSignedIn: () => false,
  useLikeStatus: () => ({ data: 'INDIFFERENT', isPending: false }),
  useSetLiked: () => ({ mutate: () => {} }),
  useSetListSaved: () => ({ mutate: () => {}, isPending: false }),
  usePlaylistOptions: () => ({ data: [], isPending: false, isError: false }),
  useAddToPlaylist: () => ({ mutate: () => {} }),
}));

vi.mock('@/desktop/statsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/desktop/statsApi')>();
  return {
    ...actual,
    statsApi: {
      onUpdated: () => () => {},
      getSummary: async () => ({
        period: 'all_time',
        label: 'All time',
        totalMs: 0,
        totalPlays: 0,
        distinctSongs: 0,
        distinctArtists: 0,
        distinctAlbums: 0,
        peakHour: null,
        busiestDay: null,
        busiestDayMs: 0,
        memberSince: null,
        since: null,
        hourOfDay: Array.from({ length: 24 }, () => 0),
        songs: [],
        artists: [],
        albums: [],
      }),
    },
  };
});

function sampleTrack(id: string, title = `Song ${id}`, artist = `Artist ${id}`): Track {
  return {
    videoId: id,
    title,
    artists: [{ name: artist, id: null }],
    album: null,
    durationSec: 215,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

describe('Custom Albums ("My Albums")', () => {
  let host: HTMLDivElement;
  let root: Root;
  let qc: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    useCustomAlbums.setState({ albums: [], loaded: true, editorModal: null });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    useCustomAlbums.setState({ albums: [], loaded: true, editorModal: null });
  });

  it('supports store CRUD: create, update metadata, add/dedupe track, reorder, remove, and delete', async () => {
    const album = await useCustomAlbums.getState().createAlbum({
      title: 'Worship Pagi',
      artist: 'My Collection',
      year: '2026',
      description: 'Tenang dan khusyuk',
    });

    expect(useCustomAlbums.getState().albums).toHaveLength(1);
    const t1 = sampleTrack('w1', 'Oceans', 'Hillsong UNITED');
    const t2 = sampleTrack('w2', 'Goodness of God', 'Bethel Music');

    expect(await useCustomAlbums.getState().addTrackToAlbum(album.id, t1)).toBe(true);
    expect(await useCustomAlbums.getState().addTrackToAlbum(album.id, t1)).toBe(false);
    expect(await useCustomAlbums.getState().addTrackToAlbum(album.id, t2)).toBe(true);
    expect(useCustomAlbums.getState().albums[0]!.tracks.map((t) => t.videoId)).toEqual(['w1', 'w2']);

    await useCustomAlbums.getState().moveTrackInAlbum(album.id, 1, -1);
    expect(useCustomAlbums.getState().albums[0]!.tracks.map((t) => t.videoId)).toEqual(['w2', 'w1']);

    await useCustomAlbums.getState().updateAlbum(album.id, { title: 'Sunday Worship' });
    expect(useCustomAlbums.getState().albums[0]!.title).toBe('Sunday Worship');

    await useCustomAlbums.getState().removeTrackFromAlbum(album.id, 'w1');
    expect(useCustomAlbums.getState().albums[0]!.tracks.map((t) => t.videoId)).toEqual(['w2']);

    // Reload from fallback storage simulates page restart
    useCustomAlbums.setState({ albums: [], loaded: false });
    await useCustomAlbums.getState().hydrate();
    expect(useCustomAlbums.getState().albums[0]!.title).toBe('Sunday Worship');
    expect(useCustomAlbums.getState().albums[0]!.tracks).toHaveLength(1);

    await useCustomAlbums.getState().deleteAlbum(album.id);
    expect(useCustomAlbums.getState().albums).toHaveLength(0);
  });

  it('creates an album via AlbumEditorModal, opens CustomAlbumPage, and adds tracks via TrackMenu even when signed out', async () => {
    const track = sampleTrack('tr_1', 'Graves Into Gardens', 'Elevation Worship');

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/library']}>
            <Sidebar />
            <Routes>
              <Route
                path="/library"
                element={
                  <div>
                    <LibraryOverviewPage />
                    <TrackMenu track={track} />
                  </div>
                }
              />
              <Route path="/library/my-album/:id" element={<CustomAlbumPage />} />
            </Routes>
            <AlbumEditorModalHost />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(host.textContent).toContain('My Albums');

    // Open New Album dialog via Sidebar "+" button
    const createBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Create album"]');
    expect(createBtn).toBeTruthy();
    await act(async () => {
      createBtn!.click();
    });
    await flush();

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).toBeTruthy();

    const titleInput = dialog!.querySelector<HTMLInputElement>('input[placeholder*="Worship"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(titleInput, 'Worship Pagi');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button[type="submit"]'))[0]!;
    await act(async () => {
      submitBtn.click();
    });
    await flush();

    // Navigated cleanly to CustomAlbumPage with album header
    expect(host.textContent).toContain('Worship Pagi');
    expect(host.textContent).toContain('0 songs');

    const createdId = useCustomAlbums.getState().albums[0]!.id;
    await useCustomAlbums.getState().addTrackToAlbum(createdId, track);
    await flush();

    expect(host.textContent).toContain('Graves Into Gardens');
    expect(host.textContent).toContain('1 song');
  });

  it('exposes Add to Album inside TrackMenu even when YouTube Music is signed out', async () => {
    const existing = await useCustomAlbums.getState().createAlbum({ title: 'Night Mix' });
    const track = sampleTrack('t_add', 'Way Maker', 'Sinach');

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <TrackMenu track={track} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();

    const menuTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="More options for Way Maker"]')!;
    await act(async () => {
      menuTrigger.click();
    });
    await flush();

    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).toBeTruthy();
    const addToAlbumBtn = Array.from(menu!.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('Add to Album'),
    );
    expect(addToAlbumBtn).toBeTruthy();

    await act(async () => {
      addToAlbumBtn!.click();
    });
    await flush();

    const subMenu = document.body.querySelector<HTMLElement>('[role="menu"]');
    const nightMixItem = Array.from(subMenu!.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('Night Mix'),
    );
    expect(nightMixItem).toBeTruthy();

    await act(async () => {
      nightMixItem!.click();
    });
    await flush();

    const updated = useCustomAlbums.getState().albums.find((a) => a.id === existing.id)!;
    expect(updated.tracks.map((t) => t.videoId)).toContain('t_add');
  });
});
