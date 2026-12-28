/** Studio's part of collaborations: the field, the tab with its invitation link, the settings, and the uploader's notice. */
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => {
  const { getTranslations } = jest.requireActual('@/lib/i18n');
  return { useLanguage: () => ({ t: getTranslations(mockLang), lang: mockLang, locale: mockLang, isRTL: mockLang === 'ar' }) };
});
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../ChannelsSheet', () => ({ SHEET_CLASS: '' }));
const mockPlayer = jest.fn((_props: Record<string, unknown>) => null);
jest.mock('next/dynamic', () => () => (props: Record<string, unknown>) => mockPlayer(props));
const api = { getCollaborations: jest.fn(), getCollaboration: jest.fn(), answerCollaboration: jest.fn(), getCollaborationPreview: jest.fn(), getPreviewCaptions: jest.fn(), getCollaborationSettings: jest.fn(), saveCollaborationSettings: jest.fn(), getItemCollaborators: jest.fn(), saveItemCollaborators: jest.fn() };
const mockApi = api as Record<string, jest.Mock>;
jest.mock('@/lib/collaborations/api', () => ({
  ...jest.requireActual('@/lib/collaborations/api'),
  ...Object.fromEntries(['getCollaborations', 'getCollaboration', 'answerCollaboration', 'getCollaborationPreview', 'getPreviewCaptions', 'getCollaborationSettings', 'saveCollaborationSettings', 'getItemCollaborators', 'saveItemCollaborators'].map((name) => [name, (...args: unknown[]) => mockApi[name](...args)])),
}));

import { CollaborationError, type Collaboration } from '@/lib/collaborations/api';
import type { CollaboratorRow, RowState } from '@/lib/collaborations/field';
import { useCollaborators } from '@/hooks/useCollaborators';
import { CollaborationsTab } from '../CollaborationsTab';
import { CollaborationSettings } from '../CollaborationSettings';
import { CollaboratorsField } from '../CollaboratorsField';
import { InviteNotice } from '../InviteNotice';

beforeEach(() => {
  jest.clearAllMocks();
  mockLang = 'en';
  URL.revokeObjectURL = jest.fn();
});

const row = (id: string, state: RowState, extra: Partial<CollaboratorRow> = {}): CollaboratorRow => ({ channel: { id, name: `Channel ${id}` }, state, analytics: false, ...extra });
const rowNames = () => screen.getAllByTestId('collab-row').map((one) => within(one).getByText(/^Channel /).textContent);
const openMenu = (name: string) => fireEvent.keyDown(screen.getByRole('button', { name: `Options for ${name}` }), { key: 'Enter' });

describe('the Collaborators field', () => {
  function Field({ rows: first, ...props }: { rows: CollaboratorRow[]; max?: number; disabled?: boolean; kids?: boolean; sharesAnalytics?: boolean }) {
    const [rows, setRows] = useState(first);
    return <CollaboratorsField channelId="own" rows={rows} onChange={setRows} max={10} {...props} />;
  }

  it('gives order, analytics and a menu to open rows only; a closed one can be invited again', () => {
    render(<Field rows={[row('a', 'accepted'), row('b', 'waiting', { link: 'https://x.test/i' }), row('c', 'declined')]} />);
    expect(screen.getAllByTestId('collab-row-menu')).toHaveLength(2);
    expect(screen.getAllByRole('switch')).toHaveLength(2);
    expect(screen.getByTestId('collab-count')).toHaveTextContent('2 of 10');
    fireEvent.click(screen.getByRole('button', { name: 'Invite again' }));
    expect(screen.getAllByTestId('collab-state').map((one) => one.dataset.state)).toEqual(['accepted', 'waiting', 'new']);
    expect(screen.getByTestId('collab-count')).toHaveTextContent('3 of 10');
  });

  it('moves a row, and asks before removing a channel viewers already see', async () => {
    render(<Field rows={[row('a', 'accepted'), row('b', 'waiting')]} />);
    openMenu('Channel b');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    expect(rowNames()).toEqual(['Channel b', 'Channel a']);
    openMenu('Channel a');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    expect(await screen.findByTestId('collab-remove')).toHaveTextContent('Channel a');
    fireEvent.click(within(screen.getByTestId('collab-remove')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(rowNames()).toEqual(['Channel b']));
  });

  it('offers no analytics to share on a recording, which has none', () => {
    render(<Field sharesAnalytics={false} rows={[row('a', 'accepted')]} />);
    expect(screen.getAllByTestId('collab-row-menu')).toHaveLength(1);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('has no search at the limit, and does not invite again past it', () => {
    render(<Field max={1} rows={[row('a', 'accepted'), row('b', 'expired')]} />);
    expect(screen.queryByTestId('collab-search')).toBeNull();
    expect(screen.getByTestId('collab-full')).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: 'Invite again' })).toBeDisabled();
  });

  it('changes nothing while the page saves', () => {
    render(<Field disabled rows={[row('a', 'accepted'), row('b', 'refused')]} />);
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
    expect(screen.getByTestId('collab-row-menu')).toBeDisabled();
  });
});

