// @vitest-environment happy-dom
import { SabrStreamingAdapter } from 'googlevideo/sabr-streaming-adapter';
import { CompositeBuffer, UmpWriter } from 'googlevideo/ump';
import { MediaHeader, NextRequestPolicy, SabrContextUpdate, StreamProtectionStatus, UMPPartId } from 'googlevideo/protos';
import { CacheManager } from 'googlevideo/utils';
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopApi } from '@/desktop/tauriBridge';
import * as bridgeModule from '@/extension/bridge';
import * as ytAuth from '@/extension/useYtAuth';
import { sanitizePlaybackUri, sanitizeUiErrorMessage } from '../errorSanitizer';
import { botguard } from './botguard';
import * as innertube from './innertube';
import * as resolver from './resolver';
import {
  CLIENT_ATTEMPTS,
  CLIENT_ORDER,
  clientsFor,
  DEBUG_CLIENTS_KEY,
  excludeClient,
  onSessionChanged,
  resolvePlayer,
} from './resolver';
import {
  describePlaybackError,
  formatPlaybackError,
  pickLiveHlsAudioPlaylist,
  sabrClientInfo,
  YouTubeEngine,
} from './engine';
import { resolveDirectAudioStream } from './directStream';
import * as innertubeModule from './innertube';
import { resolveUpstreamResponseUri, SafeSabrUmpProcessor, ShakaPlayerAdapter } from './ShakaPlayerAdapter';

