// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { desktopApi, type AddonConfig, type SourceCandidateTrack } from '@/desktop/tauriBridge';
import {
  buildMatchTargetFromTrack,
  clearPrefetchedSources,
  filterJioSaavnCandidates,
  getPrefetchedSource,
  hasLosslessOutputCapability,
  listEligibleSourceIds,
  pickMatchingCandidate,
  prefetchUpcomingSources,
  resolveBackupPlaybackSource,
  resolveDownloadSource,
  resolveReplacementSource,
} from '@/playback/sourceResolver';
import { isDashStream } from '@/state/player';
import { useSources } from '@/state/sources';

const BASE_ADDON: AddonConfig = {
  id: 'addon:hires',
  name: 'Hi-Res Lossless',
  baseUrl: 'https://addon.example.com',
  enabled: true,
  pickedQuality: 'lossless',
  qualityOptions: [
    { value: 'lossless', label: 'Lossless' },
    { value: 'high', label: 'High' },
  ],
  allowDownloads: true,
  checkValidLossless: false,
  bitchordAuth: false,
  version: '1.0.0',
  defaultSettings: {},
};

const TARGET_TRACK: Track = {
  videoId: 'yt-123',
  title: 'Dumb Feeling',
  artists: [{ name: 'Mei Semones', id: 'artist-1' }],
  album: { name: 'Kabutomushi', id: 'album-1' },
  durationSec: 200,
  explicit: false,
  thumbnail: null,
  index: null,
  plays: null,
};

function makeCandidate(overrides: Partial<SourceCandidateTrack> = {}): SourceCandidateTrack {
  return {
    id: 'trk-1',
    sourceId: 'addon:hires',
    sourceName: 'Hi-Res Lossless',
    title: 'Dumb Feeling',
    artist: 'Mei Semones',
    album: 'Kabutomushi',
    durationSec: 200,
    explicit: false,
    artworkUrl: null,
    streamUrl: null,
    headers: {},
    mimeType: 'audio/flac',
    format: 'flac',
    codec: 'FLAC',
    bitrateKbps: 1100,
    sampleRateHz: 48000,
    bitDepth: 24,
    lossless: true,
    ...overrides,
  };
}

