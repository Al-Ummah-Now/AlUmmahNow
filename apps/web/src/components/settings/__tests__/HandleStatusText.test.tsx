/**
 * The handle availability line keeps the "@handle" left-to-right inside Arabic text.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { AR_TRANSLATIONS } from '@/lib/i18n/translations/ar';
import { EN_TRANSLATIONS } from '@/lib/i18n/translations/en';
import { HandleStatusText } from '../useHandleAvailability';

let mockT: typeof EN_TRANSLATIONS = EN_TRANSLATIONS;
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: mockT }),
}));

describe('HandleStatusText', () => {
  it('isolates the handle in the available message', () => {
    mockT = AR_TRANSLATIONS as unknown as typeof EN_TRANSLATIONS;
    render(<HandleStatusText status={{ state: 'available' }} handle="@noor.daily" />);
    const status = screen.getByTestId('channel-handle-status');
    expect(status).toHaveTextContent('@noor.daily متاح');
    const bdi = status.querySelector('bdi');
    expect(bdi).toHaveAttribute('dir', 'ltr');
    expect(bdi).toHaveTextContent('@noor.daily');
  });

  it('reads the same in English', () => {
    mockT = EN_TRANSLATIONS;
    render(<HandleStatusText status={{ state: 'available' }} handle="noor.daily" />);
    expect(screen.getByTestId('channel-handle-status')).toHaveTextContent('@noor.daily is available');
  });
});
