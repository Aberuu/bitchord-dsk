import type { Track } from '@/data/music/types';
import { resolveDownloadSource } from '@/playback/sourceResolver';
import { resolveDirectAudioStream } from '@/playback/youtube/directStream';
import { desktopApi, type DownloadedTrack } from './tauriBridge';

export async function downloadTrackOffline(track: Track): Promise<DownloadedTrack> {
  if (track.videoId.startsWith('local:') || track.videoId.startsWith('spotify:')) {
    throw new Error('Only YouTube Music tracks can be downloaded for offline listening.');
  }

  const losslessAddon = await resolveDownloadSource(track).catch(() => null);
  if (losslessAddon) {
    const s = losslessAddon.payload.stream;
    const mimeType =
      s.mimeType ||
      (s.transport === 'dash'
        ? 'application/dash+xml'
        : s.transport === 'hls'
          ? 'application/vnd.apple.mpegurl'
          : s.codec?.toLowerCase() === 'flac' || s.lossless
            ? 'audio/flac'
            : 'audio/mp4');
    return desktopApi.downloadsStart({
      videoId: track.videoId,
      title: track.title,
      artist: track.artists.map((a) => a.name).join(', ') || 'Unknown Artist',
      album: track.album?.name ?? null,
      durationSec: track.durationSec ?? losslessAddon.candidate.durationSec ?? 0,
      artworkUrl: track.thumbnail ?? losslessAddon.candidate.artworkUrl ?? null,
      streamUrl: s.url,
      mimeType,
      contentLength: null,
      bitrateKbps: s.bitrateKbps,
      headers: s.headers,
      transport: s.transport ?? null,
    });
  }

  const stream = await resolveDirectAudioStream(track.videoId);

  return desktopApi.downloadsStart({
    videoId: track.videoId,
    title: track.title,
    artist: track.artists.map((a) => a.name).join(', ') || 'Unknown Artist',
    album: track.album?.name ?? null,
    durationSec: track.durationSec ?? stream.durationSec ?? 0,
    artworkUrl: track.thumbnail,
    streamUrl: stream.url,
    mimeType: stream.mimeType,
    contentLength: stream.contentLength,
    bitrateKbps: stream.bitrateKbps,
  });
}
