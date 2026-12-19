import { describe, expect, it } from 'vitest';
import {
  convertUgApplicature,
  decodeHtmlEntities,
  extractUgStore,
  isIncompatibleVersionTitle,
  parseUgTabHtml,
  parseUgWikiContent,
  rankUgSearchResults,
} from './ultimateGuitar';

function makeStoreHtml(payload: unknown): string {
  const escaped = JSON.stringify(payload)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
  return `<html><body><div class="js-store" data-content="${escaped}"></div></body></html>`;
}

describe('ultimateGuitar', () => {
  it('decodes named and numeric HTML entities and extracts js-store JSON', () => {
    expect(decodeHtmlEntities('don&rsquo;t &lsquo;cause &quot;it&quot; &amp; &#039;ok&#039; &#x27;x&#x27;')).toBe(
      `don't 'cause "it" & 'ok' 'x'`,
    );
    const html = makeStoreHtml({ store: { page: { data: { ok: true } } } });
    expect(extractUgStore(html)).toEqual({ store: { page: { data: { ok: true } } } });
    expect(extractUgStore('<div>missing</div>')).toBeNull();
  });

  it('filters to non-marketing Chords tabs and ranks best title/artist/rating match', () => {
    const results = [
      {
        id: 1,
        type: 'Pro',
        song_name: 'Tarot',
        artist_name: '.Feast',
        tab_url: 'https://tabs.ultimate-guitar.com/tab/-feast/tarot-pro-1',
        rating: 5,
        votes: 500,
      },
      {
        id: 2,
        type: 'Chords',
        marketing_type: 'official',
        song_name: 'Tarot',
        artist_name: '.Feast',
        tab_url: 'https://tabs.ultimate-guitar.com/tab/-feast/tarot-official-2',
        rating: 5,
        votes: 999,
      },
      {
        id: 3,
        type: 'Chords',
        song_name: 'Tarot',
        artist_name: '.Feast',
        tab_url: 'https://tabs.ultimate-guitar.com/tab/-feast/tarot-chords-5463714',
        version: 1,
        rating: 4.82,
        votes: 17,
      },
      {
        id: 4,
        type: 'Chords',
        song_name: 'Different Song',
        artist_name: 'Other Artist',
        tab_url: 'https://tabs.ultimate-guitar.com/tab/other/different-chords-99',
        version: 1,
        rating: 4.9,
        votes: 1000,
      },
    ];

    const ranked = rankUgSearchResults(results, 'Tarot', '.Feast');
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.url).toBe('https://tabs.ultimate-guitar.com/tab/-feast/tarot-chords-5463714');

    // Rejects same-title tabs from unrelated artists under stricter threshold.
    expect(
      rankUgSearchResults(
        [
          {
            id: 9,
            type: 'Chords',
            song_name: 'Tarot',
            artist_name: 'Totally Different Band',
            tab_url: 'https://tabs.ultimate-guitar.com/tab/tdb/tarot-chords-9',
            rating: 5,
            votes: 500,
          },
        ],
        'Tarot',
        '.Feast',
      ),
    ).toEqual([]);

    expect(isIncompatibleVersionTitle('Tarot (Sped Up)')).toBe(true);
    expect(isIncompatibleVersionTitle('Perfect - Slowed + Reverb')).toBe(true);
    expect(isIncompatibleVersionTitle('Way Maker Remix')).toBe(true);
    expect(isIncompatibleVersionTitle('Tarot')).toBe(false);
    expect(isIncompatibleVersionTitle('Who You Say I Am (Live)')).toBe(false);
  });

  it('converts UG applicature arrays from high-e..low-E into BitChord [E..e] order with barre metadata', () => {
    const converted = convertUgApplicature({
      Bm: [
        {
          id: 'x24432',
          listCapos: [{ fret: 2, startString: 0, lastString: 4, finger: 1 }],
          frets: [2, 3, 4, 4, 2, -1],
          fingers: [0, 2, 4, 3, 0, 0],
          fret: 2,
        },
      ],
      'D/F#': [
        {
          id: '254232',
          listCapos: [{ fret: 2, startString: 0, lastString: 5, finger: 1 }],
          frets: [2, 3, 2, 4, 5, 2],
          fingers: [0, 2, 0, 3, 4, 0],
          fret: 2,
        },
      ],
    });

    expect(converted.Bm).toEqual([
      {
        label: 'Barre 2fr',
        frets: [-1, 2, 4, 4, 3, 2],
        fingers: [0, 1, 3, 4, 2, 1],
        baseFret: 2,
        barre: { fret: 2, fromString: 1, toString: 5 },
      },
    ]);
    expect(converted['D/F#']![0]!.frets).toEqual([2, 5, 4, 2, 3, 2]);
    expect(converted['D/F#']![0]!.barre).toEqual({ fret: 2, fromString: 0, toString: 5 });
    expect(converted['D/F#']![0]!.fingers).toEqual([1, 4, 3, 1, 2, 1]);
  });

  it('parses sections, column-aligned chords over lyrics, skips preamble and ASCII tabs', () => {
    const wiki = [
      'Capo: 0 fret',
      'Some author intro note',
      '',
      '[Intro]',
      '[ch]D[/ch]',
      'e|---2---2---3---2---|',
      'B|---3---3---3---3---|',
      '',
      '[Verse 1]',
      '[tab][ch]D[/ch]                     [ch]D/F#[/ch]',
      ' To the tempo of your uptight[/tab]',
      '[tab]                    [ch]Bm[/ch]',
      'You know this moment don&rsquo;t ya[/tab]',
    ].join('\r\n');

    const lines = parseUgWikiContent(wiki, 0, false);
    expect(lines[0]).toEqual({ kind: 'section', label: 'Intro' });
    expect(lines[1]).toEqual({ kind: 'chords', chords: ['D'] });
    expect(lines[2]).toEqual({ kind: 'section', label: 'Verse 1' });
    expect(lines[3]).toEqual({
      kind: 'lyric',
      text: 'To the tempo of your uptight',
      words: [
        { text: 'To', chords: ['D'] },
        { text: 'the', chords: [] },
        { text: 'tempo', chords: [] },
        { text: 'of', chords: [] },
        { text: 'your', chords: [] },
        { text: 'uptight', chords: ['D/F#'] },
      ],
    });
    expect(lines[4]).toEqual({
      kind: 'lyric',
      text: "You know this moment don't ya",
      words: [
        { text: 'You', chords: [] },
        { text: 'know', chords: [] },
        { text: 'this', chords: [] },
        { text: 'moment', chords: [] },
        { text: "don't", chords: ['Bm'] },
        { text: 'ya', chords: [] },
      ],
    });
  });

  it('transposes Capo tabs into sounding concert pitch without double-shifting meta.tonality', () => {
    const html = makeStoreHtml({
      store: {
        page: {
          data: {
            tab: {
              id: 222,
              song_name: 'Perfect',
              artist_name: 'Ed Sheeran',
              tab_url: 'https://tabs.ultimate-guitar.com/tab/ed-sheeran/perfect-chords-1956589',
              version: 1,
              rating: 4.9,
              votes: 5000,
            },
            tab_view: {
              meta: {
                capo: 1,
                tonality: 'Ab',
                tuning: { name: 'Standard', value: 'E A D G B E', index: 1 },
              },
              applicature: {
                G: [{ listCapos: [], frets: [3, 0, 0, 0, 2, 3], fingers: [3, 0, 0, 0, 1, 2], fret: 0 }],
              },
              versions: [],
              wiki_tab: {
                content: [
                  'Capo: 1st fret',
                  '[Verse 1]',
                  '[tab][ch]G[/ch]           [ch]Em[/ch]',
                  'I found a love for me[/tab]',
                  '[tab][ch]C[/ch]           [ch]D[/ch]',
                  'Darling just dive right in[/tab]',
                ].join('\n'),
              },
            },
          },
        },
      },
    });

    const sheet = parseUgTabHtml(html, 'vid-perfect', {
      title: 'Perfect',
      artist: 'Ed Sheeran',
      url: 'https://tabs.ultimate-guitar.com/tab/ed-sheeran/perfect-chords-1956589',
    });

    expect(sheet).not.toBeNull();
    expect(sheet!.key).toBe('Ab');
    expect(sheet!.scale).toBe('major');
    expect(sheet!.originalCapo).toBe(1);
    const v1Line1 = sheet!.lines[1];
    expect(v1Line1?.kind).toBe('lyric');
    if (v1Line1?.kind === 'lyric') {
      expect(v1Line1.words.flatMap((w) => w.chords)).toEqual(['Ab', 'Fm']);
    }
    const v1Line2 = sheet!.lines[2];
    if (v1Line2?.kind === 'lyric') {
      expect(v1Line2.words.flatMap((w) => w.chords)).toEqual(['Db', 'Eb']);
    }
    // Original capo-1 voicing shapes remain intact for when user enables Capo 1.
    expect(sheet!.applicature.G).toHaveLength(1);
  });
});
