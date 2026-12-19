import type { GuitarVoicing } from './guitarVoicings';

export interface ChordSegment {
  startSec: number;
  endSec: number;
  chord: string;
  confidence: number;
}

export interface TrackChords {
  videoId: string;
  version: number;
  key: string;
  scale: 'major' | 'minor';
  durationSec: number;
  segments: ChordSegment[];
  analyzedAt: number;
}

export type ChordAnalysisStatus = 'idle' | 'analyzing' | 'ready' | 'live' | 'error';

export interface ChordAnalysisState {
  status: ChordAnalysisStatus;
  data: TrackChords | null;
  liveChord: string | null;
  error: string | null;
}

export type ChordSourcePreference = 'auto' | 'ultimate-guitar' | 'audio';

export interface UgTabCandidate {
  id: number;
  title: string;
  artist: string;
  url: string;
  version: number;
  rating: number;
  votes: number;
}

export interface ParsedChordWord {
  text: string;
  chords: string[];
}

export type ParsedSheetLine =
  | { kind: 'section'; label: string }
  | { kind: 'chords'; chords: string[] }
  | { kind: 'lyric'; words: ParsedChordWord[]; text: string };

export interface WebChordSheet {
  videoId: string;
  source: 'ultimate-guitar';
  title: string;
  artist: string;
  url: string;
  version: number;
  rating: number;
  votes: number;
  key: string | null;
  scale: 'major' | 'minor';
  originalCapo: number;
  tuning: string | null;
  lines: ParsedSheetLine[];
  applicature: Record<string, GuitarVoicing[]>;
  alternatives: UgTabCandidate[];
  fetchedAt: number;
}

export const CHORDS_VERSION = 1;
