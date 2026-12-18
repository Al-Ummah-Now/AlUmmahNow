import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { EN_TRANSLATIONS, type ShortFraming } from '@al-ummah/shared-types';
import { ReframePreview } from '../ReframePreview';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockT, lang: 'en', isRTL: false }) }));
const mockT = EN_TRANSLATIONS;

function Harness({ width, height, initial = { mode: 'crop', aspect: '9:16', cropX: 0.5 } }: { width?: number; height?: number; initial?: ShortFraming }) {
  const [framing, setFraming] = useState<ShortFraming>(initial);
  return <ReframePreview src="/clip.mp4" width={width} height={height} framing={framing} onFramingChange={setFraming} />;
}

const preview = () => screen.getByTestId('reframe-preview');
const cropX = () => Number(screen.getByTestId('short-crop-track').getAttribute('aria-valuenow'));

describe('ReframePreview', () => {
  it('hides "Keep original" for a landscape source', () => {
    render(<Harness width={1920} height={1080} />);
    expect(screen.queryByTestId('short-framing-original')).toBeNull();
    expect(screen.getByTestId('short-framing-crop')).toBeInTheDocument();
    expect(screen.getByTestId('short-framing-blur_fit')).toBeInTheDocument();
  });

  it.each([[1080, 1920], [1080, 1080]])('offers "Keep original" for %i × %i', (width, height) => {
    render(<Harness width={width} height={height} />);
    fireEvent.click(screen.getByTestId('short-framing-original'));
    expect(preview()).toHaveAttribute('data-mode', 'original');
    expect(screen.queryByTestId('short-aspect-9:16')).toBeNull();
  });

  it('switches aspect and mode', () => {
    render(<Harness width={1920} height={1080} />);
    fireEvent.click(screen.getByTestId('short-aspect-1:1'));
    expect(preview()).toHaveAttribute('data-aspect', '1:1');
    expect(screen.getByTestId('short-output-size')).toHaveTextContent('Output: 1080 × 1080');
    fireEvent.click(screen.getByTestId('short-framing-blur_fit'));
    expect(preview()).toHaveAttribute('data-mode', 'blur_fit');
    expect(preview()).toHaveAttribute('data-aspect', '1:1');
    expect(screen.getByTestId('short-frame-backdrop')).toBeInTheDocument();
    expect(screen.queryByTestId('short-crop-track')).toBeNull();
  });

  it('pans the crop with the keyboard, clamped to 0..1', () => {
    render(<Harness width={1920} height={1080} initial={{ mode: 'crop', aspect: '9:16', cropX: 0.98 }} />);
    const track = screen.getByTestId('short-crop-track');
    fireEvent.keyDown(track, { key: 'ArrowRight', shiftKey: true });
    expect(cropX()).toBe(100);
    expect(track).toHaveAttribute('aria-valuetext', '100 percent from the left');
    fireEvent.keyDown(track, { key: 'Home' });
    expect(cropX()).toBe(0);
    fireEvent.keyDown(track, { key: 'ArrowLeft' });
    expect(cropX()).toBe(0);
    fireEvent.keyDown(track, { key: 'ArrowRight' });
    expect(cropX()).toBe(1);
    expect(screen.getByTestId('short-source-video').style.objectPosition).toBe('1% 50%');
  });

  it('clamps an out-of-range cropX it is given', () => {
    render(<Harness width={1920} height={1080} initial={{ mode: 'crop', aspect: '9:16', cropX: 3 }} />);
    expect(cropX()).toBe(100);
  });

  it('toggles the safe zones and notes a smaller output', () => {
    render(<Harness width={1280} height={720} />);
    expect(screen.getByTestId('short-safe-zones')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('short-safe-zones-toggle'));
    expect(screen.queryByTestId('short-safe-zones')).toBeNull();
    expect(screen.getByTestId('short-output-size')).toHaveTextContent('Output: 404 × 720. The source is smaller than 1080 × 1920, and a Short is never upscaled.');
  });
});
