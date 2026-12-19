import { lyricsGet } from '@/lyrics/http';
import { artistForLyricsSearch, forLyricsSearch } from '@/lyrics/sources';
import {
  formatChord,
  parseChordName,
  shouldPreferFlats,
  transposeChord,
  type GuitarVoicing,
} from './guitarVoicings';
import type { ParsedChordWord, ParsedSheetLine, UgTabCandidate, WebChordSheet } from './types';

const UG_SEARCH_BASE = 'https://www.ultimate-guitar.com/search.php';
const UG_TAB_PREFIX = 'https://tabs.ultimate-guitar.com/tab/';
const MAX_CANDIDATES = 5;
const MAX_VOICINGS_PER_CHORD = 3;

const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  amp: '&',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  hellip: '...',
  ndash: '-',
  mdash: ' - ',
};

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-zA-Z]+);/g, (whole, name: string) => NAMED_ENTITIES[name] ?? whole);
}

export function extractUgStore(html: string): Record<string, unknown> | null {
  const m =
    /class="js-store"[^>]*data-content="([^"]+)"/.exec(html) ??
    /data-content="([^"]+)"[^>]*class="js-store"/.exec(html);
  if (!m) return null;
  try {
    const decoded = decodeHtmlEntities(m[1]!);
    const parsed: unknown = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeMatchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textSimilarity(query: string, candidate: string): number {
  const q = normalizeMatchText(query);
  const c = normalizeMatchText(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.includes(q) || q.includes(c)) {
    const shorter = Math.min(q.length, c.length);
    const longer = Math.max(q.length, c.length);
    return Math.max(0.7, shorter / longer);
  }
  const qTokens = new Set(q.split(' ').filter(Boolean));
  const cTokens = new Set(c.split(' ').filter(Boolean));
  let overlap = 0;
  for (const tok of qTokens) {
    if (cTokens.has(tok)) overlap += 1;
  }
  if (overlap === 0) return 0;
  return (2 * overlap) / (qTokens.size + cTokens.size);
}

function isValidUgChordEntry(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Record<string, unknown>;
  return (
    item.type === 'Chords' &&
    !item.marketing_type &&
    typeof item.tab_url === 'string' &&
    item.tab_url.startsWith(UG_TAB_PREFIX)
  );
}

function toCandidate(item: Record<string, unknown>): UgTabCandidate {
  return {
    id: typeof item.id === 'number' ? item.id : 0,
    title: typeof item.song_name === 'string' ? item.song_name : '',
    artist: typeof item.artist_name === 'string' ? item.artist_name : '',
    url: item.tab_url as string,
    version: typeof item.version === 'number' && item.version > 0 ? item.version : 1,
    rating: typeof item.rating === 'number' && Number.isFinite(item.rating) ? item.rating : 0,
    votes: typeof item.votes === 'number' && Number.isFinite(item.votes) ? item.votes : 0,
  };
}

const INCOMPATIBLE_VERSION_RE =
  /\b(remix|sped\s*up|slowed|reverb|nightcore|8d\s*audio|8d|lo-?fi|karaoke|mashup|bootleg|chipmunk)\b/i;

export function isIncompatibleVersionTitle(rawTitle: string): boolean {
  return INCOMPATIBLE_VERSION_RE.test(rawTitle);
}

export function rankUgSearchResults(
  results: unknown[],
  queryTitle: string,
  queryArtist: string,
): UgTabCandidate[] {
  const hasArtist = normalizeMatchText(queryArtist).length > 0;
  const queryLower = queryTitle.toLowerCase();
  const wantsLive = /\blive\b/.test(queryLower);
  const wantsAcoustic = /\b(acoustic|unplugged)\b/.test(queryLower);
  const scored = new Map<string, { candidate: UgTabCandidate; score: number }>();

  for (const raw of results) {
    if (!isValidUgChordEntry(raw)) continue;
    const candidate = toCandidate(raw);
    const titleSim = textSimilarity(queryTitle, candidate.title);
    const artistSim = hasArtist ? textSimilarity(queryArtist, candidate.artist) : 0;

    if (titleSim < 0.6) continue;
    if (hasArtist && artistSim < 0.35) continue;

    const candLower = candidate.title.toLowerCase();
    const versionBonus =
      (wantsLive && /\blive\b/.test(candLower) ? 10 : 0) +
      (wantsAcoustic && /\b(acoustic|unplugged)\b/.test(candLower) ? 10 : 0);

    const quality = candidate.rating * Math.log10(Math.max(1, candidate.votes) + 10);
    const score = titleSim * 50 + artistSim * 40 + quality * 3 + versionBonus;
    const prev = scored.get(candidate.url);
    if (!prev || score > prev.score) {
      scored.set(candidate.url, { candidate, score });
    }
  }

  return Array.from(scored.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map((entry) => entry.candidate);
}

/** Converts Ultimate Guitar applicature arrays (high-e to low-E) into [E, A, D, G, B, e]. */
export function convertUgApplicature(raw: unknown): Record<string, GuitarVoicing[]> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, GuitarVoicing[]> = {};

  for (const [chordName, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const converted: GuitarVoicing[] = [];

    for (const entry of list) {
      if (converted.length >= MAX_VOICINGS_PER_CHORD) break;
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      if (!Array.isArray(item.frets) || item.frets.length !== 6) continue;

      const fretsArr = [...item.frets].reverse().map((v) => (typeof v === 'number' ? v : -1)) as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const rawFingers = Array.isArray(item.fingers) && item.fingers.length === 6 ? [...item.fingers].reverse() : [0, 0, 0, 0, 0, 0];
      const fingersArr = rawFingers.map((v) => (typeof v === 'number' ? v : 0)) as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];

      let barre: GuitarVoicing['barre'];
      if (Array.isArray(item.listCapos) && item.listCapos.length > 0) {
        const capo = item.listCapos[0] as Record<string, unknown>;
        const fret = typeof capo.fret === 'number' ? capo.fret : 0;
        const startStr = typeof capo.startString === 'number' ? capo.startString : 0;
        const lastStr = typeof capo.lastString === 'number' ? capo.lastString : 5;
        const finger = typeof capo.finger === 'number' ? capo.finger : 1;
        if (fret > 0) {
          const fromIdx = Math.max(0, Math.min(5, 5 - lastStr));
          const toIdx = Math.max(0, Math.min(5, 5 - startStr));
          const fromString = Math.min(fromIdx, toIdx);
          const toString = Math.max(fromIdx, toIdx);
          barre = { fret, fromString, toString };
          for (let s = fromString; s <= toString; s++) {
            if (fretsArr[s] === fret && fingersArr[s] === 0 && finger > 0) {
              fingersArr[s] = finger;
            }
          }
        }
      }

      const positiveFrets = fretsArr.filter((f) => f > 0);
      const minPos = positiveFrets.length > 0 ? Math.min(...positiveFrets) : 1;
      const maxPos = positiveFrets.length > 0 ? Math.max(...positiveFrets) : 1;
      const rawBase = typeof item.fret === 'number' && item.fret > 0 ? item.fret : minPos;
      const baseFret = maxPos <= 4 && minPos <= 1 ? 1 : Math.max(1, rawBase);
      const label =
        baseFret === 1 && !barre
          ? 'Open'
          : barre
            ? `Barre ${baseFret}fr`
            : `Pos ${baseFret}fr`;

      converted.push({ label, frets: fretsArr, fingers: fingersArr, baseFret, barre });
    }

    if (converted.length > 0) {
      out[chordName] = converted;
    }
  }

  return out;
}

const ASCII_TAB_LINE_RE = /^[eBGDAE]\|[-0-9hpb/\\~xX|(). ]+$/;
const SECTION_HEADER_RE = /^\[([^\[\]]+)\]$/;
const CHORD_TAG_RE = /\[ch\](.*?)\[\/ch\]/g;
const CHORD_LINE_NOISE_RE = /(?:\b[xX]\d+\b|\bN\.?C\.?\b|[|\-/\\()*.,:;+~])+/g;

function isAsciiTabLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= 6 && trimmed.includes('-') && ASCII_TAB_LINE_RE.test(trimmed);
}

