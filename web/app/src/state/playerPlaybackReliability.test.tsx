// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { desktopApi, type DesktopMediaAction } from '@/desktop/tauriBridge';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { AutoDJ, type AutomixHost } from '@/playback/automix/engine/autodj';
import type { Deck as AutoDeck } from '@/playback/automix/engine/deck';
import { useSources } from '@/state/sources';

const engineLoadMock = vi.fn();
const engineStopMock = vi.fn(async () => {});
let lastEngineInstance: { isRecovering: boolean } | null = null;
const engineInstances = new WeakMap<HTMLAudioElement, { isRecovering: boolean }>();

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    setTheme: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/playback/youtube/videoDeck', () => ({
  followVideo: vi.fn(),
}));

vi.mock('@/desktop/useListeningRecorder', () => ({
  useListeningRecorder: vi.fn(),
}));

vi.mock('@/playback/automix/analysis/analyzer', () => ({
  analyzer: {
    get: vi.fn(() => null),
    request: vi.fn(),
    audioBytes: vi.fn(),
  },
}));

vi.mock('@/playback/youtube/engine', () => {
  class MockYouTubeEngine {
    readonly audio: HTMLAudioElement;
    isRecovering = false;
    onFatal: (videoId: string, message: string, permanent: boolean) => void = () => {};
    onRecovered: (track: unknown) => void = () => {};
    shouldResumeOnRecover: () => boolean = () => true;

    constructor(audio: HTMLAudioElement) {
      this.audio = audio;
      lastEngineInstance = this;
      engineInstances.set(audio, this);
    }

    load(videoId: string, opts?: { startSec?: number; autoplay?: boolean }) {
      return engineLoadMock(this.audio, videoId, opts);
    }

    stop() {
      return engineStopMock();
    }
  }
  return { YouTubeEngine: MockYouTubeEngine };
});

import { useDesktopIntegrations } from '@/desktop/useDesktopIntegrations';
import { getAudio, usePlayer } from '@/state/player';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTrack(videoId: string, title: string, durationSec = 240): Track {
  return {
    videoId,
    title,
    artists: [{ name: `Artist ${videoId}`, id: `art-${videoId}` }],
    album: { name: 'Album', id: `alb-${videoId}` },
    durationSec,
    explicit: false,
    thumbnail: null,
    index: null,
    plays: null,
  };
}

function makeLoaded(videoId: string, durationSec = 240) {
  return {
    videoId,
    title: `Song ${videoId}`,
    author: `Artist ${videoId}`,
    durationSec,
    thumbnails: [],
    client: 'VISIONOS',
    format: '251 opus 140kbps SABR',
    stream: {
      codec: 'Opus',
      itag: '251',
      bitrateKbps: 140,
      sampleRateHz: 48000,
      channels: 2,
      mode: 'SABR' as const,
    },
    loudnessDb: null,
  };
}

function setMediaProp<T>(el: HTMLMediaElement, key: string, value: T) {
  Object.defineProperty(el, key, { value, writable: true, configurable: true });
}

