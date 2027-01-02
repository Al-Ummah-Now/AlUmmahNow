import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GUEST_REPORT_COPY } from '@/lib/report/guest-report';
import { SEND_TIMEOUT_MS } from '@/lib/report/send-guest';
import { GuestReportPage } from '../GuestReportPage';

let mockLang: 'en' | 'ar' = 'en';
let mockUser: { email: string; name?: string } | null = null;
let mockParams = new URLSearchParams();
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: {}, lang: mockLang, isRTL: mockLang === 'ar' }) }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('next/navigation', () => ({ useSearchParams: () => mockParams, usePathname: () => `/${mockLang}/report` }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock('@/theme/contact.css', () => ({}), { virtual: true });
const ensureHuman = jest.fn();
jest.mock('@/hooks/useHumanCheck', () => ({ useHumanCheck: () => ({ ensureHuman, messages: { failed: 'check failed' } }) }));
const createReport = jest.fn();
jest.mock('@/lib/api/moderation', () => ({ createReport: (...args: unknown[]) => createReport(...args) }));

const EN = GUEST_REPORT_COPY.en;

describe('the report page', () => {
  const fetchMock = jest.fn();
  const answer = (status: number, body: unknown = {}) => ({ status, json: async () => body, clone: () => ({ json: async () => body }) });
  const submit = () => fireEvent.click(screen.getByTestId('guest-report-submit'));
  beforeEach(() => {
    mockLang = 'en';
    mockUser = null;
    mockParams = new URLSearchParams('type=video&id=vid-1');
    fetchMock.mockReset();
    createReport.mockReset();
    ensureHuman.mockReset();
    ensureHuman.mockResolvedValue({ ok: true, token: 'tok' });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('signed out: sends the report and asks nothing about the person', async () => {
    fetchMock.mockResolvedValue(answer(201));
    render(<GuestReportPage />);
    expect(screen.queryByTestId('guest-report-email')).toBeNull();
    expect(screen.queryByTestId('guest-report-name')).toBeNull();
    expect(screen.getByTestId('guest-report-danger')).toHaveTextContent(EN.aside.danger);
    fireEvent.click(screen.getByTestId('guest-report-reason-child_safety'));
    submit();
    expect(await screen.findByTestId('guest-report-success')).toHaveTextContent(EN.success.body);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ entityType: 'video', entityId: 'vid-1', reason: 'child_safety', details: '', website: '' });
    expect(createReport).not.toHaveBeenCalled();
  });

  describe('an ad (?type=ad)', () => {
    const id = `adc_${'0a'.repeat(16)}`;
    /** What the page asks first: can ads be reported? */
    const on = (ads: boolean | null) => fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ads }) });
    const sent = () => JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
    const send = () => fireEvent.click(screen.getByTestId('ad-report-send'));

    it('has its own reasons, and someone signed in reports it without the account too', async () => {
      mockUser = { email: 'me@example.org' };
      mockParams = new URLSearchParams(`type=ad&id=${id}&surface=watch`);
      on(true);
      fetchMock.mockResolvedValue(answer(201));
      render(<GuestReportPage />);
      expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('Report this ad');
      expect(screen.getAllByRole('radio')).toHaveLength(5);
      send();
      expect(screen.getByRole('alert')).toHaveTextContent('Choose what is wrong.');
      fireEvent.click(screen.getByLabelText('Something else'));
      send();
      expect(screen.getByRole('alert')).toHaveTextContent('Write what is wrong.');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByTestId('ad-report-note'), { target: { value: ' A note ' } });
      send();
      await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
      expect(sent()).toEqual({ entityType: 'ad', entityId: id, reason: 'other', details: 'A note', surface: 'watch', website: '' });
      expect(createReport).not.toHaveBeenCalled();
    });

    it('asks for the human check when the server does, and says what went wrong', async () => {
      mockLang = 'ar';
      mockParams = new URLSearchParams(`type=ad&id=${id}`);
      on(true);
      fetchMock.mockResolvedValueOnce(answer(403, { error: 'human_check_required', siteKey: 'site' })).mockResolvedValueOnce(answer(429));
      render(<GuestReportPage />);
      fireEvent.click(await screen.findByTestId('ad-report-misleading'));
      send();
      expect(await screen.findByRole('alert')).toHaveTextContent('حاول لاحقًا');
      expect(ensureHuman).toHaveBeenCalledWith('report', 'site');
      expect(sent()).toMatchObject({ turnstileToken: 'tok', reason: 'misleading' });
      expect(sent()).not.toHaveProperty('surface');
    });

    it.each([['it can’t be read', () => on(null)], ['there is no answer', () => fetchMock.mockRejectedValueOnce(new Error('offline'))]])('not known whether ads are on, as %s: the form, and the server decides', async (_name, answers) => {
      mockParams = new URLSearchParams(`type=ad&id=${id}`);
      answers();
      fetchMock.mockResolvedValue(answer(201));
      render(<GuestReportPage />);
      fireEvent.click(await screen.findByTestId('ad-report-misleading'));
      send();
      await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
    });

    it('a note written for another reason is not sent', async () => {
      mockParams = new URLSearchParams(`type=ad&id=${id}`);
      on(true);
      fetchMock.mockResolvedValue(answer(201));
      render(<GuestReportPage />);
      fireEvent.click(await screen.findByTestId('ad-report-other'));
      fireEvent.change(screen.getByTestId('ad-report-note'), { target: { value: 'A note' } });
      fireEvent.click(screen.getByTestId('ad-report-bad_link'));
      send();
      await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
      expect(sent()).toMatchObject({ reason: 'bad_link', details: '' });
    });

    it('sends what is in the field that people don’t see', async () => {
      mockParams = new URLSearchParams(`type=ad&id=${id}`);
      on(true);
      fetchMock.mockResolvedValue(answer(400, { error: 'validation' }));
      render(<GuestReportPage />);
      fireEvent.click(await screen.findByTestId('ad-report-misleading'));
      expect(screen.getByTestId('ad-report-website')).toHaveAttribute('tabindex', '-1');
      fireEvent.change(screen.getByTestId('ad-report-website'), { target: { value: 'https://spam.example' } });
      send();
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(sent().website).toBe('https://spam.example');
    });

    it('without an answer for 15 seconds it says so, and the text and the focus are still there', async () => {
      mockParams = new URLSearchParams(`type=ad&id=${id}`);
      on(true);
      render(<GuestReportPage />);
      fireEvent.click(await screen.findByTestId('ad-report-other'));
      fireEvent.change(screen.getByTestId('ad-report-note'), { target: { value: 'A note' } });
      jest.useFakeTimers();
      try {
        fetchMock.mockImplementation((_url, init: RequestInit) => new Promise((_done, fail) => init.signal!.addEventListener('abort', () => fail(new DOMException('', 'AbortError')))));
        const button = screen.getByTestId('ad-report-send');
        button.focus();
        send();
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button).toBeEnabled();
        await act(async () => { await jest.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 100); });
        expect(screen.queryByRole('alert')).toBeNull();
        send();
        await act(async () => { await jest.advanceTimersByTimeAsync(200); });
        expect(screen.getByRole('alert')).toHaveTextContent('try again');
        expect(screen.getByTestId('ad-report-note')).toHaveValue('A note');
        expect(button).toHaveFocus();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('while ads are off it is a type we don’t know', async () => {
      mockParams = new URLSearchParams(`type=ad&id=${id}&surface=home`);
      on(false);
      render(<GuestReportPage />);
      expect(screen.queryByTestId('ad-report-page')).toBeNull();
      expect(await screen.findByTestId('guest-report-unknown-type')).toBeInTheDocument();
      expect(screen.queryByTestId('ad-report-page')).toBeNull();
    });

    it('an ad drawn before the switch went off: the form says that it can’t be sent now', async () => {
      mockParams = new URLSearchParams(`type=ad&id=${id}`);
      on(true);
      fetchMock.mockResolvedValue(answer(404, { error: 'feature_off' }));
      render(<GuestReportPage />);
      fireEvent.click(await screen.findByTestId('ad-report-misleading'));
      send();
      expect(await screen.findByRole('alert')).toHaveTextContent('can’t be sent right now');
    });

    it('a link with no ad in it is the ordinary page', () => {
      mockParams = new URLSearchParams('type=ad&id=vid-1');
      render(<GuestReportPage />);
      expect(screen.getByTestId('guest-report-unknown-type')).toBeInTheDocument();
    });
  });

  it('signed in: an ordinary report of the account', async () => {
    mockUser = { email: 'me@example.org', name: 'Me' };
    createReport.mockResolvedValue({ success: true });
    render(<GuestReportPage />);
    expect(screen.getByTestId('guest-report-signed-in-notice')).toHaveTextContent(EN.signedInBody);
    expect(screen.getByTestId('guest-report-signed-in-notice')).not.toHaveTextContent('example.org');
    expect(screen.queryByTestId('guest-report-privacy-notice')).toBeNull();
    fireEvent.click(screen.getByTestId('guest-report-reason-violence'));
    fireEvent.change(screen.getByTestId('guest-report-details'), { target: { value: ' at 2:10 ' } });
    submit();
    await screen.findByTestId('guest-report-success');
    expect(createReport).toHaveBeenCalledWith({ contentType: 'video', contentId: 'vid-1', reason: 'inappropriate', description: 'at 2:10' }, undefined, 'tok');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['duplicate', 'duplicate', EN.errors.duplicate],
    ['auth', 'sign_in', EN.errors.signIn],
    ['rate_limited', 'rate_limited', EN.errors.rateLimited],
    ['failed', 'failed', EN.errors.generic],
  ])('signed in: %s', async (error, code, text) => {
    mockUser = { email: 'me@example.org' };
    createReport.mockResolvedValue({ success: false, error });
    render(<GuestReportPage />);
    fireEvent.click(screen.getByTestId('guest-report-reason-spam'));
    submit();
    const shown = await screen.findByTestId('guest-report-send-error');
    expect(shown).toHaveAttribute('data-error-code', code);
    expect(shown).toHaveTextContent(text);
  });

  it.each([
    [429, {}, 'rate_limited'],
    [503, {}, 'unavailable'],
    [502, {}, 'failed'],
    [400, { errors: {} }, 'failed'],
  ])('signed out: %i', async (status, body, code) => {
    fetchMock.mockResolvedValue(answer(status, body));
    render(<GuestReportPage />);
    fireEvent.click(screen.getByTestId('guest-report-reason-spam'));
    submit();
    expect(await screen.findByTestId('guest-report-send-error')).toHaveAttribute('data-error-code', code);
    if (code === 'rate_limited') expect(screen.getByTestId('guest-report-rate-limit-contact')).toHaveAttribute('href', '/en/contact');
  });

  it('runs the human check when asked and sends again with its token', async () => {
    fetchMock.mockResolvedValueOnce(answer(403, { error: 'human_check_required', siteKey: 's' })).mockResolvedValueOnce(answer(201));
    render(<GuestReportPage />);
    fireEvent.click(screen.getByTestId('guest-report-reason-spam'));
    submit();
    await screen.findByTestId('guest-report-success');
    expect(ensureHuman).toHaveBeenCalledWith('report', 's');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).turnstileToken).toBe('tok');
  });

  it('a failed check and a network error say so', async () => {
    fetchMock.mockResolvedValue(answer(403, { error: 'human_check_required', siteKey: 's' }));
    ensureHuman.mockResolvedValue({ ok: false });
    const { unmount } = render(<GuestReportPage />);
    fireEvent.click(screen.getByTestId('guest-report-reason-spam'));
    submit();
    expect(await screen.findByText('check failed')).toBeInTheDocument();
    unmount();
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<GuestReportPage />);
    fireEvent.click(screen.getByTestId('guest-report-reason-spam'));
    submit();
    expect(await screen.findByText(EN.errors.network)).toBeInTheDocument();
  });

  it('shows what is missing and sends nothing', async () => {
    mockParams = new URLSearchParams('type=unknown&id=x');
    render(<GuestReportPage />);
    expect(screen.getByTestId('guest-report-unknown-type')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('guest-report-target-input'), { target: { value: 'https://example.org/x' } });
    submit();
    expect(await screen.findByTestId('guest-report-error-target')).toHaveTextContent(EN.errors.unsupportedUrl);
    expect(screen.getByTestId('guest-report-error-reason')).toHaveTextContent(EN.errors.reasonRequired);
    fireEvent.change(screen.getByTestId('guest-report-target-input'), { target: { value: 'a b' } });
    submit();
    await waitFor(() => expect(screen.getByTestId('guest-report-error-target')).toHaveTextContent(EN.errors.invalidId));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Arabic is right to left with its own copy', () => {
    mockLang = 'ar';
    render(<GuestReportPage />);
    expect(screen.getByTestId('guest-report-page')).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText(GUEST_REPORT_COPY.ar.reasons.child_safety.label)).toBeInTheDocument();
    expect(screen.getByText(/٠ \/ ٤/)).toBeInTheDocument();
  });
});
