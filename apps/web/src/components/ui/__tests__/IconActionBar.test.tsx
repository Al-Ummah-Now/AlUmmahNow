import { act, fireEvent, render, screen } from '@testing-library/react';
import { Pencil } from 'lucide-react';
import { IconActionBar, iconsThatFit, type IconAction } from '../IconActionBar';

const actions = (onSelect = jest.fn()): IconAction[] => ['Edit', 'Transcribe', 'Schedule', 'Delete'].map((label) => ({
  id: label, icon: Pencil, label, onSelect: () => onSelect(label), ...(label === 'Schedule' ? { disabled: true, hint: 'Select videos first' } : {}),
}));
const bar = (props = {}) => render(<IconActionBar label="Video actions" moreLabel="More" actions={actions()} testId="bar" {...props} />);

describe('IconActionBar', () => {
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('keeps a slot for More only when not every icon fits', () => {
    expect([iconsThatFit(4, 188), iconsThatFit(4, 187), iconsThatFit(7, 350), iconsThatFit(7, 210), iconsThatFit(3, 20)]).toEqual([4, 2, 7, 3, 0]);
  });

  it('counts the buttons at the size they have with larger text', () => {
    // 88px a button at twice the normal size: two fit in 200px, one of them More
    expect(iconsThatFit(4, 200, 88)).toBe(1);
    document.documentElement.style.fontSize = '32px';
    jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
    bar();
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Edit', 'More']);
    document.documentElement.style.fontSize = '';
  });

  it('fits its icons in the same step as something beside them takes their room', () => {
    // No ResizeObserver in jsdom: nothing else could tell the bar
    const width = jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    const { rerender } = bar();
    expect(screen.getAllByRole('button')).toHaveLength(4);
    width.mockReturnValue(140);
    rerender(<IconActionBar label="Video actions" moreLabel="More" actions={actions()} testId="bar"><span>2 selected</span></IconActionBar>);
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Edit', 'Transcribe', 'More']);
  });

  it('a hovered icon shows its name after a moment; Escape and leaving hide it', () => {
    jest.useFakeTimers();
    bar();
    const edit = screen.getByRole('button', { name: 'Edit' });
    const hover = () => { fireEvent.pointerEnter(edit, { pointerType: 'mouse' }); act(() => { jest.advanceTimersByTime(400); }); };
    expect(screen.queryByRole('tooltip')).toBeNull();
    hover();
    expect(screen.getByRole('tooltip')).toHaveTextContent('Edit');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    hover();
    fireEvent.pointerLeave(edit);
    act(() => { jest.advanceTimersByTime(200); });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('a disabled icon still takes focus, with the reason in its tooltip and description', () => {
    const onSelect = jest.fn();
    bar({ actions: actions(onSelect) });
    const schedule = screen.getByRole('button', { name: 'Schedule' });
    jest.spyOn(schedule, 'matches').mockImplementation((selector) => selector === ':focus-visible');
    act(() => schedule.focus());
    expect(schedule).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent('Select videos first');
    expect(schedule).toHaveAccessibleDescription('Select videos first');
    fireEvent.click(schedule);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('what does not fit is in the More menu, with its label, and works from there', async () => {
    jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(140);
    const onSelect = jest.fn();
    bar({ actions: actions(onSelect) });
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Edit', 'Transcribe', 'More']);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: /Schedule/ })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 5); }); });
    expect(onSelect).toHaveBeenCalledWith('Delete');
  });
});
