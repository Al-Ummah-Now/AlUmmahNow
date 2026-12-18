/**
 * ProfileHeader (view and in-place editing), the account settings header,
 * and the profile editor's draft model.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { ProfileHeader, type ProfileHeaderEditing } from '../ProfileHeader';
import { AccountSettingsHeader } from '@/components/settings/AccountSettingsHeader';
import { changedProfileFields, profileDraftFrom } from '@/app/[locale]/profile/edit/draft';
import type { Profile } from '@/interfaces';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: EN_TRANSLATIONS, isRTL: false, lang: 'en', locale: 'en', dir: 'ltr' }),
}));
jest.mock('@/hooks/useFeatures', () => ({
  useFeatures: () => ({ ready: true, features: { upload: true, billing: false, channelMove: false } }),
}));
const mockUser = {
  current: null as null | { id?: string; email: string; displayName: string; avatarUrl?: string; channel: { id: string } | null },
};
const mockProfile = { current: null as null | Partial<Profile> };
jest.mock('@/lib/api/profiles-client', () => ({
  fetchProfile: (_user: unknown, set: (p: unknown) => void) => {
    if (mockProfile.current) set(mockProfile.current);
    return Promise.resolve(!!mockProfile.current);
  },
}));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: mockUser.current }) }));
jest.mock('@/components/ImageCropDialog', () => ({
  __esModule: true,
  default: ({ file, onApply }: { file: File | null; onApply: (f: File) => void }) =>
    file ? <button onClick={() => onApply(new File(['c'], 'cropped.jpg'))}>Apply crop</button> : null,
}));

function editing(overrides: Partial<ProfileHeaderEditing> = {}): ProfileHeaderEditing {
  return {
    active: true,
    firstName: 'Maryam',
    lastName: 'Haddad',
    displayName: 'Maryam H.',
    bio: '',
    onChange: jest.fn(),
    onImage: jest.fn(),
    ...overrides,
  };
}

describe('ProfileHeader', () => {
  it('view mode: heading and the page action, nothing editable', () => {
    render(<ProfileHeader heading="Maryam Haddad" action={<button>Edit</button>} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Maryam Haddad' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change profile photo' })).not.toBeInTheDocument();
  });

  it('pending: cover and photo can be changed while the names wait behind a status line', () => {
    render(<ProfileHeader heading="maryam@example.com" editing={editing({ pending: true, toolbar: <div>toolbar</div> })} />);
    expect(screen.getByRole('button', { name: 'Change profile photo' })).toBeInTheDocument();
    expect(screen.getByTestId('profile-header-loading')).toHaveTextContent(EN_TRANSLATIONS.common.loading);
    expect(screen.getByText('toolbar')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-first-name')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-bio')).not.toBeInTheDocument();
  });

  it('no photo (or the stock silhouette): the initial, never the /avatar.png collar mark', () => {
    const { rerender } = render(<ProfileHeader heading="Maryam Haddad" editing={editing({ pending: true })} />);
    expect(screen.getByTestId('profile-avatar-initial')).toHaveTextContent('M');
    expect(screen.queryByTestId('profile-avatar-image')).not.toBeInTheDocument();
    rerender(<ProfileHeader heading="مريم" avatarUrl="/avatar.png" editing={editing()} />);
    expect(screen.getByTestId('profile-avatar-initial')).toHaveTextContent('م');
    expect(screen.queryByRole('button', { name: 'Remove profile photo' })).not.toBeInTheDocument();
    rerender(<ProfileHeader heading="Maryam Haddad" avatarUrl="https://cdn.example/a.jpg" editing={editing()} />);
    expect(screen.getByTestId('profile-avatar-image')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-avatar-initial')).not.toBeInTheDocument();
  });

  it('editing: names, display name, bio, cover and photo are editable in place', () => {
    render(<ProfileHeader heading="Maryam Haddad" coverUrl="https://cdn.example/c.jpg" editing={editing()} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Maryam');
    for (const name of ['Edit First name', 'Edit Last name', 'Edit Display name', 'Edit Bio', 'Change cover photo', 'Change profile photo']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(screen.getByText('Add a short bio')).toBeInTheDocument();
  });

  it('commits a changed last name', () => {
    const e = editing();
    render(<ProfileHeader heading="Maryam Haddad" editing={e} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Last name' }));
    fireEvent.change(screen.getByTestId('profile-last-name-input'), { target: { value: ' Al-Haddad ' } });
    fireEvent.keyDown(screen.getByTestId('profile-last-name-input'), { key: 'Enter' });
    expect(e.onChange).toHaveBeenCalledWith('lastName', 'Al-Haddad');
  });

  it('uploads a new profile photo after the crop', () => {
    const e = editing();
    render(<ProfileHeader heading="Maryam Haddad" editing={e} />);
    fireEvent.change(screen.getByTestId('profile-photo-input'), { target: { files: [new File(['x'], 'a.png')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply crop' }));
    expect(e.onImage).toHaveBeenCalledWith('avatar', expect.any(File));
  });

  it('offers to add a cover when there is none, and keeps the photo square (#300)', () => {
    render(<ProfileHeader heading="Maryam" editing={editing()} />);
    expect(screen.getByRole('button', { name: 'Add a banner' })).toBeInTheDocument();
    expect(screen.getByTestId('profile-avatar-upload').className).toMatch(/aspect-square/);
  });

  it('uses one menu button per existing image instead of separate remove buttons', () => {
    const onRemoveImage = jest.fn();
    render(
      <ProfileHeader
        heading="Maryam"
        avatarUrl="https://cdn.example/a.jpg"
        coverUrl="https://cdn.example/c.jpg"
        editing={editing({ onRemoveImage })}
      />
    );
    expect(screen.queryByTestId('profile-avatar-upload-remove')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-cover-upload-remove')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('profile-avatar-upload-change'));
    expect(screen.getByRole('menuitem', { name: 'Change photo' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('profile-avatar-upload-remove'));
    expect(onRemoveImage).toHaveBeenCalledWith('avatar');

    fireEvent.click(screen.getByTestId('profile-cover-upload-change'));
    expect(screen.getByRole('menuitem', { name: 'Change cover' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('profile-cover-upload-remove'));
    expect(onRemoveImage).toHaveBeenCalledWith('cover');
  });
});

describe('AccountSettingsHeader', () => {
  it('renders nothing when signed out', () => {
    mockUser.current = null;
    const { container } = render(<AccountSettingsHeader current="privacy" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows who is signed in and the account settings tabs (never channel links)', () => {
    mockUser.current = { email: 'm@example.org', displayName: 'Maryam Haddad', channel: { id: 'ch1' } };
    render(<AccountSettingsHeader current="privacy" />);
    expect(screen.getByTestId('account-settings-name')).toHaveTextContent('Maryam Haddad');
    expect(screen.getByText('m@example.org')).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    expect(nav).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Profile' })).toHaveAttribute('href', '/en/profile/edit');
    expect(screen.queryByRole('link', { name: 'Channel' })).not.toBeInTheDocument();
    // View profile stays, on phones too (no `hidden`): its own row under the name there, beside it from sm
    const view = screen.getByTestId('account-settings-view-profile');
    expect(view).toHaveAttribute('href', '/en/profile');
    expect(view.className).not.toMatch(/(^|\s)(\w+:)?hidden(\s|$)/);
    expect(view.parentElement!.className).toMatch(/flex-col/);
    expect(view.parentElement!.className).toMatch(/sm:flex-row/);
  });

  it('names the user from their profile in the page language, like the navigation', async () => {
    mockUser.current = { id: 'u1', email: 'm@example.org', displayName: '', channel: null };
    mockProfile.current = { displayName: 'Maryam H.', displayNameLocalized: { en: 'Maryam Haddad' } };
    render(<AccountSettingsHeader current="account" />);
    await waitFor(() => expect(screen.getByTestId('account-settings-name')).toHaveTextContent('Maryam Haddad'));
    // Name and email wrap rather than cut, isolated in their own direction, with the full value in the title
    expect(screen.getByTestId('account-settings-name')).toHaveAttribute('title', 'Maryam Haddad');
    expect(screen.getByTestId('account-settings-name').className).not.toMatch(/\btruncate\b/);
    const email = screen.getByTestId('account-settings-email');
    expect(email.className).not.toMatch(/\btruncate\b/);
    expect(email.querySelector('bdi[dir="ltr"]')).toHaveTextContent(email.getAttribute('title')!);
    mockProfile.current = null;
  });

  it('on the profile page shows only the tabs (the profile header is the identity)', () => {
    mockUser.current = { id: 'u1', email: 'm@example.org', displayName: 'Maryam', channel: null };
    render(<AccountSettingsHeader current="profile" />);
    expect(screen.queryByTestId('account-settings-name')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('Profile draft', () => {
  const profile = {
    id: 'u',
    email: 'm@example.org',
    firstName: 'Maryam',
    lastName: 'Haddad',
    firstNameLocalized: { ar: 'مريم' },
    displayName: 'Maryam H.',
    bio: '',
    timezone: '',
  } as unknown as Profile;

  it('builds localized drafts with the browser timezone as fallback', () => {
    expect(profileDraftFrom(profile, 'Asia/Amman')).toMatchObject({
      firstNameEn: 'Maryam',
      firstNameAr: 'مريم',
      lastNameAr: '',
      timezone: 'Asia/Amman',
    });
  });

  it('reports changed fields, ignoring surrounding spaces', () => {
    const saved = profileDraftFrom(profile, 'UTC');
    expect(changedProfileFields(saved, { ...saved, firstNameEn: ' Maryam ' })).toEqual([]);
    expect(changedProfileFields(saved, { ...saved, bioAr: 'نبذة', timezone: 'Africa/Cairo' })).toEqual(['bioAr', 'timezone']);
  });
});
