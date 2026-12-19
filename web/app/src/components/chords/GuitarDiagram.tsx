import { ChevronLeft, ChevronRight } from 'lucide-react';
import { getVoicingsForChord, type GuitarVoicing } from '@/playback/chords/guitarVoicings';

interface GuitarDiagramProps {
  chord: string;
  voicingIndex?: number;
  onChangeVoicing?: (index: number) => void;
  size?: 'compact' | 'full';
  extraVoicings?: Record<string, GuitarVoicing[]>;
}

const STRING_COUNT = 6;
const FRET_ROWS = 5;

export function GuitarDiagram({
  chord,
  voicingIndex = 0,
  onChangeVoicing,
  size = 'full',
  extraVoicings,
}: GuitarDiagramProps) {
  const compact = size === 'compact';
  const voicings = getVoicingsForChord(chord, extraVoicings);
  const safeIndex = voicings.length > 0 ? ((voicingIndex % voicings.length) + voicings.length) % voicings.length : 0;
  const voicing = voicings[safeIndex] ?? null;

  const width = compact ? 90 : 142;
  const height = compact ? 92 : 148;
  const padLeft = compact ? 22 : 34;
  const padRight = compact ? 10 : 16;
  const padTop = compact ? 20 : 30;
  const padBottom = compact ? 10 : 14;
  const gridW = width - padLeft - padRight;
  const gridH = height - padTop - padBottom;
  const stringGap = gridW / (STRING_COUNT - 1);
  const fretGap = gridH / FRET_ROWS;
  const dotRadius = compact ? 4.4 : 7.5;

  const stringX = (s: number) => padLeft + s * stringGap;
  const fretY = (f: number) => padTop + f * fretGap;

  if (!voicing) {
    return (
      <div
        className={`flex flex-col items-center justify-center rounded-[12px] border border-white/10 bg-white/5 text-white/45 ${
          compact ? 'h-[62px] w-[62px]' : 'h-[168px] w-[148px]'
        }`}
        aria-label="No guitar chord diagram"
      >
        <span className={compact ? 'text-[10px] font-medium' : 'type-callout'}>
          {chord === 'N.C.' ? 'Rest' : 'No diagram'}
        </span>
      </div>
    );
  }

  const baseFret = voicing.baseFret;
  const relFret = (absFret: number) => absFret - baseFret + 1;

  return (
    <div className="flex flex-col items-center gap-1.5">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className={`block text-white ${compact ? 'h-[62px] w-[62px]' : 'h-[148px] w-[142px]'}`}
        role="img"
        aria-label={`${chord} guitar chord diagram (${voicing.label})`}
      >
        {/* Top nut for open position, else fret offset label on the left */}
        {baseFret === 1 ? (
          <line
            x1={padLeft}
            y1={padTop}
            x2={padLeft + gridW}
            y2={padTop}
            stroke="currentColor"
            strokeWidth={compact ? 3 : 4}
            strokeLinecap="round"
          />
        ) : (
          <text
            x={padLeft - (compact ? 7 : 11)}
            y={padTop + fretGap * 0.62}
            textAnchor="end"
            fill="currentColor"
            fillOpacity={0.75}
            fontSize={compact ? 9 : 11}
            fontWeight={600}
            className="tabular-nums"
          >
            {baseFret}fr
          </text>
        )}

        {/* Fret lines */}
        {Array.from({ length: FRET_ROWS + 1 }, (_, i) => (
          <line
            key={`f-${i}`}
            x1={padLeft}
            y1={fretY(i)}
            x2={padLeft + gridW}
            y2={fretY(i)}
            stroke="currentColor"
            strokeOpacity={i === 0 && baseFret === 1 ? 0 : 0.28}
            strokeWidth={1}
          />
        ))}

        {/* String lines */}
        {Array.from({ length: STRING_COUNT }, (_, s) => (
          <line
            key={`s-${s}`}
            x1={stringX(s)}
            y1={padTop}
            x2={stringX(s)}
            y2={padTop + gridH}
            stroke="currentColor"
            strokeOpacity={0.38}
            strokeWidth={compact ? 0.9 : 1 + (STRING_COUNT - 1 - s) * 0.1}
          />
        ))}

        {/* Open (O) and muted (X) indicators above nut */}
        {voicing.frets.map((fret, s) => {
          const cx = stringX(s);
          const cy = padTop - (compact ? 9 : 13);
          if (fret === 0) {
            return (
              <circle
                key={`m-${s}`}
                cx={cx}
                cy={cy}
                r={compact ? 2.6 : 3.8}
                fill="none"
                stroke="currentColor"
                strokeOpacity={0.78}
                strokeWidth={compact ? 1.2 : 1.5}
              />
            );
          }
          if (fret < 0) {
            const d = compact ? 2.6 : 3.6;
            return (
              <g key={`m-${s}`} stroke="currentColor" strokeOpacity={0.5} strokeWidth={compact ? 1.2 : 1.5}>
                <line x1={cx - d} y1={cy - d} x2={cx + d} y2={cy + d} />
                <line x1={cx + d} y1={cy - d} x2={cx - d} y2={cy + d} />
              </g>
            );
          }
          return null;
        })}

        {/* Barre capsule */}
        {voicing.barre && (() => {
          const rf = relFret(voicing.barre.fret);
          if (rf < 1 || rf > FRET_ROWS) return null;
          const x1 = stringX(voicing.barre.fromString) - dotRadius * 0.6;
          const x2 = stringX(voicing.barre.toString) + dotRadius * 0.6;
          const cy = fretY(rf - 0.5);
          return (
            <rect
              x={x1}
              y={cy - dotRadius}
              width={x2 - x1}
              height={dotRadius * 2}
              rx={dotRadius}
              fill="currentColor"
            />
          );
        })()}

        {/* Finger dots */}
        {voicing.frets.map((fret, s) => {
          if (fret <= 0) return null;
          const rf = relFret(fret);
          if (rf < 1 || rf > FRET_ROWS) return null;
          const cx = stringX(s);
          const cy = fretY(rf - 0.5);
          const isBarreCovered =
            voicing.barre &&
            voicing.barre.fret === fret &&
            s >= voicing.barre.fromString &&
            s <= voicing.barre.toString;
          if (isBarreCovered && compact) return null;
          const finger = voicing.fingers[s] ?? 0;
          return (
            <g key={`d-${s}`}>
              <circle cx={cx} cy={cy} r={dotRadius} fill="currentColor" />
              {!compact && finger > 0 && (
                <text
                  x={cx}
                  y={cy + 3.5}
                  textAnchor="middle"
                  fill="#0b0b0d"
                  fontSize={9.5}
                  fontWeight={700}
                >
                  {finger}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {!compact && voicings.length > 1 && onChangeVoicing && (
        <div className="flex items-center gap-1.5 text-white/65">
          <button
            type="button"
            aria-label="Previous voicing"
            onClick={() => onChangeVoicing((safeIndex - 1 + voicings.length) % voicings.length)}
            className="grid size-6 place-items-center rounded-full transition-colors hover:bg-white/14 hover:text-white"
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
          <span className="min-w-[66px] text-center type-caption-2 tabular-nums">
            {voicing.label} ({safeIndex + 1}/{voicings.length})
          </span>
          <button
            type="button"
            aria-label="Next voicing"
            onClick={() => onChangeVoicing((safeIndex + 1) % voicings.length)}
            className="grid size-6 place-items-center rounded-full transition-colors hover:bg-white/14 hover:text-white"
          >
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
