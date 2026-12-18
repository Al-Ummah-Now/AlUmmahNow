/**
 * Tests for profile helper functions
 */
import { shouldRedirectToProfileCreation, getProfileCreationPath } from '../profile-helpers';
import { checkProfileExists } from '@/lib/api/profiles-client';
import { logger } from '@/lib/logger-server';

jest.mock('@/lib/api/profiles-client', () => ({
  checkProfileExists: jest.fn(),
}));

jest.mock('@/lib/logger-server', () => ({
  logger: {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockCheckProfileExists = checkProfileExists as jest.MockedFunction<typeof checkProfileExists>;

describe('Profile Helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('shouldRedirectToProfileCreation', () => {
    it('should not redirect when user is null', async () => {
      const result = await shouldRedirectToProfileCreation(null);

      expect(result.shouldRedirect).toBe(false);
      expect(result.redirectPath).toBeNull();
    });

    it('should redirect when profile does not exist', async () => {
      const user = { id: 'user-123', email: 'test@example.com' };
      mockCheckProfileExists.mockResolvedValue(false);

      const result = await shouldRedirectToProfileCreation(user);

      expect(result.shouldRedirect).toBe(true);
      expect(result.redirectPath).toBe('/ar/profile/create');
    });

    it('should not redirect when profile exists', async () => {
      const user = { id: 'user-123', email: 'test@example.com' };
      mockCheckProfileExists.mockResolvedValue(true);

      const result = await shouldRedirectToProfileCreation(user);

      expect(result.shouldRedirect).toBe(false);
      expect(result.redirectPath).toBeNull();
    });

    it('should not redirect on error', async () => {
      const user = { id: 'user-123', email: 'test@example.com' };
      mockCheckProfileExists.mockRejectedValue(new Error('Network error'));

      const result = await shouldRedirectToProfileCreation(user);

      expect(result.shouldRedirect).toBe(false);
      expect(result.redirectPath).toBeNull();
      expect(logger.error).toHaveBeenCalledWith(
        'Error checking profile status:',
        expect.any(Error)
      );
    });
  });

  describe('getProfileCreationPath', () => {
    it('should return Arabic profile creation path by default', () => {
      expect(getProfileCreationPath()).toBe('/ar/profile/create');
    });

    it('should return English profile creation path when en is specified', () => {
      expect(getProfileCreationPath('en')).toBe('/en/profile/create');
    });

    it('should return Arabic profile creation path when ar is specified', () => {
      expect(getProfileCreationPath('ar')).toBe('/ar/profile/create');
    });
  });
});