function parseSectionHeader(line: string): string | null {
  const m = SECTION_HEADER_RE.exec(line.trim());
  if (!m) return null;
  const label = m[1]!.trim();
  const lower = label.toLowerCase();
  if (!label || lower === 'ch' || lower === '/ch' || lower === 'tab' || lower === '/tab') {
    return null;
  }
  return label;
}

interface PositionedChord {
  chord: string;
  col: number;
}

function parseChordLine(line: string, capoShift: number, preferFlats: boolean): PositionedChord[] | null {
  if (!line.includes('[ch]')) return null;

  const chords: PositionedChord[] = [];
  let removedLen = 0;
  let remainder = '';
  let lastIndex = 0;

  CHORD_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CHORD_TAG_RE.exec(line)) !== null) {
    const gap = line.slice(lastIndex, match.index);
    remainder += gap;
    const rawChord = decodeHtmlEntities(match[1]!).trim();
    const col = Math.max(0, match.index - removedLen);
    removedLen += match[0].length - match[1]!.length;
    lastIndex = match.index + match[0].length;
    if (rawChord) {
      const shifted =
        capoShift !== 0 && parseChordName(rawChord)
          ? transposeChord(rawChord, capoShift, preferFlats)
          : rawChord;
      chords.push({ chord: shifted, col });
    }
  }
  remainder += line.slice(lastIndex);

  if (chords.length === 0) return null;
  const stripped = remainder.replace(CHORD_LINE_NOISE_RE, '').trim();
  if (stripped.length > 0) return null;
  return chords;
}

