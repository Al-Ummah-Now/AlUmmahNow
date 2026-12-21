'use client';

/**
 * The Qibla compass (wiki E21 §4 21.1), opened by "Show compass" on a phone or tablet. The dial
 * turns with the phone: north and the Kaaba keep their real directions, the mark at the top is where
 * the phone points, and words say which way to turn. Facing the Qibla changes the shape (a check, a
 * solid ring), the words and the colour, never the colour alone. Directions are physical, so the dial
 * and the turn arrows are never mirrored in Arabic.
 */
import { useEffect, useRef, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { CircleCheck, CompassIcon, CornerUpLeft, CornerUpRight, MapPin, X } from 'lucide-react';
import { fillTemplate, formatDegrees, formatQiblaBearing } from '@al-ummah/shared-types';
import { islamicTranslations } from '@/lib/brand';
import { useLanguage } from '@/hooks/useLanguage';
import { turnBetween, useCompass } from '@/lib/islamic/compass';

/** Facing begins within 5 degrees and is kept until 8, so the words do not flicker at the edge */
const FACING_IN = 5;
const FACING_OUT = 8;

const C = 176;
const RING = 136;
const point = (angle: number, r: number): [number, number] => {
  const a = ((angle - 90) * Math.PI) / 180;
  return [C + r * Math.cos(a), C + r * Math.sin(a)];
};

/** The part of the ring between straight ahead and the Kaaba, the short way round */
function turnArc(turn: number): string {
  const [x1, y1] = point(0, RING);
  const [x2, y2] = point(turn, RING);
  return `M ${x1} ${y1} A ${RING} ${RING} 0 0 ${turn > 0 ? 1 : 0} ${x2} ${y2}`;
}

interface DialProps {
  bearing: number;
  /** null: no phone heading, the dial rests with north at the top */
  heading: number | null;
  facing: boolean;
  letters: readonly string[];
}

function CompassDial({ bearing, heading, facing, letters }: DialProps) {
  // The rotation is kept continuous, so passing north never spins the dial the long way round
  const rotation = useRef(-(heading ?? 0));
  rotation.current += turnBetween(rotation.current, -(heading ?? 0));
  const spin = rotation.current;
  const upright = (x: number, y: number) => ({ transform: `translate(${x}px, ${y}px) rotate(${-spin}deg)` });
  const turn = turnBetween(heading ?? 0, bearing);
  const [kx, ky] = point(bearing, RING);
  const [lx, ly] = point(bearing, RING - 26);

  return (
    <svg className="isl-dial" viewBox={`0 0 ${C * 2} ${C * 2}`} data-facing={facing || undefined} aria-hidden="true">
      <circle className="isl-dial-face" cx={C} cy={C} r={RING} />
      {!facing && <path className="isl-dial-arc" d={turnArc(turn)} />}
      <g className="isl-dial-turn" style={{ transform: `rotate(${spin}deg)` }}>
        {Array.from({ length: 24 }, (_, i) => {
          const major = i % 6 === 0;
          const [x1, y1] = point(i * 15, RING - 6);
          const [x2, y2] = point(i * 15, RING - (major ? 18 : 12));
          return <line key={i} className="isl-dial-tick" data-major={major || undefined} x1={x1} y1={y1} x2={x2} y2={y2} />;
        })}
        {letters.map((letter, i) => {
          const [x, y] = point(i * 90, RING - 40);
          return (
            <g key={letter} style={upright(x, y)}>
              <text className="isl-dial-letter" data-north={i === 0 || undefined} textAnchor="middle" dominantBaseline="central">{letter}</text>
            </g>
          );
        })}
        <line className="isl-dial-line" x1={C} y1={C} x2={lx} y2={ly} />
        <g style={upright(kx, ky)}>
          <circle className="isl-kaaba-disc" r="23" />
          {/* A cube from its corner, with the gold band and the door */}
          <path className="isl-kaaba-cube" d="M0 -14 L12.5 -7.5 V7 L0 14 L-12.5 7 V-7.5 Z" />
          <path className="isl-kaaba-band" d="M-12.5 -7.5 L0 -1 L12.5 -7.5 M0 -1 V14" />
          <path className="isl-kaaba-gold" d="M-12.5 -4.2 L0 2.3 L12.5 -4.2 V-1.2 L0 5.3 L-12.5 -1.2 Z M4.5 11.5 V6 L8 4.2 V9.7 Z" />
        </g>
      </g>
      {heading !== null && <path className="isl-dial-pointer" d={`M ${C} ${C - RING - 25} l -10 -14 h 20 z`} />}
      {facing ? (
        <g className="isl-dial-check">
          <circle cx={C} cy={C} r="34" />
          <path d={`M ${C - 15} ${C + 1} l 10 11 l 20 -23`} />
        </g>
      ) : heading !== null ? (
        <g className="isl-dial-phone">
          <rect x={C - 19} y={C - 34} width="38" height="68" rx="8" />
          <path d={`M ${C} ${C + 14} V ${C - 16} M ${C - 8} ${C - 8} L ${C} ${C - 16} L ${C + 8} ${C - 8}`} />
        </g>
      ) : (
        <circle className="isl-dial-hub" cx={C} cy={C} r="6" />
      )}
    </svg>
  );
}

const LOOPS = 'M150 80 C120 20 40 20 40 80 S120 140 150 80 S260 20 260 80 S180 140 150 80 Z';

/** Two joined loops with a phone travelling along them; still when motion is reduced */
function FigureEight() {
  return (
    <div className="isl-eight" aria-hidden="true">
      <svg viewBox="0 0 300 160">
        <path className="isl-eight-path" d={LOOPS} />
        <path className="isl-eight-arrow" d="M86 26 l-13 8.5 l13 8.5 M214 117 l13 8.5 l-13 8.5" />
        <g className="isl-eight-phone">
          <rect x="-15" y="-26" width="30" height="52" rx="6" />
          <path d="M-4 19 h8" />
        </g>
      </svg>
    </div>
  );
}

interface QiblaCompassProps {
  bearing: number;
  /** Magnetic declination in the city: added to the phone's heading */
  declination: number;
  city: string;
  /** Motion access was refused: no reading will come */
  blocked: boolean;
  onClose: () => void;
}

export function QiblaCompass({ bearing, declination, city, blocked, onClose }: QiblaCompassProps) {
  const { lang, dir } = useLanguage();
  const t = islamicTranslations(lang);
  const c = t.compass;
  const { status, heading } = useCompass(!blocked, declination);
  const turn = heading === null ? 0 : turnBetween(heading, bearing);
  const [facing, setFacing] = useState(false);
  useEffect(() => {
    if (heading === null) return;
    setFacing((was) => Math.abs(turn) <= (was ? FACING_OUT : FACING_IN));
  }, [heading, turn]);

  const state = blocked || status === 'none' ? 'none' : status === 'live' ? (facing ? 'facing' : 'turning') : status;
  // Steps of five: the words stay readable while the hand moves
  const amount = formatDegrees(lang, Math.max(5, Math.round(Math.abs(turn) / 5) * 5));
  const title = {
    none: blocked ? c.blocked : c.none,
    starting: c.starting,
    low: c.calibrate,
    facing: c.facing,
    turning: fillTemplate(lang, turn > 0 ? c.turnRight : c.turnLeft, { degrees: amount }),
  }[state];
  const TurnIcon = turn > 0 ? CornerUpRight : CornerUpLeft;

  // Read aloud when what to do changes, not on every degree
  const step = state === 'turning' ? (turn > 0 ? 'right' : 'left') : state;
  const [spoken, setSpoken] = useState('');
  useEffect(() => {
    setSpoken(title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content className="fixed inset-0 isl-compass" dir={dir} aria-describedby={undefined} data-testid="qibla-compass-view" data-state-name={state}>
          <header className="isl-compass-head">
            <div>
              <DialogPrimitive.Title className="isl-compass-title">{t.card.qiblaTitle}</DialogPrimitive.Title>
              <p className="isl-compass-city"><MapPin aria-hidden="true" />{city}</p>
            </div>
            <DialogPrimitive.Close className="isl-compass-close" aria-label={c.close}>
              <X aria-hidden="true" />
            </DialogPrimitive.Close>
          </header>

          <div className="c isl-compass-card" data-state-name={state}>
          <div className="isl-compass-stage">
            {state === 'low' ? <FigureEight /> : <CompassDial bearing={bearing} heading={state === 'none' ? null : heading} facing={state === 'facing'} letters={c.letters} />}
          </div>

          <div className="isl-compass-say">
            <p className="isl-compass-do">
              {state === 'turning' && <TurnIcon aria-hidden="true" />}
              {state === 'facing' && <CircleCheck aria-hidden="true" />}
              <span>{title}</span>
            </p>
            {state === 'turning' && heading !== null && <p className="isl-compass-note">{fillTemplate(lang, c.heading, { degrees: formatDegrees(lang, Math.round(heading) % 360) })}</p>}
            {state === 'facing' && <p className="isl-compass-note">{c.facingNote}</p>}
            {state === 'low' && <p className="isl-compass-note">{c.calibrateNote}</p>}
            {state === 'none' && (
              <p className="isl-compass-note">
                {fillTemplate(lang, c.manual, { degrees: formatDegrees(lang, bearing) })} {c.manualNorth}
              </p>
            )}
            <span className="sr-only" role="status">{spoken}</span>
          </div>

          <footer className="isl-compass-foot">
            <p className="isl-compass-bearing"><CompassIcon aria-hidden="true" />{formatQiblaBearing(lang, bearing)}</p>
            {(state === 'turning' || state === 'facing' || state === 'starting') && <p className="isl-compass-hint">{c.hint}</p>}
          </footer>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
