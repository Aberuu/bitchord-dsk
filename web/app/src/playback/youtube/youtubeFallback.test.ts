// @vitest-environment happy-dom
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_ATTEMPTS,
  CLIENT_ORDER,
  clientsFor,
  excludeClient,
  onSessionChanged,
  resolvePlayer,
} from './resolver';
import { YouTubeEngine } from './engine';

describe('YouTube playback fallback and Shaka critical error recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    onSessionChanged();
  });

  it('includes mobile and VR fallback clients in the player pool', () => {
    expect(CLIENT_ORDER).toEqual([
      'VISIONOS',
      'ANDROID_VR',
      'IOS',
      'YTMUSIC',
      'WEB',
      'MWEB',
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

    (engine as unknown as { current: { videoId: string; client: string; signed: boolean } }).current = {
      videoId: 'vid-recover',
      client: 'VISIONOS',
      signed: false,
    };

    const criticalTimeout = {
      severity: shaka.util.Error.Severity.CRITICAL,
      code: shaka.util.Error.Code.TIMEOUT,
      data: ['https://rr1---sn.googlevideo.com/videoplayback'],
    } as unknown as shaka.util.Error;

    (engine as unknown as { onShakaError: (e: shaka.util.Error) => void }).onShakaError(criticalTimeout);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadSpy).toHaveBeenCalledWith('vid-recover', { startSec: 0, autoplay: true });
    expect(recoveredSpy).toHaveBeenCalledTimes(1);
    expect(recoveredSpy.mock.calls[0]![0].client).toBe('ANDROID_VR');
  });
});