describe('sourceResolver & Track length tolerance', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    useSources.setState({
      loaded: true,
      addons: [BASE_ADDON],
      jiosaavnEnabled: false,
      trackLengthToleranceSec: 5,
    });
  });

  afterEach(() => {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
  });

  it('rejects candidates exceeding trackLengthToleranceSec and accepts inside tolerance', () => {
    const target = buildMatchTargetFromTrack(TARGET_TRACK);
    const drifted = makeCandidate({ id: 'drifted', durationSec: 207 });

    expect(pickMatchingCandidate([drifted], target, 5)).toBeNull();
    expect(pickMatchingCandidate([drifted], target, 8)?.id).toBe('drifted');
  });

  it('treats Bluetooth shared output as non-lossless for checkValidLossless addons', () => {
    expect(
      hasLosslessOutputCapability('shared', {
        id: 'bt-1',
        name: 'WH-1000XM5',
        isDefault: true,
        backend: 'WASAPI',
        supportsExclusive: false,
        maxSampleRateHz: 48000,
        kind: 'bluetooth',
        isUsbDac: false,
      }),
    ).toBe(false);

    expect(
      hasLosslessOutputCapability('wasapi_exclusive', {
        id: 'dac-1',
        name: 'USB DAC',
        isDefault: true,
        backend: 'WASAPI',
        supportsExclusive: true,
        maxSampleRateHz: 384000,
        kind: 'usb_dac',
        isUsbDac: true,
      }),
    ).toBe(true);
  });

  it('walks Addons in order and falls back to JioSaavn when earlier addon misses tolerance', async () => {
    useSources.setState({
      loaded: true,
      addons: [BASE_ADDON],
      jiosaavnEnabled: true,
      trackLengthToleranceSec: 3,
    });

    const searchSpy = vi.spyOn(desktopApi, 'sourcesSearchSource').mockImplementation(async (sourceId) => {
      if (sourceId === BASE_ADDON.id) {
        return [makeCandidate({ id: 'slow-master', durationSec: 210 })];
      }
      if (sourceId === 'jiosaavn') {
        return [
          makeCandidate({
            id: 'saavn-1',
            sourceId: 'jiosaavn',
            sourceName: 'JioSaavn',
            durationSec: 202,
            format: 'mp4',
            codec: 'AAC',
            bitrateKbps: 320,
            lossless: false,
            streamUrl: 'https://aac.saavncdn.com/song_320.mp4',
          }),
        ];
      }
      return [];
    });

    const resolveSpy = vi.spyOn(desktopApi, 'sourcesResolveCandidate').mockResolvedValue({
      proxyUrl: 'http://127.0.0.1:4444/tok/remote/src-1',
      proxyKey: 'src-1',
      stream: {
        sourceId: 'jiosaavn',
        sourceName: 'JioSaavn',
        trackId: 'saavn-1',
        url: 'https://aac.saavncdn.com/song_320.mp4',
        headers: {},
        mimeType: 'audio/mp4',
        format: 'mp4',
        codec: 'AAC',
        bitrateKbps: 320,
        sampleRateHz: 44100,
        bitDepth: null,
        lossless: false,
      },
    });

    const resolved = await resolveReplacementSource(TARGET_TRACK, {
      streamingQuality: 'lossless',
      outputMode: 'shared',
      activeDevice: null,
    });

    expect(searchSpy).toHaveBeenCalled();
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(resolved?.payload.stream.sourceId).toBe('jiosaavn');
    expect(resolved?.payload.proxyUrl).toContain('remote/src-1');
  });

  it('rejects same-title songs from unrelated artists and 30-second previews', () => {
    const target = buildMatchTargetFromTrack(TARGET_TRACK);
    const wrongArtist = makeCandidate({
      id: 'wrong-artist',
      artist: 'Unrelated Cover Band',
      durationSec: 200,
    });
    const previewClip = makeCandidate({
      id: 'preview-30s',
      artist: 'Mei Semones',
      durationSec: 30,
    });

    expect(pickMatchingCandidate([wrongArtist], target, 5)).toBeNull();
    expect(pickMatchingCandidate([previewClip], target, 5)).toBeNull();
  });

  it('aborts remaining source searches as soon as shouldCancel returns true', async () => {
    useSources.setState({
      loaded: true,
      addons: [BASE_ADDON],
      jiosaavnEnabled: true,
      trackLengthToleranceSec: 5,
    });

    let cancelled = false;
    const searchSpy = vi.spyOn(desktopApi, 'sourcesSearchSource').mockImplementation(async () => {
      cancelled = true;
      return [makeCandidate()];
    });
    const resolveSpy = vi.spyOn(desktopApi, 'sourcesResolveCandidate');

    const resolved = await resolveReplacementSource(TARGET_TRACK, {
      streamingQuality: 'lossless',
      outputMode: 'shared',
      activeDevice: null,
      shouldCancel: () => cancelled,
    });

    expect(resolved).toBeNull();
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('unlocks checkValidLossless addons on Bluetooth outputs just like ReChord v1.30.1', () => {
    useSources.setState({
      loaded: true,
      addons: [{ ...BASE_ADDON, checkValidLossless: true }],
      jiosaavnEnabled: false,
      trackLengthToleranceSec: 5,
    });

    const eligible = listEligibleSourceIds({
      streamingQuality: 'lossless',
      outputMode: 'shared',
      activeDevice: {
        id: 'bt-1',
        name: 'WH-1000XM5',
        isDefault: true,
        backend: 'WASAPI',
        supportsExclusive: false,
        maxSampleRateHz: 48000,
        kind: 'bluetooth',
        isUsbDac: false,
      },
    });
    expect(eligible).toEqual([BASE_ADDON.id]);
  });

  it('continues checking remaining lossless addons when an earlier addon settles for a lossy transcode', async () => {
    const addon2: AddonConfig = {
      ...BASE_ADDON,
      id: 'addon:hires-2',
      name: 'Second FLAC Addon',
      baseUrl: 'https://addon2.example.com',
    };
    useSources.setState({
      loaded: true,
      addons: [BASE_ADDON, addon2],
      jiosaavnEnabled: false,
      trackLengthToleranceSec: 5,
    });

    vi.spyOn(desktopApi, 'sourcesSearchSource').mockImplementation(async (sourceId) => [
      makeCandidate({
        id: `${sourceId}-trk`,
        sourceId,
        sourceName: sourceId === addon2.id ? addon2.name : BASE_ADDON.name,
        lossless: sourceId === addon2.id,
      }),
    ]);

    vi.spyOn(desktopApi, 'sourcesResolveCandidate').mockImplementation(async (cand) => ({
      proxyUrl: `http://127.0.0.1:4444/tok/remote/${cand.id}`,
      proxyKey: cand.id,
      stream: {
        sourceId: cand.sourceId,
        sourceName: cand.sourceName,
        trackId: cand.id,
        url: cand.sourceId === addon2.id ? 'https://cdn.example.com/song.flac' : 'https://cdn.example.com/song.128.mp3',
        headers: {},
        mimeType: cand.sourceId === addon2.id ? 'audio/flac' : 'audio/mpeg',
        format: cand.sourceId === addon2.id ? 'flac' : 'mp3',
        codec: cand.sourceId === addon2.id ? 'flac' : 'mp3',
        bitrateKbps: cand.sourceId === addon2.id ? 1411 : 128,
        sampleRateHz: 44100,
        bitDepth: cand.sourceId === addon2.id ? 16 : null,
        lossless: cand.sourceId === addon2.id,
      },
    }));

    const resolved = await resolveReplacementSource(TARGET_TRACK, {
      streamingQuality: 'lossless',
      outputMode: 'shared',
      activeDevice: null,
    });

    expect(resolved?.payload.stream.sourceId).toBe(addon2.id);
    expect(resolved?.payload.stream.lossless).toBe(true);
  });

  it('enforces strict JioSaavn filtering (max 2s drift and conflicting album rejection)', () => {
    const noAlbumTarget = buildMatchTargetFromTrack({ ...TARGET_TRACK, album: null });
    const drifted = makeCandidate({ sourceId: 'jiosaavn', durationSec: 204, album: 'Album A' });
    expect(filterJioSaavnCandidates([drifted], noAlbumTarget, 5)).toEqual([]);

    const conflictA = makeCandidate({ id: 'a', sourceId: 'jiosaavn', durationSec: 200, album: 'Album A' });
    const conflictB = makeCandidate({ id: 'b', sourceId: 'jiosaavn', durationSec: 201, album: 'Album B' });
    expect(filterJioSaavnCandidates([conflictA, conflictB], noAlbumTarget, 5)).toEqual([]);

    const exact = makeCandidate({ id: 'ok', sourceId: 'jiosaavn', durationSec: 201, album: 'Album A' });
    expect(filterJioSaavnCandidates([exact], noAlbumTarget, 5).map((c) => c.id)).toEqual(['ok']);
  });

  it('resolves offline downloads only from addons with allowDownloads enabled', async () => {
    const streamOnly: AddonConfig = { ...BASE_ADDON, id: 'addon:no-dl', allowDownloads: false };
    const downloadable: AddonConfig = { ...BASE_ADDON, id: 'addon:dl', allowDownloads: true, checkValidLossless: true };
    useSources.setState({
      loaded: true,
      addons: [streamOnly, downloadable],
      jiosaavnEnabled: false,
      trackLengthToleranceSec: 5,
    });

    const searchSpy = vi.spyOn(desktopApi, 'sourcesSearchSource').mockResolvedValue([
      makeCandidate({ id: 'dl-1', sourceId: downloadable.id, sourceName: downloadable.name }),
    ]);
    vi.spyOn(desktopApi, 'sourcesResolveCandidate').mockResolvedValue({
      proxyUrl: 'http://127.0.0.1:4444/tok/remote/dl-1',
      proxyKey: 'dl-1',
      stream: {
        sourceId: downloadable.id,
        sourceName: downloadable.name,
        trackId: 'dl-1',
        url: 'https://cdn.example.com/dl-1.flac',
        headers: {},
        mimeType: 'audio/flac',
        format: 'flac',
        codec: 'flac',
        bitrateKbps: 1411,
        sampleRateHz: 44100,
        bitDepth: 16,
        lossless: true,
      },
    });

    const res = await resolveDownloadSource(TARGET_TRACK);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchSpy.mock.calls[0]?.[0]).toBe(downloadable.id);
    expect(res?.payload.stream.url).toBe('https://cdn.example.com/dl-1.flac');
  });

  it('prefetches upcoming tracks into look-ahead cache and detects DASH transports', async () => {
    clearPrefetchedSources();
    vi.spyOn(desktopApi, 'sourcesSearchSource').mockResolvedValue([makeCandidate()]);
    vi.spyOn(desktopApi, 'sourcesResolveCandidate').mockResolvedValue({
      proxyUrl: 'http://127.0.0.1:4444/tok/remote/dash-1',
      proxyKey: 'dash-1',
      stream: {
        sourceId: BASE_ADDON.id,
        sourceName: BASE_ADDON.name,
        trackId: 'trk-1',
        url: 'https://im-fa.manifest.tidal.com/1/manifests/opaque',
        headers: {},
        mimeType: 'application/dash+xml',
        format: 'dash',
        codec: 'flac',
        bitrateKbps: 2800,
        sampleRateHz: 96000,
        bitDepth: 24,
        lossless: true,
        transport: 'dash',
      },
    });

    await prefetchUpcomingSources([TARGET_TRACK], {
      streamingQuality: 'lossless',
      outputMode: 'shared',
      activeDevice: null,
    });
    const hit = getPrefetchedSource(TARGET_TRACK.videoId, 'lossless');
    expect(hit?.payload.stream.transport).toBe('dash');
    expect(
      isDashStream(
        hit!.payload.stream.url,
        hit!.payload.stream.mimeType,
        hit!.payload.stream.format,
        hit!.payload.stream.transport,
      ),
    ).toBe(true);

    clearPrefetchedSources();
    expect(getPrefetchedSource(TARGET_TRACK.videoId, 'lossless')).toBeNull();
  });

  it('prefers yt-dlp direct videoId resolution before SoundCloud and JioSaavn on backup fallback', async () => {
    const ytTrack: Track = { ...TARGET_TRACK, videoId: 'dQw4w9WgXcQ' };
    useSources.setState({
      loaded: true,
      addons: [],
      jiosaavnEnabled: true,
      backupFallbackEnabled: true,
      trackLengthToleranceSec: 5,
    });

    const ytdlpSpy = vi.spyOn(desktopApi, 'sourcesResolveYtdlpVideo').mockResolvedValue({
      proxyUrl: 'http://127.0.0.1:4444/tok/remote/ytdlp-1',
      proxyKey: 'ytdlp-1',
      stream: {
        sourceId: 'ytdlp',
        sourceName: 'yt-dlp',
        trackId: 'dQw4w9WgXcQ',
        url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140',
        headers: {},
        mimeType: 'audio/mp4',
        format: 'm4a',
        codec: 'AAC',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        bitDepth: null,
        lossless: false,
      },
    });
    const searchSpy = vi.spyOn(desktopApi, 'sourcesSearchSource');

    const resolved = await resolveBackupPlaybackSource(ytTrack, {
      streamingQuality: 'high',
      outputMode: 'shared',
      activeDevice: null,
    });

    expect(ytdlpSpy).toHaveBeenCalledWith('dQw4w9WgXcQ');
    expect(searchSpy).not.toHaveBeenCalled();
    expect(resolved?.payload.stream.sourceId).toBe('ytdlp');
    expect(resolved?.candidate.sourceId).toBe('ytdlp');
  });

  it('falls through to SoundCloud and JioSaavn when yt-dlp fails or is excluded', async () => {
    const ytTrack: Track = { ...TARGET_TRACK, videoId: 'dQw4w9WgXcQ' };
    useSources.setState({
      loaded: true,
      addons: [],
      jiosaavnEnabled: true,
      backupFallbackEnabled: true,
      trackLengthToleranceSec: 5,
    });

    vi.spyOn(desktopApi, 'sourcesResolveYtdlpVideo').mockRejectedValue(new Error('yt-dlp unavailable'));
    const searchSpy = vi.spyOn(desktopApi, 'sourcesSearchSource').mockImplementation(async (sourceId) => {
      if (sourceId === 'soundcloud') {
        return [
          makeCandidate({
            id: 'sc-1',
            sourceId: 'soundcloud',
            sourceName: 'SoundCloud',
            lossless: false,
            format: 'mp3',
            codec: 'MP3',
            bitrateKbps: 128,
          }),
        ];
      }
      return [];
    });
    vi.spyOn(desktopApi, 'sourcesResolveCandidate').mockResolvedValue({
      proxyUrl: 'http://127.0.0.1:4444/tok/remote/sc-1',
      proxyKey: 'sc-1',
      stream: {
        sourceId: 'soundcloud',
        sourceName: 'SoundCloud',
        trackId: 'sc-1',
        url: 'https://cf-media.sndcdn.com/sc-1.mp3',
        headers: {},
        mimeType: 'audio/mpeg',
        format: 'mp3',
        codec: 'MP3',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        bitDepth: null,
        lossless: false,
      },
    });

    const fallback = await resolveBackupPlaybackSource(ytTrack, {
      streamingQuality: 'high',
      outputMode: 'shared',
      activeDevice: null,
    });
    expect(searchSpy).toHaveBeenCalledWith('soundcloud', expect.any(String), ytTrack.title, 'Mei Semones', 'high');
    expect(fallback?.payload.stream.sourceId).toBe('soundcloud');

    searchSpy.mockClear();
    const ytdlpSpy = vi.spyOn(desktopApi, 'sourcesResolveYtdlpVideo').mockClear();
    await resolveBackupPlaybackSource(ytTrack, {
      streamingQuality: 'high',
      outputMode: 'shared',
      activeDevice: null,
      excludeSourceIds: new Set(['ytdlp']),
    });
    expect(ytdlpSpy).not.toHaveBeenCalled();
    expect(searchSpy).toHaveBeenCalled();
  });
});
