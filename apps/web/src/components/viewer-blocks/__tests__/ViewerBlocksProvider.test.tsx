/**
 * Viewer blocks on the web (wiki AUN-VIEWER-BLOCKS): asked first, Undo after, kept on the device signed
 * out and merged into the account at sign-in, the account's list signed in; the channel page's blocked
 * state; Settings › Blocked channels with Unblock; en and ar.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VIEWER_BLOCKS_AR, VIEWER_BLOCKS_EN } from '@al-ummah/shared-types';
import { ViewerBlocksProvider, useViewerBlocks } from '../ViewerBlocksProvider';
import { BlockedChannelGate } from '../BlockedChannelGate';
import { BlockedChannelsSettings } from '../BlockedChannelsSettings';
import UndoToastHost from '@/components/common/UndoToastHost';
import { GUEST_STORAGE_KEY, accountStorageKey } from '@/lib/viewer-blocks/store';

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
  fetchBlocks: jest.fn(),
  mergeBlocks: jest.fn(),
  addBlock: jest.fn(),
  removeBlock: jest.fn(),
};
jest.mock('@/lib/viewer-blocks/api', () => ({
  fetchBlocks: (...a: unknown[]) => api.fetchBlocks(...a),
  mergeBlocks: (...a: unknown[]) => api.mergeBlocks(...a),
  addBlock: (...a: unknown[]) => api.addBlock(...a),
  removeBlock: (...a: unknown[]) => api.removeBlock(...a),
}));

const AT = '2026-12-01T00:00:00.000Z';

/** A tiny feed: what a list shows after the viewer's blocks */
function Feed() {
  const { filter, requestBlock } = useViewerBlocks();
  const videos = [{ id: 'v1', channelId: 'ch-a' }, { id: 'v2', channelId: 'ch-b' }];
  return (
    <div>
      <ul>{filter(videos, (v) => ({ channelId: v.channelId })).map((v) => <li key={v.id} data-testid="feed-item">{v.id}</li>)}</ul>
      <button type="button" onClick={() => void requestBlock({ kind: 'channel', id: 'ch-a', name: 'Channel A' })}>block a</button>
    </div>
  );
}

const items = () => screen.queryAllByTestId('feed-item').map((el) => el.textContent);

function show(ui: React.ReactNode) {
  return render(<ViewerBlocksProvider>{ui}<UndoToastHost /></ViewerBlocksProvider>);
}

async function confirmBlock() {
  fireEvent.click(await screen.findByTestId('block-confirm-confirm'));
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockAuth.user = null;
  mockLang.lang = 'en';
  api.fetchBlocks.mockResolvedValue([]);
  api.mergeBlocks.mockResolvedValue([]);
  api.addBlock.mockResolvedValue({ ok: true });
  api.removeBlock.mockResolvedValue(true);
});

describe('ViewerBlocksProvider', () => {
  it('signed out: asks first, hides the channel, keeps it on the device, and Undo brings it back', async () => {
    show(<Feed />);
    expect(items()).toEqual(['v1', 'v2']);
    fireEvent.click(screen.getByText('block a'));
    expect(await screen.findByText('Block Channel A?')).toBeInTheDocument();
    expect(screen.getByText(VIEWER_BLOCKS_EN.confirmChannelBody)).toBeInTheDocument();
    await confirmBlock();
    await waitFor(() => expect(items()).toEqual(['v2']));
    expect(api.addBlock).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(GUEST_STORAGE_KEY)!)).toEqual([expect.objectContaining({ kind: 'channel', id: 'ch-a', name: 'Channel A' })]);
    expect(screen.getByTestId('block-toast')).toHaveTextContent('Channel blocked');

    await act(async () => { fireEvent.click(screen.getByTestId('block-toast-undo')); });
    await waitFor(() => expect(items()).toEqual(['v1', 'v2']));
    expect(window.localStorage.getItem(GUEST_STORAGE_KEY)).toBeNull();
  });

  it('cancelling the dialog blocks nothing', async () => {
    show(<Feed />);
    fireEvent.click(screen.getByText('block a'));
    fireEvent.click(await screen.findByTestId('block-confirm-cancel'));
    await waitFor(() => expect(screen.queryByText('Block Channel A?')).toBeNull());
    expect(items()).toEqual(['v1', 'v2']);
  });

  it('signed in: saves to the account, and puts the channel back when the account refuses', async () => {
    mockAuth.user = { id: 'me' };
    show(<Feed />);
    await waitFor(() => expect(api.fetchBlocks).toHaveBeenCalled());
    fireEvent.click(screen.getByText('block a'));
    await confirmBlock();
    await waitFor(() => expect(api.addBlock).toHaveBeenCalledWith('channel', 'ch-a'));
    expect(items()).toEqual(['v2']);
    expect(JSON.parse(window.localStorage.getItem(accountStorageKey('me'))!)[0].id).toBe('ch-a');

    await act(async () => { fireEvent.click(screen.getByTestId('block-toast-undo')); });
    await waitFor(() => expect(api.removeBlock).toHaveBeenCalledWith('channel', 'ch-a'));

    api.addBlock.mockResolvedValueOnce({ ok: false, error: 'limit' });
    fireEvent.click(screen.getByText('block a'));
    await confirmBlock();
    await waitFor(() => expect(screen.getByTestId('block-toast')).toHaveTextContent(VIEWER_BLOCKS_EN.limitReached));
    expect(items()).toEqual(['v1', 'v2']);
  });

  it('at sign-in, merges the list kept on this device into the account and clears the device copy', async () => {
    window.localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify([{ kind: 'channel', id: 'ch-a', name: 'Channel A', blockedAt: AT }]));
    api.mergeBlocks.mockResolvedValue([{ kind: 'channel', id: 'ch-a', blockedAt: AT }, { kind: 'user', id: 'u9', blockedAt: AT }]);
    mockAuth.user = { id: 'me' };
    show(<Feed />);
    await waitFor(() => expect(api.mergeBlocks).toHaveBeenCalledWith([expect.objectContaining({ kind: 'channel', id: 'ch-a' })]));
    await waitFor(() => expect(window.localStorage.getItem(GUEST_STORAGE_KEY)).toBeNull());
    expect(items()).toEqual(['v2']);
    // The name the device knew is kept for Settings
    expect(JSON.parse(window.localStorage.getItem(accountStorageKey('me'))!)[0]).toEqual(expect.objectContaining({ id: 'ch-a', name: 'Channel A' }));
  });

  it('signed in, hides at once what this device cached for the account before the list is read again', async () => {
    window.localStorage.setItem(accountStorageKey('me'), JSON.stringify([{ kind: 'channel', id: 'ch-a', blockedAt: AT }]));
    api.fetchBlocks.mockReturnValue(new Promise(() => undefined));
    mockAuth.user = { id: 'me' };
    show(<Feed />);
    await waitFor(() => expect(items()).toEqual(['v2']));
  });
});

