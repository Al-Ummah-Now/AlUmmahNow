import videoRouter from './video.router';
import duplicatesRouter from './duplicates.router';
import playlistSuggestionsRouter from './playlist-suggestions.router';
import profileRouter from './profile.router';
import channelRouter from './channel.router';
import playlistRouter from './playlist.router';
import watchHistoryRouter from './watch-history.router';
import communityRouter from './community.router';
import liveRouter from './live.router';
import analyticsRouter from './analytics.router';
import moderationRouter from './moderation.router';
import settingsRouter from './settings.router';
import studioRouter from './studio.router';
import sectionsRouter from './sections.router';
import monitoringRouter from './monitoring.router';
import i18nRouter from './i18n.router';
import discoveryRouter from './discovery.router';
import privacyRouter from './privacy.router';
import libraryRouter from './library.router';
import viewerBlocksRouter from './viewer-blocks.router';
import blurRequestsRouter from './blur-requests.router';
import notInterestedRouter from './not-interested.router';
import adsRouter from './ads.router';
import prayerRouter from './prayer.router';
import usersRouter from './users.router';
import notificationsRouter from './notifications.router';
import searchRouter from './search.router';
import appConfigRouter, { appConfigAdminRouter } from './app-config.router';
import quranRouter from './quran.router';
import translateRouter from './translate.router';
import { continueWatchingRouter, watchStateRouter } from './watch-state.router';
import { devicesRouter } from './devices.router';
import { youtubeImportRouter } from './youtube-import.router';
import { channelInvitesRouter } from './channel-invites.router';
import { moveOffersRouter } from './move-offers.router';
import { collaborationsRouter } from './collaborations.router';
import { downloadsRouter } from './downloads.router';
import eventsRouter from './events.router';
import telemetryRouter from './telemetry.router';

/**
 * Register all feature routers with the main OpenAPI instance.
 * This function mounts all domain routers at their respective base paths.
 *
 * Router base paths:
 * - Video: /api/videos
 * - Community: /api/community
 * - Channel: /api/channels
 * - Playlist: /api/playlists
 * - Profile: /api (includes /profiles and /profile routes)
 * - Watch History: /api/watch-history
 * - Sections: /api/videos/sections
 * - Settings: /api/upload-defaults
 * - Live: /api/live-streams
 * - Analytics: /api/analytics
 * - Moderation: /api/moderation
 * - i18n: /api/i18n
 * - Discovery: /api/search/suggestions, /api/trending, /api/recommendations
 * - Privacy: /api/privacy (GDPR export, erasure, consent)
 * - Search v2: /api/search, /api/explore, /internal/search/* (root level)
 * - Monitoring: / (root level - health, metrics, status)
 *
 * @param openapi - The main OpenAPI instance from chanfana
 */
