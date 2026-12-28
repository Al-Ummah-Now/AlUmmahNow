/**
 * /upgrade (wiki AUN-TIER-REQUESTS): the beta notice, the cards with the
 * current tier lit, the request dialog (checks, Turnstile, refusals) and the
 * request's status, in en and ar.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PublicTier, TierRequest, UpgradeOverview } from '@al-ummah/shared-types';
import { UpgradePage } from '../UpgradePage';

let mockLang: 'en' | 'ar' = 'en';
let mockUser: { id: string; name?: string } | null = null;
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: mockUser }) }));
let mockProfile: Record<string, unknown> | null = null;
jest.mock('@/hooks/useProfile', () => ({ useProfile: () => ({ profile: mockProfile, isLoading: false, error: null }) }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/actions', () => ({ login: jest.fn() }));
jest.mock('@/theme/upgrade.css', () => ({}), { virtual: true });
jest.mock('@/components/NotFoundPage', () => ({ __esModule: true, default: () => <div data-testid="not-found-page" /> }));
const refreshCreatorAccess = jest.fn();
jest.mock('@/hooks/useCreatorAccess', () => ({ refreshCreatorAccess: () => refreshCreatorAccess() }));
const ensureHuman = jest.fn();
jest.mock('@/hooks/useHumanCheck', () => ({ useHumanCheck: () => ({ ensureHuman, checking: false }) }));
const fetchBillingPlans = jest.fn(async () => ({ ok: false, status: 503 }));
jest.mock('@/lib/api/billing-client', () => ({ ...jest.requireActual('@/lib/api/billing-client'), fetchBillingPlans: () => fetchBillingPlans() }));
const fetchUpgradeOverview = jest.fn();
const submitTierRequest = jest.fn();
const withdrawTierRequest = jest.fn();
const fetchMyTierRequests = jest.fn();
jest.mock('@/lib/api/tier-requests-client', () => ({
  fetchMyTierRequests: (...a: unknown[]) => fetchMyTierRequests(...a),
  fetchUpgradeOverview: () => fetchUpgradeOverview(),
  submitTierRequest: (...a: unknown[]) => submitTierRequest(...a),
  withdrawTierRequest: (...a: unknown[]) => withdrawTierRequest(...a),
}));

const base = { description: null, descriptionAr: null, unlimited: false, pages: false, maxChannels: 1, captionMinutesMonth: 0, uploadsPerDay: 50, requestable: true };
const tiers: PublicTier[] = [
  { ...base, id: 'member', name: 'Free', nameAr: 'مجاني', uploads: false, channels: false, requestable: false },
  { ...base, id: 'creator', name: 'Creator', nameAr: 'صانع محتوى', uploads: true, channels: true, maxChannels: 3, uploadsPerDay: 2000, captionMinutesMonth: 120 },
];
const request = (over: Partial<TierRequest>): TierRequest =>
  ({ id: 'tr_1', tierId: 'creator', tierName: 'Creator', status: 'pending', createdAt: '2026-11-14T15:00:00.000Z', decidedAt: null, declineReason: null, ...over }) as TierRequest;
const overview = (over: Partial<UpgradeOverview> = {}) => ({ ok: true, status: 200, result: { mode: 'request', tiers, currentTierId: 'member', request: null, turnstileSiteKey: null, ...over } });

describe('Upgrade page', () => {
  beforeEach(() => {
    mockLang = 'en';
    mockUser = { id: 'u1', name: 'Yusuf' };
    mockProfile = { id: 'u1', displayName: 'Yusuf Ali', email: 'yusuf@example.org' };
    jest.clearAllMocks();
    fetchMyTierRequests.mockResolvedValue({ ok: true, status: 200, result: { items: [], next: null } });
  });

  it('shows the beta notice, every tier with no price, and lights the current one', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview());
    render(<UpgradePage locale="en" />);
    expect(await screen.findByTestId('upgrade-beta-notice')).toHaveTextContent('Paid subscriptions will open in the future');
    const member = await screen.findByTestId('tier-card-member');
    expect(member).toHaveAttribute('data-state', 'current');
    expect(member).toHaveAttribute('aria-current', 'true');
    expect(within(member).getByTestId('tier-member-current')).toHaveTextContent('Your current tier');
    expect(screen.getByTestId('tier-creator-request')).toBeEnabled();
    expect(screen.getByTestId('tier-creator-uploads')).toHaveTextContent('Upload up to 2,000 videos a day');
    expect(screen.getByTestId('upgrade-tiers').textContent).not.toMatch(/\$|€|£|\/mo/);
  });

  it("request mode ignores plans: even with plans loaded, no Pay without a provider being on", async () => {
    fetchUpgradeOverview.mockResolvedValue(overview({ mode: 'request' }));
    fetchBillingPlans.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { providers: [], offers: [{ tierId: 'creator', prices: [{ period: 'month', currency: 'USD', amount: 500, providers: ['fake'] }] }], pricesIncludeTax: false, taxRatePercent: null },
    } as never);
    render(<UpgradePage locale="en" />);
    expect(await screen.findByTestId('tier-creator-request')).toBeEnabled();
    expect(screen.queryByTestId('tier-creator-pay')).toBeNull();
  });

  it("requests off and no provider ('closed'): the API answers 404 feature_off and the page is the site's 404 (an off feature vanishes, owner 2026-11-19); in en and ar", async () => {
    fetchUpgradeOverview.mockResolvedValue({ ok: false, status: 404, code: 'feature_off' });
    const { unmount } = render(<UpgradePage locale="en" />);
    expect(await screen.findByTestId('not-found-page')).toBeInTheDocument();
    expect(screen.queryByTestId('upgrade-page')).toBeNull();
    expect(screen.queryByTestId('upgrade-error')).toBeNull();
    unmount();
    mockLang = 'ar';
    render(<UpgradePage locale="ar" />);
    expect(await screen.findByTestId('not-found-page')).toBeInTheDocument();
    expect(screen.queryByTestId('upgrade-page')).toBeNull();
  });

  it("a provider enabled ('pay'): prices and Pay on the tiers that sell; no request form and no beta notice", async () => {
    fetchUpgradeOverview.mockResolvedValue(overview({ mode: 'pay' }));
    fetchBillingPlans.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { providers: [{ id: 'fake', name: 'Test provider', mode: 'test' }], offers: [{ tierId: 'creator', prices: [{ period: 'month', currency: 'USD', amount: 500, providers: ['fake'] }] }], pricesIncludeTax: false, taxRatePercent: null },
    } as never);
    render(<UpgradePage locale="en" />);
    expect(await screen.findByTestId('tier-creator-pay')).toBeInTheDocument();
    expect(screen.getByTestId('upgrade-page')).toHaveAttribute('data-mode', 'pay');
    expect(screen.queryByTestId('tier-creator-request')).toBeNull();
    expect(screen.queryByTestId('upgrade-beta-notice')).toBeNull();
    expect(screen.queryByTestId('upgrade-unavailable')).toBeNull();
  });

  it('request wording: the card button says "Request" and is named "Request tier: …"; the dialog is headed "Request tier" (en, ar)', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview());
    const { unmount } = render(<UpgradePage locale="en" />);
    const button = await screen.findByTestId('tier-creator-request');
    expect(button).toHaveTextContent(/^Request$/);
    expect(button).toHaveAccessibleName('Request tier: Creator');
    expect(document.body.textContent).not.toMatch(/Request Creator|Request access/);
    fireEvent.click(button);
    expect(await screen.findByRole('heading', { name: 'Request tier' })).toBeInTheDocument();
    expect(screen.getByTestId('tier-request-dialog-tier')).toHaveTextContent('Tier: Creator');
    unmount();
    mockLang = 'ar';
    render(<UpgradePage locale="ar" />);
    const ar = await screen.findByTestId('tier-creator-request');
    expect(ar).toHaveTextContent(/^اطلب$/);
    expect(ar).toHaveAccessibleName('اطلب فئة: صانع محتوى');
  });

  it('lights the default tier as the current one, with no "default" marker (owner, 2026-11-15)', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview({ currentTierId: 'creator', currentIsDefault: true }));
    render(<UpgradePage locale="en" />);
    const pill = await screen.findByTestId('tier-creator-current');
    expect(pill).toHaveTextContent(/^Your current tier$/);
    expect(screen.getByTestId('tier-card-creator')).toHaveAttribute('data-state', 'current');
  });

  it('a user on the shipped default sees the Free card lit as their current tier', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview({ currentTierId: 'member', currentIsDefault: true }));
    render(<UpgradePage locale="en" />);
    const card = await screen.findByTestId('tier-card-member');
    expect(card).toHaveAttribute('data-state', 'current');
    expect(within(card).getByTestId('tier-member-current')).toHaveTextContent(/^Your current tier$/);
  });

  it('asks signed-out visitors to sign in on every card', async () => {
    mockUser = null;
    fetchUpgradeOverview.mockResolvedValue(overview({ currentTierId: null }));
    render(<UpgradePage locale="en" />);
    expect(await screen.findByTestId('tier-creator-sign-in')).toBeInTheDocument();
    expect(screen.getByTestId('tier-member-sign-in')).toBeInTheDocument();
    expect(screen.queryByTestId('tier-creator-request')).toBeNull();
  });

  it('checks the form, passes Turnstile and files the request', async () => {
    fetchUpgradeOverview.mockResolvedValueOnce(overview({ turnstileSiteKey: 'site-key' }));
    fetchUpgradeOverview.mockResolvedValueOnce(overview({ request: request({}) }));
    ensureHuman.mockResolvedValue({ ok: true, token: 'tok' });
    submitTierRequest.mockResolvedValue({ ok: true, status: 201, result: { request: request({}) } });
    render(<UpgradePage locale="en" />);
    fireEvent.click(await screen.findByTestId('tier-creator-request'));
    const dialog = await screen.findByTestId('tier-request-dialog');
    // Prefilled from the profile (display name), editable
    expect(screen.getByTestId('tier-request-name')).toHaveValue('Yusuf Ali');
    fireEvent.click(within(dialog).getByTestId('tier-request-submit'));
    expect(await within(dialog).findByText('Write at least 20 characters')).toBeInTheDocument();
    expect(screen.getByTestId('tier-request-about')).toHaveAttribute('aria-invalid', 'true');
    expect(submitTierRequest).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('tier-request-about'), { target: { value: '  I record the Friday khutbah at our masjid.  ' } });
    fireEvent.click(within(dialog).getByTestId('tier-request-submit'));
    await waitFor(() => expect(submitTierRequest).toHaveBeenCalledWith({ tierId: 'creator', name: 'Yusuf Ali', about: 'I record the Friday khutbah at our masjid.' }, 'tok'));
    expect(ensureHuman).toHaveBeenCalledWith('tier_request', 'site-key');
    expect(await screen.findByTestId('tier-request-status')).toHaveAttribute('data-status', 'pending');
    expect(screen.queryByTestId('tier-request-dialog')).toBeNull();
    expect(screen.getByTestId('tier-creator-requested')).toBeInTheDocument();
    expect(screen.getByTestId('upgrade-notice')).not.toBeEmptyDOMElement();
  });

  it('keeps what the form said when the profile loads after Send', async () => {
    mockProfile = null;
    mockUser = { id: 'u1' };
    fetchUpgradeOverview.mockResolvedValue(overview());
    const page = render(<UpgradePage locale="en" />);
    fireEvent.click(await screen.findByTestId('tier-creator-request'));
    fireEvent.change(screen.getByTestId('tier-request-about'), { target: { value: 'short' } });
    fireEvent.click(screen.getByTestId('tier-request-submit'));
    expect(screen.getByTestId('tier-request-about')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('tier-request-name')).toHaveAttribute('aria-invalid', 'true');

    mockProfile = { id: 'u1', displayName: 'Yusuf Ali', email: 'yusuf@example.org' };
    page.rerender(<UpgradePage locale="en" />);
    // The name is now filled in, so only that complaint goes
    expect(screen.getByTestId('tier-request-name')).toHaveValue('Yusuf Ali');
    expect(screen.getByTestId('tier-request-name')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByTestId('tier-request-about')).toHaveAttribute('aria-invalid', 'true');
    expect(submitTierRequest).not.toHaveBeenCalled();
  });

  it('runs the check when the server asks for it, and shows a refusal in the dialog', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview());
    ensureHuman.mockResolvedValue({ ok: true, token: 'late' });
    submitTierRequest
      .mockResolvedValueOnce({ ok: false, status: 403, code: 'human_check_required', siteKey: 'k2' })
      .mockResolvedValueOnce({ ok: false, status: 409, code: 'tier_request_pending' });
    render(<UpgradePage locale="en" />);
    fireEvent.click(await screen.findByTestId('tier-creator-request'));
    fireEvent.change(await screen.findByTestId('tier-request-about'), { target: { value: 'I run a small channel for our masjid.' } });
    fireEvent.click(screen.getByTestId('tier-request-submit'));
    expect(await screen.findByTestId('tier-request-error')).toHaveTextContent(/already/i);
    expect(ensureHuman).toHaveBeenCalledWith('tier_request', 'k2');
    expect(submitTierRequest).toHaveBeenLastCalledWith(expect.anything(), 'late');
  });

  it('shows an approval with the way to upload and refreshes the header', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview({ currentTierId: 'creator', request: request({ status: 'approved', decidedAt: '2026-11-14T16:00:00.000Z' }) }));
    render(<UpgradePage locale="en" />);
    expect(await screen.findByTestId('tier-request-status')).toHaveAttribute('data-status', 'approved');
    expect(screen.getByTestId('tier-request-upload')).toHaveAttribute('href', '/en/upload');
    expect(screen.getByTestId('tier-creator-current')).toBeInTheDocument();
    expect(refreshCreatorAccess).toHaveBeenCalled();
  });

  it('shows a decline with its reason and lets the user ask again, in Arabic', async () => {
    mockLang = 'ar';
    fetchUpgradeOverview.mockResolvedValue(overview({ request: request({ status: 'declined', declineReason: 'نحتاج رابط قناتك' }) }));
    render(<UpgradePage locale="ar" />);
    expect(await screen.findByTestId('tier-request-status')).toHaveAttribute('data-status', 'declined');
    expect(screen.getByTestId('tier-request-reason')).toHaveTextContent('نحتاج رابط قناتك');
    expect(screen.getByTestId('tier-card-creator')).toHaveTextContent('صانع محتوى');
    expect(screen.getByTestId('tier-creator-request')).toBeEnabled();
    expect(screen.getByTestId('tier-creator-uploads')).toHaveTextContent('٢٠٠٠', { normalizeWhitespace: false });
  });

  it('withdraws a pending request after the in-app confirm', async () => {
    fetchUpgradeOverview.mockResolvedValueOnce(overview({ request: request({}) }));
    fetchUpgradeOverview.mockResolvedValueOnce(overview());
    withdrawTierRequest.mockResolvedValue({ ok: true, status: 200 });
    render(<UpgradePage locale="en" />);
    expect(screen.queryByTestId('tier-creator-request')).toBeNull();
    fireEvent.click(await screen.findByTestId('tier-request-withdraw'));
    const confirmDialog = await screen.findByTestId('tier-request-withdraw-dialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: /withdraw/i }));
    await waitFor(() => expect(withdrawTierRequest).toHaveBeenCalledWith('tr_1'));
    expect(await screen.findByTestId('tier-creator-request')).toBeEnabled();
    expect(screen.queryByTestId('tier-request-status')).toBeNull();
  });

  it('offers a retry when the tiers fail to load', async () => {
    fetchUpgradeOverview.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce(overview());
    render(<UpgradePage locale="en" />);
    const error = await screen.findByTestId('upgrade-error');
    fireEvent.click(within(error).getByRole('button'));
    expect(await screen.findByTestId('tier-card-member')).toBeInTheDocument();
  });

  it('prefills the name from the profile: display name, else first + last, else email; the user may change it', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview());
    mockProfile = { id: 'u1', firstName: 'Amina', lastName: 'Hassan', email: 'amina@example.org' };
    const first = render(<UpgradePage locale="en" />);
    fireEvent.click(await screen.findByTestId('tier-creator-request'));
    expect(await screen.findByTestId('tier-request-name')).toHaveValue('Amina Hassan');
    fireEvent.change(screen.getByTestId('tier-request-name'), { target: { value: 'Sh. Amina' } });
    expect(screen.getByTestId('tier-request-name')).toHaveValue('Sh. Amina');
    first.unmount();
    mockProfile = { id: 'u1', email: 'amina@example.org' };
    mockUser = { id: 'u1' };
    render(<UpgradePage locale="en" />);
    fireEvent.click(await screen.findByTestId('tier-creator-request'));
    expect(await screen.findByTestId('tier-request-name')).toHaveValue('amina@example.org');
  });

  it('autofill: the dialog is a real form; the name is a named text field with autocomplete="name" and a visible label; nothing turns autofill off', async () => {
    fetchUpgradeOverview.mockResolvedValue(overview());
    render(<UpgradePage locale="en" />);
    fireEvent.click(await screen.findByTestId('tier-creator-request'));
    const name = await screen.findByTestId('tier-request-name');
    expect(name.closest('form')).not.toBeNull();
    expect(name).toHaveAttribute('name', 'name');
    expect(name).toHaveAttribute('type', 'text');
    expect(name).toHaveAttribute('autocomplete', 'name');
    expect(document.querySelector(`label[for="${name.id}"]`)).toHaveTextContent('Your name');
    const about = screen.getByTestId('tier-request-about');
    expect(about).toHaveAttribute('name', 'about');
    expect(document.querySelector(`label[for="${about.id}"]`)).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="tier-request-dialog"] [autocomplete="off"]')).toHaveLength(0);
  });
});
