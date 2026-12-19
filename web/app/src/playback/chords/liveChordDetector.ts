import { tapMasterAnalyser } from '@/state/player';
import { formatChord } from './guitarVoicings';

const MIN_FREQ_HZ = 65;
const MAX_FREQ_HZ = 2100;
const SMOOTHING_ALPHA = 0.25;
const POLL_INTERVAL_MS = 100;
const MIN_ENERGY = 0.015;
const MIN_SCORE = 0.62;
const HYSTERESIS_FRAMES = 3;

interface ChordTemplate {
  name: string;
  vec: Float32Array;
  norm: number;
}

const TEMPLATES: ChordTemplate[] = (() => {
  const list: ChordTemplate[] = [];
  for (let root = 0; root < 12; root++) {
    for (const minor of [false, true]) {
      const vec = new Float32Array(12);
      const third = minor ? 3 : 4;
      vec[root] = 1.0;
      vec[(root + third) % 12] = 0.82;
      vec[(root + 7) % 12] = 0.86;
      const norm = Math.hypot(...vec);
      list.push({ name: formatChord(root, minor, false), vec, norm });
    }
  }
  return list;
})();

/**
 * Lightweight real-time chord estimator using a temporary AnalyserNode on the
 * master bus. Used while full analysis runs or for SABR-only streams.
 */
export function startLiveChordDetection(onChord: (chord: string | null) => void): () => void {
  const tapped = tapMasterAnalyser();
  if (!tapped) return () => {};

  const { ctx, node, release } = tapped;
  const freqData = new Float32Array(node.frequencyBinCount);
  const smoothedChroma = new Float32Array(12);
  const binHz = ctx.sampleRate / node.fftSize;
  const minBin = Math.max(1, Math.floor(MIN_FREQ_HZ / binHz));
  const maxBin = Math.min(freqData.length - 1, Math.ceil(MAX_FREQ_HZ / binHz));

  let candidate: string | null = null;
  let candidateHits = 0;
  let published: string | null = null;

  const timer = window.setInterval(() => {
    node.getFloatFrequencyData(freqData);
    const frameChroma = new Float32Array(12);
    let energy = 0;

    for (let bin = minBin; bin <= maxBin; bin++) {
      const db = freqData[bin]!;
      if (db <= -80 || !Number.isFinite(db)) continue;
      const mag = Math.pow(10, db / 20);
      const freq = bin * binHz;
      const midi = 69 + 12 * Math.log2(freq / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      const weight = freq < 550 ? 1.15 : 0.85;
      frameChroma[pc]! += mag * weight;
      energy += mag;
    }

    for (let pc = 0; pc < 12; pc++) {
      smoothedChroma[pc] = smoothedChroma[pc]! * (1 - SMOOTHING_ALPHA) + frameChroma[pc]! * SMOOTHING_ALPHA;
    }

    let nextChord: string | null = null;
    if (energy >= MIN_ENERGY) {
      let norm = 0;
      for (let pc = 0; pc < 12; pc++) norm += smoothedChroma[pc]! * smoothedChroma[pc]!;
      norm = Math.sqrt(norm);
      if (norm > 0) {
        let bestScore = -1;
        let bestName: string | null = null;
        for (const tpl of TEMPLATES) {
          let dot = 0;
          for (let pc = 0; pc < 12; pc++) dot += smoothedChroma[pc]! * tpl.vec[pc]!;
          const score = dot / (norm * tpl.norm);
          if (score > bestScore) {
            bestScore = score;
            bestName = tpl.name;
          }
        }
        if (bestScore >= MIN_SCORE) nextChord = bestName;
      }
    }

    if (nextChord === candidate) {
      candidateHits += 1;
    } else {
      candidate = nextChord;
      candidateHits = 1;
    }

    if (candidateHits >= HYSTERESIS_FRAMES && candidate !== published) {
      published = candidate;
      onChord(published);
    }
  }, POLL_INTERVAL_MS);

  return () => {
    window.clearInterval(timer);
    release();
  };
}
