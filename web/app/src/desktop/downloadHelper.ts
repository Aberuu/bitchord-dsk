import type { Track } from '@/data/music/types';
import { resolveBackupPlaybackSource, resolveDownloadSource } from '@/playback/sourceResolver';
import { resolveDirectAudioStream } from '@/playback/youtube/directStream';
import { desktopApi, type DownloadedTrack } from './tauriBridge';

function resolveMimeForBackup(stream: { mimeType: string | null; transport?: string | null; codec: string | null; lossless: boolean }): string {
  return (
    stream.mimeType ||
    (stream.transport === 'dash'
      ? 'application/dash+xml'
      : stream.transport === 'hls'
        ? 'application/vnd.apple.mpegurl'
        : stream.codec?.toLowerCase() === 'flac' || stream.lossless
          ? 'audio/flac'
          : 'audio/mp4')
  );
}

export async function downloadTrackOffline(track: Track): Promise<DownloadedTrack> {
  if (track.videoId.startsWith('local:') || track.videoId.startsWith('spotify:')) {
    throw new Error('Only YouTube Music tracks can be downloaded for offline listening.');
  }

  const artistName = track.artists.map((a) => a.name).join(', ') || 'Unknown Artist';
  const losslessAddon = await resolveDownloadSource(track).catch(() => null);
  if (losslessAddon) {
    const s = losslessAddon.payload.stream;
    return desktopApi.downloadsStart({
      videoId: track.videoId,
      title: track.title,
      artist: artistName,
      album: track.album?.name ?? null,
      durationSec: track.durationSec ?? losslessAddon.candidate.durationSec ?? 0,
      artworkUrl: track.thumbnail ?? losslessAddon.candidate.artworkUrl ?? null,
      streamUrl: s.url,
      mimeType: resolveMimeForBackup(s),
      contentLength: null,
      bitrateKbps: s.bitrateKbps,
      headers: s.headers,
      transport: s.transport ?? null,
    });
  }

  try {
    const stream = await resolveDirectAudioStream(track.videoId);
    return await desktopApi.downloadsStart({
      videoId: track.videoId,
      title: track.title,
      artist: artistName,
      album: track.album?.name ?? null,
      durationSec: track.durationSec ?? stream.durationSec ?? 0,
      artworkUrl: track.thumbnail,
      streamUrl: stream.url,
      mimeType: stream.mimeType,
      contentLength: stream.contentLength,
      bitrateKbps: stream.bitrateKbps,
    });
  } catch (ytErr) {
    const backup = await resolveBackupPlaybackSource(track, {
      streamingQuality: 'normal',
      outputMode: 'shared',
      activeDevice: null,
      maxQueriesPerSource: 2,
      timeoutMs: 12_000,
    }).catch(() => null);
    if (!backup) throw ytErr;
    const s = backup.payload.stream;
    return desktopApi.downloadsStart({
      videoId: track.videoId,
      title: track.title,
      artist: artistName,
      album: track.album?.name ?? null,
      durationSec: track.durationSec ?? backup.candidate.durationSec ?? 0,
      artworkUrl: track.thumbnail ?? backup.candidate.artworkUrl ?? null,
      streamUrl: s.url,
      mimeType: resolveMimeForBackup(s),
      contentLength: null,
      bitrateKbps: s.bitrateKbps,
      headers: s.headers,
      transport: s.transport ?? null,
    });
  }
}
