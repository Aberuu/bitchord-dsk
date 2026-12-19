import { getActiveAudioSrc } from '@/state/player';
import { trackLog } from '@/playback/trackLog';
import type { ChordsAnalyzeRequest, ChordsAnalyzeResponse } from './chords.worker';
import { getTrackChords, putTrackChords } from './chordsDb';
import { CHORDS_VERSION, type ChordAnalysisState, type TrackChords } from './types';

const ANALYSIS_SR = 44100;
const MAX_AUDIO_BYTES = 40 * 1024 * 1024;
const MAX_MEMORY_TRACKS = 16;
const WORKER_IDLE_MS = 30_000;

const IDLE_STATE: ChordAnalysisState = {
  status: 'idle',
  data: null,
  liveChord: null,
  error: null,
};

function downmixToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels;
  if (channels === 1) return buffer.getChannelData(0).slice();
  const out = new Float32Array(buffer.length);
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < out.length; i++) out[i]! += data[i]! / channels;
  }
  return out;
}

class ChordAnalyzer {
  private worker: Worker | null = null;
  private idleTimer: number | null = null;
  private pendingResolve: ((res: ChordsAnalyzeResponse) => void) | null = null;
  private readonly cache = new Map<string, TrackChords>();
  private readonly states = new Map<string, ChordAnalysisState>();
  private readonly inFlight = new Set<string>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(videoId: string | null | undefined): ChordAnalysisState {
    if (!videoId) return IDLE_STATE;
    return this.states.get(videoId) ?? IDLE_STATE;
  }

  request(videoId: string): void {
    if (!videoId) return;
    const cached = this.cache.get(videoId);
    if (cached && cached.version === CHORDS_VERSION) {
      // Refresh LRU order.
      this.cache.delete(videoId);
      this.cache.set(videoId, cached);
      if (this.states.get(videoId)?.status !== 'ready') {
        this.setState(videoId, { status: 'ready', data: cached, liveChord: null, error: null });
      }
      return;
    }
    if (this.inFlight.has(videoId)) return;
    this.inFlight.add(videoId);
    this.setState(videoId, { status: 'analyzing', data: null, liveChord: null, error: null });
    void this.runFor(videoId);
  }

  private setState(videoId: string, state: ChordAnalysisState) {
    this.states.set(videoId, state);
    for (const listener of this.listeners) listener();
  }

  private rememberCache(chords: TrackChords) {
    this.cache.delete(chords.videoId);
    this.cache.set(chords.videoId, chords);
    while (this.cache.size > MAX_MEMORY_TRACKS) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
    }
  }

  private ensureWorker(): Worker {
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./chords.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<ChordsAnalyzeResponse>) => {
      this.pendingResolve?.(ev.data);
      this.pendingResolve = null;
      this.scheduleWorkerTermination();
    };
    worker.onerror = (ev) => {
      this.pendingResolve?.({ type: 'error', videoId: '', message: ev.message ?? 'chords worker error' });
      this.pendingResolve = null;
      this.terminateWorker();
    };
    this.worker = worker;
    return worker;
  }

  private scheduleWorkerTermination() {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.terminateWorker();
    }, WORKER_IDLE_MS);
  }

  private terminateWorker() {
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.worker?.terminate();
    this.worker = null;
  }

  private async fetchBytes(videoId: string): Promise<ArrayBuffer> {
    if (videoId.startsWith('local:') || videoId.startsWith('remote:') || videoId.startsWith('backup:')) {
      const src = getActiveAudioSrc();
      if (!src) throw new Error('no active audio source');
      const res = await fetch(src);
      if (!res.ok) throw new Error(`audio fetch HTTP ${res.status}`);
      const contentLen = Number(res.headers.get('content-length') ?? '0');
      if (contentLen > MAX_AUDIO_BYTES) throw new Error('audio file exceeds 40 MB chord analysis limit');
      const bytes = await res.arrayBuffer();
      if (bytes.byteLength > MAX_AUDIO_BYTES) throw new Error('audio file exceeds 40 MB chord analysis limit');
      return bytes;
    }
    const { analyzer } = await import('@/playback/automix');
    return analyzer.audioBytes(videoId);
  }

  private async runFor(videoId: string): Promise<void> {
    try {
      const stored = await getTrackChords(videoId);
      if (stored && stored.version === CHORDS_VERSION && stored.segments.length > 0) {
        this.rememberCache(stored);
        this.setState(videoId, { status: 'ready', data: stored, liveChord: null, error: null });
        return;
      }

      const bytes = await this.fetchBytes(videoId);
      const decodeCtx = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: ANALYSIS_SR });
      const buffer = await decodeCtx.decodeAudioData(bytes.slice(0));
      const mono = downmixToMono(buffer);

      const worker = this.ensureWorker();
      const response = await new Promise<ChordsAnalyzeResponse>((resolve, reject) => {
        this.pendingResolve = resolve;
        try {
          const msg: ChordsAnalyzeRequest = {
            type: 'analyze',
            videoId,
            samples: mono,
            sampleRate: ANALYSIS_SR,
          };
          worker.postMessage(msg, [mono.buffer]);
        } catch (err) {
          this.pendingResolve = null;
          reject(err);
        }
      });

      if (response.type === 'error' || !response.chords) {
        throw new Error(response.message ?? 'chord analysis failed');
      }

      this.rememberCache(response.chords);
      void putTrackChords(response.chords);
      this.setState(videoId, { status: 'ready', data: response.chords, liveChord: null, error: null });
    } catch (err) {
      trackLog.w(`chord analysis unavailable; falling back to live detection: ${String(err)}`, videoId);
      this.setState(videoId, {
        status: 'live',
        data: null,
        liveChord: null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.inFlight.delete(videoId);
    }
  }
}

export const chordAnalyzer = new ChordAnalyzer();
