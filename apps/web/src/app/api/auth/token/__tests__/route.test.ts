/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET } from '../route';
import { SessionManager } from '@/lib/auth/session-manager';

jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn() } }));
jest.mock('@/lib/auth/session-manager', () => ({ SessionManager: { ensureFreshActiveSession: jest.fn(), getAllSessions: jest.fn() } }));

const session = SessionManager.ensureFreshActiveSession as jest.Mock;
const accounts = SessionManager.getAllSessions as jest.Mock;
const ask = async () => (await GET(new NextRequest('https://videos.test/api/auth/token', { headers: { 'sec-fetch-site': 'same-origin' } }))).json();

describe('GET /api/auth/token without a token', () => {
  beforeEach(() => session.mockResolvedValue(null));

  it('nobody is signed in', async () => {
    accounts.mockResolvedValue([]);
    expect(await ask()).toEqual({ accessToken: null, channelId: null });
  });

  it("the account's sign-in ended: says so, and nothing about the account", async () => {
    accounts.mockResolvedValue([{ userId: 'u1', email: 'a@example.test', isActive: true, needsSignIn: true }]);
    expect(await ask()).toEqual({ accessToken: null, channelId: null, signInEnded: true });
  });

  it('the accounts cannot be read: still an answer, and it claims nothing', async () => {
    accounts.mockRejectedValue(new Error('the store is away'));
    expect(await ask()).toEqual({ accessToken: null, channelId: null });
  });
});
