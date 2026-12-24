/** The error screen: reported, friendly, localised, a reference; never raw text; skew goes to the recovery. */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { errorRefFromDigest } from '@al-ummah/shared-types';

const report = jest.fn((_e: unknown, opts?: { ref?: string }) => opts?.ref ?? 'ERR-CLNT-0001');
jest.mock('@/lib/errors/reporter', () => ({ reportError: (e: unknown, o: { ref?: string }) => report(e, o) }));
const recover = jest.fn(() => false);
jest.mock('@/lib/version-skew/recovery', () => ({ recoverFromVersionSkew: (...a: unknown[]) => (recover as (...x: unknown[]) => boolean)(...a), isReloadHeld: () => false }));

const leaving = jest.fn(() => false);
jest.mock('@/lib/errors/leaving', () => ({ isLeavingPage: () => leaving() }));

import { FriendlyError } from '../FriendlyError';

const RAW = 'TypeError: Cannot read properties of undefined (reading "secret") at Foo (https://x/_next/static/chunks/a.js:1:2)';

describe('FriendlyError', () => {
  beforeEach(() => {
    report.mockClear();
    recover.mockReset().mockReturnValue(false);
    leaving.mockReset().mockReturnValue(false);
    window.history.pushState({}, '', '/en/video/abc');
  });

  it('reports the error and shows a friendly screen with the reference, no raw text', async () => {
    const error = Object.assign(new Error(RAW), { name: 'TypeError' });
    render(<FriendlyError error={error} reset={() => undefined} boundary="locale" />);
    await waitFor(() => expect(screen.getByTestId('error-reference')).toHaveTextContent('ERR-CLNT-0001'));
    expect(report).toHaveBeenCalledWith(error, expect.objectContaining({ kind: 'boundary', shown: true }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Something went wrong');
    expect(document.body.textContent).not.toContain('secret');
    expect(document.body.textContent).not.toContain('_next');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Contact us' })).toHaveAttribute('href', '/en/contact?ref=ERR-CLNT-0001');
  });

  it('the tab names the error ahead of the route\'s own title, and gives it back on unmount', async () => {
    document.head.innerHTML = '<title>Error test | Al Ummah Now</title>';
    const { unmount } = render(<FriendlyError error={new Error(RAW)} reset={() => undefined} boundary="locale" />);
    await waitFor(() => expect(document.title).toBe('Something went wrong | Al Ummah Now'));
    // The route's metadata title streams in after the screen mounted: the screen's title still wins
    const late = document.createElement('title');
    late.textContent = 'Error test | Al Ummah Now';
    document.head.insertBefore(late, document.head.firstChild);
    await waitFor(() => expect(document.title).toBe('Something went wrong | Al Ummah Now'));
    unmount();
    expect(document.title).toBe('Error test | Al Ummah Now');
    document.head.innerHTML = '';
  });

  it('a server render error uses the reference derived from the digest (same as the server event)', async () => {
    const error = Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '2714329351' });
    render(<FriendlyError error={error} boundary="locale" />);
    const ref = errorRefFromDigest('2714329351');
    await waitFor(() => expect(screen.getByTestId('error-reference')).toHaveTextContent(ref));
    expect(report).toHaveBeenCalledWith(error, expect.objectContaining({ ref }));
    expect(screen.getByTestId('friendly-error')).toHaveAttribute('data-kind', 'server');
  });

  it('Arabic pages get the Arabic, right-to-left screen', async () => {
    window.history.pushState({}, '', '/ar/upload');
    render(<FriendlyError error={new Error(RAW)} reset={() => undefined} boundary="upload" />);
    await waitFor(() => expect(screen.getByTestId('friendly-error')).toHaveAttribute('dir', 'rtl'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('حدث خطأ ما');
    expect(screen.getByRole('link', { name: 'تواصل معنا' })).toHaveAttribute('href', expect.stringMatching(/^\/ar\/contact/));
  });

  it('version skew goes to the skew recovery first and shows nothing of its own', async () => {
    recover.mockReturnValue(true);
    const error = new Error('Server Action "7f3a" was not found on the server. Read more: https://nextjs.org/docs/messages/failed-to-find-server-action');
    const { container } = render(<FriendlyError error={error} boundary="locale" />);
    await waitFor(() => expect(recover).toHaveBeenCalledWith(error, 'boundary:locale'));
    expect(container).toBeEmptyDOMElement();
    expect(report).not.toHaveBeenCalled();
  });

  it('a page stream cut off because the page is being left shows nothing and is not reported, unless the next page never comes', () => {
    jest.useFakeTimers();
    try {
      leaving.mockReturnValue(true);
      const cut = new TypeError('Error in input stream');
      const { container } = render(<FriendlyError error={cut} boundary="locale" />);
      expect(container).toBeEmptyDOMElement();
      expect(report).not.toHaveBeenCalled();
      act(() => void jest.advanceTimersByTime(8_000));
      expect(screen.getByTestId('friendly-error')).toHaveAttribute('data-kind', 'offline');
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a page stream that broke loads again by itself once and says so, then shows; Try again asks the server', () => {
    jest.useFakeTimers();
    window.sessionStorage.clear();
    try {
      const retry = jest.fn();
      const reset = jest.fn();
      const { rerender } = render(<FriendlyError error={new TypeError('Error in input stream')} reset={reset} retry={retry} boundary="locale" />);
      // No Navigation API here: a page that is being left is gone by now
      act(() => void jest.advanceTimersByTime(1_000));
      expect(retry).not.toHaveBeenCalled();
      act(() => void jest.advanceTimersByTime(500));
      expect(retry).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('page-loading-again')).toHaveTextContent('Loading the page again');
      expect(screen.queryByTestId('friendly-error')).toBeNull();
      expect(report).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ extra: { boundary: 'locale', screen: 'loading-again' } }));
      rerender(<FriendlyError error={new TypeError('Error in input stream')} reset={reset} retry={retry} boundary="locale" />);
      act(() => void jest.advanceTimersByTime(1_500));
      expect(retry).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ shown: true }));
      act(() => screen.getByRole('button', { name: 'Try again' }).click());
      expect(retry).toHaveBeenCalledTimes(2);
      expect(reset).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('the root boundary has one load of its own after the page used its own, then shows the error', () => {
    jest.useFakeTimers();
    window.sessionStorage.clear();
    try {
      const loads = ['locale', 'global', 'locale', 'global'].map((boundary) => {
        const retry = jest.fn();
        const { unmount } = render(<FriendlyError error={new TypeError('network error')} retry={retry} boundary={boundary} />);
        act(() => void jest.advanceTimersByTime(1_500));
        expect(screen.queryByTestId('friendly-error') === null).toBe(retry.mock.calls.length === 1);
        unmount();
        return retry.mock.calls.length;
      });
      expect(loads).toEqual([1, 1, 0, 0]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a load that brings nothing gives way to the error', () => {
    jest.useFakeTimers();
    window.sessionStorage.clear();
    try {
      render(<FriendlyError error={new TypeError('Error in input stream')} retry={() => undefined} boundary="locale" />);
      act(() => void jest.advanceTimersByTime(1_500));
      expect(screen.getByTestId('page-loading-again')).toBeInTheDocument();
      act(() => void jest.advanceTimersByTime(20_000));
      expect(screen.getByTestId('friendly-error')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows an ordinary error even while the page is being left', () => {
    leaving.mockReturnValue(true);
    render(<FriendlyError error={new TypeError('x is undefined')} boundary="locale" />);
    expect(screen.getByTestId('friendly-error')).toBeInTheDocument();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('marks errors from the release test page as test events', async () => {
    window.history.pushState({}, '', '/en/dev/error-test');
    render(<FriendlyError error={new Error('x')} boundary="locale" />);
    await waitFor(() => expect(report).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ test: true })));
  });
});
