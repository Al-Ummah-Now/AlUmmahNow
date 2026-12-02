/**
 * @jest-environment jsdom
 */
const mockLogout = jest.fn();
jest.mock('@/lib/actions', () => ({ logout: (...args: unknown[]) => mockLogout(...args) }));

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { EN_TRANSLATIONS, AR_TRANSLATIONS } from '@al-ummah/shared-types';
import LogoutButtonEn from '..';
import LogoutButtonAr from '../rtl';

beforeEach(() => mockLogout.mockReset());

it('renders localized en and ar maintenance messages when logout returns { maintenance: true }', async () => {
  mockLogout.mockResolvedValue({ maintenance: true });

  render(<LogoutButtonEn locale="en" />);
  await act(async () => {
    fireEvent.submit(screen.getByRole('button', { name: 'Confirm' }).closest('form')!);
  });
  expect(mockLogout).toHaveBeenCalledWith('en');
  expect(screen.getByRole('alert')).toHaveTextContent('We’re doing maintenance; try signing out again in a few minutes.');
  expect(EN_TRANSLATIONS.errors.signOutMaintenance).toContain('We’re doing maintenance; try signing out again in a few minutes');

  render(<LogoutButtonAr locale="ar" />);
  await act(async () => {
    fireEvent.submit(screen.getByRole('button', { name: 'تأكيد' }).closest('form')!);
  });
  expect(mockLogout).toHaveBeenCalledWith('ar');
  const alerts = screen.getAllByRole('alert');
  expect(alerts[alerts.length - 1]).toHaveTextContent(AR_TRANSLATIONS.errors.signOutMaintenance);
});
