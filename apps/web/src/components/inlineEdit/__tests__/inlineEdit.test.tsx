/**
 * In-place editing primitives: InlineEditField, EditableImage,
 * UnsavedChangesBar and EditModeToggle.
 */
import React, { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { InlineEditField } from '../InlineEditField';
import { EditableImage } from '../EditableImage';
import { UnsavedChangesBar } from '../UnsavedChangesBar';
import { EditModeToggle } from '../EditModeToggle';

let mockPageDir: 'ltr' | 'rtl' = 'ltr';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: EN_TRANSLATIONS, isRTL: mockPageDir === 'rtl', lang: 'en', locale: 'en', dir: mockPageDir }),
}));

const mockUseLeaveGuard = jest.fn((_active: boolean, _message: string) => null);
jest.mock('@/hooks/useLeaveGuard', () => ({
  useLeaveGuard: (active: boolean, message: string) => mockUseLeaveGuard(active, message),
}));

// The crop dialog needs canvas; stand in with a button that "applies" the crop
jest.mock('@/components/ImageCropDialog', () => ({
  __esModule: true,
  default: ({ file, onApply, onCancel }: { file: File | null; onApply: (f: File) => void; onCancel: () => void }) =>
    file ? (
      <div role="dialog">
        <button onClick={() => onApply(new File(['cropped'], 'cropped.jpg', { type: 'image/jpeg' }))}>Apply crop</button>
        <button onClick={onCancel}>Cancel crop</button>
      </div>
    ) : null,
}));

function Field(props: Partial<React.ComponentProps<typeof InlineEditField>> & { initial?: string; onCommitSpy?: jest.Mock }) {
  const { initial = 'Noor Recitations', onCommitSpy, ...rest } = props;
  const [value, setValue] = useState(initial);
  return (
    <InlineEditField
      as="h1"
      label="Channel name"
      editable
      value={value}
      onCommit={(v) => {
        onCommitSpy?.(v);
        setValue(v);
      }}
      testId="name"
      inputTestId="name-input"
      {...rest}
    />
  );
}

