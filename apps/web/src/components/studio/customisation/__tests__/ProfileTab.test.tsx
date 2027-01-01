/**
 * Studio → Customisation → Profile is the channel header edited in place (#441's editor):
 * name, @handle and description are edited where they show, every change is a draft
 * until "Save changes" in the unsaved-changes bar (one PUT), a name may be filled in
 * either language, an admin can't change the handle, and the offline-downloads default
 * shows only while its switch is on and is sent only when it changed.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { ProfileTab } from '../ProfileTab';

const getChannel = jest.fn();
const update = jest.fn();
const checkHandle = jest.fn();
jest.mock('@/lib/api/channels', () => ({ getChannelForOwner: (...a: unknown[]) => getChannel(...a) }));
jest.mock('@/lib/api/channel-profile', () => ({
  updateChannelProfile: (...a: unknown[]) => update(...a),
  checkHandleAvailability: (...a: unknown[]) => checkHandle(...a),
}));
jest.mock('@/lib/api/direct-upload', () => ({ uploadFileDirect: jest.fn() }));
let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? AR_TRANSLATIONS : EN_TRANSLATIONS,
    lang: mockLang,
    locale: mockLang,
    isRTL: mockLang === 'ar',
    dir: mockLang === 'ar' ? 'rtl' : 'ltr',
  }),
}));
let mockFeatures: Record<string, boolean> = {};
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: { id: 'u1', channels: [] }, loading: false, reloadChannels: jest.fn() }) }));
jest.mock('@/hooks/useChannelSubscription', () => ({
  useChannelSubscription: () => ({ isSubscribed: false, subscriberCount: 1200, isChecking: false, isUpdating: false, error: null, toggle: jest.fn() }),
}));
jest.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => null }));
jest.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => ({ confirm: jest.fn(async () => true), dialog: null }) }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
jest.mock('next/image', () => ({
  __esModule: true,
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  default: ({ fill: _fill, priority: _priority, unoptimized: _u, ...props }: Record<string, unknown>) => <img {...(props as React.ImgHTMLAttributes<HTMLImageElement>)} />,
}));
jest.mock('@/components/common/AppLink', () => ({
  __esModule: true,
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a>,
}));
jest.mock('@/components/notifications/ChannelBellMenu', () => ({ ChannelBellMenu: () => null, ChannelBellSpace: () => null }));
jest.mock('@/components/Channel/ChannelOwnerActions', () => ({ ChannelOwnerActions: () => null }));
jest.mock('@/components/share/ShareLinkButton', () => ({ ShareLinkButton: () => null }));
jest.mock('@/components/moderation/ReportContentButton', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/ImageCropDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/settings/ChannelTranslationSettings', () => ({ __esModule: true, default: () => null }));

const base = {
  id: 'ch1',
  userId: 'u1',
  name: 'Al-Fajr Circle',
  nameLocalized: { en: 'Al-Fajr Circle' },
  description: 'Daily reminders after Fajr',
  descriptionLocalized: { en: 'Daily reminders after Fajr' },
  handle: 'alfajr.circle',
  links: [],
  contactEmail: 'hello@example.com',
  location: 'Amman',
};

/** Opens a header field in place, types, and keeps it with Enter (a draft only) */
function editInPlace(field: 'channel-name' | 'channel-handle' | 'channel-description', value: string) {
  fireEvent.click(screen.getByTestId(`${field}-edit`));
  const input = screen.getByTestId(`${field}-input`);
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: field === 'channel-description' });
}

const bar = () => screen.getByTestId('unsaved-changes-bar');
const save = () => screen.getByTestId('channel-edit-save');

async function renderTab(role: 'owner' | 'admin' = 'owner') {
  render(<ProfileTab channelId="ch1" role={role} />);
  await screen.findByTestId('studio-profile');
}