describe('YouTube playback fallback and Shaka critical error recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    onSessionChanged();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prioritizes WebPO clients ahead of mobile and VR fallback clients', () => {
    expect(CLIENT_ORDER).toEqual([
      'YTMUSIC',
      'VISIONOS',
      'WEB',
      'MWEB',
      'ANDROID_VR',
      'IOS',
      'ANDROID',
    ]);
    expect(CLIENT_ATTEMPTS).toBeGreaterThanOrEqual(CLIENT_ORDER.length);
  });

  it('resets temporary client exclusions on top-level retry instead of failing immediately', async () => {
    const vid = 'test-vid-reset';
    for (const c of CLIENT_ORDER) {
      excludeClient(vid, c, 'transient 403', false);
    }
    expect(clientsFor(vid, false)).toHaveLength(0);

    const askedClients: string[] = [];
    const fakeYt = {
      session: {
        context: { client: { visitorData: '' } },
        player: { signature_timestamp: 20000 },
      },
      actions: {
        execute: vi.fn(async (_path: string, body: { client: string }) => {
          askedClients.push(body.client);
          return {
            success: true,
            status_code: 200,
            headers: new Headers(),
            data: {
              playabilityStatus: { status: 'OK' },
              streamingData: {
                expiresInSeconds: '21540',
                serverAbrStreamingUrl: 'https://rr1---sn.googlevideo.com/sabr',
                formats: [],
                adaptiveFormats: [
                  {
                    itag: 140,
                    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                    bitrate: 128000,
                    initRange: { start: '0', end: '630' },
                    indexRange: { start: '631', end: '900' },
                    approxDurationMs: '289000',
                    audioQuality: 'AUDIO_QUALITY_MEDIUM',
                    audioSampleRate: '44100',
                    audioChannels: 2,
                    url: 'https://rr1---sn.googlevideo.com/videoplayback',
                  },
                ],
              },
              videoDetails: { videoId: vid, title: 'Tarot', author: '.Feast', lengthSeconds: '289' },
            },
          };
        }),
      },
    } as unknown as Parameters<typeof resolvePlayer>[0];

    const resolved = await resolvePlayer(fakeYt, vid, new Set(), false);
    expect(askedClients.length).toBeGreaterThan(0);
    expect(resolved.client).toBe(askedClients[0]);
  });

  it('triggers mid-stream recovery on non-401/403 CRITICAL Shaka errors', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-recover',
      title: 'Recovered Track',
      author: 'Artist',
      durationSec: 200,
      thumbnails: [],
      client: 'ANDROID_VR',
      format: '140 mp4a 128kbps direct',
      stream: {
        codec: 'AAC',
        itag: '140',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        channels: 2,
        mode: 'direct',
      },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-recover',
      client: 'VISIONOS',
      signed: false,
      mode: 'direct',
    };

    const criticalTimeout = {
      severity: shaka.util.Error.Severity.CRITICAL,
      code: shaka.util.Error.Code.TIMEOUT,
      data: ['https://rr1---sn.googlevideo.com/videoplayback'],
    } as unknown as shaka.util.Error;

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(criticalTimeout);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-recover', { startSec: 0, autoplay: true, preferSabr: true });
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].client).toBe('ANDROID_VR');
  });

  it('switches mid-stream direct 403 errors to SABR without excluding the client', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-403',
      title: 'Pesisir',
      author: 'Hindia',
      durationSec: 266,
      thumbnails: [],
      client: 'VISIONOS',
      format: '251 opus 140kbps SABR',
      stream: {
        codec: 'Opus',
        itag: '251',
        bitrateKbps: 140,
        sampleRateHz: 48000,
        channels: 2,
        mode: 'SABR',
      },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-403',
      client: 'VISIONOS',
      signed: false,
      mode: 'direct',
    };

    const refusalError = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      'http://127.0.0.1:54321/abcdef0123456789abcdef0123456789/proxy?url=https%3A%2F%2Frr5---sn.googlevideo.com%2Fvideoplayback%3Fc%3DVISIONOS%26sig%3DTOPSECRET',
      403,
    );

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(refusalError);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-403', { startSec: 0, autoplay: true, preferSabr: true });
    expect(clientsFor('vid-403', false)).toContain('VISIONOS');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].stream.mode).toBe('SABR');
  });

  it('retries SABR on the same response when direct playback hits HTTP 403', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const engineAny = engine as unknown as {
      startStream: (
        player: shaka.Player,
        resolved: resolver.ResolvedPlayer,
        startSec: number,
        autoplay: boolean,
        generation: number,
        preferSabr?: boolean,
      ) => Promise<{ stream: { mode: 'direct' | 'SABR' } }>;
      directManifest: ReturnType<typeof vi.fn>;
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
    };

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi
        .fn()
        .mockRejectedValueOnce(
          new shaka.util.Error(
            shaka.util.Error.Severity.CRITICAL,
            shaka.util.Error.Category.NETWORK,
            shaka.util.Error.Code.BAD_HTTP_STATUS,
            'http://127.0.0.1:54321/secret/proxy?url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fc%3DVISIONOS',
            403,
          ),
        )
        .mockResolvedValueOnce(undefined),
      seekRange: () => ({ start: 0, end: 266 }),
    } as unknown as shaka.Player;

    engineAny.directManifest = vi.fn(async () => '<MPD />');
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '251 opus 140kbps',
      stats: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const resolved = {
      videoId: 'vid-direct-403',
      client: 'VISIONOS',
      signed: false,
      yt: {} as resolver.ResolvedPlayer['yt'],
      info: {
        basic_info: { title: 'Pesisir', author: 'Hindia', duration: 266, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [{ has_audio: true, has_video: false, url: 'https://rr1.googlevideo.com/videoplayback' }],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0, false);
    expect(engineAny.directManifest).toHaveBeenCalledTimes(1);
    expect(engineAny.sabrManifest).toHaveBeenCalledTimes(1);
    expect(loaded.stream.mode).toBe('SABR');
  });

  it('uses SABR immediately for a WebPO client when no PO token is minted', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    vi.spyOn(botguard, 'mint').mockResolvedValue(undefined);

    const engineAny = engine as unknown as {
      startStream: (
        player: shaka.Player,
        resolved: resolver.ResolvedPlayer,
        startSec: number,
        autoplay: boolean,
        generation: number,
      ) => Promise<{ stream: { mode: 'direct' | 'SABR' } }>;
      directManifest: ReturnType<typeof vi.fn>;
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
    };

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi.fn(async () => {}),
      seekRange: () => ({ start: 0, end: 266 }),
    } as unknown as shaka.Player;

    engineAny.directManifest = vi.fn(async () => '<MPD />');
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '251 opus 140kbps',
      stats: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const resolved = {
      videoId: 'vid-webpo-nopot',
      client: 'YTMUSIC',
      signed: false,
      yt: {} as resolver.ResolvedPlayer['yt'],
      info: {
        basic_info: { title: 'Pesisir', author: 'Hindia', duration: 266, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [{ has_audio: true, has_video: false, url: 'https://rr1.googlevideo.com/videoplayback' }],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0);
    expect(engineAny.directManifest).not.toHaveBeenCalled();
    expect(engineAny.sabrManifest).toHaveBeenCalledTimes(1);
    expect(loaded.stream.mode).toBe('SABR');
  });

  it('walks multiple signed-in clients instead of stopping after the first 403', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    vi.spyOn(ytAuth, 'ytAuthSnapshot').mockReturnValue({ signedIn: true } as ReturnType<typeof ytAuth.ytAuthSnapshot>);
    vi.spyOn(botguard, 'init').mockResolvedValue();
    const anonYt = { tag: 'anon' } as unknown as resolver.ResolvedPlayer['yt'];
    const signedYt = { tag: 'signed' } as unknown as resolver.ResolvedPlayer['yt'];
    vi.spyOn(innertube, 'getInnertube').mockResolvedValue(anonYt);
    vi.spyOn(innertube, 'getSignedInnertube').mockResolvedValue(signedYt);

    const engineAny = engine as unknown as {
      ensurePlayer: ReturnType<typeof vi.fn>;
      startStream: ReturnType<typeof vi.fn>;
    };
    engineAny.ensurePlayer = vi.fn(async () => ({}) as shaka.Player);

    const signedAttempts: string[] = [];
    vi.spyOn(resolver, 'resolvePlayer').mockImplementation(async (_yt, vid, skip, signed) => {
      if (!signed) {
        return { videoId: vid, client: 'VISIONOS', signed: false, yt: anonYt, info: {} } as unknown as resolver.ResolvedPlayer;
      }
      const next = (['YTMUSIC', 'WEB'] as const).find((c) => !skip?.has(c));
      if (!next) throw new Error('No YouTube client would play this track');
      signedAttempts.push(next);
      return { videoId: vid, client: next, signed: true, yt: signedYt, info: {} } as unknown as resolver.ResolvedPlayer;
    });

    const refusal = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      'http://127.0.0.1:54321/secrettoken/proxy?url=https%3A%2F%2Frr5.googlevideo.com%2Fvideoplayback%3Fc%3DWEB_REMIX',
      403,
    );
    engineAny.startStream = vi.fn(async (_player, resolved: resolver.ResolvedPlayer) => {
      if (!resolved.signed || resolved.client === 'YTMUSIC') throw refusal;
      return {
        videoId: resolved.videoId,
        title: 'Pesisir',
        author: 'Hindia',
        durationSec: 266,
        thumbnails: [],
        client: resolved.client,
        format: '251 opus 140kbps SABR',
        stream: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2, mode: 'SABR' },
        loudnessDb: null,
      };
    });

    const loaded = await engine.load('vid-signed-loop', { autoplay: false });
    expect(signedAttempts).toEqual(['YTMUSIC', 'WEB']);
    expect(loaded.client).toBe('WEB');
  });

  it('never leaks loopback URLs, proxy tokens, or query secrets in logs or UI errors', () => {
    const rawUri =
      'http://127.0.0.1:54321/abcdef0123456789abcdef0123456789/proxy?url=' +
      encodeURIComponent(
        'https://rr5---sn.googlevideo.com/videoplayback?c=WEB_REMIX&sig=SIGSECRET&pot=POTSECRET&lsig=LSIGSECRET',
      );
    const shaka403 = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      rawUri,
      403,
    );

    expect(sanitizePlaybackUri(rawUri)).toBe('c=WEB_REMIX host=rr5---sn.googlevideo.com');
    const logLine = describePlaybackError(shaka403);
    expect(logLine).toBe('Shaka 1001 HTTP 403 [c=WEB_REMIX host=rr5---sn.googlevideo.com]');
    expect(logLine).not.toContain('127.0.0.1');
    expect(logLine).not.toContain('abcdef0123456789');
    expect(logLine).not.toContain('SIGSECRET');
    expect(logLine).not.toContain('POTSECRET');

    const uiLine = formatPlaybackError(shaka403);
    expect(uiLine).toBe('Stream blocked (HTTP 403)');
    expect(sanitizeUiErrorMessage(`Shaka 1001 HTTP 403 ${rawUri}`)).toBe('Stream blocked (HTTP 403)');
    expect(sanitizeUiErrorMessage(`failed fetching ${rawUri}`)).toBe('Could not play this track');
  });

  it('distinguishes HTTP_ERROR causes for player UI diagnostics', () => {
    const serverErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Server streaming error',
    );
    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );
    const abortedErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'UMP stream processing was aborted but did not produce a result.',
    );
    const netErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'http://127.0.0.1:54321/token/proxy?url=https%3A%2F%2Frr1.googlevideo.com',
      new TypeError('Failed to fetch'),
    );

    expect(formatPlaybackError(serverErr)).toBe('Stream verification failed');
    expect(formatPlaybackError(emptyErr)).toBe('Empty stream response');
    expect(formatPlaybackError(abortedErr)).toBe('Stream interrupted');
    expect(formatPlaybackError(netErr)).toBe('Stream connection failed');
  });

  it('recovers mid-stream on RECOVERABLE Server streaming error refusals', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-sabr-refusal',
      title: 'Recovered Track',
      author: 'Artist',
      durationSec: 200,
      thumbnails: [],
      client: 'VISIONOS',
      format: '140 mp4a 128kbps direct',
      stream: {
        codec: 'AAC',
        itag: '140',
        bitrateKbps: 128,
        sampleRateHz: 44100,
        channels: 2,
        mode: 'direct',
      },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-sabr-refusal',
      client: 'YTMUSIC',
      signed: true,
      mode: 'SABR',
    };

    const recoverableRefusal = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Server streaming error',
    );

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(recoverableRefusal);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-sabr-refusal', { startSec: 0, autoplay: true, preferSabr: true });
    expect(clientsFor('vid-sabr-refusal', true)).not.toContain('YTMUSIC');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].client).toBe('VISIONOS');
  });

  it('preserves upstream googlevideo URI through loopback proxy so SABR responseFilter executes', async () => {
    const upstream = 'https://rr2---sn.googlevideo.com/videoplayback?expire=123&sabr=1&rn=0';
    const proxied = `http://127.0.0.1:54321/token/proxy?url=${encodeURIComponent(upstream)}`;
    expect(resolveUpstreamResponseUri(upstream, proxied)).toBe(upstream);
    expect(resolveUpstreamResponseUri(upstream, 'http://127.0.0.1:54321/token/proxy')).toBe(upstream);
    expect(resolveUpstreamResponseUri(upstream, undefined)).toBe(upstream);
    expect(resolveUpstreamResponseUri(upstream, 'https://rr3---sn.googlevideo.com/videoplayback?sabr=1')).toBe(
      'https://rr3---sn.googlevideo.com/videoplayback?sabr=1',
    );

    const adapter = new ShakaPlayerAdapter();
    let capturedResponseFilter:
      | ((type: shaka.net.NetworkingEngine.RequestType, response: shaka.extern.Response, context?: shaka.extern.RequestContext) => Promise<void>)
      | undefined;
    const fakePlayer = {
      getNetworkingEngine: () => ({
        registerRequestFilter: vi.fn(),
        unregisterRequestFilter: vi.fn(),
        registerResponseFilter: vi.fn((fn) => {
          capturedResponseFilter = fn;
        }),
        unregisterResponseFilter: vi.fn(),
        request: vi.fn(),
      }),
      getConfiguration: () => ({ streaming: { retryParameters: {} } }),
    } as unknown as shaka.Player;
    const reqMeta = {
      getRequestMetadata: vi.fn(() => undefined),
    };
    const fakeHttp = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    adapter.initialize(fakePlayer, reqMeta as never, undefined as never);
    const interceptor = vi.fn(async () => undefined);
    adapter.registerResponseInterceptor(interceptor);

    const shakaResp = adapter.createShakaResponse({
      uri: upstream,
      request: { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      requestType: shaka.net.NetworkingEngine.RequestType.SEGMENT,
      response: {
        status: 200,
        url: proxied,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
      } as Response,
      arrayBuffer: new ArrayBuffer(0),
    });
    expect(shakaResp.uri).toBe(upstream);
    await capturedResponseFilter?.(shaka.net.NetworkingEngine.RequestType.SEGMENT, shakaResp);
    expect(interceptor).toHaveBeenCalledTimes(1);

    adapter.dispose();
    fakeHttp.mockRestore();
  });

  it('allows empty UMP response for reloadPlaybackContext and preserves CRITICAL 403 errors', async () => {
    const adapter = new ShakaPlayerAdapter();
    const upstream = 'https://rr2---sn.googlevideo.com/videoplayback?expire=123&sabr=1&rn=1';
    const metaReload = {
      isSABR: true,
      streamInfo: { reloadPlaybackContext: { token: 'abc' } },
    };
    const fakeRes = await (
      adapter as unknown as {
        handleUmpResponse: (
          response: Response,
          requestMetadata: unknown,
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          progressUpdated: () => void,
          abortController: AbortController,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).handleUmpResponse(
      {
        status: 200,
        ok: true,
        url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response,
      metaReload,
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      () => {},
      new AbortController(),
      0,
    );
    expect(fakeRes.status).toBe(200);
    expect(fakeRes.uri).toBe(upstream);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      status: 403,
      ok: false,
      url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
      headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);

    const reqPromise = (
      adapter as unknown as {
        request: (
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          init: RequestInit,
          abortController: AbortController,
          abortStatus: { canceled: boolean; timedOut: boolean },
          progressUpdated: () => void,
          headersReceived: () => void,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).request(
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      { method: 'POST' },
      new AbortController(),
      { canceled: false, timedOut: false },
      () => {},
      () => {},
      0,
    );

    await expect(reqPromise).rejects.toMatchObject({
      severity: shaka.util.Error.Severity.CRITICAL,
      code: shaka.util.Error.Code.BAD_HTTP_STATUS,
      data: expect.arrayContaining([403]),
    });
    fetchSpy.mockRestore();
  });

  it('isolates dual-deck ShakaPlayerAdapter scheme routing when disposing the second deck', () => {
    const unregisterSpy = vi.spyOn(shaka.net.NetworkingEngine, 'unregisterScheme');
    const isSupportedSpy = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    const makeFakePlayer = () =>
      ({
        getNetworkingEngine: () => ({
          registerRequestFilter: vi.fn(),
          unregisterRequestFilter: vi.fn(),
          registerResponseFilter: vi.fn(),
          unregisterResponseFilter: vi.fn(),
        }),
      }) as unknown as shaka.Player;

    const deckA = new ShakaPlayerAdapter();
    const deckB = new ShakaPlayerAdapter();
    deckA.initialize(makeFakePlayer(), { getRequestMetadata: () => undefined } as never, undefined as never);
    deckB.initialize(makeFakePlayer(), { getRequestMetadata: () => undefined } as never, undefined as never);

    const uriA = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=10';
    (deckA as unknown as { ownedUris: Set<string> }).ownedUris.add(uriA);

    deckB.dispose();
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(deckA.ownsRequestUri(uriA)).toBe(true);
    expect(deckA.ownsRequestUri('https://cdn.example.com/addon.flac')).toBe(false);

    deckA.dispose();
    expect(unregisterSpy).not.toHaveBeenCalled();
    isSupportedSpy.mockRestore();
  });

  it('maps SABR clientInfo to the resolved client and defaults to SABR-first with direct fallback', async () => {
    const fakeYt = {
      session: {
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20260623.01.00',
            osName: 'Windows',
            osVersion: '10.0',
          },
        },
      },
    } as unknown as resolver.ResolvedPlayer['yt'];

    expect(sabrClientInfo('VISIONOS', fakeYt).clientName).toBe(101);
    expect(sabrClientInfo('ANDROID_VR', fakeYt).clientName).toBe(28);
    expect(sabrClientInfo('IOS', fakeYt).clientName).toBe(5);
    expect(sabrClientInfo('YTMUSIC', fakeYt).clientName).toBe(67);
    expect(sabrClientInfo('ANDROID', fakeYt).clientName).toBe(3);
    expect(sabrClientInfo('MWEB', fakeYt).clientName).toBe(2);
    expect(sabrClientInfo('WEB', fakeYt).clientName).toBe(1);

    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const engineAny = engine as unknown as {
      startStream: (
        player: shaka.Player,
        resolved: resolver.ResolvedPlayer,
        startSec: number,
        autoplay: boolean,
        generation: number,
        preferSabr?: boolean,
      ) => Promise<{ stream: { mode: 'direct' | 'SABR' } }>;
      directManifest: ReturnType<typeof vi.fn>;
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
      direct: resolver.ResolvedPlayer | null;
    };

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi
        .fn()
        .mockRejectedValueOnce(new Error('SABR failed'))
        .mockResolvedValueOnce(undefined),
      seekRange: () => ({ start: 0, end: 240 }),
    } as unknown as shaka.Player;

    engineAny.directManifest = vi.fn(async () => '<MPD />');
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '140 mp4a 128kbps',
      stats: { codec: 'AAC', itag: '140', bitrateKbps: 128, sampleRateHz: 44100, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const resolved = {
      videoId: 'vid-sabr-first',
      client: 'VISIONOS',
      signed: false,
      yt: fakeYt,
      info: {
        basic_info: { title: 'Janji Palsu', author: 'Hindia', duration: 240, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [
            { has_audio: true, has_video: false, url: 'https://rr1.googlevideo.com/videoplayback' },
            { has_audio: false, has_video: true, url: 'https://rr1.googlevideo.com/videoplayback?v=1' },
          ],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    const loaded = await engineAny.startStream(fakePlayer, resolved, 0, false, 0);
    expect(engineAny.sabrManifest).toHaveBeenCalledTimes(1);
    expect(engineAny.directManifest).toHaveBeenCalledTimes(1);
    expect(loaded.stream.mode).toBe('direct');
    expect(engineAny.direct).toBe(resolved);
  });

  it('attaches WebPO onMintPoToken for VISIONOS SABR but not native ANDROID_VR, IOS, or ANDROID', async () => {
    const onMintSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'onMintPoToken');
    const onReloadSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'onReloadPlayerResponse');
    const attachSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'attach').mockImplementation(() => {});
    const setUrlSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'setStreamingURL').mockImplementation(() => {});
    const setCfgSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'setUstreamerConfig').mockImplementation(() => {});
    const setFmtsSpy = vi.spyOn(SabrStreamingAdapter.prototype, 'setServerAbrFormats').mockImplementation(() => {});
    vi.spyOn(botguard, 'coldStartToken').mockResolvedValue('cold-token');

    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    const sabrManifest = (
      engine as unknown as {
        sabrManifest: (player: shaka.Player, resolved: resolver.ResolvedPlayer) => Promise<string>;
      }
    ).sabrManifest.bind(engine);

    const makeResolved = (client: resolver.PlayerClientName) =>
      ({
        videoId: `vid-${client}`,
        client,
        signed: false,
        yt: {
          session: {
            context: {
              client: {
                clientName: 'WEB',
                clientVersion: '2.20260623.01.00',
                osName: 'Windows',
                osVersion: '10.0',
              },
            },
            player: { decipher: vi.fn(async (url: string) => url) },
          },
        },
        info: {
          streaming_data: {
            server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
            adaptive_formats: [],
          },
          player_config: {
            media_common_config: {
              media_ustreamer_request_config: {
                video_playback_ustreamer_config: 'cfg',
              },
            },
          },
          toDash: vi.fn(async () => '<MPD />'),
        },
      }) as unknown as resolver.ResolvedPlayer;

    for (const [client, expectsWebPo] of [
      ['VISIONOS', true],
      ['ANDROID_VR', false],
      ['IOS', false],
      ['ANDROID', false],
    ] as const) {
      onMintSpy.mockClear();
      await sabrManifest({} as shaka.Player, makeResolved(client));
      expect(onMintSpy).toHaveBeenCalledTimes(expectsWebPo ? 1 : 0);
    }

    onReloadSpy.mockRestore();
    attachSpy.mockRestore();
    setUrlSpy.mockRestore();
    setCfgSpy.mockRestore();
    setFmtsSpy.mockRestore();
  });

  it('aborts pending ShakaPlayerAdapter request and response interceptors immediately on dispose', async () => {
    const adapter = new ShakaPlayerAdapter();
    const isSupportedSpy = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    let capturedReqFilter:
      | ((type: shaka.net.NetworkingEngine.RequestType, req: shaka.extern.Request) => Promise<void>)
      | undefined;
    let capturedRespFilter:
      | ((type: shaka.net.NetworkingEngine.RequestType, resp: shaka.extern.Response) => Promise<void>)
      | undefined;

    const fakePlayer = {
      getNetworkingEngine: () => ({
        registerRequestFilter: vi.fn((fn) => {
          capturedReqFilter = fn;
        }),
        unregisterRequestFilter: vi.fn(),
        registerResponseFilter: vi.fn((fn) => {
          capturedRespFilter = fn;
        }),
        unregisterResponseFilter: vi.fn(),
      }),
    } as unknown as shaka.Player;

    adapter.initialize(fakePlayer, { getRequestMetadata: () => undefined } as never, undefined as never);
    const neverResolving = () => new Promise<undefined>(() => {});
    adapter.registerRequestInterceptor(neverResolving);
    adapter.registerResponseInterceptor(neverResolving);

    const gvUri = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=0';
    const reqPending = capturedReqFilter!(shaka.net.NetworkingEngine.RequestType.SEGMENT, {
      uris: [gvUri],
      method: 'POST',
      headers: {},
    } as unknown as shaka.extern.Request);
    const respPending = capturedRespFilter!(shaka.net.NetworkingEngine.RequestType.SEGMENT, {
      uri: gvUri,
      originalUri: gvUri,
      originalRequest: { uris: [gvUri], method: 'POST', headers: {} },
      headers: {},
      data: new ArrayBuffer(0),
    } as unknown as shaka.extern.Response);

    adapter.dispose();

    await expect(reqPending).rejects.toMatchObject({
      code: shaka.util.Error.Code.OPERATION_ABORTED,
    });
    await expect(respPending).rejects.toMatchObject({
      code: shaka.util.Error.Code.OPERATION_ABORTED,
    });
    isSupportedSpy.mockRestore();
  });

  it('ignores empty UMP pacing responses while buffered ahead and escalates after 3 starved errors', async () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'currentTime', { value: 10, writable: true, configurable: true });
    let bufferedEnd = 20;
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({
        length: 1,
        start: () => 0,
        end: () => bufferedEnd,
      }),
    });

    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-empty-ump',
      title: 'Janji Palsu',
      author: 'Hindia',
      durationSec: 240,
      thumbnails: [],
      client: 'ANDROID_VR',
      format: '251 opus 140kbps SABR',
      stream: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2, mode: 'SABR' },
      loudnessDb: null,
    });
    const recoveredSpy = vi.fn();
    engine.onRecovered = recoveredSpy;
    engine.shouldResumeOnRecover = () => true;

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } }).current = {
      videoId: 'vid-empty-ump',
      client: 'VISIONOS',
      signed: false,
      mode: 'SABR',
    };

    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );
    const criticalEmptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );

    const onShakaError = (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError.bind(engine);
    // With 10s buffered ahead, empty UMP responses (even CRITICAL-promoted) are pacing and must not exclude the client.
    onShakaError(emptyErr);
    onShakaError(criticalEmptyErr);
    onShakaError(criticalEmptyErr);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(clientsFor('vid-empty-ump', false)).toContain('VISIONOS');

    // When starved (< 2s buffered ahead), escalate after the 3rd consecutive empty UMP error.
    bufferedEnd = 10.5;
    onShakaError(emptyErr);
    onShakaError(criticalEmptyErr);
    expect(loadSpy).not.toHaveBeenCalled();

    onShakaError(criticalEmptyErr);
    await Promise.resolve();
    await Promise.resolve();
    expect(loadSpy).toHaveBeenCalledWith('vid-empty-ump', { startSec: 10, autoplay: true, preferSabr: true });
    expect(clientsFor('vid-empty-ump', false)).not.toContain('VISIONOS');
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates concurrent dual-deck ShakaPlayerAdapter routing when both use rn=0', () => {
    const isSupportedSpy = vi.spyOn(shaka.net.HttpFetchPlugin, 'isSupported').mockReturnValue(true);
    const makeFakePlayer = () =>
      ({
        getNetworkingEngine: () => ({
          registerRequestFilter: vi.fn(),
          unregisterRequestFilter: vi.fn(),
          registerResponseFilter: vi.fn(),
          unregisterResponseFilter: vi.fn(),
        }),
      }) as unknown as shaka.Player;

    const sharedMetaA = {
      getRequestMetadata: vi.fn((url: string) => (new URL(url).searchParams.get('rn') === '0' ? { isSABR: true } : undefined)),
    };
    const deckA = new ShakaPlayerAdapter();
    const deckB = new ShakaPlayerAdapter();
    deckA.initialize(makeFakePlayer(), sharedMetaA as never, undefined as never);
    deckB.initialize(makeFakePlayer(), { getRequestMetadata: () => undefined } as never, undefined as never);

    const uriA = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=0&id=a';
    const uriB = 'https://rr2---sn.googlevideo.com/videoplayback?sabr=1&rn=0&id=b';
    (deckA as unknown as { ownedUris: Set<string> }).ownedUris.add(uriA);
    (deckB as unknown as { ownedUris: Set<string> }).ownedUris.add(uriB);

    expect(deckA.ownsRequestUri(uriA)).toBe(true);
    expect(deckA.ownsRequestUri(uriB)).toBe(false);
    expect(deckB.ownsRequestUri(uriB)).toBe(true);
    expect(deckB.ownsRequestUri(uriA)).toBe(false);

    deckA.dispose();
    deckB.dispose();
    isSupportedSpy.mockRestore();
  });

  it('throws recoverable error when sabrContextUpdate has an empty value instead of returning 0 bytes', async () => {
    const adapter = new ShakaPlayerAdapter();
    const upstream = 'https://rr2---sn.googlevideo.com/videoplayback?expire=123&sabr=1&rn=2';
    const metaEmptyCtx = {
      isSABR: true,
      streamInfo: { sabrContextUpdate: { type: 1, value: new Uint8Array(0) } },
    };

    const call = (
      adapter as unknown as {
        handleUmpResponse: (
          response: Response,
          requestMetadata: unknown,
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          progressUpdated: () => void,
          abortController: AbortController,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).handleUmpResponse(
      {
        status: 200,
        ok: true,
        url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response,
      metaEmptyCtx,
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      () => {},
      new AbortController(),
      0,
    );

    await expect(call).rejects.toMatchObject({
      code: shaka.util.Error.Code.HTTP_ERROR,
      data: expect.arrayContaining(['Empty response with no redirect information']),
    });
  });

  it('keeps consecutiveUmpErrors during timeupdate when buffered < 2s and clears once buffered >= 5s', () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'currentTime', { value: 10, writable: true, configurable: true });
    let bufferedEnd = 11.2;
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
    });

    const engine = new YouTubeEngine(audio);
    const internals = engine as unknown as {
      current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } | null;
      consecutiveUmpErrors: { videoId: string; count: number };
    };
    internals.current = { videoId: 'vid-buf', client: 'VISIONOS', signed: false, mode: 'SABR' };
    internals.consecutiveUmpErrors = { videoId: 'vid-buf', count: 2 };

    audio.dispatchEvent(new Event('timeupdate'));
    expect(internals.consecutiveUmpErrors.count).toBe(2);

    bufferedEnd = 16;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(internals.consecutiveUmpErrors.count).toBe(0);
  });

  it('retries play() after firstAudio when initial play() rejects with AbortError in loadMode', async () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'paused', { value: true, writable: true, configurable: true });
    const playSpy = vi
      .spyOn(audio, 'play')
      .mockRejectedValueOnce(new DOMException('interrupted by load', 'AbortError'))
      .mockImplementationOnce(async () => {
        Object.defineProperty(audio, 'paused', { value: false, writable: true, configurable: true });
      });

    const engine = new YouTubeEngine(audio);
    const engineAny = engine as unknown as {
      startStream: (
        player: shaka.Player,
        resolved: resolver.ResolvedPlayer,
        startSec: number,
        autoplay: boolean,
        generation: number,
        preferSabr?: boolean,
      ) => Promise<{ stream: { mode: 'direct' | 'SABR' } }>;
      sabrManifest: ReturnType<typeof vi.fn>;
      selectAudio: ReturnType<typeof vi.fn>;
      firstAudio: ReturnType<typeof vi.fn>;
    };
    engineAny.sabrManifest = vi.fn(async () => '<MPD />');
    engineAny.selectAudio = vi.fn(() => ({
      label: '251 opus 140kbps',
      stats: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2 },
    }));
    engineAny.firstAudio = vi.fn(async () => {});

    const fakePlayer = {
      unload: vi.fn(async () => {}),
      load: vi.fn(async () => {}),
      seekRange: () => ({ start: 0, end: 240 }),
    } as unknown as shaka.Player;
    const resolved = {
      videoId: 'vid-abort-retry',
      client: 'VISIONOS',
      signed: false,
      yt: {} as resolver.ResolvedPlayer['yt'],
      info: {
        basic_info: { title: 'Track', author: 'Artist', duration: 240, thumbnail: [] },
        streaming_data: {
          server_abr_streaming_url: 'https://rr1.googlevideo.com/sabr',
          adaptive_formats: [],
        },
        player_config: null,
      },
    } as unknown as resolver.ResolvedPlayer;

    await engineAny.startStream(fakePlayer, resolved, 0, true, 0, true);
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(audio.paused).toBe(false);
  });

  it('prevents trailing segments in a multi-segment UMP chunk from corrupting streamInfo.mediaHeader', () => {
    const buildUmp = (parts: Array<[number, Uint8Array]>) => {
      const buf = new CompositeBuffer();
      const writer = new UmpWriter(buf);
      for (const [type, bytes] of parts) {
        writer.write(type, bytes);
      }
      return buf.chunks.reduce((acc, c) => {
        const out = new Uint8Array(acc.length + c.length);
        out.set(acc, 0);
        out.set(c, acc.length);
        return out;
      }, new Uint8Array(0));
    };
    const mediaPart = (headerId: number, payload: Uint8Array) => {
      const out = new Uint8Array(1 + payload.length);
      out[0] = headerId;
      out.set(payload, 1);
      return out;
    };

    const format = { itag: 251, xtags: '', lastModified: '1', bitrate: 140000, approxDurationMs: 240000, mimeType: 'audio/webm' };
    const initBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const seg1Bytes = new Uint8Array([11, 12, 13, 14]);
    const seg2Bytes = new Uint8Array([21, 22, 23, 24]);
    const seg3Bytes = new Uint8Array([31, 32, 33, 34]);

    // Init request receiving I0 + S1 in one chunk must keep mediaHeader as I0.
    const cache = new CacheManager(3, 300);
    const initMeta: any = {
      format,
      isSABR: true,
      isUMP: true,
      isInit: true,
      byteRange: { start: 0, end: 7 },
      timestamp: Date.now(),
    };
    const initChunk = buildUmp([
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 0, itag: 251, isInitSeg: true }).finish()],
      [UMPPartId.MEDIA, mediaPart(0, initBytes)],
      [UMPPartId.MEDIA_END, new Uint8Array([0])],
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 1, itag: 251, isInitSeg: false, sequenceNumber: 1, startMs: '0', durationMs: '10000' }).finish()],
      [UMPPartId.MEDIA, mediaPart(1, seg1Bytes)],
      [UMPPartId.MEDIA_END, new Uint8Array([1])],
      [UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({ backoffTimeMs: 500 }).finish()],
    ]);
    const initProc = new SafeSabrUmpProcessor(initMeta, cache);
    const initRes = initProc.processChunk(initChunk);
    expect(initRes?.data).toEqual(initBytes);
    expect(initMeta.streamInfo?.mediaHeader?.isInitSeg).toBe(true);
    expect(initMeta.streamInfo?.mediaHeader?.sequenceNumber).toBe(0);
    expect(initMeta.streamInfo?.nextRequestPolicy?.backoffTimeMs).toBe(500);

    // Media request receiving S2 + S3 in one chunk must keep mediaHeader as seq 2.
    const mediaMeta: any = { format, isSABR: true, isUMP: true, isInit: false, timestamp: Date.now() };
    const multiMediaChunk = buildUmp([
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 0, itag: 251, isInitSeg: false, sequenceNumber: 2, startMs: '10000', durationMs: '10000' }).finish()],
      [UMPPartId.MEDIA, mediaPart(0, seg2Bytes)],
      [UMPPartId.MEDIA_END, new Uint8Array([0])],
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 1, itag: 251, isInitSeg: false, sequenceNumber: 3, startMs: '20000', durationMs: '10000' }).finish()],
      [UMPPartId.MEDIA, mediaPart(1, seg3Bytes)],
      [UMPPartId.MEDIA_END, new Uint8Array([1])],
    ]);
    const mediaProc = new SafeSabrUmpProcessor(mediaMeta, cache);
    const mediaRes = mediaProc.processChunk(multiMediaChunk);
    expect(mediaRes?.data).toEqual(seg2Bytes);
    expect(mediaMeta.streamInfo?.mediaHeader?.sequenceNumber).toBe(2);

    // Media request receiving unsolicited I0 before S1 skips I0, caches it, and returns S1.
    const mediaCache = new CacheManager(3, 300);
    const skipInitMeta: any = { format, isSABR: true, isUMP: true, isInit: false, timestamp: Date.now() };
    const initThenMediaChunk = buildUmp([
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 0, itag: 251, isInitSeg: true }).finish()],
      [UMPPartId.MEDIA, mediaPart(0, initBytes)],
      [UMPPartId.MEDIA_END, new Uint8Array([0])],
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 0, itag: 251, isInitSeg: false, sequenceNumber: 1, startMs: '0', durationMs: '10000' }).finish()],
      [UMPPartId.MEDIA, mediaPart(0, seg1Bytes)],
      [UMPPartId.MEDIA_END, new Uint8Array([0])],
    ]);
    const skipProc = new SafeSabrUmpProcessor(skipInitMeta, mediaCache);
    const skipRes = skipProc.processChunk(initThenMediaChunk);
    expect(skipRes?.data).toEqual(seg1Bytes);
    expect(skipInitMeta.streamInfo?.mediaHeader?.isInitSeg).toBe(false);
    expect(skipInitMeta.streamInfo?.mediaHeader?.sequenceNumber).toBe(1);
    expect(mediaCache.getCacheEntries().initSegmentCache.size).toBe(1);
    cache.dispose();
    mediaCache.dispose();
  });

  it('surfaces SPS(2) empty UMP as Stream attestation required unless a context update accompanies it', async () => {
    const encodeParts = (parts: Array<[number, Uint8Array]>) => {
      const buf = new CompositeBuffer();
      const writer = new UmpWriter(buf);
      for (const [type, bytes] of parts) writer.write(type, bytes);
      return buf.chunks.reduce((acc, c) => {
        const out = new Uint8Array(acc.length + c.length);
        out.set(acc, 0);
        out.set(c, acc.length);
        return out;
      }, new Uint8Array(0));
    };

    const adapter = new ShakaPlayerAdapter();
    const upstream = 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&rn=6';
    const handleUmp = (
      adapter as unknown as {
        handleUmpResponse: (
          response: Response,
          requestMetadata: unknown,
          uri: string,
          request: shaka.extern.Request,
          requestType: shaka.net.NetworkingEngine.RequestType,
          progressUpdated: () => void,
          abortController: AbortController,
          minBytes: number,
        ) => Promise<shaka.extern.Response>;
      }
    ).handleUmpResponse.bind(adapter);

    const sps2Bytes = encodeParts([
      [UMPPartId.STREAM_PROTECTION_STATUS, StreamProtectionStatus.encode({ status: 2 }).finish()],
      [UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({ backoffTimeMs: 2000 }).finish()],
    ]);

    // Streaming ReadableStream body path -> rejects with 'Stream attestation required'.
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(sps2Bytes);
        controller.close();
      },
    });
    await expect(
      handleUmp(
        {
          status: 200,
          ok: true,
          url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
          headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
          body: streamBody,
        } as unknown as Response,
        { isSABR: true, isUMP: true, isInit: false },
        upstream,
        { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
        shaka.net.NetworkingEngine.RequestType.SEGMENT,
        () => {},
        new AbortController(),
        0,
      ),
    ).rejects.toMatchObject({
      code: shaka.util.Error.Code.HTTP_ERROR,
      data: expect.arrayContaining(['Stream attestation required']),
    });

    // Non-streaming arrayBuffer path with SPS(2) + usable SabrContextUpdate -> returns empty 200 so adapter retries.
    const sps2WithCtx = encodeParts([
      [UMPPartId.STREAM_PROTECTION_STATUS, StreamProtectionStatus.encode({ status: 2 }).finish()],
      [
        UMPPartId.SABR_CONTEXT_UPDATE,
        SabrContextUpdate.encode({ type: 1, value: new Uint8Array([9, 8, 7]), sendByDefault: true }).finish(),
      ],
    ]);
    const retryResp = await handleUmp(
      {
        status: 200,
        ok: true,
        url: `http://127.0.0.1:54321/tok/proxy?url=${encodeURIComponent(upstream)}`,
        headers: new Headers({ 'content-type': 'application/vnd.yt-ump' }),
        body: null,
        arrayBuffer: async () => sps2WithCtx.buffer.slice(sps2WithCtx.byteOffset, sps2WithCtx.byteOffset + sps2WithCtx.byteLength),
      } as unknown as Response,
      { isSABR: true, isUMP: true, isInit: false },
      upstream,
      { uris: [upstream], method: 'POST', headers: {} } as unknown as shaka.extern.Request,
      shaka.net.NetworkingEngine.RequestType.SEGMENT,
      () => {},
      new AbortController(),
      0,
    );
    expect(retryResp.status).toBe(200);
  });

  it('triggers immediate failover on Stream attestation required, preserving healthy BotGuard for VISIONOS and refreshing+retrying once for YTMUSIC', async () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'currentTime', { value: 25, writable: true, configurable: true });
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => 60 }),
    });

    const engine = new YouTubeEngine(audio);
    const invalidateSpy = vi.spyOn(botguard, 'invalidate').mockImplementation(() => {});
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-sps2',
      title: 'Evaluasi',
      author: 'Hindia',
      durationSec: 200,
      thumbnails: [],
      client: 'YTMUSIC',
      format: '251 opus 140kbps SABR',
      stream: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2, mode: 'SABR' },
      loudnessDb: null,
    });
    engine.shouldResumeOnRecover = () => true;
    const engineAny = engine as unknown as {
      current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } | null;
      onShakaError: (e: shaka.util.Error) => void;
    };

    const sps2Error = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Stream attestation required',
    );
    expect(formatPlaybackError(sps2Error)).toBe('Stream verification failed');

    // Non-WebPO VISIONOS excludes itself immediately without throwing away a healthy YTMUSIC BotGuard token.
    engineAny.current = { videoId: 'vid-sps2', client: 'VISIONOS', signed: false, mode: 'SABR' };
    engineAny.onShakaError(sps2Error);
    await Promise.resolve();
    await Promise.resolve();

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(clientsFor('vid-sps2', false)).not.toContain('VISIONOS');
    expect(loadSpy).toHaveBeenCalledWith('vid-sps2', { startSec: 25, autoplay: true, preferSabr: true });

    // WebPO YTMUSIC invalidates BotGuard and retries YTMUSIC once before excluding it.
    loadSpy.mockClear();
    engineAny.current = { videoId: 'vid-sps2-ytm', client: 'YTMUSIC', signed: false, mode: 'SABR' };
    engineAny.onShakaError(sps2Error);
    await Promise.resolve();
    await Promise.resolve();

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(clientsFor('vid-sps2-ytm', false)).toContain('YTMUSIC');
    expect(loadSpy).toHaveBeenCalledWith('vid-sps2-ytm', { startSec: 25, autoplay: true, preferSabr: true });

    // A second attestation refusal on YTMUSIC for the same track now excludes YTMUSIC.
    engineAny.current = { videoId: 'vid-sps2-ytm', client: 'YTMUSIC', signed: false, mode: 'SABR' };
    engineAny.onShakaError(sps2Error);
    await Promise.resolve();
    await Promise.resolve();

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(clientsFor('vid-sps2-ytm', false)).not.toContain('YTMUSIC');
  });

  it('fails firstAudio fast on refusal or 3 empty UMP responses during load, even if error fired before firstAudio attached', async () => {
    const audio = new Audio();
    Object.defineProperty(audio, 'readyState', { value: 0, writable: true, configurable: true });
    const engine = new YouTubeEngine(audio);
    const engineAny = engine as unknown as {
      loading: boolean;
      current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } | null;
      firstAudio: (gen: number) => Promise<void>;
      onShakaError: (e: shaka.util.Error) => void;
    };

    engineAny.loading = true;
    engineAny.current = { videoId: 'vid-fast-fail', client: 'VISIONOS', signed: false, mode: 'SABR' };
    const p1 = engineAny.firstAudio(0);
    const refusal = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Stream attestation required',
    );
    engineAny.onShakaError(refusal);
    await expect(p1).rejects.toBe(refusal);

    // Refusal fired during player.load()/selectAudio() before firstAudio() is awaited still rejects immediately.
    engineAny.onShakaError(refusal);
    await expect(engineAny.firstAudio(0)).rejects.toBe(refusal);

    // Three empty UMP responses during load also reject fast.
    const p2 = engineAny.firstAudio(0);
    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );
    engineAny.onShakaError(emptyErr);
    engineAny.onShakaError(emptyErr);
    engineAny.onShakaError(emptyErr);
    await expect(p2).rejects.toBe(emptyErr);
  });

  it('escalates proactively after 4 frozen-buffer empty UMPs and carries stall count into starvation without 7s dead silence', async () => {
    const audio = new Audio();
    let currentTime = 30;
    let bufferedEnd = 60;
    Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => currentTime });
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
    });

    const engine = new YouTubeEngine(audio);
    const loadSpy = vi.spyOn(engine, 'load').mockResolvedValue({
      videoId: 'vid-vr-wall',
      title: 'Nina',
      author: '.Feast',
      durationSec: 277,
      thumbnails: [],
      client: 'YTMUSIC',
      format: '251 opus 140kbps SABR',
      stream: { codec: 'Opus', itag: '251', bitrateKbps: 140, sampleRateHz: 48000, channels: 2, mode: 'SABR' },
      loudnessDb: null,
    });
    engine.shouldResumeOnRecover = () => true;
    const engineAny = engine as unknown as {
      current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } | null;
      onShakaError: (e: shaka.util.Error) => void;
    };
    engineAny.current = { videoId: 'vid-vr-wall', client: 'ANDROID_VR', signed: false, mode: 'SABR' };

    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );

    // 3 errors, then buffer grows -> resets stall counter (genuine pacing).
    for (let i = 0; i < 3; i++) engineAny.onShakaError(emptyErr);
    bufferedEnd = 70;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(loadSpy).not.toHaveBeenCalled();

    // Freeze bufferedEnd at 70s: 3 errors wait, 4th escalates proactively before buffer runs dry.
    for (let i = 0; i < 3; i++) engineAny.onShakaError(emptyErr);
    expect(loadSpy).not.toHaveBeenCalled();

    engineAny.onShakaError(emptyErr);
    await Promise.resolve();
    await Promise.resolve();
    expect(clientsFor('vid-vr-wall', false)).not.toContain('ANDROID_VR');
    expect(loadSpy).toHaveBeenCalledWith('vid-vr-wall', { startSec: 30, autoplay: true, preferSabr: true });

    // Carry-over test: 2 frozen-buffer stalls while buffered ahead, then starvation triggers immediate escalation.
    loadSpy.mockClear();
    currentTime = 55;
    bufferedEnd = 60;
    engineAny.current = { videoId: 'vid-vr-carry', client: 'IOS', signed: false, mode: 'SABR' };
    engineAny.onShakaError(emptyErr);
    engineAny.onShakaError(emptyErr);
    expect(loadSpy).not.toHaveBeenCalled();

    currentTime = 59.9;
    engineAny.onShakaError(emptyErr);
    await Promise.resolve();
    await Promise.resolve();
    expect(clientsFor('vid-vr-carry', false)).not.toContain('IOS');
    expect(loadSpy).toHaveBeenCalledWith('vid-vr-carry', { startSec: 59.9, autoplay: true, preferSabr: true });
  });

  it('parses multi-segment UMP streams losslessly even when chunks split inside 1-byte varint header boundaries', () => {
    const buildUmp = (parts: Array<[number, Uint8Array]>) => {
      const buf = new CompositeBuffer();
      const writer = new UmpWriter(buf);
      for (const [type, bytes] of parts) writer.write(type, bytes);
      return buf.chunks.reduce((acc, c) => {
        const out = new Uint8Array(acc.length + c.length);
        out.set(acc, 0);
        out.set(c, acc.length);
        return out;
      }, new Uint8Array(0));
    };
    const mediaPart = (headerId: number, payload: Uint8Array) => {
      const out = new Uint8Array(1 + payload.length);
      out[0] = headerId;
      out.set(payload, 1);
      return out;
    };

    const format = { itag: 251, xtags: '', lastModified: '1', bitrate: 140000, approxDurationMs: 240000, mimeType: 'audio/webm' };
    const payload = new Uint8Array(300);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 7) & 0xff;
    const raw = buildUmp([
      [UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({ backoffTimeMs: 250 }).finish()],
      [UMPPartId.MEDIA_HEADER, MediaHeader.encode({ headerId: 0, itag: 251, isInitSeg: false, sequenceNumber: 7, startMs: '60000', durationMs: '10000' }).finish()],
      [UMPPartId.MEDIA, mediaPart(0, payload)],
      [UMPPartId.MEDIA_END, new Uint8Array([0])],
    ]);

    const meta: any = { format, isSABR: true, isUMP: true, isInit: false, timestamp: Date.now() };
    const proc = new SafeSabrUmpProcessor(meta);
    let result: ReturnType<SafeSabrUmpProcessor['processChunk']>;
    // Feed 1 byte per chunk to force splits across every varint type, varint size, and header/payload boundary.
    for (let i = 0; i < raw.length; i++) {
      const r = proc.processChunk(raw.subarray(i, i + 1));
      if (r) {
        result = r;
        break;
      }
    }
    expect(result?.done).toBe(true);
    expect(result?.data).toEqual(payload);
    expect(meta.streamInfo?.mediaHeader?.sequenceNumber).toBe(7);
    expect(meta.streamInfo?.nextRequestPolicy?.backoffTimeMs).toBe(250);
  });

  it('allows failureCallback retryStreaming during recovery load while still blocking dying-stream retries', async () => {
    const audio = new Audio();
    const engine = new YouTubeEngine(audio);
    let capturedFailureCallback: ((err: shaka.util.Error) => void) | undefined;
    const retryStreaming = vi.fn();

    vi.spyOn(shaka.Player, 'isBrowserSupported').mockReturnValue(true);
    vi.spyOn(shaka.Player.prototype, 'configure').mockImplementation((cfg: unknown) => {
      const streaming = (cfg as { streaming?: { failureCallback?: (err: shaka.util.Error) => void } })?.streaming;
      if (streaming?.failureCallback) capturedFailureCallback = streaming.failureCallback;
      return true;
    });
    vi.spyOn(shaka.Player.prototype, 'attach').mockResolvedValue(undefined);
    vi.spyOn(shaka.Player.prototype, 'retryStreaming').mockImplementation(retryStreaming);

    await (engine as unknown as { ensurePlayer: () => Promise<shaka.Player> }).ensurePlayer();
    expect(capturedFailureCallback).toBeDefined();

    const engineAny = engine as unknown as {
      recovering: boolean;
      loading: boolean;
      current: { videoId: string; client: string; signed: boolean; mode: 'direct' | 'SABR' } | null;
    };
    const emptyErr = new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'Empty response with no redirect information',
    );

    // Dying stream while recovering (loading=false) must NOT retry.
    engineAny.current = { videoId: 'vid-rec-cb', client: 'YTMUSIC', signed: false, mode: 'SABR' };
    engineAny.recovering = true;
    engineAny.loading = false;
    capturedFailureCallback!(emptyErr);
    expect(retryStreaming).not.toHaveBeenCalled();

    // New recovery load (recovering=true AND loading=true) MUST allow retryStreaming.
    engineAny.loading = true;
    capturedFailureCallback!(emptyErr);
    expect(retryStreaming).toHaveBeenCalledTimes(1);
  });

  it('does not reset exclusions or ping-pong back to failed clients during mid-stream recovery', async () => {
    localStorage.setItem(DEBUG_CLIENTS_KEY, 'VISIONOS,WEB');
    excludeClient('vid-no-pingpong', 'VISIONOS', 'sps2', false);
    excludeClient('vid-no-pingpong', 'WEB', 'sps2', false);

    const execute = vi.fn();
    const fakeYt = {
      actions: { execute },
      session: { context: { client: { visitorData: '' } }, player: { signature_timestamp: 1 } },
    } as unknown as Parameters<typeof resolvePlayer>[0];

    // Automatic recovery (allowResetExclusions=false) refuses to re-probe excluded clients.
    await expect(resolvePlayer(fakeYt, 'vid-no-pingpong', new Set(), false, false)).rejects.toThrow(
      'No YouTube client would play this track',
    );
    expect(execute).not.toHaveBeenCalled();

    // Manual retry (default allowResetExclusions=true) clears stale exclusions and probes again.
    execute.mockRejectedValue(new Error('network'));
    await expect(resolvePlayer(fakeYt, 'vid-no-pingpong')).rejects.toThrow('network');
    expect(execute).toHaveBeenCalled();
  });

  it('retries BotGuard mint cleanly when invalidate() supersedes an in-flight init()', async () => {
    botguard.invalidate();
    let initCalls = 0;
    const initSpy = vi.spyOn(botguard, 'init').mockImplementation(async () => {
      initCalls += 1;
      if (initCalls === 1) {
        // Simulate an in-flight setup that returned cleanly after a concurrent invalidate().
        return;
      }
      (botguard as unknown as { minter: { mintAsWebsafeString: (id: string) => Promise<string> }; expiresAt: number }).minter = {
        mintAsWebsafeString: async (id: string) => `pot-${id}`,
      };
      (botguard as unknown as { expiresAt: number }).expiresAt = Date.now() + 3_600_000;
    });

    const token = await botguard.mint('vid-race');
    expect(initSpy).toHaveBeenCalledTimes(2);
    expect(token).toBe('pot-vid-race');
    botguard.invalidate();
  });

  it('resolveDirectAudioStream walks past a SABR-only client to the next client with direct audio formats', async () => {
    localStorage.setItem(DEBUG_CLIENTS_KEY, 'YTMUSIC,VISIONOS');
    vi.spyOn(botguard, 'mint').mockResolvedValue('pot-direct-test');
    const execute = vi.fn(async (_path: string, args: { client: string }) => {
      if (args.client === 'YTMUSIC') {
        return {
          data: {
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'vid-sabr-skip', lengthSeconds: '180' },
            streamingData: {
              serverAbrStreamingUrl: 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1&c=WEB_REMIX',
              adaptiveFormats: [],
            },
          },
        };
      }
      return {
        data: {
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'vid-sabr-skip', lengthSeconds: '180' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140&c=VISIONOS',
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 129000,
                audioQuality: 'AUDIO_QUALITY_MEDIUM',
                audioChannels: 2,
                approxDurationMs: '180000',
                contentLength: '3000000',
              },
            ],
          },
        },
      };
    });
    vi.spyOn(innertubeModule, 'getInnertube').mockResolvedValue({
      actions: { execute },
      session: {
        context: { client: { visitorData: '' } },
        player: { signature_timestamp: 1, decipher: async (u: string) => u },
      },
    } as unknown as Awaited<ReturnType<typeof innertubeModule.getInnertube>>);

    const stream = await resolveDirectAudioStream('vid-sabr-skip');
    expect(stream.url).toContain('c=VISIONOS');
    expect(stream.mimeType).toContain('audio/mp4');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('routes BotGuard Create through the Tauri bridge first so WebView2 origin never degrades tokens', async () => {
    botguard.invalidate();
    const bridgeCalls: Array<{ method: string; url: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not call direct fetch on tauri'));
    vi.spyOn(bridgeModule, 'getBridge').mockReturnValue({
      transport: 'tauri',
      call: vi.fn(async (method: string, params: { url: string }) => {
        bridgeCalls.push({ method, url: params.url });
        // Return a non-200 status after verifying Create went through the bridge first; fallback direct fetch also fails.
        return { status: 500, headers: {}, body: '{}', bodyEncoding: 'text', url: params.url };
      }),
      subscribe: () => () => {},
    } as unknown as ReturnType<typeof bridgeModule.getBridge>);

    await expect(botguard.init()).rejects.toThrow();
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0]!.method).toBe('yt.fetch');
    expect(bridgeCalls[0]!.url).toContain('/api/jnn/v1/Create');
    // Direct fetch was only touched as fallback after bridge returned 500.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    botguard.invalidate();
  });

  it('uses native desktop PoToken worker on Tauri and falls back to in-page BotGuard on error', async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    try {
      const invalidateSpy = vi.spyOn(desktopApi, 'ytPoTokenInvalidate').mockResolvedValue();
      const mintSpy = vi.spyOn(desktopApi, 'ytPoTokenMint').mockResolvedValue('native-pot-token==');
      botguard.invalidate();
      expect(invalidateSpy).toHaveBeenCalled();

      const token = await botguard.mint('dQw4w9WgXcQ');
      expect(token).toBe('native-pot-token==');
      expect(mintSpy).toHaveBeenCalledWith('dQw4w9WgXcQ');

      botguard.invalidate();
      mintSpy.mockRejectedValueOnce(new Error('worker crashed'));
      const bridgeCalls: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('direct fetch blocked'));
      vi.spyOn(bridgeModule, 'getBridge').mockReturnValue({
        transport: 'tauri',
        call: vi.fn(async (method: string, params: { url: string }) => {
          bridgeCalls.push(`${method}:${params.url}`);
          return { status: 500, headers: {}, body: '{}', bodyEncoding: 'text', url: params.url };
        }),
        subscribe: () => () => {},
      } as unknown as ReturnType<typeof bridgeModule.getBridge>);

      const fallbackToken = await botguard.mint('vid-native-fail');
      expect(fallbackToken).toBeUndefined();
      expect(bridgeCalls.some((c) => c.includes('/api/jnn/v1/Create'))).toBe(true);
    } finally {
      delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      botguard.invalidate();
    }
  });

  it('resolvePlayer requires live manifest URLs for live broadcasts', async () => {
    const mockYt = {
      actions: {
        execute: vi.fn(async (_path: string, params: { client: string }) => {
          if (params.client === 'YTMUSIC' || params.client === 'IOS') {
            return {
              data: {
                playabilityStatus: { status: 'OK' },
                videoDetails: { videoId: 'live-no-man', isLive: true, lengthSeconds: '0' },
                streamingData: {
                  serverAbrStreamingUrl: 'https://rr1---sn.googlevideo.com/videoplayback?sabr=1',
                  adaptiveFormats: [],
                },
              },
            };
          }
          return {
            data: {
              playabilityStatus: { status: 'OK' },
              videoDetails: { videoId: 'live-no-man', isLive: true, lengthSeconds: '0' },
              streamingData: {
                hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls_variant/live.m3u8',
                adaptiveFormats: [],
              },
            },
          };
        }),
      },
      session: {
        context: { client: { visitorData: '' } },
        player: { signature_timestamp: 1 },
      },
    } as unknown as Parameters<typeof resolvePlayer>[0];

    const resolved = await resolvePlayer(mockYt, 'live-no-man');
    expect(resolved.client).toBe('VISIONOS');
    expect(resolved.info.basic_info.is_live).toBe(true);
    expect(resolved.info.streaming_data?.hls_manifest_url).toContain('hls_variant');
  });

  it('pickLiveHlsAudioPlaylist prefers itag 234 over 233 and resolves relative URIs', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:URI="https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/233/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="234",NAME="Default",URI="/api/manifest/hls_playlist/itag/234/playlist/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080',
      'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/270/playlist/index.m3u8',
    ].join('\n');
    const picked = pickLiveHlsAudioPlaylist(master, 'https://manifest.googlevideo.com/api/manifest/hls_variant/master.m3u8');
    expect(picked.url).toBe('https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/playlist/index.m3u8');
    expect(picked.itag).toBe('234');
    expect(picked.bitrateKbps).toBe(128);
    expect(picked.codec).toBe('AAC');
  });

  it('YouTubeEngine plays live DASH via Shaka without calling toDash()', async () => {
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'play').mockResolvedValue();

    const engine = new YouTubeEngine(audio);
    vi.spyOn(engine as unknown as { firstAudio: () => Promise<void> }, 'firstAudio').mockResolvedValue();
    const fakeNetworking = {
      registerRequestFilter: vi.fn(),
      unregisterRequestFilter: vi.fn(),
    };
    const fakePlayer = {
      getMediaElement: vi.fn(() => audio),
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      unload: vi.fn(async () => {}),
      load: vi.fn(async () => {}),
      getNetworkingEngine: vi.fn(() => fakeNetworking),
      getVariantTracks: vi.fn(() => [
        {
          active: true,
          originalAudioId: '140',
          audioCodec: 'mp4a.40.2',
          audioBandwidth: 144000,
          bandwidth: 144000,
          audioSamplingRate: 44100,
          channelsCount: 2,
        },
      ]),
      selectVariantTrack: vi.fn(),
    };
    (engine as unknown as { player: shaka.Player }).player = fakePlayer as unknown as shaka.Player;
    vi.spyOn(engine as unknown as { ensurePlayer: () => Promise<shaka.Player> }, 'ensurePlayer').mockResolvedValue(
      fakePlayer as unknown as shaka.Player,
    );
    vi.spyOn(innertube, 'getInnertube').mockResolvedValue({} as never);
    const toDashSpy = vi.fn(async () => '<MPD />');
    vi.spyOn(resolver, 'resolvePlayer').mockResolvedValue({
      videoId: 'live-dash-1',
      client: 'ANDROID_VR',
      signed: false,
      yt: {} as never,
      info: {
        basic_info: { is_live: true, title: 'Live Station', author: 'Band', duration: 0, thumbnail: [] },
        streaming_data: {
          dash_manifest_url: 'https://manifest.googlevideo.com/api/manifest/dash/live.mpd',
          adaptive_formats: [],
        },
        player_config: {},
        toDash: toDashSpy,
      } as never,
    });

    const loaded = await engine.load('live-dash-1', { autoplay: true });
    expect(toDashSpy).not.toHaveBeenCalled();
    expect(fakePlayer.load).toHaveBeenCalledWith(
      'https://manifest.googlevideo.com/api/manifest/dash/live.mpd',
      undefined,
      'application/dash+xml',
    );
    expect(fakeNetworking.registerRequestFilter).toHaveBeenCalled();
    expect(loaded.isLive).toBe(true);
    expect(loaded.durationSec).toBe(0);
    expect(loaded.stream.mode).toBe('live-dash');
    await engine.stop();
    expect(fakeNetworking.unregisterRequestFilter).toHaveBeenCalled();
  });

  it('YouTubeEngine plays live HLS via hls.js, detaches Shaka, and re-attaches Shaka for subsequent VOD', async () => {
    const hlsInstances: Array<{ attachMedia: ReturnType<typeof vi.fn>; loadSource: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }> = [];
    vi.doMock('hls.js', () => {
      class MockHls {
        static isSupported = () => true;
        static Events = { MANIFEST_PARSED: 'manifestParsed', ERROR: 'error' };
        static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
        static DefaultConfig = { loader: class {} };
        attachMedia = vi.fn();
        destroy = vi.fn();
        loadSource = vi.fn(() => {
          this.listeners.get('manifestParsed')?.();
        });
        private listeners = new Map<string, (...args: unknown[]) => void>();
        once(ev: string, cb: (...args: unknown[]) => void) {
          this.listeners.set(ev, cb);
        }
        on(ev: string, cb: (...args: unknown[]) => void) {
          this.listeners.set(ev, cb);
        }
        startLoad = vi.fn();
        recoverMediaError = vi.fn();
        constructor() {
          hlsInstances.push(this);
        }
      }
      return { default: MockHls };
    });

    try {
      const audio = document.createElement('audio');
      vi.spyOn(audio, 'play').mockResolvedValue();
      const masterPlaylist = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="234",URI="https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/playlist/index.m3u8"',
      ].join('\n');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(masterPlaylist, { status: 200 }));

      const engine = new YouTubeEngine(audio);
      vi.spyOn(engine as unknown as { firstAudio: () => Promise<void> }, 'firstAudio').mockResolvedValue();
      let attachedEl: HTMLMediaElement | null = audio;
      const fakePlayer = {
        getMediaElement: vi.fn(() => attachedEl),
        attach: vi.fn(async (el: HTMLMediaElement) => {
          attachedEl = el;
        }),
        detach: vi.fn(async () => {
          attachedEl = null;
        }),
        unload: vi.fn(async () => {}),
        load: vi.fn(async () => {}),
        getNetworkingEngine: vi.fn(() => ({
          registerRequestFilter: vi.fn(),
          unregisterRequestFilter: vi.fn(),
        })),
        getVariantTracks: vi.fn(() => [
          {
            active: true,
            originalAudioId: '251',
            audioCodec: 'opus',
            audioBandwidth: 140000,
            bandwidth: 140000,
            audioSamplingRate: 48000,
            channelsCount: 2,
          },
        ]),
        selectVariantTrack: vi.fn(),
      };
      vi.spyOn(engine as unknown as { ensurePlayer: () => Promise<shaka.Player> }, 'ensurePlayer').mockResolvedValue(
        fakePlayer as unknown as shaka.Player,
      );
      vi.spyOn(innertube, 'getInnertube').mockResolvedValue({} as never);
      const resolveSpy = vi.spyOn(resolver, 'resolvePlayer').mockResolvedValueOnce({
        videoId: 'live-hls-1',
        client: 'VISIONOS',
        signed: false,
        yt: {} as never,
        info: {
          basic_info: { is_live: true, title: 'Live HLS', author: 'Station', duration: 0, thumbnail: [] },
          streaming_data: {
            hls_manifest_url: 'https://manifest.googlevideo.com/api/manifest/hls_variant/live.m3u8',
            adaptive_formats: [],
          },
          player_config: {},
          toDash: vi.fn(() => {
            throw new Error('toDash must not be called for live streams');
          }),
        } as never,
      });

      const liveTrack = await engine.load('live-hls-1', { autoplay: true });
      expect(fakePlayer.detach).toHaveBeenCalledTimes(1);
      expect(hlsInstances).toHaveLength(1);
      expect(hlsInstances[0]!.loadSource).toHaveBeenCalledWith(
        'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/playlist/index.m3u8',
      );
      expect(liveTrack.isLive).toBe(true);
      expect(liveTrack.stream.mode).toBe('live-hls');

      resolveSpy.mockResolvedValueOnce({
        videoId: 'vod-after-live',
        client: 'VISIONOS',
        signed: false,
        yt: {} as never,
        info: {
          basic_info: { is_live: false, title: 'Normal Song', author: 'Artist', duration: 200, thumbnail: [] },
          streaming_data: {
            adaptive_formats: [{ has_audio: true, has_video: false, url: 'https://rr1---sn.googlevideo.com/videoplayback' }],
          },
          player_config: {},
          toDash: vi.fn(async () => '<MPD />'),
        } as never,
      });
      const vodTrack = await engine.load('vod-after-live', { autoplay: true, preferSabr: false });
      expect(hlsInstances[0]!.destroy).toHaveBeenCalledTimes(1);
      expect(fakePlayer.attach).toHaveBeenCalledWith(audio);
      expect(vodTrack.isLive).toBeUndefined();
      expect(vodTrack.stream.mode).toBe('direct');
    } finally {
      vi.doUnmock('hls.js');
    }
  });
});