describe('the list of an edit page', () => {
  const wire = (id: string, state: string) => ({ id: `col-${id}`, channel: { id, name: `Channel ${id}` }, state, analytics: false });
  let collab: ReturnType<typeof useCollaborators>;
  function Page() {
    collab = useCollaborators({ itemId: 'v1', channelId: 'own', enabled: true, lang: 'en' });
    return <p>{collab.status}{collab.dirty ? ' changed' : ''}</p>;
  }

  it('shows what someone else saved meanwhile, and saves on that list next', async () => {
    api.getItemCollaborators.mockResolvedValue({ revision: 'r1', limit: 10, collaborators: [wire('a', 'accepted')] });
    render(<Page />);
    await screen.findByText('ready');
    act(() => collab.setRows([...collab.rows, row('b', 'new')]));
    expect(screen.getByText('ready changed')).toBeInTheDocument();
    api.saveItemCollaborators.mockRejectedValueOnce(new CollaborationError(409, 'changed_elsewhere', { revision: 'r2', limit: 10, collaborators: [wire('c', 'waiting')] }));
    await act(async () => { await expect(collab.save()).rejects.toThrow('changed_elsewhere'); });
    expect(collab.rows.map((one) => one.channel.id)).toEqual(['c']);
    api.saveItemCollaborators.mockResolvedValueOnce({ revision: 'r3', limit: 10, collaborators: [wire('c', 'waiting')], refused: [{ channelId: 'd', code: 'cannot_invite' }] });
    act(() => collab.setRows([...collab.rows, row('d', 'new')]));
    await act(async () => { await expect(collab.save()).resolves.toBe(false); });
    expect(api.saveItemCollaborators.mock.calls[1][2].revision).toBe('r2');
    expect(collab.rows.map((one) => `${one.channel.id}:${one.state}`)).toEqual(['c:waiting', 'd:refused']);
    // The refused row is not something left to save
    expect(screen.getByText('ready')).toBeInTheDocument();
  });
});

