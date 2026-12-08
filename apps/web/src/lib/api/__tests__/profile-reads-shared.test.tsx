/**
 * #303: a page load mounted the header, ProfileGuard, the settings header and other profile readers,
 * and each called a profile Server Action; Server Actions run one at a time, so ~6 identical reads
 * queued in front of the page's own. They now share one read, and the app's own changes (edit,
 * photo, sign-out, account switch) never leave an old copy behind.
 */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import type { Profile } from '@/interfaces';

const getProfileById = jest.fn();
const getProfileCurrent = jest.fn();
const updateProfileAPI = jest.fn();
const createProfileAPI = jest.fn();
jest.mock('../profiles', () => ({
  getProfileById: (id: string) => getProfileById(id),
  getProfileCurrent: () => getProfileCurrent(),
  updateProfileAPI: (data: unknown) => updateProfileAPI(data),
  createProfileAPI: (data: unknown) => createProfileAPI(data),
  getVideosAccountStatus: jest.fn(async () => ({ banned: false, reason: null, pendingDeletion: false })),
}));
const uploadFileDirect = jest.fn();
jest.mock('../direct-upload', () => ({ uploadFileDirect: (path: string, file: File) => uploadFileDirect(path, file) }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const user = { id: 'u1', email: 'amina@test.local' };
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user, loading: false }) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: { profile: {} }, lang: 'en' }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), usePathname: () => '/en/studio/ch1/customisation/profile' }));
jest.mock('@/components/VideosNotices', () => ({ VideosBannedNotice: () => null, VideosPendingDeletionNotice: () => null }));

import ProfileGuard from '@/components/ProfileGuard';
import { useProfile } from '@/hooks/useProfile';
import { useProfileUpdates } from '@/hooks/useProfileUpdates';
import { fetchProfile, removeProfileImage, updateProfile, updateProfilePhoto, checkProfileExists } from '../profiles-client';
import { invalidateProfile } from '../profile-cache';

const amina = (over: Partial<Profile> = {}): Profile => ({ id: 'u1', email: 'amina@test.local', firstName: 'Amina', lastName: 'Y', ...over });

/** A profile reader like the header / settings header: reads on mount, follows saves */
function HeaderLike({ testId }: { testId: string }) {
  const [profile, setProfile] = React.useState<Profile | null>(null);
  React.useEffect(() => {
    void fetchProfile(user, setProfile);
  }, []);
  useProfileUpdates(user.id, setProfile);
  return <span data-testid={testId}>{profile?.firstName ?? ''}</span>;
}

function HookReader({ testId }: { testId: string }) {
  const { profile } = useProfile(user);
  return <span data-testid={testId}>{profile?.firstName ?? ''}</span>;
}

beforeEach(() => {
  invalidateProfile();
  localStorage.clear();
  for (const fn of [getProfileById, getProfileCurrent, updateProfileAPI, createProfileAPI, uploadFileDirect]) fn.mockReset();
});

it('a page mounting six profile readers and ProfileGuard makes one profile read', async () => {
  let answer!: (p: Profile) => void;
  getProfileById.mockImplementation(() => new Promise<Profile>((resolve) => { answer = resolve; }));
  const view = render(
    <ProfileGuard>
      <HeaderLike testId="nav" />
      <HeaderLike testId="settings-header" />
      <HeaderLike testId="account-row" />
      <HookReader testId="comments" />
      <HookReader testId="community" />
      <HookReader testId="live-chat" />
    </ProfileGuard>
  );
  await waitFor(() => expect(getProfileById).toHaveBeenCalled());
  await act(async () => answer(amina()));
  await waitFor(() => expect(view.getByTestId('live-chat').textContent).toBe('Amina'));
  for (const id of ['nav', 'settings-header', 'account-row', 'comments', 'community']) {
    expect(view.getByTestId(id).textContent).toBe('Amina');
  }
  expect(getProfileById).toHaveBeenCalledTimes(1);
  expect(getProfileCurrent).not.toHaveBeenCalled();
});

it('moving to another page within a minute reads nothing again', async () => {
  getProfileById.mockResolvedValue(amina());
  const first = render(<HeaderLike testId="a" />);
  await waitFor(() => expect(first.getByTestId('a').textContent).toBe('Amina'));
  first.unmount();
  const second = render(<HeaderLike testId="b" />);
  await waitFor(() => expect(second.getByTestId('b').textContent).toBe('Amina'));
  expect(getProfileById).toHaveBeenCalledTimes(1);
});

it('a profile edit shows in every reader at once, with no new read', async () => {
  getProfileById.mockResolvedValue(amina());
  const view = render(<><HeaderLike testId="nav" /><HeaderLike testId="settings-header" /></>);
  await waitFor(() => expect(view.getByTestId('nav').textContent).toBe('Amina'));
  getProfileCurrent.mockResolvedValue(amina());
  updateProfileAPI.mockResolvedValue({ success: true, result: { profile: amina({ firstName: 'Aminah' }) } });
  await act(async () => {
    await updateProfile(amina({ firstName: 'Aminah' }), () => undefined);
  });
  expect(view.getByTestId('nav').textContent).toBe('Aminah');
  expect(view.getByTestId('settings-header').textContent).toBe('Aminah');
  let read: Profile | null = null;
  await fetchProfile(user, (p) => { read = p; });
  expect(read).toMatchObject({ firstName: 'Aminah' });
  expect(getProfileById).toHaveBeenCalledTimes(1);
});

it('a new photo replaces the shared copy; a removed one too', async () => {
  getProfileById.mockResolvedValue(amina({ avatarUrl: 'old.jpg' }));
  await fetchProfile(user, () => undefined);
  uploadFileDirect.mockResolvedValue(amina({ avatarUrl: 'new.jpg' }));
  await updateProfilePhoto(amina(), new File(['x'], 'a.jpg'), () => undefined);
  let read: Profile | null = null;
  await fetchProfile(user, (p) => { read = p; });
  expect(read).toMatchObject({ avatarUrl: 'new.jpg' });
  updateProfileAPI.mockResolvedValue({ result: { profile: amina({ avatarUrl: '' }) } });
  await removeProfileImage('avatar', () => undefined);
  await fetchProfile(user, (p) => { read = p; });
  expect(read).toMatchObject({ avatarUrl: '' });
  expect(getProfileById).toHaveBeenCalledTimes(1);
});

it('an upload answer that is not a whole profile drops the copy instead of keeping the old one', async () => {
  getProfileById.mockResolvedValue(amina({ avatarUrl: 'old.jpg' }));
  await fetchProfile(user, () => undefined);
  uploadFileDirect.mockResolvedValue({ avatarUrl: 'new.jpg' });
  await updateProfilePhoto(amina(), new File(['x'], 'a.jpg'), () => undefined);
  await fetchProfile(user, () => undefined);
  expect(getProfileById).toHaveBeenCalledTimes(2);
});

it('after sign-out or an account switch the profile is read again', async () => {
  getProfileById.mockResolvedValue(amina());
  await fetchProfile(user, () => undefined);
  invalidateProfile(); // what useMultiAccount's logout / logoutAll / switchAccount / removeAccount do
  await fetchProfile(user, () => undefined);
  expect(getProfileById).toHaveBeenCalledTimes(2);
});

it('"no profile yet" is asked again, so a profile created right after is seen', async () => {
  getProfileById.mockResolvedValueOnce(null).mockResolvedValueOnce(amina());
  expect(await checkProfileExists(user as never)).toBe(false);
  expect(await checkProfileExists(user as never)).toBe(true);
});