describe('player playback reliability', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    Object.assign(window, { __TAURI_INTERNALS__: {} });

    queryClient.setQueryData(extensionQueryKey, {
      info: { version: '1.0.0', capabilities: ['yt'] },
    });
    queryClient.setQueryData(['desktop', 'audio', 'snapshot'], {
      active: false,
      tapActive: false,
      status: 'idle',
      trackId: null,
      positionSec: 0,
      durationSec: 0,
      volume: 1,
      playbackRate: 1,
      codec: null,
      sampleRateHz: 48000,
      bitDepth: 24,
      channels: 2,
      bitPerfect: {
        active: false,
        driver: null,
        deviceName: null,
        sampleRateHz: 0,
        outputBits: 0,
        sourceBits: 0,
        sourceRateHz: 0,
        exact: false,
        dacLimited: false,
        fallbackReason: null,
      },
      asioAvailable: false,
      eqCurvePoints: [],
      settings: {
        outputMode: 'shared',
        deviceId: null,
        playbackRate: 1,
        sleepTimerEndEpochMs: null,
        sleepAfterTrack: false,
        eq: {
          enabled: false,
          mode: 'manual',
          preset: 'flat',
          bandsDb: [0, 0, 0, 0, 0, 0, 0],
          toneX: 0,
          toneY: 0,
          toneFocused: false,
        },
      },
    });

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      setMediaProp(this, 'paused', false);
      setMediaProp(this, 'ended', false);
      this.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      setMediaProp(this, 'paused', true);
      this.dispatchEvent(new Event('pause'));
    });

    vi.spyOn(desktopApi, 'downloadsMediaUrl').mockResolvedValue(null);
    vi.spyOn(desktopApi, 'localMediaUrl').mockResolvedValue(null);
    vi.spyOn(desktopApi, 'audioStop').mockResolvedValue();
    vi.spyOn(desktopApi, 'audioSetVolume').mockResolvedValue();

    useSources.setState({
      loaded: true,
      addons: [],
      jiosaavnEnabled: false,
      backupFallbackEnabled: false,
      trackLengthToleranceSec: 5,
    });

    usePlayer.setState({
      directSourceStream: false,
      autoplay: false,
      automix: false,
      crossfadeSec: 0,
      repeat: 'off',
      shuffle: false,
      queue: [],
      index: -1,
      nowPlaying: null,
      status: 'idle',
      error: null,
      nativeActive: false,
      nativePlayhead: null,
    });

    engineLoadMock.mockReset();
    engineStopMock.mockClear();
    lastEngineInstance = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('recovers current track on premature mid-song ended and advances on a second ended', async () => {
    const s1 = makeTrack('premature-1', 'Song One', 240);
    const s2 = makeTrack('premature-2', 'Song Two', 210);
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string, opts?: { startSec?: number }) => {
      setMediaProp(audio, 'duration', videoId === 'premature-1' ? 240 : 210);
      audio.currentTime = opts?.startSec ?? 0;
      await audio.play();
      return makeLoaded(videoId, videoId === 'premature-1' ? 240 : 210);
    });

    usePlayer.getState().playTracks([s1, s2], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('premature-1');

    const audio = getAudio()!;
    audio.currentTime = 40;
    setMediaProp(audio, 'ended', true);
    audio.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(100);

    // First premature ended must recover Song One at 40s instead of switching to Song Two.
    expect(usePlayer.getState().index).toBe(0);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('premature-1');
    expect(engineLoadMock).toHaveBeenLastCalledWith(audio, 'premature-1', { startSec: 40, autoplay: true });

    // Second ended on the same track advances so playback cannot loop forever.
    audio.currentTime = 42;
    setMediaProp(audio, 'ended', true);
    audio.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(100);

    expect(usePlayer.getState().index).toBe(1);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('premature-2');
  });

  it('ignores ended emitted while engine is recovering or player status is loading', async () => {
    const s1 = makeTrack('guard-1', 'Guard One', 240);
    const s2 = makeTrack('guard-2', 'Guard Two', 240);
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string) => {
      setMediaProp(audio, 'duration', 240);
      await audio.play();
      return makeLoaded(videoId, 240);
    });

    usePlayer.getState().playTracks([s1, s2], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    const audio = getAudio()!;
    const engine = engineInstances.get(audio) ?? lastEngineInstance!;
    engineLoadMock.mockClear();

    engine.isRecovering = true;
    audio.currentTime = 239;
    audio.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(100);
    expect(usePlayer.getState().index).toBe(0);
    expect(engineLoadMock).not.toHaveBeenCalled();

    engine.isRecovering = false;
    usePlayer.setState({ status: 'loading' });
    audio.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(100);
    expect(usePlayer.getState().index).toBe(0);
    expect(engineLoadMock).not.toHaveBeenCalled();
  });

  it('advances cleanly to the next track on natural ended near track duration', async () => {
    const s1 = makeTrack('nat-1', 'Natural One', 240);
    const s2 = makeTrack('nat-2', 'Natural Two', 200);
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string) => {
      const dur = videoId === 'nat-1' ? 240 : 200;
      setMediaProp(audio, 'duration', dur);
      await audio.play();
      return makeLoaded(videoId, dur);
    });

    usePlayer.getState().playTracks([s1, s2], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);

    const audio = getAudio()!;
    audio.currentTime = 239.5;
    setMediaProp(audio, 'ended', true);
    audio.dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(100);

    expect(usePlayer.getState().index).toBe(1);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('nat-2');
    expect(usePlayer.getState().status).toBe('playing');
  });

  it('retries transient auto-advance failures once and stops skipping after 3 consecutive failed tracks', async () => {
    const tracks = [
      makeTrack('cap-0', 'Good Start', 180),
      makeTrack('cap-1', 'Fail One', 180),
      makeTrack('cap-2', 'Fail Two', 180),
      makeTrack('cap-3', 'Fail Three', 180),
      makeTrack('cap-4', 'Fail Four', 180),
      makeTrack('cap-5', 'Should Not Reach', 180),
    ];
    const attempts = new Map<string, number>();
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string) => {
      attempts.set(videoId, (attempts.get(videoId) ?? 0) + 1);
      if (videoId === 'cap-0') {
        setMediaProp(audio, 'duration', 180);
        await audio.play();
        return makeLoaded(videoId, 180);
      }
      throw new Error('Transient network error');
    });

    usePlayer.getState().playTracks(tracks, 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('cap-0');

    const audio = getAudio()!;
    audio.currentTime = 179.5;
    setMediaProp(audio, 'ended', true);
    audio.dispatchEvent(new Event('ended'));

    // Enough time for retry + skip across 4 failed tracks if uncapped.
    await vi.advanceTimersByTimeAsync(25_000);

    expect(attempts.get('cap-1')).toBe(2);
    expect(attempts.get('cap-2')).toBe(2);
    expect(attempts.get('cap-3')).toBe(2);
    expect(attempts.get('cap-4')).toBe(2);
    expect(attempts.get('cap-5') ?? 0).toBe(0);
    expect(usePlayer.getState().index).toBe(4);
    expect(usePlayer.getState().status).toBe('error');
  });

  it('reports honest paused status when autoplay leaves audio paused after load', async () => {
    const s1 = makeTrack('blocked-1', 'Blocked Song', 180);
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string) => {
      setMediaProp(audio, 'duration', 180);
      setMediaProp(audio, 'paused', true);
      return makeLoaded(videoId, 180);
    });

    usePlayer.getState().playTracks([s1], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);

    expect(usePlayer.getState().nowPlaying?.videoId).toBe('blocked-1');
    expect(usePlayer.getState().status).toBe('paused');
  });

  it('recovers once after a 12s mid-stream stall with frozen currentTime', async () => {
    const s1 = makeTrack('stall-1', 'Stalled Song', 240);
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string, opts?: { startSec?: number }) => {
      setMediaProp(audio, 'duration', 240);
      audio.currentTime = opts?.startSec ?? 0;
      await audio.play();
      return makeLoaded(videoId, 240);
    });

    usePlayer.getState().playTracks([s1], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    const audio = getAudio()!;
    engineLoadMock.mockClear();

    audio.currentTime = 55;
    audio.dispatchEvent(new Event('waiting'));
    expect(usePlayer.getState().status).toBe('buffering');

    await vi.advanceTimersByTimeAsync(12_100);
    expect(engineLoadMock).toHaveBeenCalledTimes(1);
    expect(engineLoadMock).toHaveBeenCalledWith(audio, 'stall-1', { startSec: 55, autoplay: true });
    expect(usePlayer.getState().status).toBe('playing');

    // A second stall on the same track does not loop indefinitely.
    engineLoadMock.mockClear();
    audio.currentTime = 56;
    audio.dispatchEvent(new Event('waiting'));
    await vi.advanceTimersByTimeAsync(12_100);
    expect(engineLoadMock).not.toHaveBeenCalled();
  });

  it('recovers when stalled fires while status stays playing and currentTime freezes for 12s', async () => {
    const s1 = makeTrack('stall-playing-1', 'Silent Freeze', 240);
    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string, opts?: { startSec?: number }) => {
      setMediaProp(audio, 'duration', 240);
      audio.currentTime = opts?.startSec ?? 0;
      await audio.play();
      return makeLoaded(videoId, 240);
    });

    usePlayer.getState().playTracks([s1], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    const audio = getAudio()!;
    engineLoadMock.mockClear();

    audio.currentTime = 59;
    audio.dispatchEvent(new Event('stalled'));
    expect(usePlayer.getState().status).toBe('playing');

    await vi.advanceTimersByTimeAsync(12_100);
    expect(engineLoadMock).toHaveBeenCalledTimes(1);
    expect(engineLoadMock).toHaveBeenCalledWith(audio, 'stall-playing-1', { startSec: 59, autoplay: true });
  });

  it('guards crossfade against early startup, non-YouTube next tracks, and paused incoming deck', async () => {
    const s1 = makeTrack('cf-1', 'CF One', 200);
    const localNext = makeTrack('local:song-2', 'Local Next', 200);
    const s3 = makeTrack('cf-3', 'CF Three', 200);

    engineLoadMock.mockImplementation(async (audio: HTMLAudioElement, videoId: string) => {
      if (videoId === 'cf-3') {
        // Return loaded track that stays paused even after retry.
        setMediaProp(audio, 'duration', 200);
        setMediaProp(audio, 'paused', true);
        return makeLoaded(videoId, 200);
      }
      setMediaProp(audio, 'duration', 200);
      await audio.play();
      return makeLoaded(videoId, 200);
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      if (this === getAudio()) {
        setMediaProp(this, 'paused', false);
        setMediaProp(this, 'ended', false);
        this.dispatchEvent(new Event('playing'));
      } else {
        setMediaProp(this, 'paused', true);
      }
      return Promise.resolve();
    });

    usePlayer.setState({ crossfadeSec: 6 });
    usePlayer.getState().playTracks([s1, localNext], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    const frontAudio = getAudio()!;
    engineLoadMock.mockClear();

    // Very short duration / early position must not start crossfade.
    setMediaProp(frontAudio, 'duration', 10);
    frontAudio.currentTime = 6;
    frontAudio.dispatchEvent(new Event('timeupdate'));
    expect(engineLoadMock).not.toHaveBeenCalled();

    frontAudio.currentTime = 0.5;
    setMediaProp(frontAudio, 'duration', 200);
    frontAudio.dispatchEvent(new Event('timeupdate'));
    expect(engineLoadMock).not.toHaveBeenCalled();

    // Non-YouTube next track skips crossfade.
    frontAudio.currentTime = 196;
    frontAudio.dispatchEvent(new Event('timeupdate'));
    expect(engineLoadMock).not.toHaveBeenCalled();

    // Incoming YouTube deck that remains paused aborts fade instead of silencing front track.
    usePlayer.getState().playTracks([s1, s3], 0, { title: 'Test', type: 'other' });
    await vi.advanceTimersByTimeAsync(100);
    const activeAudio = getAudio()!;
    setMediaProp(activeAudio, 'duration', 200);
    setMediaProp(activeAudio, 'paused', false);
    activeAudio.currentTime = 196;
    engineLoadMock.mockClear();

    activeAudio.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(100);
    expect(engineLoadMock).toHaveBeenCalledWith(expect.any(HTMLAudioElement), 'cf-3', { autoplay: true });
    expect(usePlayer.getState().index).toBe(0);
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('cf-1');
  });

  it('prevents AutoDJ from preloading or switching when duration is 0, NaN, or readyState < 2', async () => {
    const loadBack = vi.fn(async () => true);
    const handoff = vi.fn();
    let fakeDuration = 0;
    let fakeReadyState = 4;
    let fakePos = 2;

    const frontDeck = {
      get durationSec() {
        return fakeDuration;
      },
      get isPlaying() {
        return true;
      },
      get reportedTrackTime() {
        return fakePos;
      },
      get expectedTrackTime() {
        return fakePos;
      },
      audio: {
        get readyState() {
          return fakeReadyState;
        },
        paused: false,
      },
      timeline: { ctxTimeAt: () => 10, rateAt: () => 1 },
      anchor: vi.fn(),
      cancel: vi.fn(),
    } as unknown as AutoDeck;

    const host: AutomixHost = {
      ctx: { currentTime: 5 } as AudioContext,
      front: () => frontDeck,
      back: () => frontDeck,
      current: () => ({ videoId: 'dj-1', title: 'Track 1', artist: 'Artist' }),
      next: () => ({ videoId: 'dj-2', title: 'Track 2', artist: 'Artist' }),
      loadBack,
      handoff,
      finished: vi.fn(),
      loopDecks: vi.fn(),
      sungSpans: vi.fn(async () => null),
      hold: vi.fn(),
    };

    const dj = new AutoDJ(host);
    dj.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(loadBack).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();

    fakeDuration = Number.NaN;
    await vi.advanceTimersByTimeAsync(1100);
    expect(loadBack).not.toHaveBeenCalled();

    fakeDuration = 240;
    fakeReadyState = 1;
    await vi.advanceTimersByTimeAsync(1100);
    expect(loadBack).not.toHaveBeenCalled();

    fakeReadyState = 4;
    fakePos = 0.5;
    await vi.advanceTimersByTimeAsync(1100);
    expect(loadBack).not.toHaveBeenCalled();

    dj.stop();
  });

  it('suppresses SMTC pause/stop echoes during loading and metadata refresh without 1Hz playback spam', async () => {
    let mediaHandler: ((ev: DesktopMediaAction) => void) | undefined;
    const togglePlaySpy = vi.fn();
    const smtcMetaSpy = vi.spyOn(desktopApi, 'smtcUpdateMetadata').mockResolvedValue();
    const smtcPlaybackSpy = vi.spyOn(desktopApi, 'smtcUpdatePlayback').mockResolvedValue();
    vi.spyOn(desktopApi, 'onMediaAction').mockImplementation(async (listener) => {
      mediaHandler = listener;
      return () => {};
    });
    vi.spyOn(desktopApi, 'onNativeTrackEnded').mockResolvedValue(() => {});
    vi.spyOn(desktopApi, 'onCastState').mockResolvedValue(() => {});
    vi.spyOn(desktopApi, 'onCastTrackEnded').mockResolvedValue(() => {});
    vi.spyOn(desktopApi, 'onAudioDevicesChanged').mockResolvedValue(() => {});
    vi.spyOn(desktopApi, 'castGetState').mockResolvedValue({
      connected: false,
      connecting: false,
      device: null,
      trackId: null,
      status: 'idle',
      positionSec: 0,
      durationSec: 0,
      volume: 1,
      muted: false,
      error: null,
    });
    vi.spyOn(desktopApi, 'scrobbleNowPlaying').mockResolvedValue();

    usePlayer.setState({
      nowPlaying: {
        videoId: 'smtc-1',
        title: 'SMTC Song',
        artist: 'Artist',
        artworkUrl: null,
        durationSec: 0,
        streamInfo: null,
        stream: null,
      },
      status: 'loading',
      togglePlay: togglePlaySpy,
    });

    function Harness() {
      useDesktopIntegrations();
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      await vi.advanceTimersByTimeAsync(50);

      // Should defer metadata while loading with unknown duration and no streamInfo.
      expect(smtcMetaSpy).not.toHaveBeenCalled();

      // Pause/Stop during loading must be ignored.
      mediaHandler?.({ action: 'pause' });
      mediaHandler?.({ action: 'stop' });
      expect(togglePlaySpy).not.toHaveBeenCalled();

      // Transition to playing with final metadata triggers a single metadata update.
      await act(async () => {
        usePlayer.setState({
          status: 'playing',
          nowPlaying: {
            videoId: 'smtc-1',
            title: 'SMTC Song',
            artist: 'Artist',
            artworkUrl: null,
            durationSec: 220,
            streamInfo: '251 opus 140kbps SABR via VISIONOS',
            stream: null,
          },
        });
      });
      expect(smtcMetaSpy).toHaveBeenCalledTimes(1);

      // Echoes within 1200ms/1500ms of metadata update must be ignored.
      await vi.advanceTimersByTimeAsync(700);
      mediaHandler?.({ action: 'pause' });
      mediaHandler?.({ action: 'stop' });
      expect(togglePlaySpy).not.toHaveBeenCalled();

      // No 1Hz playback spam over 5s.
      const callsAfterTransition = smtcPlaybackSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(smtcPlaybackSpy.mock.calls.length).toBe(callsAfterTransition);

      // Real pause after echo window expires is honored.
      mediaHandler?.({ action: 'pause' });
      expect(togglePlaySpy).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('propagates isLive state with zero duration and ignores seek during live playback', async () => {
    engineLoadMock.mockResolvedValueOnce({
      ...makeLoaded('live-station-1', 0),
      isLive: true,
      format: '234 AAC 128kbps LIVE',
      stream: {
        codec: 'AAC',
        itag: '234',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        channels: 2,
        mode: 'live-hls' as const,
      },
    });

    await act(async () => {
      usePlayer.getState().playTrack(makeTrack('live-station-1', 'Station Live', 0), {
        title: 'Listen together',
        type: 'home',
      });
    });

    const state = usePlayer.getState();
    expect(state.nowPlaying?.isLive).toBe(true);
    expect(state.nowPlaying?.durationSec).toBe(0);

    const audio = getAudio()!;
    const before = audio.currentTime;
    usePlayer.getState().seek(45);
    expect(audio.currentTime).toBe(before);
  });
});
