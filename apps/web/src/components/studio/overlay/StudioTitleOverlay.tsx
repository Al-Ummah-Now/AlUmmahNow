import { studioTitleDirection, studioTitleLines, studioTitleSide } from '@al-ummah/shared-types';
import { cn } from '@/lib/utils';

interface Props {
  text: Record<string, string | undefined>;
  position: 'top' | 'center' | 'lowerThird';
  side: 'start' | 'center' | 'end';
  template: 'bar' | 'box' | 'minimal';
  color: string;
  background?: string;
  accent: string;
  logo?: string;
}

const ALIGN = { left: 'justify-start', center: 'justify-center', right: 'justify-end' };
const VERTICAL = { top: 'items-start', center: 'items-center', lowerThird: 'items-end' };

/** A picture-space overlay. Studio's page direction never changes its physical placement. */
export function StudioTitleOverlay({ text, position, side, template, color, background, accent, logo }: Props) {
  const lines = studioTitleLines(text);
  if (lines.length === 0) return null;
  const centered = position === 'center';
  const rtl = studioTitleDirection(lines[0][1]) === 'rtl';
  const physicalSide = studioTitleSide(centered ? 'center' : side, rtl ? 'rtl' : 'ltr');
  const minimal = !centered && template === 'minimal';
  const bar = !centered && !!background && template === 'bar';
  return (
    <div
      data-testid="studio-title-overlay"
      data-side={physicalSide}
      dir="ltr"
      className={cn('pointer-events-none absolute inset-x-[5%] inset-y-[8%] flex', ALIGN[physicalSide], VERTICAL[position])}
    >
      <div
        className={cn(
          'flex max-w-[69%] items-center gap-2 py-2 [overflow-wrap:anywhere]',
          centered && 'max-w-full',
          rtl && 'flex-row-reverse',
          background && !minimal && 'px-3',
          bar && 'min-w-[45%]',
          bar && (rtl ? 'border-r-4' : 'border-l-4'),
          minimal && 'border-b-2',
        )}
        style={{
          color,
          backgroundColor: minimal ? undefined : background,
          borderColor: accent,
          textShadow: !background || minimal ? '0 1px 3px var(--aun-scrim)' : undefined,
        }}
      >
        {/* An authorized, short-lived blob URL from the Studio asset library. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {logo && !centered && <img src={logo} alt="" width={36} height={36} className="max-h-9 shrink-0 object-contain" />}
        <div className={cn('min-w-0', centered || (physicalSide === 'center' && !background) ? 'text-center' : rtl ? 'text-right' : 'text-left')}>
          {lines.map(([locale, line], index) => (
            <p key={locale} lang={locale} dir={studioTitleDirection(line)} className={index === 0 ? 'text-sm font-semibold' : 'text-xs'}>{line}</p>
          ))}
        </div>
      </div>
    </div>
  );
}
