import { render, screen } from '@testing-library/react';
import type { Channel } from '@al-ummah/shared-types';
import { ActiveChannelProvider, useActiveChannel } from '../ActiveChannelContext';

jest.mock('@/lib/logger-client', () => ({ logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

const channels = [
  { id: 'main', userId: 'u1', name: 'Main', isMain: true },
  { id: 'second', userId: 'u1', name: 'Second', isMain: false },
] as unknown as Channel[];

function Shown() {
  return <p data-testid="acting">{useActiveChannel().activeChannel?.channelId ?? 'own profile'}</p>;
}

describe('ActiveChannelProvider', () => {
  beforeEach(() => localStorage.clear());

  it('acts as the own profile when the session does, never as the main or a stored channel', () => {
    localStorage.setItem('al-ummah-active-channel-u1', JSON.stringify({ channelId: 'second', userId: 'u1', name: 'Second', isMain: false }));
    render(<ActiveChannelProvider userChannels={channels} userId="u1" sessionChannelId={null}><Shown /></ActiveChannelProvider>);
    expect(screen.getByTestId('acting')).toHaveTextContent('own profile');
  });

  it('acts as the session channel', () => {
    render(<ActiveChannelProvider userChannels={channels} userId="u1" sessionChannelId="second"><Shown /></ActiveChannelProvider>);
    expect(screen.getByTestId('acting')).toHaveTextContent('second');
  });
});
