import { isTauriDesktop, proxyUrlAsync, type SourceCandidateTrack } from '@/desktop/tauriBridge';
import type { Suggestions, Track } from './types';

const BACKUP_VIDEO_PREFIX = 'backup:';
const candidateRegistry = new Map<string, SourceCandidateTrack>();
const MAX_REGISTRY_SIZE = 500;

export function backupTrackVideoId(candidate: Pick<SourceCandidateTrack, 'sourceId' | 'id'>): string {
  return `${BACKUP_VIDEO_PREFIX}${encodeURIComponent(candidate.sourceId)}:${encodeURIComponent(candidate.id)}`;
}

export function parseBackupTrackVideoId(videoId: string): { sourceId: string; trackId: string } | null {
  if (!videoId.startsWith(BACKUP_VIDEO_PREFIX)) return null;
  const rest = videoId.slice(BACKUP_VIDEO_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  return {
    sourceId: decodeURIComponent(rest.slice(0, sep)),
    trackId: decodeURIComponent(rest.slice(sep + 1)),
  };
}

export function registerBackupCandidates(candidates: readonly SourceCandidateTrack[]): void {
  if (candidateRegistry.size > MAX_REGISTRY_SIZE) {
    candidateRegistry.clear();
  }
  for (const candidate of candidates) {
    candidateRegistry.set(backupTrackVideoId(candidate), candidate);
  }
}

export function getBackupCandidateByVideoId(videoId: string): SourceCandidateTrack | null {
  return candidateRegistry.get(videoId) ?? null;
}

export function candidateToTrack(candidate: SourceCandidateTrack): Track {
  registerBackupCandidates([candidate]);
  return {
    videoId: backupTrackVideoId(candidate),
    title: candidate.title,
    artists: candidate.artist ? [{ name: candidate.artist, id: null }] : [],
    album: candidate.album ? { name: candidate.album, id: null } : null,
    durationSec: candidate.durationSec,
    explicit: candidate.explicit,
    thumbnail: candidate.artworkUrl,
    index: null,
    plays: null,
  };
}

export function formatQueryCompletion(queryText: string, rawInput: string): { text: string; typed: string; rest: string } {
  const clean = queryText.trim();
  const qLower = rawInput.trim().toLowerCase();
  if (qLower && clean.toLowerCase().startsWith(qLower)) {
    const typed = clean.slice(0, rawInput.trim().length);
    return { text: clean, typed, rest: clean.slice(typed.length) };
  }
  return { text: clean, typed: '', rest: clean };
}

/** Plain YouTube query-only fallback when InnerTube's suggest endpoint is unreachable. */
export async function fetchGoogleYtSuggestFallback(input: string): Promise<Suggestions> {
  const q = input.trim();
  if (!q) return { queries: [], items: [] };
  try {
    const rawUrl = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(q)}`;
    const url = isTauriDesktop() ? await proxyUrlAsync(rawUrl) : rawUrl;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return { queries: [], items: [] };
    const data = (await res.json()) as [string, unknown[]];
    if (!Array.isArray(data?.[1])) return { queries: [], items: [] };
    const queries = data[1]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, 8)
      .map((text) => formatQueryCompletion(text, q));
    return { queries, items: [] };
  } catch {
    return { queries: [], items: [] };
  }
}
