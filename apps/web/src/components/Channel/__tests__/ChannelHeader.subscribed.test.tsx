/** What the channel header draws before it has asked the API itself: a member who subscribes, and one the server could not answer for. */
import { render, screen } from '@testing-library/react';
import type { Channel } from '@al-ummah/shared-types';
import type { User } from '@/interfaces';
import { AuthContextProvider } from '@/components/AuthProvider/authContext';
import { ChannelHeader } from '../ChannelHeader';

let session: { user: unknown; loading: boolean };
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => session }));
jest.mock('next/image', () => ({ __esModule: true, default: ({ alt }: { alt: string }) => <span data-alt={alt} /> }));
jest.mock('../ChannelOwnerActions', () => ({ ChannelOwnerActions: ({ role }: { role: string }) => <span data-testid="actions">{role}</span> }));
jest.mock('@/components/share/ShareLinkButton', () => ({ ShareLinkButton: () => null }));
jest.mock('@/components/moderation/ReportContentButton', () => ({ __esModule: true, default: () => null }));

const member = { id: 'u-1' } as unknown as User;
const channel = { id: 'ch-1', userId: 'u-2', name: 'Noor', handle: 'noor' } as unknown as Channel;
const draw = (pageUser: User | null, initialSubscribed?: boolean) =>
  render(<AuthContextProvider user={pageUser}><ChannelHeader channel={channel} locale="en" initialSubscribed={initialSubscribed} /></AuthContextProvider>);
const button = () => screen.getByTestId('channel-subscribe-button');

beforeEach(() => { session = { user: null, loading: true }; });

it('says Subscribed and keeps the place of the bell for a member who subscribes', () => {
  draw(member, true);
  expect(button()).toHaveTextContent(/^Subscribed$/);
  expect(screen.getByTestId('channel-bell-space')).toBeInTheDocument();
});

it('keeps no place for a bell that will not come', () => {
  draw(member, false);
  expect(button()).toHaveTextContent(/^Subscribe$/);
  expect(screen.queryByTestId('channel-bell-space')).toBeNull();
});

it('keeps the widest place for a member the server could not answer for, and shows one label', () => {
  draw(member);
  expect(screen.getByTestId('channel-bell-space')).toBeInTheDocument();
  expect(screen.getByText('Subscribe')).not.toHaveAttribute('aria-hidden');
  expect(screen.getByText('Subscribed')).toHaveAttribute('aria-hidden', 'true');
});

it('keeps nothing for a visitor, nor for a member whose session has ended', () => {
  const { unmount } = draw(null);
  expect(screen.queryByTestId('channel-bell-space')).toBeNull();
  unmount();
  session = { user: null, loading: false };
  draw(member, true);
  expect(button()).toHaveTextContent(/^Subscribe$/);
  expect(screen.queryByTestId('channel-bell-space')).toBeNull();
});

it('shows someone who helps run the channel their buttons at once, and until their own list has come', () => {
  const drawHelper = () => <AuthContextProvider user={member}><ChannelHeader channel={channel} locale="en" initialRole="admin" /></AuthContextProvider>;
  const { rerender } = render(drawHelper());
  const expectHelper = () => {
    expect(screen.getByTestId('actions')).toHaveTextContent('admin');
    expect(screen.queryByTestId('channel-subscribe-button')).toBeNull();
  };
  expectHelper();
  session = { user: { id: 'u-1', channels: [] }, loading: false };
  rerender(drawHelper());
  expectHelper();
  // Another account was chosen
  session = { user: { id: 'u-3', channels: [] }, loading: false };
  rerender(drawHelper());
  expect(screen.queryByTestId('actions')).toBeNull();
  expect(button()).toBeInTheDocument();
});