function splitLyricWordsWithColumns(rawLine: string): { text: string; startCol: number; endCol: number }[] {
  const words: { text: string; startCol: number; endCol: number }[] = [];
  const wordRe = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(rawLine)) !== null) {
    words.push({ text: m[0], startCol: m.index, endCol: m.index + m[0].length });
  }
  return words;
}

function pairChordsWithLyric(chords: PositionedChord[], lyricLine: string): ParsedSheetLine {
  const decoded = decodeHtmlEntities(lyricLine);
  const spanned = splitLyricWordsWithColumns(decoded);
  if (spanned.length === 0) {
    return { kind: 'chords', chords: chords.map((c) => c.chord) };
  }

  const words: ParsedChordWord[] = spanned.map((w) => ({ text: w.text, chords: [] }));
  for (const c of chords) {
    let targetIdx = spanned.findIndex((w) => c.col >= w.startCol && c.col < w.endCol);
    if (targetIdx < 0) {
      targetIdx = spanned.findIndex((w) => w.startCol >= c.col);
    }
    if (targetIdx < 0) {
      targetIdx = words.length - 1;
    }
    words[targetIdx]!.chords.push(c.chord);
  }

  return {
    kind: 'lyric',
    words,
    text: words.map((w) => w.text).join(' '),
  };
}

function plainLyricLine(rawLine: string): ParsedSheetLine | null {
  const decoded = decodeHtmlEntities(rawLine).replace(/\[\/?ch\]/g, '').trim();
  if (!decoded) return null;
  const tokens = decoded.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  return {
    kind: 'lyric',
    words: tokens.map((text) => ({ text, chords: [] })),
    text: tokens.join(' '),
  };
}

