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

export const CHORDS_VERSION = 1;