export function registerAllRouters(openapi: any) {
  // Video domain - video CRUD, upload, comments, likes, chapters, subtitles, scheduling
  openapi.route('/api/videos', videoRouter);
  openapi.route('/api/duplicates', duplicatesRouter);
  openapi.route('/api/playlist-suggestions', playlistSuggestionsRouter);

  // Profile domain - profile CRUD, avatar/cover upload, legacy watch history
  // Note: Profile router has special base '/api' (not '/api/profile')
  openapi.route('/api', profileRouter);

  // Channel domain - channel CRUD, subscriptions, tabs, sections, content lists
  openapi.route('/api/channels', channelRouter);
  // My channel invitations (accept, decline)
  openapi.route('/api/channel-invites', channelInvitesRouter);
  // Channel offers from an owner to one of the channel's admins (wiki AUN-CHANNEL-CLAIM §5)
  openapi.route('/api/move-offers', moveOffersRouter);
  // Channels credited on a video: the invited channel's answers (AUN-958)
  openapi.route('/api/collaborations', collaborationsRouter);

  // Playlist domain - playlist CRUD, video management
  openapi.route('/api/playlists', playlistRouter);

  // Watch History domain - new watch history system with progress tracking
  openapi.route('/api/watch-history', watchHistoryRouter);

  // Community domain - community posts, polls, comments
  openapi.route('/api/community', communityRouter);

  // Live streaming domain - live stream CRUD
  openapi.route('/api/live-streams', liveRouter);

  // Analytics domain - analytics retrieval
  openapi.route('/api/analytics', analyticsRouter);
  // Native app telemetry & crash batch ingest (AlUmmahNowCore#8 / Epic 9.8)
  openapi.route('/api/telemetry', telemetryRouter);

  // Moderation domain - reports and moderation actions
  openapi.route('/api/moderation', moderationRouter);

  // Settings domain - upload defaults (templates)
  openapi.route('/api/upload-defaults', settingsRouter);

  // Studio account: brand kit and shared assets (institution mode, E19 19.9)
  openapi.route('/api/studio', studioRouter);

  // Sections domain - video sections (recent, popular, trending, recommended)
  openapi.route('/api/videos/sections', sectionsRouter);

  // i18n domain - internationalization (translations, config, metadata)
  openapi.route('/api/i18n', i18nRouter);

  // Discovery domain - search suggestions, trending, recommendations
  openapi.route('/api', discoveryRouter);

  // Privacy domain - GDPR export, erasure, consent audit trail
  openapi.route('/api/privacy', privacyRouter);

  // Library domain - Watch later, liked videos, saved posts (Story 29.6)
  openapi.route('/api/library', libraryRouter);

  // Channels and people the viewer blocked for themselves (wiki AUN-VIEWER-BLOCKS)
  openapi.route('/api/blocked-channels', viewerBlocksRouter);

  // The check for women was wrong (docs/features/blur-women.md §Corrections)
  openapi.route('/api/blur-requests', blurRequestsRouter);

  // Videos the viewer is not interested in (Epic 29.11)
  openapi.route('/api/not-interested', notInterestedRouter);

  // Public profiles by @handle (Story 29.5)
  openapi.route('/api/users', usersRouter);

  // Notifications domain - notification center, settings, per-channel bell (Story 29.10)
  openapi.route('/api/notifications', notificationsRouter);
  // App config (Epic 9.3) - API versions and minimum supported app version
  openapi.route('/api/app-config', appConfigRouter);
  openapi.route('/internal/app-config', appConfigAdminRouter);
  // Quran text from our Quran Foundation copy (AUN-CAPTIONS)
  openapi.route('/api/quran', quranRouter);
  openapi.route('/api', prayerRouter);
  openapi.route('/api/ads', adsRouter);

  // Machine translation of titles and descriptions (AUN-CAPTIONS §5.8)
  openapi.route('/api/translate', translateRouter);
  openapi.route('/api/watch-state', watchStateRouter);
  openapi.route('/api/continue-watching', continueWatchingRouter);
  // Push device registration (Epic 9.4)
  openapi.route('/api/devices', devicesRouter);

  // Offline download cleanup & revocations (Epic 14)
  openapi.route('/api/downloads', downloadsRouter);

  // Move from YouTube (wiki AUN-YT-IMPORT): the Studio wizard's import API
  openapi.route('/api/youtube-import', youtubeImportRouter);

  // Unified online Event Calendar & .ics feeds (Epic 22, E22-D7)
  openapi.route('', eventsRouter);

  // Search v2 domain - index-backed search, explore, internal backfill (root level)
  openapi.route('', searchRouter);

  // Monitoring domain - health checks, metrics, status page (root level)
  openapi.route('', monitoringRouter);
}

// Re-export all routers for individual use
export {
  videoRouter,
  profileRouter,
  channelRouter,
  playlistRouter,
  watchHistoryRouter,
  communityRouter,
  liveRouter,
  analyticsRouter,
  moderationRouter,
  settingsRouter,
  sectionsRouter,
  i18nRouter,
  discoveryRouter,
  monitoringRouter,
  privacyRouter,
  libraryRouter,
  usersRouter,
  notificationsRouter,
  searchRouter,
};
