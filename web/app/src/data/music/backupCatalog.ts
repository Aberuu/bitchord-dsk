import { desktopApi, isTauriDesktop, type SourceCandidateTrack } from '@/desktop/tauriBridge';
import type { MusicItem, SearchResults, Suggestions, Track } from './types';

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

export function candidateToMusicItem(candidate: SourceCandidateTrack): MusicItem {
  const track = candidateToTrack(candidate);
  const subtitleParts = [candidate.artist, candidate.album, candidate.sourceName].filter(Boolean);
  return {
    kind: 'song',
    id: track.videoId,
    title: candidate.title,
    subtitle: subtitleParts.join(' · ') || candidate.sourceName,
    artists: track.artists,
    album: track.album,
    thumbnail: candidate.artworkUrl,
    wide: false,
    durationSec: candidate.durationSec,
    explicit: candidate.explicit,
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

export async function fetchGoogleYtSuggestFallback(input: string): Promise<string[]> {
  const q = input.trim();
  if (!q) return [];
  try {
    const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return [];
    const data = (await res.json()) as [string, unknown[]];
    if (!Array.isArray(data?.[1])) return [];
    return data[1].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8);
  } catch {
    return [];
  }
}

export async function fetchBackupSuggestions(input: string): Promise<Suggestions> {
  const q = input.trim();
  if (!q) return { queries: [], items: [] };

  if (isTauriDesktop()) {
    try {
      const res = await desktopApi.sourcesSuggestBackup(q);
      const items = res.items.slice(0, 6).map(candidateToMusicItem);
      const queries = res.queries.slice(0, 6).map((text) => formatQueryCompletion(text, q));
      if (items.length > 0 || queries.length > 0) {
        return { queries, items };
      }
    } catch {
      // Fall through to HTTP suggest fallback when native sources command is unavailable.
    }
  }

  const queries = (await fetchGoogleYtSuggestFallback(q)).map((text) => formatQueryCompletion(text, q));
  return { queries, items: [] };
}

export async function searchBackupCatalogItems(query: string): Promise<{ items: MusicItem[]; sources: string[] }> {
  const q = query.trim();
  if (!q || !isTauriDesktop()) return { items: [], sources: [] };
  const candidates = await desktopApi.sourcesSearchBackupCatalog(q).catch(() => []);
  const sources = [...new Set(candidates.map((c) => c.sourceName).filter(Boolean))];
  return {
    items: candidates.map(candidateToMusicItem),
    sources,
  };
}

export function buildFallbackSearchResults(
  songs: MusicItem[],
  videos: MusicItem[],
  fallbackSources: string[],
): SearchResults {
  const combinedTop = [...songs, ...videos].slice(0, 3);
  return {
    top: combinedTop,
    songs,
    artists: [],
    albums: [],
    playlists: [],
    videos,
    fallbackSources,
  };
}
