import { EssentiaWASM } from 'essentia.js/dist/essentia-wasm.es.js';
import Essentia from 'essentia.js/dist/essentia.js-core.es.js';
import { buildChordTimeline } from './chordTimeline';
import { CHORDS_VERSION, type TrackChords } from './types';

export interface ChordsAnalyzeRequest {
  type: 'analyze';
  videoId: string;
  samples: Float32Array;
  sampleRate: number;
}

export interface ChordsAnalyzeResponse {
  type: 'result' | 'error';
  videoId: string;
  chords?: TrackChords;
  message?: string;
}

const FRAME_SIZE = 4096;
const HOP_SIZE = 4096;

const ready = new Promise<void>((resolve) => {
  if (EssentiaWASM.calledRun) resolve();
  else EssentiaWASM.onRuntimeInitialized = () => resolve();
});

let essentia: Essentia | null = null;

function computeRmsFrames(samples: Float32Array, frameSize: number, hopSize: number): number[] {
  const rms: number[] = [];
  const len = samples.length;
  for (let start = 0; start < len; start += hopSize) {
    const end = Math.min(len, start + frameSize);
    const n = end - start;
    if (n <= 0) break;
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = samples[i]!;
      sumSq += s * s;
    }
    rms.push(Math.sqrt(sumSq / n));
  }
  return rms;
}

self.onmessage = async (ev: MessageEvent<ChordsAnalyzeRequest>) => {
  const { videoId, samples, sampleRate } = ev.data;
  try {
    await ready;
    essentia ??= new Essentia(EssentiaWASM);
    const vec = essentia.arrayToVector(samples);
    let extracted: ReturnType<Essentia['TonalExtractor']> | null = null;
    try {
      extracted = essentia.TonalExtractor(vec, FRAME_SIZE, HOP_SIZE);
      const rawChords: string[] = [];
      const strengths: number[] = [];
      const progCount = extracted.chords_progression.size();
      const strCount = extracted.chords_strength.size();
      for (let i = 0; i < progCount; i++) {
        rawChords.push(extracted.chords_progression.get(i));
        strengths.push(i < strCount ? extracted.chords_strength.get(i) : 0.5);
      }

      const key = extracted.chords_key || extracted.key_key || 'C';
      const scale: 'major' | 'minor' = extracted.chords_scale === 'minor' ? 'minor' : 'major';
      const durationSec = samples.length / sampleRate;
      const hopSec = HOP_SIZE / sampleRate;
      const rmsFrames = computeRmsFrames(samples, FRAME_SIZE, HOP_SIZE);

      const segments = buildChordTimeline({
        rawChords,
        strengths,
        rmsFrames,
        hopSec,
        durationSec,
        key,
        scale,
      });

      const chords: TrackChords = {
        videoId,
        version: CHORDS_VERSION,
        key,
        scale,
        durationSec,
        segments,
        analyzedAt: Date.now(),
      };
      postMessage({ type: 'result', videoId, chords } satisfies ChordsAnalyzeResponse);
    } finally {
      extracted?.chords_progression?.delete();
      extracted?.chords_strength?.delete();
      extracted?.chords_histogram?.delete();
      extracted?.hpcp?.delete();
      extracted?.hpcp_highres?.delete();
      vec.delete();
    }
  } catch (err) {
    postMessage({ type: 'error', videoId, message: String(err) } satisfies ChordsAnalyzeResponse);
  }
};
