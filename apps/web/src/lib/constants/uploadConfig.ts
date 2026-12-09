import { VIDEO_FORMATS, videoFormatsText } from '@/lib/upload/video-formats';

// Video upload configuration constants. Size, length and files per batch are per tier (#1429):
// lib/upload/tier-limits.ts reads them from /api/me/creator.
export const VIDEO_UPLOAD_CONFIG = {
  // The type sent to the server for each accepted format (lib/upload/video-formats.ts decides what a file is)
  ALLOWED_TYPES: VIDEO_FORMATS.map((f) => f.mimeType),

  // File type display names for error messages
  ALLOWED_TYPES_DISPLAY: videoFormatsText('en'),

  // Bunny.net CDN base URL - configurable via environment variable
  BUNNY_CDN_BASE_URL: process.env.NEXT_PUBLIC_BUNNY_CDN_URL || 'https://video.bunnycdn.com',

  // Upload polling configuration
  POLLING: {
    // Maximum number of status checks (6 polls * 5 seconds = 30 seconds)
    MAX_POLLS: 6,
    // Interval between polls in milliseconds
    INTERVAL_MS: 5000,
  },
};

// Error messages
export const VIDEO_UPLOAD_ERRORS = {
  INVALID_TYPE: 'Please upload a valid video file ({formats})',
  AUTH_REQUIRED: 'Authentication required. Please log in to upload videos.',
  UPLOAD_FAILED: 'Upload failed. Please try again.',
} as const;