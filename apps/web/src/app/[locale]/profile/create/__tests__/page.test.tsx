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
