/**
 * Profile creation keeps a validated same-origin ?return= deep link (#721)
 * and falls back to the locale's home page when absent or unsafe.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockPush = jest.fn();
let mockLocale: 'en' | 'ar' = 'en';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useParams: () => ({ locale: mockLocale }),
}));

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t:
      mockLocale === 'ar'
        ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
        : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLocale,
    locale: mockLocale,
    dir: mockLocale === 'ar' ? 'rtl' : 'ltr',
    isRTL: mockLocale === 'ar',
  }),
}));

const mockAuth = { user: { id: 'u1', email: 'new@example.test' } };
jest.mock('@/components/AuthProvider/authContext', () => ({
  useAuth: () => mockAuth,
}));

const mockCreateProfile = jest.fn();
jest.mock('@/lib/api/profiles', () => ({
  createProfile: (...args: unknown[]) => mockCreateProfile(...args),
}));

const mockRememberSavedProfile = jest.fn();
jest.mock('@/lib/api/profiles-client', () => ({
  rememberSavedProfile: (...args: unknown[]) => mockRememberSavedProfile(...args),
}));

jest.mock('@/lib/actions', () => ({ login: jest.fn() }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import ProfileCreatePage from '../page';

describe('ProfileCreatePage return destination (#721)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockLocale = 'en';
    mockCreateProfile.mockResolvedValue({ id: 'u1', email: 'new@example.test', firstName: 'Noor' });
    window.history.replaceState({}, '', '/en/profile/create');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function submitName(name: string) {
    render(<ProfileCreatePage />);
    const input = await screen.findByLabelText(/first name/i);
    fireEvent.change(input, { target: { value: name } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalled());
    act(() => {
      jest.advanceTimersByTime(1000);
    });
  }

  it('returns to the validated same-origin deep link from ?return=', async () => {
    window.history.replaceState({}, '', '/en/profile/create?return=%2Fen%2Fvideo%2Fv1%3Ft%3D42');
    await submitName('Noor');
    expect(mockPush).toHaveBeenCalledWith('/en/video/v1?t=42');
  });

  it('falls back to home when ?return= is absent', async () => {
    await submitName('Noor');
    expect(mockPush).toHaveBeenCalledWith('/en/');
  });

  it('blocks off-origin or looping ?return= values and falls back to home', async () => {
    window.history.replaceState({}, '', '/en/profile/create?return=https%3A%2F%2Fevil.example%2Fphish');
    await submitName('Noor');
    expect(mockPush).toHaveBeenCalledWith('/en/');
  });

  it('blocks looping ?return=/en/profile/create and falls back to home', async () => {
    window.history.replaceState({}, '', '/en/profile/create?return=%2Fen%2Fprofile%2Fcreate');
    await submitName('Noor');
    expect(mockPush).toHaveBeenCalledWith('/en/');
  });
});

// Owner, 2026-12-16: "why user profile says first name required?" and "its required in TWO
// LANGUAGES". No name is required, and where one is given one language is enough.
describe('ProfileCreatePage: every name is optional', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLocale = 'en';
    mockCreateProfile.mockResolvedValue({ id: 'u1', email: 'new@example.test' });
    window.history.replaceState({}, '', '/en/profile/create');
  });

  const form = () => screen.getByTestId('create-language-en').closest('form')!;

  it('saves a profile with no name at all', async () => {
    render(<ProfileCreatePage />);
    await screen.findByTestId('create-language-en');
    fireEvent.submit(form());
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledTimes(1));
    expect(mockCreateProfile.mock.calls[0][0]).toMatchObject({ firstName: '', firstNameLocalized: { en: '', ar: '' } });
    expect(screen.queryByText(EN_REQUIRED)).not.toBeInTheDocument();
  });

  it('saves an English name only', async () => {
    render(<ProfileCreatePage />);
    fireEvent.change(await screen.findByPlaceholderText(/your first name/i), { target: { value: 'Noor' } });
    fireEvent.submit(form());
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledTimes(1));
    expect(mockCreateProfile.mock.calls[0][0]).toMatchObject({ firstName: 'Noor', firstNameLocalized: { en: 'Noor', ar: '' } });
  });

  it('saves an Arabic name only', async () => {
    render(<ProfileCreatePage />);
    fireEvent.click(await screen.findByTestId('create-language-ar'));
    const arabic = document.querySelector('input[name="firstNameAr"]') as HTMLInputElement;
    fireEvent.change(arabic, { target: { value: 'نور' } });
    fireEvent.submit(form());
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledTimes(1));
    expect(mockCreateProfile.mock.calls[0][0]).toMatchObject({ firstName: 'نور', firstNameLocalized: { en: '', ar: 'نور' } });
  });

  it('marks no field as required: no asterisk, no required attribute', async () => {
    render(<ProfileCreatePage />);
    await screen.findByTestId('create-language-en');
    const f = form();
    for (const label of Array.from(f.querySelectorAll('label'))) expect(label.textContent).not.toMatch(/\*/);
    expect(f.querySelectorAll('[required], [aria-required="true"]')).toHaveLength(0);
  });

  it('the language tabs keep one shape: selected shows by state, not by a pill', async () => {
    render(<ProfileCreatePage />);
    const en = await screen.findByTestId('create-language-en');
    const ar = screen.getByTestId('create-language-ar');
    expect(en).toHaveAttribute('aria-checked', 'true');
    expect(en.className).toBe(ar.className);
    expect(en.className).not.toMatch(/rounded/);
    fireEvent.click(ar);
    expect(ar).toHaveAttribute('aria-checked', 'true');
    expect(en.className).toBe(ar.className);
  });
});

const EN_REQUIRED = jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS.validation.required as string;

describe('ProfileCreatePage: starts on the page language', () => {
  it('the Arabic page opens on the Arabic tab', async () => {
    mockLocale = 'ar';
    window.history.replaceState({}, '', '/ar/profile/create');
    render(<ProfileCreatePage />);
    expect(await screen.findByTestId('create-language-ar')).toHaveAttribute('aria-checked', 'true');
    mockLocale = 'en';
  });
});