describe('BlockedChannelGate', () => {
  it.each([
    ['en', VIEWER_BLOCKS_EN],
    ['ar', VIEWER_BLOCKS_AR],
  ] as const)('shows “You blocked this channel” with Unblock instead of the content (%s)', async (lang, copy) => {
    mockLang.lang = lang;
    window.localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify([{ kind: 'channel', id: 'ch-a', name: 'Channel A', blockedAt: AT }]));
    show(<BlockedChannelGate channelId="ch-a" name="Channel A"><p>channel videos</p></BlockedChannelGate>);
    expect(await screen.findByTestId('channel-blocked')).toHaveTextContent(copy.channelPageTitle);
    expect(screen.queryByText('channel videos')).toBeNull();
    fireEvent.click(screen.getByTestId('channel-unblock'));
    expect(await screen.findByText('channel videos')).toBeInTheDocument();
    expect(screen.getByTestId('block-toast')).toHaveTextContent(copy.unblocked.replace('{name}', 'Channel A'));
  });
});

describe('Settings › Blocked channels', () => {
  it('signed in: lists the account’s blocks with names, and Unblock takes one off', async () => {
    mockAuth.user = { id: 'me' };
    const list = [{ kind: 'channel', id: 'ch-a', blockedAt: AT }, { kind: 'user', id: 'u9', blockedAt: AT }];
    api.fetchBlocks.mockImplementation(async (opts?: { details?: boolean }) => (opts?.details
      ? [{ ...list[0], name: 'Channel A', avatarUrl: 'https://images.example.test/a.jpg' }, { ...list[1], name: 'Some Person' }]
      : list));
    show(<BlockedChannelsSettings />);
    await waitFor(() => expect(screen.getAllByTestId('blocked-channel')).toHaveLength(2));
    expect(screen.getByText('Channel A')).toBeInTheDocument();
    expect(screen.getByText('Some Person')).toBeInTheDocument();
    expect(screen.getByText(VIEWER_BLOCKS_EN.kindPerson)).toBeInTheDocument();
    expect(screen.queryByTestId('blocked-channels-device-note')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Unblock Channel A' }));
    await waitFor(() => expect(screen.getAllByTestId('blocked-channel')).toHaveLength(1));
    expect(api.removeBlock).toHaveBeenCalledWith('channel', 'ch-a');
  });

  it('signed out (ar): the device’s list, saying it is on this device only, and the empty state', async () => {
    mockLang.lang = 'ar';
    show(<BlockedChannelsSettings />);
    expect(await screen.findByTestId('blocked-channels-empty')).toHaveTextContent(VIEWER_BLOCKS_AR.settingsEmpty);
    expect(screen.getByTestId('blocked-channels-device-note')).toHaveTextContent(VIEWER_BLOCKS_AR.signedOutNote);
    expect(api.fetchBlocks).not.toHaveBeenCalled();
  });
});

describe('Arabic copy', () => {
  it('uses «مرئي», the Arabic comma, and no Latin letters or ASCII digits outside placeholders', () => {
    for (const [key, text] of Object.entries(VIEWER_BLOCKS_AR)) {
      const bare = text.replace(/\{\w+\}/g, '');
      expect([key, /[A-Za-z0-9]/.test(bare)]).toEqual([key, false]);
      expect([key, /فيديو/.test(text)]).toEqual([key, false]);
      expect([key, bare.includes(',')]).toEqual([key, false]);
    }
  });
});