export function parseUgWikiContent(
  wiki: string,
  capoShift = 0,
  preferFlats = false,
): ParsedSheetLine[] {
  const rawLines = wiki
    .replace(/\r\n/g, '\n')
    .replace(/\[\/?tab\]/g, '')
    .split('\n');

  const lines: ParsedSheetLine[] = [];
  let started = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isAsciiTabLine(trimmed)) continue;

    const section = parseSectionHeader(trimmed);
    if (section) {
      started = true;
      lines.push({ kind: 'section', label: section });
      continue;
    }

    const chordLine = parseChordLine(line, capoShift, preferFlats);
    if (chordLine) {
      started = true;
      // Pair chord line with the immediately following non-empty lyric line when present.
      const nextRaw = rawLines[i + 1];
      if (nextRaw !== undefined) {
        const nextTrimmed = nextRaw.trim();
        const isNextValidLyric =
          nextTrimmed.length > 0 &&
          !isAsciiTabLine(nextTrimmed) &&
          !parseSectionHeader(nextTrimmed) &&
          !parseChordLine(nextRaw, capoShift, preferFlats);
        if (isNextValidLyric) {
          lines.push(pairChordsWithLyric(chordLine, nextRaw));
          i += 1;
          continue;
        }
      }
      lines.push({ kind: 'chords', chords: chordLine.map((c) => c.chord) });
      continue;
    }

    if (!started) continue;
    const lyric = plainLyricLine(trimmed);
    if (lyric) lines.push(lyric);
  }

  return lines;
}