describe('InlineEditField', () => {
  afterEach(() => {
    mockPageDir = 'ltr';
  });

  it('shows plain text, without a pencil, when edit mode is off', () => {
    render(<Field editable={false} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Noor Recitations' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Channel name' })).not.toBeInTheDocument();
  });

  it('opens an input in place from the pencil, keeps the change with Enter and returns focus', () => {
    const spy = jest.fn();
    render(<Field onCommitSpy={spy} />);
    const pencil = screen.getByRole('button', { name: 'Edit Channel name' });
    fireEvent.click(pencil);
    const input = screen.getByRole('textbox', { name: 'Channel name' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'Noor Academy' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(spy).toHaveBeenCalledWith('Noor Academy');
    expect(screen.getByRole('heading', { level: 1, name: 'Noor Academy' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Channel name' })).toHaveFocus();
  });

  it('opens when the text itself is clicked', () => {
    render(<Field />);
    fireEvent.click(screen.getByRole('heading', { level: 1 }));
    expect(screen.getByRole('textbox', { name: 'Channel name' })).toBeInTheDocument();
  });

  it('restores the value with Escape and with Cancel', () => {
    const spy = jest.fn();
    render(<Field onCommitSpy={spy} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Channel name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Changed' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.getByRole('heading', { level: 1, name: 'Noor Recitations' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Channel name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Noor Recitations' })).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  it('blocks an empty required value with an inline error', () => {
    const spy = jest.fn();
    render(<Field required onCommitSpy={spy} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Channel name' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Channel name can’t be empty');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(spy).not.toHaveBeenCalled();
  });

  it('runs custom validation and an outside invalid flag', () => {
    const spy = jest.fn();
    const { rerender } = render(<Field validate={(v) => (v.includes('!') ? 'No exclamation marks' : null)} onCommitSpy={spy} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Channel name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hi!' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent('No exclamation marks');

    rerender(<Field invalid status={<span>This handle is taken</span>} onCommitSpy={spy} />);
    expect(screen.getByText('This handle is taken')).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports typing live, applies transform and shows a prefix', () => {
    const live = jest.fn();
    render(<Field initial="noor" as="p" prefix="@" label="Handle" transform={(v) => v.replace(/\s/g, '')} onDraftChange={live} />);
    expect(screen.getByTestId('name')).toHaveTextContent('@noor');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Handle' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Handle' }), { target: { value: 'noor academy' } });
    expect(live).toHaveBeenLastCalledWith('nooracademy');
    expect(screen.getByRole('textbox', { name: 'Handle' })).toHaveValue('nooracademy');
  });

  it('keeps a left-to-right value in one box while its buttons, hint and status follow the page', () => {
    mockPageDir = 'rtl';
    render(<Field initial="noor" as="p" prefix="@" dir="ltr" label="Handle" status={<span>Checking…</span>} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Handle' }));
    const input = screen.getByRole('textbox', { name: 'Handle' });
    // The input sits inside the outlined target with the "@" and carries no box of its own (globals.css)
    expect(input).toHaveClass('inline-edit-input');
    const target = input.closest('[data-editing="true"]');
    expect(target).toHaveAttribute('dir', 'ltr');
    expect(target).toHaveTextContent('@');
    expect(screen.getByRole('button', { name: 'Done' }).parentElement).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText('Checking…').parentElement).toHaveAttribute('dir', 'rtl');
  });

  it('isolates the key names in the keyboard hint', () => {
    render(<Field />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Channel name' }));
    const keys = [...document.querySelectorAll('kbd')];
    expect(keys.map((k) => k.textContent)).toEqual(['Enter', 'Esc']);
    keys.forEach((k) => expect(k).toHaveAttribute('dir', 'ltr'));
    expect(keys[0].parentElement).toHaveTextContent('Enter to finish, Esc to cancel');
  });

  it('uses a textarea for multiline values; Enter adds a line, Ctrl+Enter finishes', () => {
    const spy = jest.fn();
    render(<Field as="p" multiline label="Description" initial="Line one" maxLength={500} onCommitSpy={spy} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Description' }));
    const area = screen.getByRole('textbox', { name: 'Description' });
    expect(area.tagName).toBe('TEXTAREA');
    expect(screen.getByText('8/500')).toBeInTheDocument();
    fireEvent.keyDown(area, { key: 'Enter' });
    expect(spy).not.toHaveBeenCalled();
    fireEvent.change(area, { target: { value: 'Line one\nLine two' } });
    fireEvent.keyDown(area, { key: 'Enter', ctrlKey: true });
    expect(spy).toHaveBeenCalledWith('Line one\nLine two');
  });

  it('shows the empty prompt in edit mode and hides empty values otherwise', () => {
    const { rerender } = render(<Field initial="" as="p" label="Description" emptyText="Add a description" />);
    expect(screen.getByText('Add a description')).toBeInTheDocument();
    rerender(<Field initial="" as="p" label="Description" editable={false} />);
    expect(screen.queryByTestId('name')).not.toBeInTheDocument();
  });

  it('marks a changed value as edited', () => {
    render(<Field dirty />);
    expect(screen.getByTestId('name')).toHaveAttribute('data-dirty', 'true');
    // The word shows on every screen size, not only a dot on phones
    expect(screen.getByText('Edited')).not.toHaveClass('sr-only');
  });

  it('closes an open field when edit mode is turned off', () => {
    const { rerender } = render(<Field />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Channel name' }));
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    rerender(<Field editable={false} />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});

describe('EditableImage', () => {
  it('renders only the image when not editable', () => {
    render(
      <EditableImage kind="cover" editable={false} label="Change banner" onUpload={jest.fn()} testId="banner">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img alt="cover" src="/c.jpg" />
      </EditableImage>
    );
    expect(screen.queryByRole('button', { name: 'Change banner' })).not.toBeInTheDocument();
  });

  it('without an image, opens the file picker directly, crops and uploads', () => {
    const onUpload = jest.fn();
    render(
      <EditableImage kind="cover" editable label="Add a banner" onUpload={onUpload} testId="banner">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img alt="cover" src="/c.jpg" />
      </EditableImage>
    );
    const trigger = screen.getByRole('button', { name: 'Add a banner' });
    expect(trigger).not.toHaveAttribute('aria-haspopup', 'menu');
    const input = screen.getByTestId('banner-input') as HTMLInputElement;
    expect(trigger).toHaveAttribute('for', input.id);
    const clickSpy = jest.spyOn(input, 'click').mockImplementation(() => undefined);
    fireEvent.click(trigger);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();

    const file = new File(['x'], 'banner.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply crop' }));
    expect(onUpload).toHaveBeenCalledTimes(1);
    expect((onUpload.mock.calls[0][0] as File).name).toBe('cropped.jpg');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('with an image, uses one button that opens a Change / Remove menu (no separate trash badge)', () => {
    const onUpload = jest.fn();
    const onRemove = jest.fn();
    render(
      <EditableImage
        kind="avatar"
        editable
        label="Change channel picture"
        changeLabel="Change picture"
        onUpload={onUpload}
        onRemove={onRemove}
        removeLabel="Remove picture"
        testId="avatar"
      >
        <span />
      </EditableImage>
    );

    const trigger = screen.getByRole('button', { name: 'Change channel picture' });
    const input = screen.getByTestId('avatar-input') as HTMLInputElement;
    // Still a label for the file input so pre-hydration clicks open the picker
    expect(trigger.tagName).toBe('LABEL');
    expect(trigger).toHaveAttribute('for', input.id);
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(screen.queryByRole('button', { name: 'Remove picture' })).not.toBeInTheDocument();

    const clickSpy = jest.spyOn(input, 'click').mockImplementation(() => undefined);
    fireEvent.click(trigger);
    expect(clickSpy).not.toHaveBeenCalled();

    const menu = screen.getByTestId('avatar-menu');
    expect(menu).toBeInTheDocument();
    const changeItem = screen.getByRole('menuitem', { name: 'Change picture' });
    const removeItem = screen.getByRole('menuitem', { name: 'Remove picture' });
    expect(changeItem).toBeInTheDocument();
    expect(removeItem).toHaveAttribute('data-variant', 'destructive');

    fireEvent.click(changeItem);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();

    // Open again and pick Remove
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove picture' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('opens the menu from the keyboard, closes on Escape, and returns focus to the button', async () => {
    render(
      <EditableImage
        kind="avatar"
        editable
        label="Change channel picture"
        changeLabel="Change picture"
        onUpload={jest.fn()}
        onRemove={jest.fn()}
        removeLabel="Remove picture"
        testId="avatar"
      >
        <span />
      </EditableImage>
    );

    const trigger = screen.getByRole('button', { name: 'Change channel picture' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const menu = screen.getByTestId('avatar-menu');
    expect(menu).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('avatar-menu')).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('switching directly from one image menu to another keeps the second menu open', async () => {
    render(
      <>
        <EditableImage kind="cover" editable label="Change cover" onUpload={jest.fn()} onRemove={jest.fn()} removeLabel="Remove cover" testId="cover">
          <span />
        </EditableImage>
        <EditableImage kind="avatar" editable label="Change photo" onUpload={jest.fn()} onRemove={jest.fn()} removeLabel="Remove photo" testId="avatar">
          <span />
        </EditableImage>
      </>
    );

    fireEvent.click(screen.getByTestId('avatar-change'));
    expect(screen.getByTestId('avatar-menu')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('avatar-menu'), { key: 'Escape' });
    fireEvent.click(screen.getByTestId('cover-change'));
    expect(screen.getByTestId('cover-menu')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('cover-remove')).toBeInTheDocument());
  });

  it('does not upload when the crop is cancelled, keeps Change clickable while busy, and disables Remove while busy', () => {
    const onUpload = jest.fn();
    const onRemove = jest.fn();
    const { rerender } = render(
      <EditableImage
        kind="avatar"
        editable
        label="Change channel picture"
        changeLabel="Change picture"
        onUpload={onUpload}
        onRemove={onRemove}
        removeLabel="Remove picture"
        testId="avatar"
      >
        <span />
      </EditableImage>
    );
    fireEvent.change(screen.getByTestId('avatar-input'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel crop' }));
    expect(onUpload).not.toHaveBeenCalled();

    rerender(
      <EditableImage
        kind="avatar"
        editable
        uploading
        label="Change channel picture"
        changeLabel="Change picture"
        onUpload={onUpload}
        onRemove={onRemove}
        removeLabel="Remove picture"
        testId="avatar"
      >
        <span />
      </EditableImage>
    );
    const button = screen.getByRole('button', { name: 'Change channel picture' });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-busy', 'true');

    fireEvent.click(button);
    const changeItem = screen.getByRole('menuitem', { name: 'Change picture' });
    const removeItem = screen.getByRole('menuitem', { name: 'Remove picture' });
    expect(changeItem).not.toHaveAttribute('aria-disabled', 'true');
    expect(removeItem).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(removeItem);
    expect(onRemove).not.toHaveBeenCalled();
  });
});

describe('UnsavedChangesBar', () => {
  beforeEach(() => mockUseLeaveGuard.mockClear());

  it('is hidden with nothing to save', () => {
    render(<UnsavedChangesBar count={0} onSave={jest.fn()} onDiscard={jest.fn()} />);
    expect(screen.queryByTestId('unsaved-changes-bar')).not.toBeInTheDocument();
    expect(mockUseLeaveGuard).toHaveBeenLastCalledWith(false, EN_TRANSLATIONS.inlineEdit.leaveWarning);
  });

  it('fill: lines up with its column; otherwise a centred bar, rounded all round above the phone tab bar', () => {
    const { rerender } = render(<UnsavedChangesBar count={1} onSave={jest.fn()} onDiscard={jest.fn()} />);
    const bar = () => screen.getByTestId('unsaved-changes-bar');
    expect(bar().className).toMatch(/\bmax-w-3xl\b/);
    expect(bar().className).toMatch(/\brounded-2xl\b/);
    expect(bar().className).not.toMatch(/rounded-t-2xl|border-b-0/);
    expect(bar().parentElement!.className).toMatch(/lg:px-3/);
    // Page background fills the space under the bar, so no content shows between it and the tab bar
    expect(screen.getByTestId('unsaved-changes-backdrop').className).toMatch(/\bbg-background\b/);
    rerender(<UnsavedChangesBar count={1} fill onSave={jest.fn()} onDiscard={jest.fn()} />);
    expect(bar().className).toMatch(/\bw-full\b/);
    expect(bar().className).not.toMatch(/max-w-3xl|mx-auto/);
    expect(bar().parentElement!.className).not.toMatch(/lg:px-3/);
    expect(bar().parentElement).toHaveAttribute('data-fill', 'true');
  });

  it('counts changes and saves or discards them', () => {
    const onSave = jest.fn();
    const onDiscard = jest.fn();
    const { rerender } = render(<UnsavedChangesBar count={1} onSave={onSave} onDiscard={onDiscard} />);
    expect(screen.getByRole('status')).toHaveTextContent('1 unsaved change');
    // Accent is a pill inset from the edge, not an edge border that bends round the corners
    expect(screen.getByTestId('unsaved-changes-bar')).toHaveAttribute('data-accent', 'true');
    expect(screen.getByTestId('unsaved-changes-bar').className).not.toMatch(/border-s-4/);
    expect(screen.getByTestId('unsaved-changes-accent')).toBeInTheDocument();
    expect(mockUseLeaveGuard).toHaveBeenLastCalledWith(true, EN_TRANSLATIONS.inlineEdit.leaveWarning);
    rerender(<UnsavedChangesBar count={3} onSave={onSave} onDiscard={onDiscard} />);
    expect(screen.getByRole('status')).toHaveTextContent('3 unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onSave).toHaveBeenCalled();
    expect(onDiscard).toHaveBeenCalled();
  });

  it('explains why Save is off, shows saving, saved and error states', () => {
    const { rerender } = render(<UnsavedChangesBar count={2} canSave={false} onSave={jest.fn()} onDiscard={jest.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Fix the highlighted fields to save');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();

    rerender(<UnsavedChangesBar count={2} saving onSave={jest.fn()} onDiscard={jest.fn()} />);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();

    rerender(<UnsavedChangesBar count={0} saved onSave={jest.fn()} onDiscard={jest.fn()} savedAction={<button type="button">View channel</button>} />);
    expect(screen.getByRole('status')).toHaveTextContent('Changes saved');
    expect(screen.getByTestId('unsaved-changes-bar')).not.toHaveAttribute('data-accent');
    expect(screen.getByRole('button', { name: 'View channel' })).toBeInTheDocument();

    rerender(<UnsavedChangesBar count={1} error="Your changes were not saved. Try again." onSave={jest.fn()} onDiscard={jest.fn()} />);
    expect(screen.getByTestId('unsaved-changes-bar')).toHaveAttribute('data-state', 'error');
  });
});

describe('EditModeToggle', () => {
  it('is a switch that reports its state', () => {
    const onChange = jest.fn();
    render(<EditModeToggle on onChange={onChange} />);
    const toggle = screen.getByRole('switch', { name: /Edit mode/ });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});
