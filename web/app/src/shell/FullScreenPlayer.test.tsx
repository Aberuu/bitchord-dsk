// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Suggestions } from '@/data/music/types';
import { DEFAULT_CAST_SESSION, useCast } from '@/desktop/castStore';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { FullScreenPlayer } from './FullScreenPlayer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockSuggestions: Suggestions = {
  queries: [{ text: 'tarot', typed: 'tarot', rest: '' }],
  items: [
    {
      kind: 'song',
      id: 'song-fs-1',
      title: 'Tarot',
      subtitle: '.Feast',
      artists: [{ name: '.Feast', id: null }],
      album: null,
      thumbnail: null,
      wide: false,
      durationSec: 210,
      explicit: false,
    },
  ],
};

const playTrackSpy = vi.fn();
let mockVideoId: string | null = null;

vi.mock('@/data/apple/motionArt', () => ({
  useTrackMotion: () => null,
}));

vi.mock('@/desktop/useAudioPipeline', () => ({
  useAudioPipeline: () => ({ activeDeviceName: 'Speakers' }),
}));

vi.mock('@/state/video', () => ({
  claimVideoSurface: () => () => {},
  qualityLabel: (height: number) => `${height}p`,
  setVideoQuality: () => {},
  useHasVideo: (videoId: string | null | undefined) => !!videoId && mockVideoId === videoId,
  useVideo: Object.assign(
    (selector: (s: { heights: number[]; quality: 'auto' | number; activeHeight: number | null; videoId: string | null }) => unknown) =>
      selector({ heights: [], quality: 'auto', activeHeight: null, videoId: mockVideoId }),
    { getState: () => ({ videoId: mockVideoId }) },
  ),
}));

vi.mock('@/data/music/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/data/music/queries')>();
  return {
    ...actual,
    useSignedIn: () => false,
    useSuggestions: (q: string) => ({ data: q.trim() ? mockSuggestions : undefined }),
  };
});

vi.mock('@/components/music/play', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/music/play')>();
  return {
    ...actual,
    playTrack: (...args: unknown[]) => playTrackSpy(...args),
  };
});

vi.mock('./LyricsPanel', () => ({
  LyricsPanel: () => <div data-testid="mock-lyrics" />,
}));

vi.mock('./ChordsPanel', () => ({
  ChordsPanel: ({
    variant,
    onToggleWithLyrics,
    onClose,
  }: {
    variant: 'full' | 'strip';
    onToggleWithLyrics?: () => void;
    onClose?: () => void;
  }) => (
    <div data-testid={variant === 'strip' ? 'mock-chords-strip' : 'mock-chords-full'}>
      {onToggleWithLyrics && (
        <button type="button" onClick={onToggleWithLyrics}>
          With lyrics
        </button>
      )}
      {onClose && (
        <button type="button" onClick={onClose}>
          Close strip
        </button>
      )}
    </div>
  ),
}));

vi.mock('./MeshBackdrop', () => ({
  MeshBackdrop: () => <div data-testid="mock-mesh" />,
}));

vi.mock('./NerdStats', () => ({
  MixWindowHighlight: () => null,
  NerdStats: () => null,
}));