describe('ProfileTab: the channel header edited in place', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLang = 'en';
    mockFeatures = {};
    getChannel.mockResolvedValue(base);
    checkHandle.mockImplementation(async (handle: string) => (handle === 'admin' ? { available: false, reason: 'reserved' } : { available: true }));
    update.mockImplementation(async (_id: string, data: Record<string, unknown>) => ({ ok: true, channel: { ...base, ...data } }));
  });

  it('opens in edit mode with the channel name as the h2 under Studio’s h1, and no bar until something changes', async () => {
    await renderTab();
    expect(screen.getByTestId('studio-profile')).toHaveAttribute('data-edit-mode', 'on');
    expect(screen.getByRole('heading', { level: 2, name: 'Al-Fajr Circle' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(screen.getByTestId('channel-handle')).toHaveTextContent('@alfajr.circle');
    expect(screen.getByTestId('channel-avatar-upload-change')).toBeInTheDocument();
    expect(screen.getByTestId('channel-cover-upload-change')).toBeInTheDocument();
    expect(screen.queryByTestId('unsaved-changes-bar')).not.toBeInTheDocument();
    // No second editor: the old side-by-side form fields are gone
    expect(screen.queryByLabelText(/Channel name \(English\)/)).not.toBeInTheDocument();
  });

  it('renames in place, counts the change in the bar, and saves it with one PUT', async () => {
    await renderTab();
    editInPlace('channel-name', 'Al-Fajr Reminders');
    expect(screen.getByRole('heading', { level: 2, name: /Al-Fajr Reminders/ })).toBeInTheDocument();
    expect(within(bar()).getByTestId('unsaved-changes-message')).toHaveTextContent('1 unsaved change');
    expect(update).not.toHaveBeenCalled();

    fireEvent.click(save());
    await waitFor(() => expect(bar()).toHaveAttribute('data-state', 'saved'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe('ch1');
    expect(update.mock.calls[0][1]).toMatchObject({
      name: 'Al-Fajr Reminders',
      nameLocalized: { en: 'Al-Fajr Reminders', ar: '' },
      description: 'Daily reminders after Fajr',
      contactEmail: 'hello@example.com',
      location: 'Amman',
    });
    // An unchanged handle is never sent
    expect(update.mock.calls[0][1]).not.toHaveProperty('handle');
  });

  it('Discard puts the saved values back without saving', async () => {
    await renderTab();
    editInPlace('channel-description', 'Something else');
    expect(bar()).toHaveAttribute('data-state', 'dirty');
    fireEvent.click(screen.getByTestId('unsaved-changes-discard'));
    expect(screen.queryByTestId('unsaved-changes-bar')).not.toBeInTheDocument();
    expect(screen.getByTestId('channel-description')).toHaveTextContent('Daily reminders after Fajr');
    expect(update).not.toHaveBeenCalled();
  });

  it('saves an Arabic-only name: the English name may be emptied once the Arabic one is filled', async () => {
    await renderTab();
    fireEvent.click(screen.getByTestId('edit-language-ar'));
    editInPlace('channel-name', 'حلقة الفجر');
    fireEvent.click(screen.getByTestId('edit-language-en'));
    editInPlace('channel-name', '');
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1]).toMatchObject({ name: 'حلقة الفجر', nameLocalized: { en: '', ar: 'حلقة الفجر' } });
  });

  it('the English name stays required while the Arabic one is empty', async () => {
    await renderTab();
    fireEvent.click(screen.getByTestId('channel-name-edit'));
    const input = screen.getByTestId('channel-name-input');
    fireEvent.change(input, { target: { value: ' ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('channel-name-error')).toHaveTextContent(/Channel name/i);
    expect(screen.queryByTestId('unsaved-changes-bar')).not.toBeInTheDocument();
  });

  it('checks a new handle while typing: a reserved one blocks Done, an available one is saved', async () => {
    await renderTab();
    fireEvent.click(screen.getByTestId('channel-handle-edit'));
    const input = screen.getByTestId('channel-handle-input');
    fireEvent.change(input, { target: { value: 'admin' } });
    await waitFor(() => expect(screen.getByTestId('channel-handle-status')).toHaveTextContent('This handle is reserved'));
    fireEvent.keyDown(input, { key: 'Enter' });
    // Still open: Done is blocked from outside while the handle is unavailable
    expect(screen.getByTestId('channel-handle-input')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'alfajr.daily' } });
    await waitFor(() => expect(screen.getByTestId('channel-handle-status')).toHaveTextContent('@alfajr.daily is available'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('channel-handle')).toHaveTextContent('@alfajr.daily');
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1]).toMatchObject({ handle: 'alfajr.daily' });
  });

  it('a channel admin sees the handle but cannot edit it, and never sends one', async () => {
    await renderTab('admin');
    expect(screen.getByTestId('channel-handle')).toHaveTextContent('@alfajr.circle');
    expect(screen.queryByTestId('channel-handle-edit')).not.toBeInTheDocument();
    editInPlace('channel-name', 'Al-Fajr Reminders');
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][1]).not.toHaveProperty('handle');
  });

  it('edit mode off shows the header as visitors see it', async () => {
    await renderTab();
    fireEvent.click(screen.getByTestId('edit-mode-toggle'));
    expect(screen.getByTestId('studio-profile')).toHaveAttribute('data-edit-mode', 'off');
    expect(screen.queryByTestId('channel-name-edit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('channel-avatar-upload-change')).not.toBeInTheDocument();
  });

  it('shows a load failure with Retry', async () => {
    getChannel.mockRejectedValueOnce(new Error('offline'));
    render(<ProfileTab channelId="ch1" role="owner" />);
    const error = await screen.findByTestId('studio-profile-error');
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('studio-profile');
  });
});

describe('ProfileTab: offline downloads default (E14-S5)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLang = 'en';
    getChannel.mockResolvedValue(base);
    update.mockImplementation(async (_id: string, data: Record<string, unknown>) => ({ ok: true, channel: { ...base, ...data } }));
  });

  it('hides the toggle while offlineDownloads is off and leaves defaultAllowDownloads out of the save', async () => {
    mockFeatures = { offlineDownloads: false };
    await renderTab();
    expect(screen.queryByTestId('channel-edit-downloads')).not.toBeInTheDocument();
    editInPlace('channel-name', 'Al-Fajr Reminders');
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect('defaultAllowDownloads' in update.mock.calls[0][1]).toBe(false);
  });

  it('does not pin defaultAllowDownloads on an unrelated save, and sends it only when toggled', async () => {
    mockFeatures = { offlineDownloads: true };
    await renderTab();
    const checkbox = screen.getByTestId('channel-edit-default-allow-downloads') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    editInPlace('channel-name', 'Al-Fajr Reminders');
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect('defaultAllowDownloads' in update.mock.calls[0][1]).toBe(false);

    fireEvent.click(screen.getByTestId('channel-edit-default-allow-downloads'));
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][1]).toMatchObject({ defaultAllowDownloads: false });
  });

  it('reads defaultAllowDownloads=false and shows Arabic copy with «مرئيات» and no Western digits', async () => {
    mockLang = 'ar';
    mockFeatures = { offlineDownloads: true };
    getChannel.mockResolvedValue({ ...base, defaultAllowDownloads: false });
    await renderTab();
    expect((screen.getByTestId('channel-edit-default-allow-downloads') as HTMLInputElement).checked).toBe(false);
    const box = screen.getByTestId('channel-edit-downloads');
    expect(box.textContent).toContain('مرئيات');
    expect(box.textContent).not.toContain('فيديو');
    expect(box.textContent).not.toMatch(/[0-9]/);
  });
});
