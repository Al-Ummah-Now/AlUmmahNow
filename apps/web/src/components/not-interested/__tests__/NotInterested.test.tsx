/**
 * "Not interested" on the web (Epic 29.11, #372): offered only where videos are suggested, hides the video at
 * once with Undo, kept on the device signed out and merged into the account at sign-in, the account's list
 * signed in; Settings › Not interested brings a video back; en and ar.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import UndoToastHost from '@/components/common/UndoToastHost';
import { MultiAccountContext } from '@/hooks/multiAccountContext';
import { VideoCardMenu } from '@/components/library/VideoCardMenu';
import { readDeviceList, writeDeviceList } from '@/lib/not-interested/device';
import { NotInterestedProvider, SuggestionSurface, useSuggestions } from '../NotInterestedProvider';
import { NotInterestedSettings } from '../NotInterestedSettings';

const mockAuth: { user: { id: string } | null } = { user: null };
const mockLang = { lang: 'en' as 'en' | 'ar' };
jest.mock('@/components/AuthProvider/authContext', () => ({ useOptionalAuth: () => mockAuth, useAuth: () => mockAuth }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const ar = mockLang.lang === 'ar';
    return {
      t: ar
        ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
        : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang.lang,
      locale: mockLang.lang,
      dir: ar ? 'rtl' : 'ltr',
      isRTL: ar,
    };
  },
}));
jest.mock('@/hooks/useTextDirection', () => ({ useTextDirection: () => (mockLang.lang === 'ar' ? 'rtl' : 'ltr') }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), debug: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
const api = {
  addToAccount: jest.fn(),
  removeFromAccount: jest.fn(),
  mergeIntoAccount: jest.fn(),
  fetchAccountList: jest.fn(),
  fetchDeviceVideos: jest.fn(),
};
jest.mock('@/lib/not-interested/api', () => ({
  addToAccount: (...a: unknown[]) => api.addToAccount(...a),
  removeFromAccount: (...a: unknown[]) => api.removeFromAccount(...a),
  mergeIntoAccount: (...a: unknown[]) => api.mergeIntoAccount(...a),
  fetchAccountList: (...a: unknown[]) => api.fetchAccountList(...a),
  fetchDeviceVideos: (...a: unknown[]) => api.fetchDeviceVideos(...a),
}));

const A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

function Feed() {
  const { filter } = useSuggestions();
  return (
    <ul>
      {filter([{ id: A }, { id: B }]).map((v) => (
        <li key={v.id} data-testid="feed-item" data-id={v.id}>
          <VideoCardMenu videoId={v.id} title="Friday reminder" channel={{ id: 'ch-1', name: 'Channel', ownerId: 'owner-1' }} />
        </li>
      ))}
    </ul>
  );
}

const ids = () => screen.queryAllByTestId('feed-item').map((el) => el.dataset.id);
const tree = (ui: React.ReactNode) => <NotInterestedProvider>{ui}<UndoToastHost /></NotInterestedProvider>;
const home = <SuggestionSurface><Feed /></SuggestionSurface>;

async function openMenu(videoId: string) {
  const item = screen.getAllByTestId('feed-item').find((el) => el.dataset.id === videoId)!;
  const trigger = item.querySelector('button')!;
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
}

async function mark(videoId: string) {
  await openMenu(videoId);
  await act(async () => { fireEvent.click(await screen.findByTestId('video-card-not-interested')); });
}

beforeEach(() => {
  jest.clearAllMocks();
  writeDeviceList([]);
  mockAuth.user = null;
  mockLang.lang = 'en';
  api.addToAccount.mockResolvedValue(true);
  api.removeFromAccount.mockResolvedValue(true);
  api.mergeIntoAccount.mockResolvedValue(true);
});

describe('marking a video', () => {
  it.each([
    ['en', 'Not interested', 'Undo'],
    ['ar', 'لا يهمني', 'تراجع'],
  ] as const)('signed out: hides it, keeps it on the device and Undo brings it back (%s)', async (lang, label, undo) => {
    mockLang.lang = lang;
    render(tree(home));
    await openMenu(A);
    expect(await screen.findByTestId('video-card-not-interested')).toHaveTextContent(label);
    await act(async () => { fireEvent.click(screen.getByTestId('video-card-not-interested')); });
    expect(ids()).toEqual([B]);
    expect(readDeviceList()).toEqual([A]);
    expect(document.cookie).toContain('aun_ni=');
    expect(api.addToAccount).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: undo })); });
    expect(ids()).toEqual([A, B]);
    expect(readDeviceList()).toEqual([]);
  });

  it('signed out: still hidden after the page is opened again', async () => {
    writeDeviceList([A]);
    render(tree(home));
    await waitFor(() => expect(ids()).toEqual([B]));
  });

  it('signed in: saved on the account, nothing on the device; Undo removes it there', async () => {
    mockAuth.user = { id: 'u1' };
    render(tree(home));
    await mark(A);
    expect(api.addToAccount).toHaveBeenCalledWith(A);
    expect(ids()).toEqual([B]);
    expect(readDeviceList()).toEqual([]);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Undo' })); });
    expect(api.removeFromAccount).toHaveBeenCalledWith(A);
    expect(ids()).toEqual([A, B]);
  });

  it.each([['ch-1', false], ['ch-2', true]])('on a video someone else uploaded, a viewer who runs %s is offered Block and Not interested: %s', async (id, offered) => {
    mockAuth.user = { id: 'u1' };
    render(<MultiAccountContext.Provider value={{ user: { id: 'u1', channels: [{ id }] } } as never}>{tree(home)}</MultiAccountContext.Provider>);
    await openMenu(A);
    expect(await screen.findByText('Save to Watch later')).toBeInTheDocument();
    expect(!!screen.queryByTestId('video-card-not-interested')).toBe(offered);
    expect(!!screen.queryByText(/block/i)).toBe(offered);
  });

  it('signed in: shows the video again and says so when it could not be saved', async () => {
    mockAuth.user = { id: 'u1' };
    api.addToAccount.mockResolvedValue(false);
    render(tree(home));
    await mark(A);
    expect(ids()).toEqual([A, B]);
    expect(await screen.findByTestId('not-interested-toast')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('signed in: a failed Undo keeps it hidden', async () => {
    mockAuth.user = { id: 'u1' };
    api.removeFromAccount.mockResolvedValue(false);
    render(tree(home));
    await mark(A);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Undo' })); });
    expect(ids()).toEqual([B]);
  });
});

describe('where it applies', () => {
  it('outside a suggestion list nothing is hidden and the menu does not offer it', async () => {
    writeDeviceList([A]);
    render(tree(<Feed />));
    expect(ids()).toEqual([A, B]);
    await openMenu(A);
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(screen.queryByTestId('video-card-not-interested')).not.toBeInTheDocument();
  });

  it("is not offered for the viewer's own video", async () => {
    mockAuth.user = { id: 'owner-1' };
    render(tree(home));
    await openMenu(A);
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(screen.queryByTestId('video-card-not-interested')).not.toBeInTheDocument();
  });
});

describe('sign-in', () => {
  it("merges the device's list into the account and clears it", async () => {
    writeDeviceList([A]);
    mockAuth.user = { id: 'u1' };
    render(tree(home));
    await waitFor(() => expect(api.mergeIntoAccount).toHaveBeenCalledWith([A]));
    await waitFor(() => expect(readDeviceList()).toEqual([]));
    expect(ids()).toEqual([B]);
  });

  it('keeps the list when the merge fails, to try again', async () => {
    api.mergeIntoAccount.mockResolvedValue(false);
    writeDeviceList([A]);
    mockAuth.user = { id: 'u1' };
    await act(async () => { render(tree(home)); });
    expect(readDeviceList()).toEqual([A]);
  });
});

describe('Settings › Not interested', () => {
  const video = { id: A, title: 'Friday reminder', channelId: 'ch-1', channelName: 'Channel' };

  it("lists the account's videos and suggests one again", async () => {
    mockAuth.user = { id: 'u1' };
    api.fetchAccountList.mockResolvedValue([{ id: A, video }, { id: B, video: null }]);
    render(tree(<NotInterestedSettings />));
    expect(await screen.findAllByTestId('not-interested-video')).toHaveLength(2);
    expect(screen.getByText('Friday reminder')).toBeInTheDocument();
    expect(screen.queryByTestId('not-interested-device-note')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getAllByTestId('not-interested-show-again')[0]!); });
    expect(api.removeFromAccount).toHaveBeenCalledWith(A);
    expect(screen.getAllByTestId('not-interested-video')).toHaveLength(1);
  });

  it("signed out: this device's list, saying so; a failed read offers a retry", async () => {
    writeDeviceList([A]);
    api.fetchDeviceVideos.mockResolvedValueOnce(null).mockResolvedValueOnce([{ id: A, video }]);
    render(tree(<NotInterestedSettings />));
    expect(screen.getByTestId('not-interested-device-note')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('not-interested-video')).toHaveAttribute('data-id', A);
    expect(api.fetchDeviceVideos).toHaveBeenLastCalledWith([A]);
  });

  it('is empty without a request when a device has no list', async () => {
    render(tree(<NotInterestedSettings />));
    expect(await screen.findByTestId('not-interested-empty')).toBeInTheDocument();
    expect(api.fetchDeviceVideos).not.toHaveBeenCalled();
  });
});