describe('FullScreenPlayer exit animation and Ctrl+K search', () => {
  let host: HTMLDivElement;
  let root: Root;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    playTrackSpy.mockReset();
    mockVideoId = null;

    useUi.setState({
      fullScreen: true,
      fullScreenSearchOpen: false,
      castModalOpen: false,
      audioOutputOpen: false,
      guitarChordsEnabled: false,
    });
    useCast.setState({
      support: { supported: false, reason: null, localIp: null, adapterName: null, protocols: [] },
      session: DEFAULT_CAST_SESSION,
      devices: [],
      error: null,
    });
    usePlayer.setState({
      nowPlaying: {
        videoId: 'v-now',
        title: 'Janji Palsu',
        artist: 'Hindia',
        artworkUrl: null,
        durationSec: 205,
        streamInfo: null,
        stream: null,
      },
      status: 'playing',
      volume: 1,
      muted: false,
      bitPerfectStatus: null,
      queue: [],
      index: -1,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useUi.setState({
      fullScreen: false,
      fullScreenSearchOpen: false,
      castModalOpen: false,
      audioOutputOpen: false,
    });
    useCast.setState({
      support: { supported: false, reason: null, localIp: null, adapterName: null, protocols: [] },
      session: DEFAULT_CAST_SESSION,
      devices: [],
      error: null,
    });
    usePlayer.setState({
      nowPlaying: null,
      volume: 1,
      muted: false,
      bitPerfectStatus: null,
      queue: [],
      index: -1,
    });
    vi.useRealTimers();
  });

  function renderFs(exiting: boolean, onExited = vi.fn()) {
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={['/home']}>
            <FullScreenPlayer exiting={exiting} onExited={onExited} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    return onExited;
  }

  it('plays reverse exit animation before unmounting and ignores child animationend events', () => {
    const onExited = renderFs(false);
    const dialog = host.querySelector<HTMLElement>('[data-full-screen]')!;
    expect(dialog.className).toContain('animate-enter');
    expect(dialog.hasAttribute('data-exiting')).toBe(false);

    renderFs(true, onExited);
    expect(dialog.getAttribute('data-exiting')).toBe('true');
    expect(dialog.className).toContain('animate-exit');

    // Child animationend must not dismiss early.
    const child = dialog.querySelector('[aria-label="Lyrics"]')!;
    act(() => {
      child.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(onExited).not.toHaveBeenCalled();

    // Own animationend notifies host immediately (native CSS animationend bubbles).
    act(() => {
      dialog.dispatchEvent(new Event('animationend', { bubbles: true }));
    });
    expect(onExited).toHaveBeenCalledTimes(1);
  });

  it('falls back cleanly to timer if browser animationend does not fire', () => {
    const onExited = renderFs(false);
    renderFs(true, onExited);
    act(() => {
      vi.advanceTimersByTime(270);
    });
    expect(onExited).toHaveBeenCalledTimes(1);
  });

  it('opens in-fullscreen search overlay, plays chosen song without leaving fullscreen, and cancels cleanly on Escape', () => {
    renderFs(false);

    const searchBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Search music"]')!;
    act(() => {
      searchBtn.click();
    });
    expect(useUi.getState().fullScreenSearchOpen).toBe(true);

    const fsInput = host.querySelector<HTMLInputElement>('input[data-fullscreen-search="true"]')!;
    expect(fsInput).toBeTruthy();

    act(() => {
      fsInput.focus();
      const setNative = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setNative.call(fsInput, 'tarot');
      fsInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const firstSong = host.querySelector<HTMLLIElement>('[role="listbox"] [role="option"]')!;
    expect(firstSong.textContent).toContain('Tarot');
    act(() => {
      firstSong.click();
    });

    expect(playTrackSpy).toHaveBeenCalledTimes(1);
    expect(useUi.getState().fullScreenSearchOpen).toBe(false);
    expect(useUi.getState().fullScreen).toBe(true);

    // Reopen and cancel with Escape -> stays in FullScreenPlayer.
    act(() => {
      useUi.getState().setFullScreenSearchOpen(true);
    });
    const reopenedInput = host.querySelector<HTMLInputElement>('input[data-fullscreen-search="true"]')!;
    act(() => {
      reopenedInput.focus();
      reopenedInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useUi.getState().fullScreenSearchOpen).toBe(false);
    expect(useUi.getState().fullScreen).toBe(true);
  });

  it('anchors theater video bottom scrim to bottom-0 without cutting off controls above footer', () => {
    mockVideoId = 'v-now';
    renderFs(false);

    const dialog = host.querySelector<HTMLElement>('[data-full-screen]')!;
    const scrim = dialog.querySelector<HTMLElement>('[data-theater-scrim="true"]')!;
    expect(scrim).toBeTruthy();
    expect(scrim.className).toContain('bottom-0');
    expect(scrim.className).not.toContain('bottom-16');

    const controlsSection = dialog.querySelector<HTMLElement>('section[aria-label="Player"]')!;
    const controlsWrapper = controlsSection.parentElement!;
    expect(controlsWrapper.className).toContain('flex-1');
    expect(controlsWrapper.className).not.toContain('bottom-16');

    const footer = dialog.querySelector('footer');
    expect(footer).toBeTruthy();
  });

  it('hides the Cast to TV icon when unsupported and wires it solely to CastModal when supported', () => {
    renderFs(false);
    expect(host.querySelector('button[aria-label^="Cast to TV"]')).toBeNull();
    const pillWhenUnsupported = host.querySelector<HTMLButtonElement>('footer button[aria-label="Audio output"]')!;
    expect(pillWhenUnsupported).toBeTruthy();
    expect(pillWhenUnsupported.textContent).toBe('Speakers');

    act(() => {
      useCast.setState({
        support: {
          supported: true,
          reason: null,
          localIp: '192.168.1.10',
          adapterName: 'Wi-Fi',
          protocols: ['chromecast', 'dlna'],
        },
      });
    });

    const castBtn = host.querySelector<HTMLButtonElement>('footer button[aria-label="Cast to TV"]')!;
    expect(castBtn).toBeTruthy();
    act(() => {
      castBtn.click();
    });
    expect(useUi.getState().castModalOpen).toBe(true);
    expect(useUi.getState().audioOutputOpen).toBe(false);

    act(() => {
      useUi.setState({ castModalOpen: false });
      pillWhenUnsupported.click();
    });
    expect(useUi.getState().audioOutputOpen).toBe(true);
    expect(useUi.getState().castModalOpen).toBe(false);
  });

  it('adjusts fullscreen horizontal volume by 5% per mouse wheel step and respects mute and Bit-Perfect lock', () => {
    usePlayer.setState({ volume: 0.5, muted: false });
    renderFs(false);

    const slider = host.querySelector<HTMLInputElement>('section[aria-label="Player"] input[type="range"]')!;
    const muteBtn = host.querySelector<HTMLButtonElement>('section[aria-label="Player"] button[aria-label="Mute"]')!;
    expect(slider).toBeTruthy();
    expect(slider.style.getPropertyValue('--fill')).toBe('50%');

    // Scroll up raises volume by 5%.
    const upEvent = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    act(() => {
      slider.dispatchEvent(upEvent);
    });
    expect(upEvent.defaultPrevented).toBe(true);
    expect(usePlayer.getState().volume).toBe(0.55);
    expect(slider.value).toBe('0.55');
    expect(slider.style.getPropertyValue('--fill')).toBe('55%');

    // Scroll down over the mute speaker button lowers volume by 5%.
    const downEvent = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    act(() => {
      muteBtn.dispatchEvent(downEvent);
    });
    expect(usePlayer.getState().volume).toBe(0.5);
    expect(slider.style.getPropertyValue('--fill')).toBe('50%');

    // Scrolling up while muted starts from 0% and unmutes cleanly to 5%.
    act(() => {
      usePlayer.setState({ volume: 0.8, muted: true });
    });
    act(() => {
      slider.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
    });
    expect(usePlayer.getState().muted).toBe(true);
    act(() => {
      slider.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
    });
    expect(usePlayer.getState().muted).toBe(false);
    expect(usePlayer.getState().volume).toBe(0.05);

    // Bit-Perfect active locks local volume adjustments via wheel.
    act(() => {
      usePlayer.setState({
        volume: 0.6,
        muted: false,
        bitPerfectStatus: {
          active: true,
          driver: 'wasapi-exclusive',
          deviceName: 'DAC',
          sampleRateHz: 192000,
          outputBits: 24,
          sourceBits: 24,
          sourceRateHz: 192000,
          exact: true,
          dacLimited: false,
          fallbackReason: null,
        },
      });
    });
    const blockedEvent = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
    act(() => {
      slider.dispatchEvent(blockedEvent);
    });
    expect(blockedEvent.defaultPrevented).toBe(false);
    expect(usePlayer.getState().volume).toBe(0.6);
  });

  it('hides the Guitar chords button until enabled in settings and supports full panel and With lyrics strip', () => {
    renderFs(false);
    expect(host.querySelector('footer button[aria-label="Guitar chords"]')).toBeNull();

    // Enable hidden feature.
    act(() => {
      useUi.setState({ guitarChordsEnabled: true });
    });
    const chordsBtn = host.querySelector<HTMLButtonElement>('footer button[aria-label="Guitar chords"]')!;
    expect(chordsBtn).toBeTruthy();
    expect(chordsBtn.getAttribute('aria-pressed')).toBe('false');

    // Open full Guitar Chords panel.
    act(() => {
      chordsBtn.click();
    });
    expect(host.querySelector('[data-testid="mock-chords-full"]')).not.toBeNull();
    expect(chordsBtn.getAttribute('aria-pressed')).toBe('true');

    // Switch to With lyrics strip alongside synced lyrics.
    const withLyricsBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'With lyrics')!;
    act(() => {
      withLyricsBtn.click();
    });
    expect(host.querySelector('[data-testid="mock-lyrics"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="mock-chords-strip"]')).not.toBeNull();
    expect(chordsBtn.getAttribute('aria-pressed')).toBe('true');

    // Clicking Guitar chords while strip is open closes the strip.
    act(() => {
      chordsBtn.click();
    });
    expect(host.querySelector('[data-testid="mock-chords-strip"]')).toBeNull();
    expect(chordsBtn.getAttribute('aria-pressed')).toBe('false');

    // Reopen full panel, then disable hidden setting: button and panel disappear cleanly.
    act(() => {
      chordsBtn.click();
    });
    expect(host.querySelector('[data-testid="mock-chords-full"]')).not.toBeNull();
    act(() => {
      useUi.setState({ guitarChordsEnabled: false });
    });
    expect(host.querySelector('footer button[aria-label="Guitar chords"]')).toBeNull();
    expect(host.querySelector('[data-testid="mock-chords-full"]')).toBeNull();
  });

  it('renders a wider Liquid Glass horizontal volume bar distinct from the song scrubber', () => {
    renderFs(false);
    const slider = host.querySelector<HTMLInputElement>('input[type="range"][aria-label="Volume"]')!;
    const track = host.querySelector<HTMLElement>('[data-volume-glass-track="true"]')!;
    const fill = host.querySelector<HTMLElement>('[data-volume-glass-fill="true"]')!;
    const thumb = host.querySelector<HTMLElement>('[data-volume-glass-thumb="true"]')!;
    expect(slider).toBeTruthy();
    expect(track.className).toContain('h-[10px]');
    expect(track.className).toContain('rounded-pill');
    expect(track.className).toContain('backdrop-filter:saturate(180%)_blur(18px)');
    expect(fill.style.width).toBe('100%');
    expect(thumb.style.left).toBe('100%');
    expect(thumb.parentElement?.className).toContain('peer-focus-visible:[&_[data-volume-glass-thumb]]:ring-2');
  });
});