describe('Content > Collaborations', () => {
  const item = { id: 'v1', kind: 'video' as const, title: 'Opening night' };
  const invite = (id: string, over: Partial<Collaboration> = {}): Collaboration => ({ id, state: 'waiting', channel: { id: 'own', name: 'Own' }, ownerChannel: { id: 'o', name: 'Owner' }, item: { ...item, title: `Video ${id}` }, analytics: false, canAnswer: true, ...over });
  const page = (items: Collaboration[], cursor: string | null = null) => ({ items, cursor, waiting: items.length });
  const titles = () => screen.getAllByTestId('collaboration').map((one) => within(one).getByRole('heading').textContent);

  it('puts the invitation a link opened on top, once', async () => {
    api.getCollaborations.mockResolvedValue(page([invite('i1'), invite('i2')]));
    api.getCollaboration.mockResolvedValue(invite('i2'));
    render(<CollaborationsTab locale="en" channelId="own" view="invitations" open="i2" />);
    await screen.findAllByTestId('collaboration');
    expect(titles()).toEqual(['Video i2', 'Video i1']);
  });

  it.each([['declined', () => Promise.resolve(invite('i9', { state: 'declined', item: undefined }))], ['gone', () => Promise.reject(new CollaborationError(404, 'not_found'))]])('says that a %s invitation is no longer open, with the list below', async (_name, answer) => {
    api.getCollaborations.mockResolvedValue(page([invite('i1')]));
    api.getCollaboration.mockImplementation(answer);
    render(<CollaborationsTab locale="en" channelId="own" view="invitations" open="i9" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('This invitation is no longer open.');
    expect(titles()).toEqual(['Video i1']);
  });

  it('accepts, and brings the next page when the last row is answered', async () => {
    api.getCollaborations.mockResolvedValueOnce(page([invite('i1')], 'next')).mockResolvedValueOnce(page([invite('i2')]));
    api.answerCollaboration.mockResolvedValue({});
    render(<CollaborationsTab locale="en" channelId="own" view="invitations" />);
    fireEvent.click(await screen.findByTestId('collab-accept'));
    await waitFor(() => expect(titles()).toEqual(['Video i2']));
    expect(api.answerCollaboration).toHaveBeenCalledWith('own', 'i1', 'accept', false);
    expect(api.getCollaborations).toHaveBeenLastCalledWith('own', 'invitations', 'next');
    expect(screen.getByText(/is now named on/)).toHaveTextContent('Video i1');
  });

  it('says why an answer was not taken', async () => {
    api.getCollaborations.mockResolvedValue(page([invite('i1')]));
    api.answerCollaboration.mockRejectedValue(new CollaborationError(409, 'accept_after_live'));
    render(<CollaborationsTab locale="en" channelId="own" view="invitations" />);
    fireEvent.click(await screen.findByTestId('collab-accept'));
    expect(await screen.findByRole('alert')).toHaveTextContent('This stream is live again.');
  });

  it('shows a video that can’t be shown without a title; leaving it needs none', async () => {
    api.getCollaborations.mockResolvedValue(page([invite('i1', { state: 'accepted', item: undefined })]));
    api.answerCollaboration.mockResolvedValue({});
    render(<CollaborationsTab locale="en" channelId="own" view="joined" />);
    expect(await screen.findByTestId('collaboration')).toHaveTextContent('This video can’t be shown at the moment.');
    fireEvent.click(screen.getByTestId('collab-leave'));
    const dialog = await screen.findByTestId('collab-leave-dialog');
    expect(dialog).toHaveTextContent('Your channel’s name comes off the video');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    expect(await screen.findByText('Your channel is no longer on the video.')).toBeInTheDocument();
  });

  it('leads to the analytics of a video that shares them, for those who may see them', async () => {
    const joined = (id: string, over: Partial<Collaboration>) => invite(id, { state: 'accepted', analytics: true, ...over });
    api.getCollaborations.mockResolvedValue(page([joined('i1', {}), joined('i2', { analytics: false }), joined('i3', { canAnswer: false }), joined('i4', { item: undefined }), joined('i5', { item: { ...item, kind: 'stream' } })]));
    render(<CollaborationsTab locale="en" channelId="own" view="joined" />);
    await screen.findAllByTestId('collaboration');
    const links = screen.getAllByTestId('collab-analytics');
    expect(links.map((one) => one.getAttribute('href'))).toEqual(['/en/studio/own/content/collaborations/i1/analytics']);
    expect(links[0]).toHaveAccessibleName(/Analytics.*Video i1/);
  });

  it('opens a recording on its live page, and only shows answers to those who may answer', async () => {
    api.getCollaborations.mockResolvedValue(page([invite('i1', { state: 'accepted', canAnswer: false, item: { ...item, kind: 'stream', id: 's1' } })]));
    render(<CollaborationsTab locale="en" channelId="own" view="joined" />);
    expect(await screen.findByRole('link', { name: 'Opening night' })).toHaveAttribute('href', '/en/live/s1');
    expect(screen.queryByTestId('collab-leave')).toBeNull();
  });

  it('plays the preview with its captions, the page’s language first after the default', async () => {
    api.getCollaborations.mockResolvedValue(page([invite('i1')]));
    api.getCollaborationPreview.mockResolvedValue({ id: 'v1', playUrl: 'https://media.test/v.m3u8', sources: [], captions: [{ language: 'fr', label: 'French', isDefault: false, url: '/fr' }, { language: 'en', label: 'English', isDefault: false, url: '/en' }, { language: 'ar', label: 'Arabic', isDefault: true, url: '/ar' }] });
    api.getPreviewCaptions.mockImplementation(async (_channel: string, url: string) => {
      if (url === '/fr') throw new CollaborationError(500);
      return `blob:${url}`;
    });
    render(<CollaborationsTab locale="en" channelId="own" view="invitations" />);
    fireEvent.click(await screen.findByRole('button', { name: /Watch before you answer/ }));
    await waitFor(() => expect(mockPlayer.mock.lastCall![0].textTracks).toMatchObject([{ srclang: 'ar', src: 'blob:/ar', default: true }, { srclang: 'en', src: 'blob:/en', default: false }]));
  });
});

describe('Settings > Collaborations', () => {
  const settings = { showInTabs: true, whoCanInvite: 'anyone', refusedChannels: [{ id: 'x', name: 'X' }], refusedCursor: 'more' };

  it('shows more refused channels, and saves every change at once', async () => {
    api.getCollaborationSettings.mockResolvedValueOnce(settings).mockResolvedValueOnce({ ...settings, refusedChannels: [{ id: 'y', name: 'Y' }], refusedCursor: null });
    api.saveCollaborationSettings.mockResolvedValue({ ...settings, whoCanInvite: 'nobody', refusedChannels: [], refusedCursor: null });
    render(<CollaborationSettings channelId="own" />);
    expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: /Nobody/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Allow again' })).toHaveLength(2));
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Allow again' })[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(api.saveCollaborationSettings).toHaveBeenCalledWith('own', { whoCanInvite: 'nobody', showInTabs: true, allowChannels: ['y'] });
  });
});

describe('after an upload', () => {
  it('says nothing when all were invited, else where to look, in the page’s language', () => {
    const { rerender } = render(<InviteNotice result={{ videoId: 'v1', channelId: 'own', outcome: 'invited' }} />);
    expect(screen.queryByTestId('collab-invite-notice')).toBeNull();
    mockLang = 'ar';
    rerender(<InviteNotice result={{ videoId: 'v1', channelId: 'own', outcome: 'failed' }} />);
    expect(screen.getByRole('status')).toHaveTextContent('تعذّرت دعوة القنوات');
    expect(screen.getByRole('link')).toHaveAttribute('href', '/ar/studio/own/content/videos/v1/edit');
  });
});