function getNestedRecord(root: Record<string, unknown>, path: string[]): Record<string, unknown> | null {
  let cur: unknown = root;
  for (const key of path) {
    if (!cur || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur && typeof cur === 'object' ? (cur as Record<string, unknown>) : null;
}

function parseKeyScale(tonality: string | null): { key: string | null; scale: 'major' | 'minor' } {
  if (!tonality) return { key: null, scale: 'major' };
  const parsed = parseChordName(tonality);
  if (!parsed) return { key: null, scale: 'major' };
  const scale: 'major' | 'minor' = parsed.minor ? 'minor' : 'major';
  const flatName = formatChord(parsed.rootPc, false, true);
  const preferFlats = shouldPreferFlats(flatName, scale);
  return {
    key: formatChord(parsed.rootPc, false, preferFlats),
    scale,
  };
}

function inferKeyFromLines(lines: ParsedSheetLine[]): { key: string | null; scale: 'major' | 'minor' } {
  for (const line of lines) {
    const firstChord =
      line.kind === 'chords'
        ? line.chords[0]
        : line.kind === 'lyric'
          ? line.words.find((w) => w.chords.length > 0)?.chords[0]
          : undefined;
    if (!firstChord) continue;
    return parseKeyScale(firstChord);
  }
  return { key: null, scale: 'major' };
}

export function parseUgTabHtml(
  html: string,
  videoId: string,
  fallbackMeta: { title: string; artist: string; url: string; version?: number; rating?: number; votes?: number },
  searchAlternatives: UgTabCandidate[] = [],
): WebChordSheet | null {
  const store = extractUgStore(html);
  if (!store) return null;

  const pageData = getNestedRecord(store, ['store', 'page', 'data']);
  if (!pageData) return null;
  const tabView = getNestedRecord(pageData, ['tab_view']);
  const tab = getNestedRecord(pageData, ['tab']);
  const wikiTab = tabView ? getNestedRecord(tabView, ['wiki_tab']) : null;
  const wiki = typeof wikiTab?.content === 'string' ? wikiTab.content : '';
  if (!wiki.trim()) return null;

  const meta = tabView ? getNestedRecord(tabView, ['meta']) : null;
  const rawCapo = typeof meta?.capo === 'number' && meta.capo > 0 ? Math.min(11, Math.round(meta.capo)) : 0;
  const tonalityStr = typeof meta?.tonality === 'string' ? meta.tonality.trim() : null;
  const tuningObj = meta ? getNestedRecord(meta, ['tuning']) : null;
  const tuning = typeof tuningObj?.value === 'string' ? tuningObj.value.trim() : null;

  // UG meta.tonality is already concert pitch even when meta.capo > 0.
  let { key, scale } = parseKeyScale(tonalityStr);
  const preferFlats = key ? shouldPreferFlats(key, scale) : false;
  const lines = parseUgWikiContent(wiki, rawCapo, preferFlats);
  if (lines.length === 0) return null;

  if (!key) {
    const inferred = inferKeyFromLines(lines);
    key = inferred.key;
    scale = inferred.scale;
  }

  const applicature = convertUgApplicature(tabView?.applicature);
  const merged = new Map<string, UgTabCandidate>();
  for (const alt of searchAlternatives) merged.set(alt.url, alt);
  if (Array.isArray(tabView?.versions)) {
    for (const v of tabView.versions) {
      if (!isValidUgChordEntry(v)) continue;
      const cand = toCandidate(v);
      merged.set(cand.url, cand);
    }
  }

  const selfUrl = typeof tab?.tab_url === 'string' ? tab.tab_url : fallbackMeta.url;
  const selfCandidate: UgTabCandidate = {
    id: typeof tab?.id === 'number' ? tab.id : 0,
    title: typeof tab?.song_name === 'string' ? tab.song_name : fallbackMeta.title,
    artist: typeof tab?.artist_name === 'string' ? tab.artist_name : fallbackMeta.artist,
    url: selfUrl,
    version: typeof tab?.version === 'number' ? tab.version : (fallbackMeta.version ?? 1),
    rating: typeof tab?.rating === 'number' ? tab.rating : (fallbackMeta.rating ?? 0),
    votes: typeof tab?.votes === 'number' ? tab.votes : (fallbackMeta.votes ?? 0),
  };
  merged.set(selfCandidate.url, selfCandidate);

  const alternatives = Array.from(merged.values())
    .sort((a, b) => b.rating * Math.log10(Math.max(1, b.votes) + 10) - a.rating * Math.log10(Math.max(1, a.votes) + 10))
    .slice(0, MAX_CANDIDATES);

  return {
    videoId,
    source: 'ultimate-guitar',
    title: selfCandidate.title,
    artist: selfCandidate.artist,
    url: selfCandidate.url,
    version: selfCandidate.version,
    rating: selfCandidate.rating,
    votes: selfCandidate.votes,
    key,
    scale,
    originalCapo: rawCapo,
    tuning,
    lines,
    applicature,
    alternatives,
    fetchedAt: Date.now(),
  };
}

async function searchUgCandidates(
  query: string,
  title: string,
  artist: string,
): Promise<UgTabCandidate[]> {
  const url = `${UG_SEARCH_BASE}?search_type=title&value=${encodeURIComponent(query)}`;
  const html = await lyricsGet(url, { route: 'extension', patient: true });
  if (!html) return [];
  const store = extractUgStore(html);
  const pageData = store ? getNestedRecord(store, ['store', 'page', 'data']) : null;
  const results = Array.isArray(pageData?.results) ? pageData.results : [];
  return rankUgSearchResults(results, title, artist);
}

export async function fetchUltimateGuitarSheet(
  track: { videoId: string; title: string; artist: string },
  options: { versionUrl?: string; knownAlternatives?: UgTabCandidate[] } = {},
): Promise<WebChordSheet | null> {
  const cleanTitle = forLyricsSearch(track.title);
  const cleanArtist = artistForLyricsSearch(track.artist);
  if (!cleanTitle) return null;

  let candidates = options.knownAlternatives ?? [];
  let targetUrl = options.versionUrl;

  if (!targetUrl) {
    if (isIncompatibleVersionTitle(track.title)) return null;
    const combinedQuery = cleanArtist ? `${cleanTitle} ${cleanArtist}` : cleanTitle;
    candidates = await searchUgCandidates(combinedQuery, cleanTitle, cleanArtist);
    if (candidates.length === 0 && cleanArtist) {
      candidates = await searchUgCandidates(cleanTitle, cleanTitle, cleanArtist);
    }
    if (candidates.length === 0) return null;
    targetUrl = candidates[0]!.url;
  }

  const tabHtml = await lyricsGet(targetUrl, { route: 'extension', patient: true });
  if (!tabHtml) return null;

  const picked = candidates.find((c) => c.url === targetUrl);
  return parseUgTabHtml(
    tabHtml,
    track.videoId,
    {
      title: picked?.title ?? cleanTitle,
      artist: picked?.artist ?? cleanArtist,
      url: targetUrl,
      version: picked?.version,
      rating: picked?.rating,
      votes: picked?.votes,
    },
    candidates,
  );
}
