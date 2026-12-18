/**
 * Tests for ProfileGuard component
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import ProfileGuard from '@/components/ProfileGuard/index';
import { checkProfileExists } from '@/lib/api/profiles-client';
import type { Channel, ChannelCreateRequest } from '@al-ummah/shared-types';

// Multi-Account types (matching useMultiAccount.tsx)
interface ChannelInfo {
  id: string;
  userId: string;
  name: string;
  avatarUrl?: string;
  isMain: boolean;
}

interface UserInfo {
  id: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  channel: ChannelInfo | null;
  channels: ChannelInfo[];
}

interface AccountInfo {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  isActive: boolean;
  channelsCount: number;
}

interface MultiAccountContextValue {
  user: UserInfo | null;
  accounts: AccountInfo[];
  loading: boolean;
  error: string | null;
  addAccount: () => Promise<void>;
  switchAccount: (userId: string) => Promise<void>;
  removeAccount: (userId: string) => Promise<boolean>;
  switchToChannel: (channelId: string | null) => Promise<boolean>;
  createChannel: (data: ChannelCreateRequest) => Promise<Channel | null>;
  creatingChannel: boolean;
  reloadChannels: () => Promise<void>;
  reloadProfile: () => Promise<void>;
  logout: () => Promise<boolean>;
  logoutAll: () => Promise<boolean>;
  refresh: () => Promise<void>;
}

// Mock dependencies
jest.mock('@/hooks/useMultiAccount', () => ({
  useMultiAccount: jest.fn(),
}));

jest.mock('@/lib/api/profiles-client', () => ({
  checkProfileExists: jest.fn(),
}));

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
  usePathname: jest.fn(),
}));

// Mock useLanguage to return controlled locale
const mockUseLanguage = jest.fn();
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => mockUseLanguage(),
}));

import { useMultiAccount } from '@/hooks/useMultiAccount';
import { usePathname } from 'next/navigation';
import { logger } from '@/lib/logger-client';

const mockUseMultiAccount = useMultiAccount as jest.MockedFunction<typeof useMultiAccount>;
const mockUsePathname = usePathname as jest.MockedFunction<typeof usePathname>;
const mockCheckProfileExists = checkProfileExists as jest.MockedFunction<typeof checkProfileExists>;

// Helper to create mock MultiAccountContextValue
const createMockContext = (partial: Partial<MultiAccountContextValue>): MultiAccountContextValue => ({
  user: null,
  accounts: [],
  loading: false,
  error: null,
  addAccount: jest.fn(),
  switchAccount: jest.fn(),
  removeAccount: jest.fn(),
  switchToChannel: jest.fn(),
  createChannel: jest.fn(),
  creatingChannel: false,
  reloadChannels: jest.fn(),
  reloadProfile: jest.fn(),
  logout: jest.fn(),
  logoutAll: jest.fn(),
  refresh: jest.fn(),
  ...partial,
});

describe('ProfileGuard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUsePathname.mockReturnValue('/en/videos');
    // Default to English locale
    localStorage.clear();
    mockUseLanguage.mockReturnValue({
      t: {
        profile: {
          checkingProfile: 'Checking profile...',
          redirectingToProfileCreation: 'Redirecting to profile creation...',
          redirecting: 'Redirecting...',
        },
      },
      lang: 'en',
      locale: 'en',
      dir: 'ltr',
      isRTL: false,
      displayName: 'English',
      languages: {},
      oppositeLanguage: 'ar',
    });
  });

  it('should render children when user is not authenticated', () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: null,
      loading: false
    }));

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    expect(screen.getByText('Protected Content')).toBeInTheDocument();
  });

  it('should render children when on profile creation page without a profile', async () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockUsePathname.mockReturnValue('/en/profile/create');
    mockCheckProfileExists.mockResolvedValue(false);

    render(
      <ProfileGuard>
        <div>Profile Creation</div>
      </ProfileGuard>
    );

    await waitFor(() => {
      expect(screen.getByText('Profile Creation')).toBeInTheDocument();
    });
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('should show loading state while checking profile', async () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(true), 100))
    );

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    expect(screen.getByText('Checking profile...')).toBeInTheDocument();
  });

  it('should render children when profile exists', async () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockResolvedValue(true);

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    await waitFor(() => {
      expect(screen.getByText('Protected Content')).toBeInTheDocument();
    });
  });

  it('should redirect to profile creation carrying the deep link when profile does not exist', async () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockResolvedValue(false);

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/en/profile/create?return=%2Fen%2Fvideos');
    });
  });

  it('should redirect to bare profile creation from home when profile does not exist', async () => {
    mockUsePathname.mockReturnValue('/en');
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockResolvedValue(false);

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/en/profile/create');
    });
  });

  it('should redirect to Arabic profile creation when locale is ar', async () => {
    mockUsePathname.mockReturnValue('/ar');
    // Set Arabic locale
    mockUseLanguage.mockReturnValue({
      t: { profile: { checking: 'جاري التحقق من الملف الشخصي...' } },
      lang: 'ar',
      locale: 'ar',
      dir: 'rtl',
      isRTL: true,
      displayName: 'العربية',
      languages: {},
      oppositeLanguage: 'en',
    });
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockResolvedValue(false);

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/ar/profile/create');
    });
  });

  it('should handle profile check errors gracefully', async () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockRejectedValue(new Error('Network error'));

    const loggerSpy = jest.spyOn(logger, 'error').mockImplementation();

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    await waitFor(() => {
      expect(screen.getByText('Protected Content')).toBeInTheDocument();
    });

    expect(loggerSpy).toHaveBeenCalledWith(
      '[ProfileGuard] ❌ Exception in checkProfile:',
      expect.any(Error)
    );

    loggerSpy.mockRestore();
  });

  it('should show Arabic loading message when locale is ar', async () => {
    // Set Arabic locale
    mockUseLanguage.mockReturnValue({
      t: { profile: { checkingProfile: 'جاري التحقق من الملف الشخصي...' } },
      lang: 'ar',
      locale: 'ar',
      dir: 'rtl',
      isRTL: true,
      displayName: 'العربية',
      languages: {},
      oppositeLanguage: 'en',
    });
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: false
    }));
    mockCheckProfileExists.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(true), 100))
    );

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    expect(screen.getByText('جاري التحقق من الملف الشخصي...')).toBeInTheDocument();
  });

  it('should skip check when account is loading', () => {
    mockUseMultiAccount.mockReturnValue(createMockContext({
      user: {
        id: 'user-123',
        email: 'test@example.com',
        displayName: 'Test User',
        channel: null,
        channels: []
      },
      loading: true
    }));

    render(
      <ProfileGuard>
        <div>Protected Content</div>
      </ProfileGuard>
    );

    expect(screen.getByText('Protected Content')).toBeInTheDocument();
    expect(mockCheckProfileExists).not.toHaveBeenCalled();
  });
});
