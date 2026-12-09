/**
 * @jest-environment node
 */
import { VideoEngagementService } from '../engagement.service';

describe('VideoEngagementService - SSR compatibility', () => {
  it('should handle undefined window gracefully', () => {
    expect(typeof window).toBe('undefined');
    const service = new VideoEngagementService();
    expect(service.getShareUrl('valid-video', 'copy')).toBeNull();
  });
});
