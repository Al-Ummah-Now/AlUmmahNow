import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { EN_TRANSLATIONS } from '@al-ummah/shared-types';
import { ShortRangePicker } from '../ShortRangePicker';
import type { ShortRange } from '@/lib/studio/shorts';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockT, lang: 'en', isRTL: false }) }));
const mockT = EN_TRANSLATIONS;

function Harness({ initial, duration = 600, playhead = 42, onChange }: { initial: ShortRange; duration?: number; playhead?: number; onChange?: (r: ShortRange) => void }) {
  const [range, setRange] = useState(initial);
  return (
    <ShortRangePicker
      durationSec={duration}
      range={range}
      onChange={(r) => {
        setRange(r);
        onChange?.(r);
      }}
      playheadSec={playhead}
      previewing={false}
      onTogglePreview={jest.fn()}
    />
  );
}

const valueOf = (handle: 'start' | 'end') => Number(screen.getByTestId(`short-${handle}-handle`).getAttribute('aria-valuenow'));

describe('ShortRangePicker', () => {
  it('shows the deep-linked range with formatted clocks', () => {
    render(<Harness initial={{ startSec: 754.5, endSec: 842 }} duration={3600} />);
    expect(valueOf('start')).toBe(754.5);
    expect(valueOf('end')).toBe(842);
    expect(screen.getByTestId('short-start-clock')).toHaveTextContent('12:35');
    expect(screen.getByTestId('short-range-length')).toHaveTextContent('Length 1:28');
    expect(screen.getByTestId('short-start-handle')).toHaveAttribute('aria-valuetext', '12:35');
  });

  it('nudges by ±0.5 s and ±1 s', () => {
    render(<Harness initial={{ startSec: 10, endSec: 70 }} />);
    fireEvent.click(screen.getByTestId('short-start-nudge-0.5'));
    expect(valueOf('start')).toBe(10.5);
    fireEvent.click(screen.getByTestId('short-start-nudge--1'));
    expect(valueOf('start')).toBe(9.5);
    fireEvent.click(screen.getByTestId('short-end-nudge-1'));
    expect(valueOf('end')).toBe(71);
    fireEvent.click(screen.getByTestId('short-end-nudge--0.5'));
    expect(valueOf('end')).toBe(70.5);
  });

  it('keeps at least 5 s', () => {
    render(<Harness initial={{ startSec: 10, endSec: 15 }} />);
    fireEvent.click(screen.getByTestId('short-start-nudge-1'));
    expect(valueOf('start')).toBe(11);
    expect(valueOf('end')).toBe(16);
    fireEvent.keyDown(screen.getByTestId('short-end-handle'), { key: 'ArrowLeft' });
    expect(valueOf('end') - valueOf('start')).toBeGreaterThanOrEqual(5);
  });

  it('keeps at most 180 s', () => {
    render(<Harness initial={{ startSec: 0, endSec: 180 }} />);
    fireEvent.click(screen.getByTestId('short-end-nudge-1'));
    expect(valueOf('end')).toBe(181);
    expect(valueOf('start')).toBe(1);
    const input = screen.getByTestId('short-end-input');
    fireEvent.change(input, { target: { value: '500' } });
    fireEvent.blur(input);
    expect(valueOf('end')).toBe(500);
    expect(valueOf('start')).toBe(320);
  });

  it('clamps to the source duration', () => {
    render(<Harness initial={{ startSec: 20, endSec: 28 }} duration={30} />);
    fireEvent.click(screen.getByTestId('short-end-nudge-1'));
    fireEvent.click(screen.getByTestId('short-end-nudge-1'));
    fireEvent.click(screen.getByTestId('short-end-nudge-1'));
    expect(valueOf('end')).toBe(30);
    fireEvent.keyDown(screen.getByTestId('short-start-handle'), { key: 'End' });
    expect(valueOf('start')).toBe(25);
    expect(valueOf('end')).toBe(30);
  });

  it('sets start and end at the playhead', () => {
    render(<Harness initial={{ startSec: 0, endSec: 60 }} playhead={42} />);
    fireEvent.click(screen.getByTestId('short-set-start'));
    expect(valueOf('start')).toBe(42);
    expect(valueOf('end')).toBe(60);
    // The end moved onto the start: the start gives way to keep 5 s
    fireEvent.click(screen.getByTestId('short-set-end'));
    expect(valueOf('end')).toBe(42);
    expect(valueOf('start')).toBe(37);
  });

  it('toggles the clip preview', () => {
    const onTogglePreview = jest.fn();
    render(<ShortRangePicker durationSec={100} range={{ startSec: 0, endSec: 10 }} onChange={jest.fn()} playheadSec={0} previewing onTogglePreview={onTogglePreview} />);
    const button = screen.getByTestId('short-preview-clip');
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(button).toHaveTextContent('Stop preview');
    fireEvent.click(button);
    expect(onTogglePreview).toHaveBeenCalled();
  });
});
