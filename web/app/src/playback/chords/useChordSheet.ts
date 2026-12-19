import { useEffect, useSyncExternalStore } from 'react';
import { getWebChordSheet, putWebChordSheet } from './chordsDb';
import type { WebChordSheet } from './types';
import { fetchUltimateGuitarSheet, isIncompatibleVersionTitle } from './ultimateGuitar';

export type ChordSheetStatus = 'idle' | 'loading' | 'ready' | 'missing' | 'error';

export interface ChordSheetState {
  status: ChordSheetStatus;
  sheet: WebChordSheet | null;
  error: string | null;
  missingReason?: 'not-found' | 'version' | null;
}

export interface ChordSheetTrack {
  videoId: string;
  title: string;
  artist: string;
}

const MAX_MEMORY_SHEETS = 24;
const IDLE_STATE: ChordSheetState = { status: 'idle', sheet: null, error: null, missingReason: null };

class ChordSheetStore {
  private readonly cache = new Map<string, WebChordSheet>();
  private readonly states = new Map<string, ChordSheetState>();
  private readonly inFlight = new Set<string>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(videoId: string | null | undefined): ChordSheetState {
    if (!videoId) return IDLE_STATE;
    return this.states.get(videoId) ?? IDLE_STATE;
  }

  private setState(videoId: string, state: ChordSheetState) {
    this.states.set(videoId, state);
    for (const listener of this.listeners) listener();
  }

  private remember(sheet: WebChordSheet) {
    this.cache.delete(sheet.videoId);
    this.cache.set(sheet.videoId, sheet);
    while (this.cache.size > MAX_MEMORY_SHEETS) {
      const oldest = this.cache.keys().next().value;
      if (!oldest) break;
      this.cache.delete(oldest);
    }
  }

  request(track: ChordSheetTrack, force = false): void {
    const { videoId } = track;
    if (!videoId || !track.title.trim()) return;

    if (!force) {
      const cached = this.cache.get(videoId);
      if (cached) {
        this.remember(cached);
        if (this.states.get(videoId)?.status !== 'ready') {
          this.setState(videoId, { status: 'ready', sheet: cached, error: null });
        }
        return;
      }
      const existing = this.states.get(videoId);
      if (existing?.status === 'missing') return;
    }

    if (this.inFlight.has(videoId)) return;
    this.inFlight.add(videoId);
    this.setState(videoId, { status: 'loading', sheet: null, error: null });
    void this.load(track, force);
  }

  async selectVersion(track: ChordSheetTrack, url: string): Promise<void> {
    const { videoId } = track;
    if (!videoId || !url) return;
    const prevSheet = this.states.get(videoId)?.sheet ?? this.cache.get(videoId) ?? null;
    if (prevSheet && prevSheet.url === url) return;
    this.inFlight.add(videoId);
    this.setState(videoId, { status: 'loading', sheet: prevSheet, error: null });
    try {
      const sheet = await fetchUltimateGuitarSheet(track, {
        versionUrl: url,
        knownAlternatives: prevSheet?.alternatives,
      });
      if (!sheet) {
        this.setState(videoId, {
          status: prevSheet ? 'ready' : 'error',
          sheet: prevSheet,
          error: 'Could not load that tab version.',
        });
        return;
      }
      this.remember(sheet);
      void putWebChordSheet(sheet);
      this.setState(videoId, { status: 'ready', sheet, error: null });
    } catch (err) {
      this.setState(videoId, {
        status: prevSheet ? 'ready' : 'error',
        sheet: prevSheet,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.inFlight.delete(videoId);
    }
  }

  private async load(track: ChordSheetTrack, force: boolean): Promise<void> {
    const { videoId } = track;
    try {
      if (isIncompatibleVersionTitle(track.title)) {
        this.setState(videoId, { status: 'missing', sheet: null, error: null, missingReason: 'version' });
        return;
      }
      if (!force) {
        const stored = await getWebChordSheet(videoId);
        if (stored && stored.lines.length > 0) {
          this.remember(stored);
          this.setState(videoId, { status: 'ready', sheet: stored, error: null, missingReason: null });
          return;
        }
      }
      const sheet = await fetchUltimateGuitarSheet(track);
      if (!sheet) {
        this.setState(videoId, { status: 'missing', sheet: null, error: null, missingReason: 'not-found' });
        return;
      }
      this.remember(sheet);
      void putWebChordSheet(sheet);
      this.setState(videoId, { status: 'ready', sheet, error: null, missingReason: null });
    } catch (err) {
      this.setState(videoId, {
        status: 'error',
        sheet: null,
        error: err instanceof Error ? err.message : String(err),
        missingReason: null,
      });
    } finally {
      this.inFlight.delete(videoId);
    }
  }
}

export const chordSheetStore = new ChordSheetStore();

export function useChordSheet(track: ChordSheetTrack | null): ChordSheetState {
  const videoId = track?.videoId ?? null;
  const title = track?.title ?? '';
  const artist = track?.artist ?? '';

  const state = useSyncExternalStore(
    (onChange) => chordSheetStore.subscribe(onChange),
    () => chordSheetStore.getState(videoId),
  );

  useEffect(() => {
    if (!videoId || !title) return;
    chordSheetStore.request({ videoId, title, artist });
  }, [videoId, title, artist]);

  return state;
}
