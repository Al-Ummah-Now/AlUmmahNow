import { act, render, screen } from '@testing-library/react';
import { VersionUpdateBar } from '../VersionUpdateBar';
import { requestVersionReload } from '../reload-request';

const confirmReload = async () => true;

it('offers the existing reload button when a response reveals a newer API with no frontend update yet', () => {
  const originalFetch = window.fetch;
  window.fetch = jest.fn(async () => ({ ok: false }) as Response);
  try {
    render(<VersionUpdateBar locale="en" stage={false} admin showNotes confirmReload={confirmReload} />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => requestVersionReload());
    expect(screen.getByRole('status')).toHaveTextContent('A new version of Videos admin is ready.');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  } finally {
    window.fetch = originalFetch;
  }
});
